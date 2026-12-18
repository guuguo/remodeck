import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import vm from "node:vm";
import { renderMcpPermissions } from "../public/mcp-permissions.js";
import { createAgentControlServer } from "../src/server.mjs";
import { buildExtensionZipBuffer, buildUserscriptSource } from "../src/web-bridge-pack.mjs";

const EXTENSION_DIR = fileURLToPath(new URL("../extensions/remodeck-web-bridge", import.meta.url));

async function waitFor(fn, timeoutMs = 5000, intervalMs = 25) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await fn();
    if (val) return val;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error("Timed out waiting for condition");
}

test("buildExtensionZipBuffer produces valid Store ZIP with icons, pair-bridge, and zero cookies permission", async () => {
  const pkg = await buildExtensionZipBuffer(EXTENSION_DIR);
  assert.match(pkg.filename, /^remodeck-web-bridge-v[\d.]+\.zip$/);
  assert.equal(pkg.buffer.subarray(0, 4).toString("binary"), "PK\x03\x04");
  for (const required of [
    "manifest.json",
    "adapters.js",
    "content.js",
    "background.js",
    "pair-bridge.js",
    "popup.html",
    "popup.js",
    "icons/icon16.png",
    "icons/icon32.png",
    "icons/icon48.png",
    "icons/icon128.png",
  ]) {
    assert.ok(pkg.files.includes(required), `missing ${required} in zip`);
  }
  assert.equal(pkg.files.some((f) => f.includes(".DS_Store")), false);
  const text = pkg.buffer.toString("latin1");
  assert.ok(text.includes("pair-bridge.js"));
});

