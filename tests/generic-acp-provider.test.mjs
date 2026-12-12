import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { chmod, mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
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

test("GenericAcpProvider evicts the least recently used idle client without closing active clients", async (t) => {
  const root = await mkdtemp(resolve(os.tmpdir(), "ac-generic-acp-lru-"));
  const processes = [];
  const events = [];
  await writeFile(resolve(root, "acp-threads-gemini.json"), JSON.stringify({
    version: 1,
    threads: ["active", "first", "second", "newest"].map((rawId) => ({
      rawId, cwd: root, model: "default", permissionMode: "workspace", turns: [],
    })),
  }));
  const provider = new GenericAcpProvider({
    spec: { id: "gemini", binaryName: "gemini", envVar: "GEMINI_BIN" },
    env: { ...process.env, GEMINI_BIN: MOCK_ACP_CLI },
    dataDir: root,
    maxClients: 3,
    idleClientTtlMs: 0,
    spawnImpl: (...args) => {
      const proc = spawn(...args);
      processes.push(proc);
      return proc;
    },
    onEvent: (event) => events.push(event),
  });
  t.after(async () => {
    await provider.close();
    await rm(root, { recursive: true, force: true });
  });

  await provider.sendTurn({ rawId: "active", text: "[MOCK_ACP_SLOW]" });
  for (const rawId of ["first", "second", "first", "newest"]) {
    const sent = await provider.sendTurn({ rawId, text: "refresh usage" });
    await waitFor(() => events.some((event) => event.turnId === sent.turn.id && event.type === "turn_completed"));
  }

  await waitFor(() => processes[2].exitCode !== null || processes[2].signalCode !== null);
  assert.equal(processes.length, 4);
  for (const index of [0, 1, 3]) {
    assert.equal(processes[index].exitCode, null);
    assert.equal(processes[index].signalCode, null);
  }
  assert.equal((await provider.getActivity("default", "active")).live, true);
  await provider.interrupt({ rawId: "active" });
  await waitFor(() => events.some((event) => event.rawId === "active" && event.type === "turn_completed"));
});

test("GenericAcpProvider automatically closes idle clients after idleClientTtlMs", async (t) => {
  const root = await mkdtemp(resolve(os.tmpdir(), "ac-generic-acp-idle-"));
  let proc;
  const provider = new GenericAcpProvider({
    spec: { id: "gemini", binaryName: "gemini", envVar: "GEMINI_BIN" },
    env: { ...process.env, GEMINI_BIN: MOCK_ACP_CLI },
    dataDir: root,
    idleClientTtlMs: 150,
    spawnImpl: (...args) => (proc = spawn(...args)),
  });
  t.after(async () => {
    await provider.close();
    await rm(root, { recursive: true, force: true });
  });

  await provider.startThread({ cwd: root });
  assert.equal(proc.exitCode, null);
  assert.equal(proc.signalCode, null);
  await waitFor(() => proc.exitCode !== null || proc.signalCode !== null);
});

test("GenericAcpProvider protects concurrent startThread preparation from LRU and idle TTL eviction", async (t) => {
  const root = await mkdtemp(resolve(os.tmpdir(), "ac-generic-acp-busy-"));
  const mockCli = resolve(root, "slow-acp.mjs");
  await writeFile(mockCli, `#!/usr/bin/env node
import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin });
rl.on("close", () => process.exit(0));
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  const reply = (result) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }) + "\\n");
  if (msg.method === "initialize") reply({ protocolVersion: 1 });
  else if (msg.method === "session/new") setTimeout(() => reply({ sessionId: "session-" + process.pid }), 100);
  else if (msg.method === "session/set_config_option") setTimeout(() => reply({}), 100);
});
`, { mode: 0o755 });
  const provider = new GenericAcpProvider({
    spec: { id: "gemini", binaryName: "gemini", envVar: "GEMINI_BIN" },
    env: { ...process.env, GEMINI_BIN: mockCli },
    dataDir: root,
    maxClients: 1,
    idleClientTtlMs: 20,
  });
  t.after(async () => {
    await provider.close();
    await rm(root, { recursive: true, force: true });
  });

  const results = await Promise.all([
    provider.startThread({ cwd: root, model: "mock-pro" }),
    provider.startThread({ cwd: root, model: "mock-pro" }),
  ]);
  assert.notEqual(results[0].thread.rawId, results[1].thread.rawId);
  assert.equal((await provider.listThreads()).length, 2);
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

test("GenericAcpProvider and ProviderHub support steer and queued-turn steer on active OpenCode sessions", async (t) => {
  const root = await mkdtemp(resolve(os.tmpdir(), "ac-generic-acp-steer-"));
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
    MOCK_ACP_AGENT_NAME: "opencode-mock",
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

  // 1. Direct steer interrupts active slow turn and starts the follow-up turn; non-steer still rejects with 409 thread_busy.
  const started = await hub.startThread({
    provider: "opencode",
    profileId: "default",
    cwd: root,
    text: "先慢跑 [MOCK_ACP_SLOW]",
    permissionMode: "workspace",
  });
  const threadId = started.thread.id;
  await waitFor(async () => {
    const r = await hub.readThread(threadId).catch(() => null);
    return r?.thread?.live === true && JSON.stringify(r?.thread?.turns?.[0] || {}).includes("慢任务开始");
  });

  await assert.rejects(
    () => hub.sendTurn({ threadId, text: "非引导发送应冲突", steer: false }),
    (err) => err?.status === 409 && err?.code === "thread_busy",
  );

  const directSteered = await hub.sendTurn({
    threadId,
    text: "直接引导改需求",
    steer: true,
  });
  assert.equal(directSteered.turn.status, "inProgress");
  await waitFor(async () => {
    const r = await hub.readThread(threadId).catch(() => null);
    return r?.thread?.turns?.length >= 2 && r.thread.turns[1].status === "completed";
  });
  const afterDirectSteer = await hub.readThread(threadId);
  assert.equal(afterDirectSteer.thread.turns[0].status, "interrupted");
  assert.match(JSON.stringify(afterDirectSteer.thread.turns[1]), /直接引导改需求/);

  // 2. Queued turn steer delivers immediately while OpenCode is running and removes the entry from queue.
  await hub.sendTurn({ threadId, text: "第二轮慢跑 [MOCK_ACP_SLOW]" });
  await waitFor(async () => {
    const r = await hub.readThread(threadId).catch(() => null);
    return r?.thread?.live === true && JSON.stringify(r?.thread?.turns?.[2] || {}).includes("慢任务开始");
  });

  const queued = await hub.queueTurn({ threadId, text: "排队后通过引导优先执行" });
  assert.equal(queued.items.length, 1);

  const queueSteerRes = await hub.steerQueuedTurn(threadId, queued.entry.id);
  assert.equal(queueSteerRes.ok, true);
  assert.equal(queueSteerRes.steered, true);
  assert.equal(queueSteerRes.items.length, 0);

  await waitFor(async () => {
    const r = await hub.readThread(threadId).catch(() => null);
    return r?.thread?.turns?.length >= 4 && r.thread.turns[3].status === "completed";
  });
  const afterQueueSteer = await hub.readThread(threadId);
  assert.equal(afterQueueSteer.thread.turns[2].status, "interrupted");
  assert.match(JSON.stringify(afterQueueSteer.thread.turns[3]), /排队后通过引导优先执行/);
});

test("GenericAcpProvider force-releases hung session/cancel without clearing a subsequent turn", async (t) => {
  const root = await mkdtemp(resolve(os.tmpdir(), "ac-generic-acp-hang-"));
  const dataDir = resolve(root, "data");
  await mkdir(dataDir, { recursive: true });
  t.after(() => rm(root, { recursive: true, force: true }));

  const events = [];
  const provider = new GenericAcpProvider({
    spec: { id: "opencode", label: "OpenCode", short: "OpenCode", binaryName: "opencode", envVar: "OPENCODE_BIN", acpArgs: ["acp"] },
    env: { ...process.env, HOME: root, USERPROFILE: root, OPENCODE_BIN: MOCK_ACP_CLI, MOCK_ACP_AGENT_NAME: "opencode-mock" },
    dataDir,
    onEvent: (evt) => events.push(evt),
  });
  t.after(() => provider.close());

  const started = await provider.startThread({ cwd: root, text: "卡住任务 [MOCK_ACP_HANG_CANCEL]" });
  const rawId = started.thread.rawId;
  await waitFor(() => events.some((e) => e.rawId === rawId && e.type === "stream_delta" && String(e.delta).includes("卡住且忽略取消")));

  const intRes = await provider.interrupt({ rawId, waitMs: 80, forceRelease: true });
  assert.equal(intRes.ok, true);
  assert.equal(intRes.forceReleased, true);
  assert.equal((await provider.getActivity("default", rawId)).live, false);

  const recovered = await provider.sendTurn({ rawId, text: "强释放后继续" });
  assert.equal(recovered.turn.status, "inProgress");
  await waitFor(() => events.some((e) => e.turnId === recovered.turn.id && e.type === "turn_completed" && e.status === "completed"));
  const afterRecover = await provider.readThread("default", rawId);
  assert.equal(afterRecover.thread.turns[0].status, "interrupted");
  assert.equal(afterRecover.thread.turns[1].status, "completed");
  assert.match(JSON.stringify(afterRecover.thread.turns[1]), /强释放后继续/);
});

test("GenericAcpProvider keeps active streaming turns alive past promptTimeoutMs and recovers cleanly after idle timeout", async (t) => {
  const root = await mkdtemp(resolve(os.tmpdir(), "ac-generic-acp-timeout-"));
  const dataDir = resolve(root, "data");
  const cancelLog = resolve(root, "cancel.log");
  const pidLog = resolve(root, "pid.log");
  await mkdir(dataDir, { recursive: true });
  t.after(() => rm(root, { recursive: true, force: true }));

  const events = [];
  const provider = new GenericAcpProvider({
    spec: { id: "opencode", label: "OpenCode", short: "OpenCode", binaryName: "opencode", envVar: "OPENCODE_BIN", acpArgs: ["acp"] },
    env: {
      ...process.env,
      HOME: root,
      USERPROFILE: root,
      OPENCODE_BIN: MOCK_ACP_CLI,
      MOCK_ACP_AGENT_NAME: "opencode-mock",
      MOCK_ACP_CANCEL_LOG: cancelLog,
      MOCK_ACP_PID_LOG: pidLog,
    },
    dataDir,
    promptTimeoutMs: 140,
    onEvent: (evt) => events.push(evt),
  });
  t.after(() => provider.close());

  // 1. Streaming updates every 45ms (~225ms total > 140ms idle timeout) must NOT falsely time out.
  const started = await provider.startThread({ cwd: root, text: "长任务 [MOCK_ACP_STREAM_SLOW]" });
  const rawId = started.thread.rawId;
  await waitFor(() => events.some((e) => e.turnId === started.turn.id && e.type === "turn_completed"));
  const afterStream = await provider.readThread("default", rawId);
  assert.equal(afterStream.thread.turns[0].status, "completed");
  assert.match(JSON.stringify(afterStream.thread.turns[0]), /进度5/);

  // 2. Truly silent hang hits idle timeout, sends session/cancel, recycles the stuck child process,
  //    and allows immediate follow-up turn without "Session already has an active ACP prompt".
  const hung = await provider.sendTurn({ rawId, text: "彻底卡死 [MOCK_ACP_SILENT_HANG]" });
  await waitFor(() => events.some((e) => e.turnId === hung.turn.id && e.type === "turn_completed"));
  const afterTimeout = await provider.readThread("default", rawId);
  assert.equal(afterTimeout.thread.turns[1].status, "failed");
  assert.match(afterTimeout.thread.turns[1].error?.message || "", /OpenCode ACP 请求超时 \(session\/prompt\)/);
  assert.ok(existsSync(cancelLog));
  assert.match(readFileSync(cancelLog, "utf8"), new RegExp(rawId));

  const resumed = await provider.sendTurn({ rawId, text: "继续完成刚才中断的步骤" });
  await waitFor(() => events.some((e) => e.turnId === resumed.turn.id && e.type === "turn_completed"));
  const afterResume = await provider.readThread("default", rawId);
  assert.equal(afterResume.thread.turns[2].status, "completed");
  assert.match(JSON.stringify(afterResume.thread.turns[2]), /继续完成刚才中断的步骤/);

  const pids = readFileSync(pidLog, "utf8").trim().split(/\s+/).filter(Boolean);
  assert.equal(pids.length, 3);
  assert.equal(pids[0], pids[1]);
  assert.notEqual(pids[1], pids[2]);
});

test("GenericAcpProvider auto-recycles client once when remote reports Session already has an active ACP prompt", async (t) => {
  const root = await mkdtemp(resolve(os.tmpdir(), "ac-generic-acp-stale-"));
  const dataDir = resolve(root, "data");
  const staleFlag = resolve(root, "stale-once");
  const pidLog = resolve(root, "pid.log");
  await mkdir(dataDir, { recursive: true });
  await writeFile(staleFlag, "1");
  t.after(() => rm(root, { recursive: true, force: true }));

  const events = [];
  const provider = new GenericAcpProvider({
    spec: { id: "opencode", label: "OpenCode", short: "OpenCode", binaryName: "opencode", envVar: "OPENCODE_BIN", acpArgs: ["acp"] },
    env: {
      ...process.env,
      HOME: root,
      USERPROFILE: root,
      OPENCODE_BIN: MOCK_ACP_CLI,
      MOCK_ACP_AGENT_NAME: "opencode-mock",
      MOCK_ACP_STALE_ONCE_FILE: staleFlag,
      MOCK_ACP_PID_LOG: pidLog,
    },
    dataDir,
    onEvent: (evt) => events.push(evt),
  });
  t.after(() => provider.close());

  const started = await provider.startThread({ cwd: root, text: "第一轮正常完成" });
  const rawId = started.thread.rawId;
  await waitFor(() => events.some((e) => e.turnId === started.turn.id && e.type === "turn_completed" && e.status === "completed"));

  const retried = await provider.sendTurn({ rawId, text: "残留锁重试 [MOCK_ACP_STALE_ACTIVE]" });
  await waitFor(() => events.some((e) => e.turnId === retried.turn.id && e.type === "turn_completed"));
  const afterRetry = await provider.readThread("default", rawId);
  assert.equal(afterRetry.thread.turns[1].status, "completed");
  assert.match(JSON.stringify(afterRetry.thread.turns[1]), /残留锁重试/);

  const pids = readFileSync(pidLog, "utf8").trim().split(/\s+/).filter(Boolean);
  assert.equal(pids.length, 3);
  assert.equal(pids[0], pids[1]);
  assert.notEqual(pids[1], pids[2]);
});

test("GenericAcpProvider probeProfile does not evict warm session clients, recycleIdleClients honors busyClients, and large inline images offload", async (t) => {
  const root = await mkdtemp(join(os.tmpdir(), "ac-acp-pool-safe-"));
  const binDir = join(root, "bin");
  const dataDir = join(root, "data");
  const projectDir = join(root, "project");
  await mkdir(binDir, { recursive: true });
  await mkdir(dataDir, { recursive: true });
  await mkdir(projectDir, { recursive: true });
  t.after(async () => { await rm(root, { recursive: true, force: true }); });

  await createMockShim(binDir, "opencode");
  const env = {
    PATH: [binDir, dirname(process.execPath)].join(delimiter),
    HOME: root,
    MOCK_ACP_NEW_SESSION_DELAY_MS: "180",
  };
  const spec = discoverAutoAcpSpecs({ dataDir, env }).find((s) => s.id === "opencode");
  const provider = new GenericAcpProvider({ spec, dataDir, env, maxClients: 1 });
  t.after(async () => { await provider.close(); });

  // Concurrent recycleIdleClients during startThread newSession must NOT kill the preparing client
  const starting = provider.startThread({ cwd: projectDir, text: "" });
  await new Promise((r) => setTimeout(r, 40));
  await provider.recycleIdleClients();
  const started = await starting;
  assert.ok(started.thread.rawId);

  // Send a >64KB valid SVG attachment so it offloads to localImage in acp-threads-opencode.json
  const svgBody = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><rect width="100" height="100"/></svg>${" ".repeat(70 * 1024)}`;
  const svgDataUrl = `data:image/svg+xml;base64,${Buffer.from(svgBody, "utf8").toString("base64")}`;
  await provider.sendTurn({ rawId: started.thread.rawId, text: "check pid", images: [{ name: "icon.svg", dataUrl: svgDataUrl }] });
  let firstTurnMsg = "";
  for (let i = 0; i < 60; i += 1) {
    const read = await provider.readThread("default", started.thread.rawId);
    const turn = read.thread.turns.at(-1);
    if (turn?.status === "completed") {
      firstTurnMsg = turn.items.find((x) => x.type === "agentMessage")?.text || "";
      assert.equal(turn.items[0].content[1].type, "localImage");
      assert.match(turn.items[0].content[1].path, /\.svg$/);
      break;
    }
    await new Promise((r) => setTimeout(r, 25));
  }
  const pidMatch1 = firstTurnMsg.match(/pid=(\d+)/);

  // probeProfile with maxClients: 1 must NOT evict the warm session client
  const probeRes = await provider.probeProfile("default");
  assert.equal(probeRes.ok, true);

  await provider.sendTurn({ rawId: started.thread.rawId, text: "check pid again" });
  let secondTurnMsg = "";
  for (let i = 0; i < 60; i += 1) {
    const read = await provider.readThread("default", started.thread.rawId);
    const turn = read.thread.turns.at(-1);
    if (turn?.status === "completed" && read.thread.turns.length >= 2) {
      secondTurnMsg = turn.items.find((x) => x.type === "agentMessage")?.text || "";
      break;
    }
    await new Promise((r) => setTimeout(r, 25));
  }
  const pidMatch2 = secondTurnMsg.match(/pid=(\d+)/);
  if (pidMatch1 && pidMatch2) {
    assert.equal(pidMatch1[1], pidMatch2[1], "warm client PID should survive probeProfile");
  }
});
