import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { lstat, mkdir, readdir, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { basename, dirname, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { middleTruncate, redactDynamicSecrets } from "./secret-redactor.mjs";

const execFileAsync = promisify(execFile);

const IGNORED_DIRS = new Set([
  "node_modules",
  ".git",
  "dist",
  "build",
  ".next",
  ".nuxt",
  "target",
  "__pycache__",
  ".venv",
  "vendor",
]);

const SENSITIVE_NAME_RE = /(credential|secret|storage_state|cookie|token\.json|auth\.json)/i;
const SENSITIVE_EXT_RE = /\.(?:pem|key|p12|pfx|jks)$/i;
const MAX_READABLE_FILE_BYTES = 4 * 1024 * 1024;
const MAX_BATCH_EDITS = 40;
const MAX_BATCH_WRITE_BYTES = 2 * 1024 * 1024;

function toPosixRel(relPath = "") {
  return String(relPath || "").replace(/\\/g, "/").replace(/^\.\//, "");
}

function isWithinRoot(realRoot, targetPath) {
  return targetPath === realRoot || targetPath.startsWith(`${realRoot}${sep}`);
}

function makeWorkspaceError(message, code, status = 403) {
  return Object.assign(new Error(message), { code, status });
}

export function isSensitiveRelativePath(relPath = "") {
  const norm = toPosixRel(relPath).trim();
  if (!norm || norm === ".") return false;
  const segments = norm.split("/").filter(Boolean);
  for (const seg of segments) {
    const lower = seg.toLowerCase();
    if (lower === ".git") return true;
    if (lower === ".env" || lower.startsWith(".env.")) return true;
    if (lower === ".npmrc" || lower === ".netrc") return true;
    if (lower.startsWith("id_rsa") || lower.startsWith("id_ed25519")) return true;
    if (SENSITIVE_EXT_RE.test(lower)) return true;
  }
  const file = basename(norm);
  if (SENSITIVE_NAME_RE.test(file)) return true;
  return false;
}

export async function resolveSafeWorkspacePath(root, relPath = ".") {
  const cleanRoot = String(root || "").trim();
  if (!cleanRoot) {
    throw makeWorkspaceError("未指定项目工作目录", "missing_workspace", 400);
  }
  let realRoot;
  try {
    realRoot = await realpath(resolve(cleanRoot));
  } catch {
    throw makeWorkspaceError(`工作目录不存在：${cleanRoot}`, "workspace_not_found", 400);
  }
  const rootStat = await stat(realRoot).catch(() => null);
  if (!rootStat || !rootStat.isDirectory()) {
    throw makeWorkspaceError(`工作区路径不是有效目录：${cleanRoot}`, "workspace_not_directory", 400);
  }
  if (realRoot.split(sep).some((seg) => seg.toLowerCase() === ".git")) {
    throw makeWorkspaceError("禁止将 .git 目录作为工作区根目录", "sensitive_file_blocked", 403);
  }

  const rawTarget = String(relPath || ".").trim() || ".";
  const resolvedTarget = resolve(realRoot, rawTarget);
  if (!isWithinRoot(realRoot, resolvedTarget)) {
    throw makeWorkspaceError("禁止访问工作区之外的路径", "path_outside_workspace", 403);
  }

  // Verify existing path (or nearest existing ancestor) does not escape via symlink.
  let resolvedRealTarget = "";
  let probe = resolvedTarget;
  while (true) {
    try {
      const lst = await lstat(probe);
      if (lst.isSymbolicLink()) {
        const linkedReal = await realpath(probe);
        if (!isWithinRoot(realRoot, linkedReal)) {
          throw makeWorkspaceError("禁止通过符号链接逃逸工作区", "path_outside_workspace", 403);
        }
      }
      const probeReal = await realpath(probe);
      if (!isWithinRoot(realRoot, probeReal)) {
        throw makeWorkspaceError("目标路径不在授权工作区内", "path_outside_workspace", 403);
      }
      resolvedRealTarget = probe === resolvedTarget
        ? probeReal
        : resolve(probeReal, relative(probe, resolvedTarget));
      if (!isWithinRoot(realRoot, resolvedRealTarget)) {
        throw makeWorkspaceError("目标路径不在授权工作区内", "path_outside_workspace", 403);
      }
      break;
    } catch (err) {
      if (err?.code === "path_outside_workspace") throw err;
      if (probe === realRoot || dirname(probe) === probe) break;
      probe = dirname(probe);
    }
  }

  const rel = toPosixRel(relative(realRoot, resolvedTarget)) || ".";
  const realRel = resolvedRealTarget
    ? (toPosixRel(relative(realRoot, resolvedRealTarget)) || ".")
    : rel;
  if ((rel !== "." && isSensitiveRelativePath(rel)) || (realRel !== "." && isSensitiveRelativePath(realRel))) {
    throw makeWorkspaceError(`安全策略拦截敏感文件：${rel}`, "sensitive_file_blocked", 403);
  }

  return { realRoot, absPath: resolvedTarget, relPath: rel };
}

function matchWildcardSegment(text, pattern) {
  let t = 0;
  let p = 0;
  let starIdx = -1;
  let matchIdx = 0;
  while (t < text.length) {
    if (p < pattern.length && (pattern[p] === "?" || pattern[p] === text[t])) {
      t += 1;
      p += 1;
    } else if (p < pattern.length && pattern[p] === "*") {
      starIdx = p;
      matchIdx = t;
      p += 1;
    } else if (starIdx !== -1) {
      p = starIdx + 1;
      matchIdx += 1;
      t = matchIdx;
    } else {
      return false;
    }
  }
  while (p < pattern.length && pattern[p] === "*") {
    p += 1;
  }
  return p === pattern.length;
}

function compileGlobMatcher(pattern = "") {
  const clean = String(pattern || "").trim().slice(0, 128).toLowerCase().replace(/\*+/g, "*");
  if (!clean) return null;
  return (relPath) => {
    const norm = String(relPath || "").toLowerCase();
    return matchWildcardSegment(norm, clean) || matchWildcardSegment(basename(norm), clean);
  };
}

function matchesPattern(relPath, matcher) {
  if (!matcher) return true;
  return matcher(relPath);
}

function looksBinary(buf) {
  const sample = buf.subarray(0, Math.min(buf.length, 4096));
  for (let i = 0; i < sample.length; i += 1) {
    if (sample[i] === 0) return true;
  }
  return false;
}

async function walkWorkspaceFiles(realRoot, startAbs, { maxEntries = 120, maxDepth = 10, globRegex = null } = {}) {
  const files = [];
  let totalFound = 0;
  let truncated = false;

  async function visit(dirAbs, depth) {
    if (depth > maxDepth) return;
    let entries;
    try {
      entries = await readdir(dirAbs, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        if (IGNORED_DIRS.has(entry.name)) continue;
        await visit(resolve(dirAbs, entry.name), depth + 1);
        continue;
      }
      if (!entry.isFile()) continue;
      const abs = resolve(dirAbs, entry.name);
      const rel = toPosixRel(relative(realRoot, abs));
      if (isSensitiveRelativePath(rel)) continue;
      if (!matchesPattern(rel, globRegex)) continue;
      totalFound += 1;
      if (files.length < maxEntries) {
        files.push(rel);
      } else {
        truncated = true;
      }
    }
  }

  const rootStat = await stat(startAbs).catch(() => null);
  if (!rootStat) {
    throw makeWorkspaceError(`目录不存在：${toPosixRel(relative(realRoot, startAbs)) || "."}`, "path_not_found", 404);
  }
  if (rootStat.isFile()) {
    const rel = toPosixRel(relative(realRoot, startAbs));
    if (!isSensitiveRelativePath(rel) && matchesPattern(rel, globRegex)) {
      files.push(rel);
      totalFound = 1;
    }
    return { files, totalFound, truncated: false };
  }
  await visit(startAbs, 0);
  return { files, totalFound, truncated };
}

export async function listWorkspaceFiles(root, { dir = ".", glob = "", maxEntries = 120 } = {}) {
  const safe = await resolveSafeWorkspacePath(root, dir);
  const cap = Math.max(1, Math.min(500, Number(maxEntries) || 120));
  const globMatcher = compileGlobMatcher(glob);
  const { files, totalFound, truncated } = await walkWorkspaceFiles(safe.realRoot, safe.absPath, {
    maxEntries: cap,
    globRegex: globMatcher,
  });
  return {
    root: safe.realRoot,
    dir: safe.relPath,
    files,
    totalFound,
    truncated,
  };
}

export async function readWorkspaceFile(root, relPath, { startLine = 1, endLine = 200, maxChars = 12000 } = {}) {
  if (!String(relPath || "").trim()) {
    throw makeWorkspaceError("请提供要读取的相对文件路径", "missing_path", 400);
  }
  const safe = await resolveSafeWorkspacePath(root, relPath);
  if (safe.relPath === ".") {
    throw makeWorkspaceError("请提供具体的文件路径", "invalid_file_path", 400);
  }
  const info = await stat(safe.absPath).catch(() => null);
  if (!info || !info.isFile()) {
    throw makeWorkspaceError(`文件不存在：${safe.relPath}`, "file_not_found", 404);
  }
  if (info.size > MAX_READABLE_FILE_BYTES) {
    throw makeWorkspaceError(`文件过大（${info.size} bytes，上限 ${MAX_READABLE_FILE_BYTES} bytes）`, "file_too_large", 400);
  }
  const buf = await readFile(safe.absPath);
  if (looksBinary(buf)) {
    throw makeWorkspaceError(`不支持读取二进制文件：${safe.relPath}`, "binary_file_blocked", 400);
  }
  const allLines = buf.toString("utf8").split(/\r?\n/);
  const totalLines = allLines.length;
  const from = Math.max(1, Math.min(totalLines, Math.floor(Number(startLine) || 1)));
  const requestedEnd = Number(endLine);
  const to = Math.max(from, Math.min(totalLines, Number.isFinite(requestedEnd) && requestedEnd > 0 ? Math.floor(requestedEnd) : from + 199));
  const numbered = [];
  for (let i = from; i <= to; i += 1) {
    numbered.push(`${i}: ${allLines[i - 1]}`);
  }
  const joined = numbered.join("\n");
  const redacted = redactDynamicSecrets(joined, { redactPasswords: true });
  const bounded = middleTruncate(redacted.sanitized, maxChars);
  return {
    path: safe.relPath,
    startLine: from,
    endLine: to,
    totalLines,
    content: bounded,
    redacted: redacted.redacted,
    redactedCount: redacted.redactedCount,
    truncated: bounded.length < redacted.sanitized.length || to < totalLines || from > 1,
  };
}

export async function searchWorkspaceCode(root, query, { dir = ".", filePattern = "", maxMatches = 40, maxChars = 10000 } = {}) {
  const needle = String(query || "").trim();
  if (!needle) {
    throw makeWorkspaceError("search_code 需要非空搜索关键字", "missing_query", 400);
  }
  const safe = await resolveSafeWorkspacePath(root, dir);
  const cap = Math.max(1, Math.min(200, Number(maxMatches) || 40));
  const globMatcher = compileGlobMatcher(filePattern);
  const { files } = await walkWorkspaceFiles(safe.realRoot, safe.absPath, {
    maxEntries: 1500,
    globRegex: globMatcher,
  });

  const lowerNeedle = needle.toLowerCase();
  const matches = [];
  let totalMatches = 0;
  let redactedCount = 0;
  let usedChars = 0;
  let truncated = false;

  for (const rel of files) {
    const abs = resolve(safe.realRoot, rel);
    const info = await stat(abs).catch(() => null);
    if (!info || !info.isFile() || info.size > MAX_READABLE_FILE_BYTES) continue;
    let buf;
    try {
      buf = await readFile(abs);
    } catch {
      continue;
    }
    if (looksBinary(buf)) continue;
    const lines = buf.toString("utf8").split(/\r?\n/);
    for (let idx = 0; idx < lines.length; idx += 1) {
      const lineText = lines[idx];
      if (!lineText.toLowerCase().includes(lowerNeedle)) continue;
      totalMatches += 1;
      if (matches.length >= cap) {
        truncated = true;
        continue;
      }
      const clean = redactDynamicSecrets(lineText.trim(), { redactPasswords: true });
      redactedCount += clean.redactedCount;
      const snippet = middleTruncate(clean.sanitized, 320);
      if (usedChars + snippet.length + rel.length + 16 > maxChars && matches.length > 0) {
        truncated = true;
        continue;
      }
      usedChars += snippet.length + rel.length + 16;
      matches.push({
        path: rel,
        line: idx + 1,
        text: snippet,
      });
    }
  }

  return {
    query: needle,
    dir: safe.relPath,
    matches,
    totalMatches,
    truncated,
    redactedCount,
  };
}

function countLinesUpTo(text, index) {
  let line = 1;
  for (let i = 0; i < index && i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) line += 1;
  }
  return line;
}

function findMatchIndices(haystack, needle, maxCollect = 6) {
  const indices = [];
  if (!needle) return indices;
  let pos = 0;
  while (pos <= haystack.length - needle.length) {
    const idx = haystack.indexOf(needle, pos);
    if (idx === -1) break;
    indices.push(idx);
    if (indices.length >= maxCollect) break;
    pos = idx + 1;
  }
  return indices;
}

export async function editWorkspaceFiles(root, edits = []) {
  if (!Array.isArray(edits) || edits.length === 0) {
    throw makeWorkspaceError("请提供非空的 edits 数组", "invalid_edits", 400);
  }
  if (edits.length > MAX_BATCH_EDITS) {
    throw makeWorkspaceError(`单次最多执行 ${MAX_BATCH_EDITS} 项编辑（当前 ${edits.length} 项）`, "too_many_edits", 400);
  }

  let totalNewBytes = 0;
  const stagedByAbs = new Map();

  for (let i = 0; i < edits.length; i += 1) {
    const item = edits[i];
    if (!item || typeof item !== "object") {
      throw makeWorkspaceError(`edits[${i}] 格式无效`, "invalid_edit_item", 400);
    }
    const rawPath = String(item.path || "").trim();
    if (!rawPath) {
      throw makeWorkspaceError(`edits[${i}] 缺少相对文件路径 path`, "missing_path", 400);
    }
    if (typeof item.newText !== "string") {
      throw makeWorkspaceError(`edits[${i}] (${rawPath}) 缺少字符串 newText`, "invalid_new_text", 400);
    }
    const hasOldText = item.oldText !== undefined && item.oldText !== null && item.oldText !== "";
    if (hasOldText && typeof item.oldText !== "string") {
      throw makeWorkspaceError(`edits[${i}] (${rawPath}) 的 oldText 必须是字符串`, "invalid_old_text", 400);
    }
    if (item.newText.includes("\u0000") || (hasOldText && item.oldText.includes("\u0000"))) {
      throw makeWorkspaceError(`edits[${i}] (${rawPath}) 不支持写入二进制空字节`, "binary_file_blocked", 400);
    }
    totalNewBytes += Buffer.byteLength(item.newText, "utf8");
    if (totalNewBytes > MAX_BATCH_WRITE_BYTES) {
      throw makeWorkspaceError(`单批写入内容超过上限（${MAX_BATCH_WRITE_BYTES} bytes）`, "payload_too_large", 400);
    }

    const safe = await resolveSafeWorkspacePath(root, rawPath);
    if (safe.relPath === ".") {
      throw makeWorkspaceError(`edits[${i}] 请提供具体文件路径而非根目录`, "invalid_file_path", 400);
    }

    let staged = stagedByAbs.get(safe.absPath);
    if (!staged) {
      const lst = await lstat(safe.absPath).catch((err) => {
        if (err?.code === "ENOENT") return null;
        throw err;
      });
      if (lst) {
        if (lst.isSymbolicLink()) {
          throw makeWorkspaceError(`edits[${i}] (${safe.relPath}) 禁止直接修改符号链接文件`, "symlink_blocked", 403);
        }
        if (lst.isDirectory()) {
          throw makeWorkspaceError(`edits[${i}] (${safe.relPath}) 目标是目录而非文件`, "is_directory", 400);
        }
        if (!lst.isFile()) {
          throw makeWorkspaceError(`edits[${i}] (${safe.relPath}) 不是普通文件`, "invalid_file_type", 400);
        }
        if (lst.size > MAX_READABLE_FILE_BYTES) {
          throw makeWorkspaceError(`edits[${i}] (${safe.relPath}) 文件过大（${lst.size} bytes，上限 ${MAX_READABLE_FILE_BYTES} bytes）`, "file_too_large", 400);
        }
        const buf = await readFile(safe.absPath);
        if (looksBinary(buf)) {
          throw makeWorkspaceError(`edits[${i}] (${safe.relPath}) 不支持编辑二进制文件`, "binary_file_blocked", 400);
        }
        const originalContent = buf.toString("utf8");
        staged = {
          absPath: safe.absPath,
          relPath: safe.relPath,
          existedOnDisk: true,
          existsNow: true,
          mode: lst.mode & 0o777,
          originalContent,
          currentContent: originalContent,
          edits: 0,
          ranges: [],
        };
      } else {
        staged = {
          absPath: safe.absPath,
          relPath: safe.relPath,
          existedOnDisk: false,
          existsNow: false,
          mode: 0o644,
          originalContent: "",
          currentContent: "",
          edits: 0,
          ranges: [],
        };
      }
      stagedByAbs.set(safe.absPath, staged);
    }

    if (!hasOldText) {
      if (staged.existsNow) {
        throw makeWorkspaceError(
          `edits[${i}] (${safe.relPath}): oldText 为空仅用于新建文件，但目标文件已存在；修改已有文件请提供精确的 oldText（本次未写入任何文件）`,
          "file_already_exists",
          409,
        );
      }
      staged.existsNow = true;
      staged.currentContent = item.newText;
      staged.edits += 1;
      const endLine = item.newText ? item.newText.split(/\r?\n/).length : 1;
      staged.ranges.push({ startLine: 1, endLine });
      continue;
    }

    if (!staged.existsNow) {
      throw makeWorkspaceError(
        `edits[${i}] (${safe.relPath}): 文件不存在；若需新建文件请省略 oldText（本次未写入任何文件）`,
        "file_not_found",
        404,
      );
    }

    let effectiveOld = item.oldText;
    let effectiveNew = item.newText;
    let matches = findMatchIndices(staged.currentContent, effectiveOld);
    if (matches.length === 0 && staged.currentContent.includes("\r\n") && !effectiveOld.includes("\r\n") && effectiveOld.includes("\n")) {
      const crlfOld = effectiveOld.replace(/\n/g, "\r\n");
      const crlfMatches = findMatchIndices(staged.currentContent, crlfOld);
      if (crlfMatches.length > 0) {
        effectiveOld = crlfOld;
        effectiveNew = effectiveNew.replace(/\r?\n/g, "\r\n");
        matches = crlfMatches;
      }
    }

    if (matches.length === 0) {
      throw makeWorkspaceError(
        `edits[${i}] (${safe.relPath}): 未找到匹配的 oldText，请先读取最新文件行内容确认（本次未写入任何文件）`,
        "old_text_not_found",
        409,
      );
    }
    if (matches.length > 1) {
      const lines = matches.slice(0, 5).map((idx) => countLinesUpTo(staged.currentContent, idx));
      const suffix = matches.length > 5 ? " 等" : "";
      throw makeWorkspaceError(
        `edits[${i}] (${safe.relPath}): oldText 匹配到多处（第 ${lines.join(", ")}${suffix} 行），请补充上下文使其唯一（本次未写入任何文件）`,
        "ambiguous_old_text",
        409,
      );
    }

    const matchIdx = matches[0];
    const startLine = countLinesUpTo(staged.currentContent, matchIdx);
    const replacementLines = effectiveNew.split(/\r?\n/).length;
    const endLine = startLine + Math.max(0, replacementLines - 1);
    staged.currentContent = staged.currentContent.slice(0, matchIdx)
      + effectiveNew
      + staged.currentContent.slice(matchIdx + effectiveOld.length);
    staged.edits += 1;
    staged.ranges.push({ startLine, endLine });
  }

  // Phase 2: Commit validated changes atomically per file, with rollback if any I/O fails.
  const committed = [];
  const results = [];
  try {
    for (const staged of stagedByAbs.values()) {
      await mkdir(dirname(staged.absPath), { recursive: true });
      await resolveSafeWorkspacePath(root, staged.relPath);
      const tmpPath = `${staged.absPath}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
      try {
        await writeFile(tmpPath, staged.currentContent, { encoding: "utf8", mode: staged.mode });
        await rename(tmpPath, staged.absPath);
      } catch (err) {
        await rm(tmpPath, { force: true }).catch(() => {});
        throw err;
      }
      committed.push(staged);
      results.push({
        path: staged.relPath,
        action: staged.existedOnDisk ? "modified" : "created",
        edits: staged.edits,
        totalLines: staged.currentContent ? staged.currentContent.split(/\r?\n/).length : 0,
        ranges: staged.ranges,
      });
    }
  } catch (commitErr) {
    for (const prev of committed.reverse()) {
      try {
        if (!prev.existedOnDisk) {
          await rm(prev.absPath, { force: true });
        } else {
          const rollbackTmp = `${prev.absPath}.${process.pid}.rollback.tmp`;
          await writeFile(rollbackTmp, prev.originalContent, { encoding: "utf8", mode: prev.mode });
          await rename(rollbackTmp, prev.absPath);
        }
      } catch {}
    }
    throw commitErr;
  }

  return {
    ok: true,
    filesChanged: results.length,
    editsApplied: edits.length,
    results,
  };
}

export async function buildProjectOverview(root, { maxEntries = 60, maxDepth = 3 } = {}) {
  const safe = await resolveSafeWorkspacePath(root, ".");
  const { files, totalFound, truncated } = await walkWorkspaceFiles(safe.realRoot, safe.realRoot, {
    maxEntries: Math.max(10, Math.min(200, Number(maxEntries) || 60)),
    maxDepth,
  });

  let gitBranch = "";
  let gitStatus = "";
  try {
    const [branchOut, statusOut] = await Promise.all([
      execFileAsync("git", ["rev-parse", "--abbrev-ref", "HEAD"], {
        cwd: safe.realRoot,
        timeout: 2000,
        windowsHide: true,
      }).catch(() => ({ stdout: "" })),
      execFileAsync("git", ["status", "--short"], {
        cwd: safe.realRoot,
        timeout: 2000,
        windowsHide: true,
      }).catch(() => ({ stdout: "" })),
    ]);
    gitBranch = String(branchOut?.stdout || "").trim();
    const rawStatus = String(statusOut?.stdout || "").trim();
    if (rawStatus) {
      gitStatus = middleTruncate(redactDynamicSecrets(rawStatus, { redactPasswords: true }).sanitized, 1800);
    }
  } catch {}

  const lines = [
    `工作目录：${safe.realRoot}`,
    ...(gitBranch ? [`Git 分支：${gitBranch}`] : []),
    ...(gitStatus ? [`Git 变更：\n${gitStatus}`] : []),
    `项目文件索引（显示 ${files.length}/${totalFound}${truncated ? "，已截断" : ""}）：`,
    ...files.map((f) => `- ${f}`),
  ];

  return {
    root: safe.realRoot,
    gitBranch,
    gitStatus,
    files,
    totalFiles: totalFound,
    truncated,
    text: lines.join("\n"),
  };
}