test("buildUserscriptSource embeds adapters, config, valid JS syntax, and matching domains", async () => {
  const fakeToken = "rdwb_" + "a".repeat(48);
  const source = await buildUserscriptSource({
    extensionDir: EXTENSION_DIR,
    port: 43319,
    token: fakeToken,
    host: "127.0.0.1",
  });
  assert.match(source, /^\/\/ ==UserScript==/);
  assert.match(source, /@match\s+https:\/\/gemini\.google\.com\/\*/);
  assert.match(source, /@match\s+https:\/\/aistudio\.google\.com\/\*/);
  assert.match(source, /@match\s+https:\/\/chatgpt\.com\/\*/);
  assert.match(source, /@grant\s+GM_xmlhttpRequest/);
  assert.match(source, /http:\/\/127\.0\.0\.1:43319/);
  assert.ok(source.includes(fakeToken));
  assert.doesNotThrow(() => new vm.Script(source));
  const content = await readFile(resolve(EXTENSION_DIR, "content.js"), "utf8");
  for (const script of [content, source]) {
    assert.doesNotMatch(script, /execCommand\s*\(\s*["']insertText["']/);
  }
});

test("content bridge preserves multiline Quill prompts or aborts incomplete fills", async (t) => {
  const source = await readFile(resolve(EXTENSION_DIR, "content.js"), "utf8");
  for (const mode of ["paste", "paragraphs", "truncated"]) {
    await t.test(mode, async () => {
      class Node {
        constructor(tagName) { this.tagName = tagName; this.children = []; this.text = ""; }
        appendChild(node) { this.children.push(node); }
        replaceChildren(fragment) { this.children = fragment.children; this.text = ""; }
        set textContent(text) { this.children = []; this.text = text; }
        get textContent() { return this.text + this.children.map((node) => node.textContent).join(""); }
        get innerText() { return this.text + this.children.map((node) => node.innerText).join(this.tagName === "DIV" ? "\n" : ""); }
      }
      const composer = new Node("DIV");
      const classes = new Set(["ql-editor", "ql-blank"]);
      composer.classList = { remove: (name) => classes.delete(name) };
      composer.focus = () => {};
      const messages = [];
      const sent = [];
      let pastedText;
      let paragraphWrites = 0;
      let enterCount = 0;
      const replaceChildren = composer.replaceChildren.bind(composer);
      composer.replaceChildren = (fragment) => { paragraphWrites += 1; replaceChildren(fragment); };
      composer.dispatchEvent = (event) => {
        if (event.type === "paste") {
          pastedText = event.clipboardData.getData("text/plain");
          if (mode === "paste") {
            const fragment = new Node("#fragment");
            for (const line of pastedText.split("\n")) {
              const p = new Node("P");
              if (line) p.textContent = line;
              else p.appendChild(new Node("BR"));
              fragment.appendChild(p);
            }
            replaceChildren(fragment);
          }
        }
        if (event.type === "input" && mode === "truncated") composer.textContent = composer.innerText.split("\n")[0];
        if (event.type === "keydown") enterCount += 1;
        return true;
      };
      const adapter = {
        label: "Gemini", composerSelectors: ["composer"], sendSelectors: ["send"],
        detectCaptcha: () => false, detectLoginRequired: () => false,
      };
      const sendBtn = { disabled: false, getAttribute: () => null, click: () => sent.push(composer.innerText) };
      let listener;
      const context = {
        REMODECK_WEB_ADAPTERS: {
          detectSiteFromUrl: () => adapter,
          queryAllVisible: () => [],
          queryFirst: (_doc, selectors) => selectors === adapter.composerSelectors ? composer : selectors === adapter.sendSelectors ? sendBtn : null,
        },
        document: {
          createElement: (tag) => new Node(tag.toUpperCase()),
          createDocumentFragment: () => new Node("#fragment"),
          createRange: () => ({ selectNodeContents() {}, collapse() {} }),
        },
        getSelection: () => ({ removeAllRanges() {}, addRange() {} }),
        chrome: { runtime: {
          onMessage: { addListener: (fn) => { listener = fn; } },
          sendMessage: async (msg) => { messages.push(msg); },
        } },
        Event: class { constructor(type, options) { this.type = type; Object.assign(this, options); } },
        DataTransfer: class {
          setData(type, value) { this[type] = value; }
          getData(type) { return this[type]; }
        },
        MutationObserver: class { observe() {} disconnect() {} },
        setTimeout: (fn, ms) => { if (ms < 1000) queueMicrotask(fn); return 1; },
        setInterval: () => 1, clearTimeout() {}, clearInterval() {},
      };
      context.ClipboardEvent = context.Event;
      context.KeyboardEvent = context.Event;
      vm.runInNewContext(source, context);
      const prompt = "第一行：请完整保留指令\r\n\r\n第二行：检查所有段落\r第三行：这是最后的要求";
      const expected = prompt.replace(/\r\n?/g, "\n");
      listener({ type: "send_prompt", requestId: mode, prompt }, null, () => {});
      await waitFor(() => sent.length || messages.some((msg) => msg.type === "turn_error"));
      assert.equal(pastedText, expected);
      assert.equal(enterCount, 0);
      if (mode === "truncated") {
        assert.equal(sent.length, 0);
        assert.equal(paragraphWrites, 2);
        assert.equal(messages[0].requestId, mode);
        assert.equal(messages[0].code, "composer_fill_incomplete");
      } else {
        assert.deepEqual(sent, [expected]);
        assert.deepEqual(composer.children.map((node) => node.tagName), ["P", "P", "P", "P"]);
        assert.equal(composer.children[1].children[0].tagName, "BR");
        assert.equal(paragraphWrites, mode === "paste" ? 0 : 1);
        if (mode === "paragraphs") assert.equal(classes.has("ql-blank"), false);
      }
    });
  }
});

test("open-pair-browser opens only local, same-origin pair/userscript URLs through the injected browser", async (t) => {
  const root = await mkdtemp(resolve(os.tmpdir(), "ac-web-pair-"));
  const opened = [];
  const server = await createAgentControlServer({
    port: 0,
    host: "0.0.0.0",
    dataDir: resolve(root, "data"),
    disableRelay: true,
    disableTunnel: true,
    disableUpdateCheck: true,
    providers: [],
    openBrowserUrlImpl: async (url) => { opened.push(url); return "Mock Chromium"; },
    env: { ...process.env, HOME: root, USERPROFILE: root, AC_MEMORY_VAULT: "", AGENT_CONTROL_DISABLE_AUTOMATIONS: "1" },
  });
  t.after(async () => {
    await server.close();
    await rm(root, { recursive: true, force: true });
  });
  await server.start();
  const baseUrl = server.url.replace("0.0.0.0", "127.0.0.1");
  const post = (body, headers = {}) => fetch(`${baseUrl}/api/web-bridge/open-pair-browser`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
  for (const body of [{}, { mode: "pair" }, { mode: "userscript" }]) {
    const res = await post(body);
    assert.equal(res.status, 200);
    const mode = body.mode || "pair";
    const url = `${baseUrl}${mode === "pair" ? "/?web_bridge_autopair=1" : "/api/web-bridge/remodeck-web-bridge.user.js"}`;
    assert.deepEqual(await res.json(), { ok: true, url, mode, browser: "Mock Chromium" });
    assert.equal(opened.at(-1), url);
  }
  for (const mode of ["invalid", "", null, 1]) assert.equal((await post({ mode })).status, 400);
  assert.equal((await post({}, { Origin: "https://example.com" })).status, 403);
  assert.equal((await post({}, { "Sec-Fetch-Site": "cross-site" })).status, 403);
  assert.equal((await post({}, { "Content-Type": "text/plain" })).status, 415);

  const sessionToken = await server.tunnelAuth.redeemConnectToken(server.tunnelAuth.browserToken);
  const remote = await post({}, {
    "X-Forwarded-Host": "example.com",
    Cookie: `${server.tunnelAuth.cookieName()}=${encodeURIComponent(sessionToken)}`,
  });
  assert.equal(remote.status, 403);
  assert.equal((await remote.json()).error.code, "LOCAL_ONLY");
  assert.equal(opened.length, 3);
});

test("HTTP distribution endpoints (.user.js, .zip, reveal) and userscript HTTP long-poll loop work end-to-end", async (t) => {
  const root = await mkdtemp(resolve(os.tmpdir(), "ac-web-dist-"));
  const dataDir = resolve(root, "data");
  const projectDir = resolve(root, "demo-project");
  await Promise.all([
    mkdir(dataDir, { recursive: true }),
    mkdir(resolve(projectDir, "src"), { recursive: true }),
  ]);
  await writeFile(resolve(projectDir, "src/hello.mjs"), 'export const answer = "userscript_ok";\n', "utf8");

  const revealed = [];
  const server = await createAgentControlServer({
    port: 0,
    host: "127.0.0.1",
    dataDir,
    disableRelay: true,
    disableTunnel: true,
    disableUpdateCheck: true,
    revealFileImpl: async (filePath, opts) => {
      revealed.push({ filePath, opts });
    },
    env: {
      ...process.env,
      HOME: root,
      USERPROFILE: root,
      AC_MEMORY_VAULT: "",
      AGENT_CONTROL_DATA_DIR: "",
      AGENT_CONTROL_CODEX_HOMES: "[]",
      AGENT_CONTROL_CLAUDE_CONFIG_DIRS: "[]",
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

  // 1. Check status exposes distribution URLs
  const statusRes = await fetch(`${server.url}/api/web-bridge/status?reveal=1`).then((r) => r.json());
  assert.ok(statusRes.token?.startsWith("rdwb_"));
  assert.equal(statusRes.userscriptUrl, "./api/web-bridge/remodeck-web-bridge.user.js");
  assert.equal(statusRes.extensionZipUrl, "./api/web-bridge/extension.zip");

  // 2. Fetch generated userscript & verify token injection
  const usRes = await fetch(`${server.url}/api/web-bridge/remodeck-web-bridge.user.js`);
  assert.equal(usRes.status, 200);
  const usBody = await usRes.text();
  assert.ok(usBody.includes(statusRes.token));
  assert.doesNotThrow(() => new vm.Script(usBody));

  // 3. Fetch extension ZIP
  const zipRes = await fetch(`${server.url}/api/web-bridge/extension.zip`);
  assert.equal(zipRes.status, 200);
  const zipBuf = Buffer.from(await zipRes.arrayBuffer());
  assert.equal(zipBuf.subarray(0, 4).toString("binary"), "PK\x03\x04");

  // 4. Reveal extension folder
  const revealRes = await fetch(`${server.url}/api/web-bridge/reveal-extension`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: "{}",
  });
  assert.equal(revealRes.status, 200);
  assert.equal(revealed.length, 1);
  assert.equal(revealed[0].filePath, EXTENSION_DIR);
  assert.equal(revealed[0].opts?.isDirectory, true);

  // 5. Auth guards on HTTP long-poll & event endpoints
  const badTokenPoll = await fetch(`${server.url}/api/web-bridge/http/poll`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-remodeck-bridge-token": "wrong" },
    body: JSON.stringify({ clientId: "us-1", siteId: "gemini" }),
  });
  assert.equal(badTokenPoll.status, 401);

  const badOriginPoll = await fetch(`${server.url}/api/web-bridge/http/poll`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-remodeck-bridge-token": statusRes.token,
      Origin: "https://evil.example.com",
    },
    body: JSON.stringify({ clientId: "us-1", siteId: "gemini" }),
  });
  assert.equal(badOriginPoll.status, 403);

  // 6. Full userscript HTTP long-poll + Layer 2 read_file flow (no WebSocket!)
  const authHeaders = {
    "Content-Type": "application/json",
    "x-remodeck-bridge-token": statusRes.token,
  };
  const clientId = "us-gemini-test";
  let stopMock = false;
  let roundCount = 0;

  const mockRunner = (async () => {
    while (!stopMock) {
      const pollRes = await fetch(`${server.url}/api/web-bridge/http/poll`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ clientId, version: "0.1.0", siteId: "gemini", open: true, loggedIn: true, waitMs: 5000 }),
      });
      if (!pollRes.ok) break;
      const pollData = await pollRes.json();
      for (const cmd of pollData.commands || []) {
        if (cmd.type !== "send_prompt") continue;
        roundCount += 1;
        if (roundCount === 1) {
          await fetch(`${server.url}/api/web-bridge/http/event`, {
            method: "POST",
            headers: authHeaders,
            body: JSON.stringify({
              clientId,
              event: {
                type: "turn_done",
                requestId: cmd.requestId,
                text: '```remodeck-tool\n{"tool":"read_file","args":{"path":"src/hello.mjs"}}\n```',
              },
            }),
          });
        } else {
          await fetch(`${server.url}/api/web-bridge/http/event`, {
            method: "POST",
            headers: authHeaders,
            body: JSON.stringify({
              clientId,
              event: { type: "turn_delta", requestId: cmd.requestId, delta: "确认返回值：" },
            }),
          });
          await fetch(`${server.url}/api/web-bridge/http/event`, {
            method: "POST",
            headers: authHeaders,
            body: JSON.stringify({
              clientId,
              event: { type: "turn_done", requestId: cmd.requestId, text: "确认返回值：userscript_ok" },
            }),
          });
        }
      }
    }
  })();

  await waitFor(async () => {
    const snap = server.webBridge.statusSnapshot();
    return snap.connected && snap.transport === "userscript" && snap.sites.find((s) => s.id === "gemini")?.open;
  });

  const started = await server.hub.startThread({
    provider: "web",
    profileId: "gemini",
    cwd: projectDir,
    permissionMode: "workspace",
    text: "查一下 src/hello.mjs 返回什么",
  });

  const completed = await waitFor(async () => {
    const r = await server.hub.readThread(started.thread.id, { detail: "full" });
    const t0 = r.thread.turns[0];
    return t0 && t0.status !== "inProgress" ? r.thread : null;
  });

  stopMock = true;
  await fetch(`${server.url}/api/web-bridge/http/poll`, {
    method: "POST",
    headers: authHeaders,
    body: JSON.stringify({ clientId, siteId: "gemini", unload: true, waitMs: 0 }),
  });
  await mockRunner;

  assert.equal(completed.turns[0].status, "completed");
  const toolItem = completed.turns[0].items.find((it) => it.type === "mcpToolCall");
  assert.equal(toolItem?.status, "completed");
  const agentMsg = completed.turns[0].items.find((it) => it.type === "agentMessage");
  assert.match(agentMsg?.text || "", /userscript_ok/);
});

