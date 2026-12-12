import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, open, readdir, realpath, rename, rm, stat } from "node:fs/promises";
import os from "node:os";
import { basename, extname, resolve } from "node:path";
import { promisify } from "node:util";
import { decodeFileUri, isSubpathOrEqual, resolveExecutableCrossPlatform } from "./platform.mjs";

const execFileAsync = promisify(execFile);

const SIPS_BIN = "/usr/bin/sips";
const AVCONVERT_BIN = "/usr/bin/avconvert";
const IMAGE_CACHE_DIR = resolve(os.tmpdir(), "agent-control-img-cache");
const IMAGE_CACHE_MAX_FILES = 300;
const COMPRESS_MIN_BYTES = 160 * 1024;
const DEFAULT_MAX_TEXT_BYTES = 256 * 1024;

export const VIDEO_CACHE_DIR = resolve(os.tmpdir(), "agent-control-video-cache");
export const VIDEO_CACHE_TTL_MS = 7 * 24 * 3600 * 1000;
export const VIDEO_CACHE_TMP_STALE_MS = 2 * 3600 * 1000;
export const VIDEO_CACHE_MAX_FILES = 80;
export const VIDEO_CACHE_MAX_TOTAL_BYTES = 1536 * 1024 * 1024;
export const VIDEO_COMPRESS_MIN_BYTES = 4 * 1024 * 1024;
export const MAX_COMPRESSIBLE_VIDEO_BYTES = 2 * 1024 * 1024 * 1024;
const VIDEO_TARGET_PREVIEW_BYTES = 16 * 1024 * 1024;

export const SVG_PREVIEW_CSP = [
  "sandbox",
  "default-src 'none'",
  "img-src 'self' data:",
  "style-src 'unsafe-inline'",
  "font-src 'self' data:",
  "form-action 'none'",
  "frame-ancestors 'self'",
  "base-uri 'none'",
].join("; ");

export const ALLOWED_PREVIEW_IMAGE_MIMES = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".svg": "image/svg+xml",
};

const EXTRA_FILE_MIME_TYPES = {
  ".md": "text/markdown; charset=utf-8",
  ".mdx": "text/markdown; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".log": "text/plain; charset=utf-8",
  ".csv": "text/csv; charset=utf-8",
  ".tsv": "text/tab-separated-values; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".jsonl": "application/x-ndjson; charset=utf-8",
  ".yaml": "text/yaml; charset=utf-8",
  ".yml": "text/yaml; charset=utf-8",
  ".toml": "application/toml; charset=utf-8",
  ".xml": "application/xml; charset=utf-8",
  ".svg": "image/svg+xml",
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".scss": "text/plain; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".cjs": "application/javascript; charset=utf-8",
  ".ts": "text/plain; charset=utf-8",
  ".tsx": "text/plain; charset=utf-8",
  ".jsx": "text/plain; charset=utf-8",
  ".py": "text/plain; charset=utf-8",
  ".sh": "text/plain; charset=utf-8",
  ".zsh": "text/plain; charset=utf-8",
  ".sql": "text/plain; charset=utf-8",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".mov": "video/quicktime",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".m4a": "audio/mp4",
  ".ogg": "audio/ogg",
  ".pdf": "application/pdf",
};

const CODE_EXT_LANGS = {
  ".js": "javascript",
  ".mjs": "javascript",
  ".cjs": "javascript",
  ".ts": "typescript",
  ".tsx": "tsx",
  ".jsx": "jsx",
  ".json": "json",
  ".jsonl": "json",
  ".yaml": "yaml",
  ".yml": "yaml",
  ".toml": "toml",
  ".py": "python",
  ".sh": "bash",
  ".zsh": "zsh",
  ".css": "css",
  ".scss": "scss",
  ".html": "html",
  ".htm": "html",
  ".xml": "xml",
  ".svg": "xml",
  ".sql": "sql",
  ".go": "go",
  ".rs": "rust",
  ".java": "java",
  ".kt": "kotlin",
  ".swift": "swift",
  ".vue": "vue",
  ".svelte": "svelte",
  ".csv": "csv",
  ".tsv": "tsv",
};

