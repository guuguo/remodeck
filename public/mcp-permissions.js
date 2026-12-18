import { escapeHtml } from "./markdown.js?v=20261218d";
import { iconSvg } from "./icons.js?v=20261218d";

function checklist(kind, title, items, selected, extra = "") {
  const counts = new Map();
  for (const item of items) counts.set(item.name, (counts.get(item.name) || 0) + 1);
  const sorted = [...items].sort((a, b) => Number(selected.has(b.path)) - Number(selected.has(a.path)));
  const icon = iconSvg(kind === "projects" ? "folder" : "layers", { size: 17 });
  return `<div class="mcp-permissions-group" data-mcp-group="${kind}" id="mcp-${kind}" ${kind === "skills" ? "hidden" : ""}>
    <div class="mcp-chips"></div>
    <div class="mcp-picker">
      ${items.length ? `<div class="mcp-permissions-toolbar">
        <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true"><circle cx="7" cy="7" r="5"/><path d="m11 11 4 4"/></svg>
        <input type="search" data-mcp-filter="${kind}" aria-label="搜索${title}" placeholder="搜索名称或路径" />
        <button type="button" data-mcp-selected aria-pressed="false">只看已选</button>
      </div>` : ""}
      <div class="mcp-permissions-list" role="group" aria-label="${title}">${sorted.map((item) => {
        const path = escapeHtml(item.path);
        const duplicate = counts.get(item.name) > 1;
        const parts = item.path.split("/");
        const parent = parts.at(-2);
        const name = duplicate && parent ? item.name + " · " + parent : item.name;
        const displayPath = duplicate && parent
          ? `${escapeHtml(parts.slice(0, -2).join("/"))}/<b>${escapeHtml(parent)}</b>/<wbr>${escapeHtml(parts.at(-1))}`
          : path;
        return `<label class="mcp-permissions-row" data-mcp-row data-mcp-search="${escapeHtml(`${item.name} ${item.path} ${item.description || ""}`.toLowerCase())}">
          ${icon}
          <span class="mcp-item-copy"><strong>${escapeHtml(item.name)}</strong>
            ${item.description ? `<small title="${escapeHtml(item.description)}">${escapeHtml(item.description)}</small>` : ""}
            <span class="mcp-path" title="${path}">${displayPath}</span>
          </span>
          <input type="checkbox" data-mcp-${kind} value="${path}" ${selected.has(item.path) ? "checked" : ""} data-label="${escapeHtml(name)}" />
        </label>`;
      }).join("")}
      <p class="mcp-permissions-empty" ${items.length ? "hidden" : ""}>${items.length ? "没有匹配项" : "暂无可选择的" + title}</p></div>
      ${items.length ? `<div class="mcp-bulk">
        <span role="status"></span>
        <button type="button" data-mb-action="mcp-${kind}-all">全选</button>
        <button type="button" data-mb-action="mcp-${kind}-none">取消全选</button>
      </div>` : ""}
    </div>
    ${extra}
  </div>`;
}

function toggle(id, checked, title, hint = "") {
  return `<label class="update-toggle-row">
    <input type="checkbox" id="${id}" ${checked ? "checked" : ""} />
    <span class="update-toggle-copy"><strong>${title}</strong>${hint ? `<small>${hint}</small>` : ""}</span>
  </label>`;
}

function address(url, local = false) {
  return `<div class="mcp-address">
    <span>${escapeHtml(url)}</span>
    <button type="button" class="btn-secondary btn-xs" data-mb-action="${local ? "copy-mcp-local-url" : "copy-mcp-url"}" aria-label="复制${local ? "本机" : "远程"} MCP 地址">${iconSvg("clipboard")}复制地址</button>
  </div>`;
}

