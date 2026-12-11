import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { basename, dirname, resolve } from "node:path";
import { redactDynamicSecrets } from "./secret-redactor.mjs";

const FORK_CTX_START = "<!-- AC_FORK_CONTEXT_START -->";
const FORK_CTX_END = "<!-- AC_FORK_CONTEXT_END -->";
const MAX_FORK_CONTEXT_CHARS = 16000;
const FORK_STORE_VERSION = 2;
const MAX_PREFIX_TURNS_CACHE = 8;
export const HANDOFF_TOKEN_BUDGET = 800;
const DEFAULT_STRUCTURED_THRESHOLD_CHARS = 3200;
const CJK_CHAR_RE = /[\u3400-\u9fff\uf900-\ufaff\u3040-\u30ff\uac00-\ud7af]/g;

function safeForkTurnsFileName(forkId) {
  return `${createHash("sha256").update(String(forkId || "")).digest("hex").slice(0, 24)}.json`;
}

function slimUserContentPart(part) {
  if (!part || typeof part !== "object") return part;
  if (part.type === "text" && typeof part.text === "string") {
    return { ...part, text: stripForkContextPrefix(part.text) };
  }
  const urlVal = typeof part.url === "string" ? part.url : "";
  const imageUrlVal = typeof part.image_url === "string"
    ? part.image_url
    : (typeof part.image_url?.url === "string" ? part.image_url.url : "");
  const inlineData = urlVal.startsWith("data:")
    ? urlVal
    : (imageUrlVal.startsWith("data:") ? imageUrlVal : "");
  if (inlineData) {
    const existingPath = typeof part.path === "string" && part.path.trim() && !part.path.startsWith("data:")
      ? part.path.trim()
      : "";
    if (existingPath) {
      return { type: "image", path: existingPath };
    }
    const approxMb = inlineData.length > 1024
      ? `（约 ${Math.max(0.1, Math.round((inlineData.length * 0.75) / (1024 * 1024) * 10) / 10)} MB，已从分叉快照省略原图）`
      : "（已从分叉快照省略原图）";
    return { type: "image", path: `🖼 历史图片${approxMb}` };
  }
  return part;
}

function extractTurnRoleTexts(turn) {
  const users = [];
  const agents = [];
  for (const item of turn?.items || []) {
    if (!item || typeof item !== "object") continue;
    if (item.type === "userMessage") {
      const text = (item.content || [])
        .filter((part) => part?.type === "text" && typeof part.text === "string")
        .map((part) => stripForkContextPrefix(part.text).trim())
        .filter(Boolean)
        .join("\n");
      if (text) users.push(text);
    } else if (item.type === "agentMessage") {
      const text = String(item.text || "").trim();
      if (text) agents.push(text);
    }
  }
  return {
    userText: users.join("\n\n"),
    agentText: agents.join("\n\n"),
  };
}

export function stripForkContextPrefix(text = "") {
  const raw = String(text || "");
  const startIdx = raw.indexOf(FORK_CTX_START);
  const endIdx = raw.indexOf(FORK_CTX_END);
  if (startIdx === -1 || endIdx === -1 || endIdx < startIdx) return raw;
  return `${raw.slice(0, startIdx)}${raw.slice(endIdx + FORK_CTX_END.length)}`.replace(/^\s+/, "");
}

export function estimateTokens(text = "") {
  const s = String(text ?? "");
  if (!s) return 0;
  const cjk = (s.match(CJK_CHAR_RE) || []).length;
  return Math.ceil(cjk + (s.length - cjk) / 4);
}

export function truncateToTokens(text = "", maxTokens = 100) {
  const s = String(text ?? "").trim();
  const limit = Math.max(1, Math.floor(Number(maxTokens) || 1));
  if (!s || estimateTokens(s) <= limit) return s;
  const marker = " …[已压缩]";
  const markerTokens = estimateTokens(marker);
  if (limit <= markerTokens + 2) {
    let lo = 0;
    let hi = s.length;
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      if (estimateTokens(s.slice(0, mid)) <= limit) lo = mid;
      else hi = mid - 1;
    }
    return s.slice(0, lo).trimEnd();
  }
  let lo = 0;
  let hi = s.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (estimateTokens(s.slice(0, mid)) + markerTokens <= limit) lo = mid;
    else hi = mid - 1;
  }
  return `${s.slice(0, lo).trimEnd()}${marker}`;
}