test("WebBridge userscript enforces Sec-Fetch-Dest + CORP headers and rotateToken closes active WS and rejects pending requests", async (t) => {
  const { WebSocket } = await import("ws");
  const root = await mkdtemp(resolve(os.tmpdir(), "ac-web-bridge-sec-"));
  const dataDir = resolve(root, "data");
  await mkdir(dataDir, { recursive: true });
  t.after(() => rm(root, { recursive: true, force: true }));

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
      AGENT_CONTROL_CODEX_HOMES: "[]",
      AGENT_CONTROL_CLAUDE_CONFIG_DIRS: "[]",
      AGENT_CONTROL_AGY_APP_DATA_DIRS: "[]",
      AGENT_CONTROL_GROK_HOMES: "[]",
      AGENT_CONTROL_DISABLE_AUTOMATIONS: "1",
    },
  });
  await server.start();
  t.after(() => server.close());

  const badScriptRes = await fetch(`${server.url}/api/web-bridge/remodeck-web-bridge.user.js`, {
    headers: { "Sec-Fetch-Dest": "script" },
  });
  assert.equal(badScriptRes.status, 403);

  const okScriptRes = await fetch(`${server.url}/api/web-bridge/remodeck-web-bridge.user.js`, {
    headers: { "Sec-Fetch-Dest": "document" },
  });
  assert.equal(okScriptRes.status, 200);
  assert.equal(okScriptRes.headers.get("cross-origin-resource-policy"), "same-origin");

  const statusRes = await fetch(`${server.url}/api/web-bridge/status`);
  assert.equal(statusRes.headers.get("cross-origin-resource-policy"), "same-origin");

  const token = server.webBridge.token;
  const wsUrl = `${server.url.replace(/^http/, "ws")}/api/web-bridge/ws?token=${encodeURIComponent(token)}`;
  const ws = new WebSocket(wsUrl);
  t.after(() => {
    try { ws.close(); } catch {}
  });

  let helloAck = false;
  let promptSeen = false;
  let closeCode = null;
  ws.on("message", (buf) => {
    const msg = JSON.parse(String(buf));
    if (msg.type === "hello_ack") helloAck = true;
    if (msg.type === "send_prompt") promptSeen = true;
  });
  ws.on("close", (code) => {
    closeCode = code;
  });

  await new Promise((res, rej) => {
    ws.once("open", res);
    ws.once("error", rej);
  });
  ws.send(JSON.stringify({
    type: "hello",
    version: "1.0.0",
    sites: { gemini: { open: true, loggedIn: true, tabCount: 1, title: "Gemini" } },
  }));
  await waitFor(() => helloAck);

  const pendingPrompt = server.webBridge.sendPrompt({
    siteId: "gemini",
    prompt: "pending before token rotation",
    timeoutMs: 10_000,
  });
  const pendingExpectation = assert.rejects(pendingPrompt, (err) => err?.code === "bridge_token_rotated");
  await waitFor(() => promptSeen);

  const rotateRes = await fetch(`${server.url}/api/web-bridge/rotate-token`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({}),
  });
  assert.equal(rotateRes.status, 200);

  await pendingExpectation;
  await waitFor(() => closeCode === 4001);
});

