import { randomUUID } from "node:crypto";
import { isInternalAssistantThread, plainText, shortText, threadTail } from "./assistant-signals.mjs";

const topicsOf = (overview) => (overview?.domains || []).flatMap((d) => d.topics || []);
const threadsOfTopic = (topic) => [...(topic?.activeThreads || []), ...(topic?.archivedThreads || [])];
const TRACKED_TTL_MS = 24 * 3600_000;
const MAX_TRACKED_THREADS = 100;
const READ_TAIL_TIMEOUT_MS = 600;

/**
 * Tracks assistant-dispatched threads (persisted across restarts), persists completion/failure/approval
 * notices on hub events with concise real excerpts, and serves unread/voice-pending notification queries.
 */
export class AssistantNoticeTracker {
  #trackedThreads = new Map();
  #trackedLoaded = false;
  #loadPromise = null;
  #ctx;

  constructor(ctx = {}) {
    this.#ctx = ctx;
  }

  async #loadTrackedOnce() {
    if (this.#trackedLoaded) return;
    if (this.#loadPromise) return this.#loadPromise;
    this.#loadPromise = (async () => {
      try {
        const store = this.#ctx.getStore?.();
        const dataDir = this.#ctx.getDataDir?.();
        if (!store || !dataDir) return;
        const saved = await store.read("tracked-threads", {}).catch(() => ({}));
        const cutoff = (this.#ctx.now?.() || Date.now()) - TRACKED_TTL_MS;
        if (saved && typeof saved === "object") {
          for (const [tid, entry] of Object.entries(saved)) {
            if (!tid || !entry || typeof entry !== "object") continue;
            if ((Number(entry.updatedAt) || 0) < cutoff) continue;
            if (!this.#trackedThreads.has(tid)) {
              this.#trackedThreads.set(tid, entry);
            }
          }
        }
      } finally {
        this.#trackedLoaded = true;
        this.#loadPromise = null;
      }
    })();
    return this.#loadPromise;
  }

