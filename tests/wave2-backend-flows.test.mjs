import assert from "node:assert/strict";
import test from "node:test";
import { EventEmitter } from "node:events";
import { IncomingMessage, ServerResponse } from "node:http";
import { Duplex, PassThrough } from "node:stream";
import { mkdtemp, mkdir, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseCodexPasteInput, testCodexApiConnection, findDuplicateCodexAuth } from "../src/providers/codex-auth-import.mjs";
import { buildCodexChildEnv, codexErrorMeta, readLoginShellEnv, readCodexEnvOverrides } from "../src/providers/codex-env.mjs";
import { createManagedProfile, readManagedProfiles } from "../src/managed-profiles.mjs";
import { normalizeProjectPath } from "../src/project-path.mjs";
import { MissionOverviewService } from "../src/mission-overview-service.mjs";
import { createAgentControlServer } from "../src/server.mjs";
import { execFileCrossPlatform } from "../src/platform.mjs";
import { CodexProvider } from "../src/providers/codex-provider.mjs";

const key = "Demo9aBcDefGh1234567890-secret";
const otherKey = "Other8xYzAbCd0987654321-secret";
const oauth = (email = "alice@example.com", expired = false) => ({ tokens: {
  id_token: `header.${Buffer.from(JSON.stringify({ email, exp: expired ? 1 : 4102444800, "https://api.openai.com/auth": { chatgpt_account_id: email } })).toString("base64url")}.signature`,
  access_token: "access-example", refresh_token: "refresh-example",
} });
async function fixture(t, options = {}) {
  const root = await mkdtemp(resolve(os.tmpdir(), "ac-wave2-"));
  const dataDir = resolve(root, "data"), home = resolve(root, ".codex");
  await mkdir(home);
  const env = { ...process.env, HOME: root, USERPROFILE: root, CODEX_HOME: home, CODEX_BIN: fileURLToPath(new URL("./helpers/mock-codex-cli.mjs", import.meta.url)), AGENT_CONTROL_AUTO_INSTALL_CLI: "0", AGENT_CONTROL_DISABLE_AUTOMATIONS: "1", AC_MEMORY_VAULT: "", OPENAI_API_KEY: key };
  delete env.AGENT_CONTROL_CODEX_HOMES;
  delete env.OPENAI_BASE_URL;
  const provider = new CodexProvider({ env, dataDir });
  const srv = await createAgentControlServer({ env, dataDir, providers: [provider], port: 0, host: "127.0.0.1", disableRelay: true, disableTunnel: true, disableTelemetry: true, disableUpdateCheck: true, fsHomeDir: root, writeErrorLog() {}, ...options });
  t.after(async () => { await srv.close(); await rm(root, { recursive: true, force: true }); });
  const request = async (path, body, headers = {}) => {
    const chunks = [];
    const socket = new Duplex({ read() {}, write(chunk, _encoding, done) { chunks.push(Buffer.from(chunk)); done(); } });
    socket.remoteAddress = "127.0.0.1";
    const req = new IncomingMessage(socket); req.complete = true; req.method = body === undefined ? "GET" : "POST"; req.url = path;
    req.headers = { host: "127.0.0.1", "content-type": "application/json", ...headers };
    const res = new ServerResponse(req); res.assignSocket(socket);
    const finished = new Promise((done, reject) => { res.once("finish", done); res.once("error", reject); });
    srv.server.emit("request", req, res); if (body !== undefined) req.push(JSON.stringify(body)); req.push(null);
    await finished;
    const text = Buffer.concat(chunks).toString(); socket.destroy();
    return { status: res.statusCode, body: JSON.parse(text.slice(text.indexOf("\r\n\r\n") + 4)) };
  };
  return { root, dataDir, home, env, provider, srv, request };
}
function shellMock(values, capture = () => {}) {
  return (command, args, options) => {
    capture(command, args, options);
    const child = new EventEmitter(); child.stdout = new PassThrough(); child.kill = () => {};
    queueMicrotask(() => { child.stdout.end(`startup output\nAC_LOGIN_ENV:${JSON.stringify(values)}`); child.emit("close", 0); });
    return child;
  };
}