async function pairingHarness({ detected = false, href = "http://127.0.0.1:43310/", status = () => ({ connected: false, extensionConnected: false }) } = {}) {
  const source = await readFile(new URL("../public/app.js", import.meta.url), "utf8");
  const helpers = source.slice(source.indexOf("function isLocalWebBridgePage()"), source.indexOf("function syncSettingsModalTabs()"));
  const listenerStart = source.indexOf('  window.addEventListener("message", (event) => {', source.indexOf("function bindEvents()"));
  const listeners = source.slice(listenerStart, source.indexOf('  $("settingsModal")?.addEventListener("click"', listenerStart));
  let now = 0;
  let nextTimer = 0;
  let refreshCount = 0;
  const timers = new Map();
  const handlers = {};
  const posted = [];
  const calls = [];
  const modal = { open: true, addEventListener: (type, fn) => { handlers[type] = fn; } };
  const state = {
    webBridgeStatus: { token: "rdwb_test", port: 43310 },
    webBridgeExtensionDetected: detected,
    webBridgePairing: null,
    webBridgePairTimer: null,
  };
  const window = {
    location: new URL(href),
    postMessage: (msg) => posted.push(msg),
    addEventListener: (type, fn) => { handlers[type] = fn; },
  };
  const history = { state: { retained: true }, replaceState: (value, _title, url) => { history.state = value; window.location = new URL(url); } };
  const ctx = vm.createContext({
    state, window, history, URL,
    Date: class extends Date { static now() { return now; } },
    $: () => modal,
    setTimeout: (fn, delay) => { const id = ++nextTimer; timers.set(id, { fn, at: now + delay }); return id; },
    clearTimeout: (id) => timers.delete(id),
    renderMcpBridgeModal: () => {},
    isSettingsBridgeOpen: () => modal.open,
    openSettingsModal: () => { modal.open = true; },
    stopComputerUsePermPolling: () => {},
    formatActionError: (err) => err.message,
    apiGet: async (path) => { calls.push({ path }); return { token: "rdwb_test", port: 43310, ...status() }; },
    apiPost: async (path, body) => { calls.push({ path, body }); return { ok: true }; },
    refreshProviders: async () => { refreshCount += 1; },
  });
  vm.runInContext(helpers + "\n" + listeners, ctx);
  const flush = async () => { for (let i = 0; i < 12; i += 1) await Promise.resolve(); };
  const advance = async (ms) => {
    const until = now + ms;
    await flush();
    while (true) {
      const due = [...timers.entries()].filter(([, timer]) => timer.at <= until).sort((a, b) => a[1].at - b[1].at)[0];
      if (!due) break;
      now = due[1].at;
      timers.delete(due[0]);
      due[1].fn();
      await flush();
    }
    now = until;
    await flush();
  };
  return {
    state, window, history, calls, posted, timers, advance,
    refreshCount: () => refreshCount,
    run: (code) => vm.runInContext(code, ctx),
    message: (msg) => handlers.message({ source: window, origin: window.location.origin, data: { source: "remodeck-extension", ...msg } }),
    close: () => { modal.open = false; handlers.close(); },
  };
}

