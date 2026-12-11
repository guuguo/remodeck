import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import { dirname, resolve } from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { AssistantLLM } from "../src/assistant-llm.mjs";
import { createAgentControlServer } from "../src/server.mjs";
import { VoiceCallService } from "../src/voice-call-service.mjs";
import { createInitialSpriteState, createSpriteController } from "../public/sprite-controller.js";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

async function waitFor(fn, { timeoutMs = 4000, intervalMs = 15, label = "条件未达成" } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await fn();
    if (val) return val;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  const resolvedLabel = typeof label === "function" ? await label() : label;
  throw new Error(`等待超时：${resolvedLabel}`);
}

function createSimProvider({
  id = "codex",
  label = "Codex",
  profile = {
    id: "personal",
    label: "Codex 自用",
    installed: true,
    authenticated: true,
    health: { status: "healthy", alias: "SimPrimary" },
    account: { signedIn: true, email: "alice@example.com" },
  },
  models = [
    {
      id: "gpt-6.1-terra",
      model: "gpt-6.1-terra",
      baseModel: "gpt-6.1-terra",
      displayName: "GPT 6.1 Terra",
      provider: id,
      isDefault: true,
      defaultReasoningEffort: "medium",
      supportedReasoningEfforts: ["low", "medium", "high"],
    },
  ],
  initialThreads = [],
} = {}) {
  let callbacks = { onEvent: () => {}, onServerRequest: () => {} };
  let threadSeq = initialThreads.length;
  let turnSeq = 0;
  const threads = new Map();

  const makeCompositeId = (rawId) => `${id}:${profile.id}:${rawId}`;

  const cloneThread = (th) => ({
    ...th,
    turns: (th.turns || []).map((t) => ({
      ...t,
      items: (t.items || []).map((it) => ({ ...it })),
    })),
  });

  for (const seed of initialThreads) {
    const rawId = String(seed.rawId || seed.id || `seed-${++threadSeq}`);
    const compositeId = makeCompositeId(rawId);
    threads.set(rawId, {
      id: compositeId,
      rawId,
      provider: id,
      profileId: profile.id,
      profileLabel: profile.label,
      title: seed.title || "示例工位",
      cwd: seed.cwd || "/tmp/demo-shop",
      model: seed.model || models[0]?.model || "",
      reasoningEffort: seed.reasoningEffort || "medium",
      status: seed.status || "idle",
      live: Boolean(seed.live),
      archived: false,
      updatedAt: seed.updatedAt || Math.floor(Date.now() / 1000),
      turns: seed.turns || [
        {
          id: `turn-seed-${threadSeq}`,
          status: seed.live ? "inProgress" : "completed",
          items: [
            { type: "userMessage", content: [{ type: "text", text: seed.userAsk || "请推进任务" }] },
            ...(seed.assistantText
              ? [{ type: "agentMessage", text: seed.assistantText }]
              : []),
          ],
        },
      ],
    });
  }

  const startedCalls = [];
  const sentTurns = [];
  const interruptedCalls = [];
  const requestResponses = [];

  return {
    id,
    label,
    startedCalls,
    sentTurns,
    interruptedCalls,
    requestResponses,
    getThread(rawId) {
      return threads.get(rawId) || null;
    },
    setCallbacks(next = {}) {
      callbacks = {
        onEvent: typeof next.onEvent === "function" ? next.onEvent : () => {},
        onServerRequest: typeof next.onServerRequest === "function" ? next.onServerRequest : () => {},
      };
    },
    async listProfiles() {
      return [{ provider: id, ...profile }];
    },
    async listModels() {
      return models.map((m) => ({ ...m }));
    },
    async listThreads() {
      return [...threads.values()].map(cloneThread);
    },
    async readThread(_profileId, rawId) {
      const th = threads.get(rawId);
      if (!th) throw Object.assign(new Error("工位不存在"), { status: 404 });
      return {
        thread: cloneThread(th),
        nextCursor: null,
        activity: null,
        activityCursor: "",
        nativeQueuedTurns: [],
      };
    },
    async startThread({ profileId = profile.id, cwd = "/tmp/demo-shop", text = "", model = "", effort = "" } = {}) {
      const rawId = `${id}-t-${++threadSeq}`;
      const compositeId = `${id}:${profileId}:${rawId}`;
      const turnId = `turn-${++turnSeq}`;
      const effectiveModel = model || models[0]?.model || "";
      const thread = {
        id: compositeId,
        rawId,
        provider: id,
        profileId,
        profileLabel: profile.label,
        title: String(text || "新建工位").slice(0, 32),
        cwd,
        model: effectiveModel,
        reasoningEffort: effort || "medium",
        status: "running",
        live: true,
        archived: false,
        updatedAt: Math.floor(Date.now() / 1000),
        turns: [
          {
            id: turnId,
            status: "inProgress",
            items: [{ type: "userMessage", content: [{ type: "text", text }] }],
          },
        ],
      };
      threads.set(rawId, thread);
      startedCalls.push({ profileId, cwd, text, model: effectiveModel, effort, rawId, threadId: compositeId });
      callbacks.onEvent({
        type: "turn_started",
        provider: id,
        profileId,
        rawId,
        threadId: compositeId,
        turn: { id: turnId },
      });
      return { thread: cloneThread(thread), turnId };
    },
    async sendTurn({ profileId = profile.id, rawId, text = "", model = "" } = {}) {
      const th = threads.get(rawId);
      if (!th) throw Object.assign(new Error("工位不存在"), { status: 404 });
      const turnId = `turn-${++turnSeq}`;
      th.live = true;
      th.status = "running";
      if (model) th.model = model;
      th.updatedAt = Math.floor(Date.now() / 1000);
      th.turns.push({
        id: turnId,
        status: "inProgress",
        items: [{ type: "userMessage", content: [{ type: "text", text }] }],
      });
      sentTurns.push({ profileId, rawId, threadId: th.id, text, model: th.model, turnId });
      callbacks.onEvent({
        type: "turn_started",
        provider: id,
        profileId,
        rawId,
        threadId: th.id,
        turn: { id: turnId },
      });
      return { ok: true, thread: cloneThread(th), turnId };
    },
    async interrupt({ profileId = profile.id, rawId } = {}) {
      const th = threads.get(rawId);
      if (th) {
        th.live = false;
        th.status = "interrupted";
        if (th.turns.length) th.turns.at(-1).status = "interrupted";
        th.updatedAt = Math.floor(Date.now() / 1000);
      }
      interruptedCalls.push({ profileId, rawId, threadId: makeCompositeId(rawId) });
      return { ok: true };
    },
    async respondServerRequest(profileId, req, input = {}) {
      requestResponses.push({
        profileId,
        requestId: req?.id || "",
        rawRequestId: req?.rawRequestId || req?.id || "",
        decision: input?.decision || "",
      });
      return { ok: true };
    },
    async close() {},
    emitServerRequest({ id: reqId, rawThreadId, title, command, kind = "commandExecution" }) {
      const threadId = makeCompositeId(rawThreadId);
      callbacks.onServerRequest({
        provider: id,
        profileId: profile.id,
        id: reqId,
        kind,
        rawThreadId,
        threadId,
        title,
        command,
      });
    },
    emitTurnCompleted({ rawThreadId, turnId = `done-${++turnSeq}`, status = "completed", lastAgentMessage = "", error = null }) {
      const th = threads.get(rawThreadId);
      const threadId = makeCompositeId(rawThreadId);
      if (th) {
        th.live = false;
        th.status = status;
        th.updatedAt = Math.floor(Date.now() / 1000);
        if (!th.turns.length) th.turns.push({ id: turnId, status, items: [] });
        const lastTurn = th.turns.at(-1);
        lastTurn.status = status;
        if (lastAgentMessage) {
          lastTurn.items.push({ type: "agentMessage", text: lastAgentMessage });
        }
      }
      callbacks.onEvent({
        type: "turn_completed",
        provider: id,
        profileId: profile.id,
        rawId: rawThreadId,
        threadId,
        turnId,
        status,
        lastAgentMessage,
        error,
      });
    },
  };
}

