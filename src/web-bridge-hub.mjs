import { EventEmitter } from "node:events";
import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { WebSocket, WebSocketServer } from "ws";
import { isDirectLoopbackRequest } from "./quick-tunnel.mjs";

const BRIDGE_CONFIG_FILE = "web-bridge.json";
const HTTP_CLIENT_TTL_MS = 30_000;
const MAX_HTTP_POLL_WAIT_MS = 20_000;
export const WEB_BRIDGE_SITES = Object.freeze(["gemini", "aistudio", "chatgpt"]);

const ALLOWED_AI_HTTP_ORIGINS = new Set([
  "https://gemini.google.com",
  "https://aistudio.google.com",
  "https://chatgpt.com",
]);

function isAllowedExtensionOrigin(rawOrigin = "") {
  const clean = String(rawOrigin || "").trim().toLowerCase();
  if (!clean) return true; // Non-browser / Node WS client
  if (
    clean.startsWith("chrome-extension://")
    || clean.startsWith("edge-extension://")
    || clean.startsWith("moz-extension://")
  ) {
    return true;
  }
  try {
    const parsed = new URL(clean);
    return parsed.hostname === "127.0.0.1"
      || parsed.hostname === "localhost"
      || parsed.hostname === "[::1]";
  } catch {
    return false;
  }
}

function isAllowedHttpBridgeOrigin(rawOrigin = "") {
  const clean = String(rawOrigin || "").trim().toLowerCase();
  if (!clean) return true; // Userscript GM_xmlhttpRequest / Node client
  if (isAllowedExtensionOrigin(clean)) return true;
  try {
    const parsed = new URL(clean);
    return ALLOWED_AI_HTTP_ORIGINS.has(parsed.origin);
  } catch {
    return false;
  }
}

function rejectUpgrade(socket, statusCode, message) {
  try {
    socket.write(`HTTP/1.1 ${statusCode} ${message}\r\nConnection: close\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n${message}`);
  } catch {}
  try {
    socket.destroy();
  } catch {}
}

export class WebBridgeHub extends EventEmitter {
  #dataDir;
  #configPath;
  #token = "";
  #wss;
  #clients = new Set();
  #primarySocket = null;
  #wsSites = new Map();
  #httpClients = new Map();
  #sites = new Map();
  #pending = new Map();
  #clientInfo = { extensionVersion: "", connectedAt: 0 };
  #writes = Promise.resolve();
  #closed = false;
  #pruneTimer = null;
  #wsHeartbeatTimer = null;
  #lastStatusSig = "";