test("pairing uses browser fallback when undetected, confirms service connection, and stops polling on close", async () => {
  let connected = false;
  const h = await pairingHarness({ status: () => ({ extensionConnected: connected }) });
  h.run("pairWebBridgeExtension()");
  assert.equal(h.posted[0].type, "REMODECK_BRIDGE_PING");
  await h.advance(350);
  assert.equal(h.calls[0].path, "api/web-bridge/open-pair-browser");
  assert.equal(h.calls[0].body.mode, "pair");
  assert.match(h.state.webBridgePairFeedback.text, /正在等待扩展回连/);
  connected = true;
  await h.advance(1000);
  assert.equal(h.state.webBridgePairFeedback.text, "Chrome 扩展已配对并连接成功");
  assert.equal(h.refreshCount(), 1);
  assert.equal(h.timers.size, 0);

  connected = false;
  h.run("pairWebBridgeExtension()");
  await h.advance(350);
  h.close();
  const callCount = h.calls.length;
  await h.advance(16000);
  assert.equal(h.timers.size, 0);
  assert.equal(h.calls.length, callCount);
});

test("pairing ACK cannot report success before service connection, and errors/timeouts stay inline", async () => {
  // connected=true can describe userscripts; extensionConnected=false must still wait for the extension.
  const h = await pairingHarness({ detected: true, status: () => ({ connected: true, extensionConnected: false }) });
  h.run("pairWebBridgeExtension()");
  assert.equal(h.posted[0].type, "REMODECK_BRIDGE_PAIR");
  h.message({ type: "REMODECK_BRIDGE_PAIRED", ok: true });
  await h.advance(2500);
  assert.equal(h.state.webBridgePairFeedback.tone, "warning");
  assert.equal(h.refreshCount(), 0);
  h.run("pairWebBridgeExtension()");
  h.message({ type: "REMODECK_BRIDGE_PAIRED", ok: false, error: "mock rejection" });
  assert.match(h.state.webBridgePairFeedback.text, /mock rejection/);
  assert.equal(h.timers.size, 0);
  h.run("pairWebBridgeExtension()");
  await h.advance(3000);
  assert.match(h.state.webBridgePairFeedback.text, /确认扩展已启用并刷新重试/);
  h.state.webBridgeStatus = {};
  h.run("pairWebBridgeExtension()");
  assert.equal(h.state.webBridgePairFeedback.text, "仅限本机控制台执行一键配对");
});

