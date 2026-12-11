import { discoverCodexProfiles } from "../src/providers/profile-discovery.mjs";
import assert from "node:assert/strict";
import { IncomingMessage, ServerResponse } from "node:http";
import { Duplex } from "node:stream";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { assertCodexHomeWritable, issueCodexLocalWriteNonce, localCodexHome } from "../src/providers/codex-home-guard.mjs";
import { buildCodexChildEnv, detectCodexAuth, saveCodexEnvOverrides } from "../src/providers/codex-env.mjs";
import { findDuplicateCodexAuth, importCodexAuth, listCodexAuthInbox, parseCodexAuthImport, restoreCodexAuth } from "../src/providers/codex-auth-import.mjs";
import { CodexProvider } from "../src/providers/codex-provider.mjs";
import { createManagedProfile, readManagedProfiles } from "../src/managed-profiles.mjs";
import { normalizeProjectPath, registerProject } from "../src/project-registry.mjs";
import { createThreadMetaStore } from "../src/thread-meta-store.mjs";
import { MissionOverviewService } from "../src/mission-overview-service.mjs";
import { createAgentControlServer } from "../src/server.mjs";
import { CodexAppServerClient } from "../src/providers/codex-app-server-client.mjs";
import { CodexExecRunner } from "../src/providers/codex-exec-runner.mjs";

const MOCK_BIN = fileURLToPath(new URL("./helpers/mock-codex-cli.mjs", import.meta.url));
const key = "sk-decoy-0000";
const oauth = (email = "alice@example.com", expired = false) => ({ tokens: {
  id_token: `header.${Buffer.from(JSON.stringify({ email, exp: expired ? 1 : 4102444800, "https://api.openai.com/auth": { chatgpt_account_id: email, chatgpt_plan_type: "plus" } })).toString("base64url")}.signature`,
  access_token: "access-decoy", refresh_token: "refresh-decoy",
} });

async function fixture(t) {
  const root = await mkdtemp(resolve(os.tmpdir(), "ac-wave1-"));
  const dataDir = resolve(root, "data");
  const home = resolve(root, ".codex");
  await Promise.all([mkdir(dataDir), mkdir(home)]);
  const env = { ...process.env, HOME: root, USERPROFILE: root, CODEX_HOME: home, CODEX_BIN: MOCK_BIN, OPENAI_API_KEY: key, OPENAI_BASE_URL: "https://relay.example.com/v1", AGENT_CONTROL_DISABLE_AUTOMATIONS: "1", AGENT_CONTROL_AUTO_INSTALL_CLI: "0", AC_MEMORY_VAULT: "" };
  delete env.AGENT_CONTROL_CODEX_HOMES;
  const closers = [];
  t.after(async () => { for (const close of closers.reverse()) await close(); await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }); });
  return { root, dataDir, home, env, closers };
}
async function snapshot(home) {
  const files = {};
  for (const name of ["auth.json", "config.toml"]) {
    const file = resolve(home, name);
    files[name] = { hash: createHash("sha256").update(await readFile(file)).digest("hex"), mtime: (await stat(file)).mtimeMs };
  }
  return files;
}
async function serverFixture(t, f, profiles, otherProviders = []) {
  const env = { ...f.env, ...(profiles ? { AGENT_CONTROL_CODEX_HOMES: JSON.stringify(profiles) } : {}) };
  const provider = new CodexProvider({ env, dataDir: f.dataDir });
  const logs = [];
  const srv = await createAgentControlServer({ port: 0, host: "127.0.0.1", env, dataDir: f.dataDir, providers: [provider, ...otherProviders], disableRelay: true, disableTunnel: true, disableUpdateCheck: true, disableTelemetry: true, writeErrorLog: (line) => logs.push(line) });
  let closed = false;
  const originalClose = srv.close;
  srv.close = async () => { if (!closed) { closed = true; await originalClose(); } };
  f.closers.push(() => srv.close());
  const request = async (path, body) => {
    // Exercise the real HTTP handler and HTTP response serialization without a TCP listener.
    const chunks = [];
    const socket = new Duplex({ read() {}, write(chunk, _encoding, done) { chunks.push(Buffer.from(chunk)); done(); } });
    socket.remoteAddress = "127.0.0.1";
    const req = new IncomingMessage(socket);
    req.complete = true;
    req.method = body ? "POST" : "GET";
    req.url = path;
    req.headers = { host: "127.0.0.1", "content-type": "application/json" };
    const res = new ServerResponse(req);
    res.assignSocket(socket);
    const finished = new Promise((done, reject) => { res.once("finish", done); res.once("error", reject); });
    srv.server.emit("request", req, res);
    if (body) req.push(Buffer.from(JSON.stringify(body)));
    req.push(null);
    let timer;
    try { await Promise.race([finished, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`Request stalled: ${path}, status=${res.statusCode}, bytes=${chunks.length}`)), 5000); })]); }
    finally { clearTimeout(timer); }
    const text = Buffer.concat(chunks).toString("utf8");
    socket.destroy();
    return { status: res.statusCode, body: JSON.parse(text.slice(text.indexOf("\r\n\r\n") + 4)) };
  };
  return { srv, provider, request, logs };
}