function createMockMediaStream(label = "Sim Mic") {
  const track = {
    label,
    stopped: false,
    stop() {
      track.stopped = true;
    },
  };
  return {
    track,
    stream: {
      getTracks: () => [track],
      getAudioTracks: () => [track],
    },
  };
}

function createControllableAudioCtx({ autoFinishPlayback = true } = {}) {
  const activeFinishers = [];
  const createNode = (kind) => {
    const node = {
      kind,
      disconnected: false,
      connect(target) { return target; },
      disconnect() { node.disconnected = true; },
    };
    if (kind === "filter") {
      node.type = "";
      node.frequency = { value: 0 };
      node.Q = { value: 0 };
    } else if (kind === "gain") {
      node.gain = { value: 1 };
    } else if (kind === "processor") {
      node.onaudioprocess = null;
    }
    return node;
  };
  const ctx = {
    state: "running",
    sampleRate: 48000,
    destination: { kind: "destination" },
    closeCalls: 0,
    autoFinishPlayback,
    activeFinishers,
    resume: async () => { ctx.state = "running"; },
    close: async () => { ctx.closeCalls += 1; ctx.state = "closed"; },
    createMediaStreamSource: () => createNode("source"),
    createScriptProcessor: () => createNode("processor"),
    createBiquadFilter: () => createNode("filter"),
    createGain: () => createNode("gain"),
    decodeAudioData: async () => ({ duration: 0.05 }),
    createBufferSource: () => {
      const node = createNode("playback");
      let finished = false;
      const finish = () => {
        if (finished) return;
        finished = true;
        node.onended?.();
      };
      node.start = () => {
        activeFinishers.push(finish);
        if (ctx.autoFinishPlayback) {
          queueMicrotask(finish);
        }
      };
      node.stop = () => queueMicrotask(finish);
      return node;
    },
    finishPlayback() {
      while (activeFinishers.length) {
        const fn = activeFinishers.shift();
        fn?.();
      }
    },
  };
  return ctx;
}

