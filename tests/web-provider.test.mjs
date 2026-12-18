import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { EventEmitter } from "node:events";
import os from "node:os";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { WebSocket, WebSocketServer } from "ws";
import { MemoryVault, defaultVaultPath } from "../src/memory-vault.mjs";
import { parseWebToolCall, WebProvider } from "../src/providers/web-provider.mjs";
import { createAgentControlServer } from "../src/server.mjs";
import { ProviderHub } from "../src/provider-hub.mjs";
import { WebBridgeHub } from "../src/web-bridge-hub.mjs";

async function waitFor(fn, timeoutMs = 5000, intervalMs = 25) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await fn();
    if (val) return val;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error("Timed out waiting for condition");
}

function connectMockExtension(wsUrl) {
  return new Promise((resolvePromise, rejectPromise) => {
    const ws = new WebSocket(wsUrl);
    ws.once("open", () => resolvePromise(ws));
    ws.once("error", rejectPromise);
  });
}

async function mockBridge(t, options = {}) {
  let wss;
  const originalOn = WebSocketServer.prototype.on;
  const on = t.mock.method(WebSocketServer.prototype, "on", function (name, ...args) {
    if (name === "connection") wss = this;
    return originalOn.call(this, name, ...args);
  });
  const bridge = new WebBridgeHub(options);
  on.mock.restore();
  await bridge.load();
  t.after(() => bridge.close());
  const ws = new EventEmitter();
  ws.readyState = WebSocket.OPEN;
  ws.sent = [];
  ws.send = (raw) => { ws.sent.push(JSON.parse(String(raw))); };
  ws.receive = (msg) => ws.emit("message", JSON.stringify(msg));
  ws.close = () => { ws.readyState = WebSocket.CLOSED; ws.emit("close"); };
  wss.emit("connection", ws);
  return { bridge, ws };
}

