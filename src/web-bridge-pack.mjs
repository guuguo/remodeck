import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { join, relative, resolve } from "node:path";

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    table[i] = c >>> 0;
  }
  return table;
})();

export function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c = CRC32_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function dosDateTime(date = new Date()) {
  const year = Math.max(1980, date.getFullYear());
  const dosDate = ((year - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate();
  const dosTime = (date.getHours() << 11) | (date.getMinutes() << 5) | Math.floor(date.getSeconds() / 2);
  return { dosDate, dosTime };
}

/**
 * Pure-Node ZIP (Store / method 0) archive builder compatible with Chrome/Edge stores and standard unzip tools.
 */
export function createZipBuffer(entries = []) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;
  const { dosDate, dosTime } = dosDateTime();

  for (const item of entries) {
    const nameBuf = Buffer.from(String(item.name || "").replace(/\\/g, "/"), "utf8");
    const dataBuf = Buffer.isBuffer(item.data) ? item.data : Buffer.from(String(item.data ?? ""), "utf8");
    const checksum = crc32(dataBuf);
    const size = dataBuf.length;

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); // Local file header signature
    local.writeUInt16LE(20, 4); // Version needed to extract (2.0)
    local.writeUInt16LE(0x0800, 6); // UTF-8 filename flag
    local.writeUInt16LE(0, 8); // Compression method 0 (Store)
    local.writeUInt16LE(dosTime, 10);
    local.writeUInt16LE(dosDate, 12);
    local.writeUInt32LE(checksum, 14);
    local.writeUInt32LE(size, 18);
    local.writeUInt32LE(size, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28); // Extra field length
    localParts.push(local, nameBuf, dataBuf);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0); // Central directory signature
    central.writeUInt16LE(20, 4); // Version made by
    central.writeUInt16LE(20, 6); // Version needed
    central.writeUInt16LE(0x0800, 8); // UTF-8 flag
    central.writeUInt16LE(0, 10); // Store
    central.writeUInt16LE(dosTime, 12);
    central.writeUInt16LE(dosDate, 14);
    central.writeUInt32LE(checksum, 16);
    central.writeUInt32LE(size, 20);
    central.writeUInt32LE(size, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30); // Extra
    central.writeUInt16LE(0, 32); // Comment
    central.writeUInt16LE(0, 34); // Disk number
    central.writeUInt16LE(0, 36); // Internal attrs
    central.writeUInt32LE(0, 38); // External attrs
    central.writeUInt32LE(offset, 42); // Relative offset of local header
    centralParts.push(central, nameBuf);

    offset += local.length + nameBuf.length + size;
  }

  const centralDirBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDirBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralDirBuf, eocd]);
}

async function collectExtensionFiles(dirRoot, current = dirRoot) {
  const entries = await readdir(current, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    if (entry.name.startsWith(".") || entry.name === "node_modules" || entry.name.endsWith(".zip")) continue;
    const abs = join(current, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await collectExtensionFiles(dirRoot, abs)));
    } else if (entry.isFile()) {
      files.push({
        rel: relative(dirRoot, abs).replace(/\\/g, "/"),
        abs,
      });
    }
  }
  return files.sort((a, b) => a.rel.localeCompare(b.rel));
}

export async function buildExtensionZipBuffer(extensionDir) {
  const root = resolve(extensionDir);
  const manifestPath = join(root, "manifest.json");
  const manifestRaw = await readFile(manifestPath, "utf8");
  const manifest = JSON.parse(manifestRaw);

  if (manifest.manifest_version !== 3) {
    throw new Error("扩展 manifest_version 必须为 3");
  }
  if (Array.isArray(manifest.permissions) && manifest.permissions.includes("cookies")) {
    throw new Error("安全策略禁止扩展申请 cookies 权限");
  }
  for (const iconPath of [
    ...Object.values(manifest.icons || {}),
    ...Object.values(manifest.action?.default_icon || {}),
  ]) {
    if (!iconPath || !existsSync(join(root, iconPath))) {
      throw new Error(`扩展缺少图标文件：${iconPath}`);
    }
  }

  const fileList = await collectExtensionFiles(root);
  const zipEntries = await Promise.all(
    fileList.map(async (f) => ({
      name: f.rel,
      data: await readFile(f.abs),
    })),
  );
  const version = String(manifest.version || "0.1.0").trim();
  const buffer = createZipBuffer(zipEntries);
  return {
    buffer,
    version,
    filename: `remodeck-web-bridge-v${version}.zip`,
    files: fileList.map((f) => f.rel),
  };
}