test("I1 local home aliases require action-bound, expiring one-use consent and backup before writes", async (t) => {
  const f = await fixture(t);
  await writeFile(resolve(f.home, "auth.json"), JSON.stringify({ OPENAI_API_KEY: key }));
  await writeFile(resolve(f.home, "config.toml"), 'model = "demo-model"\n');
  const alias = resolve(f.root, "alias");
  await symlink(f.home, alias);
  const before = await snapshot(f.home);
  const opts = { dataDir: f.dataDir, env: f.env, action: "token" };
  await assert.rejects(importCodexAuth(`${alias}/`, oauth(), opts), { statusCode: 409, code: "LOCAL_HOME_PROTECTED" });
  assert.deepEqual(await snapshot(f.home), before);
  const issued = issueCodexLocalWriteNonce(alias, { action: "token", env: f.env });
  await assert.rejects(assertCodexHomeWritable(f.home, { ...opts, action: "apikey", ...issued }), { status: 409 });
  await importCodexAuth(alias, oauth(), { ...opts, ...issued });
  const backups = await listCodexAuthInbox(f.home, { dataDir: f.dataDir });
  const backup = backups.find((item) => item.id.startsWith("home:"));
  assert.ok(backup);
  const dir = resolve(f.dataDir, "backups/codex-home", backup.id.slice(5));
  assert.equal(await readFile(resolve(dir, "auth.json"), "utf8"), JSON.stringify({ OPENAI_API_KEY: key }));
  assert.equal(await readFile(resolve(dir, "config.toml"), "utf8"), 'model = "demo-model"\n');
  assert.equal(JSON.parse(await readFile(resolve(dir, "meta.json"), "utf8")).action, "token");
  await assert.rejects(importCodexAuth(f.home, oauth(), { ...opts, ...issued }), { statusCode: 409 });
  const expired = issueCodexLocalWriteNonce(f.home, { action: "token", env: f.env, now: 1 });
  await assert.rejects(assertCodexHomeWritable(f.home, { ...opts, ...expired }), { status: 409 });
  assert.equal(localCodexHome({ HOME: alias, CODEX_HOME: resolve(alias, "missing", "leaf/") }).path, normalizeProjectPath(resolve(f.home, "missing", "leaf")).path);
  const restoreNonce = issueCodexLocalWriteNonce(f.home, { action: "restore-token", env: f.env });
  await restoreCodexAuth(f.home, backup.id, { ...opts, action: "restore-token", ...restoreNonce });
  assert.equal((await snapshot(f.home))["auth.json"].hash, before["auth.json"].hash);
});

test("all local login and configuration modes stop at the home guard before spawning or writing", async (t) => {
  const f = await fixture(t);
  await writeFile(resolve(f.home, "auth.json"), JSON.stringify(oauth()));
  await writeFile(resolve(f.home, "config.toml"), 'model = "demo-model"\n');
  const provider = new CodexProvider({ env: f.env, dataDir: f.dataDir });
  f.closers.push(() => provider.close());
  const before = await snapshot(f.home);
  for (const mode of ["oauth", "embedded", "device", "terminal", "app", "refresh", "apikey", "clear-apikey", "token"]) {
    await assert.rejects(provider.startProfileLogin("default", { mode, apiKey: key, authJson: JSON.stringify(oauth()) }), { status: 409, code: "LOCAL_HOME_PROTECTED" }, mode);
    assert.deepEqual(await snapshot(f.home), before, mode);
  }
});

test("I2 managed home never silently overwrites, explicit replace backs up and restores both files", async (t) => {
  const f = await fixture(t);
  const profile = await createManagedProfile({ dataDir: f.dataDir, provider: "codex", name: "demo", env: f.env });
  assert.equal(profile.isolated, true);
  assert.equal((await readManagedProfiles(f.dataDir))[0].isolated, true);
  const authPath = resolve(profile.home, "auth.json");
  await writeFile(authPath, JSON.stringify(oauth()));
  const before = await snapshot(profile.home);
  const options = { dataDir: f.dataDir, env: f.env, action: "token" };
  await assert.rejects(importCodexAuth(profile.home, oauth("bob@example.com"), options), { code: "CODEX_HOME_EXISTS" });
  assert.deepEqual(await snapshot(profile.home), before);
  await importCodexAuth(profile.home, oauth("bob@example.com"), { ...options, replaceExisting: true });
  const inbox = await listCodexAuthInbox(profile.home, { dataDir: f.dataDir });
  assert.ok(inbox.some((item) => !item.id.startsWith("home:")));
  const backup = inbox.find((item) => item.id.startsWith("home:"));
  await writeFile(resolve(profile.home, "config.toml"), 'model = "changed"\n');
  await restoreCodexAuth(profile.home, backup.id, options);
  const after = await snapshot(profile.home);
  for (const name of Object.keys(before)) assert.equal(after[name].hash, before[name].hash);
  await assert.rejects(createManagedProfile({ dataDir: f.dataDir, provider: "codex", name: "conflict", customHome: profile.home, env: f.env }), { status: 409 });
});

