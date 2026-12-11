const SITE_URLS = {
  gemini: "https://gemini.google.com/app",
  aistudio: "https://aistudio.google.com/prompts/new_chat",
  chatgpt: "https://chatgpt.com/",
};

const MATCH_PATTERNS = {
  gemini: ["https://gemini.google.com/*"],
  aistudio: ["https://aistudio.google.com/*"],
  chatgpt: ["https://chatgpt.com/*"],
};

const DEFAULT_PORT = 43310;
const WS_HEARTBEAT_MS = 20_000;
const KEEPALIVE_ALARM = "remodeck-bridge-keepalive";

let socket = null;
let connecting = false;
let reconnectTimer = null;
let heartbeatTimer = null;
let backoffMs = 1500;
const activeRequestTabs = new Map(); // requestId -> tabId
const conversationTabs = new Map(); // conversationKey -> tabId
const siteTabCache = new Map(); // siteId -> { open, tabCount, loggedIn, title, tabId }

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function loadConfig() {
  const stored = await chrome.storage.local.get(["port", "token"]);
  const port = Number(stored?.port) > 0 ? Number(stored.port) : DEFAULT_PORT;
  const token = String(stored?.token || "").trim();
  return { port, token };
}

function detectSiteFromTabUrl(url = "") {
  const s = String(url || "");
  if (/^https:\/\/gemini\.google\.com\//i.test(s)) return "gemini";
  if (/^https:\/\/aistudio\.google\.com\//i.test(s)) return "aistudio";
  if (/^https:\/\/chatgpt\.com\//i.test(s)) return "chatgpt";
  return "";
}

async function scanOpenSites() {
  const summary = {
    gemini: { open: false, tabCount: 0, loggedIn: null, title: "" },
    aistudio: { open: false, tabCount: 0, loggedIn: null, title: "" },
    chatgpt: { open: false, tabCount: 0, loggedIn: null, title: "" },
  };
  siteTabCache.clear();

  const tabs = await chrome.tabs.query({
    url: [
      ...MATCH_PATTERNS.gemini,
      ...MATCH_PATTERNS.aistudio,
      ...MATCH_PATTERNS.chatgpt,
    ],
  }).catch(() => []);

  for (const tab of tabs) {
    const siteId = detectSiteFromTabUrl(tab.url || "");
    if (!siteId || !summary[siteId]) continue;
    summary[siteId].open = true;
    summary[siteId].tabCount += 1;
    if (!summary[siteId].title && tab.title) summary[siteId].title = tab.title;
    if (!siteTabCache.has(siteId) || tab.active) {
      siteTabCache.set(siteId, tab.id);
    }
    if (summary[siteId].loggedIn === null && tab.id) {
      try {
        const probe = await chrome.tabs.sendMessage(tab.id, { type: "get_site_state" });
        if (probe?.ok) {
          summary[siteId].loggedIn = Boolean(probe.loggedIn);
        }
      } catch {}
    }
  }
  return summary;
}

function sendWs(payload) {
  if (!socket || socket.readyState !== WebSocket.OPEN) return false;
  try {
    socket.send(JSON.stringify(payload));
    return true;
  } catch {
    return false;
  }
}

function startHeartbeat() {
  stopHeartbeat();
  heartbeatTimer = setInterval(() => {
    sendWs({ type: "ping", ts: Date.now() });
  }, WS_HEARTBEAT_MS);
}

function stopHeartbeat() {
  if (heartbeatTimer) {
    clearInterval(heartbeatTimer);
    heartbeatTimer = null;
  }
}

async function pushSitesUpdate() {
  if (!socket || socket.readyState !== WebSocket.OPEN) return;
  const sites = await scanOpenSites();
  sendWs({ type: "sites_update", sites });
}

async function resolveOrOpenSiteTab(siteId) {
  const existing = await chrome.tabs.query({ url: MATCH_PATTERNS[siteId] || [] }).catch(() => []);
  const target = existing.find((t) => t.active) || existing[0];
  if (target?.id) return target.id;

  const targetUrl = SITE_URLS[siteId];
  if (!targetUrl) throw new Error(`Unsupported site: ${siteId}`);
  const created = await chrome.tabs.create({ url: targetUrl, active: false });
  const tabId = created?.id;
  if (!tabId) throw new Error("Failed to open site tab");

  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    const tab = await chrome.tabs.get(tabId).catch(() => null);
    if (tab?.status === "complete") {
      await sleep(600);
      return tabId;
    }
    await sleep(300);
  }
  return tabId;
}

async function dispatchPromptToTab(msg) {
  const { requestId, siteId, conversationKey } = msg;
  try {
    let tabId = null;
    if (!msg.newChat && conversationKey && conversationTabs.has(conversationKey)) {
      const boundTabId = conversationTabs.get(conversationKey);
      const boundTab = await chrome.tabs.get(boundTabId).catch(() => null);
      if (!boundTab?.id || detectSiteFromTabUrl(boundTab.url || "") !== siteId) {
        conversationTabs.delete(conversationKey);
        throw Object.assign(
          new Error(`原 ${siteId} 会话标签页已关闭或已切换到其他页面，请新建网页会话或重新打开该对话后重试。`),
          { code: "conversation_tab_missing" },
        );
      }
      tabId = boundTab.id;
    } else {
      tabId = await resolveOrOpenSiteTab(siteId);
    }
    if (conversationKey && tabId) {
      conversationTabs.set(conversationKey, tabId);
    }
    activeRequestTabs.set(requestId, tabId);
    await chrome.tabs.sendMessage(tabId, {
      type: "send_prompt",
      requestId,
      siteId,
      prompt: msg.prompt,
      newChat: Boolean(msg.newChat),
      timeoutMs: msg.timeoutMs,
    });
  } catch (err) {
    activeRequestTabs.delete(requestId);
    sendWs({
      type: "turn_error",
      requestId,
      code: err?.code || "tab_dispatch_failed",
      message: err?.message || "无法向目标网页标签页发送消息",
    });
  }
}

function scheduleReconnect() {
  if (reconnectTimer) return;
  const delay = backoffMs;
  backoffMs = Math.min(30000, Math.round(backoffMs * 1.6));
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    void connectBridge();
  }, delay);
}

