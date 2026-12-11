import { buildCodexChildEnv, readCodexConnectionConfig, readCodexEnvOverrides, saveCodexEnvOverrides } from "./providers/codex-env.mjs";
import { constants as fsConstants } from "node:fs";
import { access, mkdir, readFile, realpath, rename, writeFile } from "node:fs/promises";
import os from "node:os";
import { dirname, resolve } from "node:path";
import { assertCodexHomeWritable, CODEX_INITIAL_CONFIG } from "./providers/codex-home-guard.mjs";
import { normalizeProjectPath } from "./project-path.mjs";
import { defaultDataDir } from "./instance-identity.mjs";

export const MANAGED_PROFILE_PROVIDERS = new Set(["codex", "claude", "grok"]);

const RESERVED_PROFILE_IDS = new Set(["default", "home", "desktop", "cli", "env"]);

export function managedProfilesPath(dataDir = defaultDataDir()) {
  return resolve(dataDir, "managed-profiles.json");
}

function cleanName(value) {
  return String(value || "").replace(/[\r\n]+/g, " ").trim().slice(0, 40);
}

function slugAscii(value) {
  return String(value || "")
    .trim()
    .toLowerCase()
    .replace(/^\.+/, "")
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
}

function expandHomePath(rawPath, homeDir = os.homedir()) {
  const clean = String(rawPath || "").trim();
  if (!clean) return "";
  if (clean === "~") return resolve(homeDir);
  if (clean.startsWith("~/") || clean.startsWith("~\\")) {
    return resolve(homeDir, clean.slice(2));
  }
  return resolve(clean);
}

async function pathExists(filePath) {
  try {
    await access(filePath, fsConstants.F_OK);
    return true;
  } catch {
    return false;
  }
}

async function canonicalPath(dirPath) {
  const resolved = resolve(dirPath);
  if (await pathExists(resolved)) {
    return realpath(resolved).catch(() => resolved);
  }
  return resolved;
}

