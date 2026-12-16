import { BUILTIN_SKILLS, VISUAL_STAGE_SKILL_NAME, installSkill } from "../src/skill-sync.mjs";
import { UsageAnalyticsStore } from "../src/usage-analytics.mjs";
import { createAgentControlServer } from "../src/server.mjs";
import { renderMarkdown } from "../public/markdown.js";
import { parseVisualSpec, renderVisualCodeFenceHtml, extractVisualEntriesFromState } from "../public/visual-stage.js";
import { createMcpDispatcher, buildMcpServerIcons } from "../src/mcp-server.mjs";
import { createMcpOAuth, isMcpPublicAssetPath } from "../src/mcp-oauth.mjs";
import { createRelayServer } from "../relay/relay-server.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import { join } from "node:path";
import { MemoryVault } from "../src/memory-vault.mjs";
import { AssistantService } from "../src/assistant-service.mjs";
import { AssistantLLM, parseChatResult } from "../src/assistant-llm.mjs";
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

test("Unified Visual Stage renders metrics, SVG charts, table, media, panel, and zero-origin sandboxed HTML without XSS", () => {
  const compositeSpec = {
    title: "本机数据大盘 <script>bad</script>",
    subtitle: "最近 14 天",
    blocks: [
      {
        type: "metrics",
        items: [
          { label: "总事件", value: "4,148", delta: "+18%", tone: "good", hint: "活跃 9 天" },
          { label: "移动端占比", value: "51.4%", tone: "accent" },
        ],
      },
      {
        type: "chart",
        chartType: "donut",
        heading: "设备分布",
        items: [
          { label: "手机端", value: 2131 },
          { label: "桌面端", value: 2017 },
        ],
      },
      {
        type: "chart",
        chartType: "line",
        heading: "每日趋势",
        items: [
          { label: "12-05", value: 320 },
          { label: "12-08", value: 640 },
          { label: "12-11", value: 890 },
        ],
      },
      {
        type: "chart",
        chartType: "hbar",
        heading: "视图停留",
        items: [
          { label: "对话主视图", value: 99.6, unit: "%" },
          { label: "3D 视图", value: 0.2, unit: "%" },
        ],
      },
      {
        type: "table",
        columns: ["模块", "点击"],
        rows: [["会话列表", "1420"], ["总管 <img onerror=alert(1)>", "310"]],
      },
      {
        type: "media",
        items: [
          { kind: "video", title: "成片预览", path: "out/ep03.mp4", cwd: "/workspace/demo" },
          { kind: "audio", title: "配音试听", path: "out/dub.wav", cwd: "/workspace/demo" },
          { kind: "image", path: "out/cover.png", cwd: "/workspace/demo" },
          { kind: "video", src: "https://example.com/demo.mp4" },
        ],
      },
      {
        type: "panel",
        description: "快捷控制",
        actions: [{ label: "深挖移动端漏斗", prompt: "帮我深挖移动端操作漏斗", primary: true }],
      },
      {
        type: "html",
        title: "自定义时间轴",
        height: 200,
        html: "<div id='custom-viz'>Custom Timeline</div>",
      },
    ],
  };

  const mdInput = "核心指标如下：\n\n```ac-view\n" + JSON.stringify(compositeSpec) + "\n```";
  const threadId = "codex:default:t-1";
  const html = renderMarkdown(mdInput, { threadId });

  assert.doesNotMatch(html, /<script>bad|<img onerror=alert/);
  assert.match(html, /class="acv-card"/);
  assert.match(html, /class="acv-metrics-grid"/);
  assert.match(html, /class="acv-donut-svg"/);
  assert.match(html, /class="acv-line-svg"/);
  assert.match(html, /class="acv-hbar-list"/);
  assert.match(html, /class="acv-table"/);
  const videoSrc = /<video class="acv-video"[^>]*src="[^"]*\/api\/thread\/file\?path=%2Fworkspace%2Fdemo%2Fout%2Fep03\.mp4&amp;threadId=codex%3Adefault%3At-1[^"]*&amp;mode=raw"/;
  assert.match(html, videoSrc);
  assert.match(html, /<audio class="acv-audio"[^>]*src="[^"]*\/api\/thread\/file\?[^"]*threadId=codex%3Adefault%3At-1[^"]*&amp;mode=raw"/);
  assert.match(html, /data-sprite-action="open-visual-spec"[^>]*data-visual-thread-id="codex:default:t-1"/);
  const imageSrc = html.match(/<img class="acv-img"[^>]*src="([^"]+)"/)[1];
  assert.match(imageSrc, /\/api\/thread\/image\?[^"]*threadId=codex%3Adefault%3At-1/);
  assert.doesNotMatch(imageSrc, /mode=raw/);
  assert.match(html, /<video [^>]*src="https:\/\/example\.com\/demo\.mp4"/);
  const stage = { visualStageOpen: true, activeVisualRaw: JSON.stringify(compositeSpec) };
  assert.match(renderSpriteFullscreenHtml({ ...stage, activeVisualThreadId: threadId }), videoSrc);
  assert.match(renderSpriteFullscreenHtml(stage, { threads: [{ id: threadId, cwd: "/workspace/demo" }] }), videoSrc);

  const threads = [{ id: threadId, cwd: "/workspace/demo" }, { id: "codex:default:t-2", cwd: "/workspace/other" }];
  const mixedRaw = JSON.stringify({ type: "media", items: threads.map(({ cwd }) => ({ cwd, path: "out/ep03.mp4" })) });
  const mixedCard = renderVisualCodeFenceHtml(mixedRaw, { threads });
  assert.match(mixedCard, /data-sprite-action="open-visual-spec"[^>]*data-visual-thread-id=""/);
  const messages = [{ role: "sprite", text: "```ac-view\n" + mixedRaw + "\n```" }];
  const enlarged = renderSpriteFullscreenHtml({ messages, visualStageOpen: true, activeVisualRaw: mixedRaw }, { threads });
  for (const view of [mixedCard, enlarged]) {
    assert.match(view, /<section class="acv-card"[^>]*data-visual-thread-id=""/);
    assert.deepEqual([...view.matchAll(/<video [^>]*src="([^"]+)"/g)].map(([, src]) =>
      new URL(src.replaceAll("&amp;", "&")).searchParams.get("threadId")), threads.map((th) => th.id));
  }

  const apiCard = renderVisualCodeFenceHtml(JSON.stringify({
    type: "media", items: [{ src: "./api/thread/file?path=out/ep03.mp4", cwd: "/workspace/demo" }],
  }), { threads });
  assert.match(apiCard, videoSrc);
  assert.match(apiCard, /data-acv-thread-id="codex:default:t-1" data-acv-file-path="\/workspace\/demo\/out\/ep03\.mp4"/);

  const fileImage = renderVisualCodeFenceHtml(JSON.stringify({
    type: "media", src: "./api/thread/file?path=cover.png", cwd: "/workspace/demo",
  }), { threads });
  assert.match(fileImage, /<img [^>]*src="[^"]*\/api\/thread\/file\?[^"]*threadId=codex%3Adefault%3At-1/);
  assert.match(fileImage, /<img [^>]*src="[^"]*&amp;mode=raw"/);

  const crossDirCard = renderVisualCodeFenceHtml(JSON.stringify({
    type: "media",
    items: [
      { kind: "video", path: "/workspace/other/out/ep03.mp4", cwd: "/workspace/demo" },
      { kind: "video", src: "./api/thread/file?path=%2Fworkspace%2Fother%2Fout%2Fep04.mp4", cwd: "/workspace/demo" },
    ],
  }), { threadId, threads });
  assert.deepEqual(
    [...crossDirCard.matchAll(/<video [^>]*src="([^"]+)"/g)].map(([, src]) =>
      new URL(src.replaceAll("&amp;", "&")).searchParams.get("threadId")),
    ["codex:default:t-2", "codex:default:t-2"],
  );

  assert.match(html, /data-sprite-say="帮我深挖移动端操作漏斗"/);
  // Sandbox iframe MUST use sandbox="allow-scripts" WITHOUT allow-same-origin!
  assert.match(html, /sandbox="allow-scripts"/);
  assert.doesNotMatch(html, /allow-same-origin/);

  const extracted = extractVisualEntriesFromState(
    [{ id: "m1", role: "sprite", text: mdInput }],
    [{ id: "codex:default:t-vid", title: "短剧成片导出", cwd: "/workspace/drama", footprints: ["cuts/final.mp4", "audio/bgm.wav"] }],
  );
  assert.equal(extracted.length, 2);
  assert.ok(parseVisualSpec(extracted[1].rawSpec));
});

