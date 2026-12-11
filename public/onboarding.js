import { t } from "./i18n.js?v=20261211sidebarc";
import { accountTypeLabel, authorizeProfileWrite, createAccount, createAuthStatusPoller, credentialSourceLabel, isRemoteHost, MISSING_KEY_HINT } from "./account-setup.js?v=20261211sidebarc";
import { apiTemplate, bindAccountApiForm, renderAccountApiFields } from "./account-api-form.js?v=20261211sidebarc";
import { apiPost, apiRequest } from "./api-client.js?v=20261211sidebarc";
import { mountEmbeddedTerminal } from "./terminal-drawer.js?v=20261211sidebarc";

function escapeHtml(text = "") {
  return String(text || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function safeExternalHttpUrl(rawUrl = "") {
  const clean = String(rawUrl || "").trim();
  if (!clean) return "";
  try {
    const parsed = new URL(clean);
    return parsed.protocol === "http:" || parsed.protocol === "https:" ? parsed.href : "";
  } catch {
    return "";
  }
}

function isProfileReady(profile) {
  if (!profile || !profile.installed) return false;
  if (profile.keyLast4 || profile.ready) return true;
  if (profile.needsLogin) return false;
  if (profile.provider === "qoder") return Boolean(profile.online);
  if (profile.autoDiscovered || profile.customConfigured) return Boolean(profile.online);
  return Boolean(profile.account?.signedIn || profile.authenticated);
}

export function isFirstRunNeedsOnboarding({ profiles = [], threads = [] } = {}) {
  return false;
}

export function renderOnboardingWelcomeHtml({ profiles = [], threads = [] } = {}) {
  if (profiles.some(isProfileReady)) return "";
  return `
    <section class="onboarding-welcome-card" aria-label="新手连接智能体引导">
      <h3>欢迎使用 RemoDeck — 先连接一个智能体即可开始</h3>
      <p>无需手动配置终端或切换客户端。支持在应用内一键安装、登录或填写 API Key：<strong>Codex</strong>、<strong>Claude Code（支持 API）</strong>、<strong>Antigravity (agy)</strong>、Grok、Qoder 与 ZCode，所有凭据仍保存在官方原生目录中。</p>
      <div class="engine-card-actions">
        <button type="button" class="btn-primary btn-sm" data-open-engine-connect>立即安装并登录智能体</button>
      </div>
    </section>
  `;
}

const PRIMARY_ENGINES = [
  {
    id: "codex",
    name: "Codex",
    desc: "OpenAI 官方 CLI：支持浏览器 OAuth、设备码或 API Key 登录，自动同步多账号额度。",
    autoInstallable: true,
  },
  {
    id: "claude",
    name: "Claude Code（支持 API）",
    desc: "Anthropic 官方 CLI：支持 Claude.ai 订阅、官方 API Key，以及 DeepSeek / Kimi / 智谱 GLM / MiniMax / 阿里百炼 / 火山方舟等 Anthropic 兼容接口。",
    autoInstallable: true,
  },
  {
    id: "antigravity",
    name: "Antigravity (agy)",
    desc: "Google Antigravity CLI：一键运行官方安装脚本并在内置终端中完成登录。",
    autoInstallable: true,
  },
];

const EXTRA_ENGINES = [
  {
    id: "grok",
    name: "Grok CLI",
    desc: "xAI Grok Build CLI（需已在本机安装 grok 命令，或配置 XAI_API_KEY）。",
    autoInstallable: false,
    installHint: "请先按官方文档安装 grok CLI",
  },
  {
    id: "qoder",
    name: "Qoder CLI",
    desc: "Qoder ACP 编程助手，支持应用内执行 qoder login 登录。",
    autoInstallable: false,
    installHint: "npm install -g @qoder-ai/qodercli",
  },
  {
    id: "zcode",
    name: "ZCode (Z.AI)",
    desc: "Z.AI / 智谱 ZCode 编程智能体，支持应用内执行 zcode login 完成 Z.AI OAuth 登录，或自动复用本机 ZCode 桌面端与历史会话。",
    autoInstallable: false,
    installHint: "安装 ZCode 桌面端或 zcode CLI 后点击登录（zcode login）",
  },
];

export function createEngineConnectController({
  modalEl,
  getSnapshot = () => ({ profiles: [], cliStatus: {} }),
  onRefreshAll = async () => {},
  onStartChat = () => {},
  onToast = () => {},
} = {}) {
  let busyProvider = "";
  let busyLabel = "";
  let activeSessionId = "";
  let activeProvider = "";
  let activeProfileId = "";
  let loginActive = false;
  let loginGeneration = 0;
  let apiTarget = null;
  let apiValues = {};
  const authPoller = createAuthStatusPoller({ onReady: async () => {
    await cleanupTerminalStage({ deleteServerSession: true });
    await onRefreshAll();
    modalEl?.close();
  } });
  const confirmStop = () => !loginActive || globalThis.confirm(t("登录仍在进行，确定要终止登录？"));
  let mountedTerminal = null;
  let oauthBanner = null;
  let codexApiKeyOpen = false;


  const els = {
    primaryGrid: modalEl?.querySelector?.("#engineConnectPrimaryGrid"),
    extraGrid: modalEl?.querySelector?.("#engineConnectExtraGrid"),
    statusBar: modalEl?.querySelector?.("#engineConnectStatus"),
    loginStage: modalEl?.querySelector?.("#engineLoginStage"),
    loginTitle: modalEl?.querySelector?.("#engineLoginStageTitle"),
    loginAuthBar: modalEl?.querySelector?.("#engineLoginAuthBar"),
    loginTermHost: modalEl?.querySelector?.("#engineLoginTerminal"),
    probeBtn: modalEl?.querySelector?.("#engineLoginProbeBtn"),
    closeStageBtn: modalEl?.querySelector?.("#engineLoginCloseBtn"),
  };

  const setStatus = (msg = "", isError = false) => {
    if (!els.statusBar) return;
    if (!msg) {
      els.statusBar.hidden = true;
      els.statusBar.textContent = "";
      els.statusBar.classList.remove("is-error");
      return;
    }
    els.statusBar.hidden = false;
    els.statusBar.textContent = msg;
    els.statusBar.classList.toggle("is-error", Boolean(isError));
  };

  const cleanupTerminalStage = async ({ deleteServerSession = false } = {}) => {
    loginGeneration += 1;
    busyProvider = "";
    busyLabel = "";
    authPoller.stop();
    loginActive = false;
    mountedTerminal?.dispose?.();
    mountedTerminal = null;
    oauthBanner = null;
    if (deleteServerSession && activeSessionId) {
      const killId = activeSessionId;
      activeSessionId = "";
      await apiRequest(`api/terminals/${encodeURIComponent(killId)}`, { method: "DELETE" }).catch(() => {});
    } else {
      activeSessionId = "";
    }
    if (els.loginStage) els.loginStage.hidden = true;
    if (els.loginAuthBar) {
      els.loginAuthBar.hidden = true;
      els.loginAuthBar.innerHTML = "";
    }
  };

  const renderAuthBar = () => {
    if (!els.loginAuthBar) return;
    if (!oauthBanner?.url) {
      els.loginAuthBar.hidden = true;
      els.loginAuthBar.innerHTML = "";
      return;
    }
    const url = String(oauthBanner.url || "").trim();
    const safeHref = safeExternalHttpUrl(url);
    els.loginAuthBar.hidden = false;
    els.loginAuthBar.innerHTML = `
      <span>${escapeHtml(oauthBanner.title || "检测到登录授权链接：")}</span>
      ${safeHref ? `<a class="btn-primary btn-xs" href="${escapeHtml(safeHref)}" target="_blank" rel="noopener noreferrer">打开浏览器授权</a>` : ""}
      ${safeHref ? `<button type="button" class="btn-secondary btn-xs" data-engine-copy="${escapeHtml(safeHref)}">复制链接</button>` : ""}
    `;
  };

  const probeAndRefresh = async (provider = activeProvider, profileId = activeProfileId) => {
    setStatus("正在检测登录状态…");
    try {
      if (provider) {
        await apiPost("api/profile/probe", { provider, profileId: profileId || "default" }).catch(() => {});
      }
      await onRefreshAll();
      render();
      const { profiles = [] } = getSnapshot();
      const ready = profiles.some((p) => p.provider === provider && p.id === profileId && isProfileReady(p));
      if (ready) {
        setStatus(`${provider} 已连接就绪！可以直接开始对话。`);
        onToast(`${provider} 已连接就绪`);
        await cleanupTerminalStage({ deleteServerSession: true });
      } else {
        setStatus("尚未检测到有效登录态，请先在浏览器或下方终端完成授权后重试。", true);
      }
    } catch (err) {
      setStatus(err?.message || "检测失败", true);
    }
  };

  const openEmbeddedLogin = (provider, profileId, sessionId, title) => {
    mountedTerminal?.dispose?.();
    mountedTerminal = null;
    activeSessionId = sessionId;
    activeProvider = provider;
    activeProfileId = profileId || "default";
    oauthBanner = null;
    renderAuthBar();
    if (els.loginStage) els.loginStage.hidden = false;
    if (els.loginTitle) els.loginTitle.textContent = title || `应用内登录 · ${provider}`;
    if (els.loginTermHost) {
      mountedTerminal = mountEmbeddedTerminal(els.loginTermHost, sessionId, {
        onAuthUrl: (url) => {
          oauthBanner = { url, title: "已捕获授权链接：" };
          renderAuthBar();
        },
        onExit: (payload) => {
          if (Number(payload?.code) === 0) {
            void apiRequest(`./api/profiles/${provider}/${encodeURIComponent(profileId)}/auth-status`, { useEtagCache: false })
              .then(() => onRefreshAll()).catch(() => {});
          }
        },
      });
      requestAnimationFrame(() => {
        mountedTerminal?.fit?.();
        mountedTerminal?.focus?.();
      });
    }
  };

  const renderCardHtml = (spec) => {
    const { profiles = [], cliStatus = {} } = getSnapshot();
    const scopedProfiles = profiles.filter((p) => p.provider === spec.id);
    const defaultProfile = scopedProfiles.find((p) => isProfileReady(p))
      || scopedProfiles.find((p) => p.id === "default" || p.id === "desktop")
      || scopedProfiles[0]
      || null;
    const cliInfo = cliStatus?.[spec.id] || null;
    const installed = Boolean(cliInfo?.cliInstalled || scopedProfiles.some((p) => p.installed));
    const readyProfile = scopedProfiles.find((p) => isProfileReady(p)) || null;
    const isBusy = busyProvider === spec.id;

    let pillCls = "";
    let pillText = "未安装";
    if (readyProfile) {
      pillCls = "is-ready";
      pillText = readyProfile.account?.email
        || (readyProfile.apiConfig?.configured
          ? `API · ${readyProfile.apiConfig.endpointLabel || "已配置"}`
          : (spec.autoDiscovered ? "已自动接入" : (readyProfile.account?.label || "已就绪")));
    } else if (installed) {
      pillCls = "is-warn";
      pillText = "待登录";
    }

    const remote = isRemoteHost(getSnapshot());
    const pid = defaultProfile?.id || (spec.id === "antigravity" ? "desktop" : "default");
    let actionsHtml = "";

    if (isBusy) {
      actionsHtml = `<button type="button" class="btn-secondary btn-xs" disabled>${escapeHtml(busyLabel || "处理中…")}</button>`;
    } else if (readyProfile) {
      actionsHtml = `
        <button type="button" class="btn-primary btn-xs" data-engine-chat="${escapeHtml(spec.id)}" data-engine-profile="${escapeHtml(readyProfile.id)}">立即对话</button>
        <button type="button" class="btn-secondary btn-xs" data-engine-login="${escapeHtml(spec.id)}" data-engine-profile="${escapeHtml(readyProfile.id)}" data-engine-mode="${spec.id === "codex" ? (remote ? "device" : "oauth") : "embedded"}">重新登录</button>
        ${["codex", "claude"].includes(spec.id) ? `<button type="button" class="btn-secondary btn-xs" data-engine-api="${spec.id}" data-api-profile="${escapeHtml(readyProfile.id)}">${t("配置 API")}</button><button type="button" class="btn-secondary btn-xs" data-engine-template="${spec.id}" data-api-profile="${escapeHtml(readyProfile.id)}">${t("以它为模板新建")}</button>` : ""}
      `;
    } else if (!installed) {
      if (spec.autoInstallable) {
        actionsHtml = `
          <button type="button" class="btn-primary btn-xs" data-engine-install-login="${escapeHtml(spec.id)}" data-engine-profile="${escapeHtml(pid)}">一键安装并登录</button>
          ${["claude", "codex"].includes(spec.id) ? `<button type="button" class="btn-secondary btn-xs" data-engine-api="${spec.id}">API Key</button>` : ""}
        `;
      } else {
        actionsHtml = `
          ${spec.installHint ? `<button type="button" class="btn-secondary btn-xs" data-engine-copy="${escapeHtml(spec.installHint)}">复制安装命令</button>` : ""}
          <button type="button" class="btn-secondary btn-xs" data-engine-login="${escapeHtml(spec.id)}" data-engine-profile="${escapeHtml(pid)}" data-engine-mode="embedded">尝试登录</button>
        `;
      }
    } else if (spec.id === "codex") {
      actionsHtml = `
        ${remote ? "" : `<button type="button" class="btn-primary btn-xs" data-engine-login="codex" data-engine-mode="oauth">浏览器 OAuth 登录</button>`}
        <button type="button" class="btn-secondary btn-xs" data-engine-login="codex" data-engine-mode="device">设备码登录</button>
        <button type="button" class="btn-secondary btn-xs" data-engine-api="codex">API Key</button>
      `;
    } else if (spec.id === "claude") {
      actionsHtml = `
        <button type="button" class="btn-primary btn-xs" data-engine-login="claude" data-engine-profile="${escapeHtml(pid)}" data-engine-mode="embedded" data-engine-submode="claudeai">订阅登录</button>
        <button type="button" class="btn-secondary btn-xs" data-engine-login="claude" data-engine-profile="${escapeHtml(pid)}" data-engine-mode="embedded" data-engine-submode="console">API Console</button>
        <button type="button" class="btn-secondary btn-xs" data-engine-api="claude">API Key / 国产模型</button>
      `;
    } else {
      actionsHtml = `
        <button type="button" class="btn-primary btn-xs" data-engine-login="${escapeHtml(spec.id)}" data-engine-profile="${escapeHtml(pid)}" data-engine-mode="embedded">应用内登录</button>
      `;
    }

    const localEmpty = profiles.some((p) => p.provider === "codex" && p.isLocalDefault && p.localDetectionState === "empty");
    const apiKeyBoxHtml = codexApiKeyOpen === spec.id ? `<form class="engine-claude-api-form" id="engineAccountApiForm" data-provider="${spec.id}">${renderAccountApiFields({ provider: spec.id, values: apiValues, allowLocal: spec.id === "codex" && !apiTarget && localEmpty })}</form>` : "";

    const claudeApiBoxHtml = "";

    const expandedCls = codexApiKeyOpen === spec.id ? " is-expanded" : "";

    return `
      <article class="engine-card ${readyProfile ? "is-ready" : ""}${expandedCls}">
        <div>
          <div class="engine-card-head">
            <span class="engine-card-title">${escapeHtml(spec.name)}</span>
            <span class="engine-status-pill ${pillCls}" title="${escapeHtml(pillText)}">${escapeHtml(pillText)}</span>
          </div>
          <p class="engine-card-desc">${escapeHtml(spec.desc)}</p>
          ${readyProfile ? `<small>${escapeHtml(accountTypeLabel(readyProfile))} · ${escapeHtml(credentialSourceLabel(readyProfile))}</small>` : ""}
          ${scopedProfiles.some((p) => p.isLocalDefault && p.localDetectionState === "api_missing_key") ? `<p>${t(MISSING_KEY_HINT)}</p><button type="button" class="btn-secondary btn-xs" data-engine-supplement>${t("补充 Key")}</button>` : ""}
        </div>
        <div>
          <div class="engine-card-actions">${actionsHtml}</div>
          ${apiKeyBoxHtml}
          ${claudeApiBoxHtml}
        </div>
      </article>
    `;
  };

  const buildExtraSpecs = () => {
    const baseIds = new Set([...PRIMARY_ENGINES.map((e) => e.id), ...EXTRA_ENGINES.map((e) => e.id)]);
    const { providers = [] } = getSnapshot();
    const dynamicSpecs = [];
    for (const p of Array.isArray(providers) ? providers : []) {
      const id = String(p?.id || "").trim();
      if (!id || baseIds.has(id) || p?.protocol === "web-bridge") continue;
      baseIds.add(id);
      dynamicSpecs.push({
        id,
        name: p.label || id,
        desc: p.customConfigured && !p.autoDiscovered
          ? `来自 custom-clis.json 的自定义 ${p.protocol === "acp" ? "ACP" : ""} 引擎。`.replace("  ", " ")
          : `本机已安装并自动接入的 ACP 引擎（${p.label || id}）。`,
        autoDiscovered: Boolean(p.autoDiscovered),
        autoInstallable: false,
        installHint: p.manualHint || "",
      });
    }
    return [...EXTRA_ENGINES, ...dynamicSpecs];
  };

  const render = () => {
    if (!modalEl?.open) return;
    if (els.primaryGrid) {
      els.primaryGrid.innerHTML = PRIMARY_ENGINES.map(renderCardHtml).join("");
    }
    const apiForm = modalEl.querySelector?.("#engineAccountApiForm");
    if (apiForm) bindAccountApiForm(apiForm, { provider: apiForm.dataset.provider, profile: apiTarget, getProfiles: () => getSnapshot().profiles, onSaved: async () => { codexApiKeyOpen = false; await onRefreshAll(); render(); onToast(t("账号已测通")); } });
    if (els.extraGrid) {
      els.extraGrid.innerHTML = buildExtraSpecs().map(renderCardHtml).join("");
    }
  };

  const runLogin = async ({ provider, profileId = "", mode = "", subMode = "", apiKey = "" }) => {
    if (isRemoteHost(getSnapshot())) {
      if (provider === "codex") mode = "device";
      else { setStatus(t("请在电脑上完成这一步"), true); return; }
    }
    if (loginActive) return;
    const generation = loginGeneration;
    loginActive = true;
    busyProvider = provider;
    busyLabel = "启动登录中…";
    render();
    setStatus(`正在为 ${provider} 发起登录…`);
    try {
      const existing = getSnapshot().profiles.find((p) => p.provider === provider && p.id === profileId);
      const authorization = await authorizeProfileWrite(existing, mode);
      if (authorization === null) { loginActive = false; busyProvider = ""; render(); return; }
      if (generation !== loginGeneration || !modalEl.open) return;
      if (provider === "codex" && !profileId) profileId = await createAccount(provider);
      const baseline = await apiRequest(`./api/profiles/${provider}/${encodeURIComponent(profileId)}/auth-status`).catch(() => ({}));
      if (generation !== loginGeneration || !modalEl.open) return;
      const res = await apiPost("api/profile/login", {
        provider,
        profileId,
        mode,
        subMode,
        ...(apiKey ? { apiKey } : {}),
        openOnHost: !isRemoteHost(getSnapshot()),
        ...authorization,
      });
      busyProvider = "";
      busyLabel = "";
      if (generation !== loginGeneration || !modalEl.open) {
        if (res?.terminalSessionId) await apiRequest(`./api/terminals/${encodeURIComponent(res.terminalSessionId)}`, { method: "DELETE" }).catch(() => {});
        return;
      }
      render();

      if (["embedded", "oauth", "terminal", "app"].includes(res?.mode)) {
        loginActive = true;
        authPoller.start(provider, profileId, baseline);
      }
      if (res?.mode === "embedded" && res?.terminalSessionId) {
        setStatus("请在下方内置终端中按提示完成授权；若出现授权链接，顶部会自动出现直达按钮。");
        openEmbeddedLogin(provider, profileId, res.terminalSessionId, `应用内登录 · ${provider}`);
      } else if (res?.mode === "oauth" && res?.authUrl) {
        activeProvider = provider;
        activeProfileId = profileId;
        oauthBanner = { url: res.authUrl, title: "已在浏览器打开 OAuth 登录页：" };
        if (els.loginStage) els.loginStage.hidden = false;
        if (els.loginTitle) els.loginTitle.textContent = `${provider} OAuth 登录`;
        if (els.loginTermHost) els.loginTermHost.innerHTML = "";
        renderAuthBar();
        setStatus("请在浏览器完成授权，完成后点击「我已登录，立即测通」。");
      } else if (res?.mode === "apikey" && res?.signedIn) {
        loginActive = false;
        await onRefreshAll();
        render();
        setStatus("Codex API Key 登录成功！");
        onToast("Codex API Key 登录成功");
      } else {
        setStatus(res?.message || "已准备好登录引导");
      }
    } catch (err) {
      if (generation !== loginGeneration) return;
      busyProvider = "";
      busyLabel = "";
      render();
      loginActive = false;
      const msg = err?.message || "发起登录失败";
      setStatus(msg, true);
      onToast(msg, { error: true });
    }
  };

  const runInstallAndLogin = async (provider, profileId) => {
    busyProvider = provider;
    busyLabel = "正在安装 CLI…";
    render();
    setStatus(`正在自动安装 ${provider} 官方 CLI（可能需要 10~60 秒）…`);
    try {
      const res = await apiPost("api/cli/install", { provider, force: true });
      await onRefreshAll();
      if (!res?.ok) {
        busyProvider = "";
        busyLabel = "";
        render();
        setStatus(res?.message || `安装 ${provider} CLI 失败`, true);
        return;
      }
      await runLogin({
        provider,
        profileId,
        mode: provider === "codex" ? "oauth" : "embedded",
      });
    } catch (err) {
      busyProvider = "";
      busyLabel = "";
      render();
      setStatus(err?.message || "安装失败", true);
    }
  };

  modalEl?.addEventListener("click", async (e) => {
    if (e.target === modalEl) {
      if (!loginActive) modalEl.close();
      return;
    }
    const apiBtn = e.target?.closest?.("[data-engine-api], [data-engine-template]");
    if (apiBtn) {
      const provider = apiBtn.dataset.engineApi || apiBtn.dataset.engineTemplate;
      const source = getSnapshot().profiles.find((p) => p.provider === provider && p.id === apiBtn.dataset.apiProfile);
      apiTarget = apiBtn.dataset.engineTemplate ? null : source;
      apiValues = source ? apiTemplate(source) : {};
      codexApiKeyOpen = provider;
      render();
      return;
    }
    if (e.target?.closest?.("[data-engine-supplement]")) {
      const key = globalThis.prompt(t("补充 Key"));
      if (key?.trim()) {
        const { normalizeApiInput } = await import("./account-setup.js?v=20261211sidebarc");
        await apiPost("./api/profiles/codex/default/env-override", { envOverrides: { OPENAI_API_KEY: normalizeApiInput("", key).apiKey } });
        await onRefreshAll(); render();
      }
      return;
    }
    const copyBtn = e.target?.closest?.("[data-engine-copy]");
    if (copyBtn) {
      const txt = copyBtn.dataset.engineCopy || "";
      if (txt) {
        try {
          await navigator.clipboard?.writeText?.(txt);
          onToast("已复制到剪贴板");
        } catch {}
      }
      return;
    }
    const installBtn = e.target?.closest?.("[data-engine-install-login]");
    if (installBtn) {
      void runInstallAndLogin(installBtn.dataset.engineInstallLogin, installBtn.dataset.engineInstallLogin === "codex" ? "" : installBtn.dataset.engineProfile || "default");
      return;
    }
    const loginBtn = e.target?.closest?.("[data-engine-login]");
    if (loginBtn) {
      void runLogin({
        provider: loginBtn.dataset.engineLogin,
        profileId: loginBtn.dataset.engineProfile || "",
        mode: loginBtn.dataset.engineMode || "",
        subMode: loginBtn.dataset.engineSubmode || "",
      });
      return;
    }
    const chatBtn = e.target?.closest?.("[data-engine-chat]");
    if (chatBtn) {
      const prov = chatBtn.dataset.engineChat;
      const prof = chatBtn.dataset.engineProfile || "default";
      modalEl.close();
      onStartChat(prov, prof);
    }
  });

  els.probeBtn?.addEventListener("click", () => void probeAndRefresh());
  els.closeStageBtn?.addEventListener("click", () => { if (confirmStop()) void cleanupTerminalStage({ deleteServerSession: true }); });
  modalEl?.addEventListener("cancel", (event) => { if (!confirmStop()) event.preventDefault(); });
  globalThis.addEventListener?.("pagehide", () => authPoller.stop());
  modalEl?.addEventListener("close", () => {
    void cleanupTerminalStage({ deleteServerSession: true });
  });

  return {
    open() {
      setStatus("");
      if (modalEl && !modalEl.open) {
        modalEl.showModal();
      }
      render();
    },
    requestClose() { if (confirmStop()) modalEl?.close(); },
    refresh() {
      render();
    },
  };
}
