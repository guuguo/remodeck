import { readdir, realpath, stat } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { basename, resolve, dirname, isAbsolute, relative } from "node:path";
import { defaultDataDir, markInstallSeedHandled } from "./instance-identity.mjs";
import { normalizeProjectPath } from "./project-path.mjs";
export { normalizeProjectPath } from "./project-path.mjs";

export function validateProject(rawPath, options = {}) {
  let normalized = { path: "", pathKey: "" };
  try {
    normalized = normalizeProjectPath(rawPath, options);
    if (!normalized.path) return { ok: true, valid: false, exists: false, isDirectory: false, ...normalized, name: "", gitBranch: "", error: "请输入项目目录" };
    let info;
    try { info = statSync(normalized.path); }
    catch (error) { if (error.code !== "ENOENT") throw error; }
    const exists = Boolean(info);
    const isDirectory = Boolean(info?.isDirectory());
    let gitBranch = "";
    if (isDirectory) {
      try {
        let gitDir = resolve(normalized.path, ".git");
        if (statSync(gitDir).isFile()) {
          const pointer = readFileSync(gitDir, "utf8").trim().match(/^gitdir:\s*(.+)$/);
          if (pointer) gitDir = isAbsolute(pointer[1]) ? pointer[1] : resolve(dirname(gitDir), pointer[1]);
        }
        gitBranch = readFileSync(resolve(gitDir, "HEAD"), "utf8").trim().match(/^ref: refs\/heads\/(.+)$/)?.[1] || "";
      } catch { /* An unversioned directory is also a valid project. */ }
    }
    return { ok: true, valid: exists && isDirectory, exists, isDirectory, ...normalized, name: basename(normalized.path) || normalized.path, gitBranch, error: !exists ? "目录不存在" : !isDirectory ? "请选择目录" : null };
  } catch {
    return { ok: true, valid: false, exists: false, isDirectory: false, ...normalized, name: "", gitBranch: "", error: "无法读取该目录，请检查路径或权限" };
  }
}

export function listRegisteredProjects(projectsMeta = {}) {
  return Object.entries(projectsMeta).filter(([, meta]) => meta.registered).map(([path, meta]) => ({
    path: meta.path || path, pathKey: meta.pathKey || normalizeProjectPath(path).pathKey,
    name: meta.name || basename(path), gitBranch: meta.gitBranch || "", registered: true,
  }));
}

const registrations = new Map();
export async function registerProject(rawPath, { threadMetaStore, missionOverviewService, dataDir = defaultDataDir(), ...options } = {}) {
  const checked = validateProject(rawPath, options);
  if (!checked.valid) throw Object.assign(new Error(checked.error), { status: 400, code: "INVALID_PROJECT_PATH" });
  const project = { path: checked.path, pathKey: checked.pathKey, name: checked.name, gitBranch: checked.gitBranch, registered: true };
  // Serialize alias-equivalent registrations; retrying repairs either half after a failed write.
  const key = checked.pathKey;
  const pending = (registrations.get(key) || Promise.resolve()).catch(() => {}).then(async () => {
    const existing = await missionOverviewService.findTopicByProjectPath(project.path);
    await missionOverviewService.upsertTopic({
      ...(existing || {}), id: existing?.id || `project-${createHash("sha256").update(key).digest("hex").slice(0, 32)}`,
      name: existing?.name || project.name, primaryCwd: project.path, registered: true, includeOverview: false,
    });
    await threadMetaStore.setProjectMeta(project.path, project);
    await markInstallSeedHandled(dataDir);
    return { ok: true, project };
  });
  registrations.set(key, pending);
  try { return await pending; }
  finally { if (registrations.get(key) === pending) registrations.delete(key); }
}


export async function listProjectDirectories(rawPath, { homeDir = homedir(), showHidden = false, projectsMeta = {} } = {}) {
  const home = await realpath(homeDir);
  const currentPath = await realpath(normalizeProjectPath(rawPath || home, { homeDir: home }).path);
  const inside = (path) => { const rel = relative(home, path); return !isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${process.platform === "win32" ? "\\" : "/"}`); };
  if (!inside(currentPath)) throw Object.assign(new Error("仅允许浏览用户主目录中的文件夹"), { status: 403 });
  if (!(await stat(currentPath)).isDirectory()) throw Object.assign(new Error("请选择目录"), { status: 400 });
  const registeredKeys = new Set(listRegisteredProjects(projectsMeta).map((item) => item.pathKey));
  const entries = []; let hiddenCount = 0;
  for (const item of await readdir(currentPath, { withFileTypes: true })) {
    if (!item.isDirectory() && !item.isSymbolicLink()) continue;
    let path;
    try { path = await realpath(resolve(currentPath, item.name)); if (!inside(path) || !(await stat(path)).isDirectory()) continue; }
    catch { continue; }
    if (item.name.startsWith(".") && !showHidden) { hiddenCount++; continue; }
    const normalized = normalizeProjectPath(path);
    const isGit = await stat(resolve(path, ".git")).then(() => true, () => false);
    entries.push({ name: item.name, path: normalized.path, pathKey: normalized.pathKey, isGit, registered: registeredKeys.has(normalized.pathKey) });
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));
  return { home, currentPath, parentPath: currentPath === home ? null : dirname(currentPath), entries, hiddenCount };
}

export async function listSeedProjectCandidates(cwds, { registeredProjects = [] } = {}) {
  const registered = new Set(registeredProjects.map((project) => project.pathKey || normalizeProjectPath(project.path).pathKey));
  const candidates = new Map();
  const temporaryRoot = normalizeProjectPath(tmpdir()).path;
  for (const cwd of cwds) {
    if (!cwd) continue;
    const normalized = normalizeProjectPath(cwd);
    if (!await stat(normalized.path).then((info) => info.isDirectory(), () => false)) continue;
    let root = normalized.path;
    let isGit = false;
    for (let dir = root; ; dir = dirname(dir)) {
      if (await stat(resolve(dir, ".git")).then(() => true, () => false)) { root = dir; isGit = true; break; }
      if (dirname(dir) === dir) break;
    }
    // Session scratch directories and home itself are not project suggestions.
    const tempRelative = relative(temporaryRoot, root);
    const isTemporary = !tempRelative || (!isAbsolute(tempRelative) && tempRelative !== ".." && !tempRelative.startsWith(`..${process.platform === "win32" ? "\\" : "/"}`));
    if (!isGit && (isTemporary || root === homedir() || /(?:^|[/\\])(?:tmp|temp|\.cache|\.codex|\.claude)(?:[/\\]|$)/i.test(root))) continue;
    const project = normalizeProjectPath(root);
    if (!registered.has(project.pathKey)) candidates.set(project.pathKey, { ...project, name: basename(project.path), isGit });
  }
  return [...candidates.values()];
}
