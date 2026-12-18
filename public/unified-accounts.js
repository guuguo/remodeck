import { t as translate } from "./i18n.js?v=20261218d";
import { iconSvg } from "./icons.js?v=20261218d";
import { escapeHtml } from "./markdown.js?v=20261218d";
import { accountTypeLabel, credentialSourceLabel, isRemoteHost } from "./account-setup.js?v=20261218d";

const t = (key, vars) => translate(key, vars, typeof window === "undefined" ? "zh-CN" : undefined);

function accountStatusMeta(profile = {}) {
  const health = profile?.health || {};
  if (health.disabled) return { dotClass: "is-disabled", text: t("已停用") };
  if (profile?.installed === false) return { dotClass: "is-unavailable", text: t("未安装") };
  if (profile?.status === "needs_reauth") return { dotClass: "is-cooldown", text: t("登录已过期") };
  if (profile?.needsLogin) return { dotClass: "is-cooldown", text: t("待登录") };
  if (profile?.authenticated === false) return { dotClass: "is-unavailable", text: t("仅历史") };
  const status = health.status || "unknown";
  if (status !== "unavailable" && profile?.quota?.statusTone === "exhausted") {
    return { dotClass: "is-cooldown", text: profile.quota.summaryText || t("额度耗尽") };
  }
  const latency = Number.isFinite(Number(health.latencyMs)) && Number(health.latencyMs) > 0
    ? `${Math.round(Number(health.latencyMs))}ms`
    : "";
  if (status === "healthy") return { dotClass: "is-healthy", text: latency ? `${t("可用")} · ${latency}` : t("可用") };
  if (status === "cooldown") return { dotClass: "is-cooldown", text: health.shortReason || t("限额冷却") };
  if (status === "unavailable") return { dotClass: "is-unavailable", text: health.shortReason || t("暂不可用") };
  return { dotClass: "is-unknown", text: profile?.ready ? t("已就绪") : t("待测") };
}

