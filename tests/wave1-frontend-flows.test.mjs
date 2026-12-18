import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";
import { readFile } from "node:fs/promises";
import { parse } from "acorn";
import { authorizeProfileWrite, apiTemplate, createAuthStatusPoller, isRemoteHost, normalizeApiInput } from "../public/account-setup.js";
import { bindAccountApiForm, renderAccountApiFields } from "../public/account-api-form.js";
import { createUsageTracker } from "../public/usage-tracker.js";
import { buildProjectGroups } from "../public/project-board.js";
import { composePromptWithAttachedFiles, formatByteSize } from "../public/image-attachment.js";
import { formatPastedFileMarkdownLink } from "../public/markdown.js";
import { uint8ArrayToBase64 } from "../public/voice-copilot.js";
import { setLocale } from "../public/i18n.js";

const source = await readFile(new URL("../public/app.js", import.meta.url), "utf8");
const ast = parse(source, { ecmaVersion: "latest", sourceType: "module" });
function functionSource(name) {
  const start = source.search(new RegExp(`^(?:async )?function ${name}\\(`, "m"));
  assert.ok(start >= 0, name);
  return source.slice(start, source.indexOf("\n}", start) + 2);
}
function handlerSource(id, event) {
  let result = "";
  const walk = (node) => {
    if (!node || typeof node !== "object") return;
    if (node.type === "CallExpression" && node.callee?.property?.name === "addEventListener" && node.arguments[0]?.value === event) {
      const target = node.callee.object;
      if (target.name === id || (target.callee?.name === "$" && target.arguments[0]?.value === id)) {
        result = source.slice(node.arguments[1].start, node.arguments[1].end);
      }
    }
    for (const value of Object.values(node)) if (Array.isArray(value)) value.forEach(walk); else if (value?.type) walk(value);
  };
  walk(ast);
  assert.ok(result, `${id}:${event}`);
  return result;
}
test("MCP progress updates only the affected row and the open conversation", () => {
  const state = { threads: [], activeThreadId: "" };
  let lists = 0;
  const details = [];
  const handle = vm.runInNewContext(`${functionSource("syncThreadSummaryIntoList")}\n(${handlerSource("es", "provider_event")})`, {
    state, refreshThreads: async () => { lists++; },
    scheduleThreadListLiveRender() {}, scheduleActiveThreadReload: (id) => details.push(id),
  });
  const step = { provider: "web", threadId: "web:gemini:test", type: "item_completed", mcpAutoStep: true };
  const send = (data) => handle({ data: JSON.stringify({ ...step, ...data }) });
  send({ firstStep: true });
  send({ firstStep: false });
  assert.equal(lists, 1);
  state.threads.push({ id: step.threadId, title: "自定义标题" });
  send({ preview: "读取文件", updatedAt: 100 });
  assert.equal(state.threads[0].preview, "读取文件");
  assert.deepEqual(details, []);
  state.activeThreadId = step.threadId;
  send({ preview: "更新文件", updatedAt: 101 });
  assert.deepEqual(details, [step.threadId]);
  assert.deepEqual(state.threads[0], { id: step.threadId, title: "自定义标题", preview: "更新文件", updatedAt: 101 });
  assert.equal(lists, 1);
});

function element() {
  return { value: "", hidden: false, disabled: false, checked: false, textContent: "", dataset: {}, classList: { add() {}, remove() {} } };
}

test("URL and key cleanup retains arbitrary key formats, warns and never copies a template key", () => {
  setLocale("zh-CN", null);
  const clean = normalizeApiInput("relay.example.com/v1/responses", '  “Bearer Ｋｅｙ\u200B\n”  ');
  assert.equal(clean.baseUrl, "https://relay.example.com/v1");
  assert.equal(clean.apiKey, "Key");
  assert.ok(clean.cleaned >= 4);
  assert.match(clean.notices.join(" "), /https:.*后缀.*清理 Key/);
  assert.match(normalizeApiInput("http://relay.example.com/v1").notices.join(""), /未加密/);
  assert.equal(normalizeApiInput("http://localhost:1234/v1").notices.length, 0);
  assert.deepEqual(apiTemplate({ configSummary: { baseUrl: "relay.example.com/v1", wireApi: "chat", model: "demo", apiKey: "do-not-copy" } }), { baseUrl: "https://relay.example.com/v1", wireApi: "chat", model: "demo" });
  assert.equal(isRemoteHost({ isRemoteRequest: true }, { hostname: "localhost" }), true);
  assert.equal(isRemoteHost({}, { hostname: "localhost" }), false);
});

