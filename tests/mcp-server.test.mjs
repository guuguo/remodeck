import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { MemoryVault, defaultVaultPath } from "../src/memory-vault.mjs";
import { createAgentControlServer } from "../src/server.mjs";

async function mcpPost(url, payload, headers = {}) {
  const res = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...headers,
    },
    body: JSON.stringify(payload),
  });
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch {}
  return { status: res.status, json, text };
}

test("Streamable HTTP /mcp enforces Bearer auth, cross-site protection, secret redaction, and workspace allowlist", async (t) => {
  const root = await mkdtemp(resolve(os.tmpdir(), "ac-mcp-http-"));
  const dataDir = resolve(root, "data");
  const workspaceDir = resolve(root, "demo-app");
  const outsideDir = resolve(root, "outside");
  await Promise.all([
    mkdir(dataDir, { recursive: true }),
    mkdir(resolve(workspaceDir, "src"), { recursive: true }),
    mkdir(outsideDir, { recursive: true }),
  ]);

  const fakeApiKey = "sk-" + "workspacedummy1234567890abc";
  await writeFile(resolve(workspaceDir, "src/app.mjs"), `export const msg = "hello";\nconst key = "${fakeApiKey}";\nconst password = "super_secret_pw";\n`, "utf8");
  await writeFile(resolve(workspaceDir, ".env"), "SECRET_ENV=topsecret\n", "utf8");
  await writeFile(resolve(outsideDir, "secret.txt"), "outside secret\n", "utf8");

  const vault = new MemoryVault(defaultVaultPath(dataDir));
  await vault.syncProjects({
    domains: [{ id: "demo", name: "Demo" }],
    topics: [{ id: "demo-app", name: "Demo App", domainId: "demo", primaryCwd: workspaceDir, keywords: ["demo"] }],
  });

  const env = {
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

  const mcpUrl = `${server.url}/mcp`;

  // 1. Missing or wrong Bearer token -> 401
  const unauthed = await mcpPost(mcpUrl, { jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
  assert.equal(unauthed.status, 401);

  const wrongTok = await mcpPost(
    mcpUrl,
    { jsonrpc: "2.0", id: 1, method: "initialize", params: {} },
    { Authorization: "Bearer wrong_token" },
  );
  assert.equal(wrongTok.status, 401);

  // 2. Fetch real token from /api/mcp/config?reveal=1
  const cfgRes = await fetch(`${server.url}/api/mcp/config?reveal=1`);
  assert.equal(cfgRes.status, 200);
  const cfg = await cfgRes.json();
  assert.ok(cfg.token?.startsWith("rdmcp_"));
  const authHeader = { Authorization: `Bearer ${cfg.token}` };

  // 3. Cross-site browser origin rejected with 403 even with token
  const crossSite = await mcpPost(
    mcpUrl,
    { jsonrpc: "2.0", id: 1, method: "ping" },
    { ...authHeader, Origin: "https://evil.example.com" },
  );
  assert.equal(crossSite.status, 403);

  // 4. Initialize + tools/list
  const initRes = await mcpPost(mcpUrl, {
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: { protocolVersion: "2024-11-05" },
  }, authHeader);
  assert.equal(initRes.status, 200);
  assert.equal(initRes.json.result.protocolVersion, "2024-11-05");

  const toolsRes = await mcpPost(mcpUrl, { jsonrpc: "2.0", id: 2, method: "tools/list" }, authHeader);
  assert.equal(toolsRes.status, 200);
  const toolNames = toolsRes.json.result.tools.map((tool) => tool.name);
  assert.ok(toolNames.includes("remodeck_memory_set"));
  assert.ok(toolNames.includes("remodeck_task_handoff"));
  assert.ok(toolNames.includes("remodeck_workspace_read_file"));

  // 5. Memory write redacts secret and reads back safely
  const fakeInputSecret = "sk-" + "mcptest1234567890abcdef";
  const setRes = await mcpPost(mcpUrl, {
    jsonrpc: "2.0",
    id: 3,
    method: "tools/call",
    params: {
      name: "remodeck_memory_set",
      arguments: {
        kind: "fact",
        scope: "demo-app",
        key: "测试凭据",
        value: `不能落盘 ${fakeInputSecret}`,
      },
    },
  }, authHeader);
  assert.equal(setRes.status, 200);
  const setPayload = JSON.parse(setRes.json.result.content[0].text);
  assert.equal(setPayload.receipt.redacted, true);
  assert.doesNotMatch(setPayload.receipt.value, new RegExp(fakeInputSecret));

  const briefRes = await mcpPost(mcpUrl, {
    jsonrpc: "2.0",
    id: 4,
    method: "tools/call",
    params: { name: "remodeck_memory_brief", arguments: { topic: "demo-app" } },
  }, authHeader);
  assert.match(briefRes.json.result.content[0].text, /测试凭据/);
  assert.doesNotMatch(briefRes.json.result.content[0].text, new RegExp(fakeInputSecret));

  // 6. Workspace read blocked until explicitly authorized
  const blockedRead = await mcpPost(mcpUrl, {
    jsonrpc: "2.0",
    id: 5,
    method: "tools/call",
    params: { name: "remodeck_workspace_read_file", arguments: { cwd: workspaceDir, path: "src/app.mjs" } },
  }, authHeader);
  assert.equal(blockedRead.json.result.isError, true);

  // Enable workspace read with allowedRoots
  const enableRes = await fetch(`${server.url}/api/mcp/config`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ allowWorkspaceRead: true, allowedRoots: [workspaceDir] }),
  });
  assert.equal(enableRes.status, 200);

  const okRead = await mcpPost(mcpUrl, {
    jsonrpc: "2.0",
    id: 6,
    method: "tools/call",
    params: { name: "remodeck_workspace_read_file", arguments: { cwd: workspaceDir, path: "src/app.mjs" } },
  }, authHeader);
  assert.notEqual(okRead.json.result.isError, true);
  const readData = JSON.parse(okRead.json.result.content[0].text);
  assert.match(readData.content, /export const msg = "hello"/);
  assert.doesNotMatch(readData.content, new RegExp(fakeApiKey));
  assert.doesNotMatch(readData.content, /super_secret_pw/);

  // Sensitive file & traversal blocked even when workspace enabled
  const envRead = await mcpPost(mcpUrl, {
    jsonrpc: "2.0",
    id: 7,
    method: "tools/call",
    params: { name: "remodeck_workspace_read_file", arguments: { cwd: workspaceDir, path: ".env" } },
  }, authHeader);
  assert.equal(envRead.json.result.isError, true);

  const outsideRead = await mcpPost(mcpUrl, {
    jsonrpc: "2.0",
    id: 8,
    method: "tools/call",
    params: { name: "remodeck_workspace_read_file", arguments: { cwd: workspaceDir, path: "../outside/secret.txt" } },
  }, authHeader);
  assert.equal(outsideRead.json.result.isError, true);
});

