import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { chmod, mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { formatCompositeThreadId, isValidProvider } from "../src/composite-id.mjs";
import { ProviderHub } from "../src/provider-hub.mjs";
import { discoverAutoAcpSpecs, loadCustomCliSpecs } from "../src/providers/generic-acp-catalog.mjs";
import { GenericAcpProvider } from "../src/providers/generic-acp-provider.mjs";
import { TerminalService } from "../src/terminal-service.mjs";
import { createThreadMetaStore } from "../src/thread-meta-store.mjs";

const MOCK_ACP_CLI = fileURLToPath(new URL("./helpers/mock-acp-cli.mjs", import.meta.url));

function waitFor(predicate, timeoutMs = 8_000) {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolveWait, rejectWait) => {
    const check = async () => {
      try {
        const val = await predicate();
        if (val) return resolveWait(val);
      } catch {
        // Keep waiting until deadline.
      }
      if (Date.now() > deadline) return rejectWait(new Error("等待条件超时"));
      setTimeout(() => void check(), 25);
    };
    void check();
  });
}

async function createMockShim(binDir, name) {
  const target = join(binDir, name);
  const script = `#!/bin/sh\nexec "${process.execPath}" "${MOCK_ACP_CLI}" "$@"\n`;
  await writeFile(target, script, { encoding: "utf8", mode: 0o755 });
  await chmod(target, 0o755);
  return target;
}

test("discoverAutoAcpSpecs detects installed catalog CLIs and applies custom-clis.json overrides & disabling", async (t) => {
  const root = await mkdtemp(resolve(os.tmpdir(), "ac-generic-acp-discover-"));
  const binDir = resolve(root, "bin");
  const dataDir = resolve(root, "data");
  await Promise.all([
    mkdir(binDir, { recursive: true }),
    mkdir(dataDir, { recursive: true }),
  ]);
  t.after(() => rm(root, { recursive: true, force: true }));

  await createMockShim(binDir, "gemini");
  await createMockShim(binDir, "opencode");
  await createMockShim(binDir, "kimi");
  await createMockShim(binDir, "codebuddy");
  await createMockShim(binDir, "iflow");
  await createMockShim(binDir, "vibe-acp");
  await createMockShim(binDir, "myagent");

  const env = {
    HOME: root,
    USERPROFILE: root,
    PATH: `${binDir}:${process.env.PATH || "/usr/bin:/bin"}`,
  };

  const isolatedResolve = ({ binaryName }) => {
    if (!binaryName) return null;
    const p = join(binDir, binaryName);
    return existsSync(p) ? p : null;
  };

  // Without custom-clis.json, only installed catalog CLIs are discovered.
  const baseDiscovered = discoverAutoAcpSpecs({ env, dataDir, resolveImpl: isolatedResolve });
  assert.deepEqual(baseDiscovered.map((s) => s.id), ["gemini", "opencode", "kimi", "codebuddy", "iflow", "vibe"]);
  assert.equal(baseDiscovered[0].autoDiscovered, true);

  // With custom-clis.json: disable gemini/iflow/vibe, customize opencode, add myagent, reject reserved 'codex' and 'all'.
  await writeFile(resolve(dataDir, "custom-clis.json"), JSON.stringify({
    version: 1,
    providers: [
      { id: "gemini", enabled: false },
      { id: "iflow", enabled: false },
      { id: "vibe", enabled: false },
      { id: "kimi", enabled: false },
      { id: "codebuddy", enabled: false },
      { id: "opencode", label: "OpenCode Pro", models: ["opencode/fast", "opencode/deep"], defaultModel: "opencode/fast" },
      { id: "myagent", label: "My Agent", binary: "myagent", acpArgs: ["--acp"], models: ["m1"] },
      { id: "codex", label: "Shadow Codex", binary: "codex" },
      { id: "all", label: "All", binary: "all" },
    ],
  }), "utf8");

  const customSpecs = loadCustomCliSpecs(dataDir);
  assert.equal(customSpecs.some((s) => s.id === "codex" || s.id === "all"), false);

  const customized = discoverAutoAcpSpecs({ env, dataDir, resolveImpl: isolatedResolve });
  assert.deepEqual(customized.map((s) => s.id), ["opencode", "myagent"]);
  const opencodeSpec = customized.find((s) => s.id === "opencode");
  assert.equal(opencodeSpec.label, "OpenCode Pro");
  assert.equal(opencodeSpec.autoDiscovered, true);
  assert.equal(opencodeSpec.customConfigured, true);
  const myAgentSpec = customized.find((s) => s.id === "myagent");
  assert.equal(myAgentSpec.customConfigured, true);
  assert.equal(myAgentSpec.autoDiscovered, false);
  assert.equal(isValidProvider("gemini"), true);
});