async function withMockApi(run, respond) {
  const previous = { fetch: globalThis.fetch, location: globalThis.location, confirm: globalThis.confirm };
  const requests = [];
  globalThis.location = { href: "https://relay.example.com/i/demo/", hostname: "relay.example.com" };
  globalThis.confirm = () => true;
  globalThis.fetch = async (url, options) => {
    const request = { url, method: options.method, body: options.body ? JSON.parse(options.body) : null };
    requests.push(request);
    return new Response(JSON.stringify(await respond(request)), { status: 200, headers: { "Content-Type": "application/json" } });
  };
  try { await run(requests); }
  finally { Object.assign(globalThis, previous); }
}
function fakeApiForm(useLocal = false) {
  const fields = Object.fromEntries(["baseUrl", "apiKey", "model", "wireApi", "name", "useLocal"].map((name) => [name, element()]));
  Object.assign(fields.baseUrl, { value: "relay.example.com/v1" });
  Object.assign(fields.apiKey, { value: "fake-test-key" });
  fields.wireApi.value = "responses";
  fields.useLocal.checked = useLocal;
  const status = element(), submit = element(), listeners = {};
  return { fields, status, submit, listeners, elements: { namedItem: (name) => fields[name] },
    querySelector: (selector) => selector === '[type="submit"]' ? submit : selector === "[data-api-status]" ? status : null,
    addEventListener: (event, handler) => { listeners[event] = handler; },
  };
}

test("local cancellation issues no nonce or write, while managed replacements explicitly opt in", async () => {
  await withMockApi(async (requests) => {
    const cancelled = await authorizeProfileWrite({ provider: "codex", id: "default", isLocalDefault: true }, "apikey", { confirm: () => false });
    assert.equal(cancelled, null);
    assert.equal(requests.length, 0);
    const local = await authorizeProfileWrite({ provider: "codex", isLocalDefault: true }, "token");
    assert.deepEqual(local, { localWriteNonce: "one-use", replaceExisting: true });
    assert.equal(requests[0].body.action, "token");
    assert.ok(requests[0].url.includes("/i/demo/api/profiles/codex/local-write-nonce"));
    assert.deepEqual(await authorizeProfileWrite({ provider: "codex", managed: true, apiConfig: { configured: true } }, "apikey"), { replaceExisting: true });
    assert.equal(requests.length, 1);
  }, async () => ({ localWriteNonce: "one-use" }));
});

test("new API account creates a managed ID, tests once, then optionally copies configuration to the empty local home", async () => {
  for (const useLocal of [false, true]) {
    await withMockApi(async (requests) => {
      const form = fakeApiForm(useLocal);
      let saved = "";
      bindAccountApiForm(form, { getProfiles: () => [{ id: "default", provider: "codex", isLocalDefault: true, localDetectionState: "empty" }], onSaved: async (id) => { saved = id; } });
      await form.listeners.submit({ preventDefault() {} });
      assert.equal(saved, "managed-demo");
      const writes = requests.filter((request) => request.url.endsWith("/api/profile/login"));
      assert.equal(writes.length, useLocal ? 2 : 1);
      assert.equal(writes[0].body.profileId, "managed-demo");
      assert.equal(writes[0].body.testConnection, true);
      assert.ok(requests.findIndex((request) => request.url.endsWith("/api/profile/create")) < requests.findIndex((request) => request.url.endsWith("/api/profile/login")));
      if (useLocal) { assert.equal(writes[1].body.profileId, "default"); assert.equal(writes[1].body.localWriteNonce, "one-use"); }
      else assert.equal(requests.some((request) => request.url.includes("local-write-nonce")), false);
      assert.equal(form.fields.apiKey.value, "");
    }, async (request) => request.url.endsWith("local-write-nonce") ? { localWriteNonce: "one-use" } : request.url.endsWith("/create") ? { created: { id: "managed-demo" } } : { ok: true });
  }
  assert.doesNotMatch(renderAccountApiFields(), /name="useLocal"/);
  assert.match(renderAccountApiFields({ allowLocal: true }), /name="useLocal" type="checkbox" \/>/);
});

test("failed API test retains its input and managed ID, and confirms replacement on retry", async () => {
  let attempts = 0, saved = 0;
  await withMockApi(async (requests) => {
    const form = fakeApiForm();
    bindAccountApiForm(form, { onSaved: async () => { saved += 1; } });
    await form.listeners.submit({ preventDefault() {} });
    assert.equal(saved, 0);
    assert.equal(form.fields.apiKey.value, "fake-test-key");
    assert.doesNotMatch(form.status.textContent, /managed-demo|testConnection/);
    await form.listeners.submit({ preventDefault() {} });
    assert.equal(saved, 1);
    assert.equal(requests.filter((r) => r.url.endsWith("/create")).length, 1);
    assert.equal(requests.filter((r) => r.url.endsWith("/login"))[1].body.replaceExisting, true);
  }, async (request) => request.url.endsWith("/create") ? { created: { id: "managed-demo" } } : { ok: ++attempts > 1, saved: true, error: "internal-managed-demo" });
});