test("custom managed homes keep isolation and replacement protection after automatic rediscovery", async (t) => {
  const f = await fixture(t);
  const profile = await createManagedProfile({ dataDir: f.dataDir, provider: "codex", name: "demo", customHome: resolve(f.root, ".codex-demo"), env: f.env });
  await writeFile(resolve(profile.home, "auth.json"), JSON.stringify(oauth()));
  const provider = new CodexProvider({ env: f.env, dataDir: f.dataDir });
  f.closers.push(() => provider.close());
  for (let i = 0; i < 2; i++) {
    const discovered = (await provider.refreshProfiles()).find((item) => item.id === profile.id);
    assert.equal(discovered.managed, true);
    assert.equal(discovered.isolated, true);
    assert.equal(buildCodexChildEnv(discovered, f.env).env.OPENAI_API_KEY, undefined);
    await assert.rejects(provider.startProfileLogin(profile.id, { mode: "token", authJson: JSON.stringify(oauth("bob@example.com")) }), { code: "CODEX_HOME_EXISTS" });
  }
  const entries = JSON.parse(await readFile(resolve(f.dataDir, "managed-profiles.json"), "utf8"));
  delete entries.profiles[0].isolated;
  await writeFile(resolve(f.dataDir, "managed-profiles.json"), JSON.stringify(entries));
  const legacy = (await discoverCodexProfiles({ env: f.env, dataDir: f.dataDir })).find((item) => item.id === profile.id);
  assert.equal(legacy.isolated, false);
  assert.equal(buildCodexChildEnv(legacy, f.env).env.OPENAI_API_KEY, key);
});

test("I3/I4 one environment builder isolates new accounts, preserves legacy inheritance and masks origins", async (t) => {
  const f = await fixture(t);
  const home = resolve(f.root, "managed");
  await mkdir(home);
  await writeFile(resolve(home, "config.toml"), 'model_provider = "relay"\nenv_key = "TOP_KEY"\nmodel = "demo-model"\n[model_providers.relay]\nenv_key = "RELAY_KEY"\nbase_url = "https://alice:password@relay.example.com/v1?key=secret"\nwire_api = "responses"\n');
  const env = { ...f.env, RELAY_KEY: key, TOP_KEY: "top-decoy" };
  const profile = { id: "demo", home, isolated: true };
  const isolated = buildCodexChildEnv(profile, env, { dataDir: f.dataDir });
  assert.equal(isolated.env.OPENAI_API_KEY, undefined);
  assert.equal(isolated.env.OPENAI_BASE_URL, undefined);
  assert.equal(isolated.env.RELAY_KEY, undefined);
  assert.equal(isolated.env.TOP_KEY, undefined);
  assert.equal(isolated.env.CODEX_HOME, home);
  assert.equal(isolated.keySource, "missing");
  assert.equal(buildCodexChildEnv({ id: "legacy", home }, env).env.OPENAI_API_KEY, key);
  assert.equal(buildCodexChildEnv({ id: "default", home, isolated: true }, env).env.RELAY_KEY, key);
  const before = await readdir(f.home);
  saveCodexEnvOverrides(f.dataDir, "default", { OPENAI_API_KEY: key, CODEX_HOME: "/Users/alice/projects/demo" });
  const detection = detectCodexAuth({ id: "default", home: f.home }, f.env, { dataDir: f.dataDir });
  assert.equal(detection.keySource, "override");
  assert.equal(detection.keyLast4, "0000");
  assert.equal(detection.hasEnvOverrides, true);
  assert.equal(detection.localDetectionState, "api_env");
  assert.ok(!JSON.stringify(detection).includes(key));
  assert.deepEqual(await readdir(f.home), before);
  assert.equal((await stat(resolve(f.dataDir, "profile-env-overrides.json"))).mode & 0o777, 0o600);
  saveCodexEnvOverrides(f.dataDir, "demo", { RELAY_KEY: key });
  const summary = detectCodexAuth(profile, env, { dataDir: f.dataDir });
  assert.equal(summary.configSummary.baseUrl, "relay.example.com/v1");
  assert.equal(summary.keySource, "override");
  assert.doesNotMatch(JSON.stringify(summary), /password|secret|sk-decoy/);
  saveCodexEnvOverrides(f.dataDir, "default", null);
  assert.equal(detectCodexAuth({ id: "default", home: f.home }, {}, { dataDir: f.dataDir }).hasEnvOverrides, false);
  // Verify both actual process launch sites use the same environment contract.
  const captured = [];
  const spawnImpl = (_command, _args, options) => { captured.push(options.env); throw new Error("captured-only"); };
  const client = new CodexAppServerClient({ profile, codexHome: home, env, dataDir: f.dataDir, spawnImpl });
  await assert.rejects(client.ensureReady(), /captured-only/);
  const runner = new CodexExecRunner({ env, spawnImpl });
  await assert.rejects(runner.runTurn({ profile, profileId: profile.id, codexHome: home, dataDir: f.dataDir, cwd: f.root, text: "mock" }), /captured-only/);
  for (const child of captured) { assert.equal(child.OPENAI_API_KEY, undefined); assert.equal(child.RELAY_KEY, key); assert.equal(child.CODEX_HOME, home); }
});