test("Stdio scripts/ac-mcp.mjs handles JSON-RPC initialize, tools/list, and task handoff", async (t) => {
  const root = await mkdtemp(resolve(os.tmpdir(), "ac-mcp-stdio-"));
  const dataDir = resolve(root, "data");
  await mkdir(dataDir, { recursive: true });
  t.after(() => rm(root, { recursive: true, force: true }));

  const cliPath = fileURLToPath(new URL("../scripts/ac-mcp.mjs", import.meta.url));
  const child = spawn(process.execPath, [cliPath, "--data-dir", dataDir, "--read-only"], {
    env: {
      ...process.env,
      HOME: root,
      USERPROFILE: root,
      AC_MEMORY_VAULT: "",
      AGENT_CONTROL_DATA_DIR: "",
    },
    stdio: ["pipe", "pipe", "pipe"],
  });
  t.after(() => {
    try { child.kill(); } catch {}
  });

  const responses = [];
  let buf = "";
  child.stdout.on("data", (chunk) => {
    buf += chunk.toString("utf8");
    const lines = buf.split("\n");
    buf = lines.pop() || "";
    for (const line of lines) {
      if (line.trim()) responses.push(JSON.parse(line));
    }
  });

  child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} })}\n`);
  child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" })}\n`);
  child.stdin.write(`${JSON.stringify({
    jsonrpc: "2.0",
    id: 3,
    method: "tools/call",
    params: { name: "remodeck_memory_set", arguments: { kind: "fact", scope: "me", key: "k", value: "v" } },
  })}\n`);

  const deadline = Date.now() + 4000;
  while (responses.length < 3 && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.equal(responses.length, 3);
  assert.equal(responses[0].id, 1);
  assert.ok(responses[1].result.tools.length >= 10);
  // --read-only blocks write
  assert.equal(responses[2].result.isError, true);
});