test("auth polling uses only read requests every 2 seconds, observes identity changes and cancels on close", async () => {
  const jobs = [], calls = [];
  let ready = 0, response = { ready: false };
  const poller = createAuthStatusPoller({ schedule: (callback, delay) => { const job = { callback, delay }; jobs.push(job); return job; }, cancel: (job) => { job.cancelled = true; }, get: async (path) => { calls.push(path); return response; }, onReady: () => { ready += 1; } });
  poller.start("codex", "managed-demo");
  assert.equal(jobs[0].delay, 2000);
  await jobs[0].callback();
  response = { ready: true };
  await jobs[1].callback();
  assert.equal(ready, 1);
  assert.ok(calls.every((path) => path.endsWith("/auth-status")));
  poller.start("codex", "managed-demo", { ready: true, authMtimeMs: 10 });
  response = { ready: true, authMtimeMs: 10 };
  await jobs.at(-1).callback();
  assert.equal(ready, 1);
  response = { ready: true, authMtimeMs: 20 };
  await jobs.at(-1).callback();
  assert.equal(ready, 2);
  poller.start("codex", "managed-demo");
  const pending = jobs.at(-1);
  poller.stop();
  assert.equal(pending.cancelled, true);
});

function importHarness(response) {
  const elements = new Map();
  const $ = (id) => { if (!elements.has(id)) elements.set(id, element()); return elements.get(id); };
  $("instTokenImportForm").dataset.profileId = "managed-demo";
  $("instTokenJsonInput").value = '{"example":"fake-credential"}';
  for (const id of ["instImportEndpointChoice", "instImportModeChoice", "instImportDuplicateChoice", "instImportKeyringFix"]) $(id).hidden = true;
  let closed = 0, toasts = 0;
  const context = vm.createContext({ $, state: { profiles: [{ provider: "codex", id: "managed-demo" }] }, t: (text) => text, normalizeApiInput,
    authorizeProfileWrite: async () => ({}), apiPost: async () => { if (response instanceof Error) throw response; return response; }, applyProfileSnapshotPayload() {}, closeCodexTokenImport: () => { closed += 1; $("instTokenJsonInput").value = ""; }, showToastBanner: () => { toasts += 1; } });
  vm.runInContext(functionSource("submitCodexTokenImport"), context);
  return { $, context, counts: () => ({ closed, toasts }) };
}

test("all unresolved credential import choices retain text and show no imported success; only imported true closes", async () => {
  for (const [response, choice] of [
    [{ imported: false, needsEndpointChoice: true }, "instImportEndpointChoice"],
    [{ imported: false, needsImportMode: true }, "instImportModeChoice"],
    [{ imported: false, needsImportModeChoice: true }, "instImportModeChoice"],
    [{ imported: false, duplicateOf: "existing-demo" }, "instImportDuplicateChoice"],
  ]) {
    const ui = importHarness(response);
    await ui.context.submitCodexTokenImport();
    assert.ok(ui.$("instTokenJsonInput").value);
    assert.equal(ui.$(choice).hidden, false);
    assert.deepEqual(ui.counts(), { closed: 0, toasts: 0 });
    assert.doesNotMatch(ui.$("instTokenImportStatus").textContent, /Token 已导入/);
  }
  const success = importHarness({ imported: true });
  await success.context.submitCodexTokenImport();
  assert.deepEqual(success.counts(), { closed: 1, toasts: 1 });
  const keyring = importHarness(new Error("keyring unavailable"));
  await keyring.context.submitCodexTokenImport();
  assert.equal(keyring.$("instImportKeyringFix").hidden, false);
  assert.ok(keyring.$("instTokenJsonInput").value);
});

test("old fallback dialog is removed while selector migration IDs remain inert", async () => {
  const html = await readFile(new URL("../public/index.html", import.meta.url), "utf8");
  assert.doesNotMatch(html, /<dialog[^>]*id="newThreadModal"/);
  assert.match(html, /id="newThreadLegacyFields" hidden inert/);
  assert.doesNotMatch(source, /\$\("newThreadForm"\)\.addEventListener/);
});

