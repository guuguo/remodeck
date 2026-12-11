import { randomBytes } from "node:crypto";
import { access, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import os from "node:os";
import { dirname, resolve } from "node:path";
import {
  defaultPlatformHostLabel,
  resolvePlatformDataDir,
} from "./platform.mjs";

export function defaultDataDir(env = process.env, home = os.homedir()) {
  const custom = String(env?.AGENT_CONTROL_DATA_DIR || "").trim();
  return resolvePlatformDataDir({
    customDir: custom,
    env,
    homeDir: home,
  });
}

export function instanceIdentityPath(dataDir = defaultDataDir()) {
  return resolve(dataDir, "instance-identity.json");
}

function defaultHostLabel(hostname = os.hostname()) {
  return defaultPlatformHostLabel(hostname);
}

async function writeAtomicJson(filePath, value) {
  await mkdir(dirname(filePath), { recursive: true, mode: 0o700 });
  const tempPath = `${filePath}.tmp-${process.pid}-${Date.now()}`;
  await writeFile(tempPath, `${JSON.stringify(value, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  await rename(tempPath, filePath);
}

export async function ensureInstanceIdentity({
  dataDir = defaultDataDir(),
  hostname = os.hostname(),
  label = "",
} = {}) {
  const filePath = instanceIdentityPath(dataDir);
  let current = null;
  try {
    current = JSON.parse(await readFile(filePath, "utf8"));
  } catch {
    current = null;
  }
  const existed = await access(filePath).then(() => true, () => false);
  const legacyPath = resolve(dataDir, "instance.json");
  const legacyExists = await access(legacyPath).then(() => true, () => false);
  if (!current && legacyExists) current = JSON.parse(await readFile(legacyPath, "utf8"));
  const hasLegacyData = legacyExists || (await Promise.all(["thread-meta.json", "managed-profiles.json"].map((name) => access(resolve(dataDir, name)).then(() => true, () => false)))).some(Boolean);
  const freshInstall = existed ? current?.freshInstall === true : !hasLegacyData;
  const desiredLabel = String(label || current?.label || defaultHostLabel(hostname)).trim() || defaultHostLabel(hostname);
  if (existed && current?.instanceId && current.label === desiredLabel && current.freshInstall === freshInstall) {
    return {
      freshInstall,
      instanceId: String(current.instanceId),
      label: String(current.label),
      createdAt: Number(current.createdAt) || Date.now(),
    };
  }
  const next = {
    freshInstall,
    instanceId: String(current?.instanceId || randomBytes(6).toString("hex")),
    label: desiredLabel,
    createdAt: Number(current?.createdAt) || Date.now(),
  };
  await writeAtomicJson(filePath, next);
  return next;
}

export async function markInstallSeedHandled(dataDir = defaultDataDir()) {
  const identity = await ensureInstanceIdentity({ dataDir });
  await writeAtomicJson(instanceIdentityPath(dataDir), { ...identity, freshInstall: false });
}