function handoffPartsTokens(p) {
  return (
    estimateTokens(p.title)
    + estimateTokens(p.cwd)
    + estimateTokens(p.sourceAgent)
    + estimateTokens(p.summary)
    + p.keyDecisions.reduce((n, x) => n + estimateTokens(x) + 2, 0)
    + p.activeFiles.reduce((n, x) => n + estimateTokens(x) + 2, 0)
    + p.pendingTasks.reduce((n, x) => n + estimateTokens(x) + 2, 0)
    + estimateTokens(p.latestExcerpt)
    + 24
  );
}

function cleanSanitizedList(items = [], maxItems = 8, eachTokens = 60) {
  const out = [];
  const seen = new Set();
  for (const raw of Array.isArray(items) ? items : []) {
    const text = redactDynamicSecrets(String(raw ?? "").replace(/\s+/g, " ").trim(), { redactPasswords: true }).sanitized;
    if (!text || seen.has(text)) continue;
    seen.add(text);
    out.push(truncateToTokens(text, eachTokens));
    if (out.length >= maxItems) break;
  }
  return out;
}

export function compactHandoff(input = {}, budget = HANDOFF_TOKEN_BUDGET) {
  const safeBudget = Math.max(120, Math.floor(Number(budget) || HANDOFF_TOKEN_BUDGET));
  const cleanStr = (val, maxT) => truncateToTokens(
    redactDynamicSecrets(String(val ?? "").replace(/\s+/g, " ").trim(), { redactPasswords: true }).sanitized,
    maxT,
  );
  const p = {
    title: cleanStr(input.title || "", 40),
    cwd: cleanStr(input.cwd || "", 40),
    sourceAgent: cleanStr(input.sourceAgent || "", 20),
    summary: redactDynamicSecrets(String(input.summary ?? "").replace(/\s+/g, " ").trim(), { redactPasswords: true }).sanitized,
    keyDecisions: cleanSanitizedList(input.keyDecisions, 8, 55),
    activeFiles: cleanSanitizedList(input.activeFiles, 12, 30),
    pendingTasks: cleanSanitizedList(input.pendingTasks, 8, 55),
    latestExcerpt: redactDynamicSecrets(String(input.latestExcerpt ?? "").trim(), { redactPasswords: true }).sanitized,
  };

  if (handoffPartsTokens(p) <= safeBudget) {
    return { ...p, tokenEstimate: handoffPartsTokens(p) };
  }

  // 1. Sacrifice raw latestExcerpt first
  if (p.latestExcerpt) {
    const withoutExcerpt = handoffPartsTokens({ ...p, latestExcerpt: "" });
    const room = safeBudget - withoutExcerpt;
    p.latestExcerpt = room > 50 ? truncateToTokens(p.latestExcerpt, room) : "";
    if (handoffPartsTokens(p) <= safeBudget) {
      return { ...p, tokenEstimate: handoffPartsTokens(p) };
    }
  }

  // 2. Shrink list items then pop tail items to protect summary budget
  const nonSummaryBudget = Math.floor(safeBudget * 0.62);
  const tokensWithoutSummary = () => handoffPartsTokens({ ...p, summary: "" });
  for (const each of [35, 22, 14]) {
    if (tokensWithoutSummary() <= nonSummaryBudget) break;
    p.keyDecisions = p.keyDecisions.map((x) => truncateToTokens(x, each));
    p.pendingTasks = p.pendingTasks.map((x) => truncateToTokens(x, each));
  }
  while (tokensWithoutSummary() > nonSummaryBudget) {
    if (p.keyDecisions.length > 3) p.keyDecisions.pop();
    else if (p.pendingTasks.length > 3) p.pendingTasks.pop();
    else if (p.activeFiles.length > 4) p.activeFiles.pop();
    else break;
  }

  // 3. Fit summary into remaining budget
  const summaryRoom = Math.max(24, safeBudget - tokensWithoutSummary());
  p.summary = truncateToTokens(p.summary, summaryRoom);

  // 4. Hard guarantee <= safeBudget
  while (handoffPartsTokens(p) > safeBudget) {
    if (p.latestExcerpt) {
      p.latestExcerpt = "";
    } else if (p.activeFiles.length > 0) {
      p.activeFiles.pop();
    } else if (p.pendingTasks.length > 0) {
      p.pendingTasks.pop();
    } else if (p.keyDecisions.length > 0) {
      p.keyDecisions.pop();
    } else if (p.summary) {
      const room = Math.max(0, safeBudget - tokensWithoutSummary());
      p.summary = room > 0 ? truncateToTokens(p.summary, room) : "";
      if (!p.summary && handoffPartsTokens(p) > safeBudget) {
        if (p.cwd.length > 10) p.cwd = truncateToTokens(p.cwd, Math.floor(safeBudget * 0.25));
        else if (p.title.length > 10) p.title = truncateToTokens(p.title, Math.floor(safeBudget * 0.35));
        else break;
      } else {
        break;
      }
    } else if (p.cwd.length > 10) {
      p.cwd = truncateToTokens(p.cwd, Math.floor(safeBudget * 0.25));
    } else if (p.title.length > 10) {
      p.title = truncateToTokens(p.title, Math.floor(safeBudget * 0.35));
    } else {
      break;
    }
  }

  return { ...p, tokenEstimate: handoffPartsTokens(p) };
}