const MARKDOWN_EXTS = new Set([".md", ".mdx"]);
const VIDEO_EXTS = new Set([".mp4", ".webm", ".mov"]);
const AUDIO_EXTS = new Set([".mp3", ".wav", ".m4a", ".ogg"]);
const TEXT_LIKE_EXTS = new Set([
  ".txt", ".log", ".csv", ".tsv", ".json", ".jsonl", ".yaml", ".yml", ".toml",
  ".xml", ".svg", ".html", ".htm", ".css", ".scss", ".js", ".mjs", ".cjs",
  ".ts", ".tsx", ".jsx", ".py", ".sh", ".zsh", ".sql", ".go", ".rs", ".java",
  ".kt", ".swift", ".vue", ".svelte", ".ini", ".conf",
]);

const SKIP_BASENAME_DIRS = new Set(["node_modules", ".git", ".venv", "dist", "build"]);

const BLOCKED_DIR_SEGMENT_RE = /(?:^|\/)(?:\.(?:ssh|gnupg|aws|kube|codex|claude|git)|Library\/Keychains)(?:\/|$)/i;
const CORE_BLOCKED_DIR_RE = /(?:^|\/)(?:\.(?:ssh|gnupg|aws|kube|git)|Library\/Keychains)(?:\/|$)/i;
const BLOCKED_FILE_NAME_RE = /^(?:\.env(?:\.[^/]*)?|auth\.json|.*\.pem|.*\.key|\.npmrc|\.netrc|relay-auth\.json|relay-app-shares\.json|tunnel-auth\.json|id_rsa(?:\..*)?|id_ed25519(?:\..*)?|.*(?:credential|secret).*)$/i;

const inFlightCompressions = new Map();
const inFlightVideoCompressions = new Map();

/**
 * Strip optional #L12 / #L12-L34 / :12 / :12:5 line anchors and decode file:// URIs.
 */
export function splitFilePathAndAnchor(rawRef = "") {
  let working = String(rawRef || "").trim();
  let startLine = null;
  let endLine = null;

  const hashMatch = working.match(/#L(\d+)(?:-L?(\d+))?$/i);
  if (hashMatch) {
    startLine = Number(hashMatch[1]) || null;
    endLine = Number(hashMatch[2] || hashMatch[1]) || startLine;
    working = working.slice(0, hashMatch.index);
  } else {
    const colonMatch = working.match(/:(\d+)(?::(\d+))?$/);
    if (colonMatch) {
      startLine = Number(colonMatch[1]) || null;
      endLine = startLine;
      working = working.slice(0, colonMatch.index);
    }
  }

  const cleanPath = decodeFileUri(working);
  return {
    cleanPath,
    startLine,
    endLine,
  };
}

/**
 * Block credential, private key, dot-config, and repository internal files.
 */
export function isBlockedPreviewFile(filePath = "", { allowCodexGenerated = false } = {}) {
  const forward = String(filePath || "").replace(/\\/g, "/");
  if (!forward) return true;
  const isCodexAttachment = /(?:^|\/)\.codex[^/]*\/attachments\//i.test(forward);
  const isCodexGeneratedImg = allowCodexGenerated && /(?:^|\/)\.codex[^/]*\/generated_images\//i.test(forward);
  if (isCodexAttachment || isCodexGeneratedImg) {
    if (CORE_BLOCKED_DIR_RE.test(forward)) return true;
  } else if (BLOCKED_DIR_SEGMENT_RE.test(forward)) {
    return true;
  }
  const base = basename(forward);
  if (BLOCKED_FILE_NAME_RE.test(base)) {
    return true;
  }
  return false;
}

/**
 * Validate binary header signatures for supported raster image formats.
 */
export function hasValidImageMagic(header, ext) {
  if (!Buffer.isBuffer(header) || header.length < 4) return false;
  if (ext === ".png") {
    return header.length >= 8
      && header[0] === 0x89 && header[1] === 0x50 && header[2] === 0x4e && header[3] === 0x47
      && header[4] === 0x0d && header[5] === 0x0a && header[6] === 0x1a && header[7] === 0x0a;
  }
  if (ext === ".jpg" || ext === ".jpeg") {
    return header[0] === 0xff && header[1] === 0xd8 && header[2] === 0xff;
  }
  if (ext === ".gif") {
    const sig = header.subarray(0, 6).toString("ascii");
    return sig === "GIF87a" || sig === "GIF89a";
  }
  if (ext === ".webp") {
    return header.length >= 12
      && header.subarray(0, 4).toString("ascii") === "RIFF"
      && header.subarray(8, 12).toString("ascii") === "WEBP";
  }
  if (ext === ".svg") {
    if (header.includes(0x00)) return false;
    const sample = header.toString("utf8").replace(/^\uFEFF/, "").trimStart();
    if (!sample || /^(?:<!doctype\s+html\b|<html\b)/i.test(sample) || /<!entity\b/i.test(sample)) return false;
    return /<svg(?=[\s>/])/i.test(sample);
  }
  return false;
}

/**
 * Bounded breadth-first lookup inside workspace when agent cited only a bare filename.
 */
export async function findWorkspaceFileByBasename(cwd, fileName, {
  maxDepth = 4,
  maxEntries = 1500,
} = {}) {
  const cleanCwd = String(cwd || "").trim();
  const cleanName = String(fileName || "").trim();
  if (!cleanCwd || !cleanName || cleanName.includes("/") || cleanName.includes("\\")) {
    return "";
  }
  const queue = [{ dir: cleanCwd, depth: 0 }];
  let visited = 0;
  let bestPath = "";
  let bestMtimeMs = -1;

  while (queue.length > 0 && visited < maxEntries) {
    const { dir, depth } = queue.shift();
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      visited += 1;
      if (visited > maxEntries) break;
      const name = entry.name;
      if (!name || name.startsWith(".") || SKIP_BASENAME_DIRS.has(name)) continue;
      const fullPath = resolve(dir, name);
      if (entry.isFile() && name === cleanName) {
        const info = await stat(fullPath).catch(() => null);
        if (info?.isFile() && isSubpathOrEqual(cleanCwd, fullPath)) {
          if (info.mtimeMs > bestMtimeMs) {
            bestMtimeMs = info.mtimeMs;
            bestPath = fullPath;
          }
        }
      } else if (entry.isDirectory() && depth < maxDepth) {
        queue.push({ dir: fullPath, depth: depth + 1 });
      }
    }
  }
  return bestPath;
}

