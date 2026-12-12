import { randomUUID } from "node:crypto";
import { isValidProvider } from "./composite-id.mjs";
import { shortText } from "./assistant-signals.mjs";
import { cleanTaskCriteria } from "./task-store.mjs";

const ASSISTANT_PROVIDERS = new Set(["codex", "claude", "antigravity", "grok", "qoder", "zcode"]);
const topicsOf = (overview) => (overview?.domains || []).flatMap((d) => d.topics || []);
const threadsOfTopic = (topic) => [...(topic?.activeThreads || []), ...(topic?.archivedThreads || [])];
const error = (message, status = 400) => Object.assign(new Error(message), { status });

export const ACTION_RISK_TIERS = Object.freeze({
  direct: Object.freeze(["focus_topic", "open_thread", "archive_preview", "reorg_preview"]),
  toggle: Object.freeze(["continue_thread", "pin_ticket", "update_ticket", "save_memory", "approve_request:decline"]),
  confirm: Object.freeze(["dispatch", "interrupt_thread", "approve_request:accept"]),
});

export function resolveActionRisk(intent = "", action = {}) {
  const cleanIntent = String(intent || "").trim();
  if (ACTION_RISK_TIERS.direct.includes(cleanIntent)) return "direct";
  if (cleanIntent === "approve_request") {
    return action?.decision === "decline" ? "toggle" : "confirm";
  }
  if (ACTION_RISK_TIERS.confirm.includes(cleanIntent)) return "confirm";
  return "toggle";
}

export function normalizeAssistantProvider(value) {
  const lower = String(value || "").trim().toLowerCase();
  if (!lower || lower === "auto") return "";
  if (lower === "agy") return "antigravity";
  return (ASSISTANT_PROVIDERS.has(lower) || isValidProvider(lower)) ? lower : "";
}

export function resolveAssistantDispatchAgent(rawAgentKey, availableProfiles = []) {
  const raw = String(rawAgentKey || "").trim();
  const lower = raw.toLowerCase();
  if (!raw || lower === "auto") return { agentKey: "", preferredProvider: "" };

  const profiles = Array.isArray(availableProfiles) ? availableProfiles : [];
  const keyOf = (p) => `${p.provider}:${p.id || "default"}`;

  const exact = profiles.find((p) => keyOf(p) === raw)
    || profiles.find((p) => keyOf(p).toLowerCase() === lower);
  if (exact) return { agentKey: keyOf(exact), preferredProvider: "" };

  const provider = normalizeAssistantProvider(raw);
  if (provider) {
    if (!profiles.length || profiles.some((p) => p.provider === provider)) {
      return { agentKey: "", preferredProvider: provider };
    }
    return { agentKey: provider, preferredProvider: "" };
  }

  if (profiles.length) {
    const aliasMatches = profiles.filter((p) => {
      const candidates = [p?.health?.alias, p?.alias, p?.label, p?.account?.email]
        .map((v) => String(v || "").trim().toLowerCase())
        .filter(Boolean);
      return candidates.includes(lower);
    });
    if (aliasMatches.length === 1) {
      return { agentKey: keyOf(aliasMatches[0]), preferredProvider: "" };
    }
  }

  if (raw.includes(":")) {
    const prefixProv = normalizeAssistantProvider(raw.split(":")[0]);
    if (prefixProv && profiles.some((p) => p.provider === prefixProv)) {
      return { agentKey: "", preferredProvider: prefixProv };
    }
    return { agentKey: raw, preferredProvider: "" };
  }

  return { agentKey: "", preferredProvider: "" };
}

const MODEL_PROVIDER_PREFIX_PATTERNS = [
  { re: /^(?:gemini|gpt-oss)/i, provider: "antigravity" },
  { re: /^claude-/i, provider: "claude" },
  { re: /^(?:gpt-|o1|o3|o4|codex)/i, provider: "codex" },
  { re: /^grok/i, provider: "grok" },
];