async function createE2EVoiceHarness(t, {
  codexSeedThreads = [],
  agySeedThreads = [],
  asrQueue = [],
  llmHandler = null,
  autoFinishPlayback = true,
} = {}) {
  const root = await mkdtemp(resolve(os.tmpdir(), "ac-voice-sim-"));
  const dataDir = resolve(root, "data");
  await mkdir(dataDir, { recursive: true });
  await writeFile(resolve(dataDir, "mission-domains.json"), JSON.stringify({
    version: 3,
    domains: [{ id: "lab", name: "创作实验室" }],
    topics: [
      {
        id: "shop",
        name: "示例商城",
        domainId: "lab",
        primaryCwd: "/tmp/demo-shop",
        cwdPrefixes: ["/tmp/demo-shop"],
        keywords: ["示例商城", "支付", "单测"],
      },
      {
        id: "studio",
        name: "绘本工坊",
        domainId: "lab",
        primaryCwd: "/tmp/demo-studio",
        cwdPrefixes: ["/tmp/demo-studio"],
        keywords: ["绘本工坊", "分镜"],
      },
    ],
  }));

  const codexProvider = createSimProvider({
    id: "codex",
    label: "Codex",
    profile: {
      id: "personal",
      label: "Codex 自用",
      installed: true,
      authenticated: true,
      health: { status: "healthy", alias: "SimCodex" },
      account: { signedIn: true, email: "alice@example.com" },
    },
    models: [
      {
        id: "gpt-6.1-terra",
        model: "gpt-6.1-terra",
        baseModel: "gpt-6.1-terra",
        displayName: "GPT 6.1 Terra",
        provider: "codex",
        isDefault: true,
        defaultReasoningEffort: "medium",
        supportedReasoningEfforts: ["low", "medium", "high"],
      },
    ],
    initialThreads: codexSeedThreads,
  });

  const agyProvider = createSimProvider({
    id: "antigravity",
    label: "Antigravity",
    profile: {
      id: "desktop",
      label: "Antigravity",
      installed: true,
      authenticated: true,
      health: { status: "healthy", alias: "SimAgy" },
      account: { signedIn: true, email: "bob@example.com" },
    },
    models: [
      {
        id: "gemini-4-hydrogen",
        model: "gemini-4-hydrogen",
        baseModel: "gemini-4-hydrogen",
        displayName: "Gemini 4 Hydrogen",
        provider: "antigravity",
        isDefault: true,
        defaultReasoningEffort: "low",
        supportedReasoningEfforts: ["low", "medium"],
      },
      {
        id: "gemini-pro-orchestrator-neon",
        model: "gemini-pro-orchestrator-neon",
        baseModel: "gemini-pro-orchestrator-neon",
        displayName: "Orchestrator (Neon)",
        provider: "antigravity",
        isDefault: false,
        defaultReasoningEffort: "high",
        supportedReasoningEfforts: ["medium", "high"],
      },
    ],
    initialThreads: agySeedThreads,
  });

  const env = {
    ...process.env,
    HOME: root,
    USERPROFILE: root,
    AC_MEMORY_VAULT: "",
    AGENT_CONTROL_DISABLE_AUTOMATIONS: "1",
    EDGE_TTS_BIN: "/nonexistent/edge-tts",
    MACOS_SAY_BIN: "/nonexistent/say",
  };
  const srv = await createAgentControlServer({
    port: 0,
    host: "127.0.0.1",
    dataDir,
    env,
    providers: [codexProvider, agyProvider],
    disableRelay: true,
    disableTunnel: true,
    disableUpdateCheck: true,
  });
  await srv.start();
  let sseAbort = null;
  let sseReader = null;
  let ssePump = null;
  let controller = null;
  t.after(async () => {
    try { sseAbort?.abort(); } catch {}
    await sseReader?.cancel?.().catch(() => {});
    await ssePump?.catch?.(() => {});
    await controller?.hangupSpritePhoneCall?.().catch(() => {});
    await srv.close().catch(() => {});
    await new Promise((r) => setTimeout(r, 25));
    await rm(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 40 });
  });

  const synthesizedTexts = [];
  const asrCalls = [];
  srv.overviewService.voiceService.transcribeAudio = async ({ audioBase64 }) => {
    const next = asrQueue.length ? asrQueue.shift() : "";
    asrCalls.push({ audioBytes: String(audioBase64 || "").length, text: next });
    if (!next) return { ok: true, noSpeech: true, text: "", engine: "mock-asr" };
    return { ok: true, noSpeech: false, text: next, engine: "mock-asr" };
  };
  srv.overviewService.voiceService.synthesizeSpeech = async ({ text }) => {
    synthesizedTexts.push(text);
    return {
      provider: "mock-tts",
      mimeType: "audio/mp3",
      audioBase64: Buffer.from(`SIM_MP3:${text}`).toString("base64"),
      text,
      expectedMs: 120,
    };
  };

  const llmInputs = [];
  srv.overviewService.assistant.llm = new AssistantLLM({
    dataDir,
    config: { enabled: true },
    completeImpl: async (input) => {
      if (input.system?.includes("验收员")) return '{"delivered":false,"verified":false,"evidence":"","missing":""}';
      if (input.system?.includes("项目助理")) return '{"title":"测试工单","goal":"完成测试","criteria":["测试通过"]}';
      const parsed = JSON.parse(input.prompt);
      llmInputs.push(parsed);
      if (llmHandler) {
        const res = await llmHandler(parsed, input);
        return typeof res === "string" ? res : JSON.stringify(res);
      }
      return JSON.stringify({
        spokenReply: "收到，我在这。",
        reply: "收到，我在这。",
        focusTopicId: parsed.park?.topics?.[0]?.id || "",
        mood: "good",
        refs: [],
        intent: "chat",
        action: {},
        proposalAction: "",
      });
    },
  });

  const dispatchSpy = [];
  const origDispatchImpl = srv.overviewService.assistant.dispatchImpl;
  srv.overviewService.assistant.dispatchImpl = async (opts) => {
    dispatchSpy.push({ ...opts });
    return origDispatchImpl(opts);
  };

  const sharedCtx = createControllableAudioCtx({ autoFinishPlayback });
  const micMock = createMockMediaStream("Sim Studio Mic");
  const state = {
    boardOpen: false,
    boardViewMode: "tycoon3d",
    scopedProjectCwd: "",
    missionOverview: { domains: [] },
    missionOverviewLoading: false,
    threads: [],
    tasks: [],
    dispatchAgentKey: "auto",
    dispatchModel: "",
    dispatchInheritContext: true,
    recentCompletedByThread: new Map(),
    voice: { audioCtx: sharedCtx },
    sprite: createInitialSpriteState(),
  };

  const fetchCalls = [];
  const phoneLogs = [];
  const ttsCalls = [];

  const liveFetch = async (url, opts = {}) => {
    const cleanUrl = String(url || "");
    const parsedUrl = new URL(cleanUrl, `${srv.url}/`);
    const targetUrl = `${srv.url}${parsedUrl.pathname}${parsedUrl.search}`;
    const bodyText = typeof opts.body === "string" ? opts.body : "";
    let parsedBody = null;
    try { parsedBody = bodyText ? JSON.parse(bodyText) : null; } catch {}
    if (cleanUrl.includes("api/assistant/phone-log")) {
      if (parsedBody) phoneLogs.push(parsedBody);
    } else {
      fetchCalls.push({ url: cleanUrl, body: parsedBody });
    }
    return fetch(targetUrl, opts);
  };

  controller = createSpriteController({
    state,
    getEl: () => null,
    doc: { activeElement: null, hidden: false, getElementById: () => null, querySelectorAll: () => [] },
    fetchImpl: liveFetch,
    deps: {
      isBoardViewActive: () => false,
      isOverviewBoardMode: () => true,
      apiPostWithHotFallback: async (path, body) => {
        const res = await liveFetch(path, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body || {}),
        });
        return res.json();
      },
      showToastBanner: () => {},
      buildDispatchAgentContext: () => ({ agentOptions: [] }),
      findOverviewTopicById: (id) => state.missionOverview?.domains?.flatMap((d) => d.topics || []).find((tp) => tp.id === id) || null,
      loadMissionOverview: async () => {},
      refreshThreads: async () => {},
      fetchVoiceTtsAudio: async ({ text }) => {
        ttsCalls.push(text);
        return {
          provider: "mock-tts",
          mimeType: "audio/mp3",
          audioBase64: Buffer.from(`PROACTIVE_MP3:${text}`).toString("base64"),
        };
      },
      mediaDevices: { getUserMedia: async () => micMock.stream },
    },
  });

  // Connect real /api/events SSE stream and forward assistant_notice events to spriteController.
  sseAbort = new AbortController();
  const sseNotices = [];
  const sseEvents = [];
  const sseRes = await fetch(`${srv.url}/api/events`, { signal: sseAbort.signal });
  assert.equal(sseRes.status, 200);
  sseReader = sseRes.body.getReader();
  ssePump = (async () => {
    const decoder = new TextDecoder();
    let buffer = "";
    try {
      while (true) {
        const { value, done } = await sseReader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, "\n");
        let idx;
        while ((idx = buffer.indexOf("\n\n")) !== -1) {
          const chunk = buffer.slice(0, idx);
          buffer = buffer.slice(idx + 2);
          let evtName = "message";
          const dataLines = [];
          for (const line of chunk.split("\n")) {
            if (line.startsWith("event:")) evtName = line.slice(6).trim();
            else if (line.startsWith("data:")) dataLines.push(line.slice(5).trim());
          }
          sseEvents.push(evtName);
          if (evtName === "assistant_notice" && dataLines.length) {
            try {
              const payload = JSON.parse(dataLines.join("\n"));
              sseNotices.push(payload);
              controller.handleAssistantNotice(payload);
            } catch {}
          }
        }
      }
    } catch {}
  })();

  return {
    root,
    dataDir,
    srv,
    state,
    controller,
    sharedCtx,
    codexProvider,
    agyProvider,
    phoneLogs,
    fetchCalls,
    asrCalls,
    synthesizedTexts,
    ttsCalls,
    llmInputs,
    dispatchSpy,
    sseNotices,
    sseEvents,
  };
}