test("M2 paste recognizes shell/JSON/chat formats, confidence, cleanup, swap, URLs and extras without saving", async (t) => {
  for (const line of [`export OPENAI_API_KEY='${key}'`, `set -x OPENAI_API_KEY '${key}'`, `$env:OPENAI_API_KEY = "${key}"`, `set OPENAI_API_KEY=${key}`, `OPENAI_API_KEY=${key}`, JSON.stringify({ data: { DEMO_API_KEY: key } })]) {
    assert.deepEqual(parseCodexPasteInput(line).fields.apiKey, { confidence: "certain", value: key });
  }
  const clean = parseCodexPasteInput("", { apiKey: `  'Bearer \u200b${key.replace("D", "Ｄ")}\n'  `, baseUrl: "relay.example.com/chat/completions" });
  assert.equal(clean.fields.apiKey.value, key);
  assert.equal(clean.fields.baseUrl.value, "https://relay.example.com");
  assert.ok(clean.notices.some((v) => v.includes("清理")));
  assert.ok(clean.notices.some((v) => v.includes("/chat/completions")));
  const swapped = parseCodexPasteInput("", { apiKey: "https://relay.example.com/responses", baseUrl: key });
  assert.equal(swapped.fields.apiKey.value, key); assert.equal(swapped.fields.baseUrl.value, "https://relay.example.com");
  assert.ok(swapped.notices.some((v) => v.includes("互换")));
  assert.equal(parseCodexPasteInput(`${key}\n${otherKey}`).fields.apiKey.confidence, "conflict");
  assert.equal(parseCodexPasteInput("说明一行\n说明二行").unusedLineCount, 2);
  const chat = parseCodexPasteInput(`请使用这个接口\nhttps://relay.example.com/responses\n${key}\n谢谢`);
  assert.equal(chat.fields.apiKey.value, key); assert.equal(chat.unusedLineCount, 2);
  assert.ok(parseCodexPasteInput("http://relay.example.com").notices.some((v) => v.includes("HTTP")));
  assert.equal(parseCodexPasteInput("http://localhost:8080").notices.length, 0);
  const toml = parseCodexPasteInput(`DEMO_KEY=${key}\n[model_providers.demo]\nbase_url = "https://relay.example.com"\nenv_key = "DEMO_KEY"\nhttp_headers = { extra = "example" }\n[model_providers.other]\nenv_key = "OTHER_KEY"\n[profiles.demo]\nmodel_provider = "demo"\n[model_providers.demo.query_params]\napi_version = "example"`);
  assert.equal(toml.candidates.length, 3);
  assert.equal(toml.candidates.find((c) => c.name === "profiles.demo").apiKey, key);
  assert.match(toml.candidates.find((c) => c.name === "model_providers.other").reason, /OTHER_KEY/);
  assert.ok(toml.preservedExtras.some((v) => v.name === "http_headers"));
  assert.ok(toml.preservedExtras.some((v) => v.name === "api_version"));
  const missing = parseCodexPasteInput('[model_providers.demo]\nenv_key = "DEMO_KEY"');
  assert.equal(missing.fields.apiKey.confidence, "uncertain"); assert.match(missing.fields.apiKey.reason, /DEMO_KEY/);
  const jwt = `eyJhbGciOiJIUzI1NiJ9.eyJleHAiOjQxMDI0NDQ4MDB9.exampleSignature`;
  const fragment = parseCodexPasteInput(jwt);
  assert.equal(fragment.fields.apiKey.confidence, "uncertain"); assert.match(fragment.notices.join(), /auth.json/);
  assert.doesNotMatch(fragment.notices.join(), /id_token|refresh_token|wire_api/);
  const f = await fixture(t);
  const before = await readdir(f.dataDir);
  const parsed = await f.request("/api/profiles/codex/parse-paste", { rawText: key });
  assert.equal(parsed.body.fields.apiKey.value, key);
  assert.deepEqual(await readdir(f.dataDir), before);
  await assert.rejects(readFile(resolve(f.home, "auth.json")), { code: "ENOENT" });
});