function resetCreditExpiryLabel(quota, nowSec) {
  const expiry = quota.resetCreditExpiresAt;
  if (expiry === null) return t("长期有效");
  const date = new Date(expiry * 1000);
  if (!Number.isFinite(date.getTime()) || expiry <= nowSec) return t("到期时间未提供");
  const pad = (value) => String(value).padStart(2, "0");
  const year = date.getFullYear() === new Date(nowSec * 1000).getFullYear() ? "" : `${date.getFullYear()}/`;
  const time = `${year}${pad(date.getMonth() + 1)}/${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
  return t(quota.resetCreditsAvailable > 1 ? "最早 {time} 到期" : "{time} 到期", { time });
}

export function renderQuotaResetAction(profile, refreshing, nowSec = Math.floor(Date.now() / 1000)) {
  if (profile?.provider === "claude" && profile.quota?.resetHintValidUntilMs > Date.now()) {
    return `<a class="btn-secondary btn-xs" data-claude-reset-hint href="https://claude.ai/settings/usage" target="_blank" rel="noopener noreferrer">${t("有未用重置机会，前往 Claude 查看")}</a>`;
  }
  const count = profile?.quota?.resetCreditsAvailable;
  if (profile?.provider !== "codex" || !Number.isSafeInteger(count) || count < 0) return "";
  if (!count) return `<span class="telemetry-quota-chip is-muted">${t("剩余重置次数为 0")}</span>`;
  return `<button type="button" class="btn-secondary btn-xs" data-reset-codex-quota="${escapeHtml(profile.id)}" ${refreshing ? "disabled" : ""}>${t("重置额度（剩 {count} 次）", { count })}<small class="reset-credit-expiry">${resetCreditExpiryLabel(profile.quota, nowSec)}</small></button>`;
}

export function renderUnifiedAccountRows(profiles = [], { provider = "codex", probingKeys = new Set(), hostName = "", isRemoteRequest = false, refreshing = false } = {}) {
  const list = profiles.filter((p) => p.provider === provider);
  if (!list.length) list.push({ provider, id: "default", installed: false });
  return list.map((p) => {
    const id = escapeHtml(p.id), engine = escapeHtml(p.provider);
    const type = accountTypeLabel(p);
    const oauth = type === t("ChatGPT 登录");
    const api = type === t("API Key") || type === t("中转站");
    const missing = p.isLocalDefault && p.localDetectionState === "api_missing_key";
    const legacy = p.provider === "codex" && !p.isLocalDefault && p.isolated === false;
    const login = `data-login-profile="${id}" data-login-provider="${engine}" data-login-mode="${p.provider === "codex" ? (isRemoteHost({ isRemoteRequest }) ? "device" : "oauth") : "embedded"}"`;
    const button = (attrs, label, extraClass = "") => `<button type="button" class="btn-secondary btn-xs${extraClass ? ` ${extraClass}` : ""}" ${attrs}>${t(label)}</button>`;
    const probing = probingKeys.has(`${p.provider}:${p.id}`) || probingKeys.has(`${p.provider}:*`);
    const primary = p.installed === false ? button(`data-account-install="${engine}"`, "安装")
      : legacy ? button(`data-isolate-account="${id}"`, "改为独立")
      : missing ? button(`data-supplement-key="${id}"`, "补充 Key")
      : p.needsLogin || p.status === "needs_reauth" ? button(login, "登录")
      : button(`data-probe-profile="${id}" data-probe-provider="${engine}" ${probing ? "disabled" : ""}`, probing ? "测通中…" : "测通");
    const sourceBadge = credentialSourceLabel(p);
    const status = accountStatusMeta(p);
    const apiLabel = p.apiConfig?.configured
      ? `API · ${p.apiConfig.endpointLabel || t("已配置")}${p.apiConfig.model ? ` (${p.apiConfig.model})` : ""}`
      : "";
    const identityLabel = !apiLabel && p.account?.email
      ? `${p.account.email}${p.account.planType ? ` · ${p.account.planType}` : ""}`
      : (!apiLabel && p.account?.label ? p.account.label : "");
    const metaParts = [apiLabel || identityLabel, status.text].filter(Boolean);
    const dirText = ["codex", "claude"].includes(p.provider) ? (p.cliConfigDir || p.home || "") : "";
    const openFolder = dirText && !isRemoteHost({ isRemoteRequest })
      ? `<button type="button" class="icon-btn instance-folder-btn" data-open-profile-folder="${id}" data-profile-provider="${engine}" title="${t("打开实例文件夹")}" aria-label="${t("打开实例文件夹")}">${iconSvg("folder", { size: 15 })}</button>`
      : "";
    const buckets = [p.quota?.primary, ...Object.values(p.quota?.windows || {}), ...(p.quota?.buckets || [])];
    const validBuckets = buckets.filter((bucket) => typeof bucket?.remainingPercent === "number" && Number.isFinite(bucket.remainingPercent));
    const hasQuota = validBuckets.length > 0;
    const quota = hasQuota ? p.quota?.summaryText || validBuckets.map((bucket) => `${bucket.label || ""} ${bucket.remainingPercent}%`.trim()).join(" · ") : "";
    const lowQuota = hasQuota && validBuckets.some((bucket) => bucket.remainingPercent <= 20);
    const displayName = p.isLocalDefault ? (isRemoteRequest ? hostName || t("本机") : t("本机")) : p.label || p.id;
    return `<div class="instance-mgr-card unified-account-row ${status.dotClass}${probing ? " is-probing" : ""}" data-profile-key="${engine}:${id}">
      <div class="instance-mgr-main"><div class="instance-mgr-head"><span class="profile-status-dot ${status.dotClass}" aria-hidden="true"></span><strong>${escapeHtml(displayName)}</strong>
      ${type ? `<small>${escapeHtml(type)}</small>` : ""}${sourceBadge && sourceBadge !== type ? `<span class="instance-mgr-badge${p.managed ? " is-managed" : ""}">${escapeHtml(sourceBadge)}</span>` : ""}</div>
      ${metaParts.length ? `<div class="instance-mgr-meta">${escapeHtml(metaParts.join(" · "))}</div>` : ""}
      ${dirText ? `<div class="instance-path-row"><span class="instance-mgr-path" title="${escapeHtml(dirText)}">${escapeHtml(dirText)}</span>${openFolder}</div>` : ""}
      ${missing ? `<p class="account-shell-hint"><a href="#" data-read-login-shell="${id}">${t("从登录 Shell 读取一次")}</a></p>` : ""}
      ${quota ? `<div class="account-quota${lowQuota ? " is-low" : ""}">${escapeHtml(quota)}</div>` : ""}
      ${renderQuotaResetAction(p, refreshing)}</div>
      <div class="instance-mgr-actions"><span data-account-primary>${primary}</span><details class="account-more"><summary class="account-more-trigger" aria-label="${t("更多操作")}">⋯</summary><div class="account-more-menu">
      ${p.health?.disabled ? button(`data-toggle-disable-profile="${id}" data-profile-provider="${engine}" data-next-disabled="0"`, "重新启用") : ""}
      ${p.provider === "codex" ? button(`data-template-account="${id}"`, "以它为模板新建") : ""}
      ${["codex", "claude"].includes(p.provider) ? button(`data-config-${engine}-api="${id}"`, "编辑 API") : ""}
      ${api && p.provider === "codex" ? button(`data-clone-account="${id}" data-account-provider="${engine}"`, "复制为独立账号") : ""}
      ${oauth ? button(`data-relogin-copy="${id}"`, "以同一账号重新登录独立副本") : ""}
      ${button(login, "替换登录")}
      ${p.provider === "codex" ? button(`data-import-codex-token="${id}"`, "导入 auth.json") + button(`data-codex-auth-inbox="${id}"`, "凭证备份") : ""}
      ${p.managed ? button(`data-delete-profile="${id}" data-profile-provider="${engine}"`, "删除", "is-danger-outline") : ""}
      </div></details></div></div>`;
  }).join("");
}

export function renderPasteResult(parsed = {}) {
  const fields = ["baseUrl", "apiKey"].map((name) => {
    const field = parsed.fields?.[name] || { confidence: "uncertain" };
    const label = name === "apiKey" ? "API Key" : t("接口地址");
    if (field.confidence === "certain") return `<p data-confidence="certain">${label} ✓ ${t("确定")}</p>`;
    if (field.confidence === "conflict") return `<label data-confidence="conflict">${label} · ${t("请选择候选值")}<select data-paste-choice="${name}"><option value="">${t("请选择")}</option>${field.candidates.map((v, i) => `<option value="${i}">${escapeHtml(name === "apiKey" ? `…${v.slice(-4)}` : v)}</option>`).join("")}</select></label>`;
    return `<p data-confidence="uncertain">${label} · ${t("未确定，请手动填写")}</p>`;
  }).join("");
  return `${fields}${(parsed.notices || []).map((notice) => {
    const message = /登录/.test(notice) ? t("检测到登录凭证，请导入完整 auth.json")
      : /HTTP/.test(notice) ? t("此接口使用未加密 HTTP，请确认地址可信")
      : /截断/.test(notice) ? t("已移除请求路径后缀")
      : /互换/.test(notice) ? t("已将地址与 Key 放回正确字段")
      : t("已清理粘贴格式，请核对字段");
    return `<p>${escapeHtml(message)}</p>`;
  }).join("")}<p>${t("保留 {count} 项额外配置", { count: parsed.preservedExtras?.length || 0 })} · ${t("未使用 {count} 行", { count: parsed.unusedLineCount || 0 })}</p>`;
}