test("automatic local pairing removes its query, detects extension, and verifies the connection", async () => {
  let connected = false;
  const h = await pairingHarness({ href: "http://localhost:43310/?web_bridge_autopair=1&keep=1#bridge", status: () => ({ extensionConnected: connected }) });
  assert.equal(h.run("consumeWebBridgeAutoPairParam()"), true);
  assert.equal(h.window.location.search, "?keep=1");
  assert.equal(h.window.location.hash, "#bridge");
  assert.equal(h.history.state.retained, true);
  h.run("startWebBridgeAutoPair()");
  assert.match(h.state.webBridgePairFeedback.text, /正在自动检测/);
  h.message({ type: "REMODECK_EXTENSION_READY", version: "1.2.3" });
  await h.advance(250);
  assert.equal(h.calls[0].path, "api/web-bridge/status?reveal=1");
  assert.equal(h.posted.at(-1).type, "REMODECK_BRIDGE_PAIR");
  connected = true;
  h.message({ type: "REMODECK_BRIDGE_PAIRED", ok: true });
  await h.advance(0);
  assert.match(h.state.webBridgePairFeedback.text, /已自动配对连接！可关闭此标签页/);
  assert.equal(h.refreshCount(), 1);
  assert.equal(h.timers.size, 0);

  const missing = await pairingHarness();
  missing.run("startWebBridgeAutoPair()");
  await missing.advance(3000);
  assert.match(missing.state.webBridgePairFeedback.text, /chrome:\/\/extensions/);
  assert.equal(missing.calls.length, 0);
  const remote = await pairingHarness({ href: "https://example.com/?web_bridge_autopair=1" });
  assert.equal(remote.run("consumeWebBridgeAutoPairParam()"), false);
});

