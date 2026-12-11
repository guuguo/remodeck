import { escapeHtml } from "./markdown.js?v=20261211sidebarc";

function checklist(kind, title, items, selected) {
  return `<fieldset class="mcp-permissions-group" data-mcp-group="${kind}">
    <legend>${title} <span data-mcp-count="${kind}">${items.filter((item) => selected.has(item.path)).length}/${items.length}</span></legend>
    <div class="mcp-permissions-toolbar">
      <input type="search" data-mcp-filter="${kind}" aria-label="搜索${title}" placeholder="搜索名称或路径" />
      <button type="button" class="btn-secondary btn-xs" data-mb-action="mcp-${kind}-all">全选</button>
      <button type="button" class="btn-secondary btn-xs" data-mb-action="mcp-${kind}-none">全不选</button>
    </div>
    <div class="mcp-permissions-list">${items.map((item) => `<label class="mcp-permissions-row" data-mcp-row data-mcp-search="${escapeHtml(`${item.name} ${item.path} ${item.description || ""}`.toLowerCase())}">
      <input type="checkbox" data-mcp-${kind} value="${escapeHtml(item.path)}" ${selected.has(item.path) ? "checked" : ""} />
      <span><strong>${escapeHtml(item.name)}</strong>${item.description ? `<small>${escapeHtml(item.description)}</small>` : ""}<small title="${escapeHtml(item.path)}">${escapeHtml(item.path)}</small></span>
    </label>`).join("") || `<p class="mcp-permissions-empty">暂无可选择的${title}</p>`}</div>
  </fieldset>`;
}

export function renderMcpPermissions(config = {}) {
  const projects = config.projects || [];
  const skills = config.skills || [];
  const projectPaths = new Set(projects.map((project) => project.path));
  const extraRoots = (config.allowedRoots || []).filter((path) => !projectPaths.has(path));
  return `${checklist("projects", "项目", projects, new Set(config.allowedRoots || []))}
    <details class="mcp-manual-roots"><summary>手动添加其他项目目录</summary><textarea id="mcpAllowedRootsInput" rows="2" aria-label="其他授权项目目录" placeholder="每行一个项目绝对路径">${escapeHtml(extraRoots.join("\n"))}</textarea></details>
    ${checklist("skills", "Skill", skills, new Set(config.allowedSkills || []))}
    <label class="mcp-command-option"><input type="checkbox" id="mcpAllowCommandsCheck" ${config.allowCommandExecution ? "checked" : ""} /><span><strong>允许执行命令</strong><small>按当前系统用户权限运行，可修改文件、联网；工作目录选自授权项目，不是沙箱。单次最长 30 秒。</small></span></label>
    <p class="mcp-permissions-note">Skill 授权用于读取指令和参考文件。开启命令权限并保存后，已有连接也可执行命令；关闭后立即停止授权。Gemini 若缓存旧工具列表，请刷新关联应用。</p>`;
}

export function updateMcpSelectionCounts(root) {
  for (const kind of ["projects", "skills"]) {
    const inputs = [...root.querySelectorAll(`[data-mcp-${kind}]`)];
    const count = root.querySelector(`[data-mcp-count="${kind}"]`);
    if (count) count.textContent = `${inputs.filter((input) => input.checked).length}/${inputs.length}`;
  }
}

export function applyMcpSelectionAction(root, action) {
  const match = action.match(/^mcp-(projects|skills)-(all|none)$/);
  if (!match) return false;
  for (const input of root.querySelectorAll(`[data-mcp-${match[1]}]`)) input.checked = match[2] === "all";
  updateMcpSelectionCounts(root);
  return true;
}

export function filterMcpSelections(root, kind, query) {
  const group = root.querySelector(`[data-mcp-group="${kind}"]`);
  for (const row of group?.querySelectorAll("[data-mcp-row]") || []) row.hidden = !row.dataset.mcpSearch.includes(query.trim().toLowerCase());
}

export function collectMcpSelections(root) {
  const checked = (kind) => [...root.querySelectorAll(`[data-mcp-${kind}]:checked`)].map((input) => input.value);
  const extra = String(root.querySelector("#mcpAllowedRootsInput")?.value || "").split(/\r?\n/).map((path) => path.trim()).filter(Boolean);
  return {
    allowedRoots: [...new Set([...checked("projects"), ...extra])],
    allowedSkills: checked("skills"),
    allowCommandExecution: Boolean(root.querySelector("#mcpAllowCommandsCheck")?.checked),
  };
}