test("M2 explicit HTTP check retries 404 once with v1, suggests only, and identifies HTML", async () => {
  const calls = [];
  const result = await testCodexApiConnection({ baseUrl: "https://relay.example.com", apiKey: key, model: "demo-model", fetchImpl: async (url) => { calls.push(url); return new Response("{}", { status: calls.length === 1 ? 404 : 200 }); } });
  assert.deepEqual(calls, ["https://relay.example.com/responses", "https://relay.example.com/v1/responses"]);
  assert.equal(result.suggestedBaseUrl, "https://relay.example.com/v1");
  for (const response of [new Response("<html>example</html>"), new Response("backend", { headers: { "content-type": "text/html" } })]) {
    const html = await testCodexApiConnection({ baseUrl: "https://relay.example.com", apiKey: key, fetchImpl: async () => response });
    assert.equal(html.ok, false); assert.match(html.error, /网页后台/); assert.ok(!JSON.stringify(html).includes(key));
  }
});

test("M2 existing explicit CLI test suggests v1 without rewriting config and reports HTML", async (t) => {
  const f = await fixture(t);
  const profile = await createManagedProfile({ dataDir: f.dataDir, provider: "codex", name: "connection", env: f.env });
  const calls = [];
  let html = false;
  const provider = new CodexProvider({ env: f.env, dataDir: f.dataDir, execFileImpl: async (command, args, options) => {
    if (args[0] !== "exec") return execFileCrossPlatform(command, args, options);
    calls.push({ args, options });
    if (html) return { stdout: "<!doctype html><html>backend</html>" };
    if (calls.length === 1) throw Object.assign(new Error("HTTP 404"), { stderr: "not found" });
    return { stdout: "OK" };
  } });
  t.after(() => provider.close());
  const test = () => provider.startProfileLogin(profile.id, { mode: "apikey", apiKey: key, baseUrl: "https://relay.example.com", model: "demo-model", testConnection: true, replaceExisting: true });
  const checked = await test();
  assert.equal(checked.suggestedBaseUrl, "https://relay.example.com/v1");
  assert.equal(calls.length, 2); assert.ok(calls[1].args.includes("-c"));
  assert.doesNotMatch(await readFile(resolve(profile.home, "config.toml"), "utf8"), /example.com\/v1/);
  html = true; const backend = await test();
  assert.equal(backend.ok, false); assert.match(backend.error, /网页后台/);
});

