import { apiUrl } from "./api-client.js?v=20261211sidebard";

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

function resolveMediaHref(item = {}) {
  const rawSrc = String(item.src || item.url || item.path || "").trim();
  if (!rawSrc) return "";
  if (/^https?:\/\//i.test(rawSrc)) return rawSrc;
  if (rawSrc.startsWith("./api/") || rawSrc.startsWith("/api/")) {
    return apiUrl(rawSrc.startsWith("/") ? "." + rawSrc : rawSrc);
  }
  const cwd = String(item.cwd || "").trim();
  const threadId = String(item.threadId || "").trim();
  const isImage = item.kind === "image" || /\.(?:png|jpe?g|webp|gif|svg)$/i.test(rawSrc);
  const endpoint = isImage ? "./api/thread/image" : "./api/thread/file";
  const params = new URLSearchParams();
  params.set("path", rawSrc);
  if (threadId) params.set("threadId", threadId);
  if (cwd) params.set("cwd", cwd);
  if (item.compressed) params.set("mode", "compressed");
  return apiUrl(endpoint) + "?" + params.toString();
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

function renderMediaBlockHtml(block = {}) {
  const items = Array.isArray(block.items) ? block.items.slice(0, 12) : (block.src || block.path || block.url ? [block] : []);
  if (!items.length) return "";
  return '<div class="acv-media-grid">' + items.map((it) => {
    const href = resolveMediaHref(it);
    if (!href) return "";
    const rawRef = String(it.src || it.url || it.path || "");
    const kind = it.kind || (/\.(?:mp4|webm|mov)(?:\?|$)/i.test(rawRef) ? "video" : (/\.(?:mp3|wav|m4a|ogg)(?:\?|$)/i.test(rawRef) ? "audio" : "image"));
    const title = String(it.title || it.label || rawRef.split("/").pop() || "媒体预览");
    if (kind === "video") {
      return '<figure class="acv-media-card is-video"><video class="acv-video" controls playsinline preload="metadata" src="' + escapeHtml(href) + '"></video>'
        + '<figcaption class="acv-media-cap"><strong>' + escapeHtml(title) + "</strong>" + (it.caption ? ("<span>" + escapeHtml(it.caption) + "</span>") : "") + "</figcaption></figure>";
    }
    if (kind === "audio") {
      return '<div class="acv-media-card is-audio"><div class="acv-audio-head"><strong>' + escapeHtml(title) + "</strong>" + (it.caption ? ("<span>" + escapeHtml(it.caption) + "</span>") : "") + "</div>"
        + '<audio class="acv-audio" controls preload="metadata" src="' + escapeHtml(href) + '"></audio></div>';
    }
    return '<figure class="acv-media-card is-image"><a href="' + escapeHtml(href) + '" target="_blank" rel="noopener noreferrer" class="acv-img-link"><img class="acv-img" loading="lazy" src="' + escapeHtml(href) + '" alt="' + escapeHtml(title) + '" /></a>'
      + '<figcaption class="acv-media-cap"><strong>' + escapeHtml(title) + "</strong>" + (it.caption ? ("<span>" + escapeHtml(it.caption) + "</span>") : "") + "</figcaption></figure>";
  }).join("") + "</div>";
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
      if (act.threadId) return '<button type="button" class="' + cls + '" data-board-open-thread="' + escapeHtml(act.threadId) + '">' + label + "</button>";
      if (act.topicId) return '<button type="button" class="' + cls + '" data-sprite-focus-topic="' + escapeHtml(act.topicId) + '">' + label + "</button>";
      if (act.url && /^https?:\/\//i.test(String(act.url))) return '<a class="' + cls + '" href="' + escapeHtml(act.url) + '" target="_blank" rel="noopener noreferrer">' + label + " ↗</a>";
      const prompt = String(act.prompt || act.say || act.label || "").trim();
      return '<button type="button" class="' + cls + '" data-sprite-say="' + escapeHtml(prompt) + '">' + label + "</button>";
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

function renderSingleBlockInnerHtml(block = {}) {
  const t = String(block.type || "").toLowerCase();
  if (t === "metrics") return renderMetricsBlockHtml(block);
  if (t === "chart") return renderChartBlockHtml(block);
  if (t === "table") return renderTableBlockHtml(block);
  if (t === "media") return renderMediaBlockHtml(block);
  if (t === "panel") return renderPanelBlockHtml(block);
  if (t === "html" || t === "sandbox") return renderSandboxHtmlBlock(block);
  return "";
}

export function renderVisualCodeFenceHtml(rawCode = "", { closed = true, showStageButton = true } = {}) {
  if (!closed) {
    return '<div class="acv-card is-streaming" data-visual-card="1"><div class="acv-card-head"><span class="acv-card-badge">视觉展台</span><strong>正在生成可视化面板…</strong></div></div>';
  }
  const spec = parseVisualSpec(rawCode);
  if (!spec) {
    return '<div class="md-code-block"><div class="md-code-head"><span class="md-code-lang">ac-view</span><button type="button" class="md-copy-btn" data-copy-code title="复制代码">复制</button></div><pre class="md-pre" data-lang="ac-view"><code>' + escapeHtml(rawCode) + "</code></pre></div>";
  }
  const inner = spec.blocks.map((b) => renderSingleBlockInnerHtml(b)).filter(Boolean).join("");
  if (!inner) {
    return '<div class="md-code-block"><pre class="md-pre"><code>' + escapeHtml(rawCode) + "</code></pre></div>";
  }
  const encodedSpec = encodeURIComponent(rawCode.trim());
  return '<section class="acv-card" data-visual-card="1" data-visual-spec="' + escapeHtml(encodedSpec) + '">'
    + '<header class="acv-card-head"><div class="acv-card-titles"><span class="acv-card-badge">展台</span><strong>' + escapeHtml(spec.title || "视觉面板") + "</strong>"
    + (spec.subtitle ? ('<span class="acv-card-sub">' + escapeHtml(spec.subtitle) + "</span>") : "")
    + "</div>"
    + (showStageButton ? ('<button type="button" class="mo-ctrl-btn acv-expand-btn" data-sprite-action="open-visual-spec" data-visual-raw="' + escapeHtml(encodedSpec) + '" title="在总管展台抽屉中放大查看">展台放大</button>') : "")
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
      });
    }
  }
  return entries.slice(0, 12);
}