test("read-only detection reports file, named environment, OAuth, keyring, missing and corrupt states", async (t) => {
  const f = await fixture(t);
  const profile = { id: "legacy", home: f.home };
  const cases = [
    { config: "", auth: null, env: {}, source: "none", state: "empty", ready: false },
    { config: "", auth: JSON.stringify({ OPENAI_API_KEY: key }), env: {}, source: "file", state: "api_file", ready: true },
    { config: 'env_key = "RELAY_KEY"\n', auth: null, env: { RELAY_KEY: key }, source: "env:RELAY_KEY", state: "api_env", ready: true },
    { config: "", auth: JSON.stringify(oauth()), env: {}, source: "oauth", state: "chatgpt_oauth", ready: true },
    { config: 'cli_auth_credentials_store = "keyring"\n', auth: null, env: {}, source: "keyring", state: "keyring", ready: false },
    { config: 'base_url = "https://relay.example.com/v1"\n', auth: null, env: {}, source: "missing", state: "api_missing_key", ready: false },
    { config: "", auth: "{", env: {}, source: "none", state: "corrupted", ready: false },
  ];
  for (const entry of cases) {
    await writeFile(resolve(f.home, "config.toml"), entry.config);
    if (entry.auth === null) await rm(resolve(f.home, "auth.json"), { force: true });
    else await writeFile(resolve(f.home, "auth.json"), entry.auth);
    const detection = detectCodexAuth(profile, entry.env);
    assert.equal(detection.keySource, entry.source);
    assert.equal(detection.localDetectionState, entry.state);
    assert.equal(detection.ready, entry.ready);
    assert.equal(detection.keyLast4, entry.source === "file" || entry.source.startsWith("env:") ? "0000" : "");
    assert.ok(!JSON.stringify(detection).includes(key));
  }
});

test("HTTP nonce, read-only auth-status, safe overrides, keyring repair and honest failed probe", async (t) => {
  const f = await fixture(t);
  delete f.env.OPENAI_API_KEY;
  delete f.env.OPENAI_BASE_URL;
  await writeFile(resolve(f.home, "auth.json"), JSON.stringify(oauth()));
  await writeFile(resolve(f.home, "config.toml"), 'cli_auth_credentials_store = "keyring"\nmodel = "demo-model"\n');
  const { provider, request, logs } = await serverFixture(t, f);
  const before = await snapshot(f.home);
  let calls = 0;
  provider.probeProfile = async () => { calls++; throw new Error(`bad ${key} access_token`); };
  provider.listModels = async () => { calls++; throw new Error("must not run"); };
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => { calls++; throw new Error("auth-status must stay local"); };
  let auth;
  try { auth = await request("/api/profiles/codex/default/auth-status"); }
  finally { globalThis.fetch = originalFetch; }
  assert.equal(auth.status, 200);
  assert.equal(auth.body.authType, "oauth");
  assert.equal(auth.body.email, "alice@example.com");
  assert.equal(auth.body.plan, "plus");
  assert.equal(calls, 0);
  assert.deepEqual(await snapshot(f.home), before);
  const healthBefore = await readFile(resolve(f.dataDir, "profile-health.json"), "utf8").catch(() => "");
  await request("/api/profiles/codex/default/auth-status");
  assert.equal(await readFile(resolve(f.dataDir, "profile-health.json"), "utf8").catch(() => ""), healthBefore);
  const override = await request("/api/profiles/codex/default/env-override", { envOverrides: { OPENAI_API_KEY: key } });
  assert.equal(override.body.keyLast4, "0000");
  assert.equal(override.body.keySource, "override");
  assert.deepEqual(await snapshot(f.home), before);
  const profiles = await request("/api/providers");
  assert.equal(profiles.body.hostName, os.hostname());
  assert.equal(profiles.body.isRemoteRequest, false);
  assert.equal(profiles.body.profiles[0].isolated, false);
  assert.equal(profiles.body.profiles[0].isLocalDefault, true);
  assert.equal(profiles.body.profiles[0].keySource, "override");
  assert.doesNotMatch(JSON.stringify(profiles.body), /sk-decoy/);
  const blocked = await request("/api/profiles/codex/default/fix-keyring-store", {});
  assert.equal(blocked.status, 409);
  assert.equal(blocked.body.error.code, "LOCAL_HOME_PROTECTED");
  assert.deepEqual(await snapshot(f.home), before);
  const consent = await request("/api/profiles/codex/local-write-nonce", { action: "fix-keyring-store" });
  assert.equal((await request("/api/profiles/codex/default/fix-keyring-store", consent.body)).body.repaired, true);
  assert.match(await readFile(resolve(f.home, "config.toml"), "utf8"), /cli_auth_credentials_store = "file"/);
  assert.equal((await request("/api/profiles/codex/default/fix-keyring-store", consent.body)).status, 409);
  const failedProbe = await request("/api/profile/probe", { provider: "codex", profileId: "default" });
  assert.equal(failedProbe.body.ok, false);
  assert.equal(failedProbe.body.results[0].ok, false);
  assert.doesNotMatch(JSON.stringify(failedProbe.body), /sk-decoy|access_token/);
  const nonce = await request("/api/profiles/codex/local-write-nonce", { action: "apikey" });
  const save = await request("/api/profile/login", { provider: "codex", profileId: "default", mode: "apikey", apiKey: key, testConnection: true, ...nonce.body });
  assert.equal(save.body.ok, false);
  assert.equal(save.body.saved, true);
  assert.doesNotMatch(JSON.stringify(save.body) + logs.join(""), /sk-decoy|access_token/);
});

