import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { chmod, copyFile, mkdir, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { assertCodexHomeWritable, listCodexHomeBackups, readCodexHomeBackup } from "./codex-home-guard.mjs";
import { normalizeProjectPath } from "../project-path.mjs";
import { buildCodexChildEnv, readCodexConnectionConfig, codexJwtClaims } from "./codex-env.mjs";
import { readCodexAccount } from "./codex-account.mjs";

const writes = new Map();
const INBOX_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function invalid(message) {
  return Object.assign(new Error(message), { status: 400, code: "invalid_codex_auth" });
}

export function parseCodexAuthImport(input, { importMode } = {}) {
  if (importMode && !["oauth", "api_key"].includes(importMode)) throw invalid("请选择有效的登录类型");
  const text = String(input || "").trim();
  if (Buffer.byteLength(text) > 128 * 1024) throw invalid("导入内容不能超过 128 KB");
  const candidates = [];
  function visit(value, depth = 0) {
    if (depth > 32) return;
    if (typeof value === "string") {
      try { visit(JSON.parse(value), depth + 1); } catch {}
    } else if (value && typeof value === "object") {
      const source = value.tokens || value;
      if (["id_token", "access_token", "refresh_token"].every((key) => typeof source?.[key] === "string") || (typeof value.OPENAI_API_KEY === "string" && value.OPENAI_API_KEY.trim())) {
        candidates.push(value);
      } else {
        for (const child of Object.values(value)) visit(child, depth + 1);
      }
    }
  }
  try {
    visit(JSON.parse(text.replace(/^\uFEFF/, "")));
  } catch {
    // Locate complete JSON objects inside prose or fenced code, without eval or repair.
    const starts = [];
    let quoted = false;
    let escaped = false;
    for (let end = 0; end < text.length; end++) {
      const char = text[end];
      if (quoted) {
        if (escaped) escaped = false;
        else if (char === "\\") escaped = true;
        else if (char === '"') quoted = false;
      } else if (char === '"' && starts.length) quoted = true;
      else if (char === "{") starts.push(end);
      else if (char === "}" && starts.length) {
        const start = starts.pop();
        if (starts.length <= 32) {
          try { visit(JSON.parse(text.slice(start, end + 1))); } catch {}
        }
      }
    }
  }
  const oauthIdentity = (item) => {
    const source = item.tokens || item;
    return JSON.stringify([source.id_token, source.access_token, source.refresh_token, source.account_id || null]);
  };
  // Prose extraction sees both a complete auth object and its nested token object.
  // Keep the complete object so its second credential remains a user choice.
  const mixedIdentities = new Set(candidates.filter((item) => item.OPENAI_API_KEY && (item.tokens || item).id_token).map(oauthIdentity));
  const unique = new Map(candidates.filter((item) => item.OPENAI_API_KEY || !mixedIdentities.has(oauthIdentity(item))).map((item) => [JSON.stringify([oauthIdentity(item), item.OPENAI_API_KEY || null]), item]));
  if (unique.size > 1) throw invalid("识别到多套登录凭证，请分开导入，避免替换错账号");
  const auth = [...unique.values()][0];
  if (!auth) throw invalid("未识别到完整登录凭证，请提供完整的登录文件或 API Key 配置");
  const hasApiKey = Boolean(String(auth.OPENAI_API_KEY || "").trim());
  const hasOauth = Boolean((auth.tokens || auth).id_token);
  if (importMode === "oauth" && !hasOauth) throw invalid("未找到 ChatGPT 登录凭证");
  if (hasApiKey && hasOauth && !importMode) return {
    needsImportMode: true,
    notices: ["环境中的 Key 优先生效；请选择本次要导入的登录方式"],
    candidates: [{ importMode: "oauth", authType: "chatgpt", label: "ChatGPT 登录" }, { importMode: "api_key", authType: "api_key", label: "API Key" }],
  };
  if (hasApiKey && (!hasOauth || importMode === "api_key")) return { auth_mode: "apikey", OPENAI_API_KEY: auth.OPENAI_API_KEY.trim() };
  if (importMode === "api_key") throw invalid("未找到 API Key 配置");
  const source = auth?.tokens || auth;
  const tokens = {};
  for (const key of ["id_token", "access_token", "refresh_token"]) {
    if (typeof source?.[key] !== "string" || !source[key].trim()) {
      throw invalid("登录凭证不完整，请重新导出后导入");
    }
    tokens[key] = source[key].trim();
  }
  let claims;
  try {
    const parts = tokens.id_token.split(".");
    if (parts.length !== 3 || parts.some((part) => !part)) throw new Error();
    claims = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
    if (!claims || typeof claims !== "object" || Array.isArray(claims)) throw new Error();
  } catch {
    throw invalid("账号身份信息格式无效，请导入完整的 Codex 登录凭证");
  }
  tokens.account_id = typeof source.account_id === "string" && source.account_id.trim()
    ? source.account_id.trim()
    : (typeof claims["https://api.openai.com/auth"]?.chatgpt_account_id === "string"
      ? claims["https://api.openai.com/auth"].chatgpt_account_id : null);
  return {
    auth_mode: "chatgpt",
    OPENAI_API_KEY: null,
    tokens,
    last_refresh: typeof auth.last_refresh === "string" && Number.isFinite(Date.parse(auth.last_refresh))
      ? new Date(auth.last_refresh).toISOString() : new Date().toISOString(),
  };
}

async function assertFileStore(home) {
  const config = await readFile(resolve(home, "config.toml"), "utf8").catch((error) => {
    if (error.code === "ENOENT") return "";
    throw error;
  });
  if (/^\s*cli_auth_credentials_store\s*=\s*["'](?:keyring|auto)["']/m.test(config)) {
    throw invalid('该实例使用系统钥匙串，请先修复凭证存储方式再导入');
  }
}

function serializeWrite(home, action) {
  const key = resolve(home);
  const pending = (writes.get(key) || Promise.resolve()).catch(() => {}).then(action);
  writes.set(key, pending);
  return pending.finally(() => { if (writes.get(key) === pending) writes.delete(key); });
}

async function replaceAuth(home, content, options = {}) {
  await assertFileStore(home);
  await assertCodexHomeWritable(home, { ...options, action: options.action || "token", files: ["auth.json"] });
  await mkdir(home, { recursive: true, mode: 0o700 });
  const tempPath = resolve(home, `.auth-import-${randomUUID()}.tmp`);
  try {
    await writeFile(tempPath, content, { mode: 0o600, flag: "wx" });
    const savedId = randomUUID();
    const savedHome = resolve(home, "auth-import-inbox", savedId);
    await mkdir(savedHome, { recursive: true, mode: 0o700 });
    let archivedId = savedId;
    try {
      await copyFile(resolve(home, "auth.json"), resolve(savedHome, "auth.json"), constants.COPYFILE_EXCL);
      await chmod(resolve(savedHome, "auth.json"), 0o600);
    } catch (error) {
      await rm(savedHome, { recursive: true, force: true });
      if (error.code !== "ENOENT") throw error;
      archivedId = null;
    }
    await rename(tempPath, resolve(home, "auth.json"));
    return { archivedId };
  } finally {
    await rm(tempPath, { force: true });
  }
}

export function importCodexAuth(home, auth, options = {}) {
  return serializeWrite(home, () => replaceAuth(home, `${JSON.stringify(auth, null, 2)}\n`, options));
}

export async function listCodexAuthInbox(home, { dataDir } = {}) {
  const dir = resolve(home, "auth-import-inbox");
  const entries = await readdir(dir, { withFileTypes: true }).catch((error) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  const items = await Promise.all(entries.filter((entry) => entry.isDirectory() && INBOX_ID.test(entry.name)).map(async (entry) => {
    const savedHome = resolve(dir, entry.name);
    const [account, info] = await Promise.all([readCodexAccount(savedHome), stat(resolve(savedHome, "auth.json"))]);
    return { id: entry.name, label: account.signedIn ? account.label : "原始登录凭证（账号无法识别）", savedAt: info.mtime.toISOString() };
  }));
  return [...items, ...await listCodexHomeBackups(home, dataDir)].sort((a, b) => b.savedAt.localeCompare(a.savedAt));
}

export async function restoreCodexAuth(home, archiveId, options = {}) {
  if (String(archiveId).startsWith("home:")) return serializeWrite(home, async () => {
    const contents = await readCodexHomeBackup(home, archiveId, options.dataDir);
    const backup = await assertCodexHomeWritable(home, { ...options, action: options.action || "restore-token", replaceExisting: true });
    for (const [name, content] of Object.entries(contents)) {
      if (content === null) await rm(resolve(home, name), { force: true });
      else {
        const temp = resolve(home, `.restore-${randomUUID()}.tmp`);
        try {
          await writeFile(temp, content, { mode: 0o600, flag: "wx" });
          await rename(temp, resolve(home, name));
        } finally { await rm(temp, { force: true }); }
      }
    }
    return { archivedId: backup?.id || null };
  });
  if (!INBOX_ID.test(String(archiveId || ""))) throw invalid("请选择收集箱中的凭证");
  return serializeWrite(home, async () => {
    let content;
    try {
      content = await readFile(resolve(home, "auth-import-inbox", archiveId, "auth.json"));
    } catch (error) {
      if (error.code === "ENOENT") throw Object.assign(new Error("收集箱凭证不存在"), { status: 404, code: "codex_auth_archive_missing" });
      throw error;
    }
    return replaceAuth(home, content, { ...options, action: options.action || "restore-token", replaceExisting: true });
  });
}

export function codexAuthFingerprint(auth) {
  const key = String(auth?.OPENAI_API_KEY || "").trim();
  const claims = codexJwtClaims(auth?.tokens?.id_token);
  return {
    ...(key ? { hash: createHash("sha256").update(key).digest("hex"), last4: key.slice(-4) } : {}),
    accountId: claims["https://api.openai.com/auth"]?.chatgpt_account_id || auth?.tokens?.account_id || "",
    email: String(claims.email || "").toLowerCase(),
  };
}

export async function findDuplicateCodexAuth(auth, profiles, targetId, { env, dataDir, targetHome } = {}) {
  const incoming = codexAuthFingerprint(auth);
  for (const profile of [...profiles].sort((a, b) => Number(b.id === "default") - Number(a.id === "default"))) {
    if (profile.id === targetId && (!targetHome || normalizeProjectPath(profile.home).pathKey === normalizeProjectPath(targetHome).pathKey)) continue;
    let existing = {};
    try { existing = JSON.parse(await readFile(resolve(profile.home, "auth.json"), "utf8")); }
    catch (error) { if (error.code !== "ENOENT" && !(error instanceof SyntaxError)) throw error; }
    if (!existing || typeof existing !== "object" || Array.isArray(existing)) existing = {};
    if (env) {
      const config = readCodexConnectionConfig(profile.home);
      const child = buildCodexChildEnv(profile, env, { dataDir }).env;
      const effectiveKey = child[config.envKey || "OPENAI_API_KEY"];
      if (effectiveKey) existing.OPENAI_API_KEY = effectiveKey;
    }
    const current = codexAuthFingerprint(existing);
    const matchBy = incoming.hash && incoming.hash === current.hash && incoming.last4 === current.last4 ? "api_key_fingerprint"
      : incoming.accountId && incoming.accountId === current.accountId ? "account_id"
        : incoming.email && incoming.email === current.email ? "email" : "";
    if (matchBy) return { profileId: profile.id, label: profile.label || "已有账号", isLocalDefault: profile.id === "default", matchBy };
  }
  return null;
}


// Parsing is deliberately side-effect free: values are suggestions, never configuration writes.
export function parseCodexPasteInput(rawText, options = {}) {
  const raw = String(rawText || "");
  if (Buffer.byteLength(raw) > 128 * 1024) throw invalid("粘贴内容不能超过 128 KB");
  const text = raw.normalize("NFKC").replace(/[\u200B-\u200D\u2060\uFEFF]/g, "");
  const notices = [];
  const changed = [...raw].filter((c) => c.normalize("NFKC") !== c || /[\u200B-\u200D\u2060\uFEFF]/.test(c)).length;
  let cleanedCount = changed;
  const keys = new Set(), urls = new Set(), variables = {}, preservedExtras = [], candidates = [];
  const used = new Set();
  const cleanKey = (value) => {
    const input = String(value || "").normalize("NFKC").replace(/[\u200B-\u200D\u2060\uFEFF]/g, "");
    const output = input.trim().replace(/^["'`]+|["'`]+$/g, "").replace(/^Bearer\s+/i, "").replace(/\s/g, "");
    cleanedCount += Math.max(0, input.length - output.length);
    return output;
  };
  const isJwt = (v) => /^eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(v);
  const addKey = (v, explicit = false) => {
    const key = cleanKey(v);
    if (isJwt(key)) { notices.push("检测到登录令牌片段，请导入完整 auth.json 登录文件"); return; }
    if (key.length >= 20 && !/\s/.test(key) && (explicit || new Set(key).size >= 8)) keys.add(key);
  };
  const addUrl = (v) => {
    let input = String(v || "").trim().replace(/^["'`]+|["'`,;]+$/g, "");
    if (isJwt(input)) { notices.push("检测到登录令牌片段，请导入完整 auth.json 登录文件"); return false; }
    if (!/^[a-z]+:\/\//i.test(input)) input = `https://${input}`;
    try {
      const url = new URL(input);
      if (!["http:", "https:"].includes(url.protocol) || !url.hostname || url.username || url.password) return false;
      if (!url.hostname.includes(".") && !["localhost", "[::1]"].includes(url.hostname)) return false;
      if (url.protocol === "http:" && !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) notices.push("该接口使用未加密的 HTTP 地址");
      const suffix = url.pathname.match(/\/(chat\/completions|responses)\/?$/)?.[0];
      if (suffix) { url.pathname = url.pathname.slice(0, -suffix.length); notices.push(`已截断接口路径 ${suffix}`); }
      urls.add(url.toString().replace(/\/$/, ""));
      return true;
    } catch { return false; }
  };
  const consume = (name, value, section = "") => {
    if (typeof value !== "string") { preservedExtras.push({ section, name, value }); return; }
    if (/^(?:id_token|access_token|refresh_token|oauth_token)$/i.test(name)) { notices.push("检测到登录令牌片段，请导入完整 auth.json 登录文件"); return; }
    variables[name] = value;
    if (/^(?:OPENAI_API_KEY|.*_API_KEY)$/i.test(name)) {
      if (/^(?:https?:\/\/|localhost[:/])/i.test(value)) { addUrl(value); notices.push("已将贴反的 URL 与 Key 互换到正确字段"); }
      else addKey(value, true);
    } else if (/^(?:base_url|openai_base_url|.*_BASE_URL)$/i.test(name)) {
      if (!addUrl(value)) { addKey(value, true); notices.push("已将贴反的 URL 与 Key 互换到正确字段"); }
    } else if (!["env_key", "model_provider", "model", "name"].includes(name)) preservedExtras.push({ section, name, value });
  };
  const sections = { "": {} };
  let section = "";
  const lines = text.split(/\r?\n/);
  for (const [index, line] of lines.entries()) {
    const header = line.trim().match(/^\[([^\]]+)\]/);
    if (header) { section = header[1].replace(/["']/g, ""); sections[section] ||= {}; used.add(index); continue; }
    const match = line.match(/^\s*(?:(?:export|set\s+-[gx]+|set)\s+|\$env:)?([A-Za-z_][\w.-]*)\s*(?:=\s*|\s+)(.*?)\s*;?\s*$/i);
    if (match && (line.includes("=") || /^\s*set\s+-/.test(line))) {
      const value = match[2].replace(/\s+#.*$/, "").replace(/;$/, "").trim().replace(/^["']|["']$/g, "");
      sections[section][match[1]] = value;
      consume(match[1], value, section); used.add(index);
    }
  }
  // JSON may be nested or enclosed in conversation/code fences.
  const visit = (v, depth = 0) => {
    if (!v || typeof v !== "object" || depth > 32) return;
    for (const [name, value] of Object.entries(v)) {
      if (/^(tokens|id_token|access_token|refresh_token)$/i.test(name)) { notices.push("检测到登录凭证，请使用完整 auth.json 登录文件导入"); continue; }
      if (value && typeof value === "object") visit(value, depth + 1);
      else consume(name, value);
    }
  };
  const starts = []; let quoted = false, escaped = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) { if (escaped) escaped = false; else if (c === "\\") escaped = true; else if (c === '"') quoted = false; }
    else if (c === '"' && starts.length) quoted = true;
    else if (c === "{") starts.push(i);
    else if (c === "}" && starts.length) {
      const start = starts.pop();
      if (!starts.length) { try { visit(JSON.parse(text.slice(start, i + 1))); const first = text.slice(0, start).split("\n").length - 1; for (let n = first; n < text.slice(0, i + 1).split("\n").length; n++) used.add(n); } catch {} }
    }
  }
  for (const [name, values] of Object.entries(sections)) {
    if (!/^(model_providers|profiles)\.[^.]+$/.test(name) && !values.env_key) continue;
    const provider = sections[`model_providers.${values.model_provider}`] || {};
    const settings = { ...provider, ...values };
    const envKeyName = settings.env_key;
    const key = envKeyName && variables[envKeyName];
    if (key) addKey(key, true);
    candidates.push({ name, baseUrl: settings.base_url || "", envKeyName: envKeyName || "", apiKey: key ? cleanKey(key) : "", ...(envKeyName && !key ? { reason: `该配置从变量 ${/^[A-Z_][A-Z0-9_]*$/i.test(envKeyName) ? envKeyName : "指定变量"} 读取 Key` } : {}) });
  }
  for (const [i, line] of lines.entries()) {
    if (used.has(i) || /^\s*(?:#|```|$)/.test(line)) continue;
    let found = false;
    for (const value of line.match(/(?:https?:\/\/[^\s<>"'`]+|(?:[\w-]+\.)+[a-z]{2,}(?::\d+)?(?:\/[^\s<>"'`]*)?)/gi) || []) found = addUrl(value) || found;
    for (const value of line.replace(/(?:https?:\/\/[^\s<>"'`]+|(?:[\w-]+\.)+[a-z]{2,}(?::\d+)?(?:\/[^\s<>"'`]*)?)/gi, "").match(/[A-Za-z0-9_+./=-]{20,}/g) || []) {
      if (value.includes("://") || /\.(com|net|org)(?:\/|$)/i.test(value)) continue;
      const before = keys.size; addKey(value); found ||= before !== keys.size || isJwt(value);
    }
    if (found) used.add(i);
  }
  for (const name of ["apiKey", "baseUrl"]) {
    if (!options[name]) continue;
    if (name === "apiKey") {
      if (/^https?:\/\//i.test(options[name])) { addUrl(options[name]); notices.push("已将贴反的 URL 与 Key 互换到正确字段"); } else addKey(options[name], true);
    } else if (!addUrl(options[name])) { addKey(options[name], true); notices.push("已将贴反的 URL 与 Key 互换到正确字段"); }
  }
  if (cleanedCount) notices.push(`已清理 ${cleanedCount} 处空白、引号、前缀或字符格式`);
  const field = (values, reason) => values.size > 1 ? { confidence: "conflict", candidates: [...values] } : values.size === 1 ? { confidence: "certain", value: [...values][0] } : { confidence: "uncertain", reason };
  return {
    fields: { apiKey: field(keys, candidates.find((c) => c.reason)?.reason || "未识别到可用 Key"), baseUrl: field(urls, "未识别到接口地址") },
    candidates, preservedExtras, notices: [...new Set(notices)],
    unusedLineCount: lines.filter((line, i) => line.trim() && !/^\s*```/.test(line) && !used.has(i)).length,
  };
}

export async function testCodexApiConnection({ baseUrl, apiKey, model, fetchImpl = fetch } = {}) {
  const parsed = parseCodexPasteInput("", { baseUrl, apiKey });
  if (parsed.fields.baseUrl.confidence !== "certain" || parsed.fields.apiKey.confidence !== "certain") throw invalid("请提供有效的接口地址与 Key");
  const base = parsed.fields.baseUrl.value;
  const attempt = async (address) => {
    try {
      const response = await fetchImpl(`${address}/responses`, { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${parsed.fields.apiKey.value}` }, body: JSON.stringify({ model: model || "gpt-4.1-mini", input: "Reply with OK.", max_output_tokens: 16 }), signal: AbortSignal.timeout(4000) });
      const text = await response.text();
      if (/text\/html/i.test(response.headers?.get("content-type") || "") || /^\s*(?:<html\b|<!doctype)/i.test(text)) return { ok: false, status: response.status, html: true, error: "这是网页后台地址，请填写提供商的 API 接口地址" };
      return { ok: response.ok, status: response.status, ...(response.ok ? {} : { error: "接口测通失败，请检查地址、密钥与模型" }) };
    } catch { return { ok: false, error: "接口连接失败，请检查网络和地址" }; }
  };
  const first = await attempt(base);
  if (first.status !== 404 || first.html || /\/v1$/.test(base)) return first;
  const second = await attempt(`${base}/v1`);
  return second.ok ? { ...second, suggestedBaseUrl: `${base}/v1` } : second;
}