test("Workspace security rejects .env/.git roots, case-insensitive .GIT, symlinks to .env, ReDoS globs, hidden memory files, and unsafe /api/mcp/config mutations", async (t) => {
  const { chmod, symlink } = await import("node:fs/promises");
  const { listWorkspaceFiles, readWorkspaceFile, resolveSafeWorkspacePath } = await import("../src/readonly-workspace.mjs");

  const root = await mkdtemp(resolve(os.tmpdir(), "ac-mcp-sec-"));
  const dataDir = resolve(root, "data");
  const workspaceDir = resolve(root, "workspace");
  await Promise.all([
    mkdir(dataDir, { recursive: true }),
    mkdir(resolve(workspaceDir, ".git"), { recursive: true }),
    mkdir(resolve(workspaceDir, ".GIT"), { recursive: true }),
    mkdir(resolve(workspaceDir, "sub/.git"), { recursive: true }),
  ]);
  t.after(() => rm(root, { recursive: true, force: true }));

  await writeFile(resolve(workspaceDir, ".env"), "API_KEY=secret_env_123\n", "utf8");
  await writeFile(resolve(workspaceDir, ".git/config"), "[core]\n", "utf8");
  await writeFile(resolve(workspaceDir, ".GIT/config"), "[core]\n", "utf8");
  await writeFile(resolve(workspaceDir, "sub/.git/HEAD"), "ref: refs/heads/main\n", "utf8");
  await writeFile(resolve(workspaceDir, "README.md"), "# Safe Workspace\n", "utf8");
  await chmod(resolve(workspaceDir, "README.md"), 0o644);
  await symlink(resolve(workspaceDir, ".env"), resolve(workspaceDir, "link-to-env.txt"));

  await assert.rejects(() => resolveSafeWorkspacePath(resolve(workspaceDir, ".env"), "."));
  await assert.rejects(() => resolveSafeWorkspacePath(resolve(workspaceDir, ".git"), "."));
  await assert.rejects(() => readWorkspaceFile(workspaceDir, "."));
  await assert.rejects(() => readWorkspaceFile(workspaceDir, ".GIT/config"));
  await assert.rejects(() => readWorkspaceFile(workspaceDir, "sub/.git/HEAD"));
  await assert.rejects(() => readWorkspaceFile(workspaceDir, "link-to-env.txt"));

  const t0 = performance.now();
  const listed = await listWorkspaceFiles(workspaceDir, { glob: "********Z" });
  assert.ok(performance.now() - t0 < 200, "adversarial glob should finish cleanly without ReDoS");
  assert.deepEqual(listed.files, []);

  const vaultDir = defaultVaultPath(dataDir);
  await Promise.all([
    mkdir(resolve(vaultDir, ".obsidian"), { recursive: true }),
    mkdir(resolve(vaultDir, "notes"), { recursive: true }),
  ]);
  await writeFile(resolve(vaultDir, ".obsidian/workspace.json"), '{"secret":"no"}', "utf8");
  await writeFile(resolve(vaultDir, "notes/secret.txt"), "non-markdown", "utf8");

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

  const crossSiteCfg = await fetch(`${server.url}/api/mcp/config`, {
    method: "POST",
    headers: { "Sec-Fetch-Site": "cross-site", "Content-Type": "application/json" },
    body: JSON.stringify({ enabled: true }),
  });
  assert.equal(crossSiteCfg.status, 403);

  const nonJsonCfg = await fetch(`${server.url}/api/mcp/config`, {
    method: "POST",
    headers: { "Content-Type": "text/plain" },
    body: JSON.stringify({ enabled: true }),
  });
  assert.equal(nonJsonCfg.status, 415);

  const okCfgRes = await fetch(`${server.url}/api/mcp/config`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      enabled: true,
      allowWorkspaceRead: true,
      allowedRoots: [workspaceDir],
      reveal: true,
    }),
  });
  assert.equal(okCfgRes.status, 200);
  const okCfg = await okCfgRes.json();
  assert.ok(okCfg.token);

  const mcpUrl = `${server.url}/mcp`;
  const authHeader = { Authorization: `Bearer ${okCfg.token}` };
  const initRes = await mcpPost(mcpUrl, { jsonrpc: "2.0", id: 1, method: "initialize", params: {} }, authHeader);
  assert.equal(initRes.status, 200);

  for (const [id, name, args] of [
    [2, "remodeck_memory_get", { path: ".obsidian/workspace.json" }],
    [3, "remodeck_memory_get", { path: "notes/secret.txt" }],
    [4, "remodeck_workspace_read_file", { cwd: resolve(workspaceDir, ".env"), path: "." }],
    [5, "remodeck_workspace_read_file", { cwd: workspaceDir, path: ".GIT/config" }],
    [6, "remodeck_workspace_read_file", { cwd: workspaceDir, path: "link-to-env.txt" }],
  ]) {
    const callRes = await mcpPost(mcpUrl, {
      jsonrpc: "2.0",
      id,
      method: "tools/call",
      params: { name, arguments: args },
    }, authHeader);
    assert.equal(callRes.status, 200);
    assert.equal(callRes.json?.result?.isError, true, `${name} should reject ${JSON.stringify(args)}`);
  }
});

