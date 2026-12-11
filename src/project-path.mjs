import { realpathSync } from "node:fs";
import os from "node:os";
import path from "node:path";

// Resolve aliases even before the leaf directory exists.
export function normalizeProjectPath(rawPath, { homeDir = os.homedir(), platform = process.platform } = {}) {
  let input = String(rawPath || "").trim();
  if (!input) return { path: "", pathKey: "" };
  if (input === "~") input = homeDir;
  else if (/^~[/\\]/.test(input)) input = path.resolve(homeDir, input.slice(2));
  let current = path.resolve(input);
  const suffix = [];
  while (true) {
    try {
      current = realpathSync(current);
      break;
    } catch (error) {
      if (!["ENOENT", "ENOTDIR"].includes(error.code)) throw error;
      const parent = path.dirname(current);
      if (parent === current) break;
      suffix.unshift(path.basename(current));
      current = parent;
    }
  }
  const normalized = path.resolve(current, ...suffix);
  return { path: normalized, pathKey: ["darwin", "win32"].includes(platform) ? normalized.toLowerCase() : normalized };
}
