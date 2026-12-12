import { apiGet, apiUrl, isDemoMode } from "./api-client.js?v=20261212a";
import { appendSpriteTurn, parseSpriteNdjson } from "./sprite-assistant.js?v=20261212a";
import { encodePcm16SamplesToWav, mergeQueuedVoiceTurns, uint8ArrayToBase64 } from "./voice-copilot.js?v=20261212a";

const VALID_PHONE_PHASES = new Set(["idle", "listening", "thinking", "speaking"]);
const VALID_VIEW_MODES = new Set(["popover", "fullscreen", "phone"]);

/**
 * Owns Sprite fullscreen overlay and phone call phase state machine, streaming turn loop, and lifecycle.
 */
export function createSpritePhoneController({
  state,
  getEl,
  getTycoon3d = () => null,
  deps = {},
  audio = {},
  callbacks = {},
  fetchImpl = null,
} = {}) {
  const $ = getEl;
  const getFetch = () => fetchImpl || (typeof fetch === "function" ? fetch : null);
  const apiGetJson = async (relPath) => {
    if (fetchImpl && !isDemoMode()) {
      const res = await fetchImpl(apiUrl(relPath), {
        method: "GET",
        credentials: "same-origin",
        headers: { Accept: "application/json" },
      });
      if (!res?.ok) throw new Error(`HTTP ${res?.status || 500}`);
      return await res.json();
    }
    return apiGet(relPath);
  };
  const raf = (fn) => (typeof requestAnimationFrame === "function" ? requestAnimationFrame(fn) : setTimeout(fn, 0));

  const {
    apiPostWithHotFallback = async () => ({}),
    isBoardViewActive = () => false,
    setTopbarMenuOpen = () => {},
    setComposerConfigOpen = () => {},
    showToastBanner = () => {},
    formatActionError = (err, fallback = "操作失败") => String(err?.message || err || fallback),
    refreshThreads = async () => {},
    loadMissionOverview = async () => {},
    ensureVoiceAudioUnlocked = () => {},
    requestVoiceWakeLock = async () => {},
    releaseVoiceWakeLock = async () => {},
  } = deps;

  const {
    renderSpriteAssistantMount = () => {},
    pushSpriteMessage = () => {},
    applySpriteClientEffect = async () => {},
    handleSpriteDelegatedClick = () => false,
    handleSpriteDelegatedChange = () => false,
    handleSpriteCommand = async () => {},
    postAssistantJson = async () => ({}),
    formatTimerText = (sec = 0) => String(sec),
  } = callbacks;

  let phoneNoticeTimer = null;

  function pushAssistantTurn(text) {
    const clean = String(text || "").trim();
    if (!clean) return;
    const prev = Array.isArray(state.sprite.turns) ? state.sprite.turns : [];
    state.sprite.turns = [...prev, { role: "assistant", text: clean }].slice(-12);
  }

  function ensureNoticeState() {
    if (!Array.isArray(state.sprite.seenNoticeIds)) state.sprite.seenNoticeIds = [];
    if (!Array.isArray(state.sprite.phonePendingNotices)) state.sprite.phonePendingNotices = [];
  }

  function hasSeenNoticeId(id) {
    ensureNoticeState();
    const key = String(id || "").trim();
    return Boolean(key && state.sprite.seenNoticeIds.includes(key));
  }

  function markNoticeSeen(id) {
    ensureNoticeState();
    const key = String(id || "").trim();
    if (!key || state.sprite.seenNoticeIds.includes(key)) return;
    state.sprite.seenNoticeIds.push(key);
    if (state.sprite.seenNoticeIds.length > 100) {
      state.sprite.seenNoticeIds.splice(0, state.sprite.seenNoticeIds.length - 100);
    }
  }

  function formatProactiveNoticeSpeech(notice) {
    if (!notice) return "";
    const text = String(notice.text || notice.summary || "").trim();
    if (!text) return "";
    if (notice.kind === "approval") {
      return `${text}，要我现在帮你批准吗？`;
    }
    if (notice.asking || notice.question) {
      return `${text} 你直接告诉我怎么回复它就行。`;
    }
    if (notice.kind === "failed") {
      return `${text} 要我换个模型重试吗？`;
    }
    return `汇报一下，${text}`;
  }

  async function ackNoticeIds(ids = [], { voiceOnly = false } = {}) {
    const cleanIds = (Array.isArray(ids) ? ids : [])
      .map((id) => String(id || "").trim())
      .filter(Boolean);
    if (!cleanIds.length) return;
    try {
      await postAssistantJson("api/assistant/notices/ack", {
        ids: cleanIds,
        voiceOnly: Boolean(voiceOnly),
      });
    } catch {}
  }

  function buildNoticeChips(notices = []) {
    const chips = [];
    const seen = new Set();
    for (const notice of notices) {
      const threadId = String(notice?.threadId || "").trim();
      const topicId = String(notice?.topicId || "").trim();
      if (threadId && !seen.has(`thread:${threadId}`)) {
        seen.add(`thread:${threadId}`);
        chips.push({
          kind: "thread",
          id: threadId,
          label: String(notice.topicName || notice.title || "查看线程").trim().slice(0, 20),
        });
      } else if (topicId && !seen.has(`topic:${topicId}`)) {
        seen.add(`topic:${topicId}`);
        chips.push({
          kind: "topic",
          id: topicId,
          label: String(notice.topicName || "查看工位").trim().slice(0, 20),
        });
      }
      if (chips.length >= 3) break;
    }
    return chips;
  }

  function clearPhoneNoticeTimer() {
    if (phoneNoticeTimer) {
      clearTimeout(phoneNoticeTimer);
      phoneNoticeTimer = null;
    }
  }

  function drainPhoneNotices() {
    ensureNoticeState();
    if (!state.sprite.phoneCallActive) return false;
    if (
      state.sprite.phonePhase !== "listening"
      || state.sprite.speechActive
      || state.sprite.busy
      || state.sprite.transcribing
      || state.sprite.speaking
      || (Array.isArray(state.sprite.phonePendingTurns) && state.sprite.phonePendingTurns.length > 0)
    ) {
      return false;
    }
    if (!state.sprite.phonePendingNotices.length) return false;
    const batch = state.sprite.phonePendingNotices.splice(0, 2);
    const spoken = batch.map((n) => formatProactiveNoticeSpeech(n)).filter(Boolean).join(" ");
    if (!spoken) return false;
    const turnContext = batch
      .map((n) => {
        const prefix = n.kind === "approval"
          ? "[待审批] "
          : (n.kind === "failed" ? "[执行失败] " : (n.asking ? "[待回复] " : "[已完成] "));
        const refs = [
          n.requestId ? `requestId=${n.requestId}` : "",
          n.threadId ? `threadId=${n.threadId}` : "",
        ].filter(Boolean).join(" ");
        return `${prefix}${formatProactiveNoticeSpeech(n)}${refs ? ` [${refs}]` : ""}`;
      })
      .join("；");
    pushAssistantTurn(turnContext || spoken);
    const tone = batch.some((n) => n.kind === "failed")
      ? "worry"
      : (batch.some((n) => n.kind === "approval" || n.asking) ? "remind" : "good");
    const silentNotice = state.sprite.phoneProactiveSpeak === false || state.sprite.phoneMuted;
    if (!silentNotice) {
      try { deps.playVoiceEarcon?.("notice", state.sprite.mic?.audioCtx || state.voice?.audioCtx); } catch {}
    }
    pushSpriteMessage({
      role: "sprite",
      tone,
      text: spoken,
      spokenText: spoken,
      notices: batch,
      chips: buildNoticeChips(batch),
      ...(silentNotice ? { ttsPayload: { skipAutoSpeak: true } } : {}),
    });
    void ackNoticeIds(batch.map((n) => n.id), { voiceOnly: true });
    if (state.sprite.phonePendingNotices.length > 0) {
      scheduleDrainPhoneNotices(600);
    }
    return true;
  }

  function scheduleDrainPhoneNotices(delayMs = 450) {
    clearPhoneNoticeTimer();
    if (!state.sprite.phoneCallActive) return;
    ensureNoticeState();
    if (!state.sprite.phonePendingNotices.length) return;
    if (delayMs <= 0) {
      drainPhoneNotices();
      return;
    }
    phoneNoticeTimer = setTimeout(() => {
      phoneNoticeTimer = null;
      drainPhoneNotices();
    }, delayMs);
    phoneNoticeTimer.unref?.();
  }

  function handleAssistantNotice(notice) {
    if (!notice?.id) return false;
    ensureNoticeState();
    const id = String(notice.id).trim();
    if (!id || hasSeenNoticeId(id)) return false;
    markNoticeSeen(id);
    if (state.sprite.phoneCallActive) {
      const threadId = String(notice.threadId || "").trim();
      const kind = String(notice.kind || "").trim();
      state.sprite.phonePendingNotices = state.sprite.phonePendingNotices.filter(
        (item) => !(threadId && item.threadId === threadId && item.kind === kind),
      );
      state.sprite.phonePendingNotices.push(notice);
      if (state.sprite.phonePendingNotices.length > 6) {
        state.sprite.phonePendingNotices.splice(0, state.sprite.phonePendingNotices.length - 6);
      }
      scheduleDrainPhoneNotices(120);
      return true;
    }
    const text = String(notice.text || notice.summary || "").trim();
    if (!text) return false;
    const tone = notice.kind === "failed"
      ? "worry"
      : (notice.kind === "approval" || notice.asking ? "remind" : "good");
    pushAssistantTurn(text);
    pushSpriteMessage({
      role: "sprite",
      tone,
      text,
      notices: [notice],
      chips: buildNoticeChips([notice]),
      popToast: !state.sprite.open,
    });
    if (state.sprite.viewMode === "fullscreen" || state.sprite.open) {
      void ackNoticeIds([id], { voiceOnly: false });
    }
    return true;
  }

  function logSpritePhoneEvent(event, { callId = "", turnId = "", fromPhase = "", toPhase = "", detail = null } = {}) {
    const cid = String(callId || state.sprite.phoneCallId || "").trim();
    const fetchFn = getFetch();
    if (!cid || isDemoMode() || !fetchFn) return;
    void fetchFn(apiUrl("./api/assistant/phone-log"), {
      method: "POST",
      credentials: "same-origin",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        callId: cid,
        turnId: String(turnId || state.sprite.phoneTurnId || "").trim(),
        event,
        fromPhase,
        toPhase,
        ...(detail !== null && detail !== undefined ? { detail } : {}),
      }),
    }).catch(() => {});
  }

  function transitionPhonePhase(nextPhase, { callId = "", turnId = "", detail = null, force = false } = {}) {
    const target = VALID_PHONE_PHASES.has(nextPhase) ? nextPhase : "idle";
    const prevPhase = state.sprite.phonePhase || "idle";
    state.sprite.phonePhase = target;
    if (state.sprite.phoneCallActive && (force || prevPhase !== target)) {
      logSpritePhoneEvent("state_change", { callId, turnId, fromPhase: prevPhase, toPhase: target, detail });
    }
    return prevPhase;
  }

  function setSpriteViewMode(nextMode, { render = true } = {}) {
    const target = VALID_VIEW_MODES.has(nextMode) ? nextMode : "popover";
    state.sprite.viewMode = target;
    if (render) renderSpriteAssistantMount();
    return target;
  }

  function syncTycoon3DPauseForSprite() {
    const t3d = getTycoon3d?.();
    if (!t3d) return;
    const isFs = state.sprite.viewMode === "fullscreen" || state.sprite.viewMode === "phone";
    if (isFs) {
      t3d.pause?.();
    } else if (isBoardViewActive() && state.boardViewMode === "tycoon3d" && !state.scopedProjectCwd) {
      t3d.resume?.();
    }
  }

  function syncVoiceTopbarLiveCallBadge() {
    const btn = $("voiceModeBtn");
    const badge = $("voiceLiveCallBadge");
    const sidebarBtn = $("sidebarButlerBtn");
    const sidebarCallBadge = $("sidebarButlerCallBadge");
    const sidebarUnreadBadge = $("sidebarButlerBadge");
    const sidebarSub = $("sidebarButlerSub");
    const inPhone = state.sprite.viewMode === "phone";
    const inDeck = state.sprite.viewMode === "fullscreen" || inPhone;
    const active = Boolean(state.sprite.phoneCallActive);
    if (btn) btn.classList.toggle("is-calling", active);
    if (badge) {
      badge.hidden = !(active && !inPhone);
      if (active && !inPhone) {
        badge.textContent = formatTimerText(state.sprite.phoneElapsedSec);
      }
    }
    if (sidebarBtn) {
      sidebarBtn.classList.toggle("is-active", inDeck);
      sidebarBtn.classList.toggle("is-calling", active);
      sidebarBtn.setAttribute("aria-pressed", inDeck ? "true" : "false");
    }
    if (sidebarCallBadge) {
      sidebarCallBadge.hidden = !active;
      if (active) sidebarCallBadge.textContent = formatTimerText(state.sprite.phoneElapsedSec);
    }
    if (sidebarUnreadBadge) {
      const hasPending = Boolean(state.sprite.pendingProposal || state.sprite.pendingArchive || state.sprite.pendingReorg);
      const unread = (Number(state.sprite.unreadCount) || 0) + (hasPending ? 1 : 0);
      sidebarUnreadBadge.hidden = Boolean(active || inDeck || unread <= 0);
      if (unread > 0) sidebarUnreadBadge.textContent = unread > 9 ? "9+" : String(unread);
    }
    if (sidebarSub) {
      sidebarSub.textContent = active ? "手机外放通话中" : "全局统筹 · 手机外放";
    }
  }

  async function loadSpriteModelOptions({ force = false } = {}) {
    if (!force && state.sprite.modelOptions.length && Date.now() - state.sprite.modelsLoadedAt < 120_000) {
      return;
    }
    try {
      const res = await apiGetJson("./api/assistant/models");
      if (Array.isArray(res?.options) && res.options.length) {
        state.sprite.modelOptions = res.options;
        state.sprite.modelsLoadedAt = Date.now();
        renderSpriteAssistantMount();
      }
    } catch {}
  }

  async function pullFullscreenNotices() {
    try {
      const res = await apiGetJson("./api/assistant/notices?limit=5");
      const list = Array.isArray(res?.notices) ? res.notices : (Array.isArray(res) ? res : []);
      const ackIds = [];
      for (const notice of list) {
        if (!notice?.id || hasSeenNoticeId(notice.id)) continue;
        markNoticeSeen(notice.id);
        const text = String(notice.text || notice.summary || "").trim();
        if (!text) continue;
        const tone = notice.kind === "failed"
          ? "worry"
          : (notice.kind === "approval" || notice.asking ? "remind" : "good");
        pushAssistantTurn(text);
        pushSpriteMessage({
          role: "sprite",
          tone,
          text,
          notices: [notice],
          chips: buildNoticeChips([notice]),
        });
        ackIds.push(String(notice.id).trim());
      }
      if (ackIds.length) {
        void ackNoticeIds(ackIds, { voiceOnly: false });
      }
    } catch {}
  }

  function enterSpriteFullscreen() {
    setTopbarMenuOpen(false);
    setComposerConfigOpen(false);
    state.sprite.open = true;
    state.sprite.unreadCount = 0;
    state.sprite.toastBubble = null;
    void loadSpriteModelOptions();
    void pullFullscreenNotices();
    if (!isDemoMode() && (!state.sprite._lastWarmAt || Date.now() - state.sprite._lastWarmAt > 60_000)) {
      state.sprite._lastWarmAt = Date.now();
      const warmBody = {
        sessionId: String(state.sprite.sessionId || "").trim(),
        modelKey: String(state.sprite.modelKey || "auto").trim() || "auto",
      };
      const warmReq = deps.apiPostWithHotFallback
        ? apiPostWithHotFallback("api/assistant/call/warm", warmBody)
        : postAssistantJson("api/assistant/call/warm", warmBody);
      void warmReq.then((warm) => {
        if (Array.isArray(warm?.options) && warm.options.length) {
          state.sprite.modelOptions = warm.options;
          state.sprite.modelsLoadedAt = Date.now();
          renderSpriteAssistantMount();
        }
      }).catch(() => {});
    }
    if (!state.missionOverview && !state.missionOverviewLoading) {
      void loadMissionOverview({ trigger: "open" });
    }
    setSpriteViewMode("fullscreen");
    raf(() => $("spriteFullscreenInput")?.focus());
  }

  function exitSpriteFullscreen() {
    setSpriteViewMode("popover");
  }

  function exitSpriteOverlayForNavigation() {
    if (state.sprite.viewMode === "fullscreen" || state.sprite.viewMode === "phone") {
      setSpriteViewMode("popover");
    }
  }

  function minimizeSpritePhoneCall() {
    setSpriteViewMode("popover");
    if (state.sprite.phoneCallActive) {
      showToastBanner("小精灵通话已在后台保持", { detail: "点击顶部「小精灵」可随时回到通话界面" });
    }
  }

  async function enterSpritePhoneCall({ keepDeckView = false } = {}) {
    ensureVoiceAudioUnlocked();
    setTopbarMenuOpen(false);
    setComposerConfigOpen(false);
    state.sprite.open = true;
    state.sprite.unreadCount = 0;
    state.sprite.toastBubble = null;
    if (!state.sprite.phoneCallActive) {
      state.sprite.phoneCallActive = true;
      state.sprite.phoneMuted = false;
      state.sprite.phoneStartedAt = Date.now();
      state.sprite.phoneElapsedSec = 0;
      state.sprite.phonePhase = "listening";
      state.sprite.phoneCallId = `spcall-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
      state.sprite.phoneTurnId = "";
      state.sprite.phonePendingTurns = [];
      state.sprite.micRecoveryCount = 0;
      logSpritePhoneEvent("call_start", { callId: state.sprite.phoneCallId, toPhase: "listening" });
      if (state.sprite.phoneTimerId) clearInterval(state.sprite.phoneTimerId);
      state.sprite.phoneTimerId = setInterval(() => {
        if (!state.sprite.phoneCallActive) return;
        const elapsed = Math.floor((Date.now() - state.sprite.phoneStartedAt) / 1000);
        state.sprite.phoneElapsedSec = elapsed;
        const tEl = $("spritePhoneTimer");
        if (tEl) tEl.textContent = formatTimerText(elapsed);
        const badgeEl = $("voiceLiveCallBadge");
        if (badgeEl && !badgeEl.hidden) badgeEl.textContent = formatTimerText(elapsed);
        const sideCallEl = $("sidebarButlerCallBadge");
        if (sideCallEl && !sideCallEl.hidden) sideCallEl.textContent = formatTimerText(elapsed);
        const inlineTimerEl = $("butlerInlineCallTimer");
        if (inlineTimerEl) inlineTimerEl.textContent = formatTimerText(elapsed);
      }, 1000);
      state.sprite.phoneTimerId.unref?.();
      void requestVoiceWakeLock();
      const warmBody = {
        sessionId: String(state.sprite.sessionId || "").trim(),
        modelKey: String(state.sprite.modelKey || "auto").trim() || "auto",
      };
      const warmCall = deps.apiPostWithHotFallback
        ? apiPostWithHotFallback("api/assistant/call/warm", warmBody)
        : postAssistantJson("api/assistant/call/warm", warmBody);
      void warmCall.then((warm) => {
        if (Array.isArray(warm?.options) && warm.options.length) {
          state.sprite.modelOptions = warm.options;
          state.sprite.modelsLoadedAt = Date.now();
          renderSpriteAssistantMount();
        }
        const noticeItems = Array.isArray(warm?.notices) ? warm.notices.slice(0, 2) : [];
        if (noticeItems.length > 0 && state.sprite.phoneCallActive) {
          const unseenItems = noticeItems.filter((n) => n?.id && !hasSeenNoticeId(n.id));
          if (!unseenItems.length) return;
          if (
            state.sprite.phonePhase === "listening"
            && !state.sprite.speechActive
            && !state.sprite.busy
            && !state.sprite.speaking
            && !state.sprite.transcribing
            && state.sprite.phonePendingTurns.length === 0
          ) {
            for (const n of unseenItems) markNoticeSeen(n.id);
            const briefSpoken = `接通了，先同步一下：${unseenItems.map((n) => n.text).join("；")}。`;
            pushAssistantTurn(briefSpoken);
            pushSpriteMessage({
              role: "sprite",
              tone: unseenItems.some((n) => n.kind === "failed") ? "worry" : "good",
              text: briefSpoken,
              spokenText: briefSpoken,
              notices: unseenItems,
              chips: buildNoticeChips(unseenItems),
            });
            void ackNoticeIds(unseenItems.map((n) => n.id), { voiceOnly: true });
          } else {
            for (const n of unseenItems) {
              markNoticeSeen(n.id);
              state.sprite.phonePendingNotices.push(n);
            }
            scheduleDrainPhoneNotices(300);
          }
        }
      }).catch(() => {});
      setSpriteViewMode(keepDeckView ? "fullscreen" : "phone");
      await audio.startSpriteMic({ handsFree: true });
    } else {
      setSpriteViewMode(keepDeckView ? "fullscreen" : "phone");
    }
  }

  async function hangupSpritePhoneCall() {
    const oldCallId = state.sprite.phoneCallId;
    const prevPhase = state.sprite.phonePhase;
    clearPhoneNoticeTimer();
    try { state.sprite.phoneAbortController?.abort(); } catch {}
    state.sprite.phoneAbortController = null;
    state.sprite.phoneCallActive = false;
    state.sprite.phoneMuted = false;
    state.sprite.phonePhase = "idle";
    state.sprite.phonePendingTurns = [];
    state.sprite.phonePendingNotices = [];
    state.sprite.phoneCallId = "";
    state.sprite.phoneTurnId = "";
    state.sprite.voiceLevel = 0;
    if (state.sprite.phoneTimerId) {
      clearInterval(state.sprite.phoneTimerId);
      state.sprite.phoneTimerId = null;
    }
    audio.stopSpriteSpeech();
    await audio.stopSpriteMic({ submit: false, stopHandsFree: true });
    state.sprite.micStatus = "idle";
    state.sprite.micError = "";
    state.sprite.micRecoveryCount = 0;
    void releaseVoiceWakeLock();
    if (oldCallId) {
      logSpritePhoneEvent("call_end", { callId: oldCallId, fromPhase: prevPhase, toPhase: "idle" });
    }
    setSpriteViewMode(state.sprite.viewMode === "phone" ? "popover" : state.sprite.viewMode);
  }

  async function sendSpritePhoneTurn({
    samples = null,
    transcriptText = "",
    overlapDurationMs = 0,
    overlapBotText = "",
    endpointTiming = null,
  } = {}) {
    if (!state.sprite.phoneCallActive) return;
    if (samples?.length || String(transcriptText || "").trim()) {
      state.sprite.phonePendingTurns.push({
        samples,
        endpointTiming,
        transcriptText: String(transcriptText || "").trim(),
        overlapDurationMs: Number(overlapDurationMs) || 0,
        overlapBotText: String(overlapBotText || ""),
      });
      state.sprite.phonePendingTurns = mergeQueuedVoiceTurns(state.sprite.phonePendingTurns);
    }
    if (state.sprite.busy || state.sprite.transcribing || state.sprite.speaking || !state.sprite.phonePendingTurns.length) {
      return;
    }
    const turn = state.sprite.phonePendingTurns.shift();
    const hasAudio = Boolean(turn.samples?.length);
    const cleanTranscript = String(turn.transcriptText || "").trim();
    const turnId = `spturn-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    state.sprite.phoneTurnId = turnId;
    if (cleanTranscript) {
      pushSpriteMessage({ role: "user", text: cleanTranscript });
    }
    state.sprite.transcribing = hasAudio && !cleanTranscript;
    state.sprite.busy = !state.sprite.transcribing;
    state.sprite.thinkingLabel = hasAudio ? "正在听清并思考…" : "小精灵正在想…";
    transitionPhonePhase("thinking", {
      turnId,
      detail: { hasAudio, hasTranscript: Boolean(cleanTranscript) },
    });
    renderSpriteAssistantMount();

    const abortController = typeof AbortController !== "undefined" ? new AbortController() : null;
    state.sprite.phoneAbortController = abortController;
    const fetchFn = getFetch();
    try {
      const audioBase64 = hasAudio ? uint8ArrayToBase64(encodePcm16SamplesToWav(turn.samples, 16000)) : "";
      const reqPayload = {
        callId: state.sprite.phoneCallId,
        turnId,
        audioBase64,
        audioMimeType: hasAudio ? "audio/wav" : "",
        transcriptText: cleanTranscript,
        history: state.sprite.turns.slice(-12),
        focus: state.sprite.focusStack,
        contextTopicId: state.sprite.scopedTopicId || state.tycoonSelectedTopicId || undefined,
        modelKey: state.sprite.modelKey || "auto",
        sessionId: state.sprite.sessionId,
        autoExecute: state.sprite.phoneAutoExecute !== false,
        tts: true,
        proposalId: state.sprite.pendingProposal?.id || "",
        ...(turn.overlapDurationMs > 0 ? { overlapDurationMs: turn.overlapDurationMs } : {}),
        ...(turn.overlapBotText ? { overlapBotText: turn.overlapBotText } : {}),
      };

      const handlePhoneAnswer = async (heardTextVal, answerObj, { ttsPayload = null, streamTts = false, existingSpeechToken = 0 } = {}) => {
        if (!state.sprite.phoneCallActive) return 0;
        state.sprite.transcribing = false;
        state.sprite.busy = false;
        state.sprite.thinkingLabel = "";
        const heard = String(heardTextVal || cleanTranscript || "").trim();
        if (heard && !cleanTranscript && !state.sprite._phoneTurnHeardPushed) {
          state.sprite._phoneTurnHeardPushed = true;
          pushSpriteMessage({ role: "user", text: heard });
        }
        const answer = answerObj || {};
        if (answer.proposal) {
          state.sprite.pendingProposal = answer.proposal;
        } else if (answer.clearedProposal) {
          state.sprite.pendingProposal = null;
        }
        if (heard && answer.text && answer.kind !== "clarify") {
          Object.assign(state.sprite, appendSpriteTurn(state.sprite, heard, answer));
        }
        if (answer.executedAction?.ok) {
          void loadMissionOverview({ trigger: "assistant-action" });
          void refreshThreads().catch(() => {});
        }
        if (answer.clientEffect) {
          await applySpriteClientEffect(answer.clientEffect);
        }
        const spokenText = answer.spokenReply || answer.text || "我在听。";
        const answerNotices = Array.isArray(answer.notices) ? answer.notices : [];
        if (answerNotices.length) {
          ensureNoticeState();
          const bundledIds = new Set();
          for (const n of answerNotices) {
            const nid = String(n?.id || "").trim();
            if (!nid) continue;
            markNoticeSeen(nid);
            bundledIds.add(nid);
          }
          if (bundledIds.size) {
            state.sprite.phonePendingNotices = state.sprite.phonePendingNotices.filter(
              (item) => !bundledIds.has(String(item?.id || "").trim()),
            );
          }
        }
        let speechToken = existingSpeechToken || 0;
        if (streamTts) {
          if (speechToken && speechToken === state.sprite.speechToken && state.sprite.speaking) {
            state.sprite.lastSpokenReply = spokenText;
          } else {
            speechToken = audio.beginSpriteSpeechStream(spokenText, { turnId, endpointTiming: turn.endpointTiming });
          }
        } else {
          transitionPhonePhase("speaking", { turnId });
        }
        pushSpriteMessage({
          role: "sprite",
          turnId,
          visualPending: Boolean(answer.visualPending),
          tone: answer.mood || "report",
          text: answer.text || answer.spokenReply || "我在听。",
          spokenText,
          sources: answer.sources || [],
          links: answer.links || [],
          actions: answer.actions || [],
          notices: answerNotices,
          executedTag: answer.executedAction?.ok ? answer.executedAction.summary : "",
          ttsPayload: streamTts ? { skipAutoSpeak: true } : ttsPayload,
        });
        return speechToken;
      };

      state.sprite._phoneTurnHeardPushed = false;
      if (isDemoMode() || !fetchFn) {
        const res = await apiPostWithHotFallback("api/assistant/voice-turn", reqPayload);
        state.sprite.transcribing = false;
        state.sprite.busy = false;
        state.sprite.thinkingLabel = "";
        if (res?.noSpeech) {
          transitionPhonePhase("listening", { turnId, detail: { reason: "no_speech" } });
          renderSpriteAssistantMount();
          if (state.sprite.phonePendingTurns.length > 0) void sendSpritePhoneTurn();
          else scheduleDrainPhoneNotices(450);
          return;
        }
        await handlePhoneAnswer(res?.heardText, res?.answer, { ttsPayload: res?.tts || null, streamTts: false });
        return;
      }

      const response = await fetchFn(apiUrl("./api/assistant/voice-turn"), {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json", Accept: "application/x-ndjson" },
        body: JSON.stringify(reqPayload),
        ...(abortController ? { signal: abortController.signal } : {}),
      });
      if (!response.ok) throw new Error(`语音通话请求失败（${response.status}）`);

      if (!(response.headers.get("content-type") || "").includes("ndjson")) {
        const res = await response.json();
        state.sprite.transcribing = false;
        state.sprite.busy = false;
        state.sprite.thinkingLabel = "";
        if (res?.noSpeech) {
          transitionPhonePhase("listening", { turnId, detail: { reason: "no_speech" } });
          renderSpriteAssistantMount();
          if (state.sprite.phonePendingTurns.length > 0) void sendSpritePhoneTurn();
          else scheduleDrainPhoneNotices(450);
          return;
        }
        await handlePhoneAnswer(res?.heardText, res?.answer, { ttsPayload: res?.tts || null, streamTts: false });
        return;
      }

      let remainder = "";
      let speechToken = 0;
      let streamNoSpeech = false;
      const consumeEvt = async (evt) => {
        if (!evt || evt.type === "ping" || !state.sprite.phoneCallActive) return;
        if (evt.type === "no_speech") {
          streamNoSpeech = true;
          state.sprite.transcribing = false;
          state.sprite.busy = false;
          state.sprite.thinkingLabel = "";
          transitionPhonePhase("listening", { turnId, detail: { reason: "no_speech" } });
          renderSpriteAssistantMount();
          return;
        }
        if (evt.type === "heard") {
          state.sprite.transcribing = false;
          state.sprite.busy = true;
          transitionPhonePhase("thinking", { turnId });
          state.sprite.thinkingLabel = "总管正在统筹…";
          if (!speechToken && !state.sprite.speaking) {
            try { deps.playVoiceEarcon?.("heard", state.sprite.mic?.audioCtx || state.voice?.audioCtx); } catch {}
          }
          const heard = String(evt.heardText || cleanTranscript || "").trim();
          if (heard && !cleanTranscript && !state.sprite._phoneTurnHeardPushed) {
            state.sprite._phoneTurnHeardPushed = true;
            pushSpriteMessage({ role: "user", text: heard });
          } else {
            renderSpriteAssistantMount();
          }
          return;
        }
        if (evt.type === "answer") {
          speechToken = await handlePhoneAnswer(evt.heardText, evt.answer, { streamTts: true, existingSpeechToken: speechToken });
          return;
        }
        if (evt.type === "tts_chunk") {
          if (!speechToken) {
            state.sprite.transcribing = false;
            speechToken = audio.beginSpriteSpeechStream(evt.text || evt.tts?.text || "…", { turnId, endpointTiming: turn.endpointTiming });
          }
          if (speechToken) audio.enqueueSpriteTtsChunk(speechToken, evt.tts);
          return;
        }
        if (evt.type === "visual_card" && evt.visualMarkdown) {
          const msgs = state.sprite.messages || [];
          const targetMsg = [...msgs].reverse().find((m) => m.role !== "user" && (!evt.turnId || !m.turnId || m.turnId === evt.turnId));
          if (targetMsg) {
            targetMsg.text = `${targetMsg.text || ""}\n\n${evt.visualMarkdown}`.trim();
            targetMsg.visualPending = false;
          }
          const rawMatch = String(evt.visualMarkdown).match(/```(?:ac-view|remodeck-view|visual-card)\s*\n([\s\S]*?)```/i);
          if (rawMatch?.[1]) state.sprite.activeVisualRaw = rawMatch[1].trim();
          renderSpriteAssistantMount();
          return;
        }
        if (evt.type === "done") {
          if (speechToken) audio.finishSpriteSpeechStream(speechToken);
          return;
        }
        if (evt.type === "error") {
          throw new Error(evt.message || "语音通话请求失败");
        }
      };

      if (response.body?.getReader) {
        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        try {
          while (true) {
            const { value, done } = await reader.read();
            if (done) break;
            const parsed = parseSpriteNdjson(decoder.decode(value, { stream: true }), remainder, false);
            remainder = parsed.remainder;
            for (const evt of parsed.events) await consumeEvt(evt);
          }
          const tailParsed = parseSpriteNdjson(decoder.decode(), remainder, true);
          for (const evt of tailParsed.events) await consumeEvt(evt);
        } finally {
          reader.releaseLock();
        }
      } else {
        const parsed = parseSpriteNdjson(await response.text(), "", true);
        for (const evt of parsed.events) await consumeEvt(evt);
      }

      if (state.sprite.phoneTurnId !== turnId) return;
      if (speechToken) audio.finishSpriteSpeechStream(speechToken);
      if (streamNoSpeech && state.sprite.phonePendingTurns.length > 0) {
        void sendSpritePhoneTurn();
      } else if (!state.sprite.speaking && !state.sprite.speechActive && state.sprite.phonePendingTurns.length === 0) {
        scheduleDrainPhoneNotices(450);
      }
    } catch (error) {
      if (state.sprite.phoneTurnId !== turnId) return;
      state.sprite.transcribing = false;
      state.sprite.busy = false;
      state.sprite.thinkingLabel = "";
      if (error?.name === "AbortError" || !state.sprite.phoneCallActive) {
        renderSpriteAssistantMount();
        return;
      }
      const prevPhase = state.sprite.phonePhase;
      transitionPhonePhase("listening", { turnId });
      logSpritePhoneEvent("turn_error", { turnId, fromPhase: prevPhase, toPhase: "listening", detail: formatActionError(error) });
      pushSpriteMessage({
        role: "sprite",
        tone: "worry",
        text: `语音通话请求失败：${formatActionError(error)}`,
        ttsPayload: { skipAutoSpeak: true },
      });
    } finally {
      if (abortController && state.sprite.phoneAbortController === abortController) {
        state.sprite.phoneAbortController = null;
      }
    }
  }

  function bindFullscreenEvents() {
    const fsMountEl = $("spriteFullscreenMount");
    if (!fsMountEl || fsMountEl._acSpriteEventsBound) return;
    fsMountEl._acSpriteEventsBound = true;
    fsMountEl.addEventListener("click", (e) => {
      void handleSpriteDelegatedClick(e);
    });
    fsMountEl.addEventListener("change", (e) => {
      handleSpriteDelegatedChange(e);
    });
    fsMountEl.addEventListener("input", (e) => {
      if (e.target.id === "spriteFullscreenInput") {
        state.sprite.draft = e.target.value;
        e.target.style.height = "auto";
        e.target.style.height = `${Math.min(132, Math.max(24, e.target.scrollHeight))}px`;
      }
    });
    fsMountEl.addEventListener("keydown", (e) => {
      if (e.target.id === "spriteFullscreenInput" && e.key === "Enter" && !e.shiftKey && !e.isComposing) {
        e.preventDefault();
        const val = e.target.value.trim();
        if (val) void handleSpriteCommand(val);
      }
    });
    fsMountEl.addEventListener("submit", (e) => {
      if (e.target.id === "spriteFullscreenForm") {
        e.preventDefault();
        const val = $("spriteFullscreenInput")?.value?.trim() || state.sprite.draft || "";
        if (val) void handleSpriteCommand(val);
        return;
      }
      if (e.target.id === "spritePhoneTextForm") {
        e.preventDefault();
        const input = $("spritePhoneTextInput");
        const val = input?.value?.trim() || "";
        if (!val) return;
        input.value = "";
        void sendSpritePhoneTurn({ transcriptText: val });
      }
    });
  }

  return {
    logSpritePhoneEvent,
    transitionPhonePhase,
    setSpriteViewMode,
    syncTycoon3DPauseForSprite,
    syncVoiceTopbarLiveCallBadge,
    bindFullscreenEvents,
    enterSpriteFullscreen,
    exitSpriteFullscreen,
    exitSpriteOverlayForNavigation,
    minimizeSpritePhoneCall,
    enterSpritePhoneCall,
    hangupSpritePhoneCall,
    sendSpritePhoneTurn,
    handleAssistantNotice,
    scheduleDrainPhoneNotices,
  };
}
