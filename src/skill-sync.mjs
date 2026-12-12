import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { cp, lstat, mkdir, readFile, readlink, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  execFileCrossPlatform,
  normalizePlatform,
  pathModuleForPlatform,
  resolveExecutableCrossPlatform,
  resolveUserHome,
} from "./platform.mjs";

export const SKILL_NAME = "remodeck-memory";
export const COMPUTER_USE_SKILL_NAME = "remodeck-computer-use";
export const USAGE_SKILL_NAME = "remodeck-usage";
export const MODEL_DISPATCH_SKILL_NAME = "remodeck-model-dispatch";
export const VISUAL_STAGE_SKILL_NAME = "remodeck-visual-stage";
export const BUILTIN_SKILLS = Object.freeze([
  SKILL_NAME,
  COMPUTER_USE_SKILL_NAME,
  USAGE_SKILL_NAME,
  MODEL_DISPATCH_SKILL_NAME,
  VISUAL_STAGE_SKILL_NAME,
]);
export const MANAGED_MARKER = ".remodeck-managed";
export const SKILL_CLIENTS = Object.freeze(["claude", "codex", "antigravity"]);

const __dirname = dirname(fileURLToPath(import.meta.url));
export const DEFAULT_SKILL_SOURCE_DIR = resolve(__dirname, "..", "skills", SKILL_NAME);

export function skillSourceDir(skillName = SKILL_NAME) {
  const clean = String(skillName || SKILL_NAME).trim() || SKILL_NAME;
  if (!BUILTIN_SKILLS.includes(clean)) {
    throw Object.assign(new Error(`未知的内置技能：${clean}`), { status: 400 });
  }
  return resolve(__dirname, "..", "skills", clean);
}

const SKILL_NAME_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/i;

function assertValidSkillName(skillName) {
  const clean = String(skillName || "").trim();
  if (!SKILL_NAME_RE.test(clean)) {
    throw Object.assign(new Error(`非法技能名称：${skillName}`), { status: 400 });
  }
  return clean;
}

function clientSkillsRoot(home, client) {
  if (client === "claude") return resolve(home, ".claude", "skills");
  if (client === "codex") return resolve(home, ".codex", "skills");
  if (client === "antigravity") return resolve(home, ".gemini", "antigravity", "skills");
  throw Object.assign(new Error(`未知客户端：${client}`), { status: 400 });
}

export function skillTargetPaths({ homeDir = os.homedir(), skillName = SKILL_NAME } = {}) {
  const home = resolve(homeDir || os.homedir());
  const cleanName = assertValidSkillName(skillName);
  return {
    claude: join(clientSkillsRoot(home, "claude"), cleanName),
    codex: join(clientSkillsRoot(home, "codex"), cleanName),
    antigravity: join(clientSkillsRoot(home, "antigravity"), cleanName),
  };
}

function sha256(text) {
  return createHash("sha256").update(String(text || ""), "utf8").digest("hex");
}

async function readIfFile(filePath) {
  try {
    return await readFile(filePath, "utf8");
  } catch {
    return null;
  }
}

async function inspectTarget(client, targetPath, sourceDir, sourceHash) {
  const parentExists = await lstat(dirname(targetPath)).then((st) => st.isDirectory()).catch(() => false);
  const st = await lstat(targetPath).catch(() => null);
  if (!st) {
    return {
      client,
      path: targetPath,
      parentExists,
      installed: false,
      managed: false,
      upToDate: false,
      conflict: false,
      mode: "none",
    };
  }
  const absSource = resolve(sourceDir);
  if (st.isSymbolicLink()) {
    const rawLink = await readlink(targetPath).catch(() => "");
    const resolvedLink = rawLink ? resolve(dirname(targetPath), rawLink) : "";
    const isSameSource = resolvedLink === absSource;
    return {
      client,
      path: targetPath,
      parentExists,
      installed: true,
      managed: isSameSource,
      upToDate: isSameSource,
      conflict: !isSameSource,
      mode: "symlink",
    };
  }
  if (st.isDirectory()) {
    const marker = await readIfFile(join(targetPath, MANAGED_MARKER));
    const managed = marker !== null;
    const targetSkill = await readIfFile(join(targetPath, "SKILL.md"));
    const upToDate = Boolean(managed && sourceHash && targetSkill !== null && sha256(targetSkill) === sourceHash);
    return {
      client,
      path: targetPath,
      parentExists,
      installed: true,
      managed,
      upToDate,
      conflict: !managed,
      mode: "copy",
    };
  }
  return {
    client,
    path: targetPath,
    parentExists,
    installed: true,
    managed: false,
    upToDate: false,
    conflict: true,
    mode: "file",
  };
}

