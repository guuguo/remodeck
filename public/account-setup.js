import { apiGet, apiPost } from "./api-client.js?v=20261211sidebarc";
import { t as translate } from "./i18n.js?v=20261211sidebarc";

const t = (key, vars) => translate(key, vars, typeof window === "undefined" ? "zh-CN" : undefined);

export const LOCAL_WRITE_CONFIRM = '这会修改终端里 codex 正在使用的配置。已自动备份，可在「凭证备份」中一键还原。';
export const MISSING_KEY_HINT = '读到了 ~/.codex 配置，但没读到 Key（可能写在 ~/.zshrc 里）';

export function isRemoteHost(snapshot = {}, location = globalThis.location) {
  return Boolean(snapshot.isRemoteRequest || (location?.hostname && !["localhost", "127.0.0.1", "::1", "[::1]"].includes(location.hostname)));
}

export function normalizeApiInput(baseUrl = "", apiKey = "") {
  let url = String(baseUrl).trim();
  const notices = [];
  if (url && !/^[a-z][a-z\d+.-]*:\/\//i.test(url)) {
    url = `https://${url}`;
    notices.push(t("已自动补全 https://"));
  }
  if (url) {
    const parsed = new URL(url);
    if (!["http:", "https:"].includes(parsed.protocol) || parsed.username || parsed.password) throw new Error(t("请输入有效的接口地址"));
    if (parsed.protocol === "http:" && !["localhost", "127.0.0.1", "[::1]"].includes(parsed.hostname)) notices.push(t("此接口使用未加密 HTTP，请确认地址可信"));
    if (/\/(?:chat\/completions|responses)\/*$/.test(parsed.pathname)) {
      parsed.pathname = parsed.pathname.replace(/\/(?:chat\/completions|responses)\/*$/, "");
      notices.push(t("已移除请求路径后缀"));
    }
    url = parsed.href.replace(/\/+$/, "");
  }
  let key = String(apiKey);
  let cleaned = 0;
  const clean = (fn) => { const next = fn(key); if (next !== key) cleaned += 1; key = next; };
  clean((v) => v.normalize("NFKC"));
  clean((v) => v.replace(/[\u200B-\u200D\u2060\uFEFF]/g, ""));
  clean((v) => v.trim());
  clean((v) => v.replace(/^["'“”‘’]+|["'“”‘’]+$/g, ""));
  clean((v) => v.replace(/^Bearer\s+/i, ""));
  clean((v) => v.replace(/^["'“”‘’]+|["'“”‘’]+$/g, ""));
  clean((v) => v.replace(/[\r\n]/g, "").trim());
  if (cleaned) notices.push(t("已清理 Key：{count} 处", { count: cleaned }));
  return { baseUrl: url, apiKey: key, notices, cleaned };
}

export function accountTypeLabel(profile = {}) {
  if (profile.provider === "codex" && (profile.keySource === "oauth" || profile.localDetectionState === "chatgpt_oauth")) return t("ChatGPT 登录");
  if (profile.configSummary?.baseUrl || profile.apiConfig?.baseUrl) return t("中转站");
  if (profile.keySource === "oauth" || profile.localDetectionState === "chatgpt_oauth" || profile.provider === "codex" && profile.account?.signedIn && !profile.apiConfig?.configured && !profile.keyLast4) return t(profile.provider === "claude" ? "Claude 订阅" : "ChatGPT 登录");
  if (profile.keyLast4 || profile.apiConfig?.configured || profile.keySource && !["none", "missing", "keyring"].includes(profile.keySource)) return t("API Key");
  return profile.provider === "claude" && profile.account?.signedIn ? t("Claude 订阅") : "";
}

export function credentialSourceLabel(profile = {}) {
  const suffix = profile.keyLast4 ? ` …${profile.keyLast4}` : "";
  if (!profile.isLocalDefault && profile.isolated === false) return `${t("继承系统 Key")}${suffix}`;
  if (profile.keySource === "oauth") return t(profile.provider === "claude" ? "Claude 订阅" : "ChatGPT 登录");
  if (profile.keySource?.startsWith("env:")) return `${t("继承系统 Key")}${suffix}`;
  const labels = { env: "继承系统 Key", environment: "继承系统 Key", inherited_env: "继承系统 Key", override: "存在 RemoDeck", env_override: "存在 RemoDeck", auth_file: "凭证文件", config: "配置文件", auth: "凭证文件", file: "凭证文件" };
  return profile.keySource && !["none", "missing", "keyring"].includes(profile.keySource) ? `${t(labels[profile.keySource] || "凭证文件")}${suffix}` : "";
}

export async function authorizeProfileWrite(profile, action, { confirm = (message) => globalThis.confirm(message) } = {}) {
  if (profile?.provider !== "codex") return {};
  if (profile.isLocalDefault) {
    if (!await confirm(t(LOCAL_WRITE_CONFIRM))) return null;
    const res = await apiPost("./api/profiles/codex/local-write-nonce", { action });
    return { localWriteNonce: res.localWriteNonce, replaceExisting: true };
  }
  if (profile.managed && (profile.authenticated || profile.account?.signedIn || profile.apiConfig?.configured || profile.keySource && profile.keySource !== "none")) {
    if (!await confirm(t("替换这个账号的现有配置或凭证？替换前会自动备份。"))) return null;
    return { replaceExisting: true };
  }
  return {};
}

export async function createAccount(provider, { name = "", apiKey = "", baseUrl = "" } = {}) {
  const host = baseUrl ? new URL(baseUrl).hostname.split(".")[0] : provider;
  const generated = `${host}${Math.floor(Math.random() * 900 + 100)}${apiKey ? ` · ${apiKey.slice(-3)}` : ""}`;
  const res = await apiPost("./api/profile/create", { provider, name: name.trim() || generated });
  if (!res?.created?.id) throw new Error(t("创建账号失败，请重试"));
  return res.created.id;
}

export function apiTemplate(profile = {}) {
  const api = profile.apiConfig || {};
  const summary = profile.configSummary || {};
  return {
    wireApi: api.wireApi ?? summary.wireApi ?? "responses",
    model: api.model ?? summary.model ?? "",
    baseUrl: normalizeApiInput(api.baseUrl ?? summary.baseUrl ?? "").baseUrl,
  };
}

export function humanizeApiError(error) {
  if (error?.status === 401 || error?.status === 403) return t("认证失败，请检查 Key 和账号权限");
  return t("测通失败，请检查接口地址、Key、模型或网络后重试");
}

export function createAuthStatusPoller({ onReady, get = apiGet, interval = 2000, schedule = setTimeout, cancel = clearTimeout } = {}) {
  let timer = null;
  let generation = 0;
  const stop = () => { generation += 1; if (timer !== null) cancel(timer); timer = null; };
  return {
    stop,
    start(provider, profileId, baseline = {}) {
      stop();
      const current = generation;
      const poll = async () => {
        try {
          const auth = await get(`./api/profiles/${encodeURIComponent(provider)}/${encodeURIComponent(profileId)}/auth-status`, { useEtagCache: false });
          if (generation !== current) return;
          const changed = auth.authMtimeMs > (baseline.authMtimeMs || 0) || auth.email && auth.email !== baseline.email;
          if ((auth.ready || auth.email && changed) && (!baseline.ready || changed)) { stop(); await onReady?.(auth); return; }
        } catch { /* A temporary network gap must not stop the login. */ }
        if (generation === current) timer = schedule(poll, interval);
      };
      timer = schedule(poll, interval);
    },
  };
}
