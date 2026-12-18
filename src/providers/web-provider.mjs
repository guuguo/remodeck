import { randomBytes, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { formatCompositeThreadId, registerDynamicProvider } from "../composite-id.mjs";
import { defaultDataDir } from "../instance-identity.mjs";
import { normalizePermissionMode } from "../permissions.mjs";
import { buildProjectOverview, listWorkspaceFiles, readWorkspaceFile, searchWorkspaceCode } from "../readonly-workspace.mjs";
import { middleTruncate, redactDynamicSecretsText } from "../secret-redactor.mjs";
import { cleanPreviewText, displayThreadTitle } from "../thread-display.mjs";

registerDynamicProvider("web", { label: "网页 AI", short: "Web" });

export const WEB_SITE_PROFILES = Object.freeze([
  Object.freeze({
    id: "gemini",
    label: "Gemini 网页版",
    host: "gemini.google.com",
    url: "https://gemini.google.com/app",
    modelId: "gemini-web",
    modelName: "Gemini Web（网页额度）",
  }),
  Object.freeze({
    id: "aistudio",
    label: "Google AI Studio",
    host: "aistudio.google.com",
    url: "https://aistudio.google.com/prompts/new_chat",
    modelId: "aistudio-web",
    modelName: "AI Studio Web（免费超大上下文）",
  }),
  Object.freeze({
    id: "chatgpt",
    label: "ChatGPT 网页版",
    host: "chatgpt.com",
    url: "https://chatgpt.com/",
    modelId: "chatgpt-web",
    modelName: "ChatGPT Web（网页额度）",
  }),
]);

const WEB_SITE_MAP = new Map(WEB_SITE_PROFILES.map((s) => [s.id, s]));
const ALLOWED_WEB_TOOLS = new Set(["list_files", "read_file", "search_code", "memory_read"]);

const WEB_READ_PROTOCOL_PROMPT = [
  "[RemoDeck 本地只读上下文工具协议]",
  "当你需要主动查看本地项目文件、搜索代码或读取记忆库以确认事实后再回答时，请单独输出一个如下格式的代码块（每次只调用一个工具，不要编造文件行号）：",
  "```remodeck-tool",
  '{"tool":"read_file","args":{"path":"相对路径","startLine":1,"endLine":160}}',
  "```",
  "可用只读工具：",
  '- list_files: {"dir":".","glob":"*.mjs"}',
  '- read_file: {"path":"src/app.mjs","startLine":1,"endLine":160}',
  '- search_code: {"query":"关键词","dir":"."}',
  '- memory_read: {"query":"关键词"}',
  "当你已掌握足够信息、或只需直接给用户最终结论/方案时，请不要输出 remodeck-tool 代码块，直接用自然语言回复即可。",
].join("\n");

const WEB_VISUAL_STAGE_PROMPT = [
  "[RemoDeck ac-view 统一视觉展台协议]",
  "RemoDeck 前端原生支持 `ac-view` 高级可视化卡片渲染（自动同步至总管「展台」）。当回复包含指标、对比表、结构化结论、音视频/图片预览或关联代码文件时，请用 ` ```ac-view ` 标准 JSON 代码块替代纯文本文件列表罗列：",
  '- `metrics`：{ "type": "metrics", "items": [{ "label": "核心指标", "value": "42", "unit": "项", "tone": "good" }] }',
  '- `chart`：{ "type": "chart", "chartType": "hbar", "heading": "排行对比", "items": [{ "label": "模块A", "value": 18 }] }',
  '- `table`：{ "type": "table", "heading": "结构化清单", "columns": ["模块", "结论"], "rows": [["A", "已通过"]] }',
  '- `media`：{ "type": "media", "items": [{ "path": "相对路径.mp4", "title": "产物预览" }] }',
  '- `files`：{ "type": "files", "heading": "关键文件", "items": [{ "path": "src/app.mjs#L12", "badge": "定位", "tone": "accent" }] }',
  '支持通过 { "title": "看板标题", "subtitle": "副标题", "blocks": [...] } 组合复合看板（严禁 JSON 注释或尾逗号）。',
].join("\n");

export function parseWebToolCall(text = "") {
  const raw = String(text ?? "");
  if (!raw) return null;
  const regex = /```remodeck-tool\s*([\s\S]*?)```/gi;
  for (const match of raw.matchAll(regex)) {
    const body = String(match[1] || "").trim();
    if (!body) continue;
    try {
      const parsed = JSON.parse(body);
      const tool = String(parsed?.tool || "").trim();
      if (!ALLOWED_WEB_TOOLS.has(tool)) continue;
      let args;
      if (parsed?.args && typeof parsed.args === "object" && !Array.isArray(parsed.args)) {
        args = parsed.args;
      } else {
        const { tool: _dropTool, ...restArgs } = parsed;
        args = restArgs;
      }
      return { tool, args, rawBlock: match[0] };
    } catch {
      continue;
    }
  }
  return null;
}

function stripInjectedMemoryFooter(text = "") {
  return String(text).replace(/\n+\s*---\s*\n+\[共享记忆\][\s\S]*$/, "").trim();
}

function extractInlineFileReferences(text = "", cwd = "") {
  const cleanText = String(text || "");
  if (!cleanText || !cwd) return [];
  const root = resolve(cwd);
  const refs = new Set();

  // 1. @relative/path mentions (must not match email addresses)
  const atRe = /(?:^|[\s(（【[])@([A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)+|(?:[A-Za-z0-9_.-]+\.[A-Za-z0-9]{1,10}))(?=$|[\s,.;:!?）\]】])/g;
  for (const m of cleanText.matchAll(atRe)) {
    if (m[1]) refs.add(m[1].replace(/^\.\//, ""));
  }

  // 2. Markdown links like [name](file:///abs/path) or [name](/abs/path) inside cwd
  const linkRe = /\[[^\]]+\]\((file:\/\/[^)\s]+|\/[^)\s]+)\)/g;
  for (const m of cleanText.matchAll(linkRe)) {
    let target = String(m[1] || "").trim();
    if (!target) continue;
    if (target.startsWith("file://")) {
      try {
        target = decodeURIComponent(new URL(target).pathname);
      } catch {
        continue;
      }
    }
    if (isAbsolute(target)) {
      const rel = relative(root, resolve(target));
      if (rel && !rel.startsWith("..") && !rel.startsWith(sep)) {
        refs.add(rel.replace(/\\/g, "/"));
      }
    }
  }

  return [...refs].slice(0, 6);
}

function friendlyWebErrorMessage(err) {
  const code = String(err?.code || "");
  if (code === "captcha_required") {
    return "网页端出现人机验证（CAPTCHA / Cloudflare），已立即暂停。请在浏览器中手动完成验证后重试。";
  }
  if (code === "login_required") {
    return "网页端登录态已失效，请在 Chrome 中打开对应网页完成登录后重试。";
  }
  if (code === "rate_limited") {
    return "网页端触发频率或额度限制，请稍后再试或切换其他站点 / 本地 Agent。";
  }
  if (code === "bridge_disconnected") {
    return "Chrome 网页桥接未连接，请确认浏览器已打开且扩展已配对。";
  }
  return redactDynamicSecretsText(err?.message || "网页 AI 执行失败", { redactPasswords: true });
}

const MCP_COLLAB_THREAD_IDLE_SEC = 2 * 3600;
const MCP_COLLAB_TURN_IDLE_SEC = 25 * 60;
const MCP_COLLAB_MAX_TOOL_ITEMS = 60;
const PREVIEWABLE_REL_EXT_RE = /\.(?:png|jpe?g|webp|gif|md|mdx|txt|log|json|jsonl|ya?ml|toml|xml|svg|html?|css|scss|mjs|cjs|js|jsx|tsx?|py|sh|zsh|sql|csv|tsv|mp4|webm|mov|mp3|wav|m4a|ogg|pdf|go|rs|java|kt|swift|vue|svelte)(?:$|[?#])/i;

function resolveCollabProfileId(clientName = "", explicitProfileId = "") {
  const explicit = String(explicitProfileId || "").trim().toLowerCase();
  if (explicit && WEB_SITE_MAP.has(explicit)) return explicit;
  const lower = String(clientName || "").toLowerCase();
  if (/chatgpt|openai/.test(lower)) return "chatgpt";
  if (/aistudio|ai\s*studio/.test(lower)) return "aistudio";
  return "gemini";
}

function normalizeWorkspaceRelRef(cwd, rawRef = "") {
  const root = resolve(String(cwd || ""));
  const trimmed = String(rawRef || "").trim();
  if (!root || !trimmed) return null;
  let anchor = "";
  let pathPart = trimmed;
  const hashMatch = pathPart.match(/(#L\d+(?:-L?\d+)?)$/i);
  if (hashMatch) {
    anchor = hashMatch[1];
    pathPart = pathPart.slice(0, hashMatch.index);
  } else {
    const colonMatch = pathPart.match(/:(\d+)(?::\d+)?$/);
    if (colonMatch) {
      anchor = `#L${colonMatch[1]}`;
      pathPart = pathPart.slice(0, colonMatch.index);
    }
  }
  if (pathPart.startsWith("file://")) {
    try {
      pathPart = decodeURIComponent(new URL(pathPart).pathname || "");
    } catch {
      return null;
    }
  }
  const abs = isAbsolute(pathPart) ? resolve(pathPart) : resolve(root, pathPart);
  const rel = relative(root, abs);
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) return null;
  const forwardRel = rel.replace(/\\/g, "/");
  return {
    relPath: forwardRel,
    relWithAnchor: `${forwardRel}${anchor}`,
    absWithAnchor: `${abs}${anchor}`,
  };
}

function formatClickableFileLink(entry) {
  if (!entry?.relPath) return "";
  if (PREVIEWABLE_REL_EXT_RE.test(entry.relPath)) {
    return `[${entry.relWithAnchor}](${entry.relWithAnchor})`;
  }
  const fileUri = `file://${encodeURI(entry.absWithAnchor.replace(/\\/g, "/"))}`;
  return `[${entry.relWithAnchor}](<${fileUri}>)`;
}

function buildAutoCollabSummaryMarkdown(clientLabel, turn, cwd) {
  const stats = turn.mcpStats || {};
  const parts = [];
  if (stats.edits) parts.push(`编辑 ${stats.edits} 次`);
  if (stats.commands) parts.push(`执行命令 ${stats.commands} 次`);
  if (stats.reads) parts.push(`读取文件 ${stats.reads} 次`);
  if (stats.searches) parts.push(`检索代码 ${stats.searches} 次`);
  if (stats.lists) parts.push(`浏览目录 ${stats.lists} 次`);
  const headline = parts.length
    ? `已在 ${clientLabel} 协作中执行：${parts.join("、")}。`
    : `正在通过 ${clientLabel} 协作操作当前项目。`;
  const touched = Array.isArray(turn.mcpTouchedFiles) ? turn.mcpTouchedFiles : [];
  if (!touched.length) return headline;
  const links = touched
    .slice(0, 12)
    .map((ref) => normalizeWorkspaceRelRef(cwd, ref))
    .filter(Boolean)
    .map((entry) => `- ${formatClickableFileLink(entry)}`);
  if (!links.length) return headline;
  return `${headline}\n\n**涉及文件（点击直接预览）**：\n${links.join("\n")}`;
}

export class WebProvider {
  id = "web";
  label = "网页 AI";
  short = "Web";
  #dataPath;
  #bridge;
  #resolveMemoryBrief;
  #resolveMemorySearch;
  #onEvent;
  #onServerRequest;
  #loaded;
  #writes = Promise.resolve();
  #collabQueue = Promise.resolve();
  #threads = new Map();
  #active = new Map();
  #approvals = new Map();
  #sessionApprovedThreads = new Set();
  #lastStatusBySite = new Map();

  constructor({
    dataDir = defaultDataDir(),
    bridge = null,
    resolveMemoryBrief = null,
    resolveMemorySearch = null,
    onEvent = () => {},
    onServerRequest = () => {},
  } = {}) {
    registerDynamicProvider("web", { label: "网页 AI", short: "Web" });
    this.#dataPath = dataDir ? resolve(dataDir, "web-threads.json") : "";
    this.#bridge = bridge;
    this.#resolveMemoryBrief = typeof resolveMemoryBrief === "function" ? resolveMemoryBrief : null;
    this.#resolveMemorySearch = typeof resolveMemorySearch === "function" ? resolveMemorySearch : null;
    this.setCallbacks({ onEvent, onServerRequest });
    if (this.#bridge && typeof this.#bridge.on === "function") {
      this.#bridge.on("status", () => {
        const connected = this.#bridge.isConnected();
        for (const site of WEB_SITE_PROFILES) {
          const st = this.#bridge.getSiteStatus?.(site.id);
          const sig = `${connected ? 1 : 0}:${st?.open ? 1 : 0}:${st?.loggedIn === false ? 0 : 1}`;
          if (this.#lastStatusBySite.get(site.id) === sig) continue;
          this.#lastStatusBySite.set(site.id, sig);
          this.#onEvent({
            type: "profile_auth_updated",
            provider: this.id,
            profileId: site.id,
            success: connected && st?.loggedIn !== false,
          });
        }
      });
    }
  }

  setCallbacks({ onEvent, onServerRequest } = {}) {
    if (onEvent) this.#onEvent = onEvent;
    if (onServerRequest) this.#onServerRequest = onServerRequest;
  }

  #site(profileId = "gemini") {
    const clean = String(profileId || "gemini").trim();
    const site = WEB_SITE_MAP.get(clean);
    if (!site) throw Object.assign(new Error(`未知的网页 AI 站点：${clean}`), { status: 404 });
    return site;
  }

  #profileDescriptor(site) {
    const snap = this.#bridge?.statusSnapshot?.({ revealToken: false });
    const connected = Boolean(snap ? snap.connected : this.#bridge?.isConnected());
    const hasStoredThreads = [...this.#threads.values()].some((t) => t?.profileId === site.id);
    const siteStatus = this.#bridge?.getSiteStatus?.(site.id);
    const siteReady = connected && Boolean(snap?.extensionConnected || siteStatus?.open);
    const loggedIn = siteStatus?.loggedIn;
    const authenticated = siteReady && loggedIn !== false;
    let accountLabel = "未连接网页桥接";
    if (connected) {
      if (loggedIn === false) accountLabel = "需在浏览器登录";
      else if (siteStatus?.open) accountLabel = "网页标签页就绪";
      else if (!snap?.extensionConnected) accountLabel = "需在浏览器打开该站点标签页";
      else accountLabel = "Chrome 桥接在线";
    }
    return {
      id: site.id,
      provider: this.id,
      label: site.label,
      home: site.url,
      endpointHost: site.host,
      installed: Boolean(connected || hasStoredThreads),
      online: siteReady,
      authenticated,
      account: {
        signedIn: authenticated,
        label: accountLabel,
      },
    };
  }

  async refreshProfiles() {
    await this.#load().catch(() => {});
    return WEB_SITE_PROFILES.map((site) => this.#profileDescriptor(site));
  }

  async listProfiles() {
    return this.refreshProfiles();
  }

  async listModels(profileId = "gemini") {
    const site = this.#site(profileId);
    return [{
      id: site.modelId,
      model: site.modelId,
      displayName: site.modelName,
      provider: this.id,
      profileId: site.id,
      isDefault: true,
      defaultReasoningEffort: "",
      supportedReasoningEfforts: [],
    }];
  }

  async probeProfile(profileId = "gemini") {
    const site = this.#site(profileId);
    const snap = this.#bridge?.statusSnapshot?.({ revealToken: false });
    const connected = Boolean(snap ? snap.connected : this.#bridge?.isConnected());
    const siteStatus = this.#bridge?.getSiteStatus?.(site.id);
    if (!connected) {
      return { ok: false, latencyMs: 0, error: "网页桥接未连接" };
    }
    if (!snap?.extensionConnected && !siteStatus?.open) {
      return { ok: false, latencyMs: 0, error: "油猴模式需先在浏览器打开对应站点标签页" };
    }
    if (siteStatus?.loggedIn === false) {
      return { ok: false, latencyMs: 0, error: `${site.label} 需要登录` };
    }
    return {
      ok: true,
      latencyMs: 0,
      note: siteStatus?.open ? "网页标签页在线" : "桥接在线（发送时自动打开标签页）",
    };
  }

  async #load() {
    if (!this.#loaded) {
      this.#loaded = (async () => {
        if (!this.#dataPath) return;
        const raw = await readFile(this.#dataPath, "utf8").catch((err) => {
          if (err?.code === "ENOENT") return "";
          throw err;
        });
        if (!raw) return;
        const parsed = JSON.parse(raw);
        for (const thread of parsed?.threads || []) {
          if (!thread?.rawId) continue;
          const tail = thread.turns?.at(-1);
          if (tail?.mcpOpen) {
            const pending = await readFile(this.#progressPath(thread), "utf8").catch((err) => {
              if (err.code === "ENOENT") return "";
              throw err;
            });
            const progress = pending && JSON.parse(pending);
            if (progress && progress.turn.id === tail.id) {
              thread.turns[thread.turns.length - 1] = progress.turn;
              thread.updatedAt = progress.turn.updatedAt;
              thread.preview = progress.preview;
            }
          }
          this.#threads.set(thread.rawId, thread);
        }
      })().catch((err) => {
        this.#loaded = null;
        throw err;
      });
    }
    await this.#loaded;
  }

  #progressPath(thread) {
    return `${this.#dataPath}.${encodeURIComponent(thread.rawId)}.progress.json`;
  }

  #save(progressThread = null) {
    if (!this.#dataPath) return Promise.resolve();
    // The first step anchors the turn in the main file. Later steps replace only its open tail.
    const path = progressThread ? this.#progressPath(progressThread) : this.#dataPath;
    const json = progressThread
      ? JSON.stringify({ turn: progressThread.turns.at(-1), preview: progressThread.preview })
      : JSON.stringify({ version: 1, threads: [...this.#threads.values()] }, null, 2);
    this.#writes = this.#writes.catch(() => {}).then(async () => {
      await mkdir(dirname(path), { recursive: true, mode: 0o700 });
      const tmp = `${path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
      await writeFile(tmp, json, { mode: 0o600 });
      await rename(tmp, path);
    });
    return this.#writes;
  }

  #summary(thread, includeTurns = false) {
    const { turns, ...rest } = thread;
    const site = this.#site(thread.profileId);
    return {
      ...rest,
      id: formatCompositeThreadId(this.id, site.id, thread.rawId),
      provider: this.id,
      providerLabel: this.label,
      profileId: site.id,
      profileLabel: site.label,
      title: displayThreadTitle({ ...rest, name: rest.name || cleanPreviewText(stripInjectedMemoryFooter(rest.firstUserText || ""), 88) }),
      live: this.#active.has(thread.rawId),
      ...(includeTurns ? { turns } : {}),
    };
  }

  #emit(type, profileId, rawId, payload = {}) {
    this.#onEvent({
      type,
      provider: this.id,
      profileId,
      rawId,
      threadId: formatCompositeThreadId(this.id, profileId, rawId),
      ...payload,
    });
  }

  async listThreads(profileId = "gemini", { limit = 300 } = {}) {
    const site = this.#site(profileId);
    await this.#load();
    return [...this.#threads.values()]
      .filter((t) => t.profileId === site.id)
      .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
      .slice(0, limit)
      .map((t) => this.#summary(t));
  }

  async resolveThreadContext(profileId = "gemini", rawId = "") {
    this.#site(profileId);
    await this.#load();
    const thread = this.#threads.get(rawId);
    return thread?.cwd ? { cwd: thread.cwd } : null;
  }

  #findOrCreateCollabThread({
    site,
    cwd,
    collabKey,
    nowSec,
    forceNew = false,
    initialTitle = "",
  }) {
    const cleanCwd = resolve(cwd);
    if (!forceNew) {
      const candidates = [...this.#threads.values()]
        .filter((t) => (
          t.profileId === site.id
          && t.source === "mcp-collab"
          && !t.archived
          && t.cwd === cleanCwd
          && (!collabKey || !t.collabKey || t.collabKey === collabKey)
          && (nowSec - (Number(t.updatedAt) || 0)) <= MCP_COLLAB_THREAD_IDLE_SEC
        ))
        .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
      if (candidates[0]) {
        if (collabKey && !candidates[0].collabKey) candidates[0].collabKey = collabKey;
        return { thread: candidates[0], created: false };
      }
    }
    const projectName = basename(cleanCwd) || "项目";
    const defaultTitle = cleanPreviewText(initialTitle, 80) || `${site.label}协作 · ${projectName}`;
    const thread = {
      rawId: `web-mcp-${randomUUID()}`,
      profileId: site.id,
      source: "mcp-collab",
      collabKey: collabKey || "",
      mcpDefaultTitle: !String(initialTitle || "").trim(),
      cwd: cleanCwd,
      model: site.modelId,
      reasoningEffort: "",
      permissionMode: "workspace",
      createdAt: nowSec,
      updatedAt: nowSec,
      name: defaultTitle,
      preview: defaultTitle,
      firstUserText: defaultTitle,
      turns: [],
    };
    this.#threads.set(thread.rawId, thread);
    return { thread, created: true };
  }

  recordMcpCollaborationActivity(payload = {}) {
    const run = this.#collabQueue.catch(() => {}).then(() => this.#recordMcpCollaborationActivityInner(payload));
    this.#collabQueue = run.catch(() => {});
    return run;
  }

  async #recordMcpCollaborationActivityInner({
    profileId = "",
    cwd = "",
    clientKey = "oauth",
    clientName = "Gemini 网页版",
    sessionKey = "",
    toolName = "",
    toolArgs = {},
    resultSummary = "",
    isError = false,
    touchedFiles = [],
    prioritizeFiles = false,
  } = {}) {
    if (!cwd) return null;
    await this.#load();
    const resolvedProfileId = resolveCollabProfileId(clientName, profileId);
    const site = this.#site(resolvedProfileId);
    const nowSec = Math.floor(Date.now() / 1000);
    const collabKey = String(sessionKey || clientKey || "oauth").trim();
    const { thread, created } = this.#findOrCreateCollabThread({
      site,
      cwd,
      collabKey,
      nowSec,
    });

    let turn = thread.turns.at(-1);
    const reuseTurn = Boolean(
      turn
      && turn.mcpOpen === true
      && (nowSec - (Number(turn.updatedAt || turn.startedAt) || 0)) <= MCP_COLLAB_TURN_IDLE_SEC,
    );
    if (!reuseTurn) {
      const projectName = basename(thread.cwd) || "项目";
      turn = {
        id: `web-mcp-turn-${randomUUID()}`,
        status: "completed",
        mcpOpen: true,
        mcpStats: { lists: 0, reads: 0, searches: 0, edits: 0, commands: 0 },
        mcpTouchedFiles: [],
        startedAt: nowSec,
        updatedAt: nowSec,
        completedAt: nowSec,
        model: site.modelId,
        effort: "",
        items: [
          {
            id: randomUUID(),
            type: "userMessage",
            mcpPlaceholderPrompt: true,
            content: [{ type: "text", text: `${site.label}协作（${projectName}）` }],
          },
        ],
      };
      thread.turns.push(turn);
    }

    const stats = turn.mcpStats || (turn.mcpStats = { lists: 0, reads: 0, searches: 0, edits: 0, commands: 0 });
    const shortTool = String(toolName || "").replace(/^remodeck_/, "");
    if (shortTool.includes("edit")) stats.edits += 1;
    else if (shortTool.includes("command")) stats.commands += 1;
    else if (shortTool.includes("read_file")) stats.reads += 1;
    else if (shortTool.includes("search_code")) stats.searches += 1;
    else if (shortTool.includes("list_files")) stats.lists += 1;

    const existingFiles = Array.isArray(turn.mcpTouchedFiles) ? turn.mcpTouchedFiles : [];
    for (const rawFile of touchedFiles) {
      const norm = normalizeWorkspaceRelRef(thread.cwd, rawFile);
      if (!norm) continue;
      const idx = existingFiles.indexOf(norm.relPath);
      if (idx >= 0) {
        if (prioritizeFiles && idx > 0) {
          existingFiles.splice(idx, 1);
          existingFiles.unshift(norm.relPath);
        }
      } else if (prioritizeFiles) {
        existingFiles.unshift(norm.relPath);
      } else if (existingFiles.length < 24) {
        existingFiles.push(norm.relPath);
      }
    }
    turn.mcpTouchedFiles = existingFiles.slice(0, 24);

    const safeArgs = JSON.parse(redactDynamicSecretsText(JSON.stringify(toolArgs || {}), { redactPasswords: true }));
    const safeResult = middleTruncate(
      redactDynamicSecretsText(String(resultSummary || ""), { redactPasswords: false }),
      3200,
    );
    const toolItem = {
      id: `mcptool-${randomUUID().slice(0, 8)}`,
      type: "mcpToolCall",
      server: "remodeck-mcp",
      tool: shortTool || toolName,
      arguments: safeArgs,
      status: isError ? "failed" : "completed",
      result: { content: [{ type: "text", text: safeResult }] },
    };

    const autoSummaryIdx = turn.items.findIndex((it) => it?.type === "agentMessage" && it.mcpAutoSummary);
    const existingToolCount = turn.items.filter((it) => it?.type === "mcpToolCall").length;
    if (existingToolCount < MCP_COLLAB_MAX_TOOL_ITEMS) {
      if (autoSummaryIdx >= 0) {
        turn.items.splice(autoSummaryIdx, 0, toolItem);
      } else {
        turn.items.push(toolItem);
      }
    }

    const autoText = buildAutoCollabSummaryMarkdown(site.label, turn, thread.cwd);
    let autoItem = turn.items.find((it) => it?.type === "agentMessage" && it.mcpAutoSummary);
    if (autoItem) {
      autoItem.text = autoText;
      autoItem.completedAt = nowSec;
    } else {
      autoItem = {
        id: `${turn.id}:agent:auto`,
        type: "agentMessage",
        mcpAutoSummary: true,
        text: autoText,
        createdAt: turn.startedAt,
        completedAt: nowSec,
      };
      turn.items.push(autoItem);
    }

    turn.status = "completed";
    turn.updatedAt = nowSec;
    turn.completedAt = nowSec;
    thread.updatedAt = nowSec;
    thread.preview = cleanPreviewText(autoText, 120);
    await this.#save(reuseTurn ? thread : null);

    if (created) {
      this.#emit("thread_list_changed", site.id, thread.rawId, {});
    }
    this.#emit("item_completed", site.id, thread.rawId, {
      turnId: turn.id,
      item: toolItem,
      mcpAutoStep: true,
      firstStep: !reuseTurn,
      updatedAt: thread.updatedAt,
      preview: thread.preview,
    });
    return {
      threadId: formatCompositeThreadId(this.id, site.id, thread.rawId),
      turnId: turn.id,
    };
  }

  recordMcpCollaborationSummary(payload = {}) {
    const run = this.#collabQueue.catch(() => {}).then(() => this.#recordMcpCollaborationSummaryInner(payload));
    this.#collabQueue = run.catch(() => {});
    return run;
  }

  async #recordMcpCollaborationSummaryInner({
    profileId = "",
    cwd = "",
    clientKey = "oauth",
    clientName = "Gemini 网页版",
    sessionKey = "",
    newThread = false,
    title = "",
    userPrompt = "",
    summary = "",
    files = [],
  } = {}) {
    if (!cwd) throw Object.assign(new Error("缺少项目目录 cwd"), { status: 400 });
    const cleanTitle = cleanPreviewText(redactDynamicSecretsText(String(title || "").trim(), { redactPasswords: false }), 88);
    const cleanSummary = redactDynamicSecretsText(String(summary || "").trim(), { redactPasswords: false });
    if (!cleanTitle && !cleanSummary) {
      throw Object.assign(new Error("请至少提供总结标题 title 或内容 summary"), { status: 400 });
    }

    await this.#load();
    const resolvedProfileId = resolveCollabProfileId(clientName, profileId);
    const site = this.#site(resolvedProfileId);
    const nowSec = Math.floor(Date.now() / 1000);
    const collabKey = String(sessionKey || clientKey || "oauth").trim();
    const { thread, created } = this.#findOrCreateCollabThread({
      site,
      cwd,
      collabKey,
      nowSec,
      forceNew: Boolean(newThread),
      initialTitle: cleanTitle,
    });

    let turn = !newThread ? thread.turns.at(-1) : null;
    const reuseOpenTurn = Boolean(turn && turn.mcpOpen === true);
    const cleanPrompt = redactDynamicSecretsText(String(userPrompt || "").trim(), { redactPasswords: false });
    const promptDisplay = cleanPrompt || cleanTitle || `${site.label}协作总结`;

    if (!reuseOpenTurn) {
      turn = {
        id: `web-mcp-turn-${randomUUID()}`,
        status: "completed",
        mcpOpen: false,
        mcpTouchedFiles: [],
        startedAt: nowSec,
        updatedAt: nowSec,
        completedAt: nowSec,
        model: site.modelId,
        effort: "",
        items: [
          {
            id: randomUUID(),
            type: "userMessage",
            content: [{ type: "text", text: promptDisplay }],
          },
        ],
      };
      thread.turns.push(turn);
    } else {
      const userMsg = turn.items.find((it) => it?.type === "userMessage");
      if (userMsg && (userMsg.mcpPlaceholderPrompt || cleanPrompt || cleanTitle)) {
        userMsg.content = [{ type: "text", text: promptDisplay }];
        delete userMsg.mcpPlaceholderPrompt;
      }
      turn.mcpOpen = false;
    }

    // Collect explicit files + touched files from this turn, deduplicated by relative path
    const mergedRefs = [];
    const seenRel = new Set();
    const rawCandidates = [
      ...(Array.isArray(files) ? files : []),
      ...(Array.isArray(turn.mcpTouchedFiles) ? turn.mcpTouchedFiles.slice(0, 8) : []),
    ];
    for (const ref of rawCandidates) {
      const norm = normalizeWorkspaceRelRef(thread.cwd, ref);
      if (!norm || seenRel.has(norm.relPath)) continue;
      seenRel.add(norm.relPath);
      mergedRefs.push(norm);
    }

    const unlinkedEntries = mergedRefs.filter((entry) => !cleanSummary.includes(`](${entry.relPath}`) && !cleanSummary.includes(`](${entry.relWithAnchor}`));
    let finalMarkdown = cleanSummary || cleanTitle;
    if (unlinkedEntries.length > 0) {
      const bullets = unlinkedEntries.slice(0, 16).map((entry) => `- ${formatClickableFileLink(entry)}`);
      finalMarkdown = `${finalMarkdown}\n\n**关联文件（点击直接预览）**：\n${bullets.join("\n")}`;
    }

    const autoIdx = turn.items.findIndex((it) => it?.type === "agentMessage" && it.mcpAutoSummary);
    const finalItem = {
      id: `${turn.id}:agent:summary`,
      type: "agentMessage",
      text: finalMarkdown,
      createdAt: turn.startedAt || nowSec,
      completedAt: nowSec,
    };
    if (autoIdx >= 0) {
      turn.items.splice(autoIdx, 1, finalItem);
    } else {
      turn.items.push(finalItem);
    }

    turn.status = "completed";
    turn.updatedAt = nowSec;
    turn.completedAt = nowSec;
    thread.updatedAt = nowSec;
    thread.preview = cleanPreviewText(cleanSummary || cleanTitle, 120);

    let titleChanged = false;
    if (cleanTitle && (thread.mcpDefaultTitle || thread.turns.length === 1)) {
      thread.name = cleanTitle;
      thread.firstUserText = promptDisplay;
      thread.mcpDefaultTitle = false;
      titleChanged = true;
    }

    await this.#save();
    if (this.#dataPath && reuseOpenTurn) {
      await rm(this.#progressPath(thread), { force: true }).catch(() => {});
    }

    const compositeThreadId = formatCompositeThreadId(this.id, site.id, thread.rawId);
    if (created) {
      this.#emit("thread_list_changed", site.id, thread.rawId, {});
    }
    if (titleChanged) {
      this.#emit("thread_updated", site.id, thread.rawId, { title: thread.name });
    }
    this.#emit("item_completed", site.id, thread.rawId, { turnId: turn.id, item: finalItem });
    this.#emit("turn_completed", site.id, thread.rawId, {
      turnId: turn.id,
      status: "completed",
      lastAgentMessage: finalMarkdown,
      error: null,
    });
    this.#emit("thread_list_changed", site.id, thread.rawId, {});

    return {
      ok: true,
      threadId: compositeThreadId,
      turnId: turn.id,
      title: thread.name,
      linkedFiles: mergedRefs.map((e) => e.relWithAnchor),
    };
  }

  async readThread(profileId, rawId) {
    this.#site(profileId);
    await this.#load();
    const thread = this.#threads.get(rawId);
    if (!thread) throw Object.assign(new Error("找不到网页 AI 会话"), { status: 404 });
    const activity = await this.getActivity(profileId, rawId);
    return {
      thread: this.#summary(thread, true),
      nextCursor: null,
      activity: activity.activity,
      activityCursor: activity.cursor,
      streaming: activity.streaming,
    };
  }

  async getActivity(profileId, rawId, { cursor = null } = {}) {
    this.#site(profileId);
    const active = this.#active.get(rawId);
    const nextCursor = active ? `${active.turn.id}:${active.seq}` : "idle";
    return {
      live: Boolean(active),
      cursor: nextCursor,
      changed: cursor !== nextCursor,
      activity: active ? {
        turnId: active.turn.id,
        status: "running",
        phase: active.phase,
        updatedAt: Math.floor(Date.now() / 1000),
      } : null,
      streaming: active ? {
        turnId: active.turn.id,
        text: active.text,
        thought: "",
      } : null,
      nativeQueuedTurns: [],
    };
  }

  async startThread({
    profileId = "gemini",
    cwd = "",
    text = "",
    images = [],
    model = "",
    effort = "",
    permissionMode = "workspace",
  } = {}) {
    const site = this.#site(profileId);
    await this.#load();
    const now = Math.floor(Date.now() / 1000);
    const thread = {
      rawId: `web-${randomUUID()}`,
      profileId: site.id,
      cwd: cwd ? resolve(cwd) : "",
      model: model || site.modelId,
      reasoningEffort: effort || "",
      permissionMode: normalizePermissionMode(permissionMode),
      createdAt: now,
      updatedAt: now,
      name: cleanPreviewText(stripInjectedMemoryFooter(text), 88),
      preview: cleanPreviewText(text),
      firstUserText: text,
      turns: [],
    };
    this.#threads.set(thread.rawId, thread);
    await this.#save();
    const sent = String(text || "").trim()
      ? await this.sendTurn({ profileId: site.id, rawId: thread.rawId, text, images })
      : { turn: null };
    return { thread: this.#summary(thread), turn: sent.turn };
  }

  async #composeLayer1Prompt(thread, userText, isFirstTurn) {
    const cleanText = String(userText || "").trim();
    const sections = [];
    const cwd = String(thread.cwd || "").trim();

    if (cwd && isFirstTurn) {
      try {
        const overview = await buildProjectOverview(cwd, { maxEntries: 60, maxDepth: 3 });
        sections.push(`[RemoDeck 本地项目背景]\n${overview.text}`);
      } catch {}
      if (this.#resolveMemoryBrief) {
        try {
          const brief = await this.#resolveMemoryBrief(cwd);
          if (brief) {
            const safeBrief = redactDynamicSecretsText(String(brief), { redactPasswords: true });
            sections.push(`[RemoDeck 共享记忆摘要]\n${middleTruncate(safeBrief, 1200)}`);
          }
        } catch {}
      }
      if (thread.permissionMode !== "plan") {
        sections.push(WEB_READ_PROTOCOL_PROMPT);
      }
      sections.push(WEB_VISUAL_STAGE_PROMPT);
    }

    if (cwd) {
      const refs = extractInlineFileReferences(cleanText, cwd);
      for (const rel of refs) {
        try {
          const fileData = await readWorkspaceFile(cwd, rel, { startLine: 1, endLine: 220, maxChars: 6000 });
          sections.push(`[自动附带本地文件：${fileData.path} (${fileData.startLine}-${fileData.endLine}/${fileData.totalLines})]\n\`\`\`\n${fileData.content}\n\`\`\``);
        } catch {
          // Ignore non-existent or out-of-workspace @mentions gracefully.
        }
      }
    }

    if (!sections.length) return cleanText;
    return `${sections.join("\n\n")}\n\n[用户指令]\n${cleanText}`;
  }

  async #executeReadOnlyTool(thread, toolCall) {
    const cwd = String(thread.cwd || "").trim();
    const { tool, args } = toolCall;
    if (tool === "memory_read") {
      if (!this.#resolveMemorySearch) {
        return { error: "当前会话未配置共享记忆读取器" };
      }
      const query = String(args.query || "").trim();
      if (!query) return { error: "memory_read 需要提供 query 参数" };
      const data = await this.#resolveMemorySearch(query, cwd);
      const sanitizedResults = Array.isArray(data)
        ? data.map((item) => {
            if (!item || typeof item !== "object") return item;
            return {
              ...item,
              ...(item.snippet ? { snippet: redactDynamicSecretsText(String(item.snippet), { redactPasswords: true }) } : {}),
              ...(item.whenToRead ? { whenToRead: redactDynamicSecretsText(String(item.whenToRead), { redactPasswords: true }) } : {}),
            };
          })
        : data;
      return { query, results: sanitizedResults };
    }
    if (!cwd) {
      return { error: "当前会话未绑定本地项目目录（cwd），无法读取本地文件。" };
    }
    if (tool === "list_files") {
      return await listWorkspaceFiles(cwd, {
        dir: args.dir || ".",
        glob: args.glob || "",
        maxEntries: Math.min(120, Number(args.maxEntries) || 80),
      });
    }
    if (tool === "read_file") {
      return await readWorkspaceFile(cwd, args.path, {
        startLine: args.startLine || 1,
        endLine: args.endLine || 180,
        maxChars: 10000,
      });
    }
    if (tool === "search_code") {
      return await searchWorkspaceCode(cwd, args.query, {
        dir: args.dir || ".",
        filePattern: args.filePattern || "",
        maxMatches: Math.min(40, Number(args.maxMatches) || 30),
        maxChars: 8000,
      });
    }
    return { error: `不支持的只读工具：${tool}` };
  }

  async #requestSafeReadApproval(thread, active, toolCall) {
    const site = this.#site(thread.profileId);
    const reqId = `webread-${randomUUID()}`;
    const compositeThreadId = formatCompositeThreadId(this.id, site.id, thread.rawId);
    const decision = await new Promise((resolveDecision) => {
      this.#approvals.set(reqId, { resolve: resolveDecision, rawId: thread.rawId });
      this.#onServerRequest({
        id: reqId,
        rawId: reqId,
        provider: this.id,
        profileId: site.id,
        rawThreadId: thread.rawId,
        threadId: compositeThreadId,
        kind: "webReadTool",
        title: `${site.label} 请求只读查看本地上下文（${toolCall.tool}）`,
        command: JSON.stringify({ tool: toolCall.tool, args: toolCall.args }, null, 2),
        cwd: thread.cwd || "",
        ...(toolCall.args?.path ? { filePath: String(toolCall.args.path) } : {}),
        reason: "读取前将自动屏蔽 .env / 私钥等敏感文件，并对凭据脱敏。",
        availableDecisions: ["accept", "acceptForSession", "decline"],
      });
    });
    return decision;
  }

  respondServerRequest(profileId, request, input = {}) {
    this.#site(profileId);
    const pending = this.#approvals.get(request?.rawId || request?.id);
    if (!pending) throw Object.assign(new Error("网页读取授权请求已过期"), { status: 404 });
    this.#approvals.delete(request?.rawId || request?.id);
    const decision = String(input?.decision || input?.optionId || "decline").trim();
    pending.resolve(decision);
    return { ok: true };
  }

  async sendTurn({
    profileId = "gemini",
    rawId,
    text = "",
    images = [],
    model = "",
    effort = "",
    permissionMode = "",
  } = {}) {
    const site = this.#site(profileId);
    await this.#load();
    if (this.#active.has(rawId)) {
      throw Object.assign(new Error(`${site.label} 正在回复中，请稍候或加入排队`), { status: 409, code: "thread_busy" });
    }
    const thread = this.#threads.get(rawId);
    if (!thread) throw Object.assign(new Error("找不到网页 AI 会话"), { status: 404 });
    if (!this.#bridge?.isConnected()) {
      throw Object.assign(new Error("Chrome 网页桥接未连接，请先在浏览器中安装并连接扩展"), {
        status: 503,
        code: "bridge_disconnected",
      });
    }

    if (model) thread.model = model;
    if (effort) thread.reasoningEffort = effort;
    if (permissionMode) thread.permissionMode = normalizePermissionMode(permissionMode);

    const isFirstTurn = thread.turns.length === 0;
    const nowSec = Math.floor(Date.now() / 1000);
    const turn = {
      id: `web-turn-${randomUUID()}`,
      status: "inProgress",
      startedAt: nowSec,
      model: thread.model || site.modelId,
      effort: thread.reasoningEffort || "",
      items: [
        {
          id: randomUUID(),
          type: "userMessage",
          content: [
            { type: "text", text: String(text || "") },
            ...(Array.isArray(images) ? images.map((img) => ({ type: "image", url: typeof img === "string" ? img : img.dataUrl || img.url || "" })) : []),
          ],
        },
      ],
    };

    const abortController = new AbortController();
    const active = {
      turn,
      text: "",
      phase: `等待 ${site.label} 响应`,
      seq: 0,
      abortController,
      interrupted: false,
    };
    this.#active.set(rawId, active);
    thread.turns.push(turn);
    thread.updatedAt = nowSec;
    thread.preview = cleanPreviewText(text);
    await this.#save();

    this.#emit("turn_started", site.id, rawId, {
      turn,
      model: turn.model,
      effort: turn.effort,
    });

    active.promise = this.#runTurnLoop(thread, site, active, String(text || ""), isFirstTurn);

    return {
      thread: this.#summary(thread),
      turn: { id: turn.id, status: "inProgress", startedAt: turn.startedAt },
    };
  }

  async #runTurnLoop(thread, site, active, rawUserText, isFirstTurn) {
    const rawId = thread.rawId;
    const turn = active.turn;
    const compositeThreadId = formatCompositeThreadId(this.id, site.id, rawId);
    const maxRounds = (thread.permissionMode === "full" || thread.permissionMode === "turbo") ? 6 : 4;
    let promptToSend = await this.#composeLayer1Prompt(thread, rawUserText, isFirstTurn);
    let round = 0;
    let newChat = isFirstTurn;
    let finalReplyText = "";
    let turnError = null;

    try {
      while (true) {
        if (active.interrupted || active.abortController.signal.aborted) {
          throw Object.assign(new Error("任务已中断"), { code: "interrupted" });
        }

        const msgItemId = `${turn.id}:agent:${round}`;
        let streamedForRound = "";
        active.phase = round === 0 ? `${site.label} 生成中` : `${site.label} 结合本地上下文推理中`;

        const res = await this.#bridge.sendPrompt({
          siteId: site.id,
          conversationKey: rawId,
          prompt: promptToSend,
          newChat,
          signal: active.abortController.signal,
          onDelta: ({ delta, fullText }) => {
            let chunk = delta;
            if (!chunk && typeof fullText === "string" && fullText.startsWith(streamedForRound)) {
              chunk = fullText.slice(streamedForRound.length);
            }
            if (!chunk) return;
            streamedForRound += chunk;
            active.text = streamedForRound;
            active.seq += 1;
            this.#emit("stream_delta", site.id, rawId, {
              turnId: turn.id,
              itemId: msgItemId,
              kind: "text",
              delta: chunk,
            });
          },
        });
        newChat = false;
        const replyText = String(res?.text || streamedForRound || "").trim();
        const canUseReadTools = Boolean(thread.cwd) && thread.permissionMode !== "plan";
        const toolCall = canUseReadTools ? parseWebToolCall(replyText) : null;

        if (!toolCall) {
          finalReplyText = replyText;
          const nowSec = Math.floor(Date.now() / 1000);
          const agentItem = {
            id: msgItemId,
            type: "agentMessage",
            text: finalReplyText,
            createdAt: turn.startedAt,
            completedAt: nowSec,
          };
          turn.items.push(agentItem);
          active.text = finalReplyText;
          this.#emit("item_completed", site.id, rawId, { turnId: turn.id, item: agentItem });
          break;
        }

        if (round >= maxRounds) {
          promptToSend = `[RemoDeck] 本轮本地只读探测已达到上限（${maxRounds} 轮），请不要再输出 remodeck-tool 代码块，直接基于已收集的信息给出最终结论或可执行方案。`;
          round += 1;
          // Run one final wrap-up request without allowing further tool loops.
          active.phase = `${site.label} 汇总最终答复`;
          const finalRes = await this.#bridge.sendPrompt({
            siteId: site.id,
            conversationKey: rawId,
            prompt: promptToSend,
            newChat: false,
            signal: active.abortController.signal,
          });
          finalReplyText = String(finalRes?.text || "").trim();
          const nowSec = Math.floor(Date.now() / 1000);
          const agentItem = {
            id: `${turn.id}:agent:final`,
            type: "agentMessage",
            text: finalReplyText,
            createdAt: turn.startedAt,
            completedAt: nowSec,
          };
          turn.items.push(agentItem);
          active.text = finalReplyText;
          this.#emit("item_completed", site.id, rawId, { turnId: turn.id, item: agentItem });
          break;
        }

        const toolItemId = `webtool-${randomUUID().slice(0, 8)}`;
        const toolItem = {
          id: toolItemId,
          type: "mcpToolCall",
          server: "remodeck-readonly",
          tool: toolCall.tool,
          arguments: toolCall.args,
          status: "inProgress",
        };
        turn.items.push(toolItem);
        active.seq += 1;
        active.phase = `本地只读：${toolCall.tool}`;

        let allowed = true;
        if (thread.permissionMode === "safe" && !this.#sessionApprovedThreads.has(compositeThreadId)) {
          const decision = await this.#requestSafeReadApproval(thread, active, toolCall);
          if (decision === "acceptForSession" || decision === "approved_for_session") {
            this.#sessionApprovedThreads.add(compositeThreadId);
            allowed = true;
          } else if (decision === "accept" || decision === "approved") {
            allowed = true;
          } else {
            allowed = false;
          }
        }

        let toolResult;
        if (!allowed) {
          toolResult = { error: "用户拒绝了本次本地只读请求，请基于现有上下文直接回复或说明缺失信息。" };
          toolItem.status = "failed";
        } else {
          try {
            toolResult = await this.#executeReadOnlyTool(thread, toolCall);
            toolItem.status = toolResult?.error ? "failed" : "completed";
          } catch (execErr) {
            toolResult = { error: redactDynamicSecretsText(execErr?.message || "本地只读执行失败", { redactPasswords: true }) };
            toolItem.status = "failed";
          }
        }

        const resultText = middleTruncate(JSON.stringify(toolResult, null, 2), 11000);
        toolItem.result = { content: [{ type: "text", text: resultText }] };
        this.#emit("item_completed", site.id, rawId, { turnId: turn.id, item: toolItem });

        round += 1;
        promptToSend = [
          `[RemoDeck 本地只读工具结果：${toolCall.tool}]`,
          resultText,
          "如果还需要继续读取请再发一次 remodeck-tool；如果信息已够请直接给出完整回复。",
        ].join("\n\n");
      }
    } catch (err) {
      turnError = err;
    }

    const completedAt = Math.floor(Date.now() / 1000);
    if (active.interrupted || turnError?.code === "interrupted") {
      turn.status = "interrupted";
    } else if (turnError) {
      turn.status = "failed";
      turn.error = {
        code: turnError.code || "web_error",
        message: friendlyWebErrorMessage(turnError),
      };
    } else {
      turn.status = "completed";
    }
    turn.completedAt = completedAt;
    thread.updatedAt = completedAt;
    if (finalReplyText) {
      thread.preview = cleanPreviewText(finalReplyText, 120);
    }
    this.#active.delete(rawId);
    await this.#save().catch(() => {});

    this.#emit("turn_completed", site.id, rawId, {
      turnId: turn.id,
      status: turn.status,
      lastAgentMessage: finalReplyText,
      error: turn.error || null,
    });
  }

  async interrupt({ rawId } = {}) {
    const active = this.#active.get(rawId);
    if (!active) return { ok: true, alreadyIdle: true };
    active.interrupted = true;
    for (const [reqId, pending] of [...this.#approvals.entries()]) {
      if (pending.rawId !== rawId) continue;
      this.#approvals.delete(reqId);
      pending.resolve("decline");
    }
    active.abortController.abort();
    return { ok: true, turnId: active.turn.id };
  }

  async close() {
    const turns = [...this.#active.values()].map((active) => active.promise);
    for (const active of this.#active.values()) {
      active.interrupted = true;
      active.abortController.abort();
    }
    for (const [reqId, pending] of [...this.#approvals.entries()]) {
      this.#approvals.delete(reqId);
      pending.resolve("decline");
    }
    await Promise.allSettled(turns);
    await this.#writes;
  }
}