async function writeJsonAtomic(filePath, payload) {
  await mkdir(dirname(filePath), { recursive: true, mode: 0o700 });
  const tempPath = `${filePath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  await writeFile(tempPath, `${JSON.stringify(payload, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  await rename(tempPath, filePath);
}

export async function readManagedProfiles(dataDir = "") {
  if (!dataDir) return [];
  try {
    const raw = JSON.parse(await readFile(managedProfilesPath(dataDir), "utf8"));
    const items = Array.isArray(raw?.profiles) ? raw.profiles : (Array.isArray(raw) ? raw : []);
    const out = [];
    for (const item of items) {
      if (!item || typeof item !== "object") continue;
      const provider = String(item.provider || "").trim().toLowerCase();
      const id = String(item.id || "").trim();
      const name = cleanName(item.name || id);
      const home = String(item.home || "").trim();
      if (!MANAGED_PROFILE_PROVIDERS.has(provider) || !id || !home) continue;
      out.push({
        id,
        provider,
        name: name || id,
        home: resolve(home),
        createdAt: Number(item.createdAt) || 0,
        ...(provider === "codex" ? { isolated: item.isolated === true } : {}),
      });
    }
    return out;
  } catch {
    return [];
  }
}

function allocateUniqueId(name, provider, takenIds = new Set()) {
  let base = slugAscii(name);
  if (!base || RESERVED_PROFILE_IDS.has(base)) {
    const suffix = `${Date.now().toString(36).slice(-4)}${Math.random().toString(36).slice(2, 4)}`;
    base = `${provider}-${suffix}`;
  }
  if (!takenIds.has(base) && !RESERVED_PROFILE_IDS.has(base)) {
    return base;
  }
  let idx = 2;
  while (takenIds.has(`${base}-${idx}`) || RESERVED_PROFILE_IDS.has(`${base}-${idx}`)) {
    idx += 1;
  }
  return `${base}-${idx}`;
}

export async function createManagedProfile({
  dataDir = defaultDataDir(),
  provider = "",
  name = "",
  customHome = "",
  existingHomes = [],
  existingIds = [],
  localWriteNonce,
  env = process.env,
} = {}) {
  const cleanProvider = String(provider || "").trim().toLowerCase();
  if (!MANAGED_PROFILE_PROVIDERS.has(cleanProvider)) {
    throw Object.assign(new Error(`不支持创建该智能体的多开实例：${cleanProvider || "unknown"}`), {
      status: 400,
      code: "unsupported_managed_provider",
    });
  }
  const normalizedName = cleanName(name);
  if (!normalizedName) {
    throw Object.assign(new Error("实例名称不能为空"), {
      status: 400,
      code: "invalid_profile_name",
    });
  }

  const allManaged = await readManagedProfiles(dataDir);
  const sameProvider = allManaged.filter((item) => item.provider === cleanProvider);
  const takenIds = new Set([
    ...sameProvider.map((item) => item.id),
    ...(Array.isArray(existingIds) ? existingIds.map((item) => String(item || "").trim()).filter(Boolean) : []),
  ]);
  const id = allocateUniqueId(normalizedName, cleanProvider, takenIds);

  const rawCustomHome = String(customHome || "").trim();
  const home = rawCustomHome
    ? expandHomePath(rawCustomHome)
    : resolve(dataDir, "instances", cleanProvider, id);

  const targetCanon = normalizeProjectPath(home).pathKey;
  const candidateHomes = [
    ...sameProvider.map((item) => item.home),
    ...(Array.isArray(existingHomes) ? existingHomes : []),
  ].filter(Boolean);
  for (const existing of candidateHomes) {
    if (normalizeProjectPath(existing).pathKey === targetCanon) {
      throw Object.assign(new Error("该实例目录已被占用"), {
        status: 409,
        code: "profile_home_conflict",
      });
    }
  }

  if (cleanProvider === "codex") await assertCodexHomeWritable(home, { dataDir, localWriteNonce, env, action: "create-profile", managed: true });
  await mkdir(home, { recursive: true, mode: 0o700 });
  if (cleanProvider === "codex") {
    const configPath = resolve(home, "config.toml");
    if (!(await pathExists(configPath))) {
      await writeFile(configPath, CODEX_INITIAL_CONFIG, { encoding: "utf8", mode: 0o600 });
    }
  }

  const entry = {
    id,
    provider: cleanProvider,
    name: normalizedName,
    home,
    createdAt: Math.floor(Date.now() / 1000),
    ...(cleanProvider === "codex" ? { isolated: true } : {}),
  };
  await writeJsonAtomic(managedProfilesPath(dataDir), {
    version: 1,
    profiles: [...allManaged, entry],
  });
  return entry;
}

export async function deleteManagedProfile({
  dataDir = defaultDataDir(),
  provider = "",
  profileId = "",
} = {}) {
  const cleanProvider = String(provider || "").trim().toLowerCase();
  const cleanId = String(profileId || "").trim();
  const allManaged = await readManagedProfiles(dataDir);
  const target = allManaged.find((item) => item.provider === cleanProvider && item.id === cleanId);
  if (!target) {
    throw Object.assign(new Error("仅支持移除由 Agent Control 创建的托管多开实例"), {
      status: 404,
      code: "managed_profile_not_found",
    });
  }
  const remaining = allManaged.filter((item) => !(item.provider === cleanProvider && item.id === cleanId));
  await writeJsonAtomic(managedProfilesPath(dataDir), {
    version: 1,
    profiles: remaining,
  });
  return target;
}


export async function isolateManagedProfile({ dataDir, provider, profileId, apiKey, env = process.env } = {}) {
  if (provider !== "codex" || profileId === "default") throw Object.assign(new Error("仅支持将托管 Codex 账号改为独立账号"), { status: 400 });
  const all = await readManagedProfiles(dataDir);
  const profile = all.find((item) => item.provider === provider && item.id === profileId);
  if (!profile) throw Object.assign(new Error("未找到托管账号"), { status: 400 });
  if (!profile.isolated) {
    const config = readCodexConnectionConfig(profile.home);
    const keyName = config.envKey || "OPENAI_API_KEY";
    const current = buildCodexChildEnv(profile, env, { dataDir }).env;
    const key = typeof apiKey === "string" ? apiKey.trim() : current[keyName];
    const overrides = readCodexEnvOverrides(dataDir, profileId);
    if (key) overrides[keyName] = key;
    if (current.OPENAI_BASE_URL) overrides.OPENAI_BASE_URL = current.OPENAI_BASE_URL;
    saveCodexEnvOverrides(dataDir, profileId, overrides);
    profile.isolated = true;
    await writeJsonAtomic(managedProfilesPath(dataDir), { version: 1, profiles: all });
  }
  return { ok: true, profile, keySource: buildCodexChildEnv(profile, env, { dataDir }).keySource };
}

export async function cloneManagedCodexProfile({ dataDir, profile, name, env = process.env, existingHomes = [], existingIds = [] } = {}) {
  const auth = JSON.parse(await readFile(resolve(profile.home, "auth.json"), "utf8").catch((error) => { if (error.code === "ENOENT") return "{}"; throw error; }));
  if (auth.tokens && auth.auth_mode !== "apikey") throw Object.assign(new Error("ChatGPT 账号请在独立副本中使用同一账号重新登录"), { status: 409, code: "oauth_clone_forbidden", repairActions: ["login_independent_copy"] });
  const config = readCodexConnectionConfig(profile.home);
  const child = buildCodexChildEnv(profile, env, { dataDir });
  const keyName = config.envKey || "OPENAI_API_KEY";
  const key = child.env[keyName] || auth.OPENAI_API_KEY;
  if (!key) throw Object.assign(new Error("仅支持复制 API 或中转站账号"), { status: 400 });
  const created = await createManagedProfile({ dataDir, provider: "codex", name, env, existingHomes, existingIds });
  const configText = await readFile(resolve(profile.home, "config.toml"), "utf8").catch((error) => { if (error.code === "ENOENT") return ""; throw error; });
  await writeFile(resolve(created.home, "config.toml"), configText, { mode: 0o600 });
  saveCodexEnvOverrides(dataDir, created.id, { [keyName]: key, ...(child.env.OPENAI_BASE_URL ? { OPENAI_BASE_URL: child.env.OPENAI_BASE_URL } : {}) });
  return { ok: true, profile: created, keySource: "override" };
}