test("bridge modal prioritizes service extension status and renders escaped inline feedback", async () => {
  const source = await readFile(new URL("../public/app.js", import.meta.url), "utf8");
  const render = source.slice(source.indexOf("function renderMcpBridgeModal("), source.indexOf("async function refreshMcpBridgeModal()"));
  const body = { innerHTML: "" };
  const state = {
    webBridgeStatus: { extensionConnected: true, extensionVersion: "1.2.3" },
    webBridgeExtensionDetected: false,
    webBridgePairFeedback: { tone: "error", text: "<mock error>" },
  };
  const ctx = { state, renderMcpPermissions, $: () => body, escapeHtml: (s = "") => String(s).replaceAll("<", "&lt;").replaceAll(">", "&gt;"),
    isWebBridgeExtensionConnected: (wb) => Boolean(wb?.extensionConnected ?? wb?.connected) };
  vm.runInNewContext(render + "\nrenderMcpBridgeModal();", ctx);
  assert.match(body.innerHTML, /扩展已连接 v1\.2\.3/);
  assert.match(body.innerHTML, /role="status"[^>]*data-web-bridge-feedback="error"/);
  assert.match(body.innerHTML, /&lt;mock error&gt;/);
  assert.doesNotMatch(body.innerHTML, /<mock error>/);
  assert.match(body.innerHTML, /class="settings-bridge-feedback is-error"/);
  assert.match(body.innerHTML, /class="settings-bridge-sites"/);
  assert.doesNotMatch(body.innerHTML, /margin-right:6px/);
  state.webBridgeStatus = { connected: true }; // Older status payloads omit extensionConnected.
  vm.runInNewContext(render + "\nrenderMcpBridgeModal();", ctx);
  assert.match(body.innerHTML, /Chrome 扩展已连接/);
  assert.match(body.innerHTML, /扩展已连接/);
  const bridge = {};
  body.querySelector = (selector) => selector === ".mcp-permissions-card + .settings-bridge-card" ? bridge : null;
  state.mcpConfig = { projects: [{ path: "/demo", name: "demo" }], skills: [{ path: "/skill", name: "skill" }] };
  body.innerHTML = renderMcpPermissions({ ...state.mcpConfig, allowedSkills: ["/skill"], allowCommandExecution: true });
  const draft = body.innerHTML;
  vm.runInNewContext(render + "\nrenderMcpBridgeModal({ preservePermissions: true });", ctx);
  assert.match(bridge.outerHTML, /Chrome 扩展已连接/);
  assert.equal(body.innerHTML, draft, "a bridge refresh must leave the permission picker and draft intact");
  assert.match(body.innerHTML, /id="mcpAllowCommandsCheck" checked/);
  assert.match(body.innerHTML, /data-mcp-skills value="\/skill" checked/);
  vm.runInNewContext(render + "\nrenderMcpBridgeModal();", ctx);
  assert.doesNotMatch(body.innerHTML, /id="mcpAllowCommandsCheck" checked/);
  state.webBridgeStatus = { connected: true, extensionConnected: false, userscriptCount: 1 };
  vm.runInNewContext(render + "\nrenderMcpBridgeModal();", ctx);
  assert.match(body.innerHTML, /油猴脚本已连接/);
  assert.doesNotMatch(body.innerHTML, /Chrome 扩展已连接/);
});

test("bridge warning clears on recovery through SSE, settings refresh, and send preflight only when pairing is idle", async () => {
  const source = await readFile(new URL("../public/app.js", import.meta.url), "utf8");
  const helper = source.slice(source.indexOf("function clearStaleWebBridgeWarning("), source.indexOf("function setWebBridgePairFeedback("));
  const refresh = source.slice(source.indexOf("async function refreshMcpBridgeModal()"), source.indexOf("function stopComputerUsePermPolling()"));
  const sse = source.slice(source.indexOf('  es.addEventListener("web_bridge_status"'), source.indexOf('  es.addEventListener("host_offline"'));
  const sendStart = source.indexOf('  if (sub.action === "new" && currentComposerProvider() === "web")');
  const send = source.slice(sendStart, source.indexOf("  const savedImages =", sendStart));
  const state = { webBridgePairing: null };
  const handlers = {};
  let status = {};
  let renderedFeedback;
  const ctx = vm.createContext({
    state,
    sub: { action: "new" },
    currentComposerProvider: () => "web",
    apiGet: async () => status,
    window: { location: { origin: "http://localhost" }, postMessage: () => {} },
    es: { addEventListener: (name, fn) => { handlers[name] = fn; } },
    refreshProviders: async () => {},
    isSettingsBridgeOpen: () => true,
    renderMcpBridgeModal: () => { renderedFeedback = state.webBridgePairFeedback; },
  });
  vm.runInContext(helper + refresh + sse, ctx);
  for (const [wb, pairing, tone, clears] of [
    [{ connected: true }, null, "warning", true],
    [{ extensionConnected: true }, null, "warning", true],
    [{ connected: false, extensionConnected: false }, null, "warning", false],
    [{ connected: true }, {}, "warning", false],
    ...["error", "success", "pending"].map((tone) => [{ connected: true }, null, tone, false]),
  ]) {
    state.webBridgeStatus = wb;
    state.webBridgePairing = pairing;
    state.webBridgePairFeedback = { tone, text: "mock feedback" };
    vm.runInContext("clearStaleWebBridgeWarning(state.webBridgeStatus)", ctx);
    assert.equal(state.webBridgePairFeedback === null, clears);
  }
  state.webBridgePairing = null;
  const warn = () => { state.webBridgePairFeedback = { tone: "warning", text: "旧警告" }; };
  warn();
  handlers.web_bridge_status({ data: JSON.stringify({ extensionConnected: true }) });
  assert.equal(renderedFeedback, null);
  status = { connected: true };
  warn();
  await vm.runInContext("refreshMcpBridgeModal()", ctx);
  assert.equal(renderedFeedback, null);
  warn();
  await vm.runInContext(`(async () => { ${send} })()`, ctx);
  assert.equal(state.webBridgePairFeedback, null);
});

