import { redactDynamicSecretsText } from "./secret-redactor.mjs";
import { createHash } from "node:crypto";
import { readdir, readFile, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isLooseTaskCwd } from "./task-placement.mjs";
import { normalizeProjectPath } from "./project-path.mjs";
import { listWorkspaceFiles, readWorkspaceFile } from "./readonly-workspace.mjs";

const bundledSkills = fileURLToPath(new URL("../skills/", import.meta.url));
const entries = (path) => readdir(path, { withFileTypes: true }).catch(() => []);
const skillId = (path) => createHash("sha256").update(path).digest("hex").slice(0, 24);

async function skillInfo(directory) {
  try {
    const path = await realpath(directory);
    const file = resolve(path, "SKILL.md");
    if ((await stat(file)).size > 512 * 1024) return null;
    const text = await readFile(file, "utf8");
    const header = text.match(/^---\r?\n([\s\S]*?)\r?\n---/)?.[1] || "";
    const field = (name) => (header.match(new RegExp(`^${name}:\\s*(.+)$`, "m"))?.[1] || "").replace(/^["']|["']$/g, "").slice(0, 800);
    return { id: skillId(path), name: redactDynamicSecretsText(field("name") || basename(path)), description: redactDynamicSecretsText(field("description")), path };
  } catch { return null; }
}

export async function listMcpSkillCatalog({ homeDir = homedir(), env = process.env } = {}) {
  const codex = env.CODEX_HOME || resolve(homeDir, ".codex");
  const claude = env.CLAUDE_CONFIG_DIR || resolve(homeDir, ".claude");
  const roots = [bundledSkills, resolve(homeDir, ".agents/skills"), resolve(codex, "skills"), resolve(claude, "skills"),
    resolve(homeDir, ".gemini/skills"), resolve(homeDir, ".gemini/antigravity/skills")];
  const found = new Map();
  const visited = new Set();
  async function visit(root, depth = 0) {
    const canonical = await realpath(root).catch(() => "");
    if (!canonical || visited.has(canonical)) return;
    visited.add(canonical);
    const info = await skillInfo(canonical);
    if (info) { found.set(info.path, info); return; }
    if (depth >= 2) return;
    for (const entry of await entries(root)) {
      if ((entry.isDirectory() || entry.isSymbolicLink()) && ![".git", "node_modules", "local-source"].includes(entry.name)) await visit(resolve(root, entry.name), depth + 1);
    }
  }
  for (const root of roots) await visit(root);
  // Plugin skills use a separate, versioned cache; inspect only each plugin's latest skills directory.
  const cache = resolve(codex, "plugins/cache");
  for (const provider of await entries(cache)) {
    for (const plugin of await entries(resolve(cache, provider.name))) {
      const pluginPath = resolve(cache, provider.name, plugin.name);
      const versions = (await entries(pluginPath)).filter((item) => item.isDirectory()).sort((a, b) => b.name.localeCompare(a.name, undefined, { numeric: true }));
      if (versions[0]) await visit(resolve(pluginPath, versions[0].name, "skills"));
    }
  }
  return [...found.values()].sort((a, b) => a.name.localeCompare(b.name) || a.path.localeCompare(b.path));
}

export async function listAllowedMcpSkills(config) {
  const result = [];
  for (const path of config.allowedSkills || []) {
    const info = await skillInfo(path);
    if (info && !result.some((item) => item.id === info.id)) result.push(info);
  }
  return result;
}

export async function readMcpSkill(config, { skillId: id, path = "SKILL.md", startLine = 1, endLine = 200 } = {}) {
  const skill = (await listAllowedMcpSkills(config)).find((item) => item.id === id);
  if (!skill) throw new Error("该技能尚未授权或已被移除，请在本机 MCP 设置中勾选。");
  const file = await readWorkspaceFile(skill.path, path, { startLine, endLine });
  const references = path === "SKILL.md" ? (await listWorkspaceFiles(skill.path, { maxEntries: 120 })).files : undefined;
  return { skillId: skill.id, name: skill.name, ...file, ...(references ? { files: references } : {}) };
}

export async function listMcpProjects({ registered = [], threads = [], allowedRoots = [] } = {}) {
  const projects = new Map();
  for (const item of [...registered, ...allowedRoots.map((path) => ({ path })), ...threads.filter((thread) => !isLooseTaskCwd(thread.cwd)).map((thread) => ({ path: thread.cwd }))]) {
    if (!item.path) continue;
    const normalized = normalizeProjectPath(item.path);
    if (!(await stat(normalized.path).catch(() => null))?.isDirectory()) continue;
    if (!projects.has(normalized.pathKey)) projects.set(normalized.pathKey, { path: normalized.path, name: item.name || basename(normalized.path) });
  }
  return [...projects.values()].sort((a, b) => a.name.localeCompare(b.name));
}
