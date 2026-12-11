import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import os from "node:os";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { promisify } from "node:util";
import {
  HANDOFF_TOKEN_BUDGET,
  buildForkContextPrompt,
  compactHandoff,
  estimateTokens,
  extractStructuredHandoffFromTurns,
} from "../src/fork-store.mjs";
import { ProviderHub } from "../src/provider-hub.mjs";
import { createAgentControlServer } from "../src/server.mjs";

const execFileAsync = promisify(execFile);

test("compactHandoff enforces <=800 token budget deterministically across oversized inputs", () => {
  const hugeDecisions = Array.from({ length: 15 }, (_, i) => `决策 ${i + 1}：${"非常详细的架构决定描述内容".repeat(8)}`);
  const hugeFiles = Array.from({ length: 20 }, (_, i) => `src/modules/sub/component-${i + 1}.mjs`);
  const hugePending = Array.from({ length: 12 }, (_, i) => `待办 ${i + 1}：继续验证边界条件和单测覆盖率 ${"细节".repeat(12)}`);
  const fakeKey = "sk-" + "handoffsecret1234567890abcd";

  const result = compactHandoff({
    title: "重构长会话交接管线并补齐离线验证",
    cwd: "/Users/alice/demo-app",
    sourceAgent: "Gemini 网页版",
    summary: `包含秘密 ${fakeKey} 的超长总结：${"正在把网页端讨论出的方案交给本地 CLI 执行修改。".repeat(25)}`,
    keyDecisions: hugeDecisions,
    activeFiles: hugeFiles,
    pendingTasks: hugePending,
    latestExcerpt: "用户：继续\n助手：" + "长回复正文内容。".repeat(300),
  }, HANDOFF_TOKEN_BUDGET);

  assert.ok(result.tokenEstimate <= HANDOFF_TOKEN_BUDGET, `expected <= 800 tokens, got ${result.tokenEstimate}`);
  assert.doesNotMatch(result.summary, new RegExp(fakeKey));
  assert.ok(result.summary.length > 0);
  assert.ok(result.keyDecisions.length >= 1);
});

test("buildForkContextPrompt uses structured handoff for crossProvider / long conversations while staying reversible", () => {
  const turns = [
    {
      id: "t1",
      items: [
        { type: "userMessage", content: [{ type: "text", text: "请帮我排查 src/server.mjs 的鉴权逻辑并给出改法" }] },
        {
          type: "agentMessage",
          text: [
            "结论：已定位到 src/server.mjs 和 src/mcp-server.mjs 需要对齐 Bearer 校验。",
            "- 修改 `src/server.mjs` 增加请求守卫",
            "- [ ] 补充单元测试验证 401 返回",
          ].join("\n"),
        },
      ],
    },
  ];

  const prompt = buildForkContextPrompt(turns, "按这个方案开始改代码", {
    crossProvider: true,
    sourceAgent: "Gemini 网页版",
    cwd: "/Users/alice/demo-app",
    title: "鉴权加固",
  });
  assert.match(prompt, /AC_FORK_CONTEXT_START/);
  assert.match(prompt, /跨 Agent 结构化交接摘要/);
  assert.match(prompt, /src\/server\.mjs/);
  assert.match(prompt, /按这个方案开始改代码$/);

  const pkg = extractStructuredHandoffFromTurns(turns, { sourceAgent: "Gemini 网页版" });
  assert.ok(estimateTokens(JSON.stringify(pkg)) <= HANDOFF_TOKEN_BUDGET + 80);
  assert.ok(pkg.activeFiles.includes("src/server.mjs"));
});

test("ProviderHub.buildTaskHandoff, HTTP /api/tasks/:id/handoff, and ac-task handoff CLI work online and offline", async (t) => {
  const root = await mkdtemp(resolve(os.tmpdir(), "ac-handoff-e2e-"));
  const bin = (name) => fileURLToPath(new URL(`./helpers/mock-${name}-cli.mjs`, import.meta.url));
  const dataDir = resolve(root, "data");
  await Promise.all(["codex", "claude", "project"].map((d) => mkdir(resolve(root, d), { recursive: true })));

  const env = {
    ...process.env,
    HOME: root,
    USERPROFILE: root,
    CODEX_BIN: bin("codex"),
    CLAUDE_BIN: bin("claude"),
    AGENT_CONTROL_CODEX_HOMES: JSON.stringify([{ id: "default", home: resolve(root, "codex") }]),
    AGENT_CONTROL_CLAUDE_CONFIG_DIRS: JSON.stringify([{ id: "default", home: resolve(root, "claude") }]),
    AGENT_CONTROL_AGY_APP_DATA_DIRS: "[]",
    AGENT_CONTROL_GROK_HOMES: "[]",
    AGENT_CONTROL_DISABLE_AUTOMATIONS: "1",
  };

  const server = await createAgentControlServer({
    port: 0,
    host: "127.0.0.1",
    env,
    dataDir,
    disableRelay: true,
    disableTunnel: true,
    disableUpdateCheck: true,
  });
  await server.start();
  t.after(async () => {
    await server.close();
    await rm(root, { recursive: true, force: true });
  });

  const task = await server.taskStore.create({
    title: "实现 MCP 导出与交接",
    goal: "让外部客户端通过 MCP 读取记忆和交接包",
    criteria: ["所有测试零 Token 通过", "支持 <800 token 交接包"],
    cwd: resolve(root, "project"),
    actor: "user",
  });
  await server.taskStore.appendLog(task.id, {
    kind: "agent_log",
    actor: "agent",
    text: "已完成 src/mcp-server.mjs 核心结构，下一步跑端到端验证",
  });

  const directHandoff = await server.hub.buildTaskHandoff(task.id);
  assert.match(directHandoff.handle, /^rd-[0-9a-f]{8}$/);
  assert.ok(directHandoff.tokenEstimate <= HANDOFF_TOKEN_BUDGET);
  assert.match(directHandoff.markdown, /实现 MCP 导出与交接/);

  const res = await fetch(`${server.url}/api/tasks/${encodeURIComponent(task.id)}/handoff`);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.ok, true);
  assert.equal(body.taskId, task.id);
  assert.ok(body.tokenEstimate <= HANDOFF_TOKEN_BUDGET);

  const cliPath = fileURLToPath(new URL("../scripts/ac-task.mjs", import.meta.url));
  const onlineCli = await execFileAsync(process.execPath, [
    cliPath,
    "handoff",
    task.id,
    "--url",
    server.url,
    "--json",
  ]);
  const onlineJson = JSON.parse(onlineCli.stdout);
  assert.equal(onlineJson.taskId, task.id);

  const offlineCli = await execFileAsync(process.execPath, [
    cliPath,
    "handoff",
    task.id,
    "--offline",
    "--data-dir",
    dataDir,
  ]);
  assert.match(offlineCli.stdout, /实现 MCP 导出与交接/);
});