function feedMicFrames(proc, amplitude, count) {
  const frame = new Float32Array(2048).fill(amplitude);
  for (let i = 0; i < count; i += 1) {
    proc.onaudioprocess({ inputBuffer: { getChannelData: () => frame } });
  }
}

async function settlePlayback(h) {
  const deadline = Date.now() + 4000;
  while (Date.now() < deadline) {
    if (h.sharedCtx.activeFinishers.length > 0) {
      h.sharedCtx.finishPlayback();
    }
    if (!h.state.sprite.speaking && h.state.sprite.phonePhase === "listening" && h.sharedCtx.activeFinishers.length === 0) {
      return;
    }
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error("等待超时：等待回归 listening 空闲态");
}

test("场景1：有来有回语音稳定性（回声不误打断、尾音不回流ASR、真实插话可打断并看清运行模型）", async (t) => {
  const h = await createE2EVoiceHarness(t, {
    codexSeedThreads: [
      {
        rawId: "run-1",
        title: "重构支付网关",
        cwd: "/tmp/demo-shop",
        model: "gpt-6.1-terra",
        live: true,
        status: "running",
        userAsk: "修复支付并发锁",
      },
    ],
    asrQueue: ["先汇报一下", "示例商城现在用什么模型在跑？"],
    autoFinishPlayback: false,
    llmHandler: (parsed) => {
      if (/模型/.test(parsed.question)) {
        const shop = parsed.park?.topics?.find((tp) => tp.id === "shop");
        const active = shop?.activeThreads?.find((th) => th.id.endsWith("run-1"));
        assert.equal(active?.provider, "codex");
        assert.equal(active?.model, "gpt-6.1-terra");
        assert.equal(active?.livePhase, "running");
        return {
          spokenReply: `示例商城正在用 ${active.provider} 的 ${active.model} 跑「${active.title}」。`,
          reply: `示例商城正在用 ${active.provider} / ${active.model} 跑「${active.title}」。`,
          focusTopicId: "shop",
          mood: "report",
          refs: [active.id],
          intent: "chat",
          action: {},
        };
      }
      return {
        spokenReply: "正在排查支付并发锁，目前还在跑测试。",
        reply: "正在排查支付并发锁，目前还在跑测试。",
        focusTopicId: "shop",
        mood: "report",
        refs: ["shop"],
        intent: "chat",
        action: {},
      };
    },
  });

  await h.controller.enterSpritePhoneCall();
  const proc = h.state.sprite.mic.processor;
  assert.equal(typeof proc?.onaudioprocess, "function");

  // Turn 1 via real VAD audio -> WAV -> /api/assistant/voice-turn NDJSON
  feedMicFrames(proc, 0.10, 8);
  feedMicFrames(proc, 0, 26);

  await waitFor(() => h.phoneLogs.some((e) => e.event === "playback_start"), { label: "首轮开始播报" });
  assert.equal(h.state.sprite.speaking, true);

  // Speaker echo at rms=0.065 during active playback AEC grace window must NEVER trigger barge_in.
  feedMicFrames(proc, 0.065, 6);
  assert.equal(h.phoneLogs.some((e) => e.event === "barge_in"), false, "65mV 外放回声绝不能触发误打断");

  // Finish playback and inject room reverb tail (rms=0.055) + silence within 150ms -> must NOT trigger phantom Whisper turn.
  const voiceTurnsBeforeTail = h.fetchCalls.filter((c) => c.url.includes("api/assistant/voice-turn")).length;
  h.sharedCtx.finishPlayback();
  await waitFor(() => !h.state.sprite.speaking, { label: "首轮播报结束" });
  assert.ok(h.state.sprite.playbackEndedAt > 0);
  feedMicFrames(proc, 0.055, 8);
  feedMicFrames(proc, 0, 26);
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(
    h.fetchCalls.filter((c) => c.url.includes("api/assistant/voice-turn")).length,
    voiceTurnsBeforeTail,
    "播放刚结束的余响尾音不能送去 Whisper 识别成乱码",
  );

  // Trigger a third active playback and test real loud user barge-in after 700ms grace.
  h.state.sprite.speaking = true;
  h.state.sprite.phonePhase = "speaking";
  h.state.sprite.speakingStartedAt = Date.now() - 700;
  h.state.sprite.chunkStartedAt = Date.now() - 700;
  h.state.sprite.ttsPlayedAny = true;
  h.state.sprite.mic.playbackEchoRms = 0.06;

  feedMicFrames(proc, 0.22, 7);
  assert.ok(h.phoneLogs.some((e) => e.event === "barge_in"), "持续大声插话应 cleanly 触发打断");
  assert.equal(h.state.sprite.speaking, false);
  assert.ok(h.state.sprite.mic.vad.bufferedSamples > 0, "bargeRing 中的真实用户起音应保留进 VAD");

  // Complete barge-in utterance with trailing silence -> auto-submits question about running model.
  h.sharedCtx.autoFinishPlayback = true;
  feedMicFrames(proc, 0, 26);

  await waitFor(
    () => h.state.sprite.messages.some((m) => m.role === "sprite" && /gpt-6\.1-terra/.test(m.text)),
    { label: "二轮回答准确说出正在运行的 provider 与 model" },
  );
});

test("场景2：真正做事情（快速单路派工、指定Neon模型停旧换新重跑、续做免确认直发）", async (t) => {
  const h = await createE2EVoiceHarness(t, {
    codexSeedThreads: [
      {
        rawId: "old-shop-run",
        title: "修复支付单测",
        cwd: "/tmp/demo-shop",
        model: "gpt-6.1-terra",
        live: true,
        status: "running",
      },
      {
        rawId: "studio-1",
        title: "分镜润色",
        cwd: "/tmp/demo-studio",
        model: "gpt-6.1-terra",
        live: false,
        status: "idle",
      },
    ],
    llmHandler: (parsed) => {
      const q = parsed.question;
      if (/不要用 codex.*neon/i.test(q)) {
        const shop = parsed.park?.topics?.find((tp) => tp.id === "shop");
        const runningCodex = shop?.activeThreads?.find((th) => th.provider === "codex" && th.livePhase === "running");
        assert.ok(runningCodex, "park.topics[].activeThreads 应向模型暴露运行中的 codex 工位");
        assert.ok(
          parsed.park?.agents?.some((a) => (a.models || []).some((m) => (typeof m === "string" ? m : m?.id) === "gemini-pro-orchestrator-neon")),
          "park.agents[].models 应向模型暴露 Neon 协调模式",
        );
        return {
          spokenReply: "好的，这就停掉 codex，改用 Neon 协调模式重跑。",
          reply: "停掉 codex，改用 Neon 协调模式重跑。",
          focusTopicId: "shop",
          mood: "good",
          refs: [runningCodex.id],
          intent: "dispatch",
          action: {
            topicId: "shop",
            instruction: "用 Neon 协调模式重新排查支付单元测试",
            model: "neon 协调模式",
            interruptThreadId: runningCodex.id,
            mode: "new",
          },
        };
      }
      if (/支付单元测试/.test(q)) {
        return {
          spokenReply: "准备在示例商城开一个新工位跑支付单测。",
          reply: "准备派给示例商城跑支付单测。",
          focusTopicId: "shop",
          mood: "good",
          refs: ["shop"],
          intent: "dispatch",
          action: {
            topicId: "shop",
            instruction: "跑支付单元测试",
            agentKey: "codex:personal",
            mode: "new",
          },
        };
      }
      if (/绘本工坊/.test(q)) {
        return {
          spokenReply: "好，马上跟绘本工坊那个工位说保留原方案继续。",
          reply: "已让绘本工坊原工位按原方案继续。",
          focusTopicId: "studio",
          mood: "good",
          refs: ["codex:personal:studio-1"],
          intent: "continue_thread",
          action: {
            threadId: "codex:personal:studio-1",
            message: "先保留原方案继续",
          },
        };
      }
      return { spokenReply: "好", reply: "好", mood: "idle", intent: "chat", action: {} };
    },
  });

  await h.controller.enterSpritePhoneCall();

  // Turn 1: single-topic dispatch skips secondary AI planner & enters confirm proposal
  await h.controller.sendSpritePhoneTurn({ transcriptText: "帮我在示例商城跑一下支付单元测试" });
  const prop1 = h.state.sprite.pendingProposal;
  assert.equal(prop1?.intent, "dispatch");
  assert.equal(prop1?.risk, "confirm");
  assert.equal(h.codexProvider.startedCalls.length, 0, "confirm 前不提前启动工位");
  assert.equal(h.dispatchSpy.at(-1)?.confirmOnly, true);
  assert.equal(h.dispatchSpy.at(-1)?.useAiPlanner, false, "电话单项目单路派工应跳过二次 AI 规划");

  // Turn 2: 1-word confirm ("发吧") -> fast confirm starts thread + replay returns 410
  await h.controller.sendSpritePhoneTurn({ transcriptText: "发吧" });
  assert.equal(h.state.sprite.pendingProposal, null);
  assert.equal(h.codexProvider.startedCalls.length, 1);
  const newCodexId = h.codexProvider.startedCalls[0].threadId;
  const replayRes = await fetch(`${h.srv.url}/api/assistant/action`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ proposalId: prop1.id }),
  });
  assert.equal(replayRes.status, 410, "同一 proposalId 禁止重复执行");

  // Turn 3: Switch model via spoken alias ("neon 协调模式") + interrupt running Codex thread
  await h.controller.sendSpritePhoneTurn({ transcriptText: "不要用 codex，用 neon 协调模式重跑刚才那个" });
  const prop2 = h.state.sprite.pendingProposal;
  assert.equal(prop2?.intent, "dispatch");
  assert.match(prop2?.summary || "", /停掉旧工位/);
  assert.match(prop2?.summary || "", /gemini-pro-orchestrator-neon/);

  // Turn 4: confirm -> interrupts old codex thread + starts antigravity with Neon Orchestrator
  await h.controller.sendSpritePhoneTurn({ transcriptText: "确认" });
  assert.ok(
    h.codexProvider.interruptedCalls.some((c) => c.threadId === "codex:personal:old-shop-run" || c.threadId === newCodexId),
    "旧 codex 工位必须先被中断",
  );
  assert.equal(h.agyProvider.startedCalls.length, 1);
  assert.equal(h.agyProvider.startedCalls[0].model, "gemini-pro-orchestrator-neon");

  // Turn 5: toggle action (`continue_thread`) auto-executes in phone mode without confirm
  await h.controller.sendSpritePhoneTurn({ transcriptText: "帮我跟绘本工坊那个工位说先保留原方案继续" });
  assert.equal(h.state.sprite.pendingProposal, null);
  assert.equal(h.codexProvider.sentTurns.length, 1);
  assert.equal(h.codexProvider.sentTurns[0].rawId, "studio-1");
  assert.match(h.codexProvider.sentTurns[0].text, /保留原方案继续/);
});