test("MCP serverInfo, OAuth metadata, and Relay public routes expose RemoDeck brand icons without requiring session cookies", async (t) => {
  const icons = buildMcpServerIcons("https://relay.example.com/i/inst1");
  assert.equal(icons.length, 2);
  assert.equal(icons[0].src, "https://relay.example.com/i/inst1/icon-192.png");
  assert.equal(icons[1].src, "https://relay.example.com/i/inst1/icon.svg");
  assert.equal(isMcpPublicAssetPath("/icon-192.png"), true);
  assert.equal(isMcpPublicAssetPath("/favicon.ico"), true);
  assert.equal(isMcpPublicAssetPath("/api/threads"), false);

  const mcpSrv = createMcpDispatcher({ dataDir: os.tmpdir() });
  const initRes = await mcpSrv.handleMessage(
    { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05" } },
    { publicBaseUrl: "https://relay.example.com/i/inst1" },
  );
  assert.equal(initRes.result.serverInfo.title, "RemoDeck");
  assert.equal(initRes.result.serverInfo.icons[0].src, "https://relay.example.com/i/inst1/icon-192.png");

  const relayTmp = await mkdtemp(join(os.tmpdir(), "ac-relay-icon-"));
  const relay = await createRelayServer({ port: 0, dataDir: relayTmp, adminKey: "test-admin-key" });
  await relay.start();
  t.after(async () => {
    await relay.close();
    await rm(relayTmp, { recursive: true, force: true });
  });

  for (const path of ["/favicon.ico", "/icon.svg", "/icon-192.png", "/i/any-instance/icon-192.png", "/i/any-instance/favicon.ico"]) {
    const res = await fetch(`${relay.url}${path}`);
    assert.equal(res.status, 200, path);
    const buf = Buffer.from(await res.arrayBuffer());
    assert.ok(buf.length > 100, `${path} should return non-empty icon bytes`);
  }
});

test("AssistantService exposes live usageSummary in park snapshot when user asks about data dashboard", async (t) => {
  const tmpDir = await mkdtemp(join(os.tmpdir(), "ac-butler-usage-"));
  t.after(() => rm(tmpDir, { recursive: true, force: true }));

  let capturedPark = null;
  const assistant = new AssistantService({
    dataDir: tmpDir,
    hub: { allPendingRequests: () => [], listProvidersAndProfiles: () => ({ profiles: [] }) },
    getOverview: async () => ({ domains: [] }),
    getUsageSummary: async () => ({
      windowDays: 14,
      activeDays: 9,
      totalEvents: 4148,
      totalActionEvents: 2652,
      deviceSplit: { mobile: 2131, desktop: 2017 },
      byView: [{ view: "chat", label: "对话", dwellSec: 767921, dwellSharePct: 99.6 }],
      topActions: [{ target: "thread.open", label: "切换会话", count: 980 }],
      autoInsights: ["移动端操作占比过半"],
    }),
    llmOptions: {
      completeImpl: async ({ prompt }) => {
        capturedPark = JSON.parse(prompt).park;
        return JSON.stringify({
          spokenReply: "最近十四天一共四千一百四十八条操作，手机端占百分之五十一点四，大盘面板发你屏幕上了。",
          reply: "核心大盘如下：\n```ac-view\n{\"type\":\"metrics\",\"items\":[{\"label\":\"总事件\",\"value\":\"4,148\"}]}\n```",
          intent: "chat",
        });
      },
    },
  });

  const ans = await assistant.ask({ text: "帮我看一下最新数据大盘情况", mode: "phone", sessionId: "u-test" });
  assert.equal(capturedPark?.usageSummary?.totalEvents, 4148);
  assert.equal(capturedPark?.usageSummary?.deviceSplit?.mobilePct, 51.4);
  assert.match(ans.text, /ac-view/);
  assert.doesNotMatch(ans.spokenReply, /ac-view/);
});

test("Decoupled audio & visual streaming: early tts_chunk plays before slow tail/dispatch and visual_card arrives asynchronously after audio without blocking speech", async () => {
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

  let decodeCount = 0;
  let sourceStopCount = 0;
  const mockAudioCtx = {
    state: "running",
    sampleRate: 48000,
    destination: {},
    resume: () => Promise.resolve(),
    createMediaStreamSource: () => ({ connect: (t) => t, disconnect() {} }),
    createBiquadFilter: () => ({ type: "", frequency: { value: 0 }, Q: { value: 0 }, connect: (t) => t, disconnect() {} }),
    createScriptProcessor: () => ({ onaudioprocess: null, connect: (t) => t, disconnect() {} }),
    createGain: () => ({ gain: { value: 1 }, connect: (t) => t, disconnect() {} }),
    decodeAudioData: async () => {
      decodeCount += 1;
      return { duration: 1.5 };
    },
    createBufferSource: () => ({
      buffer: null,
      onended: null,
      connect() {},
      disconnect() {},
      start() {},
      stop() { sourceStopCount += 1; },
    }),
    close: () => Promise.resolve(),
  };
  state.voice.audioCtx = mockAudioCtx;
  const mockStream = {
    getTracks: () => [{ readyState: "live", stop() {} }],
    getAudioTracks: () => [{ label: "Speakerphone Mic", readyState: "live", stop() {} }],
  };

  const visualGate = Promise.withResolvers();
  let audioStartedBeforeVisual = false;

  const controller = createSpriteController({
    state,
    getEl: () => null,
    doc: { activeElement: null, hidden: false, getElementById: () => null, querySelectorAll: () => [] },
    fetchImpl: async (url) => {
      if (String(url).includes("voice-turn")) {
        const encoder = new TextEncoder();
        const stream = new ReadableStream({
          async start(ctrl) {
            ctrl.enqueue(encoder.encode(JSON.stringify({ type: "heard", heardText: "查大盘并画图" }) + "\n"));
            // Early tts_chunk arrives BEFORE answer!
            ctrl.enqueue(encoder.encode(JSON.stringify({
              type: "tts_chunk",
              index: 0,
              total: 0,
              early: true,
              text: "大盘累计四千一百五十六条事件。",
              tts: { audioBase64: Buffer.from("RIFFWAV").toString("base64"), mimeType: "audio/wav", provider: "kokoro" },
            }) + "\n"));
            await new Promise((r) => setTimeout(r, 25));
            audioStartedBeforeVisual = state.sprite.speaking && decodeCount === 1;
            ctrl.enqueue(encoder.encode(JSON.stringify({
              type: "answer",
              heardText: "查大盘并画图",
              answer: {
                text: "大盘核心结论如下：",
                spokenReply: "大盘累计四千一百五十六条事件。",
                visualPending: true,
                mood: "good",
              },
            }) + "\n"));
            await visualGate.promise;
            ctrl.enqueue(encoder.encode(JSON.stringify({
              type: "visual_card",
              visualMarkdown: "```ac-view\n{\"type\":\"metrics\",\"items\":[{\"label\":\"总事件\",\"value\":\"4,156\"}]}\n```",
            }) + "\n"));
            ctrl.enqueue(encoder.encode(JSON.stringify({ type: "done" }) + "\n"));
            ctrl.close();
          },
        });
        return new Response(stream, { status: 200, headers: { "content-type": "application/x-ndjson; charset=utf-8" } });
      }
      return Response.json({ ok: true, options: [] });
    },
    deps: {
      mediaDevices: { getUserMedia: async () => mockStream },
      AudioContextCtor: function MockCtx() { return mockAudioCtx; },
    },
  });

  await controller.enterSpritePhoneCall({ keepDeckView: true });
  const turnPromise = controller.sendSpritePhoneTurn({ transcriptText: "查大盘并画图" });
  await new Promise((r) => setTimeout(r, 55));

  assert.equal(audioStartedBeforeVisual, true, "首包语音必须在图表与完整回答完成前先行开播");
  assert.equal(sourceStopCount, 0, "answer 随后到达时绝不能掐断或重播正在播放的首句音频");
  const pendingMsg = state.sprite.messages.at(-1);
  assert.equal(pendingMsg?.visualPending, true, "图表未到时应显示异步加载态");

  visualGate.resolve();
  await turnPromise;

  const finalMsg = state.sprite.messages.at(-1);
  assert.equal(finalMsg?.visualPending, false);
  assert.match(finalMsg?.text || "", /ac-view/);
  assert.match(finalMsg?.text || "", /4,156/);
  await controller.hangupSpritePhoneCall();
});

test("Server HTTP /api/assistant/voice-turn flushes early tts_chunk without duplicate replay and emits async visual_card after audio", async (t) => {
  const root = await mkdtemp(join(os.tmpdir(), "ac-butler-http-"));
  const dataDir = join(root, "data");
  await mkdir(dataDir, { recursive: true });
  const seedAnalytics = new UsageAnalyticsStore({ dataDir, isEnabled: () => true });
  await seedAnalytics.recordBatch([
    { type: "action", target: "chat.send_turn", device: "mobile" },
    { type: "action", target: "chat.send_turn", device: "mobile" },
    { type: "action", target: "thread.open", device: "desktop" },
  ]);

  const env = { ...process.env, HOME: root, USERPROFILE: root, AC_MEMORY_VAULT: "", AGENT_CONTROL_DISABLE_AUTOMATIONS: "1" };
  const srv = await createAgentControlServer({
    port: 0,
    dataDir,
    env,
    requireAuth: false,
    providers: [],
    disableRelay: true,
    disableTunnel: true,
    disableUpdateCheck: true,
  });
  t.after(async () => {
    await srv.close();
    await rm(root, { recursive: true, force: true });
  });
  await srv.start();

  const synthCalls = [];
  srv.overviewService.voiceService.synthesizeSpeech = async ({ text }) => {
    synthCalls.push(text);
    return {
      audioBase64: Buffer.from("WAV:" + text).toString("base64"),
      mimeType: "audio/wav",
      provider: "kokoro",
      text,
      expectedMs: 400,
    };
  };
  srv.overviewService.assistant.llm = new AssistantLLM({
    dataDir,
    config: { enabled: true },
    completeImpl: async (input) => {
      const head = '{"spokenReply":"首句先播报结论。第二句紧接着补充细节。",';
      input.onDelta?.(head, head);
      await new Promise((r) => setTimeout(r, 95));
      const tail = '"reply":"核心大盘结论已就绪。","visualIntent":"usage_dashboard","intent":"chat","confidence":"high"}';
      input.onDelta?.(tail, head + tail);
      return head + tail;
    },
  });

  const res = await fetch(`${srv.url}/api/assistant/voice-turn`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/x-ndjson" },
    body: JSON.stringify({
      transcriptText: "帮我看一下最新数据大盘",
      callId: "http-decouple-1",
      sessionId: "http-decouple-1",
      tts: true,
    }),
  });
  assert.equal(res.status, 200);
  const events = (await res.text()).trim().split("\n").filter(Boolean).map(JSON.parse);
  const types = events.map((e) => e.type);

  const firstTtsIdx = types.indexOf("tts_chunk");
  const answerIdx = types.indexOf("answer");
  const visualIdx = types.indexOf("visual_card");
  const doneIdx = types.indexOf("done");

  assert.ok(firstTtsIdx >= 0, "必须输出 tts_chunk");
  assert.ok(firstTtsIdx < answerIdx, `首包早发语音应先于完整 answer 到达: ${types.join(" -> ")}`);
  assert.ok(visualIdx > answerIdx, `visual_card 必须在 answer 与语音之后异步送达: ${types.join(" -> ")}`);
  assert.ok(visualIdx < doneIdx, "visual_card 应在 done 前送达");

  const ttsChunks = events.filter((e) => e.type === "tts_chunk");
  assert.deepEqual(
    ttsChunks.map((e) => e.text),
    ["首句先播报结论。", "第二句紧接着补充细节。"],
    "早发分句绝不能在 answer 到达后重复下发",
  );
  assert.equal(synthCalls.length, 2, "每个分句只应调用一次 TTS 合成");

  const visualEvt = events[visualIdx];
  assert.match(visualEvt.visualMarkdown, /ac-view/);
  assert.match(visualEvt.visualMarkdown, /RemoDeck 本机实时数据大盘/);
});