export function resolveAssistantDispatchModel(rawModel, availableProfiles = [], modelsByProvider = null) {
  const raw = String(rawModel || "").trim();
  if (!raw || raw.toLowerCase() === "auto") return { model: "", inferredProvider: "" };
  const lower = raw.toLowerCase();
  const norm = lower.replace(/[\s_-]+/g, "");
  const profiles = Array.isArray(availableProfiles) ? availableProfiles : [];
  const hasProvider = (prov) => !profiles.length || profiles.some((p) => p.provider === prov);

  const rawEntries = modelsByProvider instanceof Map
    ? [...modelsByProvider.entries()]
    : (modelsByProvider && typeof modelsByProvider === "object" ? Object.entries(modelsByProvider) : []);
  // Prefer native provider for claude-* / gpt-* over Antigravity proxy entries when both are installed.
  const entries = [...rawEntries].sort(([a], [b]) => {
    const rank = (p) => (p === "claude" || p === "codex" ? 0 : p === "antigravity" ? 2 : 1);
    return rank(a) - rank(b);
  });

  for (const [prov, items] of entries) {
    if (!hasProvider(prov)) continue;
    for (const item of Array.isArray(items) ? items : []) {
      const id = String(item?.id || item?.model || item || "").trim();
      const disp = String(item?.displayName || "").trim();
      if (!id) continue;
      if (id.toLowerCase() === lower || disp.toLowerCase() === lower || id.toLowerCase().replace(/[\s_-]+/g, "") === norm) {
        return { model: id, inferredProvider: prov };
      }
    }
  }

  let model = raw;
  let inferredProvider = "";
  const isExplicitModelId = /^(?:claude|gemini|gpt|o[134]|grok)-/i.test(raw);
  const isOrchestrator = /(?:orchestrator|协调|指挥|\bob\b)/i.test(lower);
  if (isExplicitModelId) {
    for (const pat of MODEL_PROVIDER_PREFIX_PATTERNS) {
      if (pat.re.test(raw)) {
        inferredProvider = pat.provider;
        break;
      }
    }
  } else if (norm.includes("neon")) {
    model = isOrchestrator ? "gemini-pro-orchestrator-neon" : "gemini-4-neon";
    inferredProvider = "antigravity";
  } else if (norm.includes("carbon")) {
    model = isOrchestrator ? "gemini-pro-orchestrator" : "gemini-4-carbon";
    inferredProvider = "antigravity";
  } else if (norm.includes("argon")) {
    model = isOrchestrator ? "gemini-pro-orchestrator-argon" : "gemini-4-argon";
    inferredProvider = "antigravity";
  } else if (norm.includes("hydrogen")) {
    model = "gemini-4-hydrogen-low";
    inferredProvider = "antigravity";
  } else if (norm.includes("flash")) {
    model = "gemini-3.8-flash";
    inferredProvider = "antigravity";
  } else if (norm.includes("opus")) {
    model = "claude-opus-5-5";
    inferredProvider = "claude";
  } else if (norm.includes("sonnet")) {
    model = "claude-sonnet-5-5";
    inferredProvider = "claude";
  } else if (norm.includes("haiku")) {
    model = "claude-haiku-4-5";
    inferredProvider = "claude";
  } else if (norm.includes("terra")) {
    model = "gpt-6.1-terra";
    inferredProvider = "codex";
  } else {
    for (const [prov, items] of entries) {
      if (!hasProvider(prov)) continue;
      for (const item of Array.isArray(items) ? items : []) {
        const id = String(item?.id || item?.model || item || "").trim();
        const disp = String(item?.displayName || "").trim();
        if (!id) continue;
        if (id.toLowerCase().includes(lower) || (disp && disp.toLowerCase().includes(lower))) {
          return { model: id, inferredProvider: prov };
        }
      }
    }
    for (const pat of MODEL_PROVIDER_PREFIX_PATTERNS) {
      if (pat.re.test(raw)) {
        inferredProvider = pat.provider;
        break;
      }
    }
  }

  if (inferredProvider && profiles.length && !profiles.some((p) => p.provider === inferredProvider)) {
    for (const [prov, items] of entries) {
      if (profiles.some((p) => p.provider === prov) && (Array.isArray(items) ? items : []).some((m) => (m?.id || m?.model || m) === model)) {
        inferredProvider = prov;
        break;
      }
    }
  }

  return { model, inferredProvider };
}

/**
 * Owns risk classification, pending proposal cache, action validation, dispatch enrichment,
 * and execution of confirmed/auto-executed assistant actions.
 */
export class AssistantProposalManager {
  #proposals = new Map();
  #proposalTtlMs;
  #ctx;

  constructor({ proposalTtlMs = 60_000, ...ctx } = {}) {
    this.#proposalTtlMs = Math.max(5_000, Number(proposalTtlMs) || 60_000);
    this.#ctx = ctx;
  }

  pruneProposals() {
    const t = this.#ctx.now();
    for (const [id, entry] of this.#proposals.entries()) {
      if (!entry || entry.expiresAt <= t) this.#proposals.delete(id);
    }
    while (this.#proposals.size > 200) {
      const oldest = this.#proposals.keys().next().value;
      if (!oldest) break;
      this.#proposals.delete(oldest);
    }
  }