test("场景3：做完有响应（待拍板SSE推入turns连贯审批、真结果摘录播报与不重复、播报中失败通知排队后补报）", async (t) => {
  const h = await createE2EVoiceHarness(t, {
    autoFinishPlayback: false,
    llmHandler: (parsed) => {
      if (/批准/.test(parsed.question)) {
        const lastAssistantTurn = [...(parsed.conversation || [])].reverse().find((m) => m.role === "assistant");
        assert.match(lastAssistantTurn?.text || "", /requestId=codex:personal:req_1/);
        const req = parsed.park?.pendingRequests?.find((r) => (r.requestId || r.id) === "codex:personal:req_1");
        assert.ok(req, "pendingRequests 应暴露待拍板请求");
        const reqId = req.requestId || req.id;
        return {
          spokenReply: `准备批准「${req.title}」，确认执行吗？`,
          reply: `准备批准「${req.title}」，确认执行吗？`,
          focusTopicId: "shop",
          mood: "good",
          refs: [reqId],
          intent: "approve_request",
          action: { requestId: reqId, decision: "accept" },
        };
      }
      return {
        spokenReply: "我在，刚才的问题随时问。",
        reply: "我在，刚才的问题随时问。",
        mood: "good",
        intent: "chat",
        action: {},
      };
    },
  });

  // First dispatch + confirm a tracked thread in 示例商城
  h.srv.overviewService.assistant.llm.completeImpl = async (input) => {
    const parsed = JSON.parse(input.prompt);
    if (/派单/.test(parsed.question)) {
      return JSON.stringify({
        spokenReply: "准备在示例商城派工，确认发吗？",
        reply: "准备在示例商城派工，确认发吗？",
        focusTopicId: "shop",
        mood: "good",
        intent: "dispatch",
        action: { topicId: "shop", instruction: "执行数据库迁移验证", agentKey: "codex:personal", mode: "new" },
      });
    }
    if (/批准/.test(parsed.question)) {
      const lastAssistantTurn = [...(parsed.conversation || [])].reverse().find((m) => m.role === "assistant");
      assert.match(lastAssistantTurn?.text || "", /requestId=codex:personal:req_1/);
      const req = parsed.park?.pendingRequests?.find((r) => (r.requestId || r.id) === "codex:personal:req_1");
      assert.ok(req);
      const reqId = req.requestId || req.id;
      return JSON.stringify({
        spokenReply: `确认批准「${req.title}」吗？`,
        reply: `确认批准「${req.title}」吗？`,
        focusTopicId: "shop",
        mood: "good",
        intent: "approve_request",
        action: { requestId: reqId, decision: "accept" },
      });
    }
    return JSON.stringify({ spokenReply: "明白。", reply: "明白。", mood: "good", intent: "chat", action: {} });
  };

  await h.controller.enterSpritePhoneCall();
  await h.controller.sendSpritePhoneTurn({ transcriptText: "帮示例商城派单做数据库迁移" });
  await settlePlayback(h);

  await h.controller.sendSpritePhoneTurn({ transcriptText: "确认" });
  await settlePlayback(h);

  const trackedThreadId = h.codexProvider.startedCalls[0].threadId;
  const trackedRawId = h.codexProvider.startedCalls[0].rawId;
  assert.ok(trackedRawId);

  // Use standard "workspace" permission mode so ProviderHub routes command approval through SSE + phone approval.
  await h.srv.hub.updateThreadPrefs(trackedThreadId, { permissionMode: "workspace" });

  // 1) Idle phone call receives SSE approval notice -> auto-speaks + populates turns -> "批准吧" approves req_1
  h.codexProvider.emitServerRequest({
    id: "req_1",
    rawThreadId: trackedRawId,
    title: "运行数据库迁移",
    command: "npm run db:migrate",
  });

  await waitFor(
    () => h.ttsCalls.some((text) => /正在等你拍板.*运行数据库迁移.*要我现在帮你批准吗/.test(text)),
    {
      label: async () => {
        const stored = await h.srv.overviewService.assistant.store.read("notices", []);
        const tracked = await h.srv.overviewService.assistant.store.read("tracked-threads", {});
        return `SSE 待拍板通知应自动口头播报 (sseEvents=${JSON.stringify(h.sseEvents)}, stored=${JSON.stringify(stored)}, tracked=${JSON.stringify(Object.keys(tracked))}, pending=${JSON.stringify(h.state.sprite.phonePendingNotices)}, tts=${JSON.stringify(h.ttsCalls)})`;
      },
    },
  );
  assert.ok(
    h.state.sprite.turns.some((turn) => turn.role === "assistant" && /requestId=codex:personal:req_1/.test(turn.text)),
    "待拍板主动播报必须进入 turns 供下一句追问承接",
  );

  // Finish proactive notice playback cleanly
  await settlePlayback(h);

  // Follow-up spoken turn "批准吧" uses turns context
  await h.controller.sendSpritePhoneTurn({ transcriptText: "批准吧" });
  await settlePlayback(h);
  await h.controller.sendSpritePhoneTurn({ transcriptText: "确认" });
  await settlePlayback(h);
  assert.equal(h.codexProvider.requestResponses.at(-1)?.decision, "accept");

  // 2) Tracked thread completion pushes real excerpt via SSE, auto-speaks, and voiceOnly-acks against repeat
  h.codexProvider.emitTurnCompleted({
    rawThreadId: trackedRawId,
    turnId: "turn-done-1",
    status: "completed",
    lastAgentMessage: "已修复支付回调并发锁，12 项单测全部通过。",
  });

  await waitFor(
    () => h.ttsCalls.some((text) => /已修复支付回调并发锁/.test(text)),
    { label: "完成后应播报真实结果摘录而非空话" },
  );
  await waitFor(
    () => h.fetchCalls.some((c) => c.url.includes("api/assistant/notices/ack") && c.body?.voiceOnly === true),
    { label: "语音播报后应提交 voiceOnly ack" },
  );
  await settlePlayback(h);

  const remainingForVoice = await h.srv.overviewService.assistant.popPendingVoiceNotices({ limit: 5 });
  assert.equal(remainingForVoice.notices.length, 0, "已通过 SSE 播报的通知下一通/下一轮不再重复播报");

  // 3) Failure notice arriving mid-speech must queue cleanly without barging over bot playback, then drain on idle
  const turnPromise = h.controller.sendSpritePhoneTurn({ transcriptText: "继续检查着" });
  await waitFor(() => h.sharedCtx.activeFinishers.length > 0 && h.state.sprite.speaking, {
    label: "进入真实播放中状态",
  });

  h.codexProvider.emitTurnCompleted({
    rawThreadId: trackedRawId,
    turnId: "turn-fail-1",
    status: "failed",
    error: { shortError: "Redis 连接超时" },
  });

  await waitFor(() => h.sseNotices.some((n) => n.kind === "failed"), { label: "收到失败 SSE 通知" });
  assert.equal(h.ttsCalls.some((text) => /Redis 连接超时/.test(text)), false, "播报进行中不得强插失败通知");
  assert.equal(h.state.sprite.phonePendingNotices.length, 1);

  h.sharedCtx.autoFinishPlayback = true;
  h.sharedCtx.finishPlayback();
  await turnPromise;
  await waitFor(
    () => h.ttsCalls.some((text) => /Redis 连接超时.*要我换个模型重试吗/.test(text)),
    { label: "播报恢复空闲后自动补报排队中的失败信息" },
  );
});