async function connectBridge(forceReconnect = false) {
  if (forceReconnect && socket) {
    stopHeartbeat();
    try { socket.close(); } catch {}
    socket = null;
  }
  if (connecting || (socket && socket.readyState === WebSocket.OPEN)) return;
  const { port, token } = await loadConfig();
  if (!token) return;

  connecting = true;
  try {
    const wsUrl = `ws://127.0.0.1:${port}/api/web-bridge/ws?token=${encodeURIComponent(token)}`;
    const ws = new WebSocket(wsUrl);
    socket = ws;

    ws.addEventListener("open", async () => {
      connecting = false;
      backoffMs = 1500;
      startHeartbeat();
      const sites = await scanOpenSites();
      sendWs({
        type: "hello",
        version: chrome.runtime.getManifest().version,
        sites,
      });
    });

    ws.addEventListener("message", (event) => {
      let msg;
      try {
        msg = JSON.parse(String(event.data || ""));
      } catch {
        return;
      }
      if (!msg || typeof msg !== "object") return;
      if (msg.type === "ping") {
        sendWs({ type: "pong", ts: Date.now() });
        return;
      }
      if (msg.type === "pong") return;
      if (msg.type === "send_prompt") {
        void dispatchPromptToTab(msg);
      } else if (msg.type === "interrupt") {
        const tabId = activeRequestTabs.get(msg.requestId);
        if (tabId) {
          chrome.tabs.sendMessage(tabId, { type: "interrupt", requestId: msg.requestId }).catch(() => {});
        }
      }
    });

    ws.addEventListener("close", () => {
      connecting = false;
      if (socket === ws) {
        stopHeartbeat();
        socket = null;
      }
      scheduleReconnect();
    });

    ws.addEventListener("error", () => {
      connecting = false;
    });
  } catch {
    connecting = false;
    scheduleReconnect();
  }
}

function isExtensionPopupSender(sender) {
  if (!sender || sender.tab) return false;
  try {
    return sender.url === chrome.runtime.getURL("popup.html");
  } catch {
    return false;
  }
}

