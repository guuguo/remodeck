import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { resolve } from "node:path";

const SCOPE = "mcp:read";
const random = () => randomBytes(32).toString("base64url");
const hash = (value) => createHash("sha256").update(String(value)).digest("base64url");
const escape = (value) => String(value).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const oauthError = (error, description) => Object.assign(new Error(description), { oauthError: error });

export const MCP_PUBLIC_ICON_PATHS = Object.freeze(["/favicon.ico", "/icon.svg", "/icon-192.png", "/apple-touch-icon.png"]);

export function isMcpPublicAssetPath(pathname) {
  return MCP_PUBLIC_ICON_PATHS.includes(pathname);
}

export function isMcpPublicPath(pathname) {
  return ["/mcp", "/.well-known/oauth-protected-resource", "/.well-known/oauth-protected-resource/mcp",
    "/.well-known/oauth-authorization-server", "/.well-known/oauth-authorization-server/mcp", "/mcp/.well-known/oauth-authorization-server",
    "/mcp/oauth/register", "/mcp/oauth/token", "/mcp/oauth/revoke"].includes(pathname);
}

// Credentials stay on the host. The relay only carries these fixed routes.
export function createMcpOAuth({ dataDir, getConfig, readRawBody }) {
  const file = resolve(dataDir, "mcp-oauth.json");
  let state;
  let loading;
  let writes = Promise.resolve();
  const pending = new Map();
  const codes = new Map();
  async function load() {
    if (!state) await (loading ||= readFile(file, "utf8").then((raw) => { state = JSON.parse(raw); }).catch((err) => {
      if (err.code !== "ENOENT") { loading = null; throw err; }
      state = { clients: {}, grants: {} };
    }));
    return state;
  }
  function save() {
    const body = JSON.stringify(state);
    const run = writes.then(async () => {
      await mkdir(dataDir, { recursive: true, mode: 0o700 });
      const tmp = `${file}.tmp`;
      await writeFile(tmp, body, { mode: 0o600 });
      await rename(tmp, file);
    });
    writes = run.catch(() => {});
    return run;
  }
  function putTemporary(map, key, value) {
    const now = Date.now();
    for (const [id, item] of map) if (item.expires <= now) map.delete(id);
    if (map.size >= 200) throw oauthError("temporarily_unavailable", "Too many pending authorizations");
    map.set(key, { ...value, expires: now + 5 * 60_000 });
  }
  function json(res, status, body, headers = {}) {
    res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...headers });
    res.end(JSON.stringify(body));
  }
  async function body(req) {
    const raw = await readRawBody(req);
    if (Buffer.byteLength(raw) > 16_384) throw oauthError("invalid_request", "Request too large");
    try {
      return String(req.headers["content-type"] || "").includes("application/json")
        ? JSON.parse(raw) : Object.fromEntries(new URLSearchParams(raw));
    } catch { throw oauthError("invalid_request", "Invalid request body"); }
  }
  function validRedirect(uri) {
    try { const u = new URL(uri); return u.protocol === "https:" && !u.username && !u.password && !u.hash; }
    catch { return false; }
  }
  async function issue(grantId, grant, config) {
    const payload = Buffer.from(JSON.stringify({ grantId, clientId: grant.clientId, resource: grant.resource, exp: Math.floor(Date.now() / 1000) + 3600 })).toString("base64url");
    const signature = createHmac("sha256", config.token).update(payload).digest("base64url");
    return { access_token: `rdmcp_oauth.${payload}.${signature}`, token_type: "Bearer", expires_in: 3600, scope: SCOPE };
  }
  async function resolveAuthorization(header, resource) {
    const token = String(header || "").match(/^Bearer\s+(rdmcp_oauth\.[\w-]+\.[\w-]+)$/i)?.[1];
    if (!token) return null;
    const config = await getConfig();
    if (!config.enabled) return null;
    const [, payload, signature] = token.split(".");
    const actual = Buffer.from(signature);
    const expected = Buffer.from(createHmac("sha256", config.token).update(payload).digest("base64url"));
    if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) return null;
    try {
      const claims = JSON.parse(Buffer.from(payload, "base64url"));
      const db = await load();
      const grant = db.grants[claims.grantId];
      const ok = Boolean(grant && grant.clientId === claims.clientId && grant.key === hash(config.token)
        && grant.expires > Date.now() && claims.exp > Date.now() / 1000
        && claims.resource === resource && grant.resource === resource);
      if (!ok) return null;
      const client = db.clients?.[grant.clientId];
      return {
        grantId: claims.grantId,
        clientId: grant.clientId,
        clientName: String(client?.client_name || "").trim() || "Gemini 网页版",
      };
    } catch { return null; }
  }
  async function verifyAuthorization(header, resource) {
    return Boolean(await resolveAuthorization(header, resource));
  }
  async function handle(req, res, { pathname, baseUrl, ownerAuthorized, crossSite }) {
    const base = baseUrl.replace(/\/+$/, "");
    const issuer = `${base}/mcp`;
    const resource = issuer;
    const authMeta = { issuer, authorization_endpoint: `${issuer}/oauth/authorize`, token_endpoint: `${issuer}/oauth/token`,
      registration_endpoint: `${issuer}/oauth/register`, revocation_endpoint: `${issuer}/oauth/revoke`,
      response_types_supported: ["code"], grant_types_supported: ["authorization_code", "refresh_token"],
      code_challenge_methods_supported: ["S256"], token_endpoint_auth_methods_supported: ["none"], scopes_supported: [SCOPE],
      service_documentation: "https://github.com/guuguo/remodeck", logo_uri: `${base}/icon-192.png` };
    if (pathname === "/mcp" || (!isMcpPublicPath(pathname) && pathname !== "/mcp/oauth/authorize")) return false;
    try {
      const config = await getConfig();
      if (!config.enabled) { json(res, 503, { error: "temporarily_unavailable" }); return true; }
      if (pathname.includes(".well-known")) {
        if (req.method !== "GET") { json(res, 405, { error: "invalid_request" }); return true; }
        json(res, 200, pathname.includes("oauth-protected-resource")
          ? { resource, resource_name: "RemoDeck", logo_uri: `${base}/icon-192.png`, authorization_servers: [issuer], scopes_supported: [SCOPE], bearer_methods_supported: ["header"] }
          : authMeta);
        return true;
      }
      const db = await load();
      if (pathname === "/mcp/oauth/authorize") {
        if (!ownerAuthorized) { json(res, 401, { error: "access_denied", error_description: "请先通过 RemoDeck 手机远程链接配对此浏览器，再重新连接。" }); return true; }
        if (req.method === "GET") {
          const args = Object.fromEntries(new URL(req.url, base).searchParams);
          const client = db.clients[args.client_id];
          if (!client || !client.redirect_uris.includes(args.redirect_uri)) throw oauthError("invalid_request", "Unregistered redirect URI");
          if (args.response_type !== "code" || args.code_challenge_method !== "S256" || !/^[\w-]{43}$/.test(args.code_challenge || "")) throw oauthError("invalid_request", "Authorization code with S256 PKCE required");
          if ((args.resource && args.resource !== resource) || (args.scope && args.scope.split(" ").some((s) => s !== SCOPE))) throw oauthError("invalid_scope", "Only mcp:read is supported");
          const ticket = random();
          putTemporary(pending, ticket, { ...args, resource });
          res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "Content-Security-Policy": "default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'", "Referrer-Policy": "same-origin" });
          res.end(`<!doctype html><html lang="zh"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><link rel="icon" href="${escape(`${base}/icon.svg`)}" type="image/svg+xml"><link rel="apple-touch-icon" href="${escape(`${base}/icon-192.png`)}"><title>连接 RemoDeck</title><body style="font:16px system-ui;max-width:600px;margin:64px auto;padding:24px"><h1>连接 RemoDeck</h1><p>允许 <strong>${escape(client.client_name || "MCP 客户端")}</strong> 访问共享记忆、任务进度、已授权目录内的项目文件及已勾选的 Skill。</p><p>访问范围由本机 MCP 设置控制；本机开启文件编辑或命令权限后，包括已有连接在内均可执行命令、修改项目文件和联网（按所选开关生效，以系统用户权限运行，项目目录不是沙箱）。</p><p>回调地址：${escape(args.redirect_uri)}</p><form method="post" action="${escape(`${issuer}/oauth/authorize`)}"><input type="hidden" name="ticket" value="${ticket}"><button name="decision" value="allow">${config.allowCommandExecution ? "允许命令执行及所选访问" : config.allowWorkspaceWrite ? "允许文件编辑及所选访问" : "允许所选访问"}</button> <button name="decision" value="deny">取消</button></form></body></html>`);
          return true;
        }
        if (req.method !== "POST" || crossSite) throw oauthError("access_denied", "Same-origin consent required");
        const args = await body(req);
        const request = pending.get(args.ticket);
        if (!request || request.expires <= Date.now() || request.resource !== resource) throw oauthError("invalid_request", "Consent expired");
        pending.delete(args.ticket);
        const redirect = new URL(request.redirect_uri);
        if (request.state) redirect.searchParams.set("state", request.state);
        if (args.decision !== "allow") redirect.searchParams.set("error", "access_denied");
        else {
          const code = random();
          putTemporary(codes, hash(code), request);
          redirect.searchParams.set("code", code);
        }
        // A completed document ends Chrome's form-action checks before the client's redirect chain.
        const target = escape(redirect.href);
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "Referrer-Policy": "no-referrer", "Content-Security-Policy": "default-src 'none'; form-action 'none'; frame-ancestors 'none'" });
        res.end(`<!doctype html><html lang="zh"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><meta http-equiv="refresh" content="0;url=${target}"><title>返回客户端</title><h1>确认已完成</h1><p>正在返回客户端…若未自动跳转，请点击下方链接。</p><a href="${target}" rel="noreferrer">返回客户端</a></html>`);
        return true;
      }
      if (req.method !== "POST") { json(res, 405, { error: "invalid_request" }); return true; }
      if (crossSite) throw oauthError("access_denied", "Cross-site request rejected");
      const args = await body(req);
      if (pathname === "/mcp/oauth/register") {
        if (!Array.isArray(args.redirect_uris) || !args.redirect_uris.length || args.redirect_uris.length > 10 || !args.redirect_uris.every(validRedirect)) throw oauthError("invalid_redirect_uri", "HTTPS redirect URIs required");
        if (Object.keys(db.clients).length >= 100) throw oauthError("temporarily_unavailable", "Client registration limit reached");
        const client = { client_id: random(), client_name: String(args.client_name || "MCP 客户端").slice(0, 120), redirect_uris: args.redirect_uris,
          token_endpoint_auth_method: "none", grant_types: ["authorization_code", "refresh_token"], response_types: ["code"] };
        db.clients[client.client_id] = client;
        await save();
        json(res, 201, client);
        return true;
      }
      if (pathname === "/mcp/oauth/revoke") {
        const key = hash(args.token || "");
        for (const [id, grant] of Object.entries(db.grants)) if (grant.refreshHash === key) delete db.grants[id];
        if (await verifyAuthorization(`Bearer ${args.token || ""}`, resource)) {
          const claims = JSON.parse(Buffer.from(args.token.split(".")[1], "base64url"));
          delete db.grants[claims.grantId];
        }
        await save();
        json(res, 200, {});
        return true;
      }
      if (!db.clients[args.client_id]) throw oauthError("invalid_client", "Unknown client");
      if (args.grant_type === "authorization_code") {
        const key = hash(args.code || "");
        const request = codes.get(key);
        if (!request || request.expires <= Date.now() || request.client_id !== args.client_id || request.redirect_uri !== args.redirect_uri
          || request.resource !== resource || (args.resource && args.resource !== resource)
          || !/^[\w.~-]{43,128}$/.test(args.code_verifier || "") || hash(args.code_verifier) !== request.code_challenge) throw oauthError("invalid_grant", "Invalid code or PKCE verifier");
        codes.delete(key);
        for (const [id, grant] of Object.entries(db.grants)) if (grant.expires <= Date.now()) delete db.grants[id];
        if (Object.keys(db.grants).length >= 100) throw oauthError("temporarily_unavailable", "Connection limit reached");
        const refresh = random();
        const id = random();
        const grant = { clientId: args.client_id, resource, refreshHash: hash(refresh), key: hash(config.token), expires: Date.now() + 30 * 86400_000 };
        db.grants[id] = grant;
        await save();
        json(res, 200, { ...await issue(id, grant, config), refresh_token: refresh });
      } else if (args.grant_type === "refresh_token") {
        const entry = Object.entries(db.grants).find(([, grant]) => grant.refreshHash === hash(args.refresh_token || ""));
        if (!entry || entry[1].clientId !== args.client_id || entry[1].resource !== resource || (args.resource && args.resource !== resource)
          || entry[1].key !== hash(config.token) || entry[1].expires <= Date.now()) throw oauthError("invalid_grant", "Invalid refresh token");
        entry[1].expires = Date.now() + 30 * 86400_000;
        await save();
        json(res, 200, { ...await issue(entry[0], entry[1], config), refresh_token: args.refresh_token });
      } else throw oauthError("unsupported_grant_type", "Unsupported grant type");
    } catch (err) {
      if (!err.oauthError) throw err;
      json(res, 400, { error: err.oauthError, error_description: err.message });
    }
    return true;
  }
  return { handle, verifyAuthorization, resolveAuthorization };
}