test("场景4：低延迟缓存、问候跳过扫描、Warm ACP 提示词压缩与10轮轮换、重启保留追踪工位", async (t) => {
  const h = await createE2EVoiceHarness(t, {
    codexSeedThreads: [
      { rawId: "cache-t1", title: "缓存基线", cwd: "/tmp/demo-shop", model: "gpt-6.1-terra", live: false },
    ],
  });

  let searchCalls = 0;
  const origSearch = h.srv.hub.searchThreads.bind(h.srv.hub);
  h.srv.hub.searchThreads = (...args) => {
    searchCalls += 1;
    return origSearch(...args);
  };

  let listThreadCalls = 0;
  const origListThreads = h.codexProvider.listThreads.bind(h.codexProvider);
  h.codexProvider.listThreads = (...args) => {
    listThreadCalls += 1;
    return origListThreads(...args);
  };

  // Pure phone greeting skips heavy thread/archive search.
  await h.srv.overviewService.assistant.ask({ text: "在吗", mode: "phone", sessionId: "greet-1" });
  assert.equal(searchCalls, 0, "纯问候应跳过重型全文搜索");

  // Consecutive turns within 5s reuse overview cache cleanly.
  const callsAfterTurn1 = listThreadCalls;
  await h.srv.overviewService.assistant.ask({ text: "示例商城现在什么进度", mode: "phone", sessionId: "cache-s1" });
  const callsAfterTurn2 = listThreadCalls;
  assert.equal(callsAfterTurn2, callsAfterTurn1, "5秒内连续对话应直接命中 getOverview 缓存");

  // Verify warm ACP prompt compaction & MAX_WARM_ACP_TURNS=10 rotation via real VoiceCallService + sim-agy-acp.mjs.
  const simBinDir = resolve(h.root, "sim-bin");
  await mkdir(simBinDir, { recursive: true });
  const simAgyPath = resolve(simBinDir, "sim-agy-acp.mjs");
  const acpPromptLog = resolve(h.root, "sim-agy-prompts.jsonl");
  await writeFile(simAgyPath, `#!/usr/bin/env node
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
if (process.argv[2] === "models") {
  process.stdout.write("gemini-4-hydrogen-low          Gemini 4 Hydrogen (Low)\\n");
  process.exit(0);
}
let sessCount = 0;
const send = (obj) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...obj }) + "\\n");
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") return send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
  if (msg.method === "session/new") return send({ id: msg.id, result: { sessionId: "sim-acp-" + (++sessCount), configOptions: [] } });
  if (msg.method === "session/set_mode" || msg.method === "session/set_config_option") return send({ id: msg.id, result: {} });
  if (msg.method === "session/prompt") {
    const text = (msg.params?.prompt || []).map((p) => p.text || "").join("\\n");
    appendFileSync(process.env.SIM_AGY_PROMPT_LOG, JSON.stringify({ sessionId: msg.params.sessionId, text }) + "\\n");
    send({
      method: "session/update",
      params: {
        sessionId: msg.params.sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: '{"spokenReply":"好的","reply":"好的","mood":"idle","refs":[],"intent":"chat","action":{},"proposalAction":""}' },
        },
      },
    });
    return send({ id: msg.id, result: { stopReason: "end_turn" } });
  }
});
`, "utf8");
  await chmod(simAgyPath, 0o755);

  const agyHubStub = {
    listProvidersAndProfiles: async () => ({
      profiles: [{ provider: "antigravity", id: "desktop", installed: true, authenticated: true, health: { status: "healthy" } }],
    }),
    listModels: async () => [
      { id: "gemini-4-hydrogen", model: "gemini-4-hydrogen", displayName: "Gemini 4 Hydrogen", defaultReasoningEffort: "low" },
    ],
  };
  const acpVoiceSvc = new VoiceCallService({
    hub: agyHubStub,
    dataDir: resolve(h.root, "acp-voice-data"),
    env: {
      ...process.env,
      HOME: h.root,
      USERPROFILE: h.root,
      AGY_BIN: simAgyPath,
      SIM_AGY_PROMPT_LOG: acpPromptLog,
    },
  });
  t.after(() => acpVoiceSvc.close());

  const sixTurns = Array.from({ length: 6 }, (_, i) => ({ role: i % 2 === 0 ? "user" : "assistant", text: `history-${i + 1}` }));
  for (let i = 1; i <= 11; i += 1) {
    const out = await acpVoiceSvc.completeAssistantChat({
      sessionId: "warm-sim-1",
      system: "UNIQUE_SYSTEM_PROMPT_RULES_V1",
      prompt: JSON.stringify({ question: `turn-${i}`, conversation: sixTurns }),
      modelKey: "auto",
    });
    assert.ok(out && /好的/.test(out));
  }

  const promptRows = (await readFile(acpPromptLog, "utf8")).trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(promptRows.length, 11);
  assert.equal(promptRows[0].sessionId, "sim-acp-1");
  assert.equal(promptRows[0].text.includes("UNIQUE_SYSTEM_PROMPT_RULES_V1"), true, "第1轮携带完整 system 提示词");
  for (let i = 1; i < 10; i += 1) {
    assert.equal(promptRows[i].sessionId, "sim-acp-1", `第${i + 1}轮复用同一 warm ACP 会话`);
    assert.equal(promptRows[i].text.includes("UNIQUE_SYSTEM_PROMPT_RULES_V1"), false, `第${i + 1}轮不再重复灌入大 system 提示词`);
    assert.equal(promptRows[i].text.includes("history-1"), false, "复用会话只保留最近 2 轮对话上下文");
    assert.equal(promptRows[i].text.includes("history-5"), true);
  }
  assert.equal(promptRows[10].sessionId, "sim-acp-2", "第11轮达到 MAX_WARM_ACP_TURNS=10 上限后轮换新会话");
  assert.equal(promptRows[10].text.includes("UNIQUE_SYSTEM_PROMPT_RULES_V1"), true, "轮换后的新会话重新下发 system 提示词");

  // Verify tracked-threads.json survives server restart via real dispatch -> tracked-threads flush -> new server handleHubEvent.
  const execTrack = await h.srv.overviewService.assistant.executeProposedAction({
    payload: {
      intent: "dispatch",
      instruction: "重启持久化检查",
      topicId: "shop",
      agentKey: "codex:personal",
      mode: "new",
    },
    sessionId: "restart-check",
  });
  const customTrackId = execTrack.dispatched?.[0]?.threadId;
  assert.ok(customTrackId, "应返回真实派出的 threadId");
  const customRawId = customTrackId.split(":").pop();
  // Drain AssistantStore write lock cleanly before closing srv1.
  await h.srv.overviewService.assistant.store.read("tracked-threads", {});
  await h.srv.close();

  const srv2 = await createAgentControlServer({
    port: 0,
    host: "127.0.0.1",
    dataDir: h.dataDir,
    env: {
      ...process.env,
      HOME: h.root,
      USERPROFILE: h.root,
      AC_MEMORY_VAULT: "",
      AGENT_CONTROL_DISABLE_AUTOMATIONS: "1",
      EDGE_TTS_BIN: "/nonexistent/edge-tts",
      MACOS_SAY_BIN: "/nonexistent/say",
    },
    providers: [
      createSimProvider({
        id: "codex",
        label: "Codex",
        initialThreads: [
          { rawId: customRawId, title: "重启持久化检查", cwd: "/tmp/demo-shop", model: "gpt-6.1-terra" },
        ],
      }),
    ],
    disableRelay: true,
    disableTunnel: true,
    disableUpdateCheck: true,
  });
  await srv2.start();
  t.after(async () => {
    await srv2.close().catch(() => {});
    await new Promise((r) => setTimeout(r, 25));
  });

  const noticeAfterRestart = await srv2.overviewService.assistant.handleHubEvent("turn_completed", {
    threadId: customTrackId,
    turnId: "turn-after-restart",
    status: "completed",
    lastAgentMessage: "重启后依然能识别这是我派出的工位并回传摘要。",
  });
  assert.ok(noticeAfterRestart?.id, "重启后应从 tracked-threads.json 自动加载追踪列表并生成完成通知");
  assert.match(noticeAfterRestart.text, /重启后依然能识别这是我派出的工位/);
});