test("GenericAcpProvider runs full ACP lifecycle, approvals, fs/terminal handlers, and fallback when session/load is unsupported", async (t) => {
  const root = await mkdtemp(resolve(os.tmpdir(), "ac-generic-acp-life-"));
  const dataDir = resolve(root, "data");
  const workDir = resolve(root, "workspace");
  await Promise.all([
    mkdir(dataDir, { recursive: true }),
    mkdir(workDir, { recursive: true }),
  ]);
  const sampleFile = resolve(workDir, "hello.txt");
  await writeFile(sampleFile, "hello generic acp\n", "utf8");
  t.after(() => rm(root, { recursive: true, force: true }));

  const events = [];
  const serverRequests = [];
  const env = {
    ...process.env,
    HOME: root,
    USERPROFILE: root,
    GEMINI_BIN: MOCK_ACP_CLI,
    MOCK_ACP_AGENT_NAME: "gemini-mock",
  };
  const spec = {
    id: "gemini",
    label: "Gemini CLI",
    short: "Gemini",
    binaryName: "gemini",
    envVar: "GEMINI_BIN",
    acpArgs: ["--acp"],
    loginArgs: [],
    autoDiscovered: true,
  };

  const provider = new GenericAcpProvider({
    spec,
    env,
    dataDir,
    onEvent: (evt) => events.push(evt),
    onServerRequest: (req) => serverRequests.push(req),
  });
  t.after(() => provider.close());

  const probe = await provider.probeProfile("default");
  assert.equal(probe.ok, true);
  assert.equal(probe.agentInfo?.name, "gemini-mock");

  // 1. Start thread -> captures available models & completes streaming turn
  const started = await provider.startThread({
    profileId: "default",
    cwd: workDir,
    text: "请总结这个项目",
    model: "mock-pro",
    permissionMode: "safe",
  });
  const rawId = started.thread.rawId;
  await waitFor(() => events.find((e) => e.rawId === rawId && e.type === "turn_completed"));

  const models = await provider.listModels("default");
  assert.deepEqual(models.map((m) => m.id), ["mock-fast", "mock-pro"]);

  const afterFirst = await provider.readThread("default", rawId);
  const agentMsgs = afterFirst.thread.turns[0].items.filter((i) => i.type === "agentMessage");
  assert.match(agentMsgs.map((i) => i.text).join(""), /gemini-mock:mock-pro/);
  assert.ok(afterFirst.thread.turns[0].items.some((i) => i.type === "reasoning"));
  assert.ok(afterFirst.thread.turns[0].items.some((i) => i.type === "mcpToolCall"));

  // 2. Permission request routing
  await provider.sendTurn({ profileId: "default", rawId, text: "Run [MOCK_ACP_ASK_PERMISSION]" });
  const permReq = await waitFor(() => serverRequests.find((r) => r.method === "session/request_permission"));
  provider.respondServerRequest("default", permReq, { decision: "accept" });
  await waitFor(() => events.filter((e) => e.rawId === rawId && e.type === "turn_completed").length >= 2);
  const afterPerm = await provider.readThread("default", rawId);
  assert.match(JSON.stringify(afterPerm.thread.turns[1]), /allow_once/);

  // 3. FS read & Terminal creation with path sandbox and user confirmation
  await provider.sendTurn({ profileId: "default", rawId, text: `Read [MOCK_ACP_FS_READ:${sampleFile}]` });
  await waitFor(() => events.filter((e) => e.rawId === rawId && e.type === "turn_completed").length >= 3);
  const afterFs = await provider.readThread("default", rawId);
  assert.match(JSON.stringify(afterFs.thread.turns[2]), /hello generic acp/);

  await provider.sendTurn({ profileId: "default", rawId, text: "Exec [MOCK_ACP_TERMINAL]" });
  const opReq = await waitFor(() => serverRequests.find((r) => r.method === "client/operation"));
  provider.respondServerRequest("default", opReq, { decision: "accept" });
  await waitFor(() => events.filter((e) => e.rawId === rawId && e.type === "turn_completed").length >= 4);
  const afterTerm = await provider.readThread("default", rawId);
  assert.match(JSON.stringify(afterTerm.thread.turns[3]), /mock-term-output/);

  // 4. Slow prompt interrupt
  await provider.sendTurn({ profileId: "default", rawId, text: "Wait [MOCK_ACP_SLOW]" });
  await waitFor(() => events.some((e) => e.rawId === rawId && e.type === "stream_delta" && String(e.delta).includes("慢任务开始")));
  await provider.interrupt({ rawId });
  await waitFor(() => events.filter((e) => e.rawId === rawId && e.type === "turn_completed").length >= 5);
  const afterInterrupt = await provider.readThread("default", rawId);
  assert.equal(afterInterrupt.thread.turns[4].status, "interrupted");

  // 5. Embedded terminal login
  const terminals = new TerminalService({ env });
  t.after(() => terminals.closeAll());
  const loginRes = await provider.startProfileLogin("default", {
    mode: "embedded",
    createLoginTerminal: (opts) => terminals.createSession({ ...opts, kind: "login" }),
  });
  assert.equal(loginRes.ok, true);
  assert.equal(loginRes.mode, "embedded");

  // 6. Fallback when session/load is unsupported on restart
  await provider.closeThreadClient(rawId);
  const envNoLoad = { ...env, MOCK_ACP_UNSUPPORTED_LOAD: "1" };
  const restartedProvider = new GenericAcpProvider({
    spec,
    env: envNoLoad,
    dataDir,
    onEvent: (evt) => events.push(evt),
    onServerRequest: (req) => serverRequests.push(req),
  });
  t.after(() => restartedProvider.close());

  const resumed = await restartedProvider.sendTurn({
    profileId: "default",
    rawId,
    text: "继续上一轮",
  });
  assert.equal(resumed.turn.status, "inProgress");
  await waitFor(() => events.filter((e) => e.rawId === rawId && e.type === "turn_completed").length >= 6);
  const afterFallback = await restartedProvider.readThread("default", rawId);
  assert.equal(afterFallback.thread.turns.length, 6);
  assert.match(JSON.stringify(afterFallback.thread.turns[5]), /请总结这个项目|继续上一轮/);
});