test("home inline first send preserves its optimistic row, duplicate guard and task context", async () => {
  let finish;
  const requests = [];
  const ui = composerHarness(async (path, payload) => { requests.push({ path, payload }); return new Promise((resolve) => { finish = resolve; }); });
  vm.runInContext(functionSource("handleHomeLaunchSubmit"), ui.context);
  ui.$("homeLaunchInput").value = "检查示例项目";
  const pending = ui.context.handleHomeLaunchSubmit();
  await new Promise(setImmediate);
  assert.match(ui.state.threads[0].id, /^optimistic:/);
  await ui.context.handleHomeLaunchSubmit();
  assert.equal(requests.length, 1);
  assert.equal(requests[0].path, "./api/thread/new");
  assert.equal(requests[0].payload.taskId, "task-demo");
  assert.equal(requests[0].payload.sourceThreadId, "source-demo");
  assert.equal(requests[0].payload.model, "demo-model");
  finish({ thread: { id: "codex:managed-demo:real" } });
  await pending;
  assert.equal(ui.state.threads[0].id, "codex:managed-demo:real");
  assert.equal(ui.state.newThreadTaskDraft, null);
});

function composerHarness(apiPost = async () => ({})) {
  const elements = new Map(), snapshots = [], events = [], prefs = {};
  const $ = (id) => { if (!elements.has(id)) elements.set(id, { ...element(), options: [], focus() {} }); return elements.get(id); };
  for (const [id, value] of Object.entries({ composerProviderSelect: "codex", composerProfileSelect: "managed-demo", modelSelect: "demo-model", effortSelect: "high", permissionSelect: "turbo", promptInput: "检查示例项目" })) $(id).value = value;
  const state = { activeThreadId: "", activeThread: null, boardOpen: false, providerFilter: "all", newThreadCwd: "/Users/alice/projects/demo", threads: [], images: [], attachedFiles: [], chatTts: { enabled: false }, newThreadTaskDraft: { taskId: "task-demo", mode: "same", sourceThreadId: "source-demo" } };
  const context = vm.createContext({ $, state, Date, apiPost, t: (text) => text, LAST_AGENT_KEY: "ac.lastAgent", localStorage: { setItem() {} },
    defaultNewThreadProvider: () => "codex", defaultProviderValue: () => "codex", defaultProfileForProvider: () => "default",
    getNewThreadPrefs: (provider) => prefs[provider] || {}, saveNewThreadPrefs: (provider, patch) => { prefs[provider] = { ...prefs[provider], ...patch }; },
    normalizeUiPermissionMode: (mode) => mode, saveDefaultPermissionMode: (mode) => mode,
    renderThreadList: () => snapshots.push(buildProjectGroups(state.threads, { providerFilter: state.providerFilter }).flatMap((group) => group.threads.map((thread) => thread.id))),
    setProviderFilter: (provider) => { state.providerFilter = provider; },
    usageTracker: { funnel: (name) => events.push(name), track() {} },
    saveLocalThreadPrefs() {}, refreshThreads: async () => {}, refreshTasks: async () => {}, selectThread: async (id, options) => {
      state.activeThreadId = id;
      state.activeThread = null;
      state.newThreadCwd = options?.newThreadCwd ?? null;
      state.boardOpen = !id && state.newThreadCwd === null;
    },
    setComposerConfigOpen() {}, setTopbarMenuOpen() {}, renderComposerImages() {}, renderTopbarAndControls() {}, setSidebarOpen() {},
    syncComposerProfileSelect: () => { $("composerProfileSelect").options = [{ value: "default" }, { value: "managed-demo" }]; },
    syncModelAndEffortSelectors: () => { $("modelSelect").value = prefs[$("composerProviderSelect").value]?.model || "demo-model"; },
    setComposerStatus() {}, renderComposerControls() {}, showToastBanner() {},
    formatActionError: (error) => error.message, isCodexOfficialClientErrorText: () => false, findFailoverCandidateProfile: () => null,
    refreshProvidersAndModels: async () => {}, activeEditingQueueItem: () => null, isActiveThreadRunning: () => false,
    resolveComposerSubmission: ({ hasActiveThread, text, imageCount }) => ({ action: hasActiveThread ? "turn" : "new", canSubmit: Boolean(text.trim() || imageCount) }),
    extractGoalDirective: () => ({ hasDirective: false }),
  });
  vm.runInContext(["currentComposerProvider", "currentComposerProfileId", "handleSend", "openNewThreadModal"].map(functionSource).join("\n"), context);
  return { $, state, context, snapshots, events, prefs };
}