test("extension sends heartbeat pings, answers server pings, and stops timers on close and forced reconnect", async () => {
  const source = await readFile(resolve(EXTENSION_DIR, "background.js"), "utf8");
  const sockets = [];
  const intervals = new Map();
  let nextTimer = 0;
  class FakeWebSocket {
    static OPEN = 1;
    readyState = 0;
    handlers = {};
    sent = [];
    constructor() { sockets.push(this); }
    addEventListener(name, fn) { this.handlers[name] = fn; }
    send(raw) { this.sent.push(JSON.parse(raw)); }
    close() { this.readyState = 3; }
    async open() { this.readyState = FakeWebSocket.OPEN; await this.handlers.open(); }
    message(msg) { this.handlers.message({ data: JSON.stringify(msg) }); }
  }
  const ctx = vm.createContext({
    WebSocket: FakeWebSocket,
    chrome: {
      storage: { local: { get: async () => ({ token: "rdwb_mock" }) } },
      tabs: { query: async () => [] },
      runtime: { getManifest: () => ({ version: "1.0.0" }) },
    },
    setInterval: (fn, ms) => { const id = ++nextTimer; intervals.set(id, { fn, ms }); return id; },
    clearInterval: (id) => intervals.delete(id),
    setTimeout: () => ++nextTimer,
  });
  vm.runInContext(source.slice(0, source.indexOf("function isExtensionPopupSender(")), ctx);
  await vm.runInContext("connectBridge()", ctx);
  await sockets[0].open();
  assert.equal(intervals.size, 1);
  const heartbeat = [...intervals.values()][0];
  assert.equal(heartbeat.ms, 20_000);
  heartbeat.fn();
  assert.equal(sockets[0].sent.at(-1).type, "ping");
  assert.equal(typeof sockets[0].sent.at(-1).ts, "number");
  sockets[0].message({ type: "ping" });
  assert.equal(sockets[0].sent.at(-1).type, "pong");
  const sentCount = sockets[0].sent.length;
  sockets[0].message({ type: "pong" });
  assert.equal(sockets[0].sent.length, sentCount);
  await vm.runInContext("connectBridge(true)", ctx);
  assert.equal(intervals.size, 0);
  await sockets[1].open();
  assert.equal(intervals.size, 1);
  sockets[0].handlers.close(); // The old socket can close after the new one opens.
  assert.equal(intervals.size, 1);
  sockets[1].close();
  sockets[1].handlers.close();
  assert.equal(intervals.size, 0);
});

test("bridge settings styles cover light diagnostics, status pills, inputs, and feedback tones", async () => {
  const [appCss, terminalCss, html] = await Promise.all([
    readFile(new URL("../public/app.css", import.meta.url), "utf8"),
    readFile(new URL("../public/terminal-drawer.css", import.meta.url), "utf8"),
    readFile(new URL("../public/index.html", import.meta.url), "utf8"),
  ]);
  for (const selector of [
    ".computer-use-guide-box", ".computer-use-guide-box.is-pending", ".computer-use-guide-box.is-warn",
    ".computer-use-guide-box.is-ok", ".computer-use-guide-head strong", ".computer-use-guide-copy",
    ".computer-use-guide-copy code", ".computer-use-cmd-row code", ".computer-use-diag",
    ".computer-use-diag.is-ok", ".computer-use-diag.is-warn", ".computer-use-diag-tag.is-ok",
    ".computer-use-diag-tag.is-warn", ".computer-use-diag-tag.is-err",
  ]) assert.ok(terminalCss.includes(`:root[data-theme="light"] ${selector}`), selector);
  for (const selector of [
    ".skill-sync-pill", ".skill-sync-pill.is-ok", ".skill-sync-pill.is-warn", ".settings-tab-panel .tunnel-card",
    ".settings-bridge-card .host-pill", ".settings-bridge-card textarea", ".settings-bridge-card pre",
    ".settings-bridge-card code", ".settings-bridge-method", ".settings-bridge-method.is-primary",
  ]) assert.ok(appCss.includes(`:root[data-theme="light"] ${selector}`), selector);
  for (const tone of ["warning", "error", "success", "pending"]) {
    const selector = `.settings-bridge-feedback.is-${tone}`;
    assert.ok(appCss.includes(`\n${selector} {`));
    assert.ok(appCss.includes(`:root[data-theme="light"] ${selector} {`));
  }
  for (const file of ["app.css", "terminal-drawer.css", "app.js"]) {
    assert.ok(html.includes(`./${file}?v=${html.match(/name="ac-ui-version" content="([^"]+)"/)[1]}`));
  }
});