test("ProviderHub auto-discovers CLIs at startup, indexes mirrored threads, and supports hot rescan", async (t) => {
  const root = await mkdtemp(resolve(os.tmpdir(), "ac-generic-acp-hub-"));
  const binDir = resolve(root, "bin");
  const dataDir = resolve(root, "data");
  await Promise.all([
    mkdir(binDir, { recursive: true }),
    mkdir(dataDir, { recursive: true }),
  ]);
  t.after(() => rm(root, { recursive: true, force: true }));

  const opencodeBin = await createMockShim(binDir, "opencode");

  const env = {
    HOME: root,
    USERPROFILE: root,
    PATH: binDir,
    OPENCODE_BIN: opencodeBin,
    AGENT_CONTROL_AUTO_INSTALL_CLI: "0",
    AGENT_CONTROL_ZCODE_HOME: resolve(root, "zcode"),
    AGENT_CONTROL_AGY_APP_DATA_DIRS: JSON.stringify([{ id: "cli", label: "Agy", home: resolve(root, "agy"), profileType: "cli" }]),
    AGENT_CONTROL_GROK_HOMES: JSON.stringify([{ id: "default", label: "Grok", home: resolve(root, "grok") }]),
  };

  const hub = new ProviderHub({
    env,
    dataDir,
    autoMaintainClis: false,
    enableQueueDrain: false,
  });
  await hub.init();
  t.after(() => hub.close());

  const summary = await hub.listProvidersAndProfiles();
  const opencodeMeta = summary.providers.find((p) => p.id === "opencode");
  assert.ok(opencodeMeta);
  assert.equal(opencodeMeta.installed, true);
  assert.equal(opencodeMeta.autoDiscovered, true);
  assert.equal(summary.cliStatus.opencode.autoDiscovered, true);
  assert.equal(summary.cliStatus.opencode.cliInstalled, true);

  // Start a turn on auto-discovered opencode and verify full-text search indexes acp-threads-opencode.json
  const started = await hub.startThread({
    provider: "opencode",
    profileId: "default",
    cwd: root,
    text: "搜索关键字 ZebraQuantum123",
    permissionMode: "turbo",
  });
  assert.ok(started.thread.id.startsWith(formatCompositeThreadId("opencode", "default", "acp-sess-").slice(0, 17)));
  await waitFor(async () => {
    const r = await hub.readThread(started.thread.id).catch(() => null);
    return r?.thread?.turns?.[0]?.status === "completed";
  });

  await hub.syncSearchIndexNow();
  const searchRes = await hub.searchThreads({ query: "ZebraQuantum123", provider: "opencode" });
  assert.ok(searchRes.threads.some((t) => t.id === started.thread.id));

  // Install a new CLI on PATH later and hot-rescan
  await createMockShim(binDir, "auggie");
  const rescanRes = await hub.rescanAutoProviders();
  assert.ok(rescanRes.added.includes("auggie"));
  assert.ok(rescanRes.providers.some((p) => p.id === "auggie" && p.installed));
  assert.equal(rescanRes.cliStatus.auggie.cliInstalled, true);
});