test("inline draft entry carries project, account, model, prompt and task context without opening the old dialog", async () => {
  const ui = composerHarness();
  ui.state.images = [{ name: "previous-image" }];
  ui.state.attachedFiles = [{ path: "/Users/alice/previous.txt" }];
  ui.state.composerGoal = true;
  ui.$("newThreadModal").showModal = () => assert.fail("must not open the old dialog");
  const draft = ui.state.newThreadTaskDraft;
  await ui.context.openNewThreadModal({ cwd: "/Users/alice/projects/chosen", provider: "claude", profileId: "managed-demo", model: "custom-model", promptText: "来自首页的草稿", preserveTaskDraft: true });
  assert.equal(ui.state.activeThreadId, "");
  assert.equal(ui.state.boardOpen, false);
  assert.equal(ui.state.newThreadCwd, "/Users/alice/projects/chosen");
  assert.equal(ui.$("composerProviderSelect").value, "claude");
  assert.equal(ui.$("composerProfileSelect").value, "managed-demo");
  assert.equal(ui.$("modelSelect").value, "custom-model");
  assert.equal(ui.$("promptInput").value, "来自首页的草稿");
  assert.equal(ui.state.newThreadTaskDraft, draft);
  assert.equal(ui.state.composerGoal, false);
  assert.equal(ui.state.images.length, 0);
  assert.equal(ui.state.attachedFiles.length, 0);
  assert.doesNotMatch(functionSource("openNewThreadModal"), /showModal|newPromptInput/);
  await ui.context.openNewThreadModal({ profileId: "missing-account" });
  assert.equal(ui.$("composerProfileSelect").value, "managed-demo");
});

test("inline first send immediately inserts a sidebar row, blocks duplicate sends and replaces it before refresh", async () => {
  const requests = [];
  let finish;
  const ui = composerHarness(async (path, payload) => { requests.push({ path, payload }); return new Promise((resolve) => { finish = resolve; }); });
  const pending = ui.context.handleSend();
  assert.equal(ui.state.isSubmitting, true);
  assert.match(ui.state.threads[0].id, /^optimistic:/);
  assert.deepEqual(ui.events, ["first_send"]);
  ui.$("promptInput").value = "在途输入";
  await ui.context.handleSend();
  assert.equal(requests.length, 1);
  assert.equal(requests[0].payload.cwd, "/Users/alice/projects/demo");
  assert.equal(requests[0].payload.profileId, "managed-demo");
  assert.equal(requests[0].payload.model, "demo-model");
  assert.equal(requests[0].payload.effort, "high");
  assert.equal(requests[0].payload.taskId, "task-demo");
  assert.equal(requests[0].payload.sourceThreadId, "source-demo");
  ui.context.refreshThreads = async () => { assert.deepEqual(ui.state.threads.map((thread) => thread.id), ["codex:managed-demo:real"]); };
  finish({ thread: { id: "codex:managed-demo:real" } });
  await pending;
  assert.equal(ui.state.isSubmitting, false);
  assert.equal(ui.state.newThreadTaskDraft, null);
  assert.equal(ui.$("promptInput").value, "");
  assert.equal(ui.events.filter((name) => name === "first_send").length, 1);
});

test("inline first send remains visible when switching away from the sidebar provider filter", async () => {
  let finish;
  const ui = composerHarness(() => new Promise((resolve) => { finish = resolve; }));
  ui.state.providerFilter = "claude";
  const pending = ui.context.handleSend();
  assert.equal(ui.state.providerFilter, "all");
  assert.match(ui.snapshots.at(-1)[0], /^optimistic:/);
  finish({ thread: { id: "codex:managed-demo:real", provider: "codex" } });
  await pending;
  assert.deepEqual(ui.snapshots.at(-1), ["codex:managed-demo:real"]);
});

function originalImageHarness(post) {
  const ui = composerHarness(post);
  Object.assign(ui.context, { composePromptWithAttachedFiles, formatPastedFileMarkdownLink, uint8ArrayToBase64, formatByteSize });
  vm.runInContext([
    source.match(/^const MAX_UPLOAD_SINGLE_BYTES = .*;/m)[0],
    functionSource("uploadComposerFiles"),
    functionSource("uploadOriginalImages"),
  ].join("\n"), ui.context);
  const sourceFile = new File([Uint8Array.of(137, 80, 78, 71, 0, 255)], "frame.png", { type: "image/png" });
  ui.state.images = [{ name: "frame.jpg", dataUrl: "data:image/jpeg;base64,AA==", sourceFile }];
  const toggle = vm.runInContext(`(${handlerSource("composerImages", "change")})`, ui.context);
  toggle({ target: { closest: () => ({ dataset: { sendOriginal: "0" }, checked: true }) } });
  return ui;
}

