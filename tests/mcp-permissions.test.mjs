import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { listMcpProjects, listMcpSkillCatalog, readMcpSkill } from "../src/mcp-permissions.mjs";
import { runMcpCommand } from "../src/mcp-command.mjs";
import { createRelayServer } from "../relay/relay-server.mjs";
import { createAgentControlServer } from "../src/server.mjs";
import { renderMcpPermissions, collectMcpSelections, applyMcpSelectionAction, filterMcpSelections } from "../public/mcp-permissions.js";

async function fixture(t) {
  const root = await realpath(await mkdtemp(resolve(os.tmpdir(), "mcp-permissions-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspace = resolve(root, "demo-app");
  const other = resolve(root, "other-app");
  const skill = resolve(root, ".codex/skills/demo-skill");
  const hiddenSkill = resolve(root, ".codex/skills/private-skill");
  await Promise.all([mkdir(workspace), mkdir(other), mkdir(resolve(skill, "references"), { recursive: true }), mkdir(hiddenSkill, { recursive: true })]);
  await writeFile(resolve(workspace, "README.md"), "Demo project\n");
  await writeFile(resolve(skill, "SKILL.md"), "---\nname: demo-skill\ndescription: Demo instructions\n---\nRead references/guide.md first.\n");
  await writeFile(resolve(skill, "references/guide.md"), "Verified reference context\n");
  await writeFile(resolve(skill, ".env"), "PASSWORD=fixture-only\n");
  await writeFile(resolve(hiddenSkill, "SKILL.md"), "---\nname: private-skill\n---\nNot authorized\n");
  const env = { ...process.env, HOME: root, USERPROFILE: root, CODEX_HOME: resolve(root, ".codex"), CLAUDE_CONFIG_DIR: resolve(root, ".claude"),
    AC_MEMORY_VAULT: "", AGENT_CONTROL_DATA_DIR: "", AGENT_CONTROL_CODEX_HOMES: "[]", AGENT_CONTROL_CLAUDE_CONFIG_DIRS: "[]",
    AGENT_CONTROL_AGY_APP_DATA_DIRS: "[]", AGENT_CONTROL_GROK_HOMES: "[]", AGENT_CONTROL_DISABLE_AUTOMATIONS: "1" };
  return { root, workspace, other, skill, hiddenSkill, env };
}

test("Skill discovery deduplicates aliases, picks the latest plugin, and reads only authorized references", async (t) => {
  const f = await fixture(t);
  await mkdir(resolve(f.root, ".claude/skills"), { recursive: true });
  await symlink(f.skill, resolve(f.root, ".claude/skills/alias"), "dir");
  for (const version of ["1.0.0", "2.0.0"]) {
    const dir = resolve(f.root, `.codex/plugins/cache/vendor/plugin/${version}/skills/plugin-skill`);
    await mkdir(dir, { recursive: true });
    await writeFile(resolve(dir, "SKILL.md"), `---\nname: plugin-skill\ndescription: version ${version}\n---\n`);
  }
  const catalog = await listMcpSkillCatalog({ homeDir: f.root, env: f.env });
  assert.equal(catalog.filter((skill) => skill.name === "demo-skill").length, 1);
  assert.equal(catalog.find((skill) => skill.name === "plugin-skill").description, "version 2.0.0");
  const skillId = catalog.find((skill) => skill.name === "demo-skill").id;
  const cfg = { allowedSkills: [f.skill] };
  const context = await readMcpSkill(cfg, { skillId });
  assert.match(context.content, /Read references/);
  assert.ok(context.files.includes("references/guide.md"));
  assert.match((await readMcpSkill(cfg, { skillId, path: "references/guide.md" })).content, /Verified reference/);
  await assert.rejects(() => readMcpSkill({ allowedSkills: [] }, { skillId }));
  await assert.rejects(() => readMcpSkill(cfg, { skillId, path: "../private-skill/SKILL.md" }));
  await assert.rejects(() => readMcpSkill(cfg, { skillId, path: ".env" }));
  await symlink(resolve(f.hiddenSkill, "SKILL.md"), resolve(f.skill, "escaped.md"));
  await assert.rejects(() => readMcpSkill(cfg, { skillId, path: "escaped.md" }));
});

test("Command execution preserves literal args, bounds time/output, and redacts results", async (t) => {
  const f = await fixture(t);
  const marker = ";echo should-stay-an-argument";
  const result = await runMcpCommand({ command: process.execPath, args: ["-e", "console.log(process.argv[1]);console.error('password=fixture-password')", marker], cwd: f.workspace });
  assert.equal(result.exitCode, 0);
  assert.match(result.stdout, /;echo should-stay-an-argument/);
  assert.doesNotMatch(result.stderr, /fixture-password/);
  const timeout = await runMcpCommand({ command: process.execPath, args: ["-e", "setInterval(()=>{},1000)"], cwd: f.workspace, timeoutMs: 100 });
  assert.equal(timeout.timedOut, true);
  const oversized = await runMcpCommand({ command: process.execPath, args: ["-e", "process.stdout.write('a'.repeat(300000))"], cwd: f.workspace });
  assert.equal(oversized.truncated, true);
  assert.ok(oversized.stdout.length <= 12000);
});

test("Existing relay OAuth grants gain and lose command access through host settings", async (t) => {
  const f = await fixture(t);
  const dataDir = resolve(f.root, "data");
  const relay = createRelayServer({ port: 0, host: "127.0.0.1", relayKey: "fixture-key", dataPath: resolve(f.root, "relay.json") });
  await relay.start(); t.after(() => relay.close());
  const server = await createAgentControlServer({ port: 0, host: "127.0.0.1", env: f.env, dataDir, disableTunnel: true, disableUpdateCheck: true });
  await server.start(); t.after(() => server.close());
  async function post(url, body, headers = {}, form = false) {
    return fetch(url, { method: "POST", redirect: "manual", headers: { "Content-Type": form ? "application/x-www-form-urlencoded" : "application/json", ...headers }, body: form ? new URLSearchParams(body) : JSON.stringify(body) });
  }
  const local = (path) => `${server.url}${path}`;
  await post(local("/api/projects/register"), { path: f.workspace });
  await post(local("/api/projects/register"), { path: f.other });
  const initial = await (await fetch(local("/api/mcp/config?reveal=1"))).json();
  assert.equal(initial.allowWorkspaceWrite, false);
  assert.equal(initial.allowCommandExecution, false);
  assert.ok(initial.projects.some((project) => project.path === f.workspace));
  assert.ok(initial.projects.some((project) => project.path === f.other));
  const selected = initial.skills.find((skill) => skill.name === "demo-skill");
  const excluded = initial.skills.find((skill) => skill.name === "private-skill");
  assert.ok(selected);
  assert.equal((await post(local("/api/mcp/config"), { allowWorkspaceWrite: true, allowedRoots: [] })).status, 400);
  assert.equal((await post(local("/api/mcp/config"), { allowCommandExecution: true, allowedRoots: [] })).status, 400);
  assert.equal((await post(local("/api/mcp/config"), { allowedSkills: [f.root] })).status, 400);
  const save = await post(local("/api/mcp/config"), { allowedRoots: [f.workspace, f.other], allowedSkills: [selected.path], allowWorkspaceRead: true, allowCommandExecution: false });
  assert.equal(save.status, 200);
  const persisted = JSON.parse(await readFile(resolve(dataDir, "mcp-config.json"), "utf8"));
  assert.deepEqual(persisted.allowedSkills, [selected.path]);
  assert.equal(persisted.allowCommandExecution, false);
  const invite = await (await post(`${relay.url}/admin/invites`, {}, { "X-Relay-Key": "fixture-key" })).json();
  const paired = await (await post(local("/api/remote/pair"), { relayUrl: relay.url, inviteCode: invite.inviteCode })).json();
  for (let i = 0; i < 100; i++) {
    if ((await (await fetch(local("/api/remote"))).json()).connected) break;
    await new Promise((r) => setTimeout(r, 20));
  }
  const base = `${relay.url}/i/${paired.instanceId}`;
  const browser = await fetch(paired.pairUrl, { redirect: "manual" });
  const cookie = browser.headers.get("set-cookie").split(";")[0];
  const config = await (await fetch(local("/api/mcp/config"))).json();
  assert.equal(config.remoteMcpUrl, `${base}/mcp`);
  for (const path of ["oauth-protected-resource", "oauth-authorization-server"]) {
    assert.equal((await fetch(`${relay.url}/.well-known/${path}/i/${paired.instanceId}/mcp`)).status, 200);
  }
  const redirect = "https://oauth-redirect.googleusercontent.com/r/fixture";
  async function grant(path, scopes) {
    const meta = await (await fetch(`${base}${path}/.well-known/oauth-authorization-server`)).json();
    const client = await (await post(meta.registration_endpoint, { redirect_uris: [redirect], client_name: "Fixture" })).json();
    const verifier = "v".repeat(64);
    const args = new URLSearchParams({ client_id: client.client_id, redirect_uri: redirect, response_type: "code", resource: `${base}${path}`, scope: scopes,
      code_challenge_method: "S256", code_challenge: createHash("sha256").update(verifier).digest("base64url") });
    const page = await fetch(`${meta.authorization_endpoint}?${args}`, { headers: { Cookie: cookie } });
    assert.equal(page.status, 200);
    const html = await page.text();
    assert.match(html, /包括已有连接在内均可执行命令/);
    const ticket = html.match(/name="ticket" value="([\w-]+)"/)[1];
    const approved = await post(meta.authorization_endpoint, { ticket, decision: "allow" }, { Cookie: cookie, Origin: relay.url }, true);
    assert.equal(approved.status, 200);
    const callback = new URL((await approved.text()).match(/<a href="([^"]+)"/)[1].replaceAll("&amp;", "&"));
    const tokens = await (await post(meta.token_endpoint, { grant_type: "authorization_code", client_id: client.client_id, redirect_uri: redirect,
      code: callback.searchParams.get("code"), code_verifier: verifier }, {}, true)).json();
    assert.equal(tokens.scope, scopes);
    return { ...tokens, client_id: client.client_id, tokenEndpoint: meta.token_endpoint };
  }
  const legacy = await grant("/mcp", "mcp:read");
  async function rpc(path, token, method, params = {}) {
    const response = await post(`${base}${path}`, { jsonrpc: "2.0", id: 1, method, params }, { Authorization: `Bearer ${token}` });
    assert.equal(response.status, 200);
    return (await response.json()).result;
  }
  const legacyTools = (await rpc("/mcp", legacy.access_token, "tools/list")).tools;
  assert.equal(legacyTools.length, 15);
  assert.equal(legacyTools.find((tool) => tool.name === "remodeck_workspace_edit").annotations.destructiveHint, true);
  assert.equal(legacyTools.find((tool) => tool.name === "remodeck_workspace_edit").annotations.openWorldHint, false);
  assert.equal(legacyTools.find((tool) => tool.name === "remodeck_command_execute").annotations.destructiveHint, true);
  assert.ok(!legacyTools.some((tool) => tool.name === "remodeck_memory_set"));
  const call = (token, name, args = {}) => rpc("/mcp", token, "tools/call", { name, arguments: args });
  const listed = await call(legacy.access_token, "remodeck_skill_list");
  const skillList = JSON.parse(listed.content[0].text).skills;
  assert.deepEqual(skillList.map((skill) => skill.id), [selected.id]);
  assert.match((await call(legacy.access_token, "remodeck_skill_read", { skillId: selected.id, path: "references/guide.md" })).content[0].text, /Verified reference/);
  assert.equal((await call(legacy.access_token, "remodeck_skill_read", { skillId: excluded.id })).isError, true);
  const command = { cwd: f.workspace, command: process.execPath, args: ["-e", "require('node:fs').writeFileSync('result.txt','executed');console.log('done')"] };
  assert.equal((await call(legacy.access_token, "remodeck_command_execute", command)).isError, true);
  assert.equal((await call(legacy.access_token, "remodeck_workspace_edit", { cwd: f.workspace, edits: [{ path: "created.txt", newText: "hi" }] })).isError, true);
  await assert.rejects(() => readFile(resolve(f.workspace, "result.txt")));

  // Enabling allowWorkspaceWrite alone allows atomic batch edits while keeping command execution blocked
  await post(local("/api/mcp/config"), { allowWorkspaceWrite: true, allowCommandExecution: false });
  assert.equal((await call(legacy.access_token, "remodeck_command_execute", command)).isError, true);
  const editRes = JSON.parse((await call(legacy.access_token, "remodeck_workspace_edit", {
    cwd: f.workspace,
    edits: [
      { path: "src/feature.mjs", newText: "export const a = 1;\nexport const b = 2;\n" },
      { path: "src/feature.mjs", oldText: "export const b = 2;", newText: "export const b = 20;" },
    ],
  })).content[0].text);
  assert.equal(editRes.ok, true);
  assert.equal(editRes.filesChanged, 1);
  assert.equal(editRes.editsApplied, 2);
  assert.equal(await readFile(resolve(f.workspace, "src/feature.mjs"), "utf8"), "export const a = 1;\nexport const b = 20;\n");
  // Sensitive & outside-workspace writes remain blocked
  assert.equal((await call(legacy.access_token, "remodeck_workspace_edit", { cwd: f.workspace, edits: [{ path: ".env", newText: "X=1" }] })).isError, true);
  assert.equal((await call(legacy.access_token, "remodeck_workspace_edit", { cwd: f.root, edits: [{ path: "escape.txt", newText: "X=1" }] })).isError, true);
  await post(local("/api/mcp/config"), { allowWorkspaceWrite: false });
  assert.equal((await call(legacy.access_token, "remodeck_workspace_edit", { cwd: f.workspace, edits: [{ path: "src/feature.mjs", oldText: "20", newText: "30" }] })).isError, true);
  assert.equal(await readFile(resolve(f.workspace, "src/feature.mjs"), "utf8"), "export const a = 1;\nexport const b = 20;\n");

  await post(local("/api/mcp/config"), { allowCommandExecution: true });
  const executed = JSON.parse((await call(legacy.access_token, "remodeck_command_execute", command)).content[0].text);
  assert.equal(executed.exitCode, 0);
  assert.equal(await readFile(resolve(f.workspace, "result.txt"), "utf8"), "executed");
  assert.equal((await call(legacy.access_token, "remodeck_command_execute", { ...command, cwd: f.root })).isError, true);
  const refreshed = await (await post(legacy.tokenEndpoint, { grant_type: "refresh_token", client_id: legacy.client_id, refresh_token: legacy.refresh_token }, {}, true)).json();
  assert.equal(refreshed.scope, "mcp:read");
  assert.equal(JSON.parse((await call(refreshed.access_token, "remodeck_command_execute", { ...command, args: ["-e", "console.log('refreshed')"] })).content[0].text).stdout.trim(), "refreshed");
  await post(local("/api/mcp/config"), { allowCommandExecution: false });
  assert.equal((await call(legacy.access_token, "remodeck_command_execute", command)).isError, true);
  assert.equal((await fetch(`${base}/api/mcp/config`, { headers: { Authorization: `Bearer ${legacy.access_token}` } })).status, 401);

  // Verify OAuth workspace operations automatically fused into a virtual conversation under f.workspace
  const threadsBeforeSummary = await (await fetch(local("/api/threads"))).json();
  const autoCollabThread = (threadsBeforeSummary.threads || []).find((th) => th.provider === "web" && th.source === "mcp-collab");
  assert.ok(autoCollabThread, "MCP OAuth operations should automatically materialize a virtual collaboration thread");
  const autoDetail = await (await fetch(local(`/api/thread?id=${encodeURIComponent(autoCollabThread.id)}`))).json();
  assert.equal(autoDetail.thread.turns.length, 1);
  assert.ok(autoDetail.thread.turns[0].items.some((it) => it.type === "mcpToolCall" && it.tool === "workspace_edit"));
  assert.match(autoDetail.thread.turns[0].items.at(-1).text, /src\/feature\.mjs/);

  // Posting remodeck_session_summary seals Turn 1 with custom title, Markdown summary, and clickable file previews
  const sumRes = JSON.parse((await call(legacy.access_token, "remodeck_session_summary", {
    cwd: f.workspace,
    title: "完成特性模块开发与测试",
    userPrompt: "请新建 feature.mjs 并执行校验脚本",
    summary: "已完成开发并通过校验，核心代码见 [src/feature.mjs](src/feature.mjs#L2)。",
    files: ["src/feature.mjs", "result.txt"],
  })).content[0].text);
  assert.equal(sumRes.ok, true);
  assert.equal(sumRes.threadId, autoCollabThread.id);
  assert.equal(sumRes.title, "完成特性模块开发与测试");

  const afterSumDetail = await (await fetch(local(`/api/thread?id=${encodeURIComponent(autoCollabThread.id)}`))).json();
  assert.equal(afterSumDetail.thread.title, "完成特性模块开发与测试");
  assert.equal(afterSumDetail.thread.turns.length, 1);
  const turn1 = afterSumDetail.thread.turns[0];
  assert.equal(turn1.items[0].content[0].text, "请新建 feature.mjs 并执行校验脚本");
  assert.match(turn1.items.at(-1).text, /\[src\/feature\.mjs\]\(src\/feature\.mjs#L2\)/);
  assert.match(turn1.items.at(-1).text, /\[result\.txt\]\(result\.txt\)/);

  // Clicking a file link inside that virtual conversation resolves via /api/thread/file seamlessly
  const filePreviewRes = await fetch(local(`/api/thread/file?${new URLSearchParams({ threadId: autoCollabThread.id, path: "src/feature.mjs#L2" })}`));
  assert.equal(filePreviewRes.status, 200);
  const filePreviewMeta = await filePreviewRes.json();
  assert.match(filePreviewMeta.content, /export const b = 20;/);
  assert.equal(filePreviewMeta.startLine, 2);

  // Follow-up activity + summary appends Turn 2 into the same virtual conversation
  await call(legacy.access_token, "remodeck_workspace_read_file", { cwd: f.workspace, path: "src/feature.mjs", startLine: 1, endLine: 5 });
  const sumRes2 = JSON.parse((await call(legacy.access_token, "remodeck_session_summary", {
    cwd: f.workspace,
    title: "复查 feature.mjs 导出常量",
    summary: "已复查 `src/feature.mjs`，无需额外改动。",
    files: ["src/feature.mjs"],
  })).content[0].text);
  assert.equal(sumRes2.threadId, autoCollabThread.id);
  const turn2Detail = await (await fetch(local(`/api/thread?id=${encodeURIComponent(autoCollabThread.id)}`))).json();
  assert.equal(turn2Detail.thread.turns.length, 2);
  assert.equal(turn2Detail.thread.title, "完成特性模块开发与测试");
});

test("MCP setup separates local and remote URLs and keeps credentials out of the markup", () => {
  const config = {
    localMcpUrl: "http://127.0.0.1:43310/mcp",
    remoteMcpUrl: "https://relay.example.com/i/demo/mcp",
    token: "fixture-secret", maskedToken: "fi••••et",
    snippets: { mcpJson: "Bearer fixture-secret", claudeAdd: "cli fixture-secret" },
  };
  const html = renderMcpPermissions(config);
  assert.doesNotMatch(html, /fixture-secret/);
  assert.match(html, /copy-mcp-url/);
  assert.match(html, /copy-mcp-local-url/);
  assert.match(html, /copy-mcp-json/);
  assert.doesNotMatch(renderMcpPermissions({ ...config, remoteMcpUrl: "" }), /copy-mcp-url/);
  assert.doesNotMatch(renderMcpPermissions(config, { remote: true }), /copy-mcp-token|save-mcp|rotate-mcp-token/);
});

test("Permission UI escapes skill metadata and batch selection preserves independent projects and manual roots", () => {
  const html = renderMcpPermissions({ projects: [{ path: "/demo/a", name: "<img src=x>" }], skills: [{ path: "/skills/a", name: "skill", description: "<script>bad</script>" }], allowedRoots: ["/demo/a"] });
  assert.ok(!html.includes("<img src=x>"));
  assert.ok(!html.includes("<script>bad"));
  assert.match(html, /mcp-projects-all/); assert.match(html, /mcp-skills-all/);
  assert.ok(!html.match(/id="mcpAllowWriteCheck"[^>]*checked/));
  assert.ok(!html.match(/id="mcpAllowCommandsCheck"[^>]*checked/));
  const projects = [{ value: "/demo/a", checked: true }, { value: "/demo/b", checked: false }];
  const skills = [{ value: "/skills/a", checked: false }, { value: "/skills/b", checked: false }];
  const bulk = { label: {}, buttons: [{}, {}], querySelector() { return this.label; }, querySelectorAll() { return this.buttons; } };
  const rows = [{ dataset: { mcpSearch: "alpha /demo/a" }, hidden: false }, { dataset: { mcpSearch: "beta /demo/b" }, hidden: false }];
  projects.forEach((input, i) => { input.closest = () => rows[i]; rows[i].querySelector = () => input; });
  skills.forEach((input) => { input.closest = () => ({ hidden: false }); });
  const root = {
    querySelectorAll(selector) { const all = selector.includes("mcp-projects") ? projects : skills; return selector.endsWith(":checked") ? all.filter((item) => item.checked) : all; },
    querySelector(selector) {
      if (selector === "#mcpAllowedRootsInput") return { value: "/manual/path\n/demo/a" };
      if (selector === "#mcpAllowWriteCheck") return { checked: true };
      if (selector === "#mcpAllowCommandsCheck") return { checked: false };
      return {
        querySelectorAll: () => rows,
        querySelector: (s) => s === ".mcp-bulk" ? bulk : { getAttribute: () => "false" },
      };
    },
  };
  applyMcpSelectionAction(root, "mcp-projects-all");
  applyMcpSelectionAction(root, "mcp-skills-all");
  assert.deepEqual(collectMcpSelections(root), {
    allowedRoots: ["/demo/a", "/demo/b", "/manual/path"],
    allowedSkills: ["/skills/a", "/skills/b"],
    allowWorkspaceWrite: true,
    allowCommandExecution: false,
  });
  filterMcpSelections(root, "projects", "alpha");
  assert.deepEqual(rows.map((row) => row.hidden), [false, true]);
  assert.equal(bulk.label.textContent, "匹配 1 项");
  applyMcpSelectionAction(root, "mcp-projects-none");
  assert.deepEqual(collectMcpSelections(root).allowedRoots, ["/demo/b", "/manual/path", "/demo/a"]);
  projects[1].checked = false;
  applyMcpSelectionAction(root, "mcp-projects-all");
  assert.deepEqual(projects.map((item) => item.checked), [true, false]);
  filterMcpSelections(root, "projects", "");
  applyMcpSelectionAction(root, "mcp-projects-all");
  applyMcpSelectionAction(root, "mcp-skills-none");
  assert.deepEqual(collectMcpSelections(root).allowedSkills, []);
  assert.equal(bulk.label.textContent, "共 2 项");
});

test("MCP project catalog filters temporary session directories and sorts by most recently used", async (t) => {
  const f = await fixture(t);
  const codexTemp = resolve(f.root, "Documents/Codex/2026-07-07/new-chat");
  await mkdir(codexTemp, { recursive: true });
  const srcDir = await realpath(fileURLToPath(new URL("../src", import.meta.url)));
  const publicDir = await realpath(fileURLToPath(new URL("../public", import.meta.url)));

  const listed = await listMcpProjects({
    registered: [
      { path: f.workspace, name: "demo-app" },
      { path: f.other, name: "alpha-unused" },
    ],
    threads: [
      { cwd: codexTemp, updatedAt: 9_999_999_999 },
      { cwd: f.workspace, updatedAt: 1_700_000_200 },
      { cwd: publicDir, updatedAt: 1_700_000_500_000 },
      { cwd: srcDir, updatedAt: "2026-12-11T10:00:00Z" },
    ],
  });

  assert.equal(listed.some((item) => item.path === codexTemp), false);
  assert.deepEqual(
    listed.map((item) => item.path),
    [srcDir, publicDir, f.workspace, f.other],
  );

  const withExplicitAllowed = await listMcpProjects({
    allowedRoots: [codexTemp],
    threads: [{ cwd: codexTemp, updatedAt: 1_700_000_100 }],
  });
  assert.deepEqual(withExplicitAllowed.map((item) => item.path), [codexTemp]);
});