test("editWorkspaceFiles applies multi-file batches atomically, supports >512KB files & CRLF, and leaves disk untouched on any failed hunk", async (t) => {
  const { readFile, symlink } = await import("node:fs/promises");
  const { editWorkspaceFiles, readWorkspaceFile, searchWorkspaceCode } = await import("../src/readonly-workspace.mjs");

  const root = await mkdtemp(resolve(os.tmpdir(), "ac-ws-edit-"));
  t.after(() => rm(root, { recursive: true, force: true }));

  const largeLines = Array.from({ length: 18_000 }, (_, idx) => `export const line_${idx} = "value_${idx}_${"x".repeat(28)}";`);
  const largePath = resolve(root, "public/bundle.js");
  await mkdir(resolve(root, "public"), { recursive: true });
  await writeFile(largePath, largeLines.join("\n"), "utf8");
  await writeFile(resolve(root, "win.txt"), "first\r\nsecond\r\nthird\r\n", "utf8");
  await writeFile(resolve(root, "dup.txt"), "repeat\nmiddle\nrepeat\n", "utf8");
  await symlink(resolve(root, "win.txt"), resolve(root, "symlink.txt"));

  // >512KB file (~950KB) can now be read by bounded line range, searched, and edited
  const slice = await readWorkspaceFile(root, "public/bundle.js", { startLine: 17_995, endLine: 18_000 });
  assert.equal(slice.startLine, 17_995);
  assert.match(slice.content, /line_17999/);
  const searched = await searchWorkspaceCode(root, "line_17998", { dir: "public" });
  assert.equal(searched.matches.length, 1);

  // Batch atomicity: valid edit[0] + ambiguous edit[1] must reject and leave public/bundle.js & new file untouched
  await assert.rejects(
    () => editWorkspaceFiles(root, [
      { path: "public/bundle.js", oldText: 'line_10 = "value_10_' + "x".repeat(28) + '"', newText: 'line_10 = "mutated"' },
      { path: "created-should-rollback.txt", newText: "should not exist" },
      { path: "dup.txt", oldText: "repeat", newText: "changed" },
    ]),
    /匹配到多处（第 1, 3 行）/,
  );
  assert.match(await readFile(largePath, "utf8"), /line_10 = "value_10_/);
  await assert.rejects(() => readFile(resolve(root, "created-should-rollback.txt"), "utf8"), { code: "ENOENT" });

  // Rejects overwriting existing file with empty oldText, editing symlinks, or writing .env / .git
  await assert.rejects(() => editWorkspaceFiles(root, [{ path: "win.txt", newText: "clobber" }]), /目标文件已存在/);
  await assert.rejects(() => editWorkspaceFiles(root, [{ path: "symlink.txt", oldText: "first", newText: "bad" }]), /符号链接/);
  await assert.rejects(() => editWorkspaceFiles(root, [{ path: ".env.local", newText: "KEY=1" }]), /敏感文件/);
  await assert.rejects(() => editWorkspaceFiles(root, [{ path: "../outside.txt", newText: "escape" }]), /工作区之外/);

  // Successful multi-file batch including >512KB file, CRLF file with LF oldText, and new nested file creation
  const receipt = await editWorkspaceFiles(root, [
    { path: "public/bundle.js", oldText: 'line_17999 = "value_17999_' + "x".repeat(28) + '"', newText: 'line_17999 = "updated"' },
    { path: "win.txt", oldText: "first\nsecond", newText: "alpha\nbeta" },
    { path: "nested/new-module.mjs", newText: "export default 42;\n" },
  ]);
  assert.equal(receipt.ok, true);
  assert.equal(receipt.filesChanged, 3);
  assert.equal(receipt.editsApplied, 3);
  assert.equal(await readFile(resolve(root, "win.txt"), "utf8"), "alpha\r\nbeta\r\nthird\r\n");
  assert.equal(await readFile(resolve(root, "nested/new-module.mjs"), "utf8"), "export default 42;\n");
  assert.match(await readFile(largePath, "utf8"), /line_17999 = "updated"/);
});