function collectTurnArtifacts(turns = []) {
  const activeFiles = [];
  const decisions = [];
  const pending = [];
  const filePathRe = /(?:file:\/\/)?((?:[A-Za-z0-9_.-]+\/)*[A-Za-z0-9_.-]+\.(?:mjs|js|ts|tsx|jsx|json|md|py|rs|go|css|html|yml|yaml|sh|sql))/g;

  for (const turn of Array.isArray(turns) ? turns : []) {
    for (const item of turn?.items || []) {
      if (!item || typeof item !== "object") continue;
      if (item.type === "fileChange") {
        if (item.path) activeFiles.push(String(item.path));
        for (const ch of item.changes || []) {
          if (ch?.path) activeFiles.push(String(ch.path));
        }
      } else if (item.type === "mcpToolCall" && item.arguments && typeof item.arguments === "object") {
        if (typeof item.arguments.path === "string") activeFiles.push(item.arguments.path);
      } else if (item.type === "agentMessage" && typeof item.text === "string") {
        for (const match of item.text.matchAll(filePathRe)) {
          if (match[1] && !match[1].startsWith("http")) activeFiles.push(match[1]);
        }
        for (const rawLine of item.text.split(/\r?\n/)) {
          const line = rawLine.trim();
          if (!line) continue;
          if (/^-\s*\[\s\]\s+/.test(line) || /^(?:TODO|下一步|待办|后续)[:：]/i.test(line)) {
            pending.push(line.replace(/^-\s*\[\s\]\s+/, ""));
          } else if (/^(?:[-*]|\d+\.)\s+/.test(line) || /^(?:结论|决定|方案|已修改|已修复|已完成)[:：]/.test(line)) {
            decisions.push(line.replace(/^(?:[-*]|\d+\.)\s+/, ""));
          }
        }
      }
    }
  }
  return { activeFiles, decisions, pending };
}

export function extractStructuredHandoffFromTurns(
  turns = [],
  { title = "", cwd = "", sourceAgent = "", task = null, taskLogs = [], budget = HANDOFF_TOKEN_BUDGET } = {},
) {
  const list = Array.isArray(turns) ? turns : [];
  const roleTurns = list.map((t) => extractTurnRoleTexts(t)).filter((x) => x.userText || x.agentText);
  const firstUser = roleTurns[0]?.userText || "";
  const lastTurn = roleTurns[roleTurns.length - 1] || { userText: "", agentText: "" };
  const { activeFiles, decisions, pending } = collectTurnArtifacts(list);

  const summaryParts = [];
  if (task?.goal) summaryParts.push(`任务目标：${task.goal}`);
  if (firstUser) summaryParts.push(`初始需求：${firstUser.slice(0, 320)}`);
  if (lastTurn.agentText) summaryParts.push(`最新进展：${lastTurn.agentText.slice(0, 420)}`);
  else if (roleTurns.length > 1 && lastTurn.userText) summaryParts.push(`最近指令：${lastTurn.userText.slice(0, 260)}`);

  const keyDecisions = [
    ...(Array.isArray(task?.criteria) ? task.criteria.map((c) => `验收：${c}`) : []),
    ...decisions.slice(-6),
  ];
  const pendingTasks = [
    ...pending.slice(-5),
    ...(Array.isArray(taskLogs) ? taskLogs.slice(-4).map((l) => String(l?.text || "").trim()).filter(Boolean) : []),
  ];

  const excerptParts = [];
  if (lastTurn.userText) excerptParts.push(`用户：${lastTurn.userText}`);
  if (lastTurn.agentText) excerptParts.push(`助手：${lastTurn.agentText}`);

  return compactHandoff({
    title: task?.title || title || firstUser.slice(0, 60) || "跨会话交接",
    cwd: task?.cwd || cwd || "",
    sourceAgent,
    summary: summaryParts.join("；") || "延续已有任务推进。",
    keyDecisions,
    activeFiles,
    pendingTasks,
    latestExcerpt: excerptParts.join("\n"),
  }, budget);
}