test("API import, explicit mixed choice, duplicate fingerprint, expired OAuth and user-safe errors", async (t) => {
  const f = await fixture(t);
  delete f.env.OPENAI_API_KEY;
  const target = resolve(f.root, "target");
  const other = resolve(f.root, "other");
  await Promise.all([mkdir(target), mkdir(other)]);
  await writeFile(resolve(f.home, "auth.json"), JSON.stringify({ OPENAI_API_KEY: key }));
  await writeFile(resolve(other, "auth.json"), JSON.stringify(oauth()));
  const { request } = await serverFixture(t, f, [{ id: "default", home: f.home }, { id: "target", home: target }, { id: "other", home: other }]);
  const login = (options) => request("/api/profile/login", { provider: "codex", profileId: "target", mode: "token", ...options });
  const apiText = JSON.stringify({ OPENAI_API_KEY: key });
  const choose = await login({ authJson: apiText });
  assert.equal(choose.body.needsEndpointChoice, true);
  await assert.rejects(readFile(resolve(target, "auth.json")), { code: "ENOENT" });
  const imported = await login({ authJson: apiText, providerMode: "official", duplicateAction: "force_import" });
  assert.equal(imported.body.imported, true);
  assert.equal(imported.body.duplicateOf.profileId, "default");
  assert.equal(imported.body.duplicateOf.isLocalDefault, true);
  assert.equal(imported.body.duplicateOf.matchBy, "api_key_fingerprint");
  const mixed = JSON.stringify({ ...oauth(), OPENAI_API_KEY: key });
  assert.equal((await login({ authJson: mixed })).body.needsImportMode, true);
  const fenced = `说明：\n\`\`\`json\n${mixed}\n\`\`\``;
  assert.equal(parseCodexAuthImport(fenced).needsImportMode, true);
  assert.equal(parseCodexAuthImport(fenced, { importMode: "oauth" }).auth_mode, "chatgpt");
  assert.equal(parseCodexAuthImport(fenced, { importMode: "api_key" }).auth_mode, "apikey");
  await rm(resolve(f.home, "auth.json"));
  saveCodexEnvOverrides(f.dataDir, "default", { OPENAI_API_KEY: key });
  const envDuplicate = await findDuplicateCodexAuth(parseCodexAuthImport(apiText), [{ id: "default", home: f.home }], "target", { env: f.env, dataDir: f.dataDir });
  assert.equal(envDuplicate.isLocalDefault, true);
  assert.equal(envDuplicate.matchBy, "api_key_fingerprint");
  for (const broken of ["null", "[]", "true", "1"]) {
    await writeFile(resolve(f.home, "auth.json"), broken);
    const duplicate = await findDuplicateCodexAuth(parseCodexAuthImport(apiText), [{ id: "default", home: f.home }], "target", { env: f.env, dataDir: f.dataDir });
    assert.equal(duplicate.isLocalDefault, true);
  }
  await rm(resolve(f.home, "auth.json"));
  const envImport = await login({ authJson: apiText, providerMode: "official", duplicateAction: "force_import" });
  assert.equal(envImport.body.duplicateOf.isLocalDefault, true);
  assert.equal((await login({ authJson: mixed, importMode: "oauth" })).body.duplicateOf.profileId, "other");
  assert.equal((await login({ authJson: mixed, importMode: "api_key", duplicateAction: "force_import", baseUrl: "https://relay.example.com/v1" })).body.authType, "api_key");
  await writeFile(resolve(target, ".mock-refresh-fail"), "1");
  const expired = await login({ authJson: JSON.stringify(oauth("bob@example.com", true)) });
  assert.equal(expired.body.ok, true);
  assert.equal(expired.body.imported, true);
  assert.equal(expired.body.needsRelogin, true);
  for (const text of ["bad", JSON.stringify({ ...oauth(), tokens: { ...oauth().tokens, id_token: "bad" } })]) {
    const invalid = await login({ authJson: text });
    assert.equal(invalid.status, 400);
    assert.doesNotMatch(invalid.body.error.message, /id_token|access_token|refresh_token|wire_api|cli_auth_credentials_store/);
  }
  assert.equal(parseCodexAuthImport(apiText).auth_mode, "apikey");
});

