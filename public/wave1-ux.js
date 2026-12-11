import { escapeHtml } from "./markdown.js?v=20261211sidebarc";
import { MISSING_KEY_HINT } from "./account-setup.js?v=20261211sidebarc";

export const VIEW_PREF_KEY = "ac-board-view-mode-v3";
export const PERMISSION_PREF_KEY = "agentControl.permissionMode.v1";
export const LAST_AGENT_KEY = "ac.lastAgent";

export function migrateWave1Preferences({ storage, threads = [], profiles = [] } = {}) {
  if (!storage || storage.getItem("ac.uxWave1Migrated")) return false;
  const legacy = threads.length > 0 || profiles.some((p) => p.managed || p.customConfigured)
    || [VIEW_PREF_KEY, PERMISSION_PREF_KEY, "agentControl.newThreadPrefs.v1", "ac-board-list-mode", LAST_AGENT_KEY].some((key) => storage.getItem(key) !== null);
  if (!storage.getItem(VIEW_PREF_KEY)) storage.setItem(VIEW_PREF_KEY, legacy ? "tycoon3d" : "folders");
  if (!storage.getItem(PERMISSION_PREF_KEY)) storage.setItem(PERMISSION_PREF_KEY, legacy ? "turbo" : "safe");
  storage.setItem("ac.uxWave1Migrated", "1");
  return legacy;
}

export function selectDefaultAgent(profiles = [], lastProvider = "", fallback = "codex") {
  const installed = profiles.filter((p) => p.installed && !p.health?.disabled && !p.disabled);
  const ready = (p) => Boolean(!p.needsLogin && p.online !== false && p.health?.status !== "unavailable" && p.quota?.status !== "unavailable" && (p.ready || p.authenticated || p.account?.signedIn || p.keyLast4 || p.online));
  return installed.find((p) => p.provider === lastProvider && ready(p))
    || installed.find(ready) || installed.find((p) => p.provider === lastProvider) || installed[0]
    || { provider: fallback, id: "default" };
}

export function shouldShowHistoryProjectSeed({ installState, storage, registeredProjects = [], profiles = [], seedCandidates = [] } = {}) {
  return installState?.isFreshInstall === true && registeredProjects.length === 0
    && !storage?.getItem?.("ac.projectSeedDismissed")
    && !profiles.some((p) => p.managed || p.customConfigured) && seedCandidates.length > 0;
}

export function renderHistoryProjectSeedHtml(options = {}) {
  if (!shouldShowHistoryProjectSeed(options)) return "";
  return `<section class="history-project-seed"><strong>添加历史项目</strong>
    <div>${options.seedCandidates.map((project) => `<label><input type="checkbox" data-seed-project value="${escapeHtml(project.path)}" checked />${escapeHtml(project.name)} <small>${escapeHtml(project.path)}</small></label>`).join("")}</div>
    <button type="button" data-seed-add class="btn-primary btn-sm"><span>添加</span> <span data-seed-count>${options.seedCandidates.length}</span> <span>个</span></button>
    <button type="button" data-seed-dismiss class="btn-secondary btn-sm">暂不添加</button><p data-seed-status role="status"></p></section>`;
}