export function formatStructuredHandoffMarkdown(pkg = {}) {
  const lines = ["[跨 Agent 结构化交接摘要（已压缩）]"];
  if (pkg.title) lines.push(`- 任务：${pkg.title}`);
  if (pkg.sourceAgent) lines.push(`- 来源：${pkg.sourceAgent}`);
  if (pkg.cwd) lines.push(`- 目录：${pkg.cwd}`);
  if (pkg.summary) lines.push(`- 摘要：${pkg.summary}`);
  if (Array.isArray(pkg.keyDecisions) && pkg.keyDecisions.length) {
    lines.push("- 关键决定与进展：");
    for (const d of pkg.keyDecisions) lines.push(`  - ${d}`);
  }
  if (Array.isArray(pkg.activeFiles) && pkg.activeFiles.length) {
    lines.push(`- 相关文件：${pkg.activeFiles.join("、")}`);
  }
  if (Array.isArray(pkg.pendingTasks) && pkg.pendingTasks.length) {
    lines.push("- 待继续事项：");
    for (const item of pkg.pendingTasks) lines.push(`  - ${item}`);
  }
  if (pkg.latestExcerpt) {
    lines.push(`- 最近一轮摘录：\n${pkg.latestExcerpt}`);
  }
  return lines.join("\n");
}

export function buildForkContextPrompt(turns = [], userText = "", options = {}) {
  const list = Array.isArray(turns) ? turns : [];
  const cleanUserText = String(userText || "").trim();
  const mode = String(options?.mode || "").trim();
  const crossProvider = Boolean(options?.crossProvider);
  const threshold = Number(options?.compactThresholdChars) || DEFAULT_STRUCTURED_THRESHOLD_CHARS;

  let totalRawChars = 0;
  for (const t of list) {
    const { userText: u, agentText: a } = extractTurnRoleTexts(t);
    totalRawChars += u.length + a.length;
  }

  const useStructured = mode === "structured"
    || (mode !== "raw" && (crossProvider || totalRawChars > threshold));

  if (useStructured && list.length > 0) {
    const pkg = extractStructuredHandoffFromTurns(list, {
      title: options?.title || "",
      cwd: options?.cwd || "",
      sourceAgent: options?.sourceAgent || "",
      task: options?.task || null,
      taskLogs: options?.taskLogs || [],
      budget: options?.budgetTokens || HANDOFF_TOKEN_BUDGET,
    });
    const body = formatStructuredHandoffMarkdown(pkg);
    return [
      FORK_CTX_START,
      body,
      FORK_CTX_END,
      cleanUserText,
    ].filter(Boolean).join("\n");
  }

  const blocks = [];
  let usedChars = 0;
  // Prefer keeping the most recent turns within the character budget.
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const { userText: u, agentText: a } = extractTurnRoleTexts(list[i]);
    const parts = [];
    if (u) parts.push(`用户：${u}`);
    if (a) parts.push(`助手：${a}`);
    if (!parts.length) continue;
    const block = parts.join("\n\n");
    if (usedChars + block.length > MAX_FORK_CONTEXT_CHARS && blocks.length > 0) break;
    blocks.unshift(block.slice(-MAX_FORK_CONTEXT_CHARS));
    usedChars += block.length;
  }
  if (!blocks.length) return cleanUserText;
  return [
    FORK_CTX_START,
    "[以下是从原会话分叉保留的历史对话记录，请以此作为上下文继续完成用户的新请求]",
    "",
    blocks.join("\n\n---\n\n"),
    FORK_CTX_END,
    cleanUserText,
  ].filter(Boolean).join("\n");
}