test("original image sends source bytes first, then only its path alongside inline images", async () => {
  const requests = [];
  const ui = originalImageHarness(async (path, payload) => {
    requests.push({ path, payload });
    return { files: [{ path: "/tmp/uploads/frame.png" }] };
  });
  ui.state.images.push({ name: "other.jpg", dataUrl: "data:image/jpeg;base64,AQ==" });
  await ui.context.handleSend();
  assert.deepEqual(requests.map((r) => r.path), ["api/thread/upload", "./api/thread/new"]);
  const [file] = requests[0].payload.files;
  assert.equal(file.name, "frame.png");
  assert.equal(file.type, "image/png");
  assert.equal(file.dataBase64, "iVBORwD/");
  assert.equal(requests[1].payload.text, "检查示例项目\n\n[frame.png](file:///tmp/uploads/frame.png)");
  assert.equal(requests[1].payload.images.length, 1);
  assert.equal(requests[1].payload.images[0].name, "other.jpg");
  assert.equal(ui.state.images.length, 0);
});

test("leaving during an original upload preserves the destination draft on success or failure", async () => {
  for (const fail of [false, true]) {
    const paths = [];
    const ui = originalImageHarness(async (path) => {
      paths.push(path);
      ui.state.newThreadCwd = "/example/other";
      ui.$("promptInput").value = "新草稿";
      ui.state.images = [];
      ui.state.attachedFiles = [{ path: "/example/other/file.txt" }];
      if (fail) throw new Error("mock upload failure");
      return { files: [{ path: "/tmp/uploads/frame.png" }] };
    });
    await ui.context.handleSend();
    assert.deepEqual(paths, ["api/thread/upload"]);
    assert.equal(ui.$("promptInput").value, "新草稿");
    assert.equal(ui.state.images.length, 0);
    assert.equal(ui.state.attachedFiles[0].path, "/example/other/file.txt");
    assert.equal(ui.state.isSubmitting, false);
  }
});

test("missing original path stops submission and keeps the original checked for retry", async () => {
  const requests = [];
  const ui = originalImageHarness(async (path) => { requests.push(path); return { files: [] }; });
  ui.$("promptInput").value = "";
  await ui.context.handleSend();
  assert.deepEqual(requests, ["api/thread/upload"]);
  assert.equal(ui.state.images[0].sendOriginal, true);
  assert.equal(ui.state.images[0].sourceFile.name, "frame.png");
  assert.equal(ui.state.isSubmitting, false);
});

test("inline failed first send removes the optimistic row and preserves the instruction, images and task for retry", async () => {
  const ui = composerHarness(async () => { throw new Error("mock unavailable"); });
  ui.state.images = [{ name: "demo.png", dataUrl: "data:image/png;base64,AA==" }];
  await ui.context.handleSend();
  assert.equal(ui.state.threads.length, 0);
  assert.equal(ui.$("promptInput").value, "检查示例项目");
  assert.equal(ui.state.images[0].name, "demo.png");
  assert.equal(ui.state.isSubmitting, false);
  assert.ok(ui.state.newThreadTaskDraft);
});

test("home inline entry requires a first instruction and retains failed instruction", async () => {
  let requests = 0;
  const ui = composerHarness(async () => { requests += 1; throw new Error("mock unavailable"); });
  vm.runInContext(functionSource("handleHomeLaunchSubmit"), ui.context);
  ui.$("homeLaunchInput").value = "   ";
  await ui.context.handleHomeLaunchSubmit();
  assert.equal(requests, 0);
  ui.$("homeLaunchInput").value = "检查示例项目";
  await ui.context.handleHomeLaunchSubmit();
  assert.equal(requests, 1);
  assert.equal(ui.state.threads.length, 0);
  assert.equal(ui.$("promptInput").value, "检查示例项目");
  assert.equal(ui.state.homeLaunchDraft, "检查示例项目");
  assert.ok(ui.state.newThreadTaskDraft);
});

test("home launcher submits directly and its context chip opens the shared picker", () => {
  assert.match(source, /if \(event.target.closest\("\[data-home-context\]"\)\) openComposerContext\(\)/);
  assert.match(source, /event.target.id !== "homeLaunchForm"[\s\S]*?handleHomeLaunchSubmit\(\)/);
  assert.doesNotMatch(functionSource("handleHomeLaunchSubmit"), /openNewThreadModal|showModal/);
  assert.match(functionSource("handleHomeLaunchSubmit"), /await handleSend\(\)/);
});

test("local funnel events are deduplicated, respect opt-out and cannot contain caller data", async () => {
  const events = [];
  const tracker = createUsageTracker({ flushDelayMs: 0, sendBatch: async (batch) => events.push(...batch), isEnabled: () => true });
  for (const name of ["app_open", "account_usable", "project_selected", "first_send", "first_reply_ok"]) { tracker.funnel(name, { apiKey: "do-not-record" }); tracker.funnel(name); }
  await tracker.flush();
  assert.equal(events.length, 5);
  assert.doesNotMatch(JSON.stringify(events), /do-not-record|apiKey|\/Users/);
  const disabled = createUsageTracker({ flushDelayMs: 0, isEnabled: () => false });
  disabled.funnel("app_open");
  assert.equal(disabled.pendingCount(), 0);
});