test("M2 local and managed duplicates need explicit choices, OAuth cannot clone, expired import keeps account", async (t) => {
  const f = await fixture(t);
  await writeFile(resolve(f.home, "auth.json"), JSON.stringify(oauth()));
  const created = await f.request("/api/profile/create", { provider: "codex", name: "demo" });
  const id = created.body.created.id, target = created.body.created.home;
  const login = (extra = {}) => f.request("/api/profile/login", { provider: "codex", profileId: id, mode: "token", authJson: JSON.stringify(oauth()), ...extra });
  const conflict = await login(); assert.equal(conflict.body.conflict, "local_same_account");
  await assert.rejects(readFile(resolve(target, "auth.json")), { code: "ENOENT" });
  assert.equal((await login({ duplicateAction: "force_import" })).body.imported, true);
  const clone = await f.request(`/api/profiles/codex/${id}/clone`, { name: "copy" });
  assert.equal(clone.status, 409); assert.equal(clone.body.error.code, "oauth_clone_forbidden");
  assert.deepEqual(clone.body.error.repairActions, ["login_independent_copy"]);
  await rm(resolve(f.home, "auth.json"));
  const second = await f.request("/api/profile/create", { provider: "codex", name: "second" });
  const duplicate = await f.request("/api/profile/login", { provider: "codex", profileId: second.body.created.id, mode: "token", authJson: JSON.stringify(oauth()) });
  assert.equal(duplicate.body.conflict, "managed_duplicate"); assert.deepEqual(duplicate.body.choices, ["replace", "import_new"]);
  const imported = await f.request("/api/profile/login", { provider: "codex", profileId: second.body.created.id, mode: "token", authJson: JSON.stringify(oauth()), duplicateAction: "import_new" });
  assert.equal(imported.body.imported, true);
  const mixed = await login({ authJson: JSON.stringify({ ...oauth(), OPENAI_API_KEY: key }) });
  assert.equal(mixed.body.needsImportMode, true); assert.match(mixed.body.notices.join(), /优先/);
  await writeFile(resolve(target, ".mock-refresh-fail"), "1");
  const expired = await login({ authJson: JSON.stringify(oauth("bob@example.com", true)), replaceExisting: true });
  assert.equal(expired.body.imported, true); assert.equal(expired.body.status, "needs_reauth");
  const api = await f.request("/api/profile/create", { provider: "codex", name: "api" });
  await f.request("/api/profile/login", { provider: "codex", profileId: api.body.created.id, mode: "apikey", apiKey: otherKey, baseUrl: "https://relay.example.com" });
  const copied = await f.request(`/api/profiles/codex/${api.body.created.id}/clone`, { name: "api-copy" });
  assert.equal(copied.body.ok, true); assert.equal(copied.body.profile.isolated, true); assert.ok(!JSON.stringify(copied.body).includes(otherKey));
  const match = await findDuplicateCodexAuth({ OPENAI_API_KEY: key }, [{ id: "managed", home: target }, { id: "default", home: f.home }], "new", { env: f.env, dataDir: f.dataDir });
  assert.equal(match.profileId, "default");
});

test("M5 directory API contains real paths, filters escapes/files/hidden directories, and authenticates", async (t) => {
  const f = await fixture(t);
  const project = resolve(f.root, "Demo");
  await mkdir(resolve(project, ".git"), { recursive: true }); await mkdir(resolve(f.root, ".hidden"));
  await writeFile(resolve(f.root, "file.txt"), "example");
  await symlink(project, resolve(f.root, "alias")); await symlink(os.tmpdir(), resolve(f.root, "escape"));
  await f.request("/api/projects/register", { path: project });
  const listed = await f.request("/api/fs/list");
  assert.equal(listed.status, 200); assert.equal(listed.body.parentPath, null);
  assert.equal(listed.body.currentPath, listed.body.home);
  assert.ok(listed.body.hiddenCount >= 2);
  assert.ok(!listed.body.entries.some((v) => ["file.txt", "escape", ".hidden"].includes(v.name)));
  const entry = listed.body.entries.find((v) => v.name === "Demo");
  assert.equal(entry.registered, true); assert.equal(entry.isGit, true);
  assert.equal(listed.body.entries.find((v) => v.name === "alias").pathKey, entry.pathKey);
  assert.ok((await f.request("/api/fs/list?showHidden=1")).body.entries.some((v) => v.name === ".hidden"));
  const nested = await f.request("/api/fs/list?path=" + encodeURIComponent("~/Demo")); assert.equal(nested.body.parentPath, listed.body.home);
  assert.equal((await f.request("/api/fs/list?path=" + encodeURIComponent(resolve(f.root, "escape")))).status, 403);
  assert.equal((await f.request("/api/fs/list?path=" + encodeURIComponent(os.tmpdir()))).status, 403);
  const secured = await fixture(t, { requireAuth: true });
  assert.equal((await secured.request("/api/fs/list")).status, 401);
  assert.equal((await secured.request("/api/profiles/codex/parse-paste", { rawText: key })).status, 401);
});