function slimTurnForFork(turn, index) {
  const items = [];
  for (const item of turn?.items || []) {
    if (!item || typeof item !== "object") continue;
    if (item.type === "userMessage" || item.type === "agentMessage") {
      if (item.type === "userMessage" && Array.isArray(item.content)) {
        items.push({
          ...item,
          content: item.content.map(slimUserContentPart),
        });
      } else {
        items.push(item);
      }
    } else if (item.type === "fileChange") {
      const changes = Array.isArray(item.changes)
        ? item.changes.map((ch) => (ch?.path ? { path: String(ch.path) } : null)).filter(Boolean)
        : [];
      if (item.path || changes.length) {
        items.push({
          type: "fileChange",
          ...(item.path ? { path: String(item.path) } : {}),
          ...(changes.length ? { changes } : {}),
        });
      }
    } else if (item.type === "mcpToolCall" && item.arguments && typeof item.arguments === "object" && typeof item.arguments.path === "string") {
      items.push({
        type: "mcpToolCall",
        arguments: { path: item.arguments.path },
      });
    }
  }
  return {
    id: String(turn?.id || `fork-turn-${index + 1}`),
    status: turn?.status || "completed",
    startedAt: turn?.startedAt || 0,
    ...(turn?.model ? { model: turn.model } : {}),
    ...(turn?.effort ? { effort: turn.effort } : {}),
    items,
  };
}

export class ForkStore {
  #filePath;
  #turnsDir;
  #entries = new Map();
  #byMaterialized = new Map();
  #turnsCache = new Map();
  #writes = Promise.resolve();

  constructor({ filePath = "" } = {}) {
    this.#filePath = filePath;
    this.#turnsDir = filePath
      ? resolve(dirname(filePath), `${basename(filePath, ".json")}-turns`)
      : "";
  }

