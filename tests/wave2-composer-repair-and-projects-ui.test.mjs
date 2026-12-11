import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { IncomingMessage, ServerResponse } from "node:http";
import { Duplex } from "node:stream";
import { ensureInstanceIdentity, markInstallSeedHandled } from "../src/instance-identity.mjs";
import { listSeedProjectCandidates, normalizeProjectPath } from "../src/project-registry.mjs";
import { createAgentControlServer } from "../src/server.mjs";
import { CodexProvider } from "../src/providers/codex-provider.mjs";
import { renderHomeLaunchHtml, renderHistoryProjectSeedHtml, renderDirectoryBrowserHtml, shouldShowHistoryProjectSeed } from "../public/wave1-ux.js";
import { setLocale } from "../public/i18n.js";

const source = await readFile(new URL("../public/app.js", import.meta.url), "utf8");
const html = await readFile(new URL("../public/index.html", import.meta.url), "utf8");
const css = await readFile(new URL("../public/app.css", import.meta.url), "utf8");
function functionSource(name) {
  const start = source.search(new RegExp(`^(?:async )?function ${name}\\(`, "m"));
  assert.ok(start >= 0, name);
  return source.slice(start, source.indexOf("\n}", start) + 2);
}
async function temporary(t) {
  const root = await mkdtemp(resolve(tmpdir(), "ac-wave2-composer-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}
async function request(server, path, body, remoteAddress = "127.0.0.1") {
  const chunks = [];
  const socket = new Duplex({ read() {}, write(chunk, _encoding, done) { chunks.push(Buffer.from(chunk)); done(); } });
  socket.remoteAddress = remoteAddress;
  const req = new IncomingMessage(socket);
  req.complete = true; req.method = body === undefined ? "GET" : "POST"; req.url = path;
  req.headers = { host: "127.0.0.1", "content-type": "application/json" };
  const res = new ServerResponse(req); res.assignSocket(socket);
  const finished = new Promise((done, reject) => { res.once("finish", done); res.once("error", reject); });
  server.emit("request", req, res);
  if (body !== undefined) req.push(JSON.stringify(body));
  req.push(null); await finished;
  const raw = Buffer.concat(chunks).toString(); socket.destroy();
  return { status: res.statusCode, body: JSON.parse(raw.slice(raw.indexOf("\r\n\r\n") + 4)) };
}

test("M7 only new data directories seed; old identities and handled installs keep their identity", async (t) => {
  const root = await temporary(t);
  const freshDir = resolve(root, "fresh");
  const fresh = await ensureInstanceIdentity({ dataDir: freshDir });
  assert.equal(fresh.freshInstall, true);
  assert.equal((await ensureInstanceIdentity({ dataDir: freshDir })).freshInstall, true);
  await markInstallSeedHandled(freshDir);
  const handled = await ensureInstanceIdentity({ dataDir: freshDir });
  assert.equal(handled.freshInstall, false);
  assert.equal(handled.instanceId, fresh.instanceId);
  for (const marker of ["instance-identity.json", "instance.json", "thread-meta.json", "managed-profiles.json"]) {
    const dataDir = resolve(root, marker.replace(".json", ""));
    await mkdir(dataDir);
    await writeFile(resolve(dataDir, marker), JSON.stringify({ instanceId: "old-instance", label: "Host", createdAt: 1 }));
    const identity = await ensureInstanceIdentity({ dataDir });
    assert.equal(identity.freshInstall, false, marker);
    assert.equal(JSON.parse(await readFile(resolve(dataDir, "instance-identity.json"), "utf8")).freshInstall, false);
    if (marker.startsWith("instance")) assert.equal(identity.instanceId, "old-instance");
  }
});

test("M7 candidates collapse git subfolders and aliases, exclude registered and missing/scratch directories", async (t) => {
  const root = await temporary(t), repo = resolve(root, "repo"), sub = resolve(repo, "src");
  await mkdir(sub, { recursive: true }); await mkdir(resolve(repo, ".git"));
  const alias = resolve(root, "alias"); await symlink(repo, alias);
  const candidates = await listSeedProjectCandidates([repo, sub, alias, resolve(root, "missing"), tmpdir()]);
  assert.deepEqual(candidates, [{ ...normalizeProjectPath(repo), name: "repo", isGit: true }]);
  assert.deepEqual(await listSeedProjectCandidates([sub], { registeredProjects: candidates }), []);
});

test("M7 authenticated endpoints expose fresh state, seed history, register and persist dismissal", async (t) => {
  const root = await temporary(t), dataDir = resolve(root, "data"), home = resolve(root, ".codex"), repo = resolve(root, "repo");
  await mkdir(home); await mkdir(resolve(repo, ".git"), { recursive: true });
  const env = { ...process.env, HOME: root, USERPROFILE: root, CODEX_HOME: home, CODEX_BIN: fileURLToPath(new URL("./helpers/mock-codex-cli.mjs", import.meta.url)), AGENT_CONTROL_AUTO_INSTALL_CLI: "0", AGENT_CONTROL_DISABLE_AUTOMATIONS: "1", AC_MEMORY_VAULT: "" };
  const provider = new CodexProvider({ env, dataDir });
  let scans = 0;
  provider.listThreads = async () => { scans += 1; return [{ id: "codex:default:history", provider: "codex", profileId: "default", cwd: repo, updatedAt: 1 }]; };
  const srv = await createAgentControlServer({ env, dataDir, providers: [provider], port: 0, disableRelay: true, disableTunnel: true, disableTelemetry: true, disableUpdateCheck: true, fsHomeDir: root, writeErrorLog() {} });
  t.after(() => srv.close());
  for (const path of ["/api/projects", "/api/threads"]) assert.equal((await request(srv.server, path)).body.installState.isFreshInstall, true);
  const suggested = await request(srv.server, "/api/projects/seed-candidates");
  assert.equal(suggested.body.seedCandidates[0].path, normalizeProjectPath(repo).path);
  assert.equal((await request(srv.server, "/api/projects/seed-candidates", undefined, "192.0.2.1")).status, 401);
  assert.equal((await request(srv.server, "/api/projects/seed/dismiss", {}, "192.0.2.1")).status, 401);
  const listing = await request(srv.server, "/api/fs/list");
  assert.equal(listing.body.home, normalizeProjectPath(root).path);
  assert.ok(listing.body.entries.some((entry) => entry.name === "repo" && entry.isGit));
  assert.equal((await request(srv.server, "/api/projects/register", { path: repo })).status, 200);
  assert.equal((await request(srv.server, "/api/projects")).body.installState.isFreshInstall, false);
  const before = scans;
  assert.deepEqual((await request(srv.server, "/api/projects/seed-candidates")).body.seedCandidates, []);
  assert.equal(scans, before);
  assert.equal((await request(srv.server, "/api/projects/seed/dismiss", {})).body.installState.isFreshInstall, false);
  assert.equal((await ensureInstanceIdentity({ dataDir })).freshInstall, false);
});

test("M7 history seed gate requires all five facts and renders Chinese source even in English locale", () => {
  const seedCandidates = [{ path: "/projects/demo", name: "demo" }];
  const options = { installState: { isFreshInstall: true }, storage: { getItem: () => null }, seedCandidates };
  assert.equal(shouldShowHistoryProjectSeed(options), true);
  for (const patch of [{ installState: {} }, { registeredProjects: [{}] }, { storage: { getItem: () => "1" } }, { profiles: [{ managed: true }] }, { profiles: [{ customConfigured: true }] }, { seedCandidates: [] }]) assert.equal(shouldShowHistoryProjectSeed({ ...options, ...patch }), false);
  setLocale("en", null);
  assert.match(renderHistoryProjectSeedHtml(options), /暂不添加/);
  assert.match(renderHomeLaunchHtml({ provider: "Codex", profiles: [{ id: "default", provider: "Codex", isLocalDefault: true }], profileId: "default" }), /Codex · <span>本机<\/span> ▾/);
  assert.match(renderHomeLaunchHtml({ provider: "codex", profileId: "p1", profiles: [{ id: "p1", provider: "codex", label: "Codex · Work", ready: true }], cwd: "/tmp/demo-app" }), /Codex · <span>Work<\/span> ▾[\s\S]*<span>demo-app<\/span>/);
  assert.match(renderHomeLaunchHtml(), /开始新会话/);
  assert.match(source, /if \(event\.target\.closest\("\[data-open-engine-connect\]"\)\)/);
  setLocale("zh-CN", null);
});

test("M3 desktop inline selects stay unhidden, home launcher shares context picker and all dialogs support backdrop close", () => {
  assert.doesNotMatch(html, /<dialog[^>]*id="newThreadModal"/);
  assert.match(html, /id="newThreadLegacyFields" hidden inert/);
  for (const id of ["composerProviderSelect", "composerProfileSelect", "modelSelect", "effortSelect", "permissionSelect"]) {
    assert.ok(html.includes(`id="${id}"`), id);
  }
  assert.doesNotMatch(html, /id="composerContextChip"|id="composerProjectChip"|data-context-native/);
  assert.doesNotMatch(css, /:has\(\[data-context-native\]\)/);
  assert.doesNotMatch(css, /var\(--panel\)/);
  for (const id of ["contextAccountSelect", "contextProjectSelect", "contextModelSelect", "contextEffortSelect", "contextPermissionSelect"]) assert.ok(html.includes(`id="${id}"`));
  assert.match(renderHomeLaunchHtml(), /data-home-context/);
  for (const dialogId of ["composerContextModal", "addProjectModal", "continueThreadModal", "remoteModal"]) {
    assert.ok(source.includes(`"${dialogId}"`), `backdrop close missing ${dialogId}`);
  }
  assert.match(source, /bindDialogBackdropClose\("instanceManagerModal",\s*\(\)\s*=>\s*!instanceLoginActive\)/);
  assert.match(source, /if \(composer\) composer.hidden = onBoard;/);
  assert.match(functionSource("handleHomeLaunchSubmit"), /await handleSend\(\)/);
  assert.doesNotMatch(functionSource("handleHomeLaunchSubmit"), /openNewThreadModal|showModal/);
  assert.match(css, /@media \(max-width: 960px\)\s*\{\s*\.project-add-dialog, \.context-sheet[^}]*margin: auto 0 0/);
  assert.match(css, /\.topbar-menu-btn\.has-account-error::after/);
  assert.match(functionSource("renderAccountStatus"), /has-account-error/);
  assert.match(css, /@media \(hover: none\), \(pointer: coarse\)/);
});

test("M4 successful repair auto-resends only a preflight with no turn, at most once", async () => {
  for (const [meta, automaticRetryUsed, expected] of [
    [{ preflight: true, turnCreated: false }, false, 1],
    [{ preflight: true, turnCreated: false }, true, 0],
    [{ preflight: false, turnCreated: true }, false, 0],
    [{ preflight: true, turnCreated: true }, false, 0],
  ]) {
    let sends = 0;
    const failure = { errorMeta: meta, automaticRetryUsed };
    const context = vm.createContext({ state: { activeRepair: failure }, renderInlineRepair() {}, resendInlineRepair: async () => { sends += 1; } });
    vm.runInContext(functionSource("finishInlineRepair"), context);
    await context.finishInlineRepair(); await context.finishInlineRepair();
    assert.equal(sends, expected);
  }
});

test("M4 repair card escapes account data, shows source suffix and manual resend; cancellation never sends", async () => {
  const failure = { errorMeta: { provider: "codex", profileId: "demo", category: "local_missing_key", keySource: "env:DEMO_KEY", keyLast4: "abc1234", repairActions: ["set_key", "read_login_shell_env"] } };
  let finished = 0;
  const context = vm.createContext({ state: { activeRepair: failure, profiles: [] }, escapeHtml: (value) => String(value).replaceAll("<", "&lt;").replaceAll(">", "&gt;"), renderInlineRepair() {}, supplementAccountKey: async () => false, finishInlineRepair: async () => { finished += 1; } });
  vm.runInContext(["inlineRepairActions", "renderInlineRepairHtml", "performInlineRepair"].map(functionSource).join("\n"), context);
  const card = context.renderInlineRepairHtml(failure, [{ provider: "codex", id: "demo", label: "<demo>" }]);
  assert.match(card, /这个账号缺少 API Key/); assert.match(card, /&lt;demo&gt;/);
  assert.match(card, /env:DEMO_KEY/); assert.match(card, /…1234/);
  for (const label of ["补充 Key", "从登录 Shell 读取一次", "编辑 API", "重发"]) assert.ok(card.includes(label));
  await context.performInlineRepair("set_key"); assert.equal(finished, 0);
  const writes = [];
  const keyContext = vm.createContext({ state: { profiles: [] }, prompt: () => "demo-key", t: (text) => text, authorizeProfileWrite: async () => ({}), normalizeApiInput: (_url, apiKey) => ({ apiKey }), apiPost: async (path, body) => { writes.push({ path, body }); }, refreshProviders: async () => {}, renderInstanceManagerModal() {}, renderProjectBoard() {} });
  vm.runInContext(functionSource("supplementAccountKey"), keyContext);
  await keyContext.supplementAccountKey("demo", "RELAY_KEY");
  assert.equal(writes[0].body.envOverrides.RELAY_KEY, "demo-key");
  assert.match(functionSource("handleSend"), /error\?\.data\?\.errorMeta/);
  assert.match(source, /if \(evt.errorMeta && !evt.params\?\.willRetry\)/);
});

test("M5 directory browser requests relative API, uses server breadcrumbs and keeps registration and validation", async () => {
  const calls = [], host = {};
  const context = vm.createContext({ $: () => host, URLSearchParams, projectShowHidden: false, apiGet: async (path) => { calls.push(path); return { home: "/home/alice", currentPath: "/home/alice/projects", entries: [{ name: "demo", path: "/home/alice/projects/demo", isGit: true, registered: true }], hiddenCount: 2 }; }, renderDirectoryBrowserHtml });
  vm.runInContext(`let projectDirectoryPath = ""; ${functionSource("browseProjectDirectory")}`, context);
  await context.browseProjectDirectory("/home/alice/projects");
  assert.match(calls[0], /^\.\/api\/fs\/list\?/);
  assert.match(host.innerHTML, /data-show-hidden/);
  assert.match(host.innerHTML, /data-browse-directory="\/home\/alice"/);
  assert.doesNotMatch(host.innerHTML, /data-browse-directory="\/home"/);
  assert.match(host.innerHTML, /git/); assert.match(host.innerHTML, /已添加/);
  assert.match(host.innerHTML, /data-register-project="\/home\/alice\/projects"/);
  assert.match(source, /apiPost\("\.\/api\/projects\/validate"/);
  assert.match(source, /apiPost\("\.\/api\/fs\/pick-directory"/);
});