function parseLoopbackConsoleUrl(rawUrl = "") {
  try {
    const u = new URL(String(rawUrl || ""));
    if (u.protocol !== "http:") return null;
    if (u.hostname !== "127.0.0.1" && u.hostname !== "localhost") return null;
    if (u.pathname !== "/" && u.pathname !== "/index.html") return null;
    return u;
  } catch {
    return null;
  }
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || typeof message !== "object") return false;
  if (message.type === "turn_delta" || message.type === "turn_done" || message.type === "turn_error") {
    const reqId = String(message.requestId || "");
    const expectedTabId = reqId ? activeRequestTabs.get(reqId) : null;
    if (!sender?.tab?.id || !expectedTabId || sender.tab.id !== expectedTabId) {
      return false;
    }
    if (message.type === "turn_done" || message.type === "turn_error") {
      activeRequestTabs.delete(reqId);
    }
    sendWs(message);
    return false;
  }
  if (message.type === "bridge_pair_status") {
    if (!parseLoopbackConsoleUrl(sender?.tab?.url || "")) {
      sendResponse({ ok: false, error: "unauthorized_sender" });
      return false;
    }
    void (async () => {
      const cfg = await loadConfig();
      sendResponse({
        ok: true,
        version: chrome.runtime.getManifest().version,
        connected: Boolean(socket && socket.readyState === WebSocket.OPEN),
        hasToken: Boolean(cfg.token),
      });
    })();
    return true;
  }
  if (message.type === "bridge_pair_request") {
    const tabUrl = parseLoopbackConsoleUrl(sender?.tab?.url || "");
    const port = Number(message.port);
    const token = String(message.token || "").trim();
    if (!tabUrl || Number(tabUrl.port || 80) !== port || !token.startsWith("rdwb_") || port < 1 || port > 65535) {
      sendResponse({ ok: false, error: "配对来源或参数无效" });
      return false;
    }
    void (async () => {
      const cfg = await loadConfig();
      const hasActiveBinding = Boolean(cfg.token && cfg.token !== token && (
        cfg.port !== port || (socket && socket.readyState === WebSocket.OPEN)
      ));
      if (hasActiveBinding) {
        sendResponse({ ok: false, error: "扩展已绑定其他实例，请在扩展弹窗内确认更新" });
        return;
      }
      await chrome.storage.local.set({ port, token });
      await connectBridge(true);
      await sleep(400);
      sendResponse({
        ok: true,
        version: chrome.runtime.getManifest().version,
        connected: Boolean(socket && socket.readyState === WebSocket.OPEN),
      });
    })();
    return true;
  }
  if (message.type === "popup_get_status") {
    if (!isExtensionPopupSender(sender)) {
      sendResponse({ ok: false, error: "unauthorized_sender" });
      return false;
    }
    void (async () => {
      const cfg = await loadConfig();
      const sites = await scanOpenSites();
      sendResponse({
        version: chrome.runtime.getManifest().version,
        connected: Boolean(socket && socket.readyState === WebSocket.OPEN),
        port: cfg.port,
        hasToken: Boolean(cfg.token),
        token: cfg.token,
        sites,
      });
    })();
    return true;
  }
  if (message.type === "popup_save_config") {
    if (!isExtensionPopupSender(sender)) {
      sendResponse({ ok: false, error: "unauthorized_sender" });
      return false;
    }
    void (async () => {
      const port = Number(message.port) > 0 ? Number(message.port) : DEFAULT_PORT;
      const token = String(message.token || "").trim();
      await chrome.storage.local.set({ port, token });
      await connectBridge(true);
      await sleep(400);
      sendResponse({
        ok: true,
        version: chrome.runtime.getManifest().version,
        connected: Boolean(socket && socket.readyState === WebSocket.OPEN),
      });
    })();
    return true;
  }
  return false;
});

chrome.tabs.onUpdated.addListener((_tabId, changeInfo, tab) => {
  if (changeInfo.status === "complete" && detectSiteFromTabUrl(tab?.url || "")) {
    void pushSitesUpdate();
  }
});

chrome.tabs.onRemoved.addListener((tabId) => {
  for (const [convKey, boundId] of conversationTabs.entries()) {
    if (boundId === tabId) conversationTabs.delete(convKey);
  }
  for (const [reqId, reqTabId] of activeRequestTabs.entries()) {
    if (reqTabId === tabId) {
      activeRequestTabs.delete(reqId);
      sendWs({
        type: "turn_error",
        requestId: reqId,
        code: "tab_closed",
        message: "目标网页标签页已关闭",
      });
    }
  }
  void pushSitesUpdate();
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm?.name === KEEPALIVE_ALARM) {
    if (!socket || socket.readyState !== WebSocket.OPEN) {
      void connectBridge();
    } else {
      void pushSitesUpdate();
    }
  }
});

chrome.runtime.onInstalled.addListener(() => {
  chrome.alarms.create(KEEPALIVE_ALARM, { periodInMinutes: 1 });
  void connectBridge();
});

chrome.runtime.onStartup.addListener(() => {
  chrome.alarms.create(KEEPALIVE_ALARM, { periodInMinutes: 1 });
  void connectBridge();
});

chrome.alarms.create(KEEPALIVE_ALARM, { periodInMinutes: 1 });
void connectBridge();