export function renderHomeLaunchHtml({ profiles = [], hostName = "", cwd = "", provider = "", providerLabel = "", profileId = "", model = "", seedHtml = "" } = {}) {
  const usable = profiles.filter((p) => !p.health?.disabled && !p.needsLogin && (p.ready || p.authenticated || p.account?.signedIn || p.keyLast4 || p.online));
  const account = profiles.find((p) => p.provider === provider && p.id === profileId);
  const rawProvider = String(providerLabel || provider || "Codex").trim();
  const displayProvider = ({ codex: "Codex", claude: "Claude", antigravity: "Antigravity", grok: "Grok", zcode: "ZCode" })[rawProvider.toLowerCase()] || rawProvider;
  const rawAccountLabel = String(account?.label || (account?.isLocalDefault ? "本机" : account?.id) || "本机").trim();
  const strippedAccountLabel = rawAccountLabel.replace(new RegExp(`^${displayProvider.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*[·•]\\s*`, "i"), "");
  const accountLabel = strippedAccountLabel || rawAccountLabel;
  const isDuplicateProviderLabel = accountLabel.toLowerCase() === displayProvider.toLowerCase();
  const contextChipHtml = isDuplicateProviderLabel
    ? `${escapeHtml(displayProvider)} ▾`
    : `${escapeHtml(displayProvider)} · <span>${escapeHtml(accountLabel)}</span> ▾`;
  const projectLabel = cwd ? (String(cwd).split(/[\\/]/).filter(Boolean).pop() || cwd) : "选择项目";
  return `<section class="home-launch" aria-label="新会话">
    <section class="home-readiness" aria-label="账号状态"><div><span>${escapeHtml(hostName)}</span> · <span>已就绪账号</span> ${usable.length}</div>
      ${profiles.filter((p) => p.isLocalDefault && p.localDetectionState === "api_missing_key").map((p) => `<p>${MISSING_KEY_HINT}</p><button type="button" data-supplement-key="${escapeHtml(p.id)}" class="btn-secondary btn-xs">补充 Key</button><button type="button" data-read-login-shell="${escapeHtml(p.id)}" class="btn-secondary btn-xs">从登录 Shell 读取一次</button>`).join("")}
      ${usable.map((p) => `<small>${escapeHtml(p.label || p.provider)}</small>`).join("")}
      <button type="button" data-open-engine-connect class="btn-secondary btn-xs">管理账号</button>
    </section>
    <div class="home-project-entry"><strong>项目</strong><button type="button" data-add-project class="btn-secondary btn-sm">＋ 添加项目</button></div>
    <form id="homeLaunchForm"><label for="homeLaunchInput">开始新会话</label>
      <textarea id="homeLaunchInput" rows="2" required placeholder="输入你想让智能体立即开始的任务…"></textarea>
      <div class="home-context-chips"><button type="button" data-home-context>${contextChipHtml}</button><button type="button" data-home-context class="home-extra-context" title="${escapeHtml(cwd || "选择项目")}"><span>${escapeHtml(projectLabel)}</span> ▾</button><button type="button" data-home-context class="home-extra-context"><span>${escapeHtml(model || "选择模型")}</span> ▾</button><button type="submit" class="btn-primary btn-sm">发送</button></div>
      <p id="homeLaunchStatus" role="status" hidden></p>
    </form><div id="homeRepairDock" hidden></div>${seedHtml}
  </section>`;
}

export function renderDirectoryBrowserHtml({ home, currentPath, entries = [], hiddenCount = 0 }, { showHidden = false } = {}) {
  const relative = currentPath.slice(home.length).replace(/^[\\/]+/, "");
  const parts = relative ? relative.split(/[\\/]/) : [];
  const separator = home.includes("\\") ? "\\" : "/";
  let path = home;
  const crumbs = [{ name: "主目录", path: home }, ...parts.map((name) => { path = path.replace(/[\\/]$/, "") + separator + name; return { name, path }; })];
  return `<nav aria-label="目录导航">${crumbs.map((crumb) => `<button type="button" data-browse-directory="${escapeHtml(crumb.path)}">${escapeHtml(crumb.name)}</button>`).join(" / ")}</nav>
    <label><input type="checkbox" data-show-hidden ${showHidden ? "checked" : ""} />显示隐藏目录${hiddenCount ? ` · ${hiddenCount}` : ""}</label>
    <div class="project-directory-list">${entries.map((entry) => `<button type="button" data-browse-directory="${escapeHtml(entry.path)}">${escapeHtml(entry.name)} ${entry.isGit ? '<small>git</small>' : ""} ${entry.registered ? '<small>已添加</small>' : ""}</button>`).join("") || "<p>没有子目录</p>"}</div>
    <button type="button" data-register-project="${escapeHtml(currentPath)}" class="btn-primary btn-sm">添加此目录</button>`;
}