async function pruneImageCacheDir(cacheDir = IMAGE_CACHE_DIR, maxFiles = IMAGE_CACHE_MAX_FILES) {
  const names = await readdir(cacheDir).catch(() => []);
  const jpgNames = names.filter((n) => n.endsWith(".jpg") && !n.includes(".tmp-"));
  if (jpgNames.length <= maxFiles) return;
  const stats = await Promise.all(
    jpgNames.map(async (name) => {
      const p = resolve(cacheDir, name);
      const st = await stat(p).catch(() => null);
      return st?.isFile() ? { path: p, mtimeMs: st.mtimeMs } : null;
    }),
  );
  const valid = stats.filter(Boolean).sort((a, b) => a.mtimeMs - b.mtimeMs);
  const excess = valid.length - Math.max(16, maxFiles - 24);
  if (excess <= 0) return;
  await Promise.all(valid.slice(0, excess).map((item) => rm(item.path, { force: true }).catch(() => {})));
}

/**
 * Downscale and JPEG-compress large raster images via macOS `sips` with disk caching.
 */
export async function getCompressedImagePreview(filePath, {
  size = 0,
  mtimeMs = 0,
  mimeType = "image/png",
  maxDim = 1280,
  quality = 74,
  raw = false,
  cacheDir = IMAGE_CACHE_DIR,
} = {}) {
  const original = {
    filePath,
    mimeType,
    size,
    mtimeMs,
    compressed: false,
    originalSize: size,
  };
  if (raw || size <= COMPRESS_MIN_BYTES || mimeType === "image/gif" || mimeType === "image/svg+xml" || process.platform !== "darwin") {
    return original;
  }
  if (!existsSync(SIPS_BIN)) {
    return original;
  }

  const clampedDim = Math.max(240, Math.min(2400, Math.round(Number(maxDim) || 1280)));
  const clampedQuality = Math.max(40, Math.min(90, Math.round(Number(quality) || 74)));
  const key = createHash("sha1")
    .update(`${filePath}|${size}|${Math.trunc(mtimeMs)}|${clampedDim}|${clampedQuality}`)
    .digest("hex");
  const cacheFile = resolve(cacheDir, `${key}.jpg`);

  const cachedStat = await stat(cacheFile).catch(() => null);
  if (cachedStat?.isFile() && cachedStat.size > 0 && cachedStat.size < size) {
    return {
      filePath: cacheFile,
      mimeType: "image/jpeg",
      size: cachedStat.size,
      mtimeMs: cachedStat.mtimeMs,
      compressed: true,
      originalSize: size,
    };
  }

  let pending = inFlightCompressions.get(key);
  if (!pending) {
    pending = (async () => {
      await mkdir(cacheDir, { recursive: true, mode: 0o700 });
      const tempFile = resolve(cacheDir, `${key}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 6)}.jpg`);
      try {
        await execFileAsync(
          SIPS_BIN,
          [
            "-Z", String(clampedDim),
            "-s", "format", "jpeg",
            "-s", "formatOptions", String(clampedQuality),
            filePath,
            "--out", tempFile,
          ],
          { timeout: 8_000, maxBuffer: 512 * 1024 },
        );
        const tmpStat = await stat(tempFile).catch(() => null);
        if (!tmpStat?.isFile() || tmpStat.size <= 0 || tmpStat.size >= size) {
          await rm(tempFile, { force: true }).catch(() => {});
          return original;
        }
        await rename(tempFile, cacheFile);
        void pruneImageCacheDir(cacheDir).catch(() => {});
        return {
          filePath: cacheFile,
          mimeType: "image/jpeg",
          size: tmpStat.size,
          mtimeMs: tmpStat.mtimeMs,
          compressed: true,
          originalSize: size,
        };
      } catch {
        await rm(tempFile, { force: true }).catch(() => {});
        return original;
      }
    })().finally(() => {
      inFlightCompressions.delete(key);
    });
    inFlightCompressions.set(key, pending);
  }
  return pending;
}