  #setCachedTurns(forkId, turns) {
    if (this.#turnsCache.has(forkId)) {
      this.#turnsCache.delete(forkId);
    } else if (this.#turnsDir && this.#turnsCache.size >= MAX_PREFIX_TURNS_CACHE) {
      const oldestKey = this.#turnsCache.keys().next().value;
      if (oldestKey !== undefined) this.#turnsCache.delete(oldestKey);
    }
    this.#turnsCache.set(forkId, turns);
  }

  #stripIndexEntry(entry, fallbackTurnCount = 0) {
    const { prefixTurns: _drop, ...meta } = entry || {};
    return {
      ...meta,
      turnCount: Number(entry?.turnCount ?? fallbackTurnCount) || 0,
    };
  }

  #enqueueWrite(taskFn) {
    const next = this.#writes.catch(() => {}).then(taskFn);
    this.#writes = next.catch(() => {});
    return next;
  }

  #writeTurnsFile(forkId, prefixTurns) {
    const cleanTurns = Array.isArray(prefixTurns) ? prefixTurns : [];
    this.#setCachedTurns(forkId, cleanTurns);
    if (!this.#turnsDir) return Promise.resolve();
    const targetPath = resolve(this.#turnsDir, safeForkTurnsFileName(forkId));
    const payload = JSON.stringify({ version: FORK_STORE_VERSION, id: forkId, turns: cleanTurns });
    return this.#enqueueWrite(async () => {
      await mkdir(this.#turnsDir, { recursive: true, mode: 0o700 });
      const tmp = `${targetPath}.tmp-${process.pid}-${Date.now()}`;
      await writeFile(tmp, payload, { mode: 0o600 });
      await rename(tmp, targetPath);
    });
  }

  async load() {
    if (!this.#filePath) return;
    try {
      const saved = JSON.parse(await readFile(this.#filePath, "utf8"));
      this.#entries.clear();
      this.#byMaterialized.clear();
      this.#turnsCache.clear();
      let needsMigration = Number(saved?.version) < FORK_STORE_VERSION;
      for (const rawEntry of saved?.forks || []) {
        if (!rawEntry?.id) continue;
        if (Array.isArray(rawEntry.prefixTurns)) {
          needsMigration = true;
          const slimmed = rawEntry.prefixTurns.map(slimTurnForFork);
          await this.#writeTurnsFile(rawEntry.id, slimmed);
          this.#entries.set(rawEntry.id, this.#stripIndexEntry(rawEntry, slimmed.length));
        } else {
          this.#entries.set(rawEntry.id, this.#stripIndexEntry(rawEntry, rawEntry.turnCount || 0));
        }
        if (rawEntry.materializedThreadId) {
          this.#byMaterialized.set(rawEntry.materializedThreadId, rawEntry.id);
        }
      }
      if (needsMigration) {
        await this.#persist();
      }
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }

  #persist() {
    if (!this.#filePath) return Promise.resolve();
    const forks = [...this.#entries.values()].map((entry) => this.#stripIndexEntry(entry));
    const payload = JSON.stringify({ version: FORK_STORE_VERSION, forks }, null, 2);
    return this.#enqueueWrite(async () => {
      await mkdir(dirname(this.#filePath), { recursive: true });
      const tmp = `${this.#filePath}.tmp`;
      await writeFile(tmp, payload, { mode: 0o600 });
      await rename(tmp, this.#filePath);
    });
  }

  get(id) {
    return this.#entries.get(id) || null;
  }

  getByMaterialized(threadId) {
    const forkId = this.#byMaterialized.get(threadId);
    return forkId ? (this.#entries.get(forkId) || null) : null;
  }

  async getPrefixTurns(forkId) {
    const entry = this.#entries.get(forkId);
    if (!entry) return [];
    if (this.#turnsCache.has(forkId)) {
      const cached = this.#turnsCache.get(forkId);
      this.#setCachedTurns(forkId, cached);
      return cached;
    }
    if (!this.#turnsDir) return [];
    const filePath = resolve(this.#turnsDir, safeForkTurnsFileName(forkId));
    try {
      const parsed = JSON.parse(await readFile(filePath, "utf8"));
      const turns = Array.isArray(parsed)
        ? parsed
        : (Array.isArray(parsed?.turns) ? parsed.turns : []);
      this.#setCachedTurns(forkId, turns);
      return turns;
    } catch {
      return [];
    }
  }

  async getPrefixTurnsByMaterialized(threadId) {
    const entry = this.getByMaterialized(threadId);
    return entry ? this.getPrefixTurns(entry.id) : [];
  }

  listPending() {
    return [...this.#entries.values()].filter((entry) => !entry.materializedThreadId);
  }

  async create({
    provider,
    profileId,
    profileLabel = "",
    cwd = "",
    name = "",
    model = "",
    reasoningEffort = "",
    permissionMode = "workspace",
    forkedFrom = null,
    turns = [],
  }) {
    const rawId = `fork-${Date.now()}-${randomUUID().slice(0, 8)}`;
    const id = `${provider}:${profileId}:${rawId}`;
    const nowSec = Math.floor(Date.now() / 1000);
    const prefixTurns = (Array.isArray(turns) ? turns : []).map(slimTurnForFork);
    const entry = {
      id,
      rawId,
      provider,
      profileId,
      profileLabel,
      cwd,
      name: String(name || "分叉会话"),
      title: String(name || "分叉会话"),
      preview: prefixTurns[0] ? extractTurnRoleTexts(prefixTurns[0]).userText.slice(0, 120) : "",
      model,
      reasoningEffort,
      permissionMode,
      createdAt: nowSec,
      updatedAt: nowSec,
      archived: false,
      forkedFrom,
      turnCount: prefixTurns.length,
      materializedThreadId: "",
      isForkDraft: true,
    };
    this.#entries.set(id, entry);
    await this.#writeTurnsFile(id, prefixTurns);
    await this.#persist();
    return entry;
  }

  async markMaterialized(forkId, realThreadId) {
    const entry = this.#entries.get(forkId);
    if (!entry) return null;
    entry.materializedThreadId = realThreadId;
    entry.isForkDraft = false;
    this.#byMaterialized.set(realThreadId, forkId);
    await this.#persist();
    return entry;
  }

  async rename(id, name) {
    const entry = this.#entries.get(id);
    if (!entry) return null;
    entry.name = String(name || "").trim() || entry.name;
    entry.title = entry.name;
    entry.updatedAt = Math.floor(Date.now() / 1000);
    await this.#persist();
    return entry;
  }

  async archive(id, archived = true) {
    const entry = this.#entries.get(id);
    if (!entry) return null;
    entry.archived = Boolean(archived);
    entry.updatedAt = Math.floor(Date.now() / 1000);
    await this.#persist();
    return entry;
  }

  async flush() {
    await this.#writes;
  }
}