test("project registration normalizes symlinks and case keys, dual writes idempotently and survives restart", async (t) => {
  const f = await fixture(t);
  const project = resolve(f.root, "Demo");
  await mkdir(resolve(project, ".git"), { recursive: true });
  await writeFile(resolve(project, ".git/HEAD"), "ref: refs/heads/demo-branch\n");
  const alias = resolve(f.root, "link");
  await symlink(project, alias);
  assert.deepEqual(normalizeProjectPath(`${alias}/`), normalizeProjectPath(project));
  assert.equal(normalizeProjectPath(project, { platform: "darwin" }).pathKey, normalizeProjectPath(project).path.toLowerCase());
  assert.equal(normalizeProjectPath(project, { platform: "win32" }).pathKey, normalizeProjectPath(project).path.toLowerCase());
  assert.equal(normalizeProjectPath("~/Demo", { homeDir: f.root }).path, normalizeProjectPath(project).path);
  const { srv, request } = await serverFixture(t, f);
  assert.equal((await request("/api/projects/validate", { path: resolve(f.root, "missing") })).body.valid, false);
  assert.equal((await request("/api/projects/validate", { path: resolve(project, ".git/HEAD") })).body.isDirectory, false);
  const valid = await request("/api/projects/validate", { path: `${alias}/` });
  assert.equal(valid.body.gitBranch, "demo-branch");
  const results = await Promise.all([request("/api/projects/register", { path: project }), request("/api/projects/register", { path: `${alias}/` })]);
  for (const result of results) { assert.equal(result.status, 200); assert.equal(result.body.registeredProjects.length, 1); }
  const saved = JSON.parse(await readFile(resolve(f.dataDir, "thread-meta.json"), "utf8"));
  assert.equal(Object.values(saved.projects)[0].registered, true);
  const topic = await srv.overviewService.findTopicByProjectPath(alias);
  assert.ok(topic);
  await srv.close();
  const restarted = await serverFixture(t, f);
  for (const path of ["/api/projects", "/api/projects/meta", "/api/threads", "/api/mission/overview"]) {
    const result = await restarted.request(path);
    assert.equal(result.status, 200);
    assert.equal(result.body.registeredProjects.length, 1, path);
    assert.equal(result.body.registeredProjects[0].gitBranch, "demo-branch");
  }
  const again = await restarted.request("/api/projects/register", { path: alias });
  assert.equal(again.body.registeredProjects.length, 1);
  assert.equal((await restarted.srv.overviewService.findTopicByProjectPath(project)).id, topic.id);
  const overview = await restarted.request("/api/mission/overview");
  assert.equal(overview.body.topics.filter((item) => item.id === topic.id).length, 1);
});

test("repair: probe keeps original cooldown/auth/official classification while masking response and stored details", async (t) => {
  const f = await fixture(t);
  await writeFile(resolve(f.home, "auth.json"), JSON.stringify(oauth()));
  const { request, provider, logs } = await serverFixture(t, f);
  for (const [message, status, reasonCode] of [
    [`429 usage_limit exceeded OPENAI_API_KEY=${key}`, "cooldown", "rate_limit"],
    [`401 unauthorized access_token=${key}`, "unavailable", "auth"],
    [`403 only allows codex official clients refresh_token=${key}`, "unavailable", "official_client_only"],
  ]) {
    provider.probeProfile = async () => { throw new Error(message); };
    const result = await request("/api/profile/probe", { provider: "codex", profileId: "default" });
    const health = result.body.profiles.find((profile) => profile.id === "default").health;
    assert.equal(result.body.ok, false);
    assert.equal(health.status, status);
    assert.equal(health.reasonCode, reasonCode);
    if (reasonCode === "rate_limit") assert.ok(health.cooldownUntil > Date.now() / 1000);
    if (reasonCode === "official_client_only") assert.equal(health.codexExecSuggested, true);
    const stored = await readFile(resolve(f.dataDir, "profile-health.json"), "utf8");
    assert.doesNotMatch(JSON.stringify(result.body) + stored + logs.join(""), /sk-decoy|access_token|refresh_token/);
  }
});

test("repair: expired OAuth stays usable with refresh credentials and disables only after confirmed refresh failure", async (t) => {
  const f = await fixture(t);
  delete f.env.OPENAI_API_KEY;
  delete f.env.OPENAI_BASE_URL;
  const home = resolve(f.root, "refreshable");
  await mkdir(home);
  const auth = oauth("alice@example.com", true);
  await writeFile(resolve(home, "auth.json"), JSON.stringify(auth));
  const { request, provider } = await serverFixture(t, f, [{ id: "refreshable", home }]);
  const path = "/api/profiles/codex/refreshable/auth-status";
  const status = await request(path);
  assert.equal(status.body.ready, true);
  assert.equal(status.body.needsRefresh, true);
  assert.equal((await provider.refreshProfiles())[0].authenticated, true);
  await writeFile(resolve(home, ".mock-refresh-fail"), "1");
  const failed = await request("/api/profile/login", { provider: "codex", profileId: "refreshable", mode: "refresh" });
  assert.equal(failed.status, 502);
  const blocked = await request(path);
  assert.equal(blocked.body.ready, false);
  assert.equal(blocked.body.needsRelogin, true);
  assert.equal((await provider.refreshProfiles())[0].authenticated, false);
  await rm(resolve(home, ".mock-refresh-fail"));
  assert.equal((await request("/api/profile/login", { provider: "codex", profileId: "refreshable", mode: "refresh" })).body.ok, true);
  assert.equal((await request(path)).body.ready, true);
  // A new credential file also clears the result associated with the previous one.
  await writeFile(resolve(home, ".mock-refresh-fail"), "1");
  await request("/api/profile/login", { provider: "codex", profileId: "refreshable", mode: "refresh" });
  await writeFile(resolve(home, "auth.json"), JSON.stringify(oauth("bob@example.com")));
  assert.equal((await request(path)).body.ready, true);
  const noRefresh = oauth("bob@example.com", true);
  delete noRefresh.tokens.refresh_token;
  await writeFile(resolve(home, "auth.json"), JSON.stringify(noRefresh));
  assert.equal((await request(path)).body.ready, true);
  noRefresh.tokens.access_token = noRefresh.tokens.id_token; // Both tokens are known expired, with no refresh credential.
  await writeFile(resolve(home, "auth.json"), JSON.stringify(noRefresh));
  assert.equal((await request(path)).body.ready, false);
});