export function renderMcpPermissions(config = {}, { remote = false, openGroups = new Set(), enabled = config.enabled } = {}) {
  const projects = config.projects || [];
  const skills = config.skills || [];
  const projectPaths = new Set(projects.map((project) => project.path));
  const extraRoots = (config.allowedRoots || []).filter((path) => !projectPaths.has(path));
  const manualRoots = `<details id="mcp-roots" class="mcp-manual-roots" ${openGroups.has("mcp-roots") || extraRoots.length ? "open" : ""}>
    <summary>手动添加其他目录</summary>
    <p>每行一个绝对路径，列表中的批量操作不会更改这里的目录。</p>
    <textarea id="mcpAllowedRootsInput" rows="2" aria-label="其他授权项目目录" placeholder="每行一个项目绝对路径">${escapeHtml(extraRoots.join("\n"))}</textarea>
  </details>`;

  return `<div class="settings-bridge-card-head">
      <strong class="tunnel-card-title">RemoDeck MCP</strong>
      <label class="update-toggle-row mcp-service">
        ${remote ? "" : `<input type="checkbox" aria-label="启用 MCP 服务" id="mcpEnabledCheck" ${config.enabled !== false ? "checked" : ""} />`}
        <span class="mcp-status ${enabled !== false ? "is-on" : ""}">${enabled !== false ? "已启用" : "已停用"}</span>
        <span class="mcp-pending">待保存</span>
      </label>
    </div>
    <div class="mcp-connect">
      <strong>远程 MCP 接入地址</strong>
      ${config.remoteMcpUrl ? `${address(config.remoteMcpUrl)}
        <div class="mcp-guide">
          <strong>ChatGPT</strong><span>插件 → 添加自定义 MCP 服务器</span>
          <strong>Gemini</strong><span>关联应用 → 连接到 MCP 服务器</span>
        </div>
        <p>粘贴地址并选择 OAuth，在已配对的浏览器中授权，无需填写 Token。</p>`
        : "<p>开启远程访问后，这里会显示 ChatGPT 和 Gemini 共用的接入地址。</p>"}
      ${enabled === false ? "<p>服务已停用，请先在本机启用并保存设置。</p>" : ""}
    </div>
    ${remote ? "<p>请在本机控制台管理访问权限、复制凭证或重置 Token。</p>" : `
    <details id="mcp-manual" class="mcp-manual" ${openGroups.has("mcp-manual") ? "open" : ""}>
      <summary>${iconSvg("terminal", { size: 16 })}手动接入与凭证<span>Claude CLI · JSON · Token</span></summary>
      <strong>本机 MCP 地址</strong>
      ${config.localMcpUrl ? address(config.localMcpUrl, true) : ""}
      <div class="mcp-address"><span data-mcp-mask>Bearer ${escapeHtml(config.maskedToken || "••••••••")}</span>
        <button type="button" class="btn-secondary btn-xs" data-mb-action="copy-mcp-token">复制 Token</button>
      </div>
      <p>命令和 JSON 均包含完整 Token，请勿分享。</p>
      <div class="mcp-actions">
        ${config.snippets?.claudeAdd ? '<button type="button" class="btn-secondary btn-xs" data-mb-action="copy-claude-cmd">复制本机 Claude 命令</button>' : ""}
        ${config.snippets?.mcpJson ? `<button type="button" class="btn-secondary btn-xs" data-mb-action="copy-mcp-json">复制${config.remoteMcpUrl ? "远程" : "本机"} JSON</button>` : ""}
      </div>
      ${config.snippets?.mcpJson && !config.token ? `<details id="mcp-preview" ${openGroups.has("mcp-preview") ? "open" : ""}>
        <summary>预览 JSON 配置（已隐藏 Token）</summary>
        <pre>${escapeHtml(config.snippets.mcpJson)}</pre>
      </details>` : ""}
      <div class="mcp-reset">
        <p>重置会撤销全部 MCP 连接，需重新授权。</p>
        <button type="button" class="btn-secondary btn-xs is-danger-outline" data-mb-action="rotate-mcp-token">重置 MCP Token</button>
      </div>
    </details>
    <div class="mcp-options">
      <h5>${iconSvg("shield", { size: 16 })}访问权限</h5>
      ${toggle("mcpWriteMemoryCheck", config.allowMemoryWrite !== false, "写入记忆与任务日志", "仅限 Bearer Token 接入。OAuth 连接无法写入记忆和日志。")}
      ${toggle("mcpReadWorkspaceCheck", config.allowWorkspaceRead, "读取授权项目文件")}
      <div class="mcp-risk">
        <strong>${iconSvg("warning")}高风险权限</strong>
        ${toggle("mcpAllowWriteCheck", config.allowWorkspaceWrite, "编辑授权项目内的文本文件")}
        ${toggle("mcpAllowCommandsCheck", config.allowCommandExecution, "执行命令", "以当前用户身份运行，可联网、修改项目外的文件。单次最长 30 秒。")}
      </div>
    </div>
    <div class="mcp-scopes">
      <h5>授权范围</h5>
      <div class="mcp-segments" role="group" aria-label="选择授权范围">
        <button type="button" data-mcp-panel="projects" aria-controls="mcp-projects" aria-pressed="true">项目 <span data-mcp-count="projects"></span></button>
        <button type="button" data-mcp-panel="skills" aria-controls="mcp-skills" aria-pressed="false">Skill <span data-mcp-count="skills"></span></button>
      </div>
      ${checklist("projects", "项目", projects, new Set(config.allowedRoots || []), manualRoots)}
      ${checklist("skills", "Skill", skills, new Set(config.allowedSkills || []))}
    </div>
    <div class="mcp-save">
      <p role="status"></p>
      <button type="button" class="btn-secondary btn-xs" data-mb-action="undo-mcp" hidden>撤销</button>
      <button type="button" class="btn-primary btn-xs" data-mb-action="save-mcp">保存设置</button>
    </div>`}`;
}