test("M6/M9 explicit login shell read is whitelisted, masked and private; old accounts can isolate", async (t) => {
  let captured;
  const f = await fixture(t, { loginShellSpawnImpl: shellMock({ OPENAI_API_KEY: otherKey, RELAY_KEY: key, UNRELATED_SECRET: "never-save" }, (...args) => { captured = args; }) });
  const profile = await createManagedProfile({ dataDir: f.dataDir, provider: "codex", name: "legacy", env: f.env });
  const manifest = JSON.parse(await readFile(resolve(f.dataDir, "managed-profiles.json"), "utf8")); delete manifest.profiles[0].isolated;
  await writeFile(resolve(f.dataDir, "managed-profiles.json"), JSON.stringify(manifest));
  await writeFile(resolve(profile.home, "config.toml"), 'model_provider = "relay"\n[model_providers.relay]\nenv_key = "RELAY_KEY"\n');
  f.env.RELAY_KEY = key;
  const before = await readdir(f.home);
  const shell = await f.request(`/api/profiles/codex/${profile.id}/read-login-shell-env`, {});
  assert.equal(shell.status, 200); assert.equal(shell.body.savedCount, 2);
  assert.doesNotMatch(JSON.stringify(shell.body), /Demo9aBc|Other8xYz|never-save/);
  assert.equal(shell.body.keySource, "override"); assert.deepEqual(captured[2].stdio, ["ignore", "pipe", "ignore"]);
  assert.match(captured[1].join(), /RELAY_KEY/); assert.doesNotMatch(captured[1].join(), /UNRELATED_SECRET/);
  assert.equal(readCodexEnvOverrides(f.dataDir, profile.id).UNRELATED_SECRET, undefined);
  assert.equal((await stat(resolve(f.dataDir, "profile-env-overrides.json"))).mode & 0o777, 0o600);
  const isolated = await f.request(`/api/profiles/codex/${profile.id}/isolate`, { apiKey: key });
  assert.equal(isolated.body.profile.isolated, true); assert.equal(isolated.body.keySource, "override");
  assert.equal((await readManagedProfiles(f.dataDir))[0].isolated, true);
  assert.equal(buildCodexChildEnv({ ...profile, isolated: true }, {}, { dataDir: f.dataDir }).env.RELAY_KEY, key);
  assert.deepEqual(await readdir(f.home), before);
  assert.equal((await f.request("/api/profiles/codex/default/isolate", { apiKey: key })).status, 400);
  await writeFile(resolve(profile.home, "config.toml"), 'env_key = "BAD; echo example"\n');
  await readLoginShellEnv(profile, { dataDir: f.dataDir, env: f.env, spawnImpl: shellMock({}, (_command, args) => assert.doesNotMatch(args.join(), /BAD;|echo example/)) });
  let killed = false;
  const timeoutChild = new EventEmitter(); timeoutChild.stdout = new PassThrough(); timeoutChild.kill = () => { killed = true; };
  await assert.rejects(readLoginShellEnv(profile, { dataDir: f.dataDir, env: f.env, spawnImpl: () => timeoutChild }), { status: 504 });
  assert.equal(killed, true);
});

