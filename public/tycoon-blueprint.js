export function selectAssistantSignalBadge(topic = {}, locale = "zh-CN") {
  const signals = topic.assistantSignals;
  const type = signals?.top;
  if (type === "alert") return { type, text: "!", inferred: false };
  if (type === "harvest") return { type, text: `$${Number(signals.counts?.harvest) || 1}`, inferred: false };
  if (type === "ruin") return { type, text: `🚧${signals.ruinDays ?? 0}${locale.startsWith("zh") ? "天" : "d"}`, inferred: false };
  if (topic.harvestInferred && !(signals?.cards || []).some((card) => card.type === "harvest")) {
    return { type: "harvest", text: locale.startsWith("zh") ? "$准收菜" : "$Soon", inferred: true };
  }
  return null;
}

export const ROOM_BLUEPRINTS = Object.freeze({
  "indie-lab": {
    id: "indie-lab",
    hotkey: "2",
    title: "软件产品研发室",
    shortTitle: "软件研发室",
    x: -12.5,
    z: -8.6,
    w: 21.5,
    d: 13.6,
    maxSlots: 6,
    colorHex: 0x38bdf8,
    accentCss: "#38bdf8",
    camZoom: 1.25,
  },
  "drama-studio": {
    id: "drama-studio",
    hotkey: "3",
    title: "内容与创作工坊",
    shortTitle: "内容工坊",
    x: 11.5,
    z: -8.6,
    w: 17.5,
    d: 13.6,
    maxSlots: 6,
    colorHex: 0xa855f7,
    accentCss: "#a855f7",
    camZoom: 1.35,
  },
  "global-pub": {
    id: "global-pub",
    hotkey: "4",
    title: "发布与增长部",
    shortTitle: "发布增长部",
    x: -14.2,
    z: 8.8,
    w: 16.5,
    d: 12.6,
    maxSlots: 4,
    colorHex: 0xf59e0b,
    accentCss: "#f59e0b",
    camZoom: 1.32,
  },
  "bounty-guild": {
    id: "bounty-guild",
    hotkey: "5",
    title: "专项与运维所",
    shortTitle: "专项运维所",
    x: 3.2,
    z: 8.8,
    w: 15.6,
    d: 12.6,
    maxSlots: 4,
    colorHex: 0x10b981,
    accentCss: "#10b981",
    camZoom: 1.28,
  },
  incubator: {
    id: "incubator",
    hotkey: "6",
    title: "灵感孵化温室",
    shortTitle: "灵感孵化室",
    x: 16.6,
    z: 8.8,
    w: 8.6,
    d: 12.6,
    colorHex: 0xfbbf24,
    accentCss: "#fbbf24",
    camZoom: 1.48,
  },
});

export const LANDMARK_BADGE_LABELS = Object.freeze({
  comic: "图文创意塔",
  radar: "总控塔",
  obelisk: "晶体方尖碑",
  lighthouse: "导航灯塔",
  gears: "齿轮工坊",
  cinema: "影音制片棚",
  youtube: "媒体发布塔",
  shield: "安全护盾塔",
  phone: "移动终端站",
  cat: "知识书阁",
  cottage: "创意工坊屋",
  bullchart: "数据洞察台",
  tower: "产线工坊",
});

export function computeStudioProgression(overview) {
  const domains = Array.isArray(overview?.domains) ? overview.domains : [];
  const flatTopics = domains.flatMap((d) => d.topics || []);
  let totalPoints = 0;
  for (const tp of flatTopics) {
    const st = Number(tp.pipeline?.stageIndex) || 1;
    const activeCnt = Number(tp.primaryActiveCount ?? tp.activeThreads?.length ?? 0);
    totalPoints += st * 28 + Math.min(activeCnt, 30) * 3 + (tp.pipeline?.readyToHarvest ? 35 : 0);
  }
  const level = Math.max(1, Math.floor(totalPoints / 120) + 1);
  const xpInLevel = totalPoints % 120;
  const xpPercent = Math.min(100, Math.round((xpInLevel / 120) * 100));
  return { level, xpPercent, totalPoints };
}

export function partitionRoomTopicsForSlots(topics = [], maxSlots = 6) {
  const list = Array.isArray(topics) ? topics : [];
  const cap = Math.max(2, Number(maxSlots) || 6);
  if (list.length <= cap) {
    return { standalone: list, overflow: [] };
  }
  const keepCount = Math.max(1, cap - 1);
  const scored = list.map((tp, idx) => {
    const pending = Number(tp?.pendingCount) || 0;
    const live = Number(tp?.liveCount) || 0;
    const activeCnt = Number(tp?.primaryActiveCount ?? tp?.activeThreads?.length ?? 0);
    const score = (pending > 0 ? 10000 : 0)
      + (live > 0 ? 5000 : 0)
      + (tp?.isBossPinned ? 2500 : 0)
      + (tp?.pinned ? 1200 : 0)
      + (activeCnt > 0 ? 400 : 0);
    return {
      idx,
      score,
      latestUpdatedAt: Number(tp?.latestUpdatedAt) || 0,
    };
  });
  scored.sort((a, b) => (
    (b.score - a.score)
    || (b.latestUpdatedAt - a.latestUpdatedAt)
    || (a.idx - b.idx)
  ));
  const keepIdxSet = new Set(scored.slice(0, keepCount).map((item) => item.idx));
  const standalone = [];
  const overflow = [];
  list.forEach((tp, idx) => {
    if (keepIdxSet.has(idx)) standalone.push(tp);
    else overflow.push(tp);
  });
  return { standalone, overflow };
}

const TYCOON_VIS_PREFS_KEY = "ac-tycoon-vis-prefs";
const DEFAULT_VIS_PREFS = Object.freeze({
  perspective: false,
  tiltShift: false,
  bloom: true,
});

export function readTycoonVisualPrefs() {
  try {
    if (typeof localStorage === "undefined") return { ...DEFAULT_VIS_PREFS };
    const raw = localStorage.getItem(TYCOON_VIS_PREFS_KEY);
    if (!raw) return { ...DEFAULT_VIS_PREFS };
    const parsed = JSON.parse(raw);
    return {
      perspective: Boolean(parsed?.perspective),
      tiltShift: Boolean(parsed?.tiltShift),
      bloom: parsed?.bloom !== false,
    };
  } catch {
    return { ...DEFAULT_VIS_PREFS };
  }
}

export function writeTycoonVisualPrefs(patch = {}) {
  const next = { ...readTycoonVisualPrefs(), ...patch };
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.setItem(TYCOON_VIS_PREFS_KEY, JSON.stringify(next));
    }
  } catch {}
  return next;
}