function manualPaths(root) {
  return String(root.querySelector("#mcpAllowedRootsInput")?.value || "").split(/\r?\n/).map((p) => p.trim()).filter(Boolean);
}

function updateScope(root, kind, paths) {
  const group = root.querySelector(`[data-mcp-group="${kind}"]`);
  const catalog = new Map([...group.querySelectorAll("input[type=checkbox]")].map((input) => [input.value, input.dataset.label]));
  root.querySelector(`[data-mcp-count="${kind}"]`).textContent = `已选 ${paths.length}`;
  group.querySelector(".mcp-chips").innerHTML = paths.map((path) => {
    const label = catalog.get(path) || "手动 · " + path;
    return `<button type="button" data-mcp-remove="${escapeHtml(path)}" title="${escapeHtml(path)}" aria-label="移除 ${escapeHtml(path)}"><span>${escapeHtml(label)}</span>${iconSvg("close", { size: 12 })}</button>`;
  }).join("") || `<p>${kind === "projects" ? "尚未选择项目" : "尚未选择 Skill"}</p>`;
  const search = group.querySelector("input[type=search]");
  if (search) filterMcpSelections(root, kind, search.value);
}

export function updateMcpDraft(root, saved) {
  const draft = collectMcpSelections(root);
  updateScope(root, "projects", draft.allowedRoots);
  updateScope(root, "skills", draft.allowedSkills);
  const changes = [];
  for (const [key, title] of [["allowedRoots", "项目"], ["allowedSkills", "Skill"]]) {
    const before = new Set(saved[key]);
    const after = new Set(draft[key]);
    const added = [...after].filter((path) => !before.has(path)).length;
    const removed = [...before].filter((path) => !after.has(path)).length;
    if (added || removed) changes.push(title + (added ? " +" + added : "") + (removed ? " −" + removed : ""));
  }
  const switches = [
    ["mcpEnabledCheck", saved.enabled !== false], ["mcpWriteMemoryCheck", saved.allowMemoryWrite !== false],
    ["mcpReadWorkspaceCheck", saved.allowWorkspaceRead], ["mcpAllowWriteCheck", saved.allowWorkspaceWrite],
    ["mcpAllowCommandsCheck", saved.allowCommandExecution],
  ];
  const changed = switches.filter(([id, value]) => root.querySelector("#" + id).checked !== Boolean(value)).length;
  if (changed) changes.push(`${changed} 个开关`);
  const needsProject = !draft.allowedRoots.length && (draft.allowWorkspaceWrite || draft.allowCommandExecution);
  const bar = root.querySelector(".mcp-save");
  bar.querySelector("p").textContent = needsProject ? "请至少选择一个项目" : changes.length ? "未保存 · " + changes.join("，") : "保存后，已有连接同步生效";
  bar.querySelector('[data-mb-action="undo-mcp"]').hidden = !changes.length;
  bar.querySelector('[data-mb-action="save-mcp"]').disabled = !changes.length || needsProject;
}