function resolveClientsList(clients) {
  if (!clients || !clients.length) return [...SKILL_CLIENTS];
  const requested = (Array.isArray(clients) ? clients : String(clients).split(","))
    .map((c) => String(c || "").trim().toLowerCase())
    .filter(Boolean);
  const invalid = requested.filter((c) => !SKILL_CLIENTS.includes(c));
  if (invalid.length) {
    throw Object.assign(new Error(`未知客户端：${invalid.join(", ")}（支持 claude / codex / antigravity）`), { status: 400 });
  }
  return [...new Set(requested)];
}

export async function getSkillSyncStatus({
  homeDir = os.homedir(),
  skillName = SKILL_NAME,
  sourceDir = "",
  clients = SKILL_CLIENTS,
} = {}) {
  const resolvedName = String(skillName || SKILL_NAME).trim() || SKILL_NAME;
  const absSource = resolve(sourceDir || skillSourceDir(resolvedName));
  const sourceSkill = await readIfFile(join(absSource, "SKILL.md"));
  const sourceExists = sourceSkill !== null;
  const sourceHash = sourceExists ? sha256(sourceSkill) : "";
  const paths = skillTargetPaths({ homeDir, skillName: resolvedName });
  const selected = resolveClientsList(clients);
  const targets = [];
  for (const client of selected) {
    targets.push(await inspectTarget(client, paths[client], absSource, sourceHash));
  }
  return {
    skillName: resolvedName,
    sourceDir: absSource,
    sourceExists,
    targets,
  };
}

export async function installSkill({
  clients = SKILL_CLIENTS,
  homeDir = os.homedir(),
  skillName = SKILL_NAME,
  sourceDir = "",
  force = false,
  preferCopy = process.platform === "win32",
} = {}) {
  const resolvedName = String(skillName || SKILL_NAME).trim() || SKILL_NAME;
  const absSource = resolve(sourceDir || skillSourceDir(resolvedName));
  const sourceSkill = await readIfFile(join(absSource, "SKILL.md"));
  if (sourceSkill === null) {
    throw Object.assign(new Error(`技能源目录缺少 SKILL.md：${absSource}`), { status: 404 });
  }
  const sourceHash = sha256(sourceSkill);
  const paths = skillTargetPaths({ homeDir, skillName: resolvedName });
  const selected = resolveClientsList(clients);
  const results = [];

  for (const client of selected) {
    const targetPath = paths[client];
    const info = await inspectTarget(client, targetPath, absSource, sourceHash);
    if (info.installed && info.upToDate) {
      results.push({ client, skillName: resolvedName, path: targetPath, action: "up_to_date" });
      continue;
    }
    if (info.installed && !info.managed && !force) {
      results.push({
        client,
        skillName: resolvedName,
        path: targetPath,
        action: "skipped_unmanaged",
        reason: "已存在非 RemoDeck 管理的同名技能，跳过覆盖",
      });
      continue;
    }

    const home = resolve(homeDir || os.homedir());
    const expectedRoot = clientSkillsRoot(home, client);
    await mkdir(dirname(targetPath), { recursive: true });
    if (info.installed) {
      if (dirname(resolve(targetPath)) !== expectedRoot) {
        throw Object.assign(new Error(`拒绝删除越界技能目录：${targetPath}`), { status: 400 });
      }
      await rm(targetPath, { recursive: true, force: true });
    }

    let mode = "symlink";
    if (!preferCopy) {
      try {
        await symlink(absSource, targetPath, "dir");
      } catch {
        mode = "copy";
      }
    } else {
      mode = "copy";
    }
    if (mode === "copy") {
      await cp(absSource, targetPath, { recursive: true });
      await writeFile(
        join(targetPath, MANAGED_MARKER),
        `${JSON.stringify({ managedBy: "remodeck", skillName: resolvedName, sourceDir: absSource, installedAt: new Date().toISOString() }, null, 2)}\n`,
      );
    }
    results.push({ client, skillName: resolvedName, path: targetPath, action: info.installed ? "updated" : "installed", mode });
  }

  return {
    skillName: resolvedName,
    sourceDir: absSource,
    results,
    status: await getSkillSyncStatus({ homeDir, skillName: resolvedName, sourceDir: absSource }),
  };
}