test("closing account login during the read-only preparation prevents the later write request", async () => {
  const modal = { open: true };
  const elements = { instanceManagerModal: modal };
  let finish, posts = 0;
  const context = vm.createContext({
    $: (id) => elements[id], state: { profiles: [{ provider: "codex", id: "managed-demo" }] },
    isRemoteHost: () => false, authorizeProfileWrite: async () => ({}),
    apiGet: () => new Promise((resolve) => { finish = resolve; }),
    apiPostWithHotFallback: async () => { posts += 1; return {}; },
    setComposerStatus() {}, t: (text) => text,
  });
  vm.runInContext(`let instanceLoginActive = false; let instanceLoginGeneration = 0; ${functionSource("triggerProfileLogin")}`, context);
  const pending = context.triggerProfileLogin({ provider: "codex", profileId: "managed-demo", mode: "oauth" });
  await new Promise(setImmediate);
  assert.equal(vm.runInContext("instanceLoginActive", context), true);
  modal.open = false;
  vm.runInContext("instanceLoginGeneration += 1; instanceLoginActive = false;", context);
  finish({ ready: false });
  await pending;
  assert.equal(posts, 0);
  assert.equal(vm.runInContext("instanceLoginActive", context), false);
});

test("engine login protects backdrop and Escape during preparation, and confirmed close prevents OAuth start", async () => {
  const { createEngineConnectController } = await import("../public/onboarding.js");
  await withMockApi(async (requests) => {
    const listeners = new Map();
    const grid = { innerHTML: "" };
    const modal = { open: false, querySelector: (selector) => selector === "#engineConnectPrimaryGrid" ? grid : null,
      addEventListener: (type, fn) => { const list = listeners.get(type) || []; list.push(fn); listeners.set(type, list); },
      showModal() { this.open = true; }, close() { this.open = false; for (const fn of listeners.get("close") || []) fn({}); },
    };
    const controller = createEngineConnectController({ modalEl: modal, getSnapshot: () => ({ profiles: [{ provider: "codex", id: "default", installed: true, needsLogin: true, isLocalDefault: true, localDetectionState: "empty" }], cliStatus: {} }) });
    controller.open();
    assert.doesNotMatch(grid.innerHTML, /data-engine-mode="oauth"/); // remote browser uses device auth
    const event = { target: { closest: (selector) => selector === "[data-engine-login]" ? { dataset: { engineLogin: "codex", engineMode: "device" } } : null } };
    await listeners.get("click")[0](event);
    await new Promise(setImmediate);
    assert.ok(requests.some((request) => request.url.endsWith("/auth-status")));
    await listeners.get("click")[0]({ target: modal });
    assert.equal(modal.open, true);
    globalThis.confirm = () => false;
    let prevented = false;
    listeners.get("cancel")[0]({ preventDefault: () => { prevented = true; } });
    assert.equal(prevented, true);
    controller.requestClose();
    assert.equal(modal.open, true);
    globalThis.confirm = () => true;
    controller.requestClose();
    assert.equal(modal.open, false);
    finishEngineAuth({ ready: false });
    await new Promise(setImmediate);
    assert.equal(requests.some((request) => request.url.endsWith("/api/profile/login")), false);
  }, async (request) => request.url.endsWith("/create") ? { created: { id: "managed-demo" } } : new Promise((resolve) => { finishEngineAuth = resolve; }));
});
let finishEngineAuth;

test("API templates prefer complete account configuration, retain explicit HTTP and never copy keys", () => {
  const codex = apiTemplate({
    apiConfig: { baseUrl: "http://localhost:1234/v1", model: "configured-model", wireApi: "chat", apiKey: "do-not-copy" },
    configSummary: { baseUrl: "localhost:1234/v1", model: "stale-model", wireApi: "responses" },
  });
  assert.deepEqual(codex, { baseUrl: "http://localhost:1234/v1", model: "configured-model", wireApi: "chat" });
  const claude = apiTemplate({ apiConfig: { baseUrl: "http://gateway.example.com:8080/anthropic", model: "claude-demo" } });
  assert.deepEqual(claude, { baseUrl: "http://gateway.example.com:8080/anthropic", model: "claude-demo", wireApi: "responses" });
  const fallback = apiTemplate({ apiConfig: { model: "configured-model" }, configSummary: { baseUrl: "relay.example.com/v1", model: "stale-model", wireApi: "chat" } });
  assert.deepEqual(fallback, { baseUrl: "https://relay.example.com/v1", model: "configured-model", wireApi: "chat" });
  assert.equal(apiTemplate({ apiConfig: { baseUrl: "" }, configSummary: { baseUrl: "relay.example.com/v1" } }).baseUrl, "");
  assert.doesNotMatch(JSON.stringify({ codex, claude, fallback }), /do-not-copy/);
});