export function handleMcpPicker(root, button) {
  const panel = button.dataset.mcpPanel;
  if (panel) {
    for (const tab of root.querySelectorAll("[data-mcp-panel]")) tab.setAttribute("aria-pressed", String(tab === button));
    for (const group of root.querySelectorAll("[data-mcp-group]")) group.hidden = group.dataset.mcpGroup !== panel;
    return;
  }
  const group = button.closest("[data-mcp-group]");
  if (button.hasAttribute("data-mcp-selected")) {
    button.setAttribute("aria-pressed", String(button.getAttribute("aria-pressed") !== "true"));
    filterMcpSelections(root, group.dataset.mcpGroup, group.querySelector("input[type=search]").value);
    return;
  }
  const path = button.dataset.mcpRemove;
  const item = [...group.querySelectorAll("input[type=checkbox]")].find((input) => input.value === path);
  if (item) item.checked = false;
  if (group.dataset.mcpGroup === "projects") root.querySelector("#mcpAllowedRootsInput").value = manualPaths(root).filter((p) => p !== path).join("\n");
}

export function applyMcpSelectionAction(root, action) {
  const match = action.match(/^mcp-(projects|skills)-(all|none)$/);
  if (!match) return false;
  for (const input of root.querySelectorAll(`[data-mcp-${match[1]}]`)) {
    if (!input.closest("[data-mcp-row]").hidden) input.checked = match[2] === "all";
  }
  return true;
}

export function filterMcpSelections(root, kind, query) {
  const group = root.querySelector(`[data-mcp-group="${kind}"]`);
  const term = query.trim().toLowerCase();
  const only = group.querySelector("[data-mcp-selected]").getAttribute("aria-pressed") === "true";
  const rows = group.querySelectorAll("[data-mcp-row]");
  let visible = 0, checked = 0;
  for (const row of rows) {
    const picked = row.querySelector("input").checked;
    row.hidden = !row.dataset.mcpSearch.includes(term) || (only && !picked);
    if (!row.hidden) {
      visible++;
      if (picked) checked++;
    }
  }
  group.querySelector(".mcp-permissions-empty").hidden = visible > 0;
  const bulk = group.querySelector(".mcp-bulk");
  bulk.querySelector("span").textContent = term || only ? `匹配 ${visible} 项` : `共 ${visible} 项`;
  const [all, none] = bulk.querySelectorAll("button");
  all.textContent = term || only ? "全选匹配项" : "全选";
  none.textContent = term || only ? "取消匹配项" : "取消全选";
  all.disabled = visible === checked;
  none.disabled = checked === 0;
}

export function collectMcpSelections(root) {
  const checked = (kind) => [...root.querySelectorAll(`[data-mcp-${kind}]:checked`)].map((input) => input.value);
  const extra = manualPaths(root);
  return {
    allowedRoots: [...new Set([...checked("projects"), ...extra])],
    allowedSkills: checked("skills"),
    allowWorkspaceWrite: Boolean(root.querySelector("#mcpAllowWriteCheck")?.checked),
    allowCommandExecution: Boolean(root.querySelector("#mcpAllowCommandsCheck")?.checked),
  };
}
