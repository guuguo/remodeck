import { apiUrl } from "./api-client.js?v=20261218d";

function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

const CHART_PALETTE = ["#38bdf8", "#34d399", "#a78bfa", "#fbbf24", "#fb7185", "#60a5fa", "#f472b6"];

export function isVisualCodeLang(lang = "") {
  const clean = String(lang || "").trim().toLowerCase();
  return clean === "ac-view" || clean === "remodeck-view" || clean === "visual-card";
}

function defaultTitleForType(type = "") {
  switch (String(type).toLowerCase()) {
    case "metrics": return "关键指标大盘";
    case "chart": return "数据图表";
    case "table": return "数据明细";
    case "media": return "音视频与产物预览";
    case "files": return "关联文件与源码预览";
    case "panel": return "交互控制面板";
    case "html":
    case "sandbox": return "自定义画布";
    default: return "视觉展台";
  }
}

export function parseVisualSpec(rawText = "") {
  const trimmed = String(rawText || "").trim();
  if (!trimmed) return null;
  try {
    const parsed = JSON.parse(trimmed);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    if (Array.isArray(parsed.blocks) && parsed.blocks.length > 0) {
      return {
        title: String(parsed.title || "视觉面板").trim(),
        subtitle: String(parsed.subtitle || "").trim(),
        blocks: parsed.blocks.filter((b) => b && typeof b === "object"),
      };
    }
    if (parsed.type) {
      return {
        title: String(parsed.title || defaultTitleForType(parsed.type)).trim(),
        subtitle: String(parsed.subtitle || "").trim(),
        blocks: [parsed],
      };
    }
    return null;
  } catch {
    return null;
  }
}

function resolveMediaTargetPath(rawSrc, cwd) {
  const absolute = /^(?:\/|[a-zA-Z]:[\\/])/;
  if (!absolute.test(cwd) || absolute.test(rawSrc) || /^(?:https?:\/\/|file:\/\/|\.\/api\/)/i.test(rawSrc)) return rawSrc;
  return cwd.replace(/[\\/]+$/, "") + "/" + rawSrc.replace(/^\.[\\/]/, "");
}

function inferThreadIdFromThreads(cwd, targetPath, threads, fallbackThreadId = "") {
  if (!Array.isArray(threads)) return fallbackThreadId;
  const normalize = (path) => String(path || "").trim().replace(/\\/g, "/").replace(/\/+$/, "");
  const underDir = (base, target) => Boolean(base && target && (target === base || target.startsWith(base + "/")));
  const isAbsPath = (path) => /^(?:\/|[a-zA-Z]:[\\/])/.test(String(path || "").trim());
  const dir = normalize(cwd);
  const target = normalize(targetPath);
  const fallbackOwnerCwd = fallbackThreadId
    ? normalize(threads.find((th) => th?.id === fallbackThreadId)?.cwd)
    : "";

  if (target && isAbsPath(target)) {
    if (fallbackThreadId && underDir(fallbackOwnerCwd, target)) return fallbackThreadId;
    let best = null;
    let bestLen = -1;
    for (const th of threads) {
      if (!th?.id || !th.cwd) continue;
      const base = normalize(th.cwd);
      if (underDir(base, target) && base.length > bestLen) {
        best = th;
        bestLen = base.length;
      }
    }
    if (best) return best.id;
  }

  if (dir) {
    if (fallbackThreadId && fallbackOwnerCwd === dir) return fallbackThreadId;
    const exact = threads.find((th) => th?.id && th.cwd && normalize(th.cwd) === dir);
    if (exact) return exact.id;
  }

  return fallbackThreadId;
}