test("login terminal exit refreshes local auth before the account list in both entry points without probing", async () => {
  for (const entry of ["app.js", "onboarding.js"]) {
    const code = await readFile(new URL(`../public/${entry}`, import.meta.url), "utf8");
    const tree = parse(code, { ecmaVersion: "latest", sourceType: "module" });
    let callback;
    const find = (node) => {
      if (!node || typeof node !== "object") return;
      if (node.type === "Property" && node.key?.name === "onExit") {
        const candidate = code.slice(node.value.start, node.value.end);
        if (candidate.includes("/auth-status")) callback = candidate;
      }
      for (const value of Object.values(node)) if (Array.isArray(value)) value.forEach(find); else if (value?.type) find(value);
    };
    find(tree);
    assert.ok(callback, entry);
    const calls = [];
    const read = async (path, options) => { assert.equal(options.useEtagCache, false); calls.push(path); return { ready: true }; };
    const context = vm.createContext({
      provider: "claude", profileId: "fresh", guide: { provider: "claude", profileId: "fresh" },
      apiGet: read, apiRequest: read,
      onRefreshAll: async () => calls.push("accounts"), refreshProviders: async () => calls.push("accounts"),
    });
    vm.runInContext(`var onExit = ${callback}`, context);
    context.onExit({ code: 0 });
    await new Promise(setImmediate);
    assert.deepEqual(calls, ["./api/profiles/claude/fresh/auth-status", "accounts"]);
  }
});

test("conversation width defaults to constrained, persists toggles and respects scroll follow", () => {
  const storage = new Map();
  function mount(autoFollow) {
    const events = [];
    const button = {
      addEventListener(name, handler) { this[name] = handler; },
      setAttribute(name, value) { this[name] = value; },
    };
    const viewport = { classList: { toggle(name, value) { viewport[name] = value; } } };
    vm.runInNewContext(functionSource("bindThreadWidthToggle") + "\nbindThreadWidthToggle();", {
      $: (id) => ({ fitThreadWidthBtn: button, messagesViewport: viewport })[id],
      state: { autoFollow },
      localStorage: { getItem: key => storage.get(key), setItem: (key, value) => storage.set(key, value) },
      captureViewportAnchor: () => "current message",
      restoreViewportAnchor: (vp, anchor) => events.push(anchor),
      scrollViewportIfFollowing: () => events.push("bottom"),
    });
    assert.equal(button["aria-pressed"], String(viewport["is-fit-width"]));
    return { button, viewport, events };
  }
  const first = mount(false);
  assert.equal(first.viewport["is-fit-width"], false);
  first.button.click();
  assert.equal(first.viewport["is-fit-width"], true);
  assert.deepEqual(first.events, ["current message"]);
  const reload = mount(true);
  assert.equal(reload.button["aria-pressed"], "true");
  reload.button.click();
  assert.deepEqual(reload.events, ["bottom"]);
  assert.equal(mount(true).viewport["is-fit-width"], false);
});

test("original upload never follows account, provider or task switches in the same directory", async () => {
  for (const change of ["profile", "provider", "task"]) {
    const calls = [];
    const ui = originalImageHarness(async (path) => {
      calls.push(path);
      if (change === "profile") ui.$("composerProfileSelect").value = "alt";
      if (change === "provider") ui.$("composerProviderSelect").value = "claude";
      if (change === "task") ui.state.newThreadTaskDraft = { taskId: "new-task" };
      ui.$("promptInput").value = "另一个草稿";
      return { files: [{ path: "/example/upload/image.png" }] };
    });
    await ui.context.handleSend();
    assert.deepEqual(calls, ["api/thread/upload"]);
    assert.equal(ui.$("promptInput").value, "另一个草稿");
    assert.equal(ui.state.isSubmitting, false);
  }
});

test("failed visual follow-up preserves composer text, image and file", async () => {
  const ui = originalImageHarness();
  ui.state.activeThreadId = "codex:default:demo";
  ui.state.attachedFiles = [{ path: "/example/a.txt" }];
  let sent;
  ui.context.submitComposerRequest = async (_, request) => { sent = request.payload; throw new Error("mock failure"); };
  await ui.context.handleSend({ overrideText: "面板追问", clearDraft: false });
  assert.equal(sent.text, "面板追问");
  assert.equal(sent.images.length, 0);
  assert.equal(ui.$("promptInput").value, "检查示例项目");
  assert.equal(ui.state.images[0].sendOriginal, true);
  assert.equal(ui.state.attachedFiles[0].path, "/example/a.txt");
});