test("computerUseAcpMcp setting defaults false, persists, and forwards cua-driver mcpServers on ACP session/new", async (t) => {
  const root = await mkdtemp(resolve(os.tmpdir(), "ac-generic-acp-mcp-"));
  const dataDir = resolve(root, "data");
  const binDir = resolve(root, "bin");
  await Promise.all([mkdir(dataDir, { recursive: true }), mkdir(binDir, { recursive: true })]);
  let hub = null;
  t.after(async () => {
    await hub?.close?.();
    await rm(root, { recursive: true, force: true });
  });

  const metaStore = createThreadMetaStore({ filePath: resolve(dataDir, "thread-meta.json") });
  assert.equal(metaStore.getSettings().computerUseAcpMcp, false);
  const updatedSettings = await metaStore.setSettings({ computerUseAcpMcp: true });
  assert.equal(updatedSettings.computerUseAcpMcp, true);

  const traceFile = resolve(root, "acp-session-trace.jsonl");
  const recorderCli = resolve(binDir, "mock-acp-record.mjs");
  await writeFile(recorderCli, `#!/usr/bin/env node
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
const tracePath = process.env.MOCK_ACP_TRACE_FILE;
const rl = createInterface({ input: process.stdin });
rl.on("close", () => process.exit(0));
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (tracePath) appendFileSync(tracePath, JSON.stringify(msg) + "\\n");
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } }) + "\\n");
  } else if (msg.method === "session/new") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "rec-sess-1" } }) + "\\n");
  } else if (msg.method === "session/load" || msg.method === "session/set_config_option" || msg.method === "session/set_model") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }) + "\\n");
  } else if (msg.method === "session/prompt") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } }) + "\\n");
  }
});
`, { mode: 0o755 });
  await chmod(recorderCli, 0o755);

  const cuaFakeBin = resolve(binDir, "cua-driver");
  await writeFile(cuaFakeBin, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  await chmod(cuaFakeBin, 0o755);

  const geminiShim = resolve(binDir, "gemini");
  await writeFile(geminiShim, `#!/bin/sh\nexec "${process.execPath}" "${recorderCli}" "$@"\n`, { mode: 0o755 });
  await chmod(geminiShim, 0o755);

  const env = {
    HOME: root,
    USERPROFILE: root,
    PATH: binDir,
    GEMINI_BIN: geminiShim,
    CUA_DRIVER_BIN: cuaFakeBin,
    MOCK_ACP_TRACE_FILE: traceFile,
    AGENT_CONTROL_AUTO_INSTALL_CLI: "0",
    AGENT_CONTROL_ZCODE_HOME: resolve(root, "zcode"),
    AGENT_CONTROL_AGY_APP_DATA_DIRS: JSON.stringify([{ id: "cli", label: "Agy", home: resolve(root, "agy"), profileType: "cli" }]),
    AGENT_CONTROL_GROK_HOMES: JSON.stringify([{ id: "default", label: "Grok", home: resolve(root, "grok") }]),
  };

  hub = new ProviderHub({
    env,
    dataDir,
    autoMaintainClis: false,
    enableQueueDrain: false,
  });
  await hub.init();

  await hub.setSettings({ computerUseAcpMcp: true });
  const started = await hub.startThread({
    provider: "gemini",
    profileId: "default",
    cwd: root,
    text: "hello",
    permissionMode: "workspace",
  });
  await waitFor(async () => {
    const r = await hub.readThread(started.thread.id).catch(() => null);
    return r?.thread?.turns?.[0]?.status === "completed";
  });

  const { readFileSync } = await import("node:fs");
  const lines = readFileSync(traceFile, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  const sessionNew = lines.find((m) => m.method === "session/new");
  assert.ok(sessionNew);
  assert.deepEqual(sessionNew.params.mcpServers, [
    { name: "cua-driver", command: cuaFakeBin, args: ["mcp"], env: [] },
  ]);
});