test("M4 structured failures distinguish preflight from started turns and never expose credentials", async (t) => {
  for (const [error, category] of [[new Error("401 unauthorized"), "auth_invalid"], [new Error("getaddrinfo ENOTFOUND"), "network_dns"], [new Error("model_not_found"), "model_not_found"], [new Error("429 quota"), "quota_rate_limit"], [new Error("keychain locked"), "keychain_locked"], [Object.assign(new Error("missing"), { code: "local_missing_key" }), "local_missing_key"], [new Error("example failure"), "runtime_error"]]) {
    const meta = codexErrorMeta(error, { turnCreated: false }); assert.equal(meta.category, category);
    assert.equal(meta.preflight, ["auth_invalid", "network_dns", "model_not_found", "local_missing_key"].includes(category));
    assert.equal(codexErrorMeta(error, { turnCreated: true }).preflight, false);
  }
  const f = await fixture(t);
  const profile = await createManagedProfile({ dataDir: f.dataDir, provider: "codex", name: "missing", env: f.env });
  await writeFile(resolve(profile.home, "config.toml"), 'env_key = "RELAY_KEY"\n');
  await f.provider.refreshProfiles();
  await assert.rejects(f.provider.sendTurn({ profileId: profile.id, rawId: "example-thread", text: "example" }), (error) => {
    assert.equal(error.errorMeta.category, "local_missing_key"); assert.equal(error.errorMeta.preflight, true); assert.equal(error.errorMeta.turnCreated, false); assert.equal(error.errorMeta.envKeyName, "RELAY_KEY"); return true;
  });
  const started = await f.request("/api/thread/new", { provider: "codex", profileId: "default", cwd: f.root });
  assert.equal(started.status, 200);
  const original = f.provider.sendTurn.bind(f.provider);
  f.provider.sendTurn = async () => { throw Object.assign(new Error(`401 unauthorized ${key} refresh_token`), { status: 401 }); };
  const failure = await f.request("/api/turn", { threadId: started.body.thread.id, text: "example" });
  assert.equal(failure.body.errorMeta.category, "auth_invalid"); assert.equal(failure.body.errorMeta.preflight, false);
  assert.doesNotMatch(JSON.stringify(failure.body), /Demo9aBc|refresh_token/);
  f.provider.sendTurn = original;
  await f.srv.hub.updateProfileMeta({ provider: "codex", profileId: "default", codexExecMode: true });
  let timer, unsubscribe;
  const completed = new Promise((done, reject) => {
    timer = setTimeout(() => reject(new Error("Mock failure event missing")), 3000);
    unsubscribe = f.srv.hub.subscribe((name, event) => {
      if (name === "provider_event" && event.method === "turn/completed" && event.params?.turn?.error) done(event);
    });
  });
  try {
    await f.request("/api/turn", { threadId: started.body.thread.id, text: "[EXEC_FAIL]" });
    const event = await completed;
    assert.equal(event.errorMeta.turnCreated, true); assert.equal(event.errorMeta.preflight, false);
    assert.equal(event.errorMeta.keySource, "env:OPENAI_API_KEY"); assert.equal(event.errorMeta.keyLast4, key.slice(-4));
    assert.doesNotMatch(JSON.stringify(event), /Demo9aBc|refresh_token/);
  } finally { clearTimeout(timer); unsubscribe(); }
});

test("M10 registered empty project remains in mission topics across restart with canonical identity", async (t) => {
  const f = await fixture(t); const project = resolve(f.root, "Empty"); await mkdir(project);
  const canonical = normalizeProjectPath(project).path;
  await f.request("/api/projects/register", { path: project });
  for (let i = 0; i < 2; i++) {
    const overview = await f.request("/api/mission/overview");
    const topic = overview.body.topics.find((v) => v.primaryCwd === canonical);
    assert.ok(topic); assert.equal(topic.registered, true); assert.equal(typeof topic.pathKey, "string"); assert.ok(topic.pathKey);
  }
  const saved = JSON.parse(await readFile(resolve(f.dataDir, "mission-domains.json"), "utf8"));
  assert.equal(saved.topics.find((v) => v.primaryCwd === canonical).registered, true);
  const restarted = new MissionOverviewService({ dataDir: f.dataDir, hub: f.srv.hub, env: f.env });
  const overview = await restarted.getOverview();
  const topic = overview.topics.find((v) => v.primaryCwd === canonical);
  assert.equal(topic.registered, true); assert.equal(topic.pathKey, normalizeProjectPath(project).pathKey);
});