  registerProposal(proposal, { callKey = "" } = {}) {
    if (!proposal || !proposal.intent) return null;
    this.pruneProposals();
    const cleanKey = String(callKey || "").trim();
    if (cleanKey) {
      for (const [oldId, oldEntry] of this.#proposals.entries()) {
        if (oldEntry.callKey === cleanKey) this.#proposals.delete(oldId);
      }
    }
    const id = String(proposal.id || `act_${randomUUID().slice(0, 8)}`).trim();
    const risk = proposal.risk || resolveActionRisk(proposal.intent, proposal.payload);
    const routesSummary = Array.isArray(proposal.routesSummary) && proposal.routesSummary.length ? proposal.routesSummary : null;
    const isDispatch = proposal.intent === "dispatch";
    const dispatchMeta = isDispatch
      ? {
          ...(proposal.aiPlanned ? { aiPlanned: true } : {}),
          ...(proposal.aiModel ? { aiModel: String(proposal.aiModel).trim() } : {}),
          ...(proposal.instruction || proposal.payload?.instruction
            ? { instruction: String(proposal.instruction || proposal.payload?.instruction || "").trim() }
            : {}),
          ...(proposal.model || proposal.payload?.model
            ? { model: String(proposal.model || proposal.payload?.model || "").trim() }
            : {}),
          inheritContext: (proposal.inheritContext ?? proposal.payload?.inheritContext) !== false,
        }
      : {};
    const nowMs = this.#ctx.now();
    this.#proposals.set(id, {
      id,
      callKey: cleanKey,
      intent: proposal.intent,
      risk,
      summary: proposal.summary || "",
      payload: proposal.payload || {},
      routesSummary,
      dispatchMeta,
      createdAt: nowMs,
      expiresAt: nowMs + this.#proposalTtlMs,
    });
    return {
      id,
      intent: proposal.intent,
      risk,
      summary: proposal.summary || "",
      ...dispatchMeta,
      ...(routesSummary ? { routes: routesSummary } : {}),
    };
  }

  getPendingProposal(proposalId = "", { callKey = "" } = {}) {
    this.pruneProposals();
    const id = String(proposalId || "").trim();
    if (!id) return null;
    const entry = this.#proposals.get(id);
    if (!entry) return null;
    const cleanKey = String(callKey || "").trim();
    if (cleanKey && entry.callKey && entry.callKey !== cleanKey) return null;
    return {
      id: entry.id,
      intent: entry.intent,
      risk: entry.risk,
      summary: entry.summary,
      ...(entry.dispatchMeta || {}),
      ...(entry.routesSummary ? { routes: entry.routesSummary } : {}),
      expiresAt: entry.expiresAt,
    };
  }

  cancelProposal(proposalId = "") {
    this.pruneProposals();
    const id = String(proposalId || "").trim();
    const cleared = id ? this.#proposals.delete(id) : false;
    return { ok: true, cleared };
  }

  async draftDispatchCriteriaAsync(tasks = []) {
    const taskStore = this.#ctx.getTaskStore?.();
    const llm = this.#ctx.getLlm?.();
    if (!taskStore || typeof llm?.draftTicket !== "function") return;
    for (const tk of tasks) {
      try {
        const draft = await llm.draftTicket({
          title: tk.title,
          ask: tk.goal || tk.title,
          reply: "",
          background: true,
        });
        if (Array.isArray(draft?.criteria) && draft.criteria.length) {
          await taskStore.update(tk.id, { criteria: draft.criteria, actor: "assistant" });
          this.#ctx.notifyJudged?.();
        }
      } catch { /* best-effort background criteria drafting */ }
    }
  }

  async enrichDispatchProposal(proposal, { preferFastSingleRoute = false, rawText = "" } = {}) {
    const dispatchImpl = this.#ctx.getDispatchImpl?.();
    if (!proposal || proposal.intent !== "dispatch" || typeof dispatchImpl !== "function") {
      return null;
    }
    const payload = proposal.payload || {};
    const splitRe = /(?:分别|同时|顺便|以及|两路|多路|拆成|拆单|并且|1[.、].*2[.、]|[;；\n])/;
    const multiOrAmbiguous = splitRe.test(String(payload.instruction || "")) || splitRe.test(String(rawText || ""));
    const useAiPlanner = !preferFastSingleRoute || !String(payload.topicId || "").trim() || multiOrAmbiguous;
    const preview = await dispatchImpl({
      text: payload.instruction || "",
      topicId: payload.topicId || "",
      mode: payload.mode || "auto",
      preferredProvider: payload.preferredProvider || "auto",
      agentKey: payload.agentKey || "auto",
      ...(payload.model ? { model: payload.model } : {}),
      inheritContext: payload.inheritContext !== false,
      confirmOnly: true,
      useAiPlanner,
    }).catch(() => null);
    if (preview?.chatOnly) {
      return { chatOnly: true, reply: String(preview.reply || "").trim() };
    }
    const routes = Array.isArray(preview?.routes) ? preview.routes : [];
    if (!routes.length) return null;
    payload.approvedRoutes = routes;
    const routesSummary = routes.map((r) => ({
      topicId: r.topicId || "",
      topicName: r.topicName || "",
      agentKey: r.agentKey || "",
      agentLabel: r.agentLabel || r.providerLabel || r.provider || "自动匹配",
      provider: r.provider || "",
      modelLabel: r.modelLabel || r.model || payload.model || "",
      effort: r.effort || "",
      segmentText: shortText(r.segmentText || "", 60),
      taskBrief: shortText(r.taskBrief || r.segmentText || "", 80),
      action: r.action || "spawn_parallel",
      hasTopicDigest: Boolean(r.hasTopicDigest),
      diffLabel: r.taskDifficultyLabel || r.diffLabel || "",
      reason: r.reason || "",
      agentReason: r.agentReason || "",
    }));
    const shortAgent = (r) => shortText(String(r.agentLabel || r.provider || "自动").replace(/\s*[（(].*?[）)]/g, "").trim(), 16) || "自动";
    const interruptPrefix = payload.interruptThreadId ? "停掉旧工位并" : "";
    const confirmText = routesSummary.length === 1
      ? `准备${interruptPrefix}派给「${routesSummary[0].topicName || "工作区"}」的${shortAgent(routesSummary[0])}${routesSummary[0].modelLabel ? `(${shortText(routesSummary[0].modelLabel, 36)})` : ""}处理：${shortText(routesSummary[0].segmentText || payload.instruction, 24)}，确认发吗？`
      : `准备拆 ${routesSummary.length} 路：${routesSummary.map((r, i) => `${i + 1}给「${r.topicName || "工作区"}」的${shortAgent(r)}`).join("，")}，确认发吗？`;
    proposal.summary = confirmText;
    proposal.routesSummary = routesSummary;
    proposal.aiPlanned = Boolean(preview?.aiPlanned);
    proposal.aiModel = String(preview?.aiModel || "").trim();
    proposal.instruction = String(payload.instruction || "").trim();
    proposal.inheritContext = payload.inheritContext !== false;
    proposal.model = String(payload.model || "").trim();
    return { proposal, confirmText };
  }

  async createDispatchProposal({
    instruction = "",
    text = "",
    topicId = "",
    agentKey = "auto",
    mode = "auto",
    preferredProvider = "auto",
    model = "",
    inheritContext = true,
    callKey = "",
  } = {}) {
    const cleanInstruction = shortText(instruction || text || "", 600);
    if (!cleanInstruction) {
      throw error("缺少派工指令", 400);
    }
    const proposal = {
      id: `act_${randomUUID().slice(0, 8)}`,
      intent: "dispatch",
      risk: resolveActionRisk("dispatch"),
      summary: `派工：${shortText(cleanInstruction, 40)}`,
      payload: {
        intent: "dispatch",
        instruction: cleanInstruction,
        topicId: String(topicId || "").trim(),
        mode: String(mode || "auto").trim() || "auto",
        preferredProvider: String(preferredProvider || "auto").trim() || "auto",
        agentKey: String(agentKey || "auto").trim() || "auto",
        ...(model ? { model: String(model).trim() } : {}),
        inheritContext: inheritContext !== false,
      },
    };
    const enriched = await this.enrichDispatchProposal(proposal);
    if (enriched?.chatOnly) {
      return { ok: true, chatOnly: true, reply: enriched.reply || "" };
    }
    if (!enriched?.proposal) {
      return { ok: true, proposal: null, routes: [] };
    }
    const registered = this.registerProposal(enriched.proposal, { callKey });
    return { ok: true, proposal: registered };
  }

  validateAndBuildAction(parsed, overview, pendingRequests = [], availableProfiles = [], modelsByProvider = null) {
    if (!parsed || !parsed.intent || parsed.intent === "chat") return {};
    const action = parsed.action || {};
    const topics = topicsOf(overview);
    const topicIds = new Set(topics.map((t) => t.id));
    const allThreads = [...topics.flatMap(threadsOfTopic), ...(overview.unassignedActive || [])];
    const allCards = [...topics.flatMap((t) => t.assistantSignals?.cards || []), ...(overview.assistantInbox?.cards || [])];
    const allTickets = overview.assistantTickets || [];
    const findThread = (id) => (typeof id === "string" && id ? allThreads.find((t) => t.id === id) : null);
    const findReq = (id) => (typeof id === "string" && id ? pendingRequests.find((r) => r.id === id) : null);
    const findTicket = (id) => (typeof id === "string" && id ? allTickets.find((tk) => tk.id === id) : null);

    if (parsed.intent === "focus_topic") {
      const tid = topicIds.has(action.topicId) ? action.topicId : (topicIds.has(parsed.focusTopicId) ? parsed.focusTopicId : "");
      return tid ? { clientEffect: { type: "focus", topicId: tid } } : {};
    }
    if (parsed.intent === "open_thread") {
      const th = findThread(action.threadId);
      return th ? { clientEffect: { type: "open_thread", threadId: th.id } } : {};
    }
    if (parsed.intent === "archive_preview") {
      const tid = topicIds.has(action.topicId) ? action.topicId : (topicIds.has(parsed.focusTopicId) ? parsed.focusTopicId : "");
      const staleDays = Number(action.staleDays) > 0 ? Math.min(365, Math.round(Number(action.staleDays))) : 3;
      return { clientEffect: { type: "archive_preview", topicId: tid, staleDays } };
    }
    if (parsed.intent === "reorg_preview") {
      const instruction = shortText(action.instruction || "", 400);
      return instruction ? { clientEffect: { type: "reorg_preview", instruction } } : {};
    }
    if (parsed.intent === "approve_request") {
      const req = findReq(action.requestId);
      const decision = action.decision === "decline" ? "decline" : action.decision === "accept" ? "accept" : "";
      if (!req || !decision) return {};
      return {
        proposal: {
          id: `act_${randomUUID().slice(0, 8)}`,
          intent: "approve_request",
          risk: resolveActionRisk("approve_request", { decision }),
          summary: `${decision === "accept" ? "批准" : "拒绝"}待拍板「${shortText(req.title || req.command || req.id, 30)}」`,
          payload: { intent: "approve_request", requestId: req.id, decision, threadId: req.threadId || "" },
        },
      };
    }
    if (parsed.intent === "continue_thread") {
      const th = findThread(action.threadId);
      if (!th) return {};
      const card = (typeof action.cardId === "string" && allCards.find((c) => c.id === action.cardId))
        || allCards.find((c) => c.threadId === th.id) || null;
      const message = shortText(action.message || "", 500) || "请从当前工位继续推进未完成工作。";
      return {
        proposal: {
          id: `act_${randomUUID().slice(0, 8)}`,
          intent: "continue_thread",
          risk: resolveActionRisk("continue_thread", action),
          summary: `让「${shortText(th.title || th.id, 24)}」续做：${shortText(message, 36)}`,
          payload: { intent: "continue_thread", threadId: th.id, ...(card ? { cardId: card.id } : {}), message },
        },
      };
    }
    if (parsed.intent === "interrupt_thread") {
      const th = findThread(action.threadId);
      if (!th) return {};
      return {
        proposal: {
          id: `act_${randomUUID().slice(0, 8)}`,
          intent: "interrupt_thread",
          risk: resolveActionRisk("interrupt_thread", action),
          summary: `中断「${shortText(th.title || th.id, 28)}」当前执行`,
          payload: { intent: "interrupt_thread", threadId: th.id },
        },
      };
    }
    if (parsed.intent === "pin_ticket") {
      const th = findThread(action.threadId);
      if (!th) return {};
      const criteria = Array.isArray(action.criteria) ? cleanTaskCriteria(action.criteria) : undefined;
      return {
        proposal: {
          id: `act_${randomUUID().slice(0, 8)}`,
          intent: "pin_ticket",
          risk: resolveActionRisk("pin_ticket", action),
          summary: `把「${shortText(action.title || th.title || th.id, 24)}」钉成任务`,
          payload: {
            intent: "pin_ticket",
            threadId: th.id,
            ...(action.title ? { title: shortText(action.title, 40) } : {}),
            ...(action.goal ? { goal: shortText(action.goal, 200) } : {}),
            ...(criteria ? { criteria } : {}),
          },
        },
      };
    }
    if (parsed.intent === "update_ticket") {
      const tk = findTicket(action.ticketId);
      if (!tk) return {};
      const criteria = action.criteria !== undefined ? cleanTaskCriteria(action.criteria) : undefined;
      const status = action.status && ["open", "done", "dropped"].includes(action.status) ? action.status : undefined;
      return {
        proposal: {
          id: `act_${randomUUID().slice(0, 8)}`,
          intent: "update_ticket",
          risk: resolveActionRisk("update_ticket", action),
          summary: `更新任务「${shortText(tk.title, 24)}」`,
          payload: {
            intent: "update_ticket",
            ticketId: tk.id,
            ...(action.goal !== undefined ? { goal: shortText(action.goal, 200) } : {}),
            ...(criteria !== undefined ? { criteria } : {}),
            ...(status ? { status } : {}),
          },
        },
      };
    }
    if (parsed.intent === "save_memory") {
      const rawScope = String(action.scope || action.topicId || parsed.focusTopicId || "me").trim();
      let scope = "me";
      let scopeLabel = "全局个人记忆";
      if (topicIds.has(rawScope)) {
        const tp = topics.find((t) => t.id === rawScope);
        scope = tp?.memoryScope || rawScope;
        scopeLabel = tp?.name || rawScope;
      } else if (rawScope === "me") {
        scope = "me";
      } else if (/^area:[\w\u4e00-\u9fa5-]+$/i.test(rawScope)) {
        scope = rawScope;
        scopeLabel = rawScope.slice(5);
      }
      const key = shortText(action.key || "", 60);
      const value = shortText(action.value || "", 240);
      const text = shortText(action.text || (!key ? action.value : "") || "", 240);
      const kind = (action.kind === "fact" || (key && value && !action.text)) ? "fact" : "decision";
      if (kind === "fact" && (!key || !value)) return {};
      if (kind === "decision" && !text) return {};
      return {
        proposal: {
          id: `act_${randomUUID().slice(0, 8)}`,
          intent: "save_memory",
          risk: resolveActionRisk("save_memory", action),
          summary: kind === "fact"
            ? `记入「${shortText(scopeLabel, 18)}」记忆：${shortText(key, 18)} = ${shortText(value, 24)}`
            : `记入「${shortText(scopeLabel, 18)}」决策：${shortText(text, 30)}`,
          payload: {
            intent: "save_memory",
            scope,
            scopeLabel,
            kind,
            ...(kind === "fact" ? { key, value } : { text }),
          },
        },
      };
    }
    if (parsed.intent === "dispatch") {
      const instruction = shortText(action.instruction || "", 600);
      if (!instruction) return {};
      const tid = topicIds.has(action.topicId) ? action.topicId : (topicIds.has(parsed.focusTopicId) ? parsed.focusTopicId : "");
      const topicName = tid ? topics.find((t) => t.id === tid)?.name : "";
      const resolvedAgent = resolveAssistantDispatchAgent(action.agentKey, availableProfiles);
      const resolvedModel = resolveAssistantDispatchModel(action.model, availableProfiles, modelsByProvider);
      const effectivePreferredProvider = resolvedAgent.preferredProvider
        || (!resolvedAgent.agentKey ? resolvedModel.inferredProvider : "");
      const interruptCand = action.interruptThreadId ? findThread(action.interruptThreadId) : null;
      const interruptThreadId = interruptCand ? interruptCand.id : "";
      const effectiveMode = interruptThreadId || action.mode === "new" ? "new" : "";
      const modelTag = resolvedModel.model ? `（${shortText(resolvedModel.model, 36)}）` : "";
      const prefix = interruptThreadId ? "停掉旧工位并" : "";
      return {
        proposal: {
          id: `act_${randomUUID().slice(0, 8)}`,
          intent: "dispatch",
          risk: resolveActionRisk("dispatch", action),
          summary: topicName
            ? `${prefix}向「${topicName}」派工${modelTag}：${shortText(instruction, 32)}`
            : `${prefix}派工${modelTag}：${shortText(instruction, 36)}`,
          payload: {
            intent: "dispatch",
            instruction,
            topicId: tid,
            ...(resolvedAgent.agentKey ? { agentKey: resolvedAgent.agentKey } : {}),
            ...(effectivePreferredProvider ? { preferredProvider: effectivePreferredProvider } : {}),
            ...(resolvedModel.model ? { model: resolvedModel.model } : {}),
            ...(effectiveMode ? { mode: effectiveMode } : {}),
            ...(interruptThreadId ? { interruptThreadId } : {}),
          },
        },
      };
    }
    return {};
  }

  async executeProposedAction(input = {}) {
    const rawProposalId = typeof input?.proposalId === "string" ? input.proposalId.trim() : "";
    const actFallbackId = !rawProposalId && typeof input?.id === "string" && /^act_/.test(input.id.trim()) && !input?.payload
      ? input.id.trim()
      : "";
    const proposalId = rawProposalId || actFallbackId;

    if (proposalId && input?.cancel === true) {
      const canceled = this.cancelProposal(proposalId);
      return { ok: true, canceled: canceled.cleared, clearedProposal: true };
    }

    let data;
    if (proposalId) {
      this.pruneProposals();
      const entry = this.#proposals.get(proposalId);
      if (!entry) {
        throw error("该待确认操作已过期或已执行，请重新说明", 410);
      }
      // Consume immediately before async dispatch so duplicate retries cannot double-execute.
      this.#proposals.delete(proposalId);
      data = { intent: entry.intent, ...(entry.payload || {}) };
    } else {
      data = input?.payload && typeof input.payload === "object"
        ? { intent: input.intent || input.payload.intent, ...input.payload }
        : (input || {});
    }

    const intent = String(data.intent || "").trim();
    if (!intent) throw error("缺少执行动作类型");
    const sessionId = String(input?.sessionId || data.sessionId || "").trim();

    const hub = this.#ctx.getHub?.();
    if (intent === "approve_request") {
      const pendingRequests = await Promise.resolve(hub?.allPendingRequests?.() || []);
      const req = pendingRequests.find((r) => r.id === data.requestId);
      if (!req) throw error("待拍板请求不存在或已处理", 404);
      const decision = data.decision === "decline" ? "decline" : "accept";
      if (typeof hub?.respondToRequest !== "function") throw error("当前不支持语音/助手审批", 409);
      await hub.respondToRequest(req.id, { decision });
      if (decision === "accept" && req.threadId) {
        this.#ctx.rememberDispatchedThread?.(req.threadId, {
          title: req.title || req.command || "",
          action: "approve_request",
          sessionId,
        });
      }
      return { ok: true, intent, summary: decision === "accept" ? "已批准继续执行" : "已拒绝该请求", threadId: req.threadId || "" };
    }

    if (intent === "continue_thread") {
      const threadId = String(data.threadId || "").trim();
      if (!threadId) throw error("缺少工位 ID");
      const overview = await this.#ctx.getOverview();
      const allThreads = [...topicsOf(overview).flatMap(threadsOfTopic), ...(overview.unassignedActive || [])];
      const th = allThreads.find((t) => t.id === threadId);
      if (!th) throw error("工位不存在", 404);
      const message = String(data.message || "").trim() || "请从当前工位继续推进未完成工作。";
      if (data.cardId) {
        const res = await this.#ctx.cardAction(data.cardId, { type: "continue", message });
        const finalTid = res.threadId || threadId;
        this.#ctx.rememberDispatchedThread?.(finalTid, {
          topicId: th.topicId || "",
          title: th.title || "",
          provider: th.provider || "",
          model: th.model || "",
          action: "continue_thread",
          sessionId,
        });
        return {
          ok: true,
          intent,
          ...(res.queued ? { queued: true } : {}),
          summary: res.queued ? "工位正在运行，已挂到下一轮排队执行" : "已发回原工位继续执行",
          threadId: finalTid,
        };
      }
      if (th.live && typeof hub?.queueTurn === "function") {
        await hub.queueTurn({ threadId, text: message });
        this.#ctx.rememberDispatchedThread?.(threadId, {
          topicId: th.topicId || "",
          title: th.title || "",
          provider: th.provider || "",
          model: th.model || "",
          action: "continue_thread",
          sessionId,
        });
        return { ok: true, intent, queued: true, summary: "工位正在运行，已挂到下一轮排队执行", threadId };
      }
      if (typeof hub?.sendTurn !== "function") throw error("原工位暂不可续做", 409);
      await hub.sendTurn({ threadId, text: message });
      this.#ctx.clearThreadTail?.(threadId);
      this.#ctx.rememberDispatchedThread?.(threadId, {
        topicId: th.topicId || "",
        title: th.title || "",
        provider: th.provider || "",
        model: th.model || "",
        action: "continue_thread",
        sessionId,
      });
      return { ok: true, intent, summary: "已发回原工位继续执行", threadId };
    }

    if (intent === "interrupt_thread") {
      const threadId = String(data.threadId || "").trim();
      if (!threadId) throw error("缺少工位 ID");
      const overview = await this.#ctx.getOverview();
      const allThreads = [...topicsOf(overview).flatMap(threadsOfTopic), ...(overview.unassignedActive || [])];
      if (!allThreads.some((t) => t.id === threadId)) throw error("工位不存在", 404);
      if (typeof hub?.interrupt !== "function") throw error("当前不支持中断工位", 409);
      await hub.interrupt({ threadId });
      return { ok: true, intent, summary: "已发送中断指令", threadId };
    }

    if (intent === "pin_ticket") {
      const res = await this.#ctx.createTicket({
        threadId: data.threadId,
        ...(data.title !== undefined ? { title: data.title } : {}),
        ...(data.goal !== undefined ? { goal: data.goal } : {}),
        ...(data.criteria !== undefined ? { criteria: data.criteria } : {}),
      });
      return { ok: true, intent, summary: `已钉成任务「${res.ticket.title}」`, ticket: res.ticket, threadId: data.threadId };
    }

    if (intent === "update_ticket") {
      const ticketId = String(data.ticketId || "").trim();
      if (!ticketId) throw error("缺少任务 ID");
      const res = await this.#ctx.updateTicket(ticketId, {
        ...(data.goal !== undefined ? { goal: data.goal } : {}),
        ...(data.criteria !== undefined ? { criteria: data.criteria } : {}),
        ...(data.status !== undefined ? { status: data.status } : {}),
      });
      return { ok: true, intent, summary: `已更新任务「${res.ticket.title}」`, ticket: res.ticket };
    }

    if (intent === "save_memory") {
      const vault = await this.#ctx.getMemoryVault?.();
      if (!vault) throw error("共享记忆库未启用或未配置路径", 409);
      const scope = String(data.scope || "me").trim() || "me";
      const scopeLabel = String(data.scopeLabel || (scope === "me" ? "全局个人记忆" : scope)).trim();
      if (data.kind === "fact") {
        const key = String(data.key || "").trim();
        const value = String(data.value || "").trim();
        if (!key || !value) throw error("写入事实记忆需要键和值");
        const res = await vault.upsertFact(scope, key, value, { source: "user", force: true });
        return {
          ok: true,
          intent,
          summary: `已记入「${shortText(scopeLabel, 18)}」记忆：${res.key}`,
          memory: res,
        };
      }
      const text = String(data.text || data.value || "").trim();
      if (!text) throw error("写入决策记忆需要内容");
      const res = await vault.addDecision(scope, text, { source: "user" });
      return {
        ok: true,
        intent,
        summary: `已记入「${shortText(scopeLabel, 18)}」决策记忆`,
        memory: res,
      };
    }

    if (intent === "dispatch") {
      const dispatchImpl = this.#ctx.getDispatchImpl?.();
      if (typeof dispatchImpl !== "function") throw error("派工通道暂不可用", 409);
      const instruction = String(data.instruction || "").trim();
      if (!instruction && (!Array.isArray(data.approvedRoutes) || !data.approvedRoutes.length)) {
        throw error("缺少派工指令");
      }
      let interruptedOld = false;
      if (data.interruptThreadId && typeof hub?.interrupt === "function") {
        await hub.interrupt({ threadId: data.interruptThreadId }).then(() => {
          interruptedOld = true;
        }).catch(() => {});
      }
      const approvedRoutes = Array.isArray(data.approvedRoutes) && data.approvedRoutes.length ? data.approvedRoutes : null;
      const effectiveInheritContext = (input?.inheritContext !== undefined ? input.inheritContext : data.inheritContext) !== false;
      const res = await dispatchImpl({
        text: instruction,
        topicId: data.topicId || "",
        mode: data.mode || "auto",
        preferredProvider: data.preferredProvider || "auto",
        agentKey: data.agentKey || "auto",
        ...(data.model ? { model: data.model } : {}),
        inheritContext: effectiveInheritContext,
        confirmOnly: false,
        useAiPlanner: false,
        ...(approvedRoutes ? { approvedRoutes } : {}),
      });
      const dispatched = Array.isArray(res?.dispatched) ? res.dispatched : [];
      const taskIds = [];
      const leafTasks = [];
      const taskStore = this.#ctx.getTaskStore?.();
      if (dispatched.length) {
        for (const item of dispatched) {
          if (item?.threadId) {
            this.#ctx.rememberDispatchedThread?.(item.threadId, {
              topicId: item.topicId || data.topicId || "",
              topicName: item.topicName || "",
              title: item.threadTitle || item.segmentText || instruction,
              provider: item.provider || "",
              model: item.model || data.model || "",
              action: "dispatch",
              sessionId,
            });
          }
        }
        if (taskStore) {
          // One main task per project: routes landing in the same project
          // share a parent; a lone route is the main task itself. Cross-project
          // splits never share a parent, so each chain stays inside its project.
          const groups = new Map();
          for (const item of dispatched) {
            const topicId = String(item?.topicId || data.topicId || "").trim();
            const key = topicId ? `topic:${topicId}` : `cwd:${String(item?.cwd || "").trim()}`;
            if (!groups.has(key)) groups.set(key, { topicId, cwd: String(item?.cwd || "").trim(), items: [] });
            groups.get(key).items.push(item);
          }
          for (const group of groups.values()) {
            let parentId = "";
            if (group.items.length > 1) {
              const parent = await taskStore.create({
                title: shortText(instruction, 40) || "语音派工任务",
                goal: shortText(instruction, 200),
                criteria: [],
                topicId: group.topicId,
                cwd: group.cwd,
                threadIds: [],
                draftedBy: "assistant",
                actor: "assistant",
              }).catch(() => null);
              if (parent?.id) {
                parentId = parent.id;
                taskIds.push(parent.id);
              }
            }
            for (const item of group.items) {
              const tid = String(item?.threadId || "").trim();
              const title = shortText(item?.segmentText || item?.threadTitle || instruction, 40) || "派工子任务";
              const goal = shortText(item?.segmentText || instruction, 200);
              const createdTask = await taskStore.create({
                title,
                goal,
                criteria: [],
                topicId: group.topicId,
                cwd: item?.cwd || group.cwd,
                parentId,
                threadIds: tid ? [tid] : [],
                draftedBy: "assistant",
                actor: "assistant",
              }).catch(() => null);
              if (createdTask?.id) {
                if (!taskIds.includes(createdTask.id)) taskIds.push(createdTask.id);
                if (!createdTask.reused || !createdTask.criteria?.length) leafTasks.push(createdTask);
                if (tid) await hub?.setThreadTask?.(tid, createdTask.id).catch(() => {});
              }
            }
          }
          if (leafTasks.length) {
            void this.draftDispatchCriteriaAsync(leafTasks);
          }
        }
      }
      const first = dispatched[0];
      const interruptPrefix = interruptedOld ? "已停掉旧工位并" : "";
      const modelNote = first?.model || data.model ? `（${shortText(first?.model || data.model, 28)}）` : "";
      const summary = dispatched.length > 1
        ? `${interruptPrefix}拆 ${dispatched.length} 路派出${taskIds.length ? "并建账" : ""}`
        : first
          ? `${interruptPrefix}已派出到「${first.topicName || data.topicId || "产线"}」${modelNote}${taskIds.length ? "并建账" : ""}`
          : "已完成派工";
      return {
        ok: true,
        intent,
        summary,
        ...(interruptedOld && data.interruptThreadId ? { interruptedThreadId: data.interruptThreadId } : {}),
        threadId: first?.threadId || "",
        topicId: first?.topicId || data.topicId || "",
        model: first?.model || data.model || "",
        dispatched,
        taskIds,
        ...(res?.overview ? { overview: res.overview } : {}),
      };
    }

    throw error(`不支持的助手动作：${intent}`);
  }
}