export async function uninstallSkill({
  clients = SKILL_CLIENTS,
  homeDir = os.homedir(),
  skillName = SKILL_NAME,
  sourceDir = "",
} = {}) {
  const resolvedName = String(skillName || SKILL_NAME).trim() || SKILL_NAME;
  const absSource = resolve(sourceDir || skillSourceDir(resolvedName));
  const paths = skillTargetPaths({ homeDir, skillName: resolvedName });
  const selected = resolveClientsList(clients);
  const results = [];

  for (const client of selected) {
    const targetPath = paths[client];
    const info = await inspectTarget(client, targetPath, absSource, "");
    if (!info.installed) {
      results.push({ client, skillName: resolvedName, path: targetPath, action: "not_installed" });
      continue;
    }
    if (!info.managed) {
      results.push({ client, skillName: resolvedName, path: targetPath, action: "skipped_unmanaged" });
      continue;
    }
    const home = resolve(homeDir || os.homedir());
    const expectedRoot = clientSkillsRoot(home, client);
    if (dirname(resolve(targetPath)) !== expectedRoot) {
      throw Object.assign(new Error(`拒绝删除越界技能目录：${targetPath}`), { status: 400 });
    }
    await rm(targetPath, { recursive: true, force: true });
    results.push({ client, skillName: resolvedName, path: targetPath, action: "removed" });
  }

  return {
    skillName: resolvedName,
    sourceDir: absSource,
    results,
    status: await getSkillSyncStatus({ homeDir, skillName: resolvedName, sourceDir: absSource }),
  };
}

export async function getAllSkillsSyncStatus({
  homeDir = os.homedir(),
  clients = SKILL_CLIENTS,
} = {}) {
  const skills = [];
  for (const skillName of BUILTIN_SKILLS) {
    skills.push(await getSkillSyncStatus({ homeDir, skillName, clients }));
  }
  return { skills };
}

export async function installAllSkills({
  clients = SKILL_CLIENTS,
  homeDir = os.homedir(),
  force = false,
  preferCopy = process.platform === "win32",
} = {}) {
  const results = [];
  const skills = [];
  for (const skillName of BUILTIN_SKILLS) {
    const res = await installSkill({ clients, homeDir, skillName, force, preferCopy });
    results.push(...res.results);
    skills.push(res.status);
  }
  return { results, skills };
}

export async function uninstallAllSkills({
  clients = SKILL_CLIENTS,
  homeDir = os.homedir(),
} = {}) {
  const results = [];
  const skills = [];
  for (const skillName of BUILTIN_SKILLS) {
    const res = await uninstallSkill({ clients, homeDir, skillName });
    results.push(...res.results);
    skills.push(res.status);
  }
  return { results, skills };
}

const ALLOWED_CUA_CONNECT_CLIENTS = new Set(["claude", "codex", "cursor", "droid"]);

function cuaDriverCandidates({ env = process.env, platform = process.platform, homeDir = "" } = {}) {
  const norm = normalizePlatform(platform);
  const p = pathModuleForPlatform(norm);
  const home = String(homeDir || "").trim() || resolveUserHome(env, norm);
  const customDir = String(env?.CUA_DRIVER_RS_INSTALL_DIR || env?.CUA_DRIVER_BIN_DIR || "").trim();
  if (norm === "win32") {
    const localAppData = String(env?.LOCALAPPDATA || "").trim() || p.join(home, "AppData", "Local");
    return [
      ...(customDir ? [p.join(customDir, "cua-driver.exe")] : []),
      p.join(localAppData, "Programs", "Cua", "cua-driver", "bin", "cua-driver.exe"),
      p.join(home, ".local", "bin", "cua-driver.exe"),
      p.join(home, ".cua-driver", "packages", "current", "cua-driver.exe"),
    ];
  }
  return [
    ...(customDir ? [p.join(customDir, "cua-driver")] : []),
    p.join(home, ".local", "bin", "cua-driver"),
    "/opt/homebrew/bin/cua-driver",
    "/usr/local/bin/cua-driver",
    p.join(home, ".cua-driver", "packages", "current", "cua-driver"),
  ];
}

function cuaDriverInstallCommand(platform = process.platform) {
  return normalizePlatform(platform) === "win32"
    ? "irm https://cua.ai/driver/install.ps1 | iex"
    : '/bin/bash -c "$(curl -fsSL https://cua.ai/driver/install.sh)"';
}