test("repair: saving API configuration replaces TOML headers with trailing comments without duplicate declarations", async (t) => {
  const f = await fixture(t);
  const home = resolve(f.root, "toml");
  await mkdir(home);
  await writeFile(resolve(home, "config.toml"), 'model_provider = "custom_api"\n[model_providers.custom_api] # gateway\nname = "old"\nbase_url = "https://old.example.com/v1"\n[[skills.config]] # keep this array\npath = "/tmp/example-skill/SKILL.md"\nenabled = false\n[projects.demo] # keep this table\ntrust_level = "trusted"\n');
  const { request } = await serverFixture(t, f, [{ id: "toml", home }]);
  for (let i = 0; i < 2; i++) {
    const saved = await request("/api/profile/login", { provider: "codex", profileId: "toml", mode: "apikey", apiKey: key, baseUrl: "https://relay.example.com/v1" });
    assert.equal(saved.body.ok, true);
    const config = await readFile(resolve(home, "config.toml"), "utf8");
    assert.equal((config.match(/^\[model_providers\.custom_api\]/gm) || []).length, 1);
    assert.doesNotMatch(config, /old\.example\.com|name = "old"/);
    assert.match(config, /\[\[skills\.config\]\] # keep this array\npath = "\/tmp\/example-skill\/SKILL\.md"\nenabled = false/);
    assert.match(config, /\[projects\.demo\] # keep this table\ntrust_level = "trusted"/);
  }
});

test("repair: managed first API configuration accepts scaffold/empty placeholders and protects subsequent credentials/config", async (t) => {
  const f = await fixture(t);
  const { request } = await serverFixture(t, f);
  const created = await request("/api/profile/create", { provider: "codex", name: "demo-api" });
  assert.equal(created.body.ok, true);
  const { id, home } = created.body.created;
  const save = (extra = {}) => request("/api/profile/login", { provider: "codex", profileId: id, mode: "apikey", apiKey: key, baseUrl: "https://relay.example.com/v1", ...extra });
  assert.equal((await save()).body.ok, true);
  const before = await snapshot(home);
  const blocked = await save({ apiKey: "sk-decoy-1111" });
  assert.equal(blocked.status, 409);
  assert.equal(blocked.body.error.code, "CODEX_HOME_EXISTS");
  assert.deepEqual(await snapshot(home), before);
  assert.equal((await save({ replaceExisting: true, apiKey: "sk-decoy-1111" })).body.ok, true);
  const backups = await listCodexAuthInbox(home, { dataDir: f.dataDir });
  const backup = backups.find((item) => item.id.startsWith("home:"));
  const backupDir = resolve(f.dataDir, "backups/codex-home", backup.id.slice(5));
  for (const file of ["auth.json", "config.toml"]) assert.equal(createHash("sha256").update(await readFile(resolve(backupDir, file))).digest("hex"), before[file].hash);
  // The same first-write rule applies to existing empty and placeholder homes.
  for (const [name, config, auth] of [
    ["empty", "", ""],
    ["comments", "# pending setup\n", "{}"],
    ["placeholder", 'sandbox_mode = "danger-full-access" # initial\napproval_policy = "never"\n', '{"OPENAI_API_KEY":null,"tokens":null}'],
  ]) {
    const target = resolve(f.root, name);
    await mkdir(target);
    await writeFile(resolve(target, "config.toml"), config);
    await writeFile(resolve(target, "auth.json"), auth);
    const added = await request("/api/profile/create", { provider: "codex", name, customHome: target });
    assert.equal(added.status, 200, name);
    const result = await request("/api/profile/login", { provider: "codex", profileId: added.body.created.id, mode: "apikey", apiKey: key });
    assert.equal(result.body.ok, true, name);
  }
  // Configuration without an auth file is still protected if it carries user settings.
  const configured = resolve(f.dataDir, "instances/codex/configured");
  await mkdir(configured, { recursive: true });
  const config = 'model = "demo-model"\n';
  await writeFile(resolve(configured, "config.toml"), config);
  await assert.rejects(assertCodexHomeWritable(configured, { dataDir: f.dataDir, env: f.env, action: "apikey" }), { code: "CODEX_HOME_EXISTS" });
  assert.equal(await readFile(resolve(configured, "config.toml"), "utf8"), config);
});

test("non-Codex auth-status refreshes cached local credentials without probing or changing health", async (t) => {
  const f = await fixture(t);
  const statusFile = resolve(f.root, "claude-local-account.json");
  const initial = { id: "fresh", provider: "claude", installed: true, account: { signedIn: false, email: "", planType: "" } };
  let cached = initial;
  let refreshes = 0;
  const claude = {
    id: "claude", label: "Claude",
    listProfiles: async () => [cached],
    refreshProfiles: async () => { refreshes++; cached = JSON.parse(await readFile(statusFile, "utf8")); return [cached]; },
    probeProfile: async () => assert.fail("auth-status must not probe"),
    listModels: async () => assert.fail("auth-status must not fetch models"),
  };
  await writeFile(statusFile, JSON.stringify(initial));
  const { request } = await serverFixture(t, f, undefined, [claude]);
  const refreshesBefore = refreshes;
  const healthBefore = await readFile(resolve(f.dataDir, "profile-health.json"), "utf8").catch(() => "");
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => assert.fail("auth-status must not make a network request");
  try {
    assert.equal((await request("/api/profiles/claude/fresh/auth-status")).body.ready, false);
    await writeFile(statusFile, JSON.stringify({ ...initial, account: { signedIn: true, email: "alice@example.com", planType: "pro" } }));
    assert.equal((await claude.listProfiles())[0].account.signedIn, false);
    const auth = await request("/api/profiles/claude/fresh/auth-status");
    assert.equal(auth.status, 200);
    assert.equal(auth.body.ready, true);
    assert.equal(auth.body.email, "alice@example.com");
    assert.equal(auth.body.plan, "pro");
    assert.equal(refreshes, refreshesBefore + 2);
  } finally { globalThis.fetch = originalFetch; }
  assert.equal(await readFile(resolve(f.dataDir, "profile-health.json"), "utf8").catch(() => ""), healthBefore);
});

test("explicit Codex API test verifies the saved model and wire API once using the isolated managed environment", async (t) => {
  const f = await fixture(t);
  const home = resolve(f.root, "managed");
  const managed = await createManagedProfile({ dataDir: f.dataDir, provider: "codex", name: "validation", customHome: home, env: f.env });
  const mock = resolve(f.root, "validation-cli.mjs");
  const invocations = resolve(f.root, "validation-invocations.jsonl");
  await writeFile(mock, `#!/usr/bin/env node
import { readFileSync, appendFileSync } from "node:fs";
import { resolve } from "node:path";
if (process.argv[2] === "exec") {
  const args = process.argv.slice(3);
  const model = args[args.indexOf("-m") + 1];
  const config = readFileSync(resolve(process.env.CODEX_HOME, "config.toml"), "utf8");
  const wireApi = config.match(/wire_api\\s*=\\s*"([^"]+)"/)?.[1] || "responses";
  appendFileSync(${JSON.stringify(invocations)}, JSON.stringify({ model, wireApi, args, isolated: !process.env.OPENAI_BASE_URL, managedKey: process.env.OPENAI_API_KEY === "override-validation-key" }) + "\\n");
  if (model === "missing-model" || wireApi === "chat") {
    console.error("invalid endpoint model/protocol: " + process.env.OPENAI_API_KEY);
    process.exit(1);
  }
  console.log(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 3, output_tokens: 1 } }));
} else { await import(${JSON.stringify(new URL("./helpers/mock-codex-cli.mjs", import.meta.url).href)}); }
`, { mode: 0o755 });
  const env = { ...f.env, CODEX_BIN: mock, AGENT_CONTROL_CWD: f.root };
  const provider = new CodexProvider({ env, dataDir: f.dataDir });
  f.closers.push(() => provider.close());
  saveCodexEnvOverrides(f.dataDir, managed.id, { OPENAI_API_KEY: "override-validation-key" });
  assert.equal((await provider.startProfileLogin(managed.id, { mode: "apikey", apiKey: key, baseUrl: "https://relay.example.com/v1", model: "demo-model", wireApi: "responses" })).ok, true);
  assert.equal((await provider.probeProfile(managed.id)).ok, true);
  assert.equal(await readFile(invocations, "utf8").catch(() => ""), "", "ordinary probe and save must not run a model request");
  const cases = [
    { model: "missing-model", wireApi: "responses", ok: false },
    { model: "demo-model", wireApi: "chat", ok: false },
    { model: "demo-model", wireApi: "responses", ok: true },
  ];
  for (const expected of cases) {
    const result = await provider.startProfileLogin(managed.id, { mode: "apikey", apiKey: key, baseUrl: "https://relay.example.com/v1", model: expected.model, wireApi: expected.wireApi, replaceExisting: true, testConnection: true });
    assert.equal(result.ok, expected.ok);
    assert.doesNotMatch(JSON.stringify(result), /override-validation-key|sk-decoy/);
    if (!expected.ok) { assert.equal(result.saved, true); assert.match(result.error, /模型或协议/); }
  }
  const runs = (await readFile(invocations, "utf8")).trim().split("\n").map((line) => JSON.parse(line));
  assert.equal(runs.length, 3);
  for (const [index, run] of runs.entries()) {
    assert.equal(run.model, cases[index].model);
    assert.equal(run.wireApi, cases[index].wireApi);
    assert.equal(run.args[run.args.indexOf("-s") + 1], "read-only");
    assert.ok(run.args.includes("--ephemeral"));
    assert.equal(run.args.at(-1), "Reply with OK.");
    assert.equal(run.isolated, true);
    assert.equal(run.managedKey, true);
    assert.doesNotMatch(JSON.stringify(run.args), /override-validation-key|sk-decoy/);
  }
});
