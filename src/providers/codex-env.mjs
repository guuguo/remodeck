import { spawn } from "node:child_process";
import { readFileSync, statSync, mkdirSync, writeFileSync, renameSync, chmodSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";

function readOptional(file) {
  try { return readFileSync(file, "utf8"); }
  catch (error) { if (error.code === "ENOENT") return ""; throw error; }
}

// Only public connection settings and the active provider's key variable are read.
export function readCodexConnectionConfig(home) {
  const text = home ? readOptional(resolve(home, "config.toml")) : "";
  const sections = { "": {} };
  let section = "";
  for (const line of text.split(/\r?\n/)) {
    const header = line.trim().match(/^\[([^\]]+)\]\s*(?:#.*)?$/);
    if (header) { section = header[1].replace(/["']/g, "").trim(); sections[section] ||= {}; continue; }
    const match = line.match(/^\s*([\w.-]+)\s*=\s*("(?:\\.|[^"\\])*"|'[^']*')\s*(?:#.*)?$/);
    if (match) {
      let value;
      try { value = match[2][0] === '"' ? JSON.parse(match[2]) : match[2].slice(1, -1); } catch { continue; }
      sections[section][match[1]] = value;
    }
  }
  const top = sections[""];
  const providerName = top.model_provider || "openai";
  const active = sections[`model_providers.${providerName}`] || {};
  return {
    envKey: active.env_key || top.env_key || "",
    envKeys: [...new Set([top.env_key, active.env_key].filter(Boolean))],
    baseUrl: active.base_url || top.base_url || top.openai_base_url || "",
    model: top.model || "", wireApi: active.wire_api || top.wire_api || "",
    providerName, store: top.cli_auth_credentials_store || "",
  };
}

function overrideFile(dataDir) { return resolve(dataDir, "profile-env-overrides.json"); }
export function readCodexEnvOverrides(dataDir, profileId) {
  if (!dataDir) return {};
  const all = JSON.parse(readOptional(overrideFile(dataDir)) || "{}");
  const value = Object.hasOwn(all, profileId) ? all[profileId] : null;
  return value && typeof value === "object" && !Array.isArray(value) ? value : {};
}

export function saveCodexEnvOverrides(dataDir, profileId, overrides) {
  if (!dataDir) throw Object.assign(new Error("未配置实例数据目录"), { status: 400 });
  const clean = {};
  if (overrides !== null && overrides !== undefined) {
    if (typeof overrides !== "object" || Array.isArray(overrides)) throw Object.assign(new Error("环境配置格式无效"), { status: 400 });
    for (const [key, value] of Object.entries(overrides)) {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) || typeof value !== "string" || value.includes("\0")) throw Object.assign(new Error("环境配置格式无效"), { status: 400 });
      if (value) clean[key] = value;
    }
  }
  const all = JSON.parse(readOptional(overrideFile(dataDir)) || "{}");
  if (Object.keys(clean).length) Object.defineProperty(all, profileId, { value: clean, enumerable: true, configurable: true, writable: true });
  else delete all[profileId];
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const temp = `${overrideFile(dataDir)}.${randomUUID()}.tmp`;
  writeFileSync(temp, `${JSON.stringify(all, null, 2)}\n`, { mode: 0o600, flag: "wx" });
  renameSync(temp, overrideFile(dataDir));
  chmodSync(overrideFile(dataDir), 0o600);
}

function loadAuth(home) {
  const text = home ? readOptional(resolve(home, "auth.json")) : "";
  if (!text) return { auth: {}, corrupted: false };
  try {
    const auth = JSON.parse(text);
    if (!auth || typeof auth !== "object" || Array.isArray(auth)) throw new Error();
    return { auth, corrupted: false };
  } catch { return { auth: {}, corrupted: true }; }
}

export function codexJwtClaims(token) {
  try { return JSON.parse(Buffer.from(String(token).split(".")[1], "base64url").toString("utf8")); }
  catch { return {}; }
}

export function buildCodexChildEnv(profile = {}, hostEnv = process.env, options = {}) {
  const config = readCodexConnectionConfig(profile.home);
  const overrides = readCodexEnvOverrides(options.dataDir || profile.dataDir, profile.id || "default");
  const env = { ...hostEnv };
  delete env.CLAUDECODE;
  delete env.CLAUDE_CODE_ENTRYPOINT;
  if (profile.id !== "default" && profile.isolated === true) {
    for (const key of ["OPENAI_API_KEY", "OPENAI_BASE_URL", "CODEX_HOME", ...config.envKeys].filter(Boolean)) delete env[key];
  }
  Object.assign(env, overrides);
  if (profile.home) env.CODEX_HOME = profile.home;
  const { auth } = loadAuth(profile.home);
  const keyVar = config.envKey || "OPENAI_API_KEY";
  const envKey = String(env[keyVar] || "").trim();
  const fileKey = config.envKey ? "" : String(auth.OPENAI_API_KEY || "").trim();
  const oauth = Boolean(auth.tokens?.id_token && auth.tokens?.access_token) && auth.auth_mode !== "apikey";
  const key = envKey || (oauth ? "" : fileKey);
  const keySource = key ? (envKey ? (overrides[keyVar] ? "override" : `env:${keyVar}`) : "file")
    : oauth ? "oauth" : ["keyring", "auto"].includes(config.store) ? "keyring"
      : config.envKey || config.baseUrl || auth.auth_mode === "apikey" ? "missing" : "none";
  return { env, keySource, keyLast4: key ? key.slice(-4) : "", hasEnvOverrides: Object.keys(overrides).length > 0 };
}

export function detectCodexAuth(profile, hostEnv = process.env, options = {}) {
  const { keySource, keyLast4, hasEnvOverrides, env } = buildCodexChildEnv(profile, hostEnv, options);
  const config = readCodexConnectionConfig(profile.home);
  const { auth, corrupted } = loadAuth(profile.home);
  const claims = codexJwtClaims(auth.tokens?.id_token);
  const email = typeof claims.email === "string" ? claims.email : "";
  const plan = claims["https://api.openai.com/auth"]?.chatgpt_plan_type || "";
  let baseUrl = "";
  try {
    const url = new URL(config.baseUrl || env.OPENAI_BASE_URL);
    baseUrl = `${url.host}${url.pathname.replace(/\/+$/, "")}`;
  } catch {}
  const localDetectionState = corrupted ? "corrupted" : keySource === "file" ? "api_file"
    : keySource === "override" || keySource.startsWith("env:") ? "api_env"
      : keySource === "oauth" ? "chatgpt_oauth" : keySource === "keyring" ? "keyring"
        : keySource === "missing" ? "api_missing_key" : "empty";
  let authMtimeMs = 0;
  try { authMtimeMs = statSync(resolve(profile.home, "auth.json")).mtimeMs; } catch {}
  const authType = ["file", "override"].includes(keySource) || keySource.startsWith("env:") ? "api_key" : keySource;
  const expired = Boolean(claims.exp && Number(claims.exp) * 1000 <= Date.now());
  const canRefresh = Boolean(String(auth.tokens?.refresh_token || "").trim());
  const refreshFailed = options.refreshFailedAtMtime === authMtimeMs
    || (profile.needsRelogin === true && profile.authMtimeMs === authMtimeMs);
  const accessExpiry = codexJwtClaims(auth.tokens?.access_token).exp;
  const accessExpired = Boolean(accessExpiry && Number(accessExpiry) * 1000 <= Date.now());
  const needsRelogin = keySource === "oauth" && (refreshFailed || (accessExpired && !canRefresh));
  return {
    isolated: profile.id !== "default" && profile.isolated === true, isLocalDefault: profile.id === "default",
    keySource, keyLast4, hasEnvOverrides, localDetectionState,
    ready: !corrupted && (authType === "api_key" || (keySource === "oauth" && !needsRelogin)),
    needsRefresh: keySource === "oauth" && (expired || accessExpired) && canRefresh && !needsRelogin,
    needsRelogin,
    authType, email, plan, authMtimeMs,
    configSummary: { baseUrl, model: config.model, wireApi: config.wireApi, email, plan, providerName: config.providerName },
  };
}

export async function readLoginShellEnv(profile, { dataDir, env = process.env, spawnImpl = spawn } = {}) {
  const names = [...new Set(["OPENAI_API_KEY", "OPENAI_BASE_URL", "ANTHROPIC_API_KEY", "ANTHROPIC_BASE_URL", ...readCodexConnectionConfig(profile.home).envKeys])].filter((name) => /^[A-Z_][A-Z0-9_]*$/i.test(name));
  const quote = (value) => `'${String(value).replace(/'/g, "'\\''")}'`;
  const script = `process.stdout.write('AC_LOGIN_ENV:'+JSON.stringify(Object.fromEntries(${JSON.stringify(names)}.filter(k=>process.env[k]).map(k=>[k,process.env[k]]))))`;
  const command = `${quote(process.execPath)} -e ${quote(script)}`;
  const output = await new Promise((done, reject) => {
    const child = spawnImpl(env.SHELL || "/bin/sh", ["-l", "-c", command], { env, stdio: ["ignore", "pipe", "ignore"] });
    let result = "", settled = false;
    const finish = (error) => { if (settled) return; settled = true; clearTimeout(timer); error ? reject(error) : done(result); };
    const timer = setTimeout(() => { child.kill("SIGKILL"); finish(Object.assign(new Error("读取登录环境超时，请检查 Shell 启动配置"), { status: 504 })); }, 4000);
    child.stdout.on("data", (chunk) => { result += chunk; if (result.length > 128 * 1024) { child.kill("SIGKILL"); finish(Object.assign(new Error("登录环境输出过长"), { status: 400 })); } });
    child.once("error", () => finish(Object.assign(new Error("无法启动登录 Shell"), { status: 400 })));
    child.once("close", (code) => finish(code ? Object.assign(new Error("读取登录环境失败"), { status: 400 }) : null));
  });
  let values;
  try { values = JSON.parse(output.slice(output.lastIndexOf("AC_LOGIN_ENV:") + 13)); }
  catch { throw Object.assign(new Error("无法读取登录环境结果"), { status: 400 }); }
  const found = Object.fromEntries(names.filter((name) => typeof values[name] === "string" && values[name]).map((name) => [name, values[name]]));
  saveCodexEnvOverrides(dataDir, profile.id, { ...readCodexEnvOverrides(dataDir, profile.id), ...found });
  return { ok: true, foundKeys: Object.entries(found).map(([name, value]) => ({ name, maskedLast4: value.slice(-4) })), savedCount: Object.keys(found).length, keySource: "override" };
}

export function codexErrorMeta(error, { provider = "codex", profileId = "default", turnCreated = true, keySource = "none", keyLast4 = "", envKeyName = "" } = {}) {
  const text = String(error?.message || error?.error?.message || error || "");
  const code = String(error?.code || "");
  const status = Number(error?.status || error?.statusCode);
  const category = /keychain|keyring.*lock|钥匙串.*锁/i.test(text) ? "keychain_locked"
    : code === "local_missing_key" ? "local_missing_key"
      : status === 401 || /\b401\b|unauthorized|invalid.*(?:key|credential)|authentication|凭证.*失效/i.test(text) ? "auth_invalid"
        : /ENOTFOUND|EAI_AGAIN|\bDNS\b/i.test(text + code) ? "network_dns"
          : /model[_ -]not[_ -]found|model.*(?:does not exist|not found)/i.test(text + code) ? "model_not_found"
            : status === 429 || /\b429\b|rate.?limit|quota|usage_limit/i.test(text + code) ? "quota_rate_limit" : "runtime_error";
  return { category, preflight: turnCreated === false && ["auth_invalid", "network_dns", "model_not_found", "local_missing_key"].includes(category), turnCreated: turnCreated !== false, provider, profileId, keySource, keyLast4, envKeyName: /^[A-Z_][A-Z0-9_]*$/i.test(envKeyName) ? envKeyName : "", repairActions: ({ auth_invalid: ["login"], local_missing_key: ["set_key", "read_login_shell_env"], keychain_locked: ["unlock_keychain"], network_dns: ["check_network"], model_not_found: ["choose_model"], quota_rate_limit: ["wait", "switch_profile"], runtime_error: [] })[category] };
}