/**
 * Strip active scripting, DTD entities, embedded active objects, event handlers,
 * and javascript:/data:text/html URIs from SVG markup before preview delivery.
 */
export function sanitizeSvgTextForPreview(svgText = "") {
  let out = String(svgText || "");
  if (!out) return "";
  out = out
    .replace(/<!DOCTYPE\s+[^>\[<]*\[[\s\S]*?\]\s*>/gi, "")
    .replace(/<!ENTITY\b[^>]*>/gi, "")
    .replace(/<script\b[^>]*\/>/gi, "")
    .replace(/<script\b[\s\S]*?<\/script\s*>/gi, "")
    .replace(/<handler\b[^>]*\/>/gi, "")
    .replace(/<handler\b[\s\S]*?<\/handler\s*>/gi, "")
    .replace(/<(?:iframe|object|embed|applet|base)\b[\s\S]*?<\/(?:iframe|object|embed|applet|base)\s*>/gi, "")
    .replace(/<(?:iframe|object|embed|applet|base)\b[^>]*\/?>/gi, "")
    .replace(/<meta\b[^>]*http-equiv\b[^>]*\/?>/gi, "")
    .replace(/<(?:set|animate|animateTransform|animateMotion|animateColor)\b[^>]*\battributeName\s*=\s*(?:"\s*(?:on[a-z0-9_-]+|(?:xlink:)?href)\s*"|'\s*(?:on[a-z0-9_-]+|(?:xlink:)?href)\s*'|\s*(?:on[a-z0-9_-]+|(?:xlink:)?href)(?=[\s/>]))[^>]*\/?>/gi, "")
    .replace(/\s+on[a-z0-9_-]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'=<>`]+)/gi, "")
    .replace(/(\s+(?:xlink:href|href|src|action|formaction)\s*=\s*)(?:"\s*(?:javascript|vbscript|data\s*:\s*text\/html)[^"]*"|'\s*(?:javascript|vbscript|data\s*:\s*text\/html)[^']*'|\s*(?:javascript|vbscript|data\s*:\s*text\/html)[^\s>]*)/gi, '$1"#"');
  return out;
}

export function sanitizeSvgForPreview(input) {
  const raw = Buffer.isBuffer(input) ? input.toString("utf8") : String(input || "");
  return Buffer.from(sanitizeSvgTextForPreview(raw), "utf8");
}


export function isPreviewableVideoPath(filePath = "") {
  return VIDEO_EXTS.has(extname(String(filePath || "")).toLowerCase());
}

export function resolveVideoFfmpegExecutable(env = process.env) {
  const explicit = String(env?.AGENT_CONTROL_FFMPEG_BIN ?? "").trim();
  if (explicit) {
    if (/^(?:none|0|false)$/i.test(explicit)) return "";
    return existsSync(explicit) ? explicit : "";
  }
  return resolveExecutableCrossPlatform({
    binaryName: "ffmpeg",
    candidates: ["/opt/homebrew/bin/ffmpeg", "/usr/local/bin/ffmpeg", "/usr/bin/ffmpeg"],
    env,
  }) || "";
}

function resolveFfprobeFromFfmpeg(ffmpegBin = "", env = process.env) {
  const explicit = String(env?.AGENT_CONTROL_FFPROBE_BIN ?? "").trim();
  if (explicit) return existsSync(explicit) ? explicit : "";
  if (ffmpegBin && ffmpegBin.endsWith("/ffmpeg")) {
    const sibling = `${ffmpegBin.slice(0, -"/ffmpeg".length)}/ffprobe`;
    if (existsSync(sibling)) return sibling;
  }
  return resolveExecutableCrossPlatform({
    binaryName: "ffprobe",
    candidates: ["/opt/homebrew/bin/ffprobe", "/usr/local/bin/ffprobe", "/usr/bin/ffprobe"],
    env,
  }) || "";
}

export function canTranscodeVideoPreview(filePath = "", {
  env = process.env,
  platform = process.platform,
} = {}) {
  const ext = extname(String(filePath || "")).toLowerCase();
  if (!VIDEO_EXTS.has(ext)) return false;
  if (resolveVideoFfmpegExecutable(env)) return true;
  const avconvertExplicit = String(env?.AGENT_CONTROL_AVCONVERT_BIN ?? "").trim();
  if (avconvertExplicit && /^(?:none|0|false)$/i.test(avconvertExplicit)) return false;
  if (platform === "darwin" && (ext === ".mp4" || ext === ".mov")) {
    return existsSync(avconvertExplicit || AVCONVERT_BIN);
  }
  return false;
}

export function videoPreviewCacheKey(filePath, { size = 0, mtimeMs = 0 } = {}) {
  return createHash("sha1")
    .update(`${filePath}|${size}|${Math.trunc(mtimeMs)}|v1-720p`)
    .digest("hex");
}

export async function pruneVideoCacheDir(cacheDir = VIDEO_CACHE_DIR, {
  ttlMs = VIDEO_CACHE_TTL_MS,
  tmpStaleMs = VIDEO_CACHE_TMP_STALE_MS,
  maxFiles = VIDEO_CACHE_MAX_FILES,
  maxTotalBytes = VIDEO_CACHE_MAX_TOTAL_BYTES,
  keepFilePath = "",
  now = Date.now(),
} = {}) {
  const names = await readdir(cacheDir).catch(() => []);
  if (!names.length) return { deletedCount: 0, remainingCount: 0, remainingBytes: 0 };
  const survivors = [];
  let deletedCount = 0;

  for (const name of names) {
    const fullPath = resolve(cacheDir, name);
    const st = await stat(fullPath).catch(() => null);
    if (!st?.isFile()) continue;
    const isTmp = name.includes(".tmp-");
    if (isTmp) {
      if (now - st.mtimeMs > tmpStaleMs) {
        await rm(fullPath, { force: true }).catch(() => {});
        deletedCount += 1;
      }
      continue;
    }
    if (!name.endsWith(".mp4")) continue;
    if (fullPath !== keepFilePath && ttlMs > 0 && now - st.mtimeMs > ttlMs) {
      await rm(fullPath, { force: true }).catch(() => {});
      deletedCount += 1;
      continue;
    }
    survivors.push({ path: fullPath, size: st.size, mtimeMs: st.mtimeMs });
  }

  survivors.sort((a, b) => a.mtimeMs - b.mtimeMs);
  let totalBytes = survivors.reduce((acc, item) => acc + item.size, 0);
  let remainingCount = survivors.length;

  for (const item of survivors) {
    if (remainingCount <= maxFiles && totalBytes <= maxTotalBytes) break;
    if (item.path === keepFilePath) continue;
    await rm(item.path, { force: true }).catch(() => {});
    deletedCount += 1;
    remainingCount -= 1;
    totalBytes = Math.max(0, totalBytes - item.size);
  }

  return { deletedCount, remainingCount, remainingBytes: totalBytes };
}

export async function getCachedCompressedVideoPreview(filePath, {
  size = 0,
  mtimeMs = 0,
  cacheDir = VIDEO_CACHE_DIR,
  ttlMs = VIDEO_CACHE_TTL_MS,
  now = Date.now(),
} = {}) {
  const key = videoPreviewCacheKey(filePath, { size, mtimeMs });
  const cacheFile = resolve(cacheDir, `${key}.mp4`);
  const st = await stat(cacheFile).catch(() => null);
  if (!st?.isFile() || st.size <= 0) return null;
  if (ttlMs > 0 && now - st.mtimeMs > ttlMs) {
    void rm(cacheFile, { force: true }).catch(() => {});
    return null;
  }
  return {
    ready: true,
    filePath: cacheFile,
    mimeType: "video/mp4",
    size: st.size,
    mtimeMs: st.mtimeMs,
    originalSize: size,
  };
}

async function probeVideoDurationSec(filePath, ffmpegBin, env = process.env) {
  const ffprobeBin = resolveFfprobeFromFfmpeg(ffmpegBin, env);
  if (!ffprobeBin) return 0;
  try {
    const { stdout } = await execFileAsync(
      ffprobeBin,
      ["-v", "error", "-show_entries", "format=duration", "-of", "default=noprint_wrappers=1:nokey=1", filePath],
      { timeout: 6_000, maxBuffer: 64 * 1024, env },
    );
    const dur = Number.parseFloat(String(stdout || "").trim());
    return Number.isFinite(dur) && dur > 0 ? dur : 0;
  } catch {
    return 0;
  }
}

export async function ensureCompressedVideoPreview(filePath, {
  size = 0,
  mtimeMs = 0,
  cacheDir = VIDEO_CACHE_DIR,
  ttlMs = VIDEO_CACHE_TTL_MS,
  waitMs = 12_000,
  env = process.env,
  platform = process.platform,
} = {}) {
  const ext = extname(String(filePath || "")).toLowerCase();
  if (!VIDEO_EXTS.has(ext)) {
    throw Object.assign(new Error("仅支持压缩预览常见视频文件（MP4 / MOV / WebM）"), { status: 400 });
  }
  const existing = await getCachedCompressedVideoPreview(filePath, { size, mtimeMs, cacheDir, ttlMs });
  if (existing) {
    return { status: "ready", ...existing };
  }

  const ffmpegBin = resolveVideoFfmpegExecutable(env);
  const avconvertExplicit = String(env?.AGENT_CONTROL_AVCONVERT_BIN ?? "").trim();
  const avconvertDisabled = Boolean(avconvertExplicit && /^(?:none|0|false)$/i.test(avconvertExplicit));
  const avconvertBin = (!ffmpegBin && !avconvertDisabled && platform === "darwin" && (ext === ".mp4" || ext === ".mov"))
    ? (existsSync(avconvertExplicit || AVCONVERT_BIN) ? (avconvertExplicit || AVCONVERT_BIN) : "")
    : "";

  if (!ffmpegBin && !avconvertBin) {
    throw Object.assign(new Error("主机未检测到视频压缩工具（ffmpeg 或 macOS avconvert）"), { status: 501 });
  }

  const key = videoPreviewCacheKey(filePath, { size, mtimeMs });
  const cacheFile = resolve(cacheDir, `${key}.mp4`);
  let entry = inFlightVideoCompressions.get(key);

  if (!entry) {
    const startedAt = Date.now();
    const promise = (async () => {
      await mkdir(cacheDir, { recursive: true, mode: 0o700 });
      const tempFile = resolve(cacheDir, `${key}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 7)}.mp4`);
      try {
        if (ffmpegBin) {
          const durationSec = await probeVideoDurationSec(filePath, ffmpegBin, env);
          const rawTargetKbps = durationSec > 1
            ? Math.floor(((VIDEO_TARGET_PREVIEW_BYTES * 8) / durationSec) / 1000) - 96
            : 1150;
          const targetKbps = Math.max(320, Math.min(1400, rawTargetKbps));
          const bufKbps = targetKbps * 2;
          await execFileAsync(
            ffmpegBin,
            [
              "-y",
              "-i", filePath,
              "-vf", "scale='min(1280,iw)':'min(720,ih)':force_original_aspect_ratio=decrease,pad=ceil(iw/2)*2:ceil(ih/2)*2",
              "-c:v", "libx264",
              "-preset", "veryfast",
              "-crf", "28",
              "-maxrate", `${targetKbps}k`,
              "-bufsize", `${bufKbps}k`,
              "-pix_fmt", "yuv420p",
              "-movflags", "+faststart",
              "-c:a", "aac",
              "-b:a", "96k",
              "-ac", "2",
              tempFile,
            ],
            { timeout: 10 * 60_000, maxBuffer: 2 * 1024 * 1024, env },
          );
        } else {
          await execFileAsync(
            avconvertBin,
            [
              "--source", filePath,
              "--preset", "Preset960x540",
              "--output", tempFile,
              "--replace",
            ],
            { timeout: 10 * 60_000, maxBuffer: 2 * 1024 * 1024, env },
          );
        }
        const tmpStat = await stat(tempFile).catch(() => null);
        if (!tmpStat?.isFile() || tmpStat.size <= 0) {
          await rm(tempFile, { force: true }).catch(() => {});
          throw Object.assign(new Error("视频压缩未生成有效输出文件"), { status: 500 });
        }
        await rename(tempFile, cacheFile);
        const finalStat = await stat(cacheFile).catch(() => tmpStat);
        void pruneVideoCacheDir(cacheDir, { ttlMs, keepFilePath: cacheFile }).catch(() => {});
        return {
          ready: true,
          filePath: cacheFile,
          mimeType: "video/mp4",
          size: finalStat.size,
          mtimeMs: finalStat.mtimeMs,
          originalSize: size,
        };
      } catch (err) {
        await rm(tempFile, { force: true }).catch(() => {});
        const msg = String(err?.stderr || err?.message || "视频压缩失败").trim().split("\n").slice(-3).join(" ");
        throw Object.assign(new Error(`视频压缩失败：${msg.slice(0, 240)}`), { status: err?.status || 500 });
      }
    })().finally(() => {
      if (inFlightVideoCompressions.get(key)?.promise === promise) {
        inFlightVideoCompressions.delete(key);
      }
    });
    entry = { startedAt, promise };
    inFlightVideoCompressions.set(key, entry);
  }

  const effectiveWaitMs = Math.max(0, Number(waitMs) ?? 12_000);
  if (effectiveWaitMs <= 0) {
    return { status: "processing", elapsedMs: Math.max(0, Date.now() - entry.startedAt) };
  }

  let timerId = null;
  const timeoutSentinel = Symbol("video_compress_wait_timeout");
  const raced = await Promise.race([
    entry.promise,
    new Promise((res) => {
      timerId = setTimeout(() => res(timeoutSentinel), effectiveWaitMs);
      timerId.unref?.();
    }),
  ]).finally(() => {
    if (timerId) clearTimeout(timerId);
  });

  if (raced === timeoutSentinel) {
    return { status: "processing", elapsedMs: Math.max(0, Date.now() - entry.startedAt) };
  }
  return { status: "ready", ...raced };
}

export function lookupFileMimeType(filePath = "") {
  const ext = extname(String(filePath || "")).toLowerCase();
  return ALLOWED_PREVIEW_IMAGE_MIMES[ext] || EXTRA_FILE_MIME_TYPES[ext] || "application/octet-stream";
}

/**
 * Inspect file type and read bounded UTF-8 text preview (or media descriptor).
 */
export async function readPreviewableFileMeta(filePath, {
  size = 0,
  maxTextBytes = DEFAULT_MAX_TEXT_BYTES,
} = {}) {
  const ext = extname(filePath).toLowerCase();
  const mimeType = lookupFileMimeType(filePath);
  const name = basename(filePath);

  if (ALLOWED_PREVIEW_IMAGE_MIMES[ext]) {
    return { kind: "image", name, mimeType, size, truncated: false, lineCount: 0, content: "" };
  }
  if (VIDEO_EXTS.has(ext)) {
    return { kind: "video", name, mimeType, size, truncated: false, lineCount: 0, content: "" };
  }
  if (AUDIO_EXTS.has(ext)) {
    return { kind: "audio", name, mimeType, size, truncated: false, lineCount: 0, content: "" };
  }
  if (ext === ".pdf") {
    return { kind: "pdf", name, mimeType, size, truncated: false, lineCount: 0, content: "" };
  }

  const knownText = MARKDOWN_EXTS.has(ext) || TEXT_LIKE_EXTS.has(ext);
  const fh = await open(filePath, "r");
  try {
    const readLen = Math.min(Math.max(0, Number(size) || maxTextBytes), maxTextBytes);
    const buf = Buffer.allocUnsafe(readLen);
    const { bytesRead } = readLen > 0 ? await fh.read(buf, 0, readLen, 0) : { bytesRead: 0 };
    const sample = buf.subarray(0, bytesRead);
    const probeSlice = sample.subarray(0, Math.min(bytesRead, 4096));
    const hasNull = probeSlice.includes(0x00);
    if (!knownText && hasNull) {
      return { kind: "binary", name, mimeType, size, truncated: false, lineCount: 0, content: "" };
    }
    if (hasNull) {
      return { kind: "binary", name, mimeType: "application/octet-stream", size, truncated: false, lineCount: 0, content: "" };
    }
    const content = sample.toString("utf8");
    const lineCount = content ? content.split("\n").length : 0;
    const truncated = Boolean(size > maxTextBytes);
    let kind = "text";
    let language = "text";
    if (MARKDOWN_EXTS.has(ext)) {
      kind = "markdown";
      language = "markdown";
    } else if (ext === ".json" || ext === ".jsonl") {
      kind = "json";
      language = "json";
    } else if (CODE_EXT_LANGS[ext]) {
      kind = "code";
      language = CODE_EXT_LANGS[ext];
    }
    return {
      kind,
      language,
      name,
      mimeType,
      size,
      truncated,
      lineCount,
      content,
    };
  } finally {
    await fh.close().catch(() => {});
  }
}

/**
 * Inspect a local directory and return sorted visible child entries for preview.
 */
export async function readPreviewableDirectoryMeta(dirPath, { maxEntries = 200 } = {}) {
  const dirReal = await realpath(dirPath).catch(() => resolve(dirPath));
  const dirents = await readdir(dirPath, { withFileTypes: true });
  const visible = [];
  for (const entry of dirents) {
    const name = entry?.name || "";
    if (!name || name === ".DS_Store") continue;
    const fullPath = resolve(dirPath, name);
    if (isBlockedPreviewFile(fullPath)) continue;
    if (typeof entry.isSymbolicLink === "function" && entry.isSymbolicLink()) {
      const targetReal = await realpath(fullPath).catch(() => "");
      if (!targetReal || isBlockedPreviewFile(targetReal) || !isSubpathOrEqual(dirReal, targetReal)) {
        continue;
      }
    }
    visible.push({
      name,
      fullPath,
      isDirHint: Boolean(entry.isDirectory()),
    });
  }
  visible.sort((a, b) => {
    if (a.isDirHint !== b.isDirHint) return a.isDirHint ? -1 : 1;
    return a.name.localeCompare(b.name, "zh-CN");
  });

  const entryCount = visible.length;
  const sliced = visible.slice(0, Math.max(1, Number(maxEntries) || 200));
  const entries = await Promise.all(
    sliced.map(async (item) => {
      const st = await stat(item.fullPath).catch(() => null);
      const isDir = item.isDirHint || Boolean(st?.isDirectory());
      return {
        name: item.name,
        kind: isDir ? "directory" : "file",
        size: isDir ? 0 : (st?.size || 0),
        path: item.fullPath,
      };
    }),
  );

  entries.sort((a, b) => {
    if (a.kind !== b.kind) return a.kind === "directory" ? -1 : 1;
    return a.name.localeCompare(b.name, "zh-CN");
  });

  return {
    kind: "directory",
    language: "",
    name: basename(dirPath) || dirPath,
    mimeType: "inode/directory",
    size: 0,
    truncated: entryCount > entries.length,
    lineCount: 0,
    content: "",
    entryCount,
    entries,
  };
}
