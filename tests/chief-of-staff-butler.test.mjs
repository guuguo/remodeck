import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import { join } from "node:path";
import { MemoryVault } from "../src/memory-vault.mjs";
import { AssistantService } from "../src/assistant-service.mjs";
import { parseChatResult } from "../src/assistant-llm.mjs";
import {
  buildButlerLiveLanes,
  renderSpriteFullscreenHtml,
  renderSpritePhoneCallHtml,
} from "../public/sprite-assistant.js";
import {
  createInitialSpriteState,
  createSpriteController,
} from "../public/sprite-controller.js";

test("3D module is decoupled from eager startup imports in app.js and mission-overview.js", async () => {
  const [appSrc, overviewSrc, indexHtml] = await Promise.all([
    readFile(new URL("../public/app.js", import.meta.url), "utf8"),
    readFile(new URL("../public/mission-overview.js", import.meta.url), "utf8"),
    readFile(new URL("../public/index.html", import.meta.url), "utf8"),
  ]);

  assert.doesNotMatch(
    appSrc,
    /^import\s+\{[^}]*\}\s+from\s+"\.\/tycoon-3d\.js/m,
    "app.js must lazy-load tycoon-3d.js via dynamic import() instead of static top-level import",
  );
  assert.match(appSrc, /import\("\.\/tycoon-3d\.js\?v=/);
  assert.doesNotMatch(
    overviewSrc,
    /from\s+"\.\/tycoon-3d\.js/,
    "mission-overview.js must import lightweight constants from tycoon-blueprint.js",
  );
  assert.match(overviewSrc, /from\s+"\.\/tycoon-blueprint\.js\?v=/);
  assert.match(indexHtml, /id="sidebarButlerBtn"/);
});

test("buildButlerLiveLanes prioritizes pending approvals, Gemini Web virtual sessions, live runs, and harvest items safely", () => {
  const overview = {
    radar: {
      liveThreads: [{ id: "codex:default:live-1" }],
      pendingThreads: [{ id: "claude:default:pend-1" }],
    },
    domains: [
      {
        id: "indie-lab",
        topics: [
          {
            id: "alpha-proj",
            name: "Alpha 项目",
            pipeline: { readyToHarvest: true },
            assistantSignals: {
              counts: { harvest: 1 },
              cards: [{ id: "harvest:1", type: "harvest", title: "导出模块已完成", threadId: "codex:default:done-1", since: "2026-12-10T10:00:00Z" }],
            },
            activeThreads: [
              { id: "codex:default:live-1", title: "重构播放核心", live: true, updatedAt: 300 },
              { id: "claude:default:pend-1", title: "请求执行数据库迁移 <script>x</script>", pendingCount: 1, updatedAt: 400 },
              { id: "web:gemini:web-mcp-alpha", provider: "web", title: "Gemini 远程协作会话", live: true, updatedAt: 350 },
            ],
          },
        ],
      },
    ],
  };

  const lanes = buildButlerLiveLanes(overview, []);
  assert.equal(lanes.counts.pending, 1);
  assert.equal(lanes.counts.live, 2);
  assert.equal(lanes.counts.gemini, 1);
  assert.equal(lanes.counts.harvest, 1);
  assert.equal(lanes.items[0].lane, "pending");
  assert.equal(lanes.items[1].lane, "gemini");
  assert.equal(lanes.items[2].lane, "live");
  assert.equal(lanes.items[3].lane, "harvest");

  const fsHtml = renderSpriteFullscreenHtml(
    {
      phoneCallActive: true,
      speaking: true,
      phonePhase: "speaking",
      speakerphoneEchoGate: "strict",
      phoneElapsedSec: 25,
    },
    { overview, threads: [] },
  );
  assert.doesNotMatch(fsHtml, /<script>x/);
  assert.match(fsHtml, /class="butler-lanes-strip"/);
  assert.match(fsHtml, /Gemini 协作中/);
  assert.match(fsHtml, /data-sprite-action="tap-interrupt-speech"/);
  assert.match(fsHtml, /已锁麦防回声/);

  const phoneHtml = renderSpritePhoneCallHtml({
    speaking: true,
    phonePhase: "speaking",
    speakerphoneEchoGate: "strict",
  });
  assert.match(phoneHtml, /data-sprite-action="tap-interrupt-speech"/);
  assert.match(phoneHtml, /data-sprite-action="toggle-echo-lock"/);
});

test("Speakerphone strict echo lock blocks loud speaker playback feedback while tap-interrupt-speech stops playback immediately", async () => {
  const state = {
    boardOpen: false,
    boardViewMode: "folders",
    scopedProjectCwd: "",
    missionOverview: { domains: [] },
    missionOverviewLoading: false,
    threads: [],
    tasks: [],
    recentCompletedByThread: new Map(),
    voice: { audioCtx: null },
    sprite: createInitialSpriteState(),
  };
  let processorNode = null;
  const mockAudioCtx = {
    state: "running",
    sampleRate: 48000,
    destination: {},
    resume: () => Promise.resolve(),
    createMediaStreamSource: () => ({ connect: (t) => t, disconnect() {} }),
    createBiquadFilter: () => ({ type: "", frequency: { value: 0 }, Q: { value: 0 }, connect: (t) => t, disconnect() {} }),
    createScriptProcessor: () => {
      processorNode = { onaudioprocess: null, connect: (t) => t, disconnect() {} };
      return processorNode;
    },
    createGain: () => ({ gain: { value: 1 }, connect: (t) => t, disconnect() {} }),
    close: () => Promise.resolve(),
  };
  const mockStream = {
    getTracks: () => [{ readyState: "live", stop() {} }],
    getAudioTracks: () => [{ label: "Speakerphone Mic", readyState: "live", stop() {} }],
  };
  const phoneLogs = [];
  let earcons = 0;
  const controller = createSpriteController({
    state,
    getEl: () => null,
    doc: { activeElement: null, hidden: false, getElementById: () => null, querySelectorAll: () => [] },
    fetchImpl: async (url, opts = {}) => {
      if (String(url).includes("phone-log")) {
        phoneLogs.push(JSON.parse(opts.body || "{}"));
      }
      return Response.json({ ok: true, options: [] });
    },
    deps: {
      playVoiceEarcon: () => { earcons += 1; },
      mediaDevices: { getUserMedia: async () => mockStream },
      AudioContextCtor: function MockCtx() { return mockAudioCtx; },
    },
  });

  // Start inline speakerphone from Command Deck (stays in fullscreen deck view!)
  controller.enterSpriteFullscreen();
  const inlineBtn = {
    dataset: { spriteAction: "toggle-speakerphone-inline" },
    closest: (s) => (s === "[data-sprite-action]" ? inlineBtn : null),
  };
  controller.handleSpriteDelegatedClick({ target: inlineBtn, stopPropagation() {} });
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(state.sprite.phoneCallActive, true);
  assert.equal(state.sprite.viewMode, "fullscreen");

  // Simulate active speakerphone playback: normal speaker echo at 0.14 RMS is blocked by smart gate (0.185 floor)
  state.sprite.speaking = true;
  state.sprite.phonePhase = "speaking";
  state.sprite.speakingStartedAt = Date.now() - 800;
  state.sprite.chunkStartedAt = Date.now() - 800;
  state.sprite.ttsPlayedAny = true;
  const echoFrame = new Float32Array(2048).fill(0.14);
  for (let i = 0; i < 10; i += 1) {
    processorNode.onaudioprocess({ inputBuffer: { getChannelData: () => echoFrame } });
  }
  assert.equal(phoneLogs.some((e) => e.event === "barge_in"), false, "0.14 RMS 手机外放扬声器回声不应自打断");
  assert.equal(state.sprite.speaking, true);

  // Enable strict echo lock: even max-volume 0.25 RMS speaker feedback is locked out until user taps screen
  const lockBtn = {
    dataset: { spriteAction: "toggle-echo-lock" },
    closest: (s) => (s === "[data-sprite-action]" ? lockBtn : null),
  };
  controller.handleSpriteDelegatedClick({ target: lockBtn, stopPropagation() {} });
  assert.equal(state.sprite.speakerphoneEchoGate, "strict");

  const loudEchoFrame = new Float32Array(2048).fill(0.25);
  for (let i = 0; i < 10; i += 1) {
    processorNode.onaudioprocess({ inputBuffer: { getChannelData: () => loudEchoFrame } });
  }
  assert.equal(state.sprite.speaking, true, "锁麦防回声模式下外放绝不自打断");

  // One tap on tap-interrupt-speech banner immediately halts playback and chimes ready
  const tapBtn = {
    dataset: { spriteAction: "tap-interrupt-speech" },
    closest: (s) => (s === "[data-sprite-action]" ? tapBtn : null),
  };
  controller.handleSpriteDelegatedClick({ target: tapBtn, stopPropagation() {} });
  assert.equal(state.sprite.speaking, false);
  assert.equal(state.sprite.phonePhase, "listening");
  assert.ok(earcons >= 1);

  await controller.hangupSpritePhoneCall();
});

test("Chief of Staff executes save_memory into MemoryVault and confidence-gates auto-dispatch vs ASR ambiguity", async (t) => {
  const tmpRoot = await mkdtemp(join(os.tmpdir(), "ac-butler-brain-"));
  const dataDir = join(tmpRoot, "data");
  const vaultDir = join(tmpRoot, "vault");
  t.after(async () => {
    await rm(tmpRoot, { recursive: true, force: true });
  });

  const vault = new MemoryVault(vaultDir);
  const dispatches = [];
  let nextModelJson = {};

  const overview = {
    domains: [
      {
        id: "drama-studio",
        topics: [
          {
            id: "short-drama",
            name: "短剧工坊",
            primaryCwd: "/workspace/short-drama",
            activeThreads: [],
          },
          {
            id: "comic-studio",
            name: "漫剧工坊",
            primaryCwd: "/workspace/comic-studio",
            activeThreads: [],
          },
        ],
      },
    ],
  };

  const assistant = new AssistantService({
    dataDir,
    vault,
    hub: {
      getSettings: () => ({ sharedMemoryEnabled: true }),
      allPendingRequests: () => [],
      listProvidersAndProfiles: () => ({
        profiles: [{ id: "cli", provider: "antigravity", label: "Antigravity", installed: true }],
      }),
    },
    getOverview: async () => overview,
    dispatchImpl: async (opts) => {
      if (opts.confirmOnly) {
        return {
          routes: [
            {
              topicId: opts.topicId || "short-drama",
              topicName: opts.topicId === "comic-studio" ? "漫剧工坊" : "短剧工坊",
              agentKey: "antigravity:cli",
              agentLabel: "Antigravity",
              provider: "antigravity",
              segmentText: opts.text,
            },
          ],
        };
      }
      dispatches.push(opts);
      return {
        dispatched: [
          {
            threadId: `antigravity:cli:t-${dispatches.length}`,
            topicId: opts.topicId,
            topicName: "短剧工坊",
            agentLabel: "Antigravity",
            provider: "antigravity",
            segmentText: opts.text,
          },
        ],
      };
    },
    llmOptions: {
      completeImpl: async () => JSON.stringify(nextModelJson),
    },
  });

  // 1. parseChatResult extracts confidence cleanly
  assert.equal(parseChatResult('{"spokenReply":"好","confidence":"HIGH","intent":"chat"}').confidence, "high");
  assert.equal(parseChatResult('{"spokenReply":"确认一下","confidence":"low","intent":"chat"}').confidence, "low");

  // 2. save_memory auto-executes into MemoryVault (decision + fact)
  nextModelJson = {
    spokenReply: "记下了，以后审片预览统一走边缘预览方案。",
    reply: "已记入「短剧工坊」长期决策记忆：审片预览统一走边缘预览方案。",
    intent: "save_memory",
    confidence: "high",
    action: {
      scope: "short-drama",
      kind: "decision",
      text: "审片预览统一走边缘预览方案",
    },
  };
  const memAns = await assistant.ask({
    text: "帮我记一下，短剧工坊以后审片预览统一走边缘预览方案",
    mode: "phone",
    autoExecute: true,
    sessionId: "butler-s1",
  });
  assert.equal(memAns.executedAction?.ok, true);
  assert.equal(memAns.executedAction?.intent, "save_memory");
  const card = await vault.read(vault.cardPath("short-drama"));
  assert.match(card.raw, /审片预览统一走边缘预览方案/);

  // 3. Clear low-risk single-project dispatch (confidence: "high") auto-executes immediately!
  nextModelJson = {
    spokenReply: "收到，马上派给短剧工坊检查第三集字幕时间轴。",
    reply: "已派给「短剧工坊」检查第三集字幕时间轴。",
    focusTopicId: "short-drama",
    intent: "dispatch",
    confidence: "high",
    action: {
      topicId: "short-drama",
      instruction: "检查第三集字幕时间轴并输出校验报告",
    },
  };
  const clearDisp = await assistant.ask({
    text: "给短剧工坊派个活，检查第三集字幕时间轴",
    mode: "phone",
    autoExecute: true,
    sessionId: "butler-s1",
  });
  assert.equal(clearDisp.executedAction?.ok, true, "明确低风险单项目需求应直接派单无需二次确认");
  assert.equal(clearDisp.proposal, undefined);
  assert.equal(dispatches.length, 1);
  assert.equal(dispatches[0].topicId, "short-drama");

  // 4. Ambiguous / garbled ASR homophone dispatch (confidence: "low") MUST NOT auto-execute; asks confirmation first!
  nextModelJson = {
    spokenReply: "语音听着有点像短剧工坊，也可能指漫剧工坊，确认是派给短剧工坊吗？",
    reply: "语音识别存在同音歧义，请确认是否派给「短剧工坊」：",
    intent: "dispatch",
    confidence: "low",
    action: {
      topicId: "short-drama",
      instruction: "整理最新分镜脚本",
    },
  };
  const ambigDisp = await assistant.ask({
    text: "给端局工坊整理最新分镜脚本",
    mode: "phone",
    autoExecute: true,
    sessionId: "butler-s1",
  });
  assert.equal(ambigDisp.executedAction, undefined, "疑似同音歧义低置信度时严禁盲目直派");
  assert.ok(ambigDisp.proposal?.id, "应生成待确认提案等待用户一句话确认");
  assert.equal(dispatches.length, 1);
});