  #pruneTrackedLocked(nowMs) {
    const cutoff = nowMs - TRACKED_TTL_MS;
    for (const [tid, entry] of this.#trackedThreads.entries()) {
      if (!entry || (Number(entry.updatedAt) || 0) < cutoff) {
        this.#trackedThreads.delete(tid);
      }
    }
    while (this.#trackedThreads.size > MAX_TRACKED_THREADS) {
      const oldest = this.#trackedThreads.keys().next().value;
      if (!oldest) break;
      this.#trackedThreads.delete(oldest);
    }
  }

  rememberDispatchedThread(threadId = "", meta = {}) {
    const id = String(threadId || "").trim();
    if (!id) return;
    const nowMs = Number(this.#ctx.now?.()) || Date.now();
    const prev = this.#trackedThreads.get(id) || {};
    const entry = {
      threadId: id,
      topicId: String(meta?.topicId || prev.topicId || "").trim(),
      topicName: String(meta?.topicName || prev.topicName || "").trim(),
      title: shortText(meta?.title || prev.title || "", 80),
      provider: String(meta?.provider || prev.provider || "").trim(),
      model: String(meta?.model || prev.model || "").trim(),
      action: String(meta?.action || prev.action || "dispatch").trim(),
      sessionId: String(meta?.sessionId || prev.sessionId || "").trim(),
      updatedAt: nowMs,
    };
    this.#trackedThreads.delete(id);
    this.#trackedThreads.set(id, entry);
    this.#pruneTrackedLocked(nowMs);

    const store = this.#ctx.getStore?.();
    const dataDir = this.#ctx.getDataDir?.();
    if (store && dataDir) {
      void store.update("tracked-threads", (raw) => {
        const base = raw && typeof raw === "object" && !Array.isArray(raw) ? { ...raw } : {};
        const cutoff = nowMs - TRACKED_TTL_MS;
        for (const [k, v] of Object.entries(base)) {
          if (!v || (Number(v.updatedAt) || 0) < cutoff) delete base[k];
        }
        const diskPrev = base[id] && typeof base[id] === "object" ? base[id] : {};
        const merged = {
          ...diskPrev,
          ...entry,
          topicId: entry.topicId || diskPrev.topicId || "",
          topicName: entry.topicName || diskPrev.topicName || "",
          title: entry.title || diskPrev.title || "",
          provider: entry.provider || diskPrev.provider || "",
          model: entry.model || diskPrev.model || "",
          sessionId: entry.sessionId || diskPrev.sessionId || "",
        };
        this.#trackedThreads.set(id, merged);
        base[id] = merged;
        const keys = Object.keys(base);
        if (keys.length > MAX_TRACKED_THREADS) {
          keys
            .sort((a, b) => (Number(base[a]?.updatedAt) || 0) - (Number(base[b]?.updatedAt) || 0))
            .slice(0, keys.length - MAX_TRACKED_THREADS)
            .forEach((k) => delete base[k]);
        }
        return base;
      }, {}).catch(() => {});
    }
  }

  async listRecentTrackedThreads({ sessionId = "", limit = 5 } = {}) {
    await this.#loadTrackedOnce();
    const nowMs = Number(this.#ctx.now?.()) || Date.now();
    this.#pruneTrackedLocked(nowMs);
    const cleanSid = String(sessionId || "").trim();
    const entries = [...this.#trackedThreads.values()];
    entries.sort((a, b) => {
      const aMatch = cleanSid && a.sessionId === cleanSid ? 1 : 0;
      const bMatch = cleanSid && b.sessionId === cleanSid ? 1 : 0;
      if (bMatch !== aMatch) return bMatch - aMatch;
      return (Number(b.updatedAt) || 0) - (Number(a.updatedAt) || 0);
    });
    return entries.slice(0, Math.max(1, Math.min(20, Number(limit) || 5)));
  }

  async #extractCompletedTail(hub, threadId, evt, isCodexCompleted) {
    const inlineTurn = isCodexCompleted ? evt.params?.turn : evt.turn;
    if (inlineTurn?.items?.length) {
      const tail = threadTail({ turns: [inlineTurn] });
      if (tail?.text) return tail;
    }
    const directText = String(evt.lastAgentMessage || evt.params?.turn?.lastAgentMessage || evt.message || "").trim();
    if (directText) {
      return threadTail({ turns: [{ status: "completed", items: [{ type: "agentMessage", text: directText }] }] });
    }
    if (typeof hub?.readThread === "function") {
      let timer = null;
      try {
        const res = await Promise.race([
          hub.readThread(threadId, { limit: 1, detail: "auto", passive: true }).catch(() => null),
          new Promise((resolve) => {
            timer = setTimeout(() => resolve(null), READ_TAIL_TIMEOUT_MS);
            timer.unref?.();
          }),
        ]);
        if (res?.thread) {
          const tail = threadTail(res.thread);
          if (tail) return tail;
        }
      } finally {
        if (timer) clearTimeout(timer);
      }
    }
    return null;
  }

  async handleHubEvent(eventName, payload = {}) {
    const dataDir = this.#ctx.getDataDir?.();
    if (!dataDir) return null;
    if (eventName !== "provider_event" && eventName !== "turn_completed" && eventName !== "server_request") {
      return null;
    }
    const isApprovalReq = eventName === "server_request";
    const evt = (isApprovalReq && payload?.request && typeof payload.request === "object")
      ? payload.request
      : (payload || {});
    const isCodexCompleted = !isApprovalReq && evt.method === "turn/completed";
    const isUnifiedCompleted = !isApprovalReq && (evt.type === "turn_completed" || eventName === "turn_completed");
    if (!isApprovalReq && !isCodexCompleted && !isUnifiedCompleted) return null;

    const threadId = String(evt.threadId || "").trim();
    if (!threadId) return null;

    let rawStatus = "completed";
    if (!isApprovalReq) {
      rawStatus = isCodexCompleted
        ? (evt.params?.turn?.status || "completed")
        : (evt.status || "completed");
      if (rawStatus === "interrupted") return null;
    }

    const hub = this.#ctx.getHub?.();
    const meta = hub?.listThreadsMeta?.() || {};
    if (meta[threadId]?.internal || isInternalAssistantThread({ id: threadId, title: evt.title, cwd: evt.cwd, internal: evt.internal })) {
      return null;
    }

    await this.#loadTrackedOnce();
    const openTickets = await (this.#ctx.openTickets?.() || Promise.resolve([])).catch(() => []);
    const matchedTicket = openTickets.find((tk) => Array.isArray(tk.threadIds) && tk.threadIds.includes(threadId)) || null;
    const trackedMeta = this.#trackedThreads.get(threadId) || null;
    if (!trackedMeta && !matchedTicket) return null;

    let topicId = matchedTicket?.topicId || trackedMeta?.topicId || "";
    let topicName = trackedMeta?.topicName || "";
    let threadTitle = matchedTicket?.title || meta[threadId]?.customName || trackedMeta?.title || String(evt.title || "").trim();
    const getOverview = this.#ctx.getOverview;
    if ((!topicName || !threadTitle) && typeof getOverview === "function") {
      const overview = await Promise.resolve(getOverview()).catch(() => null);
      for (const tp of topicsOf(overview || {})) {
        const th = threadsOfTopic(tp).find((t) => t.id === threadId);
        if (th || (topicId && tp.id === topicId)) {
          if (!topicId) topicId = tp.id;
          if (!topicName) topicName = tp.name || "";
          if (th?.title && !matchedTicket?.title) threadTitle = th.title;
          break;
        }
      }
    }

    const label = shortText(threadTitle || topicName || "后台任务", 24);
    let kind = "completed";
    let dedupeKey = "";
    let text = "";
    let summary = "";
    let requestId = "";
    let asking = false;
    let question = "";

    if (isApprovalReq) {
      requestId = String(evt.id || "").trim();
      if (!requestId) return null;
      kind = "approval";
      dedupeKey = `req:${requestId}`;
      const reqDetail = shortText(plainText(evt.title || evt.question || evt.command || "需要你确认授权"), 44);
      summary = reqDetail;
      text = `「${label}」正在等你拍板：${reqDetail}`;
    } else if (rawStatus === "failed") {
      kind = "failed";
      const turnId = String(isCodexCompleted ? (evt.params?.turn?.id || "") : (evt.turnId || evt.turn?.id || "")).trim();
      dedupeKey = `${matchedTicket?.id || threadId}:${turnId || rawStatus}`;
      const rawErr = evt.error?.shortError || evt.error?.message || evt.params?.turn?.error?.shortError || evt.params?.turn?.error?.message || evt.lastError || "";
      summary = shortText(plainText(rawErr), 48);
      text = summary
        ? `「${label}」执行出错了（${summary}），可以打开看看`
        : `「${label}」执行出错了，可以打开看看`;
    } else {
      const turnId = String(isCodexCompleted ? (evt.params?.turn?.id || "") : (evt.turnId || evt.turn?.id || "")).trim();
      dedupeKey = `${matchedTicket?.id || threadId}:${turnId || rawStatus}`;
      const tail = await this.#extractCompletedTail(hub, threadId, evt, isCodexCompleted);
      if (tail?.asking && tail?.question) {
        asking = true;
        question = shortText(tail.question, 80);
        summary = question;
        text = `「${label}」已经跑完了，停下来问你：${shortText(question, 50)}`;
      } else {
        summary = shortText(plainText(tail?.evidence || tail?.text || ""), 60);
        text = summary
          ? `「${label}」已经跑完了，结果是：${summary}`
          : `「${label}」已经跑完了，可以验收`;
      }
    }

    const entry = {
      id: `ntc_${randomUUID().slice(0, 8)}`,
      dedupeKey,
      kind,
      ...(requestId ? { requestId } : {}),
      ...(asking ? { asking: true, question } : {}),
      taskId: matchedTicket?.id || "",
      threadId,
      topicId,
      topicName,
      title: label,
      summary,
      text,
      createdAt: new Date(this.#ctx.now()).toISOString(),
      deliveredVoiceAt: "",
      seenAt: "",
    };

    const store = this.#ctx.getStore?.();
    let inserted = false;
    await store.update("notices", (rawList) => {
      const list = Array.isArray(rawList) ? rawList : [];
      if (list.some((item) => item?.dedupeKey === dedupeKey)) return list;
      inserted = true;
      return [...list, entry].slice(-50);
    }, []);
    return inserted ? entry : null;
  }

  async popPendingVoiceNotices({ limit = 1 } = {}) {
    if (!this.#ctx.getDataDir?.()) return { notices: [], remainingCount: 0 };
    const cap = Math.max(0, Math.min(10, Number(limit) || 1));
    if (!cap) return { notices: [], remainingCount: 0 };
    const popped = [];
    let remainingCount = 0;
    const nowIso = new Date(this.#ctx.now()).toISOString();
    const store = this.#ctx.getStore?.();
    await store.update("notices", (rawList) => {
      const list = Array.isArray(rawList) ? rawList : [];
      const updated = list.map((item) => {
        if (item && !item.deliveredVoiceAt && popped.length < cap) {
          const nextItem = { ...item, deliveredVoiceAt: nowIso };
          popped.push(nextItem);
          return nextItem;
        }
        return item;
      });
      remainingCount = updated.filter((item) => item && !item.deliveredVoiceAt).length;
      return updated;
    }, []);
    return { notices: popped, remainingCount };
  }

  async listUnreadNotices({ limit = 10 } = {}) {
    if (!this.#ctx.getDataDir?.()) return { notices: [], unreadCount: 0 };
    const cap = Math.max(1, Math.min(50, Number(limit) || 10));
    const store = this.#ctx.getStore?.();
    const rawList = await store.read("notices", []);
    const list = Array.isArray(rawList) ? rawList : [];
    const unread = list.filter((n) => n && !n.seenAt);
    return { notices: unread.slice(-cap).reverse(), unreadCount: unread.length };
  }

  async ackNotices(ids = [], { voiceOnly = false } = {}) {
    if (!this.#ctx.getDataDir?.()) return { ok: true, updatedCount: 0 };
    const idSet = new Set((Array.isArray(ids) ? ids : []).map((x) => String(x || "").trim()).filter(Boolean));
    const nowIso = new Date(this.#ctx.now()).toISOString();
    let updatedCount = 0;
    const store = this.#ctx.getStore?.();
    await store.update("notices", (rawList) => {
      const list = Array.isArray(rawList) ? rawList : [];
      return list.map((item) => {
        if (!item) return item;
        if (idSet.size && !idSet.has(item.id)) return item;
        if (voiceOnly) {
          if (item.deliveredVoiceAt) return item;
          updatedCount += 1;
          return { ...item, deliveredVoiceAt: nowIso };
        }
        if (item.seenAt && item.deliveredVoiceAt) return item;
        updatedCount += 1;
        return {
          ...item,
          seenAt: item.seenAt || nowIso,
          deliveredVoiceAt: item.deliveredVoiceAt || nowIso,
        };
      });
    }, []);
    return { ok: true, updatedCount };
  }
}