test("MCP steps persist only the open turn and emit completion only for the summary", async (t) => {
  const root = await mkdtemp(resolve(os.tmpdir(), "ac-web-mcp-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const events = [];
  const open = () => new WebProvider({ dataDir: root, onEvent: (evt) => events.push(evt) });
  const provider = open();
  const step = { cwd: root, profileId: "gemini", toolName: "workspace_read_file" };
  const first = await provider.recordMcpCollaborationActivity(step);
  const main = resolve(root, "web-threads.json");
  const initial = await readFile(main, "utf8");
  await provider.recordMcpCollaborationActivity({ ...step, toolName: "workspace_edit" });
  assert.equal(await readFile(main, "utf8"), initial);
  assert.equal(events.filter((evt) => evt.type === "turn_completed").length, 0);
  const updates = events.filter((evt) => evt.type === "item_completed");
  assert.deepEqual(updates.map((evt) => evt.firstStep), [true, false]);
  assert.ok(updates.every((evt) => evt.mcpAutoStep && evt.updatedAt && evt.preview));

  // A fresh reader must see the latest tool even without a graceful shutdown.
  const resumed = open();
  const [thread] = await resumed.listThreads("gemini");
  assert.equal(thread.id, first.threadId);
  assert.equal(thread.preview, updates.at(-1).preview);
  const readTurn = async (instance) => (await instance.readThread("gemini", thread.rawId)).thread.turns.at(-1);
  const pending = await readTurn(resumed);
  assert.equal(pending.id, first.turnId);
  assert.deepEqual(pending.items.filter((it) => it.type === "mcpToolCall").map((it) => it.tool),
    ["workspace_read_file", "workspace_edit"]);
  await resumed.recordMcpCollaborationSummary({ ...step, summary: "示例已更新" });
  assert.deepEqual(events.filter((evt) => evt.type === "turn_completed").map((evt) => evt.turnId), [first.turnId]);
  assert.deepEqual(await readdir(root), ["web-threads.json"]);
  const final = await readTurn(open());
  assert.equal(final.mcpOpen, false);
  assert.equal(final.items.at(-1).text, "示例已更新");
  assert.equal(final.items.filter((it) => it.type === "mcpToolCall").length, 2);
});

test("WebProvider keeps the first user title after completion and strips legacy memory footers", async (t) => {
  const root = await mkdtemp(resolve(os.tmpdir(), "ac-web-title-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const reply = "这是网页 AI 返回的很长回复。".repeat(30);
  let completed;
  const completion = new Promise((resolveDone) => { completed = resolveDone; });
  const provider = new WebProvider({
    dataDir: "",
    bridge: { isConnected: () => true, sendPrompt: async () => ({ text: reply }) },
    onEvent: (event) => { if (event.type === "turn_completed") completed(event); },
  });
  t.after(() => provider.close());
  const started = await provider.startThread({ text: "你好" });
  assert.equal(started.thread.name, "你好");
  assert.equal((await completion).status, "completed");
  const { thread } = await provider.readThread("gemini", started.thread.rawId);
  assert.ok(thread.preview.startsWith("这是网页 AI 返回的很长回复。"));
  assert.equal(thread.title, "你好");

  await writeFile(resolve(root, "web-threads.json"), JSON.stringify({ version: 1, threads: [{
    rawId: "legacy", profileId: "gemini", preview: reply,
    firstUserText: "你好\n\n---\n[共享记忆] remodeck memory brief --topic demo", turns: [],
  }] }));
  const legacy = new WebProvider({ dataDir: root });
  t.after(() => legacy.close());
  assert.equal((await legacy.readThread("gemini", "legacy")).thread.title, "你好");
});

test("ProviderHub startThread does not append CLI memory instructions for web", async (t) => {
  const root = await mkdtemp(resolve(os.tmpdir(), "ac-web-memory-"));
  const vault = new MemoryVault(defaultVaultPath(root));
  await vault.syncProjects({
    domains: [{ id: "demo", name: "Demo" }],
    topics: [{ id: "demo-project", name: "Demo Project", domainId: "demo", primaryCwd: root }],
  });
  assert.ok(await vault.resolveTopic({ cwd: root }));
  let firstUserText;
  const provider = {
    id: "web",
    async startThread({ text, cwd }) {
      firstUserText = text;
      return { thread: { id: "web:gemini:memory-test", rawId: "memory-test", provider: "web", profileId: "gemini", cwd }, turn: null };
    },
  };
  const hub = new ProviderHub({
    providers: [provider], dataDir: root, env: { AC_MEMORY_VAULT: defaultVaultPath(root) },
    autoMaintainClis: false, enableQueueDrain: false, enableSearchIndex: false,
  });
  t.after(async () => {
    await hub.close();
    await rm(root, { recursive: true, force: true });
  });
  await hub.startThread({ provider: "web", profileId: "gemini", cwd: root, text: "你好", memoryBrief: true });
  assert.equal(firstUserText, "你好");
  assert.doesNotMatch(firstUserText, /\[共享记忆\]|remodeck memory brief/);
});

test("WebBridgeHub preserves unknown WS/HTTP login state and WebProvider accepts unopened extension sites", async (t) => {
  const { bridge, ws } = await mockBridge(t, { wsHeartbeatMs: 0 });
  const provider = new WebProvider({ dataDir: "", bridge });
  ws.receive({ type: "hello", sites: { chatgpt: { open: false, loggedIn: null, tabCount: 0 } } });
  assert.equal(ws.sent.at(-1).type, "hello_ack");
  assert.equal(bridge.statusSnapshot().sites.find((site) => site.id === "chatgpt").loggedIn, null);
  const profile = (await provider.listProfiles()).find((site) => site.id === "chatgpt");
  assert.equal(profile.authenticated, true);
  assert.equal(profile.account.signedIn, true);
  assert.equal(profile.account.label, "Chrome 桥接在线");

  for (const loggedIn of [false, true, null, undefined]) {
    ws.receive({ type: "sites_update", sites: { chatgpt: { open: false, loggedIn } } });
    assert.equal(bridge.getSiteStatus("chatgpt").loggedIn, loggedIn ?? null);
    const updated = (await provider.listProfiles()).find((site) => site.id === "chatgpt");
    assert.equal(updated.authenticated, loggedIn !== false);
    assert.equal(updated.account.label === "需在浏览器登录", loggedIn === false);
  }

  const poll = (loggedIn) => bridge.handleHttpPoll({ clientId: "mock-http", siteId: "gemini", loggedIn, waitMs: 0 });
  for (const loggedIn of [null, false, undefined, true, null]) {
    await poll(loggedIn);
    assert.equal(bridge.getSiteStatus("gemini").loggedIn, loggedIn ?? null);
  }
  for (const loggedIn of [false, null, true]) {
    bridge.handleHttpEvent({ clientId: "mock-http", event: { type: "status", loggedIn } });
    assert.equal(bridge.getSiteStatus("gemini").loggedIn, loggedIn);
  }
  bridge.handleHttpEvent({ clientId: "mock-http", event: { type: "status" } });
  assert.equal(bridge.getSiteStatus("gemini").loggedIn, true);
});

test("WebBridgeHub replies to ping, sends periodic heartbeats, and clears timers on close", async (t) => {
  const originalSetInterval = globalThis.setInterval;
  const timers = [];
  let heartbeatTicks = 0;
  t.mock.method(globalThis, "setInterval", (fn, ms, ...args) => {
    const timer = originalSetInterval(() => {
      if (ms === 50) heartbeatTicks += 1;
      fn(...args);
    }, ms);
    timers.push({ timer, ms });
    return timer;
  });
  const clear = t.mock.method(globalThis, "clearInterval");
  const { bridge, ws } = await mockBridge(t, { wsHeartbeatMs: 50 });
  const received = ws.sent;
  ws.receive({ type: "ping" });
  assert.equal(received.at(-1).type, "pong");
  assert.equal(typeof received.find((msg) => msg.type === "pong").serverTime, "number");
  await waitFor(() => received.filter((msg) => msg.type === "ping").length >= 2);
  assert.ok(received.filter((msg) => msg.type === "ping").every((msg) => typeof msg.serverTime === "number"));
  assert.equal(timers.find(({ ms }) => ms === 50).timer.hasRef(), false);
  await bridge.close();
  for (const { timer } of timers) {
    assert.ok(clear.mock.calls.some(({ arguments: args }) => args[0] === timer));
  }
  const stoppedAt = heartbeatTicks;
  await new Promise((resolveWait) => setTimeout(resolveWait, 125));
  assert.equal(heartbeatTicks, stoppedAt);
});

test("parseWebToolCall parses fenced remodeck-tool blocks (nested & flat)", () => {
  const nested = parseWebToolCall('思考一下\n```remodeck-tool\n{"tool":"read_file","args":{"path":"src/index.mjs","startLine":1}}\n```');
  assert.deepEqual(nested?.tool, "read_file");
  assert.equal(nested?.args?.path, "src/index.mjs");

  const flat = parseWebToolCall('```remodeck-tool\n{"tool":"search_code","query":"handleUpgrade"}\n```');
  assert.equal(flat?.tool, "search_code");
  assert.equal(flat?.args?.query, "handleUpgrade");

  assert.equal(parseWebToolCall('```json\n{"tool":"read_file"}\n```'), null);
});

test("WebBridgeHub + WebProvider supports Layer 1/2 local context, safe approval, security blocking, anti-bot pause, and handoff to CLI", async (t) => {
  const root = await mkdtemp(resolve(os.tmpdir(), "ac-web-provider-"));
  const dataDir = resolve(root, "data");
  const projectDir = resolve(root, "demo-project");
  const outsideDir = resolve(root, "outside");
  const bin = (name) => fileURLToPath(new URL(`./helpers/mock-${name}-cli.mjs`, import.meta.url));
  await Promise.all([
    mkdir(dataDir, { recursive: true }),
    mkdir(resolve(projectDir, "src"), { recursive: true }),
    mkdir(resolve(root, "claude"), { recursive: true }),
    mkdir(outsideDir, { recursive: true }),
  ]);

  const fakeKey = "sk-" + "webprovidersecret123456789";
  await writeFile(
    resolve(projectDir, "src/target.mjs"),
    `export function greet() {\n  return "hello_from_local_workspace";\n}\nconst apiKey = "${fakeKey}";\nconst password = "local_pw_hidden";\n`,
    "utf8",
  );
  await writeFile(resolve(projectDir, ".env"), "TOP_SECRET=never_leak\n", "utf8");
  await writeFile(resolve(outsideDir, "secret.txt"), "outside_secret_never_leak\n", "utf8");

  const vault = new MemoryVault(defaultVaultPath(dataDir));
  await vault.syncProjects({
    domains: [{ id: "demo", name: "Demo" }],
    topics: [{ id: "demo-project", name: "Demo Project", domainId: "demo", primaryCwd: projectDir, keywords: ["demo"] }],
  });
  await vault.upsertFact("demo-project", "技术栈", "ESM Node.js 服务", { source: "code" });

  const server = await createAgentControlServer({
    port: 0,
    host: "127.0.0.1",
    dataDir,
    disableRelay: true,
    disableTunnel: true,
    disableUpdateCheck: true,
    env: {
      ...process.env,
      HOME: root,
      USERPROFILE: root,
      AC_MEMORY_VAULT: "",
      AGENT_CONTROL_DATA_DIR: "",
      CLAUDE_BIN: bin("claude"),
      AGENT_CONTROL_CLAUDE_CONFIG_DIRS: JSON.stringify([{ id: "default", home: resolve(root, "claude") }]),
      AGENT_CONTROL_CODEX_HOMES: "[]",
      AGENT_CONTROL_AGY_APP_DATA_DIRS: "[]",
      AGENT_CONTROL_GROK_HOMES: "[]",
      AGENT_CONTROL_DISABLE_AUTOMATIONS: "1",
    },
  });
  await server.start();
  t.after(async () => {
    await server.close();
    await rm(root, { recursive: true, force: true });
  });

  // 1. Unauthorized WS upgrade must fail
  const baseWsUrl = server.url.replace(/^http/, "ws") + "/api/web-bridge/ws";
  await assert.rejects(() => connectMockExtension(`${baseWsUrl}?token=bad_token`));

  // 2. Connect mock Chrome extension with real pairing token
  const statusRes = await fetch(`${server.url}/api/web-bridge/status?reveal=1`).then((r) => r.json());
  assert.ok(statusRes.token?.startsWith("rdwb_"));
  const ws = await connectMockExtension(`${baseWsUrl}?token=${encodeURIComponent(statusRes.token)}`);
  t.after(() => { try { ws.close(); } catch {} });

  const receivedPrompts = [];
  let scenario = "layer2_read";

  ws.on("message", (raw) => {
    const msg = JSON.parse(raw.toString("utf8"));
    if (msg.type !== "send_prompt") return;
    receivedPrompts.push(msg);

    if (scenario === "layer2_read") {
      if (receivedPrompts.length === 1) {
        // First model reply asks to read local file + tries sensitive .env and outside traversal in next check
        ws.send(JSON.stringify({
          type: "turn_delta",
          requestId: msg.requestId,
          delta: "我先查看一下目标文件。",
        }));
        ws.send(JSON.stringify({
          type: "turn_done",
          requestId: msg.requestId,
          text: '```remodeck-tool\n{"tool":"read_file","args":{"path":"src/target.mjs","startLine":1,"endLine":20}}\n```',
        }));
      } else if (receivedPrompts.length === 2) {
        // Next, try blocked .env to prove backend refuses & never leaks .env
        ws.send(JSON.stringify({
          type: "turn_done",
          requestId: msg.requestId,
          text: '```remodeck-tool\n{"tool":"read_file","args":{"path":".env"}}\n```',
        }));
      } else {
        ws.send(JSON.stringify({
          type: "turn_done",
          requestId: msg.requestId,
          text: "已确认 src/target.mjs 返回 hello_from_local_workspace，方案：修改 greet 函数返回值。",
        }));
      }
      return;
    }

    if (scenario === "safe_approval") {
      if (receivedPrompts.filter((p) => p.conversationKey === msg.conversationKey).length === 1) {
        ws.send(JSON.stringify({
          type: "turn_done",
          requestId: msg.requestId,
          text: '```remodeck-tool\n{"tool":"search_code","args":{"query":"greet"}}\n```',
        }));
      } else {
        ws.send(JSON.stringify({
          type: "turn_done",
          requestId: msg.requestId,
          text: "用户已允许只读搜索并完成确认。",
        }));
      }
      return;
    }

    if (scenario === "captcha") {
      ws.send(JSON.stringify({
        type: "turn_error",
        requestId: msg.requestId,
        code: "captcha_required",
        message: "Cloudflare challenge detected",
      }));
    }
  });

  ws.send(JSON.stringify({
    type: "hello",
    version: "0.1.0",
    sites: {
      gemini: { open: true, loggedIn: true, tabCount: 1, title: "Gemini" },
      aistudio: { open: true, loggedIn: true, tabCount: 1, title: "AI Studio" },
      chatgpt: { open: false, loggedIn: null, tabCount: 0 },
    },
  }));

  await waitFor(async () => {
    const p = await server.hub.listProvidersAndProfiles();
    return p.profiles.some((x) => x.provider === "web" && x.id === "gemini" && x.installed && x.online);
  });

  // 3. Test Layer 1 (overview + memory + @file) & Layer 2 (read_file + redaction + .env block)
  const started = await server.hub.startThread({
    provider: "web",
    profileId: "gemini",
    cwd: projectDir,
    permissionMode: "workspace",
    text: "请结合 @src/target.mjs 帮我出个改造方案",
  });
  assert.match(started.thread.id, /^web:gemini:/);

  const completed = await waitFor(async () => {
    const r = await server.hub.readThread(started.thread.id, { detail: "full" });
    const t0 = r.thread.turns[0];
    return t0 && t0.status !== "inProgress" ? r.thread : null;
  });

  assert.equal(completed.status, undefined); // thread summary, check turn status
  assert.equal(completed.turns[0].status, "completed");
  // Layer 1 verified: first prompt sent to mock extension includes project overview, memory brief, and @src/target.mjs (redacted!)
  assert.match(receivedPrompts[0].prompt, /RemoDeck 本地项目背景/);
  assert.match(receivedPrompts[0].prompt, /RemoDeck ac-view 统一视觉展台协议/);
  assert.match(receivedPrompts[0].prompt, /ESM Node\.js 服务/);
  assert.match(receivedPrompts[0].prompt, /hello_from_local_workspace/);
  assert.doesNotMatch(receivedPrompts[0].prompt, new RegExp(fakeKey));
  assert.doesNotMatch(receivedPrompts[0].prompt, /local_pw_hidden/);

  // Layer 2 verified: read_file succeeded and .env was blocked with error without leaking TOP_SECRET
  assert.match(receivedPrompts[1].prompt, /hello_from_local_workspace/);
  assert.doesNotMatch(receivedPrompts[1].prompt, new RegExp(fakeKey));
  assert.match(receivedPrompts[2].prompt, /敏感文件|\.env/);
  assert.doesNotMatch(receivedPrompts[2].prompt, /TOP_SECRET/);

  // Verify mcpToolCall items recorded on turn
  const toolItems = completed.turns[0].items.filter((it) => it.type === "mcpToolCall");
  assert.equal(toolItems.length, 2);
  assert.equal(toolItems[0].status, "completed");
  assert.equal(toolItems[1].status, "failed");

  // 4. Test safe mode approval card
  scenario = "safe_approval";
  const safeStarted = await server.hub.startThread({
    provider: "web",
    profileId: "aistudio",
    cwd: projectDir,
    permissionMode: "safe",
    text: "用安全询问模式搜索 greet",
  });

  const pendingReq = await waitFor(() => {
    const list = server.hub.pendingRequestsForThread(safeStarted.thread.id);
    return list[0] || null;
  });
  assert.equal(pendingReq.kind, "webReadTool");
  await server.hub.respondToRequest(pendingReq.id, { decision: "accept" });

  const safeDone = await waitFor(async () => {
    const r = await server.hub.readThread(safeStarted.thread.id, { detail: "full" });
    const t0 = r.thread.turns[0];
    return t0 && t0.status !== "inProgress" ? r.thread : null;
  });
  assert.equal(safeDone.turns[0].status, "completed");

  // Also verify decline path in safe mode stops read tool safely
  const safeDecline = await server.hub.startThread({
    provider: "web",
    profileId: "aistudio",
    cwd: projectDir,
    permissionMode: "safe",
    text: "测试拒绝读取",
  });
  const pendingDecline = await waitFor(() => server.hub.pendingRequestsForThread(safeDecline.thread.id)[0] || null);
  await server.hub.respondToRequest(pendingDecline.id, { decision: "decline" });
  const declineDone = await waitFor(async () => {
    const r = await server.hub.readThread(safeDecline.thread.id, { detail: "full" });
    const t0 = r.thread.turns[0];
    return t0 && t0.status !== "inProgress" ? r.thread : null;
  });
  assert.equal(declineDone.turns[0].status, "completed");
  const declineTool = declineDone.turns[0].items.find((it) => it.type === "mcpToolCall");
  assert.equal(declineTool?.status, "failed");

  // 5. Test CAPTCHA pause
  scenario = "captcha";
  const capStarted = await server.hub.startThread({
    provider: "web",
    profileId: "chatgpt",
    cwd: projectDir,
    text: "触发验证测试",
  });
  const capDone = await waitFor(async () => {
    const r = await server.hub.readThread(capStarted.thread.id, { detail: "full" });
    const t0 = r.thread.turns[0];
    return t0 && t0.status !== "inProgress" ? r.thread : null;
  });
  assert.equal(capDone.turns[0].status, "failed");
  assert.match(capDone.turns[0].error?.message || "", /人机验证/);

  // 6. Test cross-provider handoff: web:gemini -> mock claude via POST /api/thread/continue
  const contRes = await fetch(`${server.url}/api/thread/continue`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      threadId: started.thread.id,
      targetProvider: "claude",
      targetProfileId: "default",
      model: "claude-sonnet-4-6",
    }),
  }).then((r) => r.json());
  assert.equal(contRes.ok, true);
  assert.match(contRes.thread.id, /^claude:default:fork-/);
  assert.match(contRes.thread.name, /Claude Code 接续/);

  const materialized = await server.hub.sendTurn({
    threadId: contRes.thread.id,
    text: "按 Gemini 方案落地改动 [COMPLETE_NOW]",
  });
  assert.match(materialized.redirectedThreadId, /^claude:default:/);
  const finalClaude = await waitFor(async () => {
    const r = await server.hub.readThread(materialized.redirectedThreadId, { detail: "full" });
    return r.thread.turns.length >= 2 && r.thread.turns[1].status === "completed" ? r.thread : null;
  });
  assert.match(JSON.stringify(finalClaude.turns[0]), /src\/target\.mjs/);
  assert.match(JSON.stringify(finalClaude.turns[1]), /按 Gemini 方案落地改动/);
});

test("WebBridge userscript-only unopened site reports online:false and interrupt() enqueues interrupt command to polling client", async (t) => {
  const root = await mkdtemp(resolve(os.tmpdir(), "ac-web-int-"));
  const dataDir = resolve(root, "data");
  await Promise.all([
    mkdir(dataDir, { recursive: true }),
    mkdir(resolve(root, "claude"), { recursive: true }),
  ]);
  t.after(() => rm(root, { recursive: true, force: true }));

  const bin = (name) => fileURLToPath(new URL(`./helpers/mock-${name}-cli.mjs`, import.meta.url));
  const server = await createAgentControlServer({
    port: 0,
    disableRelay: true,
    dataDir,
    env: {
      ...process.env,
      HOME: root,
      USERPROFILE: root,
      AC_MEMORY_VAULT: "",
      AGENT_CONTROL_DATA_DIR: "",
      CLAUDE_BIN: bin("claude"),
      AGENT_CONTROL_CLAUDE_CONFIG_DIRS: JSON.stringify([{ id: "default", home: resolve(root, "claude") }]),
      AGENT_CONTROL_CODEX_HOMES: "[]",
      AGENT_CONTROL_AGY_APP_DATA_DIRS: "[]",
      AGENT_CONTROL_GROK_HOMES: "[]",
      AGENT_CONTROL_DISABLE_AUTOMATIONS: "1",
    },
  });
  await server.start();
  let stopPolling = false;
  let pollTask = null;
  t.after(async () => {
    stopPolling = true;
    await pollTask?.catch(() => {});
    await server.close();
  });

  const token = server.webBridge.token;
  const pollOnce = async (payload) => {
    const res = await fetch(`${server.url}/api/web-bridge/http/poll`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-remodeck-bridge-token": token,
      },
      body: JSON.stringify(payload),
    });
    assert.equal(res.status, 200);
    return res.json();
  };

  await pollOnce({ clientId: "us-poll-1", siteId: "gemini", open: false, loggedIn: false, waitMs: 40 });
  const unopenedProv = await (await fetch(`${server.url}/api/providers`)).json();
  const geminiUnopened = unopenedProv.profiles.find((p) => p.provider === "web" && p.id === "gemini");
  assert.equal(geminiUnopened?.online, false);

  await pollOnce({ clientId: "us-poll-1", siteId: "gemini", open: true, loggedIn: true, waitMs: 40 });
  await waitFor(async () => {
    const p = await (await fetch(`${server.url}/api/providers`)).json();
    return p.profiles.find((x) => x.provider === "web" && x.id === "gemini")?.online === true;
  });

  const receivedCommands = [];
  pollTask = (async () => {
    while (!stopPolling) {
      try {
        const data = await pollOnce({ clientId: "us-poll-1", siteId: "gemini", open: true, loggedIn: true, waitMs: 400 });
        for (const cmd of data.commands || []) {
          receivedCommands.push(cmd);
        }
      } catch (err) {
        if (stopPolling) break;
        throw err;
      }
    }
  })();

  const started = await server.hub.startThread({
    provider: "web",
    profileId: "gemini",
    cwd: root,
    text: "long task to interrupt",
  });
  const promptCmd = await waitFor(() => receivedCommands.find((c) => c.type === "send_prompt"));
  assert.ok(promptCmd?.requestId);

  await server.hub.interrupt({ threadId: started.thread.id });
  const interruptCmd = await waitFor(() => receivedCommands.find((c) => c.type === "interrupt" && c.requestId === promptCmd.requestId));
  assert.equal(interruptCmd.requestId, promptCmd.requestId);

  const settled = await waitFor(async () => {
    const r = await server.hub.readThread(started.thread.id, { detail: "full" });
    return r.thread.turns[0]?.status === "interrupted" ? r.thread : null;
  });
  assert.equal(settled.turns[0].status, "interrupted");
  stopPolling = true;
  await pollTask;
});
