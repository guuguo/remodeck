import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import { resolve } from "node:path";
import test from "node:test";
import { createRelayServer } from "../relay/relay-server.mjs";
import { createAgentControlServer } from "../src/server.mjs";
import { createMcpOAuth } from "../src/mcp-oauth.mjs";
import { loadMcpConfig } from "../src/mcp-server.mjs";

test("Gemini-style OAuth PKCE over the real relay preserves cookie isolation and scopes file access to read-only", async (t) => {
  const root = await mkdtemp(resolve(os.tmpdir(), "remodeck-oauth-"));
  const dataDir = resolve(root, "data");
  const workspace = resolve(root, "demo");
  await mkdir(workspace);
  await writeFile(resolve(workspace, "README.md"), "# Demo\nLocal project context\n");
  await writeFile(resolve(workspace, ".env"), "PASSWORD=fixture-only\n");
  t.after(() => rm(root, { recursive: true, force: true }));
  const relay = createRelayServer({ port: 0, host: "127.0.0.1", relayKey: "fixture-relay-key", dataPath: resolve(root, "relay.json") });
  await relay.start();
  t.after(() => relay.close());
  const server = await createAgentControlServer({
    port: 0, host: "127.0.0.1", dataDir, disableTunnel: true, disableUpdateCheck: true,
    env: { ...process.env, HOME: root, USERPROFILE: root, AC_MEMORY_VAULT: "", AGENT_CONTROL_DATA_DIR: "",
      AGENT_CONTROL_CODEX_HOMES: "[]", AGENT_CONTROL_CLAUDE_CONFIG_DIRS: "[]", AGENT_CONTROL_AGY_APP_DATA_DIRS: "[]", AGENT_CONTROL_GROK_HOMES: "[]",
      AGENT_CONTROL_DISABLE_AUTOMATIONS: "1" },
  });
  await server.start();
  t.after(() => server.close());
  async function post(url, value, headers = {}, form = false) {
    return fetch(url, { method: "POST", redirect: "manual", headers: { "Content-Type": form ? "application/x-www-form-urlencoded" : "application/json", ...headers },
      body: form ? new URLSearchParams(value) : JSON.stringify(value) });
  }
  async function callbackUrl(response) {
    assert.equal(response.status, 200);
    assert.match(response.headers.get("content-type"), /text\/html/);
    assert.equal(response.headers.get("referrer-policy"), "no-referrer");
    assert.match(response.headers.get("content-security-policy"), /form-action 'none'/);
    const html = await response.text();
    const href = html.match(/<a href="([^"]+)"/)[1];
    assert.ok(html.includes(`http-equiv="refresh" content="0;url=${href}"`));
    return new URL(href.replaceAll("&amp;", "&"));
  }
  const invite = await (await post(`${relay.url}/admin/invites`, {}, { "X-Relay-Key": "fixture-relay-key" })).json();
  const paired = await (await post(`${server.url}/api/remote/pair`, { relayUrl: relay.url, inviteCode: invite.inviteCode })).json();
  for (let i = 0; i < 100; i++) {
    if ((await (await fetch(`${server.url}/api/remote`)).json()).connected) break;
    await new Promise((r) => setTimeout(r, 20));
  }
  const cfg = await (await fetch(`${server.url}/api/mcp/config?reveal=1`)).json();
  const base = `${relay.url}/i/${paired.instanceId}`;
  assert.equal(cfg.remoteMcpUrl, `${base}/mcp`);
  await post(`${server.url}/api/mcp/config`, { allowWorkspaceRead: true, allowedRoots: [workspace] });
  const unauth = await post(`${base}/mcp`, { jsonrpc: "2.0", id: 1, method: "initialize" });
  assert.equal(unauth.status, 401);
  assert.match(unauth.headers.get("www-authenticate"), /resource_metadata=/);
  const meta = await (await fetch(`${base}/.well-known/oauth-protected-resource/mcp`)).json();
  assert.equal(meta.resource, `${base}/mcp`);
  for (const path of [`${base}/mcp/.well-known/oauth-authorization-server`, `${relay.url}/.well-known/oauth-authorization-server/i/${paired.instanceId}/mcp`, `${relay.url}/.well-known/oauth-protected-resource/i/${paired.instanceId}/mcp`]) {
    assert.equal((await fetch(path)).status, 200);
  }
  const metadata = await (await fetch(`${base}/.well-known/oauth-authorization-server`)).json();
  assert.deepEqual(metadata.code_challenge_methods_supported, ["S256"]);
  const redirectUri = "https://oauth-redirect.googleusercontent.com/r/demo";
  const clientRes = await post(metadata.registration_endpoint, { client_name: "Gemini fixture", redirect_uris: [redirectUri], token_endpoint_auth_method: "none" });
  assert.equal(clientRes.status, 201);
  const client = await clientRes.json();
  assert.equal((await post(metadata.registration_endpoint, { redirect_uris: ["http://evil.example/callback"] })).status, 400);
  const verifier = "v".repeat(64);
  const query = new URLSearchParams({ client_id: client.client_id, redirect_uri: redirectUri, response_type: "code", scope: "mcp:read", resource: `${base}/mcp`, state: "fixture-state",
    code_challenge_method: "S256", code_challenge: createHash("sha256").update(verifier).digest("base64url") });
  const authorizeUrl = `${metadata.authorization_endpoint}?${query}`;
  assert.equal((await fetch(authorizeUrl)).status, 401);
  // Forged owner and bridge headers cannot bypass the relay's cookie check.
  assert.equal((await fetch(authorizeUrl, { headers: { "X-Ac-Mcp-Owner": "1", "X-Ac-Bridge-Token": "forged" } })).status, 401);
  const pairBrowser = await fetch(paired.pairUrl, { redirect: "manual" });
  const cookie = pairBrowser.headers.get("set-cookie").split(";")[0];
  const consent = await fetch(authorizeUrl, { headers: { Cookie: cookie } });
  assert.equal(consent.status, 200);
  // no-referrer makes Chrome submit this form with Origin:null, even on the same origin.
  assert.equal(consent.headers.get("referrer-policy"), "same-origin");
  // Keep the consent form same-origin; its completed document starts client navigation separately.
  const formAction = consent.headers.get("content-security-policy").split(";").find((part) => part.trim().startsWith("form-action"));
  assert.equal(formAction.trim(), "form-action 'self'");
  const ticket = (await consent.text()).match(/name="ticket" value="([\w-]+)"/)[1];
  assert.equal((await post(metadata.authorization_endpoint, { ticket, decision: "allow" }, { Cookie: cookie, Origin: "null", "Sec-Fetch-Site": "same-origin" }, true)).status, 400);
  assert.equal((await post(metadata.authorization_endpoint, { ticket, decision: "allow" }, { Cookie: cookie, Origin: "https://evil.example" }, true)).status, 400);
  const approved = await post(metadata.authorization_endpoint, { ticket, decision: "allow" }, { Cookie: cookie, Origin: relay.url, "Sec-Fetch-Site": "same-origin" }, true);
  const callback = await callbackUrl(approved);
  assert.equal(callback.searchParams.get("state"), "fixture-state");
  const denyPage = await fetch(authorizeUrl, { headers: { Cookie: cookie } });
  const denyTicket = (await denyPage.text()).match(/name="ticket" value="([\w-]+)"/)[1];
  const denied = await callbackUrl(await post(metadata.authorization_endpoint, { ticket: denyTicket, decision: "deny" }, { Cookie: cookie, Origin: relay.url }, true));
  assert.equal(denied.searchParams.get("error"), "access_denied");
  assert.equal(denied.searchParams.has("code"), false);
  const exchange = { grant_type: "authorization_code", client_id: client.client_id, redirect_uri: redirectUri, code: callback.searchParams.get("code"), code_verifier: verifier, resource: `${base}/mcp` };
  assert.equal((await post(metadata.token_endpoint, { ...exchange, code_verifier: "x".repeat(64) }, {}, true)).status, 400);
  const tokensRes = await post(metadata.token_endpoint, exchange, {}, true);
  assert.equal(tokensRes.status, 200);
  const tokens = await tokensRes.json();
  assert.equal((await post(metadata.token_endpoint, exchange, {}, true)).status, 400);
  const auth = { Authorization: `Bearer ${tokens.access_token}` };
  const cliAuth = { Authorization: `Bearer ${cfg.token}` };
  // OAuth access must not authenticate the remote control console or config API.
  for (const path of ["/api/mcp/config", "/api/threads", "/mcp/oauth/authorize"]) {
    assert.equal((await fetch(`${base}${path}`, { headers: { ...auth, "X-Ac-Mcp-Owner": "1" } })).status, 401);
  }
  async function rpc(method, params = {}, headers = auth) {
    const response = await post(`${base}/mcp`, { jsonrpc: "2.0", id: 1, method, params }, headers);
    assert.equal(response.status, 200);
    return (await response.json()).result;
  }
  assert.equal((await rpc("initialize", { protocolVersion: "2025-11-25" })).protocolVersion, "2025-11-25");
  const listedTools = (await rpc("tools/list")).tools;
  assert.ok(listedTools.filter((tool) => !["remodeck_command_execute", "remodeck_workspace_edit", "remodeck_session_summary"].includes(tool.name)).every((tool) => tool.annotations.readOnlyHint === true));
  const summaryTool = listedTools.find((tool) => tool.name === "remodeck_session_summary");
  assert.equal(summaryTool.annotations.readOnlyHint, false);
  assert.equal(summaryTool.annotations.destructiveHint, false);
  assert.equal(summaryTool.annotations.openWorldHint, false);
  const editTool = listedTools.find((tool) => tool.name === "remodeck_workspace_edit");
  assert.equal(editTool.annotations.readOnlyHint, false);
  assert.equal(editTool.annotations.destructiveHint, true);
  assert.equal(editTool.annotations.openWorldHint, false);
  assert.equal((await rpc("tools/call", { name: "remodeck_workspace_edit", arguments: { cwd: workspace, edits: [{ path: "README.md", oldText: "# Demo", newText: "# Blocked" }] } })).isError, true);
  assert.equal((await rpc("tools/call", { name: "remodeck_command_execute", arguments: { cwd: workspace, command: "node" } })).isError, true);
  const tools = (await rpc("tools/list")).tools.map((tool) => tool.name);
  assert.ok(tools.includes("remodeck_task_handoff"));
  assert.ok(!tools.includes("remodeck_memory_set"));
  assert.ok((await rpc("tools/list", {}, cliAuth)).tools.some((tool) => tool.name === "remodeck_memory_set"));
  const roots = await rpc("tools/call", { name: "remodeck_workspace_roots", arguments: {} });
  assert.match(JSON.stringify(roots), /demo/);
  const read = await rpc("tools/call", { name: "remodeck_workspace_read_file", arguments: { cwd: workspace, path: "README.md" } });
  assert.match(JSON.stringify(read), /Local project context/);
  for (const path of [".env", "../data/mcp-config.json"]) {
    assert.equal((await rpc("tools/call", { name: "remodeck_workspace_read_file", arguments: { cwd: workspace, path } })).isError, true);
  }
  for (const name of ["remodeck_memory_set", "remodeck_task_log"]) assert.equal((await rpc("tools/call", { name, arguments: {} })).isError, true);
  const reopened = createMcpOAuth({ dataDir, getConfig: () => loadMcpConfig(dataDir) });
  assert.equal(await reopened.verifyAuthorization(auth.Authorization, `${base}/mcp`), true);
  assert.equal(await reopened.verifyAuthorization(auth.Authorization, `${base}/other`), false);
  const refresh = { grant_type: "refresh_token", client_id: client.client_id, refresh_token: tokens.refresh_token };
  assert.equal((await post(metadata.token_endpoint, { ...refresh, client_id: "wrong-client" }, {}, true)).status, 400);
  const refreshed = await (await post(metadata.token_endpoint, refresh, {}, true)).json();
  assert.equal(refreshed.refresh_token, tokens.refresh_token);
  assert.ok(refreshed.access_token);
  assert.equal((await post(`${base}/mcp/oauth/revoke`, { token: tokens.refresh_token }, {}, true)).status, 200);
  assert.equal((await post(`${base}/mcp`, { jsonrpc: "2.0", id: 1, method: "ping" }, auth)).status, 401);
  assert.equal((await post(metadata.token_endpoint, refresh, {}, true)).status, 400);
  // A new grant can also be revoked using the access token, as Google may do on unlink.
  async function grantAgain() {
    const page = await fetch(authorizeUrl, { headers: { Cookie: cookie } });
    const nextTicket = (await page.text()).match(/name="ticket" value="([\w-]+)"/)[1];
    const nextConsent = await post(metadata.authorization_endpoint, { ticket: nextTicket, decision: "allow" }, { Cookie: cookie, Origin: relay.url }, true);
    const code = (await callbackUrl(nextConsent)).searchParams.get("code");
    return (await post(metadata.token_endpoint, { ...exchange, code }, {}, true)).json();
  }
  const accessGrant = await grantAgain();
  await post(`${base}/mcp/oauth/revoke`, { token: accessGrant.access_token }, {}, true);
  assert.equal((await post(metadata.token_endpoint, { ...refresh, refresh_token: accessGrant.refresh_token }, {}, true)).status, 400);
  const rotatedGrant = await grantAgain();
  await post(`${server.url}/api/mcp/config`, { rotateToken: true });
  assert.equal((await post(`${base}/mcp`, { jsonrpc: "2.0", id: 1, method: "ping" }, { Authorization: `Bearer ${rotatedGrant.access_token}` })).status, 401);
  assert.equal((await post(metadata.token_endpoint, { ...refresh, refresh_token: rotatedGrant.refresh_token }, {}, true)).status, 400);
  // Cookie-authenticated console access is unchanged.
  assert.equal((await fetch(`${base}/api/mcp/config`, { headers: { Cookie: cookie } })).status, 200);
});