export async function buildUserscriptSource({
  extensionDir,
  port = 43310,
  token = "",
  host = "127.0.0.1",
} = {}) {
  const root = resolve(extensionDir);
  const manifest = JSON.parse(await readFile(join(root, "manifest.json"), "utf8"));
  const adaptersSource = await readFile(join(root, "adapters.js"), "utf8");
  const version = String(manifest.version || "0.1.0").trim();
  const safeHost = (host === "0.0.0.0" || host === "::" || host === "[::]") ? "127.0.0.1" : String(host || "127.0.0.1");
  const safePort = Number(port) > 0 ? Number(port) : 43310;
  const baseUrl = `http://${safeHost}:${safePort}`;

  const configJson = JSON.stringify({
    baseUrl,
    token: String(token || "").trim(),
    version,
  });

  return `// ==UserScript==
// @name         RemoDeck Web Bridge
// @namespace    https://github.com/guuguo/remodeck
// @version      ${version}
// @description  Connect logged-in Gemini, Google AI Studio, and ChatGPT web tabs to your local RemoDeck console without Developer Mode.
// @match        https://gemini.google.com/*
// @match        https://aistudio.google.com/*
// @match        https://chatgpt.com/*
// @grant        GM_xmlhttpRequest
// @connect      127.0.0.1
// @connect      localhost
// @run-at       document-idle
// ==/UserScript==

(function initRemoDeckUserscript() {
  "use strict";
  const CONFIG = ${configJson};
  if (globalThis.__REMODECK_USERSCRIPT_ACTIVE__) return;
  globalThis.__REMODECK_USERSCRIPT_ACTIVE__ = true;

  const adapterHost = {};
  ${adaptersSource.replace(/\}\)\(globalThis\);\s*$/, "})(adapterHost);")}
  const api = adapterHost.REMODECK_WEB_ADAPTERS;
  if (!api) return;

  const ALLOWED_HOSTS = {
    "gemini.google.com": true,
    "aistudio.google.com": true,
    "chatgpt.com": true,
  };
  if (globalThis.location?.protocol !== "https:" || !ALLOWED_HOSTS[globalThis.location?.hostname || ""]) {
    return;
  }

  const adapter = api.detectSiteFromUrl(globalThis.location?.href || "");
  if (!adapter) return;

  const clientId = "us-" + adapter.id + "-" + Math.random().toString(36).slice(2, 10);
  let activeRun = null;
  let pillEl = null;
  let stopped = false;

  function sleep(ms) {
    return new Promise((r) => setTimeout(r, ms));
  }

  function updatePill(connected, labelText) {
    try {
      if (!pillEl && document.body) {
        pillEl = document.createElement("div");
        pillEl.id = "remodeck-userscript-pill";
        pillEl.style.cssText = [
          "position:fixed",
          "right:12px",
          "bottom:12px",
          "z-index:2147483000",
          "padding:4px 9px",
          "border-radius:999px",
          "font:11px/1.3 -apple-system,BlinkMacSystemFont,sans-serif",
          "background:rgba(15,20,28,0.84)",
          "color:#cbd5e1",
          "border:1px solid rgba(148,163,184,0.28)",
          "pointer-events:none",
          "opacity:0.85",
        ].join(";");
        document.body.appendChild(pillEl);
      }
      if (pillEl) {
        pillEl.textContent = labelText || (connected ? "RemoDeck 已连接" : "RemoDeck 重连中");
        pillEl.style.borderColor = connected ? "rgba(74,222,128,0.45)" : "rgba(248,113,113,0.45)";
        pillEl.style.color = connected ? "#86efac" : "#fca5a5";
      }
    } catch {}
  }

  function gmPostJson(path, body, timeoutMs = 22000) {
    return new Promise((resolvePromise, rejectPromise) => {
      if (typeof GM_xmlhttpRequest !== "function") {
        rejectPromise(new Error("GM_xmlhttpRequest unavailable"));
        return;
      }
      GM_xmlhttpRequest({
        method: "POST",
        url: CONFIG.baseUrl + path,
        timeout: timeoutMs,
        headers: {
          "Content-Type": "application/json",
          "x-remodeck-bridge-token": CONFIG.token,
        },
        data: JSON.stringify(body),
        onload(res) {
          if (res.status < 200 || res.status >= 300) {
            rejectPromise(new Error("HTTP " + res.status));
            return;
          }
          try {
            resolvePromise(JSON.parse(res.responseText || "{}"));
          } catch {
            resolvePromise({});
          }
        },
        onerror() {
          rejectPromise(new Error("Network error"));
        },
        ontimeout() {
          rejectPromise(new Error("Request timeout"));
        },
      });
    });
  }

  function postEvent(event) {
    return gmPostJson("/api/web-bridge/http/event", {
      clientId,
      event: {
        ...event,
        loggedIn: !adapter.detectLoginRequired(document),
      },
    }, 8000).catch(() => {});
  }

  function extractResponseTexts() {
    return api.queryAllVisible(document, adapter.responseSelectors)
      .map((node) => String(node.innerText || node.textContent || "").trim())
      .filter(Boolean);
  }

  function normalizeCompareText(str) {
    return String(str).replace(/\\r\\n?/g, "\\n").replace(/[ \\t\\n\\u00a0\\u200b]+/g, " ").trim();
  }

  function readComposerText(el) {
    const tag = String(el.tagName || "").toLowerCase();
    return tag === "textarea" || tag === "input"
      ? String(el.value || "")
      : String(el.innerText || el.textContent || "");
  }

  function composerMatchesText(el, expectedText) {
    const expected = normalizeCompareText(expectedText);
    const actual = normalizeCompareText(readComposerText(el));
    if (!expected || actual === expected) return true;
    const lines = String(expectedText).split("\\n").map(normalizeCompareText).filter(Boolean);
    const firstLine = lines[0] || "";
    const lastLine = lines[lines.length - 1] || "";
    return actual.length >= Math.floor(expected.length * 0.85)
      && (!firstLine || actual.includes(firstLine.slice(0, 40)))
      && (!lastLine || actual.includes(lastLine.slice(-40)));
  }

  function setContentEditableParagraphs(el, text) {
    const frag = document.createDocumentFragment();
    for (const line of String(text).replace(/\\r\\n?/g, "\\n").split("\\n")) {
      const p = document.createElement("p");
      if (line) p.textContent = line;
      else p.appendChild(document.createElement("br"));
      frag.appendChild(p);
    }
    el.classList.remove("ql-blank");
    if (el.replaceChildren) el.replaceChildren(frag);
    else {
      el.innerHTML = "";
      el.appendChild(frag);
    }
    try {
      const sel = globalThis.getSelection?.();
      const range = document.createRange();
      range.selectNodeContents(el);
      range.collapse(false);
      sel?.removeAllRanges();
      sel?.addRange(range);
    } catch {}
    el.dispatchEvent(new Event("input", { bubbles: true }));
  }

  function fillComposer(el, text) {
    const value = String(text ?? "").replace(/\\r\\n?/g, "\\n");
    el.focus();
    const tag = String(el.tagName || "").toLowerCase();
    if (tag === "textarea" || tag === "input") {
      const proto = tag === "textarea"
        ? globalThis.HTMLTextAreaElement?.prototype
        : globalThis.HTMLInputElement?.prototype;
      const setter = proto ? Object.getOwnPropertyDescriptor(proto, "value")?.set : null;
      if (setter) setter.call(el, value);
      else el.value = value;
      el.dispatchEvent(new Event("input", { bubbles: true }));
      el.dispatchEvent(new Event("change", { bubbles: true }));
      return true;
    }

    // ContentEditable / Quill / ProseMirror / rich-textarea
    try {
      const sel = globalThis.getSelection?.();
      const range = document.createRange();
      range.selectNodeContents(el);
      sel?.removeAllRanges();
      sel?.addRange(range);
    } catch {}
    if (typeof DataTransfer === "function" && typeof ClipboardEvent === "function") {
      const dt = new DataTransfer();
      dt.setData("text/plain", value);
      el.dispatchEvent(new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData: dt }));
      if (composerMatchesText(el, value)) return true;
    }
    setContentEditableParagraphs(el, value);
    if (composerMatchesText(el, value)) return true;
    el.textContent = value;
    el.dispatchEvent(new Event("input", { bubbles: true }));
    return composerMatchesText(el, value);
  }

  async function waitForComposer(timeoutMs = 8000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const el = api.queryFirst(document, adapter.composerSelectors);
      if (el) return el;
      await sleep(200);
    }
    return null;
  }

  async function runPrompt(msg) {
    if (activeRun) {
      void postEvent({ type: "turn_error", requestId: msg.requestId, code: "tab_busy", message: "当前标签页正在执行上一条请求" });
      return;
    }
    if (adapter.detectCaptcha(document)) {
      void postEvent({ type: "turn_error", requestId: msg.requestId, code: "captcha_required", message: "检测到人机验证，请手动处理后重试" });
      return;
    }
    if (adapter.detectLoginRequired(document)) {
      void postEvent({ type: "turn_error", requestId: msg.requestId, code: "login_required", message: adapter.label + " 需要登录" });
      return;
    }

    if (msg.newChat && extractResponseTexts().length > 0) {
      const newBtn = api.queryFirst(document, adapter.newChatSelectors);
      if (newBtn) {
        newBtn.click();
        await sleep(600);
      }
    }

    const composer = await waitForComposer(8000);
    if (!composer) {
      void postEvent({ type: "turn_error", requestId: msg.requestId, code: "composer_not_found", message: "未找到 " + adapter.label + " 输入框" });
      return;
    }

    const baseline = extractResponseTexts();
    const baselineCount = baseline.length;
    const baselineLastText = baselineCount > 0 ? baseline[baselineCount - 1] : "";

    const promptText = String(msg.prompt || "");
    fillComposer(composer, promptText);
    await sleep(220);
    const composerTag = String(composer.tagName || "").toLowerCase();
    if (!composerMatchesText(composer, promptText) && composerTag !== "textarea" && composerTag !== "input") {
      setContentEditableParagraphs(composer, promptText);
      await sleep(180);
    }
    if (!composerMatchesText(composer, promptText)) {
      void postEvent({ type: "turn_error", requestId: msg.requestId, code: "composer_fill_incomplete", message: \`\${adapter.label} 输入框未能完整填入多行指令，已中止发送以避免截断\` });
      return;
    }

    const sendDeadline = Date.now() + 900;
    let sent = false;
    while (Date.now() < sendDeadline) {
      const sendBtn = api.queryFirst(document, adapter.sendSelectors);
      if (sendBtn && !sendBtn.disabled && sendBtn.getAttribute("aria-disabled") !== "true") {
        sendBtn.click();
        sent = true;
        break;
      }
      await sleep(100);
    }
    if (!sent) {
      composer.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", keyCode: 13, which: 13, bubbles: true }));
    }

    const runState = {
      requestId: msg.requestId,
      aborted: false,
      observer: null,
      pollTimer: null,
      timeoutTimer: null,
      lastSentText: "",
      lastChangeAt: Date.now(),
      sawGeneration: false,
    };
    activeRun = runState;

    const cleanup = () => {
      if (runState.observer) { try { runState.observer.disconnect(); } catch {} runState.observer = null; }
      if (runState.pollTimer) { clearInterval(runState.pollTimer); runState.pollTimer = null; }
      if (runState.timeoutTimer) { clearTimeout(runState.timeoutTimer); runState.timeoutTimer = null; }
      if (activeRun === runState) activeRun = null;
    };

    const checkProgress = () => {
      if (runState.aborted) { cleanup(); return; }
      if (adapter.detectCaptcha(document)) {
        cleanup();
        void postEvent({ type: "turn_error", requestId: msg.requestId, code: "captcha_required", message: "生成过程中触发人机验证，已暂停" });
        return;
      }
      if (adapter.detectLoginRequired(document)) {
        cleanup();
        void postEvent({ type: "turn_error", requestId: msg.requestId, code: "login_required", message: adapter.label + " 登录态失效" });
        return;
      }

      const stopBtn = api.queryFirst(document, adapter.stopSelectors);
      if (stopBtn) runState.sawGeneration = true;

      const responses = extractResponseTexts();
      let latest = "";
      if (responses.length > baselineCount) {
        latest = responses[responses.length - 1] || "";
      } else if (responses.length === baselineCount && responses.length > 0 && responses[responses.length - 1] !== baselineLastText) {
        latest = responses[responses.length - 1] || "";
      }

      if (latest && latest !== runState.lastSentText) {
        const delta = latest.startsWith(runState.lastSentText)
          ? latest.slice(runState.lastSentText.length)
          : latest;
        runState.lastSentText = latest;
        runState.lastChangeAt = Date.now();
        runState.sawGeneration = true;
        void postEvent({ type: "turn_delta", requestId: msg.requestId, delta, fullText: latest });
      }

      const quietMs = Date.now() - runState.lastChangeAt;
      if (!stopBtn && runState.sawGeneration && runState.lastSentText && quietMs >= 1100) {
        const finalText = runState.lastSentText;
        cleanup();
        void postEvent({
          type: "turn_done",
          requestId: msg.requestId,
          text: finalText,
          conversationId: globalThis.location?.pathname || "",
        });
        return;
      }

      if (!stopBtn && !runState.sawGeneration && quietMs >= 5000 && adapter.detectRateLimit(document)) {
        cleanup();
        void postEvent({ type: "turn_error", requestId: msg.requestId, code: "rate_limited", message: adapter.label + " 触发频率限制或额度不足" });
      }
    };

    runState.observer = new MutationObserver(() => checkProgress());
    runState.observer.observe(document.body || document.documentElement, {
      childList: true,
      subtree: true,
      characterData: true,
    });
    runState.pollTimer = setInterval(() => checkProgress(), 350);
    runState.timeoutTimer = setTimeout(() => {
      if (runState.aborted) return;
      const partial = runState.lastSentText;
      cleanup();
      if (partial) {
        void postEvent({ type: "turn_done", requestId: msg.requestId, text: partial, partial: true });
      } else {
        void postEvent({ type: "turn_error", requestId: msg.requestId, code: "timeout", message: adapter.label + " 响应超时" });
      }
    }, Math.max(15000, Number(msg.timeoutMs) || 180000));
  }

  function handleCommand(cmd) {
    if (!cmd || typeof cmd !== "object") return;
    if (cmd.type === "send_prompt") {
      void runPrompt(cmd);
    } else if (cmd.type === "interrupt") {
      if (activeRun && (!cmd.requestId || activeRun.requestId === cmd.requestId)) {
        const stopBtn = api.queryFirst(document, adapter.stopSelectors);
        if (stopBtn) { try { stopBtn.click(); } catch {} }
        activeRun.aborted = true;
      }
    }
  }

  async function pollLoop() {
    let backoffMs = 1500;
    while (!stopped) {
      try {
        const res = await gmPostJson("/api/web-bridge/http/poll", {
          clientId,
          version: CONFIG.version,
          siteId: adapter.id,
          open: true,
          loggedIn: !adapter.detectLoginRequired(document),
          title: document.title || adapter.label,
          waitMs: 15000,
        }, 22000);
        backoffMs = 1500;
        updatePill(true, "RemoDeck 已连接");
        for (const cmd of res?.commands || []) {
          handleCommand(cmd);
        }
      } catch {
        updatePill(false, "RemoDeck 重连中");
        await sleep(backoffMs);
        backoffMs = Math.min(15000, Math.round(backoffMs * 1.5));
      }
    }
  }

  globalThis.addEventListener("pagehide", () => {
    stopped = true;
    void gmPostJson("/api/web-bridge/http/poll", {
      clientId,
      siteId: adapter.id,
      unload: true,
      waitMs: 0,
    }, 1500).catch(() => {});
  }, { once: true });

  void pollLoop();
})();
`;
}