  constructor({ dataDir = "", wsHeartbeatMs = 20_000 } = {}) {
    super();
    this.#dataDir = dataDir ? resolve(dataDir) : "";
    this.#configPath = this.#dataDir ? resolve(this.#dataDir, BRIDGE_CONFIG_FILE) : "";
    for (const siteId of WEB_BRIDGE_SITES) {
      this.#wsSites.set(siteId, { id: siteId, open: false, loggedIn: null, tabCount: 0, title: "", updatedAt: 0 });
      this.#sites.set(siteId, { id: siteId, open: false, loggedIn: null, tabCount: 0, title: "", updatedAt: 0 });
    }
    this.#wss = new WebSocketServer({ noServer: true });
    this.#wss.on("connection", (ws, meta) => this.#onConnection(ws, meta));
    this.#pruneTimer = setInterval(() => {
      if (this.#pruneStaleHttpClients()) {
        this.#recomputeSitesAndEmit();
      }
    }, 10_000);
    this.#pruneTimer.unref?.();
    if (wsHeartbeatMs > 0) {
      this.#wsHeartbeatTimer = setInterval(() => {
        for (const ws of this.#clients) {
          if (ws.readyState !== WebSocket.OPEN) continue;
          try {
            ws.send(JSON.stringify({ type: "ping", serverTime: Date.now() }));
          } catch {}
        }
      }, wsHeartbeatMs);
      this.#wsHeartbeatTimer.unref?.();
    }
  }

  async load() {
    if (this.#token) return this.#token;
    if (!this.#configPath) {
      this.#token = `rdwb_${randomBytes(24).toString("hex")}`;
      return this.#token;
    }
    try {
      const saved = JSON.parse(await readFile(this.#configPath, "utf8"));
      if (saved?.token && typeof saved.token === "string") {
        this.#token = saved.token.trim();
        return this.#token;
      }
    } catch {}
    return this.rotateToken();
  }

  async rotateToken() {
    const nextToken = `rdwb_${randomBytes(24).toString("hex")}`;
    this.#token = nextToken;
    if (this.#configPath) {
      const payload = `${JSON.stringify({ version: 1, token: nextToken }, null, 2)}\n`;
      const run = this.#writes.catch(() => {}).then(async () => {
        await mkdir(dirname(this.#configPath), { recursive: true, mode: 0o700 });
        const tmp = `${this.#configPath}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
        await writeFile(tmp, payload, { mode: 0o600 });
        await rename(tmp, this.#configPath);
      });
      this.#writes = run.catch(() => {});
      await run;
    }

    for (const ws of [...this.#clients]) {
      try {
        ws.close(4001, "token_rotated");
      } catch {}
    }
    this.#clients.clear();
    this.#primarySocket = null;
    this.#clientInfo = { extensionVersion: "", connectedAt: 0 };
    for (const siteId of WEB_BRIDGE_SITES) {
      this.#wsSites.set(siteId, { id: siteId, open: false, loggedIn: null, tabCount: 0, title: "", updatedAt: Date.now() });
    }
    for (const client of this.#httpClients.values()) {
      if (client.waiter) client.waiter.resolve([]);
    }
    this.#httpClients.clear();
    for (const [reqId, entry] of [...this.#pending.entries()]) {
      clearTimeout(entry.timer);
      this.#pending.delete(reqId);
      entry.reject(Object.assign(new Error("网页桥接密钥已重置，连接已断开"), { code: "bridge_token_rotated", status: 503 }));
    }
    this.#recomputeSitesAndEmit(true);
    return nextToken;
  }

  get token() {
    return this.#token;
  }

  #verifyToken(candidate = "") {
    if (!this.#token || !candidate) return false;
    const a = Buffer.from(String(candidate).trim(), "utf8");
    const b = Buffer.from(this.#token, "utf8");
    return a.length === b.length && timingSafeEqual(a, b);
  }

  #isWsConnected() {
    return Boolean(this.#primarySocket && this.#primarySocket.readyState === WebSocket.OPEN);
  }

  #rejectPendingForClient(clientId, message = "网页端连接已断开") {
    if (!clientId) return;
    for (const [reqId, entry] of [...this.#pending.entries()]) {
      if (entry.clientId !== clientId) continue;
      clearTimeout(entry.timer);
      this.#pending.delete(reqId);
      entry.reject(Object.assign(new Error(message), { code: "bridge_disconnected", status: 503 }));
    }
  }

  #pruneStaleHttpClients(now = Date.now()) {
    let changed = false;
    for (const [id, client] of [...this.#httpClients.entries()]) {
      if (client.waiter) continue;
      if (now - client.lastSeenAt > HTTP_CLIENT_TTL_MS) {
        this.#httpClients.delete(id);
        this.#rejectPendingForClient(id, "油猴脚本心跳超时已断开");
        changed = true;
      }
    }
    return changed;
  }

  #recomputeSitesSnapshot() {
    const wsConnected = this.#isWsConnected();
    const now = Date.now();
    for (const siteId of WEB_BRIDGE_SITES) {
      const wsSite = wsConnected ? this.#wsSites.get(siteId) : null;
      const httpForSite = [...this.#httpClients.values()].filter((c) => c.siteId === siteId);
      const open = Boolean(wsSite?.open || httpForSite.some((c) => c.open));
      const tabCount = (wsSite?.open ? (Number(wsSite.tabCount) || 1) : 0) + httpForSite.length;
      let loggedIn = null;
      const states = [
        ...(wsSite && wsSite.loggedIn !== null ? [wsSite.loggedIn] : []),
        ...httpForSite.filter((c) => c.loggedIn !== null).map((c) => c.loggedIn),
      ];
      if (states.some((s) => s === true)) loggedIn = true;
      else if (states.some((s) => s === false)) loggedIn = false;
      const title = wsSite?.title || httpForSite.find((c) => c.title)?.title || "";
      this.#sites.set(siteId, {
        id: siteId,
        open,
        loggedIn,
        tabCount,
        title,
        updatedAt: now,
      });
    }
  }

  #recomputeSitesAndEmit(force = false) {
    this.#pruneStaleHttpClients();
    this.#recomputeSitesSnapshot();
    const snap = this.statusSnapshot({ revealToken: false });
    const sig = JSON.stringify({
      connected: snap.connected,
      transport: snap.transport,
      ext: snap.extensionConnected,
      userscript: snap.userscriptCount,
      sites: snap.sites.map((s) => [s.id, s.open, s.loggedIn, s.tabCount]),
    });
    if (!force && sig === this.#lastStatusSig) return;
    this.#lastStatusSig = sig;
    this.emit("status", snap);
  }

  isConnected() {
    this.#pruneStaleHttpClients();
    return this.#isWsConnected() || this.#httpClients.size > 0;
  }

  getSiteStatus(siteId) {
    return this.#sites.get(siteId) || { id: siteId, open: false, loggedIn: null, tabCount: 0, title: "", updatedAt: 0 };
  }

  listSites() {
    return WEB_BRIDGE_SITES.map((id) => ({ ...this.getSiteStatus(id) }));
  }

  statusSnapshot({ revealToken = false } = {}) {
    this.#pruneStaleHttpClients();
    this.#recomputeSitesSnapshot();
    const tok = this.#token || "";
    const maskedToken = tok.length > 12 ? `${tok.slice(0, 10)}…${tok.slice(-4)}` : "";
    const extensionConnected = this.#isWsConnected();
    const userscriptCount = this.#httpClients.size;
    let transport = "none";
    if (extensionConnected && userscriptCount > 0) transport = "mixed";
    else if (extensionConnected) transport = "extension";
    else if (userscriptCount > 0) transport = "userscript";

    return {
      connected: extensionConnected || userscriptCount > 0,
      transport,
      extensionConnected,
      userscriptCount,
      clientCount: this.#clients.size + userscriptCount,
      extensionVersion: this.#clientInfo.extensionVersion || "",
      connectedAt: this.#clientInfo.connectedAt || 0,
      maskedToken,
      ...(revealToken ? { token: tok } : {}),
      sites: this.listSites(),
    };
  }

  async verifyHttpBridgeRequest(request) {
    if (this.#closed) {
      return { ok: false, status: 503, code: "bridge_closed", message: "网页桥接服务已关闭" };
    }
    if (!this.#token) {
      await this.load().catch(() => {});
    }
    if (!isDirectLoopbackRequest(request)) {
      return { ok: false, status: 403, code: "forbidden", message: "仅允许本机回环请求访问网页桥接" };
    }
    if (!isAllowedHttpBridgeOrigin(request.headers?.origin || "")) {
      return { ok: false, status: 403, code: "forbidden_origin", message: "不允许的网页桥接 Origin" };
    }
    const headerToken = String(request.headers?.["x-remodeck-bridge-token"] || "").trim();
    if (!this.#verifyToken(headerToken)) {
      return { ok: false, status: 401, code: "unauthorized", message: "网页桥接密钥无效或缺失" };
    }
    return { ok: true };
  }

  async handleUpgrade(request, socket, head) {
    if (this.#closed) {
      rejectUpgrade(socket, 503, "Bridge Closed");
      return;
    }
    if (!this.#token) {
      await this.load().catch(() => {});
    }
    if (!isDirectLoopbackRequest(request)) {
      rejectUpgrade(socket, 403, "Loopback Only");
      return;
    }
    const secFetchSite = String(request.headers?.["sec-fetch-site"] || "").trim().toLowerCase();
    if (secFetchSite === "cross-site") {
      rejectUpgrade(socket, 403, "Forbidden Origin");
      return;
    }
    if (!isAllowedExtensionOrigin(request.headers?.origin || "")) {
      rejectUpgrade(socket, 403, "Forbidden Origin");
      return;
    }

    let queryToken = "";
    try {
      const reqUrl = new URL(request.url || "/", `http://${request.headers?.host || "127.0.0.1"}`);
      queryToken = reqUrl.searchParams.get("token") || "";
    } catch {}
    const headerToken = String(request.headers?.["x-remodeck-bridge-token"] || "").trim();
    const candidate = headerToken || queryToken;
    if (!this.#verifyToken(candidate)) {
      rejectUpgrade(socket, 401, "Unauthorized");
      return;
    }

    this.#wss.handleUpgrade(request, socket, head, (ws) => {
      this.#wss.emit("connection", ws, { connectedAt: Date.now() });
    });
  }

  #onConnection(ws, meta = {}) {
    this.#clients.add(ws);
    this.#primarySocket = ws;
    this.#clientInfo.connectedAt = meta.connectedAt || Date.now();
    this.#recomputeSitesAndEmit(true);

    ws.on("message", (raw) => {
      let msg;
      try {
        msg = JSON.parse(Buffer.isBuffer(raw) ? raw.toString("utf8") : String(raw || ""));
      } catch {
        return;
      }
      this.#handleMessage(ws, msg);
    });

    ws.on("close", () => {
      this.#clients.delete(ws);
      for (const [reqId, entry] of [...this.#pending.entries()]) {
        if (entry.ws !== ws) continue;
        clearTimeout(entry.timer);
        this.#pending.delete(reqId);
        entry.reject(Object.assign(new Error("Chrome 网页桥接已断开连接"), { code: "bridge_disconnected", status: 503 }));
      }
      if (this.#primarySocket === ws) {
        this.#primarySocket = [...this.#clients].find((c) => c.readyState === WebSocket.OPEN) || null;
      }
      if (!this.#primarySocket) {
        this.#clientInfo = { extensionVersion: "", connectedAt: 0 };
        for (const siteId of WEB_BRIDGE_SITES) {
          this.#wsSites.set(siteId, { id: siteId, open: false, loggedIn: null, tabCount: 0, title: "", updatedAt: Date.now() });
        }
      }
      this.#recomputeSitesAndEmit(true);
    });

    ws.on("error", () => {});
  }

  #applyWsSitesPayload(sitesPayload) {
    if (!sitesPayload || typeof sitesPayload !== "object") return;
    const now = Date.now();
    for (const siteId of WEB_BRIDGE_SITES) {
      const info = sitesPayload[siteId];
      if (info && typeof info === "object") {
        this.#wsSites.set(siteId, {
          id: siteId,
          open: Boolean(info.open || Number(info.tabCount) > 0),
          loggedIn: info.loggedIn === undefined || info.loggedIn === null ? null : Boolean(info.loggedIn),
          tabCount: Number(info.tabCount) || (info.open ? 1 : 0),
          title: String(info.title || "").slice(0, 80),
          updatedAt: now,
        });
      }
    }
  }

  #handleMessage(ws, msg) {
    if (!msg || typeof msg !== "object") return;
    const type = String(msg.type || "");
    if (type === "hello") {
      this.#clientInfo.extensionVersion = String(msg.version || "");
      this.#applyWsSitesPayload(msg.sites);
      try {
        ws?.send(JSON.stringify({ type: "hello_ack", serverTime: Date.now() }));
      } catch {}
      this.#recomputeSitesAndEmit(true);
      return;
    }
    if (type === "sites_update") {
      this.#applyWsSitesPayload(msg.sites);
      this.#recomputeSitesAndEmit();
      return;
    }
    if (type === "ping") {
      try {
        ws?.send(JSON.stringify({ type: "pong", serverTime: Date.now() }));
      } catch {}
      return;
    }
    if (type === "pong") {
      return;
    }

    const reqId = String(msg.requestId || "");
    const pending = reqId ? this.#pending.get(reqId) : null;
    if (!pending) return;

    if (type === "turn_delta") {
      const delta = String(msg.delta || "");
      const fullText = typeof msg.fullText === "string" ? msg.fullText : null;
      if (delta || fullText !== null) {
        try {
          pending.onDelta?.({ delta, fullText });
        } catch {}
      }
      return;
    }
    if (type === "turn_done") {
      clearTimeout(pending.timer);
      this.#pending.delete(reqId);
      pending.resolve({
        text: String(msg.text || ""),
        conversationId: String(msg.conversationId || ""),
        model: String(msg.model || ""),
      });
      return;
    }
    if (type === "turn_error") {
      clearTimeout(pending.timer);
      this.#pending.delete(reqId);
      const code = String(msg.code || "web_error");
      const errorMessage = String(msg.message || "网页 AI 执行失败");
      pending.reject(Object.assign(new Error(errorMessage), { code, status: code === "login_required" ? 401 : 502 }));
    }
  }

  async handleHttpPoll({
    clientId,
    version = "",
    siteId,
    open = true,
    loggedIn = null,
    title = "",
    unload = false,
    waitMs = 15_000,
    signal = null,
  } = {}) {
    const cleanClientId = String(clientId || "").trim().slice(0, 96);
    const cleanSiteId = String(siteId || "").trim();
    if (!cleanClientId) {
      throw Object.assign(new Error("缺少 clientId"), { status: 400, code: "missing_client_id" });
    }
    if (!WEB_BRIDGE_SITES.includes(cleanSiteId)) {
      throw Object.assign(new Error(`不支持的网页站点：${cleanSiteId || "(空)"}`), { status: 400, code: "unsupported_site" });
    }

    if (unload) {
      const existing = this.#httpClients.get(cleanClientId);
      if (existing) {
        if (existing.waiter) {
          existing.waiter.resolve([]);
        }
        this.#httpClients.delete(cleanClientId);
        this.#rejectPendingForClient(cleanClientId, "网页标签页已卸载");
        this.#recomputeSitesAndEmit();
      }
      return { ok: true, commands: [] };
    }

    const now = Date.now();
    let client = this.#httpClients.get(cleanClientId);
    if (!client) {
      client = {
        clientId: cleanClientId,
        siteId: cleanSiteId,
        version: String(version || ""),
        open: Boolean(open),
        loggedIn: loggedIn === undefined || loggedIn === null ? null : Boolean(loggedIn),
        title: String(title || "").slice(0, 80),
        lastSeenAt: now,
        queue: [],
        waiter: null,
      };
      this.#httpClients.set(cleanClientId, client);
    } else {
      client.siteId = cleanSiteId;
      client.version = String(version || client.version || "");
      client.open = Boolean(open);
      client.loggedIn = loggedIn === undefined || loggedIn === null ? null : Boolean(loggedIn);
      client.title = String(title || "").slice(0, 80);
      client.lastSeenAt = now;
      if (client.waiter) {
        client.waiter.resolve([]);
      }
    }

    this.#recomputeSitesAndEmit();

    if (client.queue.length > 0) {
      const commands = client.queue.splice(0, client.queue.length);
      return { ok: true, commands };
    }

    const boundedWait = Math.max(0, Math.min(MAX_HTTP_POLL_WAIT_MS, Number(waitMs) || 0));
    if (boundedWait <= 0 || this.#closed || signal?.aborted) {
      return { ok: true, commands: [] };
    }

    const commands = await new Promise((resolveWait) => {
      let settled = false;
      const cleanup = () => {
        if (client.waiter?.resolve === finish) {
          client.waiter = null;
        }
        clearTimeout(timer);
        if (signal && typeof signal.removeEventListener === "function") {
          signal.removeEventListener("abort", onAbort);
        }
      };
      const finish = (cmds = []) => {
        if (settled) return;
        settled = true;
        cleanup();
        client.lastSeenAt = Date.now();
        resolveWait(Array.isArray(cmds) ? cmds : []);
      };
      const onAbort = () => finish([]);
      const timer = setTimeout(() => finish([]), boundedWait);
      timer.unref?.();
      if (signal && typeof signal.addEventListener === "function") {
        signal.addEventListener("abort", onAbort, { once: true });
      }
      client.waiter = { resolve: finish };
    });

    return { ok: true, commands };
  }

  handleHttpEvent({ clientId = "", event = null } = {}) {
    const cleanClientId = String(clientId || "").trim();
    const client = cleanClientId ? this.#httpClients.get(cleanClientId) : null;
    if (client) {
      client.lastSeenAt = Date.now();
      if (event?.loggedIn === null || typeof event?.loggedIn === "boolean") {
        client.loggedIn = event.loggedIn;
        this.#recomputeSitesAndEmit();
      }
    }
    if (event && typeof event === "object") {
      this.#handleMessage(null, event);
    }
    return { ok: true };
  }

  #pickHttpClientForSite(siteId) {
    this.#pruneStaleHttpClients();
    const candidates = [...this.#httpClients.values()]
      .filter((c) => c.siteId === siteId && c.open)
      .sort((a, b) => (b.lastSeenAt || 0) - (a.lastSeenAt || 0));
    return candidates[0] || null;
  }

  #enqueueHttpCommand(client, cmd) {
    client.queue.push(cmd);
    if (client.waiter) {
      const drained = client.queue.splice(0, client.queue.length);
      client.waiter.resolve(drained);
    }
  }

  async sendPrompt({
    siteId,
    conversationKey = "",
    prompt,
    newChat = false,
    timeoutMs = 180_000,
    onDelta = null,
    signal = null,
  }) {
    if (this.#closed) {
      throw Object.assign(new Error("网页桥接服务已关闭"), { code: "bridge_closed", status: 503 });
    }
    if (!WEB_BRIDGE_SITES.includes(siteId)) {
      throw Object.assign(new Error(`不支持的网页站点：${siteId}`), { code: "unsupported_site", status: 400 });
    }
    if (signal?.aborted) {
      throw Object.assign(new Error("请求已中断"), { code: "interrupted", status: 499 });
    }

    const ws = this.#isWsConnected() ? this.#primarySocket : null;
    const httpClient = ws ? null : this.#pickHttpClientForSite(siteId);
    if (!ws && !httpClient) {
      if (this.#httpClients.size > 0) {
        throw Object.assign(new Error(`油猴脚本已连接，但尚未检测到打开的 ${siteId} 网页标签页；请先在浏览器中打开对应页面并保持登录。`), {
          code: "site_tab_not_open",
          status: 503,
        });
      }
      throw Object.assign(new Error("未连接到 RemoDeck 网页桥接（扩展或油猴脚本），请先完成安装并连接。"), {
        code: "bridge_disconnected",
        status: 503,
      });
    }

    const requestId = `wb-${randomUUID()}`;
    const commandPayload = {
      type: "send_prompt",
      requestId,
      siteId,
      conversationKey,
      prompt: String(prompt ?? ""),
      newChat: Boolean(newChat),
      timeoutMs,
    };

    return new Promise((resolvePromise, rejectPromise) => {
      const onAbort = () => {
        clearTimeout(timer);
        void this.interrupt(requestId);
        this.#pending.delete(requestId);
        rejectPromise(Object.assign(new Error("任务已被用户中断"), { code: "interrupted", status: 499 }));
      };

      const cleanupAbort = () => {
        if (signal && typeof signal.removeEventListener === "function") {
          signal.removeEventListener("abort", onAbort);
        }
      };

      const timer = setTimeout(() => {
        cleanupAbort();
        void this.interrupt(requestId);
        this.#pending.delete(requestId);
        rejectPromise(Object.assign(new Error("网页 AI 响应超时"), { code: "timeout", status: 504 }));
      }, Math.max(5000, Number(timeoutMs) || 180_000));
      timer.unref?.();

      if (signal && typeof signal.addEventListener === "function") {
        signal.addEventListener("abort", onAbort, { once: true });
      }

      this.#pending.set(requestId, {
        kind: ws ? "ws" : "http",
        ws,
        clientId: httpClient?.clientId || "",
        onDelta,
        timer,
        resolve: (val) => {
          cleanupAbort();
          resolvePromise(val);
        },
        reject: (err) => {
          cleanupAbort();
          rejectPromise(err);
        },
      });

      if (ws) {
        try {
          ws.send(JSON.stringify(commandPayload));
        } catch (err) {
          clearTimeout(timer);
          cleanupAbort();
          this.#pending.delete(requestId);
          rejectPromise(Object.assign(new Error(`发送给浏览器扩展失败：${err?.message || err}`), {
            code: "bridge_send_failed",
            status: 503,
          }));
        }
      } else {
        this.#enqueueHttpCommand(httpClient, commandPayload);
      }
    });
  }

  async interrupt(requestId = "") {
    const pending = requestId ? this.#pending.get(requestId) : null;
    if (pending?.kind === "http" && pending.clientId) {
      const client = this.#httpClients.get(pending.clientId);
      if (client) {
        this.#enqueueHttpCommand(client, { type: "interrupt", requestId });
        return true;
      }
      return false;
    }
    const ws = this.#primarySocket;
    if (!ws || ws.readyState !== WebSocket.OPEN) return false;
    try {
      ws.send(JSON.stringify({ type: "interrupt", requestId }));
      return true;
    } catch {
      return false;
    }
  }

  async close() {
    this.#closed = true;
    if (this.#pruneTimer) {
      clearInterval(this.#pruneTimer);
      this.#pruneTimer = null;
    }
    if (this.#wsHeartbeatTimer) {
      clearInterval(this.#wsHeartbeatTimer);
      this.#wsHeartbeatTimer = null;
    }
    for (const client of this.#httpClients.values()) {
      if (client.waiter) client.waiter.resolve([]);
    }
    this.#httpClients.clear();
    for (const [reqId, entry] of [...this.#pending.entries()]) {
      clearTimeout(entry.timer);
      this.#pending.delete(reqId);
      entry.reject(Object.assign(new Error("服务正在关闭"), { code: "bridge_closed", status: 503 }));
    }
    for (const client of [...this.#clients]) {
      try {
        client.close();
      } catch {}
    }
    this.#clients.clear();
    this.#primarySocket = null;
    await new Promise((done) => {
      try {
        this.#wss.close(() => done());
      } catch {
        done();
      }
    });
    await this.#writes;
  }
}