test("场景5：voice-edge-tts-worker.py 真实子进程并发合成显著快于串行", async (t) => {
  const dir = await mkdtemp(resolve(os.tmpdir(), "ac-edge-tts-conc-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  await writeFile(resolve(dir, "edge_tts.py"), `import asyncio

class Communicate:
    def __init__(self, text, voice, rate="+0%"):
        self.text = text
        self.voice = voice
        self.rate = rate

    async def stream(self):
        await asyncio.sleep(0.18)
        yield {"type": "audio", "data": b"ID3MOCK:" + self.text.encode("utf-8")}
`, "utf8");

  const workerPath = resolve(REPO_ROOT, "src/voice-edge-tts-worker.py");
  const child = spawn("python3", [workerPath], {
    env: {
      ...process.env,
      PYTHONPATH: dir + (process.env.PYTHONPATH ? `:${process.env.PYTHONPATH}` : ""),
    },
    stdio: ["pipe", "pipe", "pipe"],
  });
  t.after(() => {
    try { child.kill("SIGKILL"); } catch {}
  });

  const responses = new Map();
  let readyResolved = false;
  let resolveReady;
  const readyPromise = new Promise((r) => { resolveReady = r; });
  let resolveAllDone;
  const allDonePromise = new Promise((r) => { resolveAllDone = r; });

  const rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
  rl.on("line", (line) => {
    if (!line.trim()) return;
    const msg = JSON.parse(line);
    if (msg.ready && !readyResolved) {
      readyResolved = true;
      resolveReady();
      return;
    }
    if (msg.id !== undefined) {
      responses.set(String(msg.id), msg);
      if (responses.size >= 3) resolveAllDone();
    }
  });

  await Promise.race([
    readyPromise,
    new Promise((_, rej) => setTimeout(() => rej(new Error("edge-tts worker 启动超时")), 4000)),
  ]);

  const startedAt = performance.now();
  for (const id of [1, 2, 3]) {
    child.stdin.write(`${JSON.stringify({ id, text: `第${id}段回复内容`, voice: "zh-CN-XiaoxiaoNeural", rate: "+18%" })}\n`);
  }

  await Promise.race([
    allDonePromise,
    new Promise((_, rej) => setTimeout(() => rej(new Error("edge-tts 并发合成超时")), 4000)),
  ]);
  const elapsedMs = performance.now() - startedAt;

  for (const id of [1, 2, 3]) {
    const res = responses.get(String(id));
    assert.equal(res?.ok, true);
    assert.equal(Buffer.from(res.audioBase64, "base64").toString("utf8"), `ID3MOCK:第${id}段回复内容`);
  }
  assert.ok(elapsedMs < 480, `3路并发应明显快于串行 540ms，实测 ${Math.round(elapsedMs)}ms`);

  child.stdin.end();
  const exitCode = await new Promise((r) => child.once("close", r));
  assert.equal(exitCode, 0);
});