function resolveMediaHref(item = {}, { threadId: fallbackThreadId = "", threads = null } = {}) {
  const rawSrc = String(item.src || item.url || item.path || "").trim();
  if (!rawSrc || /^https?:\/\//i.test(rawSrc)) return { href: rawSrc, rawRef: rawSrc };
  const apiMatch = rawSrc.match(/^\.?(\/api\/thread\/(?:file|image))\?([^#]*)/);
  const params = new URLSearchParams(apiMatch?.[2]);
  const apiPath = params.get("path");
  const rawRef = apiPath || rawSrc;
  const cwd = String((apiPath && params.get("cwd")) || item.cwd || "").trim();
  const resolvedPath = resolveMediaTargetPath(rawRef, cwd);
  const threadId = String((apiPath && params.get("threadId")) || item.threadId || inferThreadIdFromThreads(cwd, resolvedPath, threads, fallbackThreadId) || "").trim();
  if (!apiPath && (rawSrc.startsWith("./api/") || rawSrc.startsWith("/api/"))) {
    return { href: apiUrl(rawSrc.startsWith("/") ? "." + rawSrc : rawSrc), rawRef, resolvedPath, threadId };
  }
  const isImage = item.kind === "image" || /\.(?:png|jpe?g|webp|gif|svg)(?:\?|$)/i.test(rawRef);
  const endpoint = apiPath ? "." + apiMatch[1] : (isImage ? "./api/thread/image" : "./api/thread/file");
  params.set("path", resolvedPath);
  if (threadId) params.set("threadId", threadId);
  if (cwd) params.set("cwd", cwd);
  const mode = params.get("mode");
  if (endpoint === "./api/thread/file" && (!mode || mode === "meta")) {
    params.set("mode", item.compressed && !isImage ? "compressed" : "raw");
  }
  return { href: apiUrl(endpoint) + "?" + params.toString(), rawRef, resolvedPath, threadId };
}

function renderMetricsBlockHtml(block = {}) {
  const items = Array.isArray(block.items) ? block.items.slice(0, 12) : [];
  if (!items.length) return "";
  return '<div class="acv-metrics-grid">' + items.map((it) => {
    const tone = ["good", "warn", "urgent", "accent"].includes(it.tone) ? ("is-" + it.tone) : "";
    return '<div class="acv-metric-card ' + tone + '">'
      + '<span class="acv-metric-label">' + escapeHtml(it.label || "") + "</span>"
      + '<div class="acv-metric-val-row">'
      + '<strong class="acv-metric-val">' + escapeHtml(it.value ?? "") + "</strong>"
      + (it.unit ? ('<span class="acv-metric-unit">' + escapeHtml(it.unit) + "</span>") : "")
      + (it.delta ? ('<span class="acv-metric-delta">' + escapeHtml(it.delta) + "</span>") : "")
      + "</div>"
      + (it.hint ? ('<span class="acv-metric-hint">' + escapeHtml(it.hint) + "</span>") : "")
      + "</div>";
  }).join("") + "</div>";
}

function renderChartBlockHtml(block = {}) {
  const rawItems = Array.isArray(block.items) ? block.items : (Array.isArray(block.data) ? block.data : []);
  const items = rawItems.map((it, idx) => ({
    label: String(it?.label ?? it?.name ?? ("项" + (idx + 1))),
    value: Number(it?.value ?? it?.count ?? 0) || 0,
    displayValue: it?.displayValue !== undefined ? String(it.displayValue) : "",
    detail: String(it?.detail || ""),
    color: /^#[0-9a-f]{3,8}$/i.test(String(it?.color || "")) ? String(it.color) : CHART_PALETTE[idx % CHART_PALETTE.length],
  })).slice(0, 16);
  if (!items.length) return "";
  const chartType = String(block.chartType || block.variant || "hbar").toLowerCase();
  const maxVal = Math.max(1, ...items.map((x) => Math.abs(x.value)));
  const unit = String(block.unit || "");
  const headHtml = block.heading ? ('<div class="acv-subhead">' + escapeHtml(block.heading) + "</div>") : "";

  if (chartType === "donut" || chartType === "pie") {
    const total = Math.max(0.0001, items.reduce((acc, x) => acc + Math.max(0, x.value), 0));
    const r = 42;
    const c = 2 * Math.PI * r;
    let offset = 0;
    const arcs = items.map((it) => {
      const frac = Math.max(0, it.value) / total;
      const len = frac * c;
      const svgArc = '<circle cx="56" cy="56" r="' + r + '" fill="none" stroke="' + escapeHtml(it.color) + '" stroke-width="15" stroke-dasharray="' + len.toFixed(2) + " " + (c - len).toFixed(2) + '" stroke-dashoffset="' + (-offset).toFixed(2) + '" transform="rotate(-90 56 56)"/>';
      offset += len;
      return { ...it, pct: Math.round(frac * 1000) / 10, svgArc };
    });
    return '<div class="acv-chart-wrap is-donut">' + headHtml
      + '<div class="acv-donut-row"><svg class="acv-donut-svg" viewBox="0 0 112 112" width="112" height="112" role="img">'
      + '<circle cx="56" cy="56" r="' + r + '" fill="none" stroke="rgba(148,163,184,0.16)" stroke-width="15"/>'
      + arcs.map((a) => a.svgArc).join("") + "</svg>"
      + '<div class="acv-donut-legend">' + arcs.map((a) => (
        '<div class="acv-legend-item"><span class="acv-legend-dot" style="background:' + escapeHtml(a.color) + '"></span>'
        + '<span class="acv-legend-name">' + escapeHtml(a.label) + "</span>"
        + '<strong class="acv-legend-val">' + escapeHtml(a.displayValue || (a.value + unit)) + " (" + a.pct + "%)</strong></div>"
      )).join("") + "</div></div></div>";
  }

  if (chartType === "line" || chartType === "trend") {
    const w = 360, h = 124, padX = 20, padY = 18;
    const stepX = items.length > 1 ? (w - padX * 2) / (items.length - 1) : 0;
    const pts = items.map((it, idx) => ({
      x: padX + idx * stepX,
      y: h - padY - (Math.max(0, it.value) / maxVal) * (h - padY * 2),
      ...it,
    }));
    const poly = pts.map((p) => p.x.toFixed(1) + "," + p.y.toFixed(1)).join(" ");
    const area = pts.length > 1
      ? ("M " + pts[0].x.toFixed(1) + " " + (h - padY) + " L " + pts.map((p) => p.x.toFixed(1) + " " + p.y.toFixed(1)).join(" L ") + " L " + pts[pts.length - 1].x.toFixed(1) + " " + (h - padY) + " Z")
      : "";
    return '<div class="acv-chart-wrap is-line">' + headHtml
      + '<svg class="acv-line-svg" viewBox="0 0 ' + w + " " + h + '" preserveAspectRatio="none" role="img">'
      + (area ? ('<path d="' + area + '" fill="rgba(56,189,248,0.16)"/>') : "")
      + '<polyline fill="none" stroke="#38bdf8" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" points="' + poly + '"/>'
      + pts.map((p) => '<circle cx="' + p.x.toFixed(1) + '" cy="' + p.y.toFixed(1) + '" r="3.4" fill="#38bdf8"><title>' + escapeHtml(p.label + ": " + (p.displayValue || (p.value + unit))) + "</title></circle>").join("")
      + "</svg>"
      + '<div class="acv-line-labels"><span>' + escapeHtml(pts[0]?.label || "") + "</span>"
      + (pts.length > 2 ? ("<span>" + escapeHtml(pts[Math.floor(pts.length / 2)]?.label || "") + "</span>") : "")
      + (pts.length > 1 ? ("<span>" + escapeHtml(pts[pts.length - 1]?.label || "") + "</span>") : "")
      + "</div></div>";
  }

  return '<div class="acv-chart-wrap is-hbar">' + headHtml + '<div class="acv-hbar-list">'
    + items.map((it) => {
      const pct = Math.max(2, Math.min(100, Math.round((Math.max(0, it.value) / maxVal) * 100)));
      return '<div class="acv-hbar-row"><div class="acv-hbar-top">'
        + '<span class="acv-hbar-label">' + escapeHtml(it.label) + "</span>"
        + '<strong class="acv-hbar-val">' + escapeHtml(it.displayValue || (it.value + unit)) + (it.detail ? (" <small>" + escapeHtml(it.detail) + "</small>") : "") + "</strong></div>"
        + '<div class="acv-hbar-track"><div class="acv-hbar-fill" style="width:' + pct + "%;background:" + escapeHtml(it.color) + '"></div></div></div>';
    }).join("") + "</div></div>";
}

function renderTableBlockHtml(block = {}) {
  const columns = Array.isArray(block.columns) ? block.columns.slice(0, 10) : [];
  const rows = Array.isArray(block.rows) ? block.rows.slice(0, 30) : [];
  if (!columns.length && !rows.length) return "";
  const headHtml = block.heading ? ('<div class="acv-subhead">' + escapeHtml(block.heading) + "</div>") : "";
  return '<div class="acv-table-wrap">' + headHtml + '<table class="acv-table">'
    + (columns.length ? ("<thead><tr>" + columns.map((c) => "<th>" + escapeHtml(c) + "</th>").join("") + "</tr></thead>") : "")
    + "<tbody>" + rows.map((r) => "<tr>" + (Array.isArray(r) ? r : Object.values(r || {})).slice(0, 10).map((cell) => "<td>" + escapeHtml(cell) + "</td>").join("") + "</tr>").join("") + "</tbody></table></div>";
}

function mediaItems(block) {
  return Array.isArray(block.items) ? block.items.slice(0, 12) : (block.src || block.path || block.url ? [block] : []);
}

function renderMediaBlockHtml(block = {}, ctx = {}) {
  const items = mediaItems(block);
  if (!items.length) return "";
  return '<div class="acv-media-grid">' + items.map((it) => {
    const { href, rawRef, resolvedPath, threadId } = resolveMediaHref(it, ctx);
    if (!href) return "";
    const kind = it.kind || (/\.(?:mp4|webm|mov)(?:\?|$)/i.test(rawRef) ? "video" : (/\.(?:mp3|wav|m4a|ogg)(?:\?|$)/i.test(rawRef) ? "audio" : "image"));
    const title = String(it.title || it.label || rawRef.split("/").pop() || "媒体预览");
    const local = !/^https?:\/\//i.test(rawRef);
    const attrs = local ? ' data-acv-media-kind="' + escapeHtml(kind) + '" data-acv-thread-id="' + escapeHtml(threadId) + '" data-acv-file-path="' + escapeHtml(resolvedPath) + '"' : "";
    const openBtn = local && threadId && resolvedPath ? '<button type="button" class="acv-media-open-btn" data-acv-open-file="1">弹窗预览</button>' : "";
    const caption = '<div class="acv-media-cap-row"><strong>' + escapeHtml(title) + "</strong>" + openBtn + "</div>"
      + (it.caption ? ("<span>" + escapeHtml(it.caption) + "</span>") : "");
    if (kind === "video") {
      return '<figure class="acv-media-card is-video"' + attrs + '><div class="acv-media-stage"><video class="acv-video" controls playsinline preload="metadata" src="' + escapeHtml(href) + '"></video>'
        + '<div class="acv-media-fallback" hidden></div></div><figcaption class="acv-media-cap">' + caption + "</figcaption></figure>";
    }
    if (kind === "audio") {
      return '<div class="acv-media-card is-audio"' + attrs + '><div class="acv-audio-head">' + caption + "</div>"
        + '<audio class="acv-audio" controls preload="metadata" src="' + escapeHtml(href) + '"></audio></div>';
    }
    return '<figure class="acv-media-card is-image"' + attrs + '><a href="' + escapeHtml(href) + '" target="_blank" rel="noopener noreferrer" class="acv-img-link"><img class="acv-img" loading="lazy" src="' + escapeHtml(href) + '" alt="' + escapeHtml(title) + '" /></a>'
      + '<figcaption class="acv-media-cap">' + caption + "</figcaption></figure>";
  }).join("") + "</div>";
}

function splitVisualFileAnchor(rawPath = "") {
  let clean = String(rawPath || "").trim();
  let line = 0;
  let anchorLabel = "";
  const hashMatch = clean.match(/#L(\d+)(?:-L?\d+)?$/i);
  if (hashMatch) {
    line = Number(hashMatch[1]) || 0;
    anchorLabel = hashMatch[0];
    clean = clean.slice(0, hashMatch.index);
  } else {
    const colonMatch = clean.match(/:(\d+)(?::\d+)?$/);
    if (colonMatch) {
      line = Number(colonMatch[1]) || 0;
      anchorLabel = line ? ("#L" + line) : "";
      clean = clean.slice(0, colonMatch.index);
    }
  }
  if (/^file:\/\//i.test(clean)) {
    try {
      const u = new URL(clean);
      clean = decodeURIComponent(u.pathname || "");
      if (/^\/[A-Za-z]:(?:\/|$)/.test(clean)) clean = clean.slice(1);
    } catch {}
  }
  return { cleanPath: clean.trim(), line, anchorLabel };
}

function renderFilesBlockHtml(block = {}, ctx = {}) {
  const rawList = Array.isArray(block.items) ? block.items : (Array.isArray(block.files) ? block.files : []);
  const items = rawList
    .map((entry) => (typeof entry === "string" ? { path: entry } : entry))
    .filter((entry) => entry && typeof entry === "object" && (entry.path || entry.src || entry.file))
    .slice(0, 24);
  if (!items.length) return "";
  const headHtml = block.heading ? ('<div class="acv-subhead">' + escapeHtml(block.heading) + "</div>") : "";
  const cards = items.map((it) => {
    const rawRef = String(it.path || it.src || it.file || "").trim();
    const { cleanPath, line: parsedLine, anchorLabel } = splitVisualFileAnchor(rawRef);
    if (!cleanPath) return "";
    const line = Number(it.line) || parsedLine || 0;
    const cwd = String(it.cwd || block.cwd || "").trim();
    const resolvedPath = resolveMediaTargetPath(cleanPath, cwd);
    const threadId = String(it.threadId || block.threadId || inferThreadIdFromThreads(cwd, resolvedPath, ctx.threads, ctx.threadId) || "").trim();
    const slashNorm = cleanPath.replace(/\\/g, "/");
    const parts = slashNorm.split("/").filter(Boolean);
    const fileName = String(it.label || it.title || parts[parts.length - 1] || cleanPath);
    const dirHint = String(it.detail ?? (parts.length > 1 ? parts.slice(0, -1).join("/") : ""));
    const extMatch = fileName.match(/\.([a-z0-9]{1,8})$/i);
    const extLabel = (extMatch ? extMatch[1] : "FILE").toUpperCase();
    const tone = ["good", "warn", "urgent", "accent"].includes(it.tone) ? (" is-" + it.tone) : "";
    const badgeText = String(it.badge || (line ? ("#L" + line) : (anchorLabel || ""))).trim();
    const attrs = ' data-local-file-path="' + escapeHtml(resolvedPath) + '"'
      + (line > 0 ? (' data-local-file-line="' + line + '"') : "")
      + (threadId ? (' data-local-file-thread-id="' + escapeHtml(threadId) + '"') : "");
    return '<button type="button" class="acv-file-card' + tone + '"' + attrs + ' title="点击预览 ' + escapeHtml(cleanPath + (line ? ("#L" + line) : "")) + '">'
      + '<span class="acv-file-ext">' + escapeHtml(extLabel) + "</span>"
      + '<span class="acv-file-main">'
      + '<strong class="acv-file-name">' + escapeHtml(fileName) + "</strong>"
      + (dirHint ? ('<span class="acv-file-meta">' + escapeHtml(dirHint) + "</span>") : "")
      + "</span>"
      + (badgeText ? ('<span class="acv-file-badge">' + escapeHtml(badgeText) + "</span>") : "")
      + "</button>";
  }).filter(Boolean).join("");
  if (!cards) return "";
  return '<div class="acv-files-wrap">' + headHtml + '<div class="acv-files-grid">' + cards + "</div></div>";
}

function renderPanelBlockHtml(block = {}) {
  const actions = Array.isArray(block.actions) ? block.actions.slice(0, 8) : [];
  const kv = Array.isArray(block.fields) ? block.fields.slice(0, 8) : [];
  return '<div class="acv-panel-box">'
    + (block.description ? ('<p class="acv-panel-desc">' + escapeHtml(block.description) + "</p>") : "")
    + (kv.length ? ('<div class="acv-panel-fields">' + kv.map((f) => '<div class="acv-panel-field"><span>' + escapeHtml(f.label || "") + "</span><strong>" + escapeHtml(f.value ?? "") + "</strong></div>").join("") + "</div>") : "")
    + (actions.length ? ('<div class="acv-panel-actions">' + actions.map((act) => {
      const label = escapeHtml(act.label || "执行");
      const cls = act.primary ? "btn-primary btn-xs" : "mo-ctrl-btn";
      if (act.threadId) return '<button type="button" class="' + cls + '" data-acv-panel-action="1" data-board-open-thread="' + escapeHtml(act.threadId) + '">' + label + "</button>";
      if (act.topicId) return '<button type="button" class="' + cls + '" data-acv-panel-action="1" data-sprite-focus-topic="' + escapeHtml(act.topicId) + '">' + label + "</button>";
      if (act.url && /^https?:\/\//i.test(String(act.url))) return '<a class="' + cls + '" data-acv-panel-action="1" href="' + escapeHtml(act.url) + '" target="_blank" rel="noopener noreferrer">' + label + " ↗</a>";
      const prompt = String(act.prompt || act.say || act.label || "").trim();
      const targetAttr = act.target ? (' data-acv-panel-target="' + escapeHtml(String(act.target).toLowerCase()) + '"') : "";
      return '<button type="button" class="' + cls + '" data-acv-panel-action="1"' + targetAttr + ' data-sprite-say="' + escapeHtml(prompt) + '">' + label + "</button>";
    }).join("") + "</div>") : "")
    + "</div>";
}

function renderSandboxHtmlBlock(block = {}) {
  const rawHtml = String(block.html || block.code || "").trim();
  if (!rawHtml) return "";
  const height = Math.max(120, Math.min(680, Number(block.height) || 260));
  const wrappedSrcdoc = '<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src \'none\'; script-src \'unsafe-inline\'; style-src \'unsafe-inline\'; img-src data: https:; media-src data: https:;"><style>:root{color-scheme:dark light;}body{margin:0;padding:12px;font:13.5px/1.5 -apple-system,BlinkMacSystemFont,sans-serif;background:transparent;color:#e2e8f0;}</style></head><body>' + rawHtml + "</body></html>";
  return '<div class="acv-sandbox-wrap"><iframe class="acv-sandbox-frame" sandbox="allow-scripts" referrerpolicy="no-referrer" style="height:' + height + 'px" srcdoc="' + escapeHtml(wrappedSrcdoc) + '" title="' + escapeHtml(block.title || "沙箱画布") + '"></iframe></div>';
}

function renderSingleBlockInnerHtml(block = {}, ctx = {}) {
  const t = String(block.type || "").toLowerCase();
  if (t === "metrics") return renderMetricsBlockHtml(block);
  if (t === "chart") return renderChartBlockHtml(block);
  if (t === "table") return renderTableBlockHtml(block);
  if (t === "media") return renderMediaBlockHtml(block, ctx);
  if (t === "files") return renderFilesBlockHtml(block, ctx);
  if (t === "panel") return renderPanelBlockHtml(block);
  if (t === "html" || t === "sandbox") return renderSandboxHtmlBlock(block);
  return "";
}

// renderTurnHtml 不转发 threads，仅在本次同步渲染期间提供会话列表。
let turnThreads = null;
export function withVisualThreads(threads, render) {
  const previous = turnThreads;
  turnThreads = threads;
  try {
    return render();
  } finally {
    turnThreads = previous;
  }
}

export function renderVisualCodeFenceHtml(rawCode = "", { closed = true, showStageButton = true, threadId = "", threads = null } = {}) {
  if (!closed) {
    return '<div class="acv-card is-streaming" data-visual-card="1"><div class="acv-card-head"><span class="acv-card-badge">视觉展台</span><strong>正在生成可视化面板…</strong></div></div>';
  }
  const spec = parseVisualSpec(rawCode);
  if (!spec) {
    return '<div class="md-code-block"><div class="md-code-head"><span class="md-code-lang">ac-view</span><button type="button" class="md-copy-btn" data-copy-code title="复制代码">复制</button></div><pre class="md-pre" data-lang="ac-view"><code>' + escapeHtml(rawCode) + "</code></pre></div>";
  }
  const inner = spec.blocks.map((b) => renderSingleBlockInnerHtml(b, { threadId, threads: threads ?? turnThreads })).filter(Boolean).join("");
  if (!inner) {
    return '<div class="md-code-block"><pre class="md-pre"><code>' + escapeHtml(rawCode) + "</code></pre></div>";
  }
  const encodedSpec = encodeURIComponent(rawCode.trim());
  const threadAttr = ' data-visual-thread-id="' + escapeHtml(threadId) + '"';
  return '<section class="acv-card" data-visual-card="1" data-visual-spec="' + escapeHtml(encodedSpec) + '"' + threadAttr + '>'
    + '<header class="acv-card-head"><div class="acv-card-titles"><span class="acv-card-badge">展台</span><strong>' + escapeHtml(spec.title || "视觉面板") + "</strong>"
    + (spec.subtitle ? ('<span class="acv-card-sub">' + escapeHtml(spec.subtitle) + "</span>") : "")
    + "</div>"
    + (showStageButton ? ('<button type="button" class="mo-ctrl-btn acv-expand-btn" data-sprite-action="open-visual-spec" data-visual-raw="' + escapeHtml(encodedSpec) + '"' + threadAttr + ' title="放大查看可视化展台卡片">展台放大</button>') : "")
    + '</header><div class="acv-card-body">' + inner + "</div></section>";
}

export function extractVisualEntriesFromState(messages = [], threads = []) {
  const entries = [];
  const fenceRe = /```(?:ac-view|remodeck-view|visual-card)\s*\n([\s\S]*?)```/gi;
  const msgList = Array.isArray(messages) ? messages : [];
  for (let i = msgList.length - 1; i >= 0; i -= 1) {
    const m = msgList[i];
    if (!m || m.role === "user" || !m.text) continue;
    for (const match of String(m.text).matchAll(fenceRe)) {
      const raw = match[1]?.trim();
      const spec = parseVisualSpec(raw);
      if (spec) {
        entries.push({
          id: "msg-" + (m.id || i) + "-" + entries.length,
          title: spec.title || "视觉面板",
          subtitle: spec.subtitle || "总管生成",
          rawSpec: raw,
          threadId: m.threadId || "",
        });
      }
    }
  }
  for (const th of (Array.isArray(threads) ? threads : []).slice(0, 20)) {
    const fps = Array.isArray(th?.footprints) ? th.footprints : [];
    const mediaFiles = fps.filter((f) => /\.(?:mp4|webm|mov|mp3|wav|m4a|svg)$/i.test(String(f || "")));
    if (mediaFiles.length > 0 && entries.length < 12) {
      const specObj = {
        title: th.title || "会话媒体产出",
        subtitle: th.cwd ? String(th.cwd).split("/").pop() : "产出预览",
        type: "media",
        items: mediaFiles.slice(0, 4).map((fp) => ({
          path: fp,
          cwd: th.cwd || "",
          threadId: th.id || "",
          title: String(fp).split("/").pop(),
        })),
      };
      entries.push({
        id: "th-" + th.id,
        title: specObj.title,
        subtitle: specObj.subtitle,
        rawSpec: JSON.stringify(specObj),
        threadId: th.id || "",
      });
    }
  }
  return entries.slice(0, 12);
}

export const VISUAL_MEDIA_SELECTOR = "video.acv-video, video.file-preview-video, audio.acv-audio, audio.file-preview-audio";

export function isVisualMediaElement(el) {
  if (!el || typeof el !== "object") return false;
  if (typeof el.matches === "function") {
    try {
      return Boolean(el.matches(VISUAL_MEDIA_SELECTOR));
    } catch {}
  }
  const tag = String(el.tagName || "").toUpperCase();
  const hasClass = (cls) => Boolean(el.classList?.contains?.(cls));
  if (tag === "VIDEO") return hasClass("acv-video") || hasClass("file-preview-video");
  if (tag === "AUDIO") return hasClass("acv-audio") || hasClass("file-preview-audio");
  return false;
}

export function pauseOtherVisualMedia(activeMedia = null, root = typeof document !== "undefined" ? document : null) {
  if (!root || typeof root.querySelectorAll !== "function") return 0;
  let pausedCount = 0;
  for (const media of root.querySelectorAll(VISUAL_MEDIA_SELECTOR)) {
    if (!media || media === activeMedia || media.paused) continue;
    try {
      media.pause?.();
      pausedCount += 1;
    } catch {}
  }
  return pausedCount;
}

function resolveFullscreenVisualMedia(doc) {
  const fsEl = doc?.fullscreenElement || doc?.webkitFullscreenElement || null;
  if (!fsEl) return null;
  if (isVisualMediaElement(fsEl)) return fsEl;
  if (typeof fsEl.closest === "function" && fsEl.closest(".acv-media-stage, .file-preview-media-wrap")) {
    return fsEl.querySelector?.(VISUAL_MEDIA_SELECTOR) || null;
  }
  return null;
}

export function bindVisualMediaExclusivity(doc = typeof document !== "undefined" ? document : null) {
  if (!doc || typeof doc.addEventListener !== "function") return () => {};
  const onPlay = (e) => {
    if (isVisualMediaElement(e?.target)) pauseOtherVisualMedia(e.target, doc);
  };
  const onFullscreenChange = () => {
    const active = resolveFullscreenVisualMedia(doc);
    if (active) pauseOtherVisualMedia(active, doc);
  };
  const onMediaZoom = (e) => {
    if (isVisualMediaElement(e?.target)) pauseOtherVisualMedia(e.target, doc);
  };
  doc.addEventListener("play", onPlay, true);
  doc.addEventListener("fullscreenchange", onFullscreenChange);
  doc.addEventListener("webkitfullscreenchange", onFullscreenChange);
  doc.addEventListener("webkitbeginfullscreen", onMediaZoom, true);
  doc.addEventListener("enterpictureinpicture", onMediaZoom, true);
  return () => {
    doc.removeEventListener?.("play", onPlay, true);
    doc.removeEventListener?.("fullscreenchange", onFullscreenChange);
    doc.removeEventListener?.("webkitfullscreenchange", onFullscreenChange);
    doc.removeEventListener?.("webkitbeginfullscreen", onMediaZoom, true);
    doc.removeEventListener?.("enterpictureinpicture", onMediaZoom, true);
  };
}