test("Proactive speakerphone notices honor phoneProactiveSpeak toggle + earcon, and remodeck-visual-stage skill is registered", async () => {
  assert.ok(BUILTIN_SKILLS.includes(VISUAL_STAGE_SKILL_NAME));
  const tmpHome = await mkdtemp(join(os.tmpdir(), "ac-vis-skill-"));
  try {
    const res = await installSkill({ homeDir: tmpHome, skillName: VISUAL_STAGE_SKILL_NAME, clients: ["codex", "claude", "antigravity"] });
    assert.equal(res.results.length, 3);
    assert.ok(res.results.every((r) => r.action === "installed"));
  } finally {
    await rm(tmpHome, { recursive: true, force: true });
  }

  const earcons = [];
  let ttsCalls = 0;
  const mockAudioCtx = {
    state: "running",
    sampleRate: 48000,
    destination: {},
    resume: () => Promise.resolve(),
    createMediaStreamSource: () => ({ connect: (t) => t, disconnect() {} }),
    createBiquadFilter: () => ({ type: "", frequency: { value: 0 }, Q: { value: 0 }, connect: (t) => t, disconnect() {} }),
    createScriptProcessor: () => ({ onaudioprocess: null, connect: (t) => t, disconnect() {} }),
    createGain: () => ({ gain: { value: 1 }, connect: (t) => t, disconnect() {} }),
    decodeAudioData: async () => ({ duration: 0.2 }),
    createBufferSource: () => ({
      buffer: null,
      onended: null,
      connect() {},
      disconnect() {},
      start() { setTimeout(() => this.onended?.(), 10); },
      stop() {},
    }),
    close: () => Promise.resolve(),
  };
  const mockStream = {
    getTracks: () => [{ readyState: "live", stop() {} }],
    getAudioTracks: () => [{ label: "Mic", readyState: "live", stop() {} }],
  };
  const state = {
    boardOpen: false,
    boardViewMode: "folders",
    scopedProjectCwd: "",
    missionOverview: { domains: [] },
    missionOverviewLoading: false,
    threads: [],
    tasks: [],
    recentCompletedByThread: new Map(),
    voice: { audioCtx: mockAudioCtx },
    sprite: createInitialSpriteState(),
  };
  const controller = createSpriteController({
    state,
    getEl: () => null,
    doc: { activeElement: null, hidden: false, getElementById: () => null, querySelectorAll: () => [] },
    fetchImpl: async () => Response.json({ ok: true, options: [] }),
    deps: {
      mediaDevices: { getUserMedia: async () => mockStream },
      AudioContextCtor: function MockCtx() { return mockAudioCtx; },
      playVoiceEarcon: (kind) => earcons.push(kind),
      fetchVoiceTtsAudio: async () => {
        ttsCalls += 1;
        return { arrayBuffer: new ArrayBuffer(16), mimeType: "audio/wav" };
      },
    },
  });

  await controller.enterSpritePhoneCall({ keepDeckView: true });
  controller.handleAssistantNotice({ id: "n-1", kind: "completed", text: "短剧工坊巡检脚本已跑完" });
  await new Promise((r) => setTimeout(r, 180));
  assert.ok(earcons.includes("notice"), "主动播报开启时应先播放柔和提示音");
  assert.equal(ttsCalls, 1, "外放待机时后台任务完成应主动开口播报");

  await new Promise((r) => setTimeout(r, 40));
  state.sprite.phoneProactiveSpeak = false;
  controller.handleAssistantNotice({ id: "n-2", kind: "completed", text: "漫剧工坊分镜校验也已完成" });
  await new Promise((r) => setTimeout(r, 180));
  assert.equal(ttsCalls, 1, "切换为静默推卡后不应突然外放出声");
  assert.match(state.sprite.messages.at(-1)?.text || "", /漫剧工坊分镜校验也已完成/, "静默模式下屏幕通知卡仍正常推送");
  await controller.hangupSpritePhoneCall();
});
