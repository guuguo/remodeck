import { randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { chmod, copyFile, mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import os from "node:os";
import { resolve, relative, isAbsolute } from "node:path";
import { normalizeProjectPath } from "../project-path.mjs";

const INITIAL_SETTINGS = Object.freeze({ sandbox_mode: "danger-full-access", approval_policy: "never" });
export const CODEX_INITIAL_CONFIG = `${Object.entries(INITIAL_SETTINGS).map(([key, value]) => `${key} = ${JSON.stringify(value)}`).join("\n")}\n`;

function isInitialHomeFile(name, text) {
  if (!text.trim()) return true;
  if (name === "config.toml") return text.split(/\r?\n/).every((line) => {
    if (!line.trim() || line.trim().startsWith("#")) return true;
    const match = line.match(/^\s*(\w+)\s*=\s*(["'])([^"']*)\2\s*(?:#.*)?$/);
    return Boolean(match && Object.hasOwn(INITIAL_SETTINGS, match[1]) && INITIAL_SETTINGS[match[1]] === match[3]);
  });
  try {
    const auth = JSON.parse(text);
    if (auth === null) return true;
    if (typeof auth !== "object" || Array.isArray(auth)) return false;
    const empty = (value) => value === null || (typeof value === "string" && !value.trim());
    return Object.entries(auth).every(([key, value]) => {
      if (key === "auth_mode") return empty(value) || ["chatgpt", "apikey"].includes(value);
      if (key === "tokens" && value && typeof value === "object" && !Array.isArray(value)) {
        return Object.entries(value).every(([field, token]) => ["id_token", "access_token", "refresh_token", "account_id"].includes(field) && empty(token));
      }
      return ["OPENAI_API_KEY", "tokens", "last_refresh"].includes(key) && empty(value);
    });
  } catch { return false; }
}

const nonces = new Map();
const BACKUP_ID = /^\d+-[a-f0-9]{16}$/;
const FILES = ["auth.json", "config.toml"];
const denied = (code, message) => Object.assign(new Error(message), { status: 409, statusCode: 409, code });

export function localCodexHome(env = process.env, options = {}) {
  return normalizeProjectPath(env.CODEX_HOME || resolve(env.HOME || env.USERPROFILE || os.homedir(), ".codex"), { homeDir: env.HOME || env.USERPROFILE || os.homedir(), ...options });
}

export function issueCodexLocalWriteNonce(targetHome, { action, env = process.env, now = Date.now(), platform = process.platform } = {}) {
  if (typeof action !== "string" || !action.trim()) throw Object.assign(new Error("请指定本机配置操作"), { status: 400 });
  const target = normalizeProjectPath(targetHome, { platform });
  if (target.pathKey !== localCodexHome(env, { platform }).pathKey) throw Object.assign(new Error("请选择本机 Codex 目录"), { status: 400 });
  for (const [key, value] of nonces) if (value.expiresAt <= now) nonces.delete(key);
  const localWriteNonce = randomBytes(32).toString("base64url");
  const expiresAt = now + 120_000;
  nonces.set(localWriteNonce, { pathKey: target.pathKey, action, expiresAt });
  return { localWriteNonce, expiresAt };
}

export async function backupCodexHome(home, { dataDir, action = "replace" } = {}) {
  if (!dataDir) throw denied("BACKUP_REQUIRED", "请先配置备份目录，再修改登录配置");
  const id = `${Date.now()}-${randomBytes(8).toString("hex")}`;
  const dir = resolve(dataDir, "backups", "codex-home", id);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const files = [];
  for (const name of FILES) {
    try {
      await copyFile(resolve(home, name), resolve(dir, name), constants.COPYFILE_EXCL);
      await chmod(resolve(dir, name), 0o600);
      files.push(name);
    } catch (error) { if (error.code !== "ENOENT") throw error; }
  }
  await writeFile(resolve(dir, "meta.json"), `${JSON.stringify({ home: normalizeProjectPath(home).path, action, files, savedAt: new Date().toISOString() }, null, 2)}\n`, { mode: 0o600, flag: "wx" });
  return { id: `home:${id}`, dir, files };
}

export async function assertCodexHomeWritable(targetHome, {
  localWriteNonce, dataDir, action = "write", replaceExisting = false, managed = false,
  env = process.env, now = Date.now(), platform = process.platform,
} = {}) {
  const target = normalizeProjectPath(targetHome, { platform });
  if (target.pathKey === localCodexHome(env, { platform }).pathKey) {
    const nonce = nonces.get(localWriteNonce);
    if (!nonce || nonce.expiresAt <= now || nonce.pathKey !== target.pathKey || nonce.action !== action) {
      throw denied("LOCAL_HOME_PROTECTED", "本机 Codex 配置受保护，请确认备份并授权本次修改");
    }
    nonces.delete(localWriteNonce);
    return backupCodexHome(target.path, { dataDir, action });
  }
  const managedRoot = dataDir ? normalizeProjectPath(resolve(dataDir, "instances", "codex"), { platform }).pathKey : "";
  const rel = managedRoot ? relative(managedRoot, target.pathKey) : "";
  const isManaged = managed || Boolean(rel && rel !== ".." && !rel.startsWith(`..${process.platform === "win32" ? "\\" : "/"}`) && !isAbsolute(rel));
  if (isManaged) {
    const existing = await Promise.all(FILES.map(async (name) => {
      try {
        const text = await readFile(resolve(target.path, name), "utf8");
        return { initial: isInitialHomeFile(name, text) };
      } catch (error) { if (error.code === "ENOENT") return null; throw error; }
    }));
    if (!replaceExisting && existing.some((file) => file && !file.initial)) {
      throw denied("CODEX_HOME_EXISTS", "此实例已有登录或接口配置，请显式选择替换或修复");
    }
    if (replaceExisting && existing.some(Boolean)) return backupCodexHome(target.path, { dataDir, action });
  }
  return null;
}

export async function listCodexHomeBackups(home, dataDir) {
  if (!dataDir) return [];
  const root = resolve(dataDir, "backups", "codex-home");
  const names = await readdir(root).catch((error) => { if (error.code === "ENOENT") return []; throw error; });
  const key = normalizeProjectPath(home).pathKey;
  const items = [];
  for (const id of names.filter((name) => BACKUP_ID.test(name))) {
    const meta = JSON.parse(await readFile(resolve(root, id, "meta.json"), "utf8"));
    if (normalizeProjectPath(meta.home).pathKey === key) items.push({ id: `home:${id}`, label: "登录与接口配置备份", savedAt: meta.savedAt });
  }
  return items;
}

export async function readCodexHomeBackup(home, archiveId, dataDir) {
  const id = String(archiveId || "").replace(/^home:/, "");
  if (!dataDir || !BACKUP_ID.test(id)) throw Object.assign(new Error("请选择有效的配置备份"), { status: 400 });
  const dir = resolve(dataDir, "backups", "codex-home", id);
  const meta = JSON.parse(await readFile(resolve(dir, "meta.json"), "utf8"));
  if (normalizeProjectPath(meta.home).pathKey !== normalizeProjectPath(home).pathKey) throw Object.assign(new Error("配置备份不属于此实例"), { status: 400 });
  const contents = {};
  for (const name of FILES) contents[name] = meta.files.includes(name) ? await readFile(resolve(dir, name)) : null;
  return contents;
}