function readJsonSafe(filePath) {
  try {
    return JSON.parse(readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}

function readTextSafe(filePath) {
  try {
    return readFileSync(filePath, "utf8");
  } catch {
    return "";
  }
}

function quoteCommandBin(executable = "") {
  const clean = String(executable || "").trim();
  if (!clean) return "cua-driver";
  if (!/[\s"$`\\]/.test(clean)) return clean;
  const escaped = clean.replace(/[\\"$`]/g, "\\$&");
  return `"${escaped}"`;
}

function tryParseJson(raw = "") {
  const text = String(raw || "").trim();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

async function runExecCapture(runner, cmd, args, opts) {
  try {
    const res = await runner(cmd, args, opts);
    return {
      ok: true,
      code: 0,
      stdout: String(res?.stdout || ""),
      stderr: String(res?.stderr || ""),
      message: "",
    };
  } catch (err) {
    return {
      ok: false,
      code: err?.code ?? 1,
      stdout: String(err?.stdout || ""),
      stderr: String(err?.stderr || ""),
      message: String(err?.message || err || ""),
    };
  }
}

export function inspectComputerUseMcpClients({
  homeDir = "",
  env = process.env,
  platform = process.platform,
} = {}) {
  const norm = normalizePlatform(platform);
  const p = pathModuleForPlatform(norm);
  const home = String(homeDir || "").trim() || resolveUserHome(env, norm, os.homedir());
  if (!home) {
    return { claude: false, codex: false, antigravity: false, gemini: false };
  }
  const claudeJson = readJsonSafe(p.join(home, ".claude.json"));
  const codexToml = readTextSafe(p.join(home, ".codex", "config.toml"));
  const agyJson = readJsonSafe(p.join(home, ".gemini", "antigravity", "mcp_config.json"));
  const geminiJson = readJsonSafe(p.join(home, ".gemini", "settings.json"));

  return {
    claude: Boolean(claudeJson?.mcpServers?.["cua-driver"] || claudeJson?.mcpServers?.["cua-computer-use"]),
    codex: /^\s*\[\s*mcp_servers\.(?:"cua-driver"|'cua-driver'|cua-driver)(?:\.|\s*\])/m.test(codexToml),
    antigravity: Boolean(agyJson?.mcpServers?.["cua-driver"]),
    gemini: Boolean(geminiJson?.mcpServers?.["cua-driver"]),
  };
}

function agentDesktopCandidates({ env = process.env, platform = process.platform, homeDir = "" } = {}) {
  const norm = normalizePlatform(platform);
  const p = pathModuleForPlatform(norm);
  const home = String(homeDir || "").trim() || resolveUserHome(env, norm);
  if (norm === "win32") {
    const appData = String(env?.APPDATA || "").trim() || p.join(home, "AppData", "Roaming");
    return [
      p.join(appData, "npm", "agent-desktop.cmd"),
      p.join(home, ".local", "bin", "agent-desktop.exe"),
    ];
  }
  return [
    p.join(home, ".local", "bin", "agent-desktop"),
    "/opt/homebrew/bin/agent-desktop",
    "/usr/local/bin/agent-desktop",
  ];
}

export function inspectComputerUseRuntime({
  env = process.env,
  platform = process.platform,
  homeDir = "",
  resolveExecutableImpl = resolveExecutableCrossPlatform,
} = {}) {
  const norm = normalizePlatform(platform);
  const cuaExecutable = resolveExecutableImpl({
    envVar: "CUA_DRIVER_BIN",
    binaryName: "cua-driver",
    candidates: cuaDriverCandidates({ env, platform: norm, homeDir }),
    env,
    platform: norm,
    strictExplicit: true,
  }) || "";
  const agentDesktopExecutable = resolveExecutableImpl({
    envVar: "AGENT_DESKTOP_BIN",
    binaryName: "agent-desktop",
    candidates: agentDesktopCandidates({ env, platform: norm, homeDir }),
    env,
    platform: norm,
    strictExplicit: true,
  }) || "";

  const activeTool = cuaExecutable ? "cua-driver" : (agentDesktopExecutable ? "agent-desktop" : "cua-driver");
  const activeExecutable = cuaExecutable || agentDesktopExecutable || "";
  const mcpConfigured = inspectComputerUseMcpClients({ homeDir, env, platform: norm });
  const cmdBin = quoteCommandBin(cuaExecutable);
  const cuaInstallCmd = cuaDriverInstallCommand(norm);

  return {
    tool: activeTool,
    preferredTool: "cua-driver",
    installed: Boolean(cuaExecutable || agentDesktopExecutable),
    executable: activeExecutable,
    installCommand: cuaInstallCmd,
    brewCommand: "",
    mcpConfigured,
    mcpCommands: {
      claude: `claude mcp add --transport stdio cua-driver -- ${cmdBin} mcp`,
      codex: `codex mcp add cua-driver -- ${cmdBin} mcp`,
      connect: `${cmdBin} connect`,
      doctor: `${cmdBin} doctor`,
      permissions: norm === "darwin" ? `${cmdBin} permissions grant` : "",
    },
    runtimes: {
      cuaDriver: {
        tool: "cua-driver",
        installed: Boolean(cuaExecutable),
        executable: cuaExecutable,
        installCommand: cuaInstallCmd,
      },
      agentDesktop: {
        tool: "agent-desktop",
        installed: Boolean(agentDesktopExecutable),
        executable: agentDesktopExecutable,
        installCommand: "npm install -g agent-desktop",
        brewCommand: norm === "darwin" ? "brew install agent-desktop" : "",
      },
    },
  };
}

export async function installComputerUseRuntime({
  tool = "cua-driver",
  env = process.env,
  platform = process.platform,
  homeDir = "",
  execImpl = null,
  resolveExecutableImpl = resolveExecutableCrossPlatform,
} = {}) {
  const requestedTool = String(tool || "cua-driver").trim().toLowerCase() === "agent-desktop"
    ? "agent-desktop"
    : "cua-driver";
  const norm = normalizePlatform(platform);
  const existing = inspectComputerUseRuntime({ env, platform: norm, homeDir, resolveExecutableImpl });
  const runner = typeof execImpl === "function"
    ? execImpl
    : (cmd, args, opts) => execFileCrossPlatform(cmd, args, opts, { platform: norm });

  if (requestedTool === "cua-driver") {
    if (existing.runtimes.cuaDriver.installed) {
      return {
        ok: true,
        alreadyInstalled: true,
        tool: "cua-driver",
        runtime: existing,
        message: "cua-driver 已就绪",
      };
    }
    const installEnv = {
      ...env,
      CUA_DRIVER_NO_CONNECT: "1",
      CUA_DRIVER_NO_TEST: "1",
    };
    try {
      if (norm === "win32") {
        await runner(
          "powershell.exe",
          [
            "-NoProfile",
            "-ExecutionPolicy",
            "Bypass",
            "-Command",
            "$env:CUA_DRIVER_NO_CONNECT='1'; $env:CUA_DRIVER_NO_TEST='1'; irm https://cua.ai/driver/install.ps1 | iex",
          ],
          { env: installEnv, timeout: 180_000, windowsHide: true, shell: false },
        );
      } else {
        await runner(
          "/bin/bash",
          [
            "-c",
            'set -euo pipefail; script="$(curl -fsSL https://cua.ai/driver/install.sh)"; /bin/bash -s -- --no-connect --no-test <<< "$script"',
          ],
          { env: installEnv, timeout: 180_000, windowsHide: true, shell: false },
        );
      }
      const runtime = inspectComputerUseRuntime({ env, platform: norm, homeDir, resolveExecutableImpl });
      const ok = runtime.runtimes.cuaDriver.installed;
      return {
        ok,
        alreadyInstalled: false,
        tool: "cua-driver",
        runtime,
        message: ok
          ? "cua-driver 安装完成"
          : `已执行安装，但未在 PATH 中检测到 cua-driver，请执行 ${cuaDriverInstallCommand(norm)}`,
        nextStep: norm === "darwin" ? "如尚未授权辅助功能/录屏权限，请执行 cua-driver permissions grant" : "",
      };
    } catch (err) {
      return {
        ok: false,
        alreadyInstalled: false,
        tool: "cua-driver",
        runtime: inspectComputerUseRuntime({ env, platform: norm, homeDir, resolveExecutableImpl }),
        message: String(err?.stderr || err?.message || err || "安装 cua-driver 失败").trim().slice(0, 300),
      };
    }
  }

  if (existing.runtimes.agentDesktop.installed) {
    return {
      ok: true,
      alreadyInstalled: true,
      tool: "agent-desktop",
      runtime: existing,
      message: "agent-desktop 已就绪",
    };
  }
  const npmBin = resolveExecutableImpl({
    binaryName: "npm",
    env,
    platform: norm,
  }) || (norm === "win32" ? "npm.cmd" : "npm");

  try {
    await runner(
      npmBin,
      ["install", "-g", "agent-desktop", "--no-audit", "--no-fund"],
      { env, timeout: 180_000, windowsHide: true, shell: false },
    );
    const runtime = inspectComputerUseRuntime({ env, platform: norm, homeDir, resolveExecutableImpl });
    const ok = runtime.runtimes.agentDesktop.installed;
    return {
      ok,
      alreadyInstalled: false,
      tool: "agent-desktop",
      runtime,
      message: ok
        ? "agent-desktop 安装完成"
        : "已执行安装，但未在 PATH 中检测到 agent-desktop，请执行 npm install -g agent-desktop",
    };
  } catch (err) {
    return {
      ok: false,
      alreadyInstalled: false,
      tool: "agent-desktop",
      runtime: inspectComputerUseRuntime({ env, platform: norm, homeDir, resolveExecutableImpl }),
      message: String(err?.stderr || err?.message || err || "安装 agent-desktop 失败").trim().slice(0, 300),
    };
  }
}

function parseMacPermissionsStatus(permJson, runOk = true) {
  if (!permJson || typeof permJson !== "object") {
    return {
      accessibility: null,
      screenRecording: null,
      unknown: true,
      ready: false,
      missing: ["accessibility", "screen_recording"],
    };
  }
  const ax = typeof permJson.accessibility === "boolean"
    ? permJson.accessibility
    : (typeof permJson.accessibilityGranted === "boolean"
      ? permJson.accessibilityGranted
      : (permJson.accessibility && typeof permJson.accessibility === "object" && typeof permJson.accessibility.granted === "boolean"
        ? permJson.accessibility.granted
        : null));
  const srRaw = permJson.screen_recording ?? permJson.screenRecording;
  const sr = typeof srRaw === "boolean"
    ? srRaw
    : (typeof permJson.screenRecordingGranted === "boolean"
      ? permJson.screenRecordingGranted
      : (srRaw && typeof srRaw === "object" && typeof srRaw.granted === "boolean"
        ? srRaw.granted
        : null));
  const explicitFail = permJson.ok === false || permJson.granted === false || permJson.ready === false || !runOk;
  const unknown = permJson.status === "unknown" || (ax === null && sr === null);
  const ready = !explicitFail && !unknown && ax === true && sr === true;
  const missing = [];
  if (ax !== true) missing.push("accessibility");
  if (sr !== true) missing.push("screen_recording");
  return {
    accessibility: ax,
    screenRecording: sr,
    unknown,
    ready,
    missing,
  };
}

export async function diagnoseComputerUseRuntime({
  env = process.env,
  platform = process.platform,
  homeDir = "",
  execImpl = null,
  resolveExecutableImpl = resolveExecutableCrossPlatform,
} = {}) {
  const norm = normalizePlatform(platform);
  const runtime = inspectComputerUseRuntime({ env, platform: norm, homeDir, resolveExecutableImpl });
  const runner = typeof execImpl === "function"
    ? execImpl
    : (cmd, args, opts) => execFileCrossPlatform(cmd, args, opts, { platform: norm });

  if (runtime.runtimes.cuaDriver.installed) {
    const cuaExec = runtime.runtimes.cuaDriver.executable;
    const doctorRun = await runExecCapture(runner, cuaExec, ["doctor", "--json"], {
      env,
      timeout: 15_000,
      windowsHide: true,
      shell: false,
    });
    const doctorJson = tryParseJson(doctorRun.stdout);
    const probes = Array.isArray(doctorJson?.probes) ? doctorJson.probes : [];
    const errProbes = probes.filter((p) => String(p?.status || "").toLowerCase() === "err");
    const warnProbes = probes.filter((p) => String(p?.status || "").toLowerCase() === "warn");

    let permRun = null;
    let permissionsJson = null;
    let permissionsReady = null;
    let permissionsState = null;
    if (norm === "darwin") {
      permRun = await runExecCapture(runner, cuaExec, ["permissions", "status", "--json"], {
        env,
        timeout: 15_000,
        windowsHide: true,
        shell: false,
      });
      permissionsJson = tryParseJson(permRun.stdout);
      permissionsState = parseMacPermissionsStatus(permissionsJson, permRun.ok);
      permissionsReady = permissionsState.ready;
    }

    const needsPermissions = norm === "darwin" ? permissionsReady !== true : false;
    const missingPermissions = norm === "darwin" ? (permissionsState?.missing || []) : [];

    const doctorOk = doctorJson
      ? doctorJson.ok !== false && errProbes.length === 0 && doctorRun.ok
      : doctorRun.ok;
    const ok = Boolean(doctorOk && !needsPermissions);
    const notes = [];
    if (errProbes.length) {
      notes.push(`错误项：${errProbes.map((p) => `${p.label || "check"}(${p.message || ""})`).join("；")}`);
    } else if (!doctorRun.ok) {
      notes.push(String(doctorRun.stderr || doctorRun.message || "doctor 检查失败").trim().slice(0, 180));
    }
    if (warnProbes.length) {
      notes.push(`警告项：${warnProbes.map((p) => `${p.label || "warn"}(${p.message || ""})`).join("；")}`);
    }
    if (needsPermissions) {
      notes.push("macOS 辅助功能或录屏权限未完全就绪，请运行 cua-driver permissions grant 授权");
    }
    const summary = ok
      ? (warnProbes.length ? `Cua Driver 基本就绪（${notes.join("；")}）` : "Cua Driver 环境与权限检查通过")
      : (notes.join("；") || "Cua Driver 自检发现异常");

    return {
      ok,
      tool: "cua-driver",
      runtime,
      doctor: doctorJson || {
        ok: doctorRun.ok,
        code: doctorRun.code,
        raw: String(doctorRun.stdout || doctorRun.stderr || doctorRun.message || "").trim(),
      },
      permissions: permissionsJson || (permRun ? {
        ok: permRun.ok,
        code: permRun.code,
        raw: String(permRun.stdout || permRun.stderr || permRun.message || "").trim(),
      } : null),
      permissionsReady,
      permissionsState,
      needsPermissions,
      missingPermissions,
      summary,
    };
  }

  if (runtime.runtimes.agentDesktop.installed) {
    const adRun = await runExecCapture(runner, runtime.runtimes.agentDesktop.executable, ["status"], {
      env,
      timeout: 15_000,
      windowsHide: true,
      shell: false,
    });
    const output = String(adRun.stdout || adRun.stderr || adRun.message || "").trim();
    return {
      ok: adRun.ok,
      tool: "agent-desktop",
      runtime,
      output,
      permissionsState: null,
      needsPermissions: false,
      missingPermissions: [],
      summary: adRun.ok
        ? "agent-desktop 状态正常（建议安装 cua-driver 以获得后台 MCP 与 macOS 权限托管能力）"
        : (output || "agent-desktop 状态检查失败"),
    };
  }

  return {
    ok: false,
    tool: "cua-driver",
    runtime,
    permissionsState: null,
    needsPermissions: false,
    missingPermissions: [],
    summary: "尚未安装 cua-driver 或 agent-desktop",
  };
}

export async function connectComputerUseMcp({
  clients = [],
  env = process.env,
  platform = process.platform,
  homeDir = "",
  execImpl = null,
  resolveExecutableImpl = resolveExecutableCrossPlatform,
} = {}) {
  const norm = normalizePlatform(platform);
  const requested = (Array.isArray(clients) ? clients : String(clients || "").split(","))
    .map((c) => String(c || "").trim().toLowerCase())
    .filter(Boolean);
  const invalid = requested.filter((c) => !ALLOWED_CUA_CONNECT_CLIENTS.has(c));
  if (invalid.length) {
    throw Object.assign(new Error(`不支持的 MCP 连接客户端：${invalid.join(", ")}`), { status: 400 });
  }

  const runtimeBefore = inspectComputerUseRuntime({ env, platform: norm, homeDir, resolveExecutableImpl });
  if (!runtimeBefore.runtimes.cuaDriver.installed) {
    return {
      ok: false,
      tool: "cua-driver",
      runtime: runtimeBefore,
      message: "尚未安装 cua-driver，请先安装",
    };
  }

  const args = ["connect", "--json"];
  for (const client of new Set(requested)) {
    args.push("--client", client);
  }
  const runner = typeof execImpl === "function"
    ? execImpl
    : (cmd, cmdArgs, opts) => execFileCrossPlatform(cmd, cmdArgs, opts, { platform: norm });
  const runRes = await runExecCapture(runner, runtimeBefore.runtimes.cuaDriver.executable, args, {
    env,
    timeout: 30_000,
    windowsHide: true,
    shell: false,
  });
  const parsed = tryParseJson(runRes.stdout);
  const runtime = inspectComputerUseRuntime({ env, platform: norm, homeDir, resolveExecutableImpl });
  const output = String(runRes.stdout || runRes.stderr || runRes.message || "").trim();
  const ok = runRes.ok && (parsed ? parsed.ok !== false : true);
  return {
    ok,
    tool: "cua-driver",
    results: parsed,
    output,
    runtime,
    message: ok
      ? "已完成 Cua Driver MCP 连接检查/配置"
      : (String(runRes.stderr || runRes.message || output || "连接 Cua Driver MCP 失败").trim().slice(0, 300)),
  };
}

export function resolveComputerUseAcpMcpServers({
  enabled = false,
  client = "",
  env = process.env,
  platform = process.platform,
  homeDir = "",
  resolveExecutableImpl = resolveExecutableCrossPlatform,
} = {}) {
  if (!enabled) return [];
  const runtime = inspectComputerUseRuntime({ env, platform, homeDir, resolveExecutableImpl });
  const executable = runtime?.runtimes?.cuaDriver?.executable || "";
  if (!runtime?.runtimes?.cuaDriver?.installed || !executable) return [];
  const cleanClient = String(client || "").trim().toLowerCase();
  if (cleanClient && runtime.mcpConfigured && runtime.mcpConfigured[cleanClient] === true) {
    return [];
  }
  return [
    {
      name: "cua-driver",
      command: executable,
      args: ["mcp"],
      env: [],
    },
  ];
}

export function launchComputerUsePermissionsGuide({
  env = process.env,
  platform = process.platform,
  homeDir = "",
  spawnImpl = spawn,
  resolveExecutableImpl = resolveExecutableCrossPlatform,
} = {}) {
  const norm = normalizePlatform(platform);
  const runtime = inspectComputerUseRuntime({ env, platform: norm, homeDir, resolveExecutableImpl });
  const cuaExec = runtime?.runtimes?.cuaDriver?.executable || "";
  if (!runtime?.runtimes?.cuaDriver?.installed || !cuaExec) {
    return {
      ok: false,
      launched: false,
      command: "",
      message: "尚未安装 cua-driver，请先启用桌面操控完成安装",
    };
  }
  if (norm === "win32") {
    return {
      ok: true,
      launched: false,
      command: "",
      message: "Windows 无需系统授权弹窗，请确保在已登录的交互式桌面会话中运行",
    };
  }
  if (norm !== "darwin") {
    return {
      ok: true,
      launched: false,
      command: "",
      message: "Linux 请确保桌面环境已启用 X11/XWayland 与 AT-SPI 2 无障碍服务",
    };
  }
  const command = `${quoteCommandBin(cuaExec)} permissions grant`;
  if (env?.AGENT_CONTROL_NO_HOST_OPEN === "1") {
    return {
      ok: true,
      launched: false,
      skipped: true,
      command,
      message: "测试环境已跳过打开权限引导窗口",
    };
  }
  try {
    const child = spawnImpl(cuaExec, ["permissions", "grant"], {
      env,
      detached: true,
      stdio: "ignore",
    });
    child?.on?.("error", () => {});
    child?.unref?.();
    return {
      ok: Boolean(child),
      launched: Boolean(child),
      command,
      message: "已弹出 macOS 权限引导窗口，请在系统设置中打开「辅助功能」和「录屏与系统录音」两个开关",
    };
  } catch (err) {
    return {
      ok: false,
      launched: false,
      command,
      message: String(err?.message || err || "打开权限引导失败").trim().slice(0, 200),
    };
  }
}

export async function enableComputerUse({
  env = process.env,
  platform = process.platform,
  homeDir = "",
  autoLaunchPermissionsGuide = true,
  execImpl = null,
  spawnImpl = spawn,
  resolveExecutableImpl = resolveExecutableCrossPlatform,
} = {}) {
  const norm = normalizePlatform(platform);
  const resolvedHome = String(homeDir || "").trim() || resolveUserHome(env, norm, os.homedir()) || os.homedir();
  const steps = {};

  const installRes = await installComputerUseRuntime({
    tool: "cua-driver",
    env,
    platform: norm,
    homeDir: resolvedHome,
    execImpl,
    resolveExecutableImpl,
  });
  steps.install = {
    ok: Boolean(installRes?.ok),
    alreadyInstalled: Boolean(installRes?.alreadyInstalled),
    message: installRes?.message || "",
  };
  if (!installRes?.ok) {
    return {
      ok: false,
      enabled: false,
      ready: false,
      needsPermissions: false,
      missingPermissions: [],
      permissionsState: null,
      permissionGuideLaunched: false,
      permissionCommand: "",
      step: "install",
      message: installRes?.message || "安装 Cua Driver 失败",
      runtime: installRes?.runtime || inspectComputerUseRuntime({ env, platform: norm, homeDir: resolvedHome, resolveExecutableImpl }),
      steps,
    };
  }

  try {
    const skillRes = await installSkill({
      homeDir: resolvedHome,
      skillName: COMPUTER_USE_SKILL_NAME,
    });
    steps.skill = { ok: true, results: skillRes.results };
  } catch (err) {
    steps.skill = { ok: false, message: String(err?.message || err || "同步技能失败") };
  }

  try {
    const mcpRes = await connectComputerUseMcp({
      env,
      platform: norm,
      homeDir: resolvedHome,
      execImpl,
      resolveExecutableImpl,
    });
    steps.mcp = { ok: Boolean(mcpRes?.ok), message: mcpRes?.message || "" };
  } catch (err) {
    steps.mcp = { ok: false, message: String(err?.message || err || "连接 MCP 失败") };
  }

  const diagnose = await diagnoseComputerUseRuntime({
    env,
    platform: norm,
    homeDir: resolvedHome,
    execImpl,
    resolveExecutableImpl,
  });
  steps.diagnose = {
    ok: Boolean(diagnose?.ok),
    needsPermissions: Boolean(diagnose?.needsPermissions),
    summary: diagnose?.summary || "",
  };

  let guide = null;
  if (diagnose.needsPermissions && autoLaunchPermissionsGuide) {
    guide = launchComputerUsePermissionsGuide({
      env,
      platform: norm,
      homeDir: resolvedHome,
      spawnImpl,
      resolveExecutableImpl,
    });
    steps.permissionsGuide = guide;
  }

  const runtime = inspectComputerUseRuntime({
    env,
    platform: norm,
    homeDir: resolvedHome,
    resolveExecutableImpl,
  });
  const ready = Boolean(runtime.runtimes.cuaDriver.installed && !diagnose.needsPermissions && diagnose.ok);

  let message = "";
  if (diagnose.needsPermissions) {
    message = guide?.launched
      ? "已完成安装与接入，请在弹出的系统窗口中授予「辅助功能」和「录屏」权限"
      : "已完成安装与接入，还需在 macOS 系统中授予「辅助功能」和「录屏」权限";
  } else if (ready) {
    message = "桌面操控（Cua Driver）已全部就绪";
  } else {
    message = diagnose.summary || "已完成安装与接入，请查看自检提示";
  }

  return {
    ok: true,
    enabled: true,
    ready,
    needsPermissions: Boolean(diagnose.needsPermissions),
    missingPermissions: diagnose.missingPermissions || [],
    permissionsState: diagnose.permissionsState || null,
    permissionGuideLaunched: Boolean(guide?.launched),
    permissionCommand: runtime.mcpCommands?.permissions || "",
    diagnose,
    runtime,
    steps,
    message,
  };
}
