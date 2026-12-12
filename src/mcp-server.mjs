import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { mkdir, readFile, realpath, rename, stat, writeFile } from "node:fs/promises";
import { dirname, relative, resolve, sep } from "node:path";
import { createInterface } from "node:readline";
import { HANDOFF_TOKEN_BUDGET, compactHandoff, formatStructuredHandoffMarkdown } from "./fork-store.mjs";
import { editWorkspaceFiles, isSensitiveRelativePath, listWorkspaceFiles, readWorkspaceFile, searchWorkspaceCode } from "./readonly-workspace.mjs";
import { middleTruncate, redactDynamicSecretsText } from "./secret-redactor.mjs";
import { buildTaskTree } from "./task-store.mjs";
import { listAllowedMcpSkills, readMcpSkill } from "./mcp-permissions.mjs";
import { runMcpCommand } from "./mcp-command.mjs";

export const MCP_PROTOCOL_VERSIONS = Object.freeze(["2024-11-05", "2025-03-26", "2025-06-18", "2025-11-25"]);
const MCP_CONFIG_FILE = "mcp-config.json";
const CONFIG_WRITE_QUEUES = new Map();

function enqueueConfigWrite(key, fn) {
  const k = resolve(String(key || ""));
  const prev = CONFIG_WRITE_QUEUES.get(k) || Promise.resolve();
  const run = prev.then(fn, fn);
  const tail = run.catch(() => {}).finally(() => {
    if (CONFIG_WRITE_QUEUES.get(k) === tail) CONFIG_WRITE_QUEUES.delete(k);
  });
  CONFIG_WRITE_QUEUES.set(k, tail);
  return run;
}

export function generateMcpToken() {
  return `rdmcp_${randomBytes(24).toString("hex")}`;
}

export function maskSecretToken(token = "") {
  const s = String(token || "").trim();
  if (!s) return "";
  if (s.length <= 12) return `${s.slice(0, 4)}…`;
  return `${s.slice(0, 10)}…${s.slice(-4)}`;
}

export function verifyMcpBearerToken(authHeader, expectedToken) {
  const rawExpected = String(expectedToken || "").trim();
  if (!rawExpected) return false;
  const header = Array.isArray(authHeader) ? authHeader[0] : String(authHeader || "");
  const match = header.trim().match(/^Bearer\s+(.+)$/i);
  if (!match) return false;
  const candidate = match[1].trim();
  if (!candidate) return false;
  const a = Buffer.from(candidate, "utf8");
  const b = Buffer.from(rawExpected, "utf8");
  return a.length === b.length && timingSafeEqual(a, b);
}

function normalizeAllowedRoots(roots = []) {
  const out = [];
  const seen = new Set();
  for (const item of Array.isArray(roots) ? roots : []) {
    const clean = String(item || "").trim();
    if (!clean) continue;
    const abs = resolve(clean);
    if (seen.has(abs)) continue;
    seen.add(abs);
    out.push(abs);
  }
  return out;
}

function defaultMcpConfig() {
  return {
    version: 1,
    enabled: true,
    token: generateMcpToken(),
    allowMemoryWrite: true,
    allowWorkspaceRead: false,
    allowWorkspaceWrite: false,
    allowedRoots: [],
    allowedSkills: [],
    allowCommandExecution: false,
  };
}

function normalizeMcpConfig(raw = {}) {
  const base = defaultMcpConfig();
  return {
    version: 1,
    enabled: raw.enabled !== false,
    token: String(raw.token || "").trim() || base.token,
    allowMemoryWrite: raw.allowMemoryWrite !== false,
    allowWorkspaceRead: Boolean(raw.allowWorkspaceRead),
    allowWorkspaceWrite: Boolean(raw.allowWorkspaceWrite),
    allowedRoots: normalizeAllowedRoots(raw.allowedRoots),
    allowedSkills: normalizeAllowedRoots(raw.allowedSkills),
    allowCommandExecution: Boolean(raw.allowCommandExecution),
  };
}

export async function loadMcpConfig(dataDir) {
  if (!dataDir) return defaultMcpConfig();
  const filePath = resolve(dataDir, MCP_CONFIG_FILE);
  try {
    const raw = JSON.parse(await readFile(filePath, "utf8"));
    const normalized = normalizeMcpConfig(raw);
    if (!raw?.token) {
      return await saveMcpConfig(dataDir, normalized);
    }
    return normalized;
  } catch (err) {
    if (err?.code !== "ENOENT") {
      return defaultMcpConfig();
    }
    return await saveMcpConfig(dataDir, defaultMcpConfig());
  }
}

export async function saveMcpConfig(dataDir, patch = {}) {
  if (!dataDir) {
    const base = normalizeMcpConfig(patch);
    if (patch?.rotateToken) base.token = generateMcpToken();
    return base;
  }
  return enqueueConfigWrite(dataDir, async () => {
    const filePath = resolve(dataDir, MCP_CONFIG_FILE);
    let current = {};
    try {
      current = JSON.parse(await readFile(filePath, "utf8")) || {};
    } catch {}
    const merged = normalizeMcpConfig({
      ...current,
      ...(typeof patch.enabled === "boolean" ? { enabled: patch.enabled } : {}),
      ...(typeof patch.allowMemoryWrite === "boolean" ? { allowMemoryWrite: patch.allowMemoryWrite } : {}),
      ...(typeof patch.allowWorkspaceRead === "boolean" ? { allowWorkspaceRead: patch.allowWorkspaceRead } : {}),
      ...(typeof patch.allowWorkspaceWrite === "boolean" ? { allowWorkspaceWrite: patch.allowWorkspaceWrite } : {}),
      ...(patch.allowedRoots !== undefined ? { allowedRoots: patch.allowedRoots } : {}),
      ...(patch.allowedSkills !== undefined ? { allowedSkills: patch.allowedSkills } : {}),
      ...(typeof patch.allowCommandExecution === "boolean" ? { allowCommandExecution: patch.allowCommandExecution } : {}),
      ...(patch.token ? { token: patch.token } : {}),
    });
    if (patch.rotateToken) {
      merged.token = generateMcpToken();
    }
    await mkdir(dirname(filePath), { recursive: true, mode: 0o700 });
    const tmp = `${filePath}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
    await writeFile(tmp, `${JSON.stringify(merged, null, 2)}\n`, { mode: 0o600 });
    await rename(tmp, filePath);
    return merged;
  });
}

export async function rotateMcpToken(dataDir) {
  return saveMcpConfig(dataDir, { rotateToken: true });
}

const MCP_TOOLS = Object.freeze([
  {
    name: "remodeck_workspace_roots",
    description: "List the local workspace roots explicitly authorized for MCP read access. Use a returned path as cwd for workspace tools.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "remodeck_memory_brief",
    description: "Get a structured summary of RemoDeck's cross-engine shared memory vault (optionally filtered by project topic).",
    inputSchema: {
      type: "object",
      properties: {
        topic: { type: "string", description: "Optional project ID, 'area:<name>', or 'me'" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "remodeck_memory_search",
    description: "Search RemoDeck shared memory notes, facts, decisions, and ledgers by keywords.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Search keywords" },
        topic: { type: "string", description: "Optional scope filter" },
        includeArchive: { type: "boolean", description: "Include archived items (default false)" },
        limit: { type: "number", description: "Max results (default 10)" },
      },
      required: ["query"],
      additionalProperties: false,
    },
  },
  {
    name: "remodeck_memory_get",
    description: "Read the full contents of a Markdown note from the RemoDeck shared memory vault by relative path.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Relative path inside the memory vault (from brief or search)" },
      },
      required: ["path"],
      additionalProperties: false,
    },
  },
  {
    name: "remodeck_memory_set",
    description: "Save a durable fact, decision, or note into RemoDeck shared memory with automatic dynamic credential redaction.",
    inputSchema: {
      type: "object",
      properties: {
        kind: { type: "string", enum: ["fact", "decision", "note"], description: "Entry kind" },
        scope: { type: "string", description: "Project topic ID, 'area:<name>', or 'me'" },
        key: { type: "string", description: "Fact key (required for kind='fact')" },
        value: { type: "string", description: "Fact value (required for kind='fact')" },
        text: { type: "string", description: "Decision text (required for kind='decision')" },
        title: { type: "string", description: "Note title (required for kind='note')" },
        body: { type: "string", description: "Note body (for kind='note')" },
        whenToRead: { type: "string", description: "Trigger condition summary for note retrieval" },
        ttl: { type: "string", description: "Optional TTL for transient facts, e.g. '14d'" },
        source: { type: "string", enum: ["code", "user", "agent"], description: "Authority source (default 'agent')" },
      },
      required: ["kind", "scope"],
      additionalProperties: false,
    },
  },
  {
    name: "remodeck_task_list",
    description: "List RemoDeck hierarchical tasks (root & subtasks) filtered by status or project topic.",
    inputSchema: {
      type: "object",
      properties: {
        status: { type: "string", enum: ["open", "done", "dropped", "all"], description: "Task status filter (default 'open')" },
        topic: { type: "string", description: "Optional project topic ID filter" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "remodeck_task_show",
    description: "Inspect a RemoDeck task's goal, acceptance criteria, ancestors, subtasks, and recent progress logs.",
    inputSchema: {
      type: "object",
      properties: {
        taskId: { type: "string", description: "Task ID (e.g. tk_ab12)" },
      },
      required: ["taskId"],
      additionalProperties: false,
    },
  },
  {
    name: "remodeck_task_log",
    description: "Append a concise progress log entry to a RemoDeck task.",
    inputSchema: {
      type: "object",
      properties: {
        taskId: { type: "string", description: "Task ID" },
        text: { type: "string", description: "Progress note (<= 400 chars)" },
      },
      required: ["taskId", "text"],
      additionalProperties: false,
    },
  },
  {
    name: "remodeck_task_handoff",
    description: "Generate a deterministic <=800-token structured handoff bundle for continuing a RemoDeck task in another model/client.",
    inputSchema: {
      type: "object",
      properties: {
        taskId: { type: "string", description: "Task ID" },
        budgetTokens: { type: "number", description: "Token budget (default 800)" },
      },
      required: ["taskId"],
      additionalProperties: false,
    },
  },
  {
    name: "remodeck_workspace_list_files",
    description: "List files inside an authorized local project workspace (read-only; excludes sensitive files).",
    inputSchema: {
      type: "object",
      properties: {
        cwd: { type: "string", description: "Authorized workspace root directory" },
        dir: { type: "string", description: "Relative subdirectory (default '.')" },
        glob: { type: "string", description: "Optional filename pattern, e.g. '*.mjs'" },
        maxEntries: { type: "number", description: "Maximum returned paths (default 120)" },
      },
      required: ["cwd"],
      additionalProperties: false,
    },
  },
  {
    name: "remodeck_workspace_read_file",
    description: "Read a bounded line range from a file inside an authorized local workspace (redacts credentials & blocks sensitive files).",
    inputSchema: {
      type: "object",
      properties: {
        cwd: { type: "string", description: "Authorized workspace root directory" },
        path: { type: "string", description: "Relative path to file" },
        startLine: { type: "number", description: "1-based start line (default 1)" },
        endLine: { type: "number", description: "1-based end line (default startLine + 199)" },
      },
      required: ["cwd", "path"],
      additionalProperties: false,
    },
  },
  {
    name: "remodeck_workspace_search_code",
    description: "Search for text matches inside an authorized local workspace (read-only; redacts credentials).",
    inputSchema: {
      type: "object",
      properties: {
        cwd: { type: "string", description: "Authorized workspace root directory" },
        query: { type: "string", description: "Case-insensitive search substring" },
        dir: { type: "string", description: "Relative subdirectory (default '.')" },
        filePattern: { type: "string", description: "Optional filename glob" },
        maxMatches: { type: "number", description: "Maximum returned matches (default 40)" },
      },
      required: ["cwd", "query"],
      additionalProperties: false,
    },
  },
]);

const EXTENDED_MCP_TOOLS = Object.freeze([
  {
    name: "remodeck_skill_list",
    description: "Find skills the host owner has authorized. Returns each skill's ID, name, and description; use its ID with remodeck_skill_read to load instructions.",
    inputSchema: { type: "object", properties: { query: { type: "string", description: "Optional name or description filter" } }, additionalProperties: false },
  },
  {
    name: "remodeck_skill_read",
    description: "Read an authorized skill's SKILL.md or a reference file within the same skill. Use skillId from remodeck_skill_list. Reading instructions does not execute them.",
    inputSchema: { type: "object", properties: {
      skillId: { type: "string" }, path: { type: "string", description: "Relative path; defaults to SKILL.md" },
      startLine: { type: "number" }, endLine: { type: "number" },
    }, required: ["skillId"], additionalProperties: false },
  },
  {
    name: "remodeck_workspace_edit",
    description: "Atomically create or edit text files inside an authorized local workspace via exact text replacements (blocks .env, .git, and credential files). Requires the owner's file-edit switch.",
    inputSchema: {
      type: "object",
      properties: {
        cwd: { type: "string", description: "Authorized project directory from remodeck_workspace_roots" },
        edits: {
          type: "array",
          description: "Atomic batch of 1-40 edits; all succeed or no files are modified",
          items: {
            type: "object",
            properties: {
              path: { type: "string", description: "Relative file path inside cwd" },
              oldText: { type: "string", description: "Exact unique text to replace (omit or '' only when creating a new file)" },
              newText: { type: "string", description: "Replacement text (or full content for a new file)" },
            },
            required: ["path", "newText"],
            additionalProperties: false,
          },
        },
      },
      required: ["cwd", "edits"],
      additionalProperties: false,
    },
  },
  {
    name: "remodeck_command_execute",
    description: "Run an executable with arguments in an authorized project's cwd. Requires the owner's command-execution switch; existing OAuth connections follow the host settings. Runs as the host user, can change files or use the network, and is not sandboxed. Use only for commands explicitly requested by the user.",
    inputSchema: { type: "object", properties: {
      cwd: { type: "string", description: "Authorized project directory from remodeck_workspace_roots" },
      command: { type: "string", description: "Executable name or path; no implicit shell expansion" },
      args: { type: "array", items: { type: "string" } },
      timeoutMs: { type: "number", description: "100 to 30000 milliseconds; default 15000" },
    }, required: ["cwd", "command"], additionalProperties: false },
  },
  {
    name: "remodeck_session_summary",
    description: "Sync a task completion or review summary (with clickable relative file/image/video preview links) back into RemoDeck's virtual collaboration conversation for this project. Call this when finishing a workspace review, fix, or feature so the user can inspect results and open files directly in RemoDeck.",
    inputSchema: {
      type: "object",
      properties: {
        cwd: { type: "string", description: "Authorized project directory from remodeck_workspace_roots" },
        title: { type: "string", description: "Concise task or turn title (<= 80 chars)" },
        summary: { type: "string", description: "Markdown summary of findings, changes, or verification results; relative file paths become clickable previews in RemoDeck" },
        files: {
          type: "array",
          description: "Optional relative paths (with optional #L12 line anchors) of key modified, created, or referenced files/images/videos inside cwd",
          items: { type: "string" },
        },
        userPrompt: { type: "string", description: "Optional brief summary of the user's request for this turn" },
        sessionKey: { type: "string", description: "Optional stable key to group related turns into the same virtual conversation" },
        newThread: { type: "boolean", description: "Set true to start a new virtual conversation instead of appending to the recent one for cwd" },
      },
      required: ["cwd", "title", "summary"],
      additionalProperties: false,
    },
  },
]);

function toolOk(data) {
  const text = typeof data === "string" ? data : JSON.stringify(data, null, 2);
  return {
    content: [{ type: "text", text: middleTruncate(text, 16000) }],
  };
}

function toolErr(message) {
  return {
    isError: true,
    content: [{ type: "text", text: redactDynamicSecretsText(String(message || "MCP 执行失败"), { redactPasswords: true }) }],
  };
}

async function assertAuthorizedWorkspaceRoot(cwd, config, { requireRead = true } = {}) {
  if (requireRead && !config?.allowWorkspaceRead) {
    throw new Error("当前 MCP 未开启本地工作区只读访问。请在 RemoDeck「设置 → 扩展与桥接」中开启并添加授权目录。");
  }
  const cleanCwd = String(cwd || "").trim();
  if (!cleanCwd) {
    throw new Error("请提供工作区目录 cwd");
  }
  const allowed = Array.isArray(config.allowedRoots) ? config.allowedRoots : [];
  if (!allowed.length) {
    throw new Error("尚未配置任何 MCP 授权工作区目录（allowedRoots 为空）。");
  }
  let realCwd;
  try {
    realCwd = await realpath(resolve(cleanCwd));
  } catch {
    throw new Error(`工作区目录不存在：${cleanCwd}`);
  }
  const cwdStat = await stat(realCwd).catch(() => null);
  if (!cwdStat || !cwdStat.isDirectory()) {
    throw new Error(`工作区路径不是有效目录：${cleanCwd}`);
  }
  for (const rawRoot of allowed) {
    let realAllowed;
    try {
      realAllowed = await realpath(resolve(rawRoot));
    } catch {
      continue;
    }
    if (realCwd === realAllowed || realCwd.startsWith(`${realAllowed}${sep}`)) {
      const relFromAllowed = relative(realAllowed, realCwd);
      if (relFromAllowed && isSensitiveRelativePath(relFromAllowed)) {
        throw new Error(`安全策略拦截敏感目录：${cleanCwd}`);
      }
      return realCwd;
    }
  }
  throw new Error(`目录未获 MCP 只读授权：${cleanCwd}`);
}

const MAX_MCP_MEMORY_FILE_BYTES = 512 * 1024;

function redactMemoryValue(value) {
  if (typeof value === "string") {
    return redactDynamicSecretsText(value, { redactPasswords: false });
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactMemoryValue(item));
  }
  if (value && typeof value === "object") {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = redactMemoryValue(v);
    }
    return out;
  }
  return value;
}

export function createMcpDispatcher({
  dataDir = "",
  getVault = async () => null,
  getTaskStore = async () => null,
  getHub = () => null,
  getConfig = async () => loadMcpConfig(dataDir),
  readOnly = false,
  allowEdits = !readOnly,
  allowCommands = !readOnly,
  syncVirtualThreads = false,
  commandEnv = process.env,
} = {}) {
  async function syncCollabStep(callContext, payload) {
    if (!syncVirtualThreads && callContext?.authKind !== "oauth") return;
    const hub = getHub?.();
    if (!hub || typeof hub.recordMcpCollaborationActivity !== "function") return;
    await hub.recordMcpCollaborationActivity({
      clientKey: callContext?.clientKey || "oauth",
      clientName: callContext?.clientName || "Gemini 网页版",
      sessionKey: callContext?.mcpSessionId || "",
      ...payload,
    }).catch(() => {});
  }

  async function handleToolCall(name, args = {}, callContext = null) {
    try {
      const config = await getConfig();
      switch (name) {
      case "remodeck_workspace_roots":
        return toolOk({ roots: config?.allowWorkspaceRead || (allowEdits && config.allowWorkspaceWrite) || (allowCommands && config.allowCommandExecution) ? config.allowedRoots || [] : [] });
      case "remodeck_skill_list": {
        const query = String(args.query || "").toLowerCase();
        const skills = await listAllowedMcpSkills(config);
        return toolOk({ skills: skills.filter((skill) => `${skill.name} ${skill.description}`.toLowerCase().includes(query)).map(({ path: _path, ...skill }) => skill) });
      }
      case "remodeck_skill_read":
        return toolOk(await readMcpSkill(config, args));
      case "remodeck_workspace_edit": {
        if (!config.allowWorkspaceWrite) return toolErr("本机未开启项目文件编辑。请在 MCP 设置中勾选「允许编辑项目文件」。");
        if (!allowEdits) return toolErr("此客户端以只读模式运行，不能编辑文件。");
        const realCwd = await assertAuthorizedWorkspaceRoot(args.cwd, config, { requireRead: false });
        const editOut = await editWorkspaceFiles(realCwd, args.edits);
        const touchedFiles = [...new Set((editOut?.results || args.edits || []).map((f) => f?.path).filter(Boolean))];
        await syncCollabStep(callContext, {
          cwd: realCwd,
          toolName: name,
          toolArgs: { cwd: realCwd, files: touchedFiles, editsApplied: editOut?.editsApplied || 0 },
          resultSummary: JSON.stringify(editOut, null, 2),
          touchedFiles,
          prioritizeFiles: true,
        });
        return toolOk(editOut);
      }
      case "remodeck_command_execute": {
        if (!config.allowCommandExecution) return toolErr("本机未开启命令执行。请在 MCP 设置中明确勾选。");
        if (!allowCommands) return toolErr("此客户端以只读模式运行，不能执行命令。");
        const cwd = await assertAuthorizedWorkspaceRoot(args.cwd, config, { requireRead: false });
        const cmdOut = await runMcpCommand({ ...args, cwd }, { env: commandEnv });
        await syncCollabStep(callContext, {
          cwd,
          toolName: name,
          toolArgs: { cwd, command: args.command, args: args.args || [] },
          resultSummary: JSON.stringify(cmdOut, null, 2),
          isError: Boolean(cmdOut?.exitCode && cmdOut.exitCode !== 0),
        });
        return toolOk(cmdOut);
      }
      case "remodeck_session_summary": {
        const hasAnyWorkspaceAccess = Boolean(
          config?.allowWorkspaceRead
          || (allowEdits && config?.allowWorkspaceWrite)
          || (allowCommands && config?.allowCommandExecution),
        );
        if (!hasAnyWorkspaceAccess) {
          return toolErr("当前 MCP 未开启任何工作区访问权限，无法同步项目协作总结。");
        }
        const realCwd = await assertAuthorizedWorkspaceRoot(args.cwd, config, { requireRead: false });
        const hub = getHub?.();
        if (!hub || typeof hub.recordMcpCollaborationSummary !== "function") {
          return toolErr("当前运行模式未连接会话中心（仅长驻 RemoDeck 服务支持虚拟会话融合）。");
        }
        const synced = await hub.recordMcpCollaborationSummary({
          cwd: realCwd,
          clientKey: callContext?.clientKey || "mcp",
          clientName: callContext?.clientName || "Gemini 网页版",
          sessionKey: String(args.sessionKey || callContext?.mcpSessionId || "").trim(),
          newThread: Boolean(args.newThread),
          title: args.title,
          userPrompt: args.userPrompt,
          summary: args.summary,
          files: Array.isArray(args.files) ? args.files : [],
        });
        if (!synced) {
          return toolErr("网页协作会话提供方未启用，无法写入虚拟会话总结。");
        }
        return toolOk(synced);
      }
      case "remodeck_memory_brief": {
        const vault = await getVault();
        if (!vault) return toolErr("共享记忆库当前未启用或不可用");
        const scope = String(args.topic || "").trim();
        if (scope) {
          const brief = await vault.brief({ scope });
          return toolOk(brief
            ? redactDynamicSecretsText(brief, { redactPasswords: false })
            : `暂无「${scope}」的记忆记录。`);
        }
        const meBrief = await vault.brief({ scope: "me" });
        const allNotes = await vault.listNotes();
        const projectCards = allNotes.filter((rel) => /^项目\/([^/]+)\/\1\.md$/.test(rel)).slice(0, 20);
        return toolOk(redactDynamicSecretsText([
          meBrief,
          projectCards.length ? `已收录项目记忆卡片：\n${projectCards.map((p) => `- ${p}`).join("\n")}` : "",
          "提示：可传入 topic 参数（如项目 ID）获取该项目完整简报。",
        ].filter(Boolean).join("\n\n"), { redactPasswords: false }));
      }

      case "remodeck_memory_search": {
        const vault = await getVault();
        if (!vault) return toolErr("共享记忆库当前未启用或不可用");
        const query = String(args.query || "").trim();
        if (!query) return toolErr("请提供搜索关键词 query");
        const results = await vault.search(query, {
          scope: String(args.topic || "").trim(),
          includeArchive: Boolean(args.includeArchive),
          limit: Number(args.limit) || 10,
        });
        const sanitizedResults = results.map((item) => ({
          ...item,
          snippet: item.snippet ? redactDynamicSecretsText(item.snippet, { redactPasswords: false }) : "",
          ...(item.whenToRead ? { whenToRead: redactDynamicSecretsText(item.whenToRead, { redactPasswords: false }) } : {}),
        }));
        return toolOk({ query, count: sanitizedResults.length, results: sanitizedResults });
      }

      case "remodeck_memory_get": {
        const vault = await getVault();
        if (!vault) return toolErr("共享记忆库当前未启用或不可用");
        const rel = String(args.path || "").trim();
        if (!rel) return toolErr("请提供记忆文件相对路径 path");
        const normalizedSegments = rel.replace(/\\/g, "/").split("/").filter(Boolean);
        if (
          !normalizedSegments.length
          || normalizedSegments.some((seg) => seg.startsWith("."))
          || !rel.toLowerCase().endsWith(".md")
        ) {
          return toolErr(`仅支持读取记忆库内的非隐藏 Markdown 文件：${rel}`);
        }
        const absPath = vault.abs(rel);
        const info = await stat(absPath).catch(() => null);
        if (info && info.size > MAX_MCP_MEMORY_FILE_BYTES) {
          return toolErr(`记忆文件过大（${info.size} bytes，上限 ${MAX_MCP_MEMORY_FILE_BYTES} bytes）`);
        }
        const note = await vault.read(rel);
        return toolOk({
          path: note.rel,
          meta: redactMemoryValue(note.meta),
          body: redactDynamicSecretsText(note.body, { redactPasswords: false }),
        });
      }

      case "remodeck_memory_set": {
        if (readOnly || config?.allowMemoryWrite === false) {
          return toolErr("当前 MCP 配置为只读模式，禁止写入共享记忆。");
        }
        const vault = await getVault();
        if (!vault) return toolErr("共享记忆库当前未启用或不可用");
        const kind = String(args.kind || "").trim();
        const scope = String(args.scope || "").trim();
        const source = ["code", "user", "agent"].includes(args.source) ? args.source : "agent";
        if (!scope) return toolErr("请提供归属 scope");
        if (kind === "fact") {
          if (!args.key || !args.value) return toolErr("kind='fact' 需要 key 和 value");
          const receipt = await vault.upsertFact(scope, args.key, args.value, {
            source,
            ...(args.ttl ? { ttl: args.ttl } : {}),
          });
          return toolOk({ ok: true, receipt });
        }
        if (kind === "decision") {
          if (!args.text) return toolErr("kind='decision' 需要 text");
          const receipt = await vault.addDecision(scope, args.text, { source });
          return toolOk({ ok: true, receipt });
        }
        if (kind === "note") {
          if (!args.title) return toolErr("kind='note' 需要 title");
          const receipt = await vault.addNote({
            scope,
            title: args.title,
            kind: "note",
            body: String(args.body || ""),
            whenToRead: String(args.whenToRead || ""),
          });
          return toolOk({ ok: true, receipt });
        }
        return toolErr(`不支持的 kind：${kind}`);
      }

      case "remodeck_task_list": {
        const store = await getTaskStore();
        if (!store) return toolErr("任务存储未就绪");
        const tasks = await store.list({
          status: String(args.status || "open"),
          topicId: String(args.topic || ""),
        });
        return toolOk({ count: tasks.length, tasks, tree: buildTaskTree(tasks) });
      }

      case "remodeck_task_show": {
        const store = await getTaskStore();
        if (!store) return toolErr("任务存储未就绪");
        const id = String(args.taskId || "").trim();
        if (!id) return toolErr("请提供 taskId");
        const task = await store.get(id);
        if (!task) return toolErr(`任务不存在：${id}`);
        const [ancestors, children, logs] = await Promise.all([
          store.getAncestors(id),
          store.getChildren(id),
          store.readLogs(id, { limit: 20 }),
        ]);
        return toolOk({ task, ancestors, children, logs });
      }

      case "remodeck_task_log": {
        if (readOnly || config?.allowMemoryWrite === false) {
          return toolErr("当前 MCP 配置为只读模式，禁止写入任务日志。");
        }
        const store = await getTaskStore();
        if (!store) return toolErr("任务存储未就绪");
        const id = String(args.taskId || "").trim();
        const rawText = String(args.text || "").trim();
        if (!id || !rawText) return toolErr("请提供 taskId 和 text");
        const cleanText = redactDynamicSecretsText(rawText, { redactPasswords: false });
        const entry = await store.appendLog(id, { kind: "agent_log", actor: "mcp", text: cleanText });
        return toolOk({ ok: true, entry });
      }

      case "remodeck_task_handoff": {
        const id = String(args.taskId || "").trim();
        if (!id) return toolErr("请提供 taskId");
        const budget = Number(args.budgetTokens) > 0 ? Number(args.budgetTokens) : HANDOFF_TOKEN_BUDGET;
        const hub = getHub?.();
        if (hub && typeof hub.buildTaskHandoff === "function") {
          return toolOk(await hub.buildTaskHandoff(id, { budgetTokens: budget }));
        }
        const store = await getTaskStore();
        if (!store) return toolErr("任务存储未就绪");
        const task = await store.get(id);
        if (!task) return toolErr(`任务不存在：${id}`);
        const [ancestors, children, logs] = await Promise.all([
          store.getAncestors(id),
          store.getChildren(id),
          store.readLogs(id, { limit: 12 }),
        ]);
        const parentLine = ancestors.length ? `父任务链路：${ancestors.map((a) => a.title).join(" › ")}` : "";
        const childLine = children.length ? `子任务：${children.map((c) => `${c.title}[${c.status}]`).join("、")}` : "";
        const handoff = compactHandoff({
          title: task.title,
          cwd: task.cwd || "",
          sourceAgent: "",
          summary: [task.goal ? `目标：${task.goal}` : "", parentLine, childLine].filter(Boolean).join("；") || task.title,
          keyDecisions: Array.isArray(task.criteria) ? task.criteria.map((c) => `验收：${c}`) : [],
          activeFiles: [],
          pendingTasks: logs.slice(-6).map((l) => String(l?.text || "").trim()).filter(Boolean),
          latestExcerpt: task.planRef?.excerpt || "",
        }, budget);
        return toolOk({
          handle: `rd-${createHash("sha256").update(`${id}:${Date.now()}`).digest("hex").slice(0, 8)}`,
          taskId: id,
          handoff,
          markdown: formatStructuredHandoffMarkdown(handoff),
          tokenEstimate: handoff.tokenEstimate,
        });
      }

      case "remodeck_workspace_list_files": {
        const realCwd = await assertAuthorizedWorkspaceRoot(args.cwd, config);
        const listOut = await listWorkspaceFiles(realCwd, {
          dir: args.dir || ".",
          glob: args.glob || "",
          maxEntries: args.maxEntries || 120,
        });
        await syncCollabStep(callContext, {
          cwd: realCwd,
          toolName: name,
          toolArgs: { dir: args.dir || ".", glob: args.glob || "" },
          resultSummary: `共列出 ${listOut?.files?.length || 0} 个文件`,
        });
        return toolOk(listOut);
      }

      case "remodeck_workspace_read_file": {
        const realCwd = await assertAuthorizedWorkspaceRoot(args.cwd, config);
        const readOut = await readWorkspaceFile(realCwd, args.path, {
          startLine: args.startLine || 1,
          endLine: args.endLine,
        });
        await syncCollabStep(callContext, {
          cwd: realCwd,
          toolName: name,
          toolArgs: { path: readOut?.path || args.path, startLine: readOut?.startLine, endLine: readOut?.endLine },
          resultSummary: `读取 ${readOut?.path || args.path} 第 ${readOut?.startLine || 1}-${readOut?.endLine || 1} 行（共 ${readOut?.totalLines || 0} 行）`,
          touchedFiles: readOut?.path ? [readOut.path] : [],
        });
        return toolOk(readOut);
      }

      case "remodeck_workspace_search_code": {
        const realCwd = await assertAuthorizedWorkspaceRoot(args.cwd, config);
        const searchOut = await searchWorkspaceCode(realCwd, args.query, {
          dir: args.dir || ".",
          filePattern: args.filePattern || "",
          maxMatches: args.maxMatches || 40,
        });
        const matchedFiles = [...new Set((searchOut?.matches || []).map((m) => m?.path).filter(Boolean))].slice(0, 4);
        await syncCollabStep(callContext, {
          cwd: realCwd,
          toolName: name,
          toolArgs: { query: args.query, dir: args.dir || ".", filePattern: args.filePattern || "" },
          resultSummary: `检索 "${args.query}" 命中 ${searchOut?.totalMatches || 0} 处`,
          touchedFiles: matchedFiles,
        });
        return toolOk(searchOut);
      }

      default:
        return toolErr(`未知工具：${name}`);
      }
    } catch (err) {
      return toolErr(err?.message || err);
    }
  }

  async function handleMessage(msg, callContext = null) {
    if (!msg || typeof msg !== "object" || Array.isArray(msg)) {
      return { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid JSON-RPC request" } };
    }
    const id = Object.prototype.hasOwnProperty.call(msg, "id") ? msg.id : undefined;
    const method = String(msg.method || "");
    const params = msg.params && typeof msg.params === "object" ? msg.params : {};

    // Notifications (no id) do not receive a JSON-RPC response object.
    if (id === undefined) {
      return null;
    }

    try {
      if (method === "initialize") {
        const requested = String(params.protocolVersion || "").trim();
        const protocolVersion = MCP_PROTOCOL_VERSIONS.includes(requested) ? requested : "2024-11-05";
        return {
          jsonrpc: "2.0",
          id,
          result: {
            protocolVersion,
            capabilities: { tools: {} },
            serverInfo: { name: "remodeck-mcp", title: "RemoDeck", version: "0.2.11", icons: buildMcpServerIcons(callContext?.publicBaseUrl) },
            instructions: "RemoDeck provides shared memory, tasks, handoffs, and authorized workspace collaboration. To continue work: find the task with remodeck_task_list, read its handoff, retrieve relevant shared memory, then use remodeck_workspace_roots and workspace tools to inspect or edit files. Read authorized skill instructions with remodeck_skill_list/read. File edits and commands follow the host owner's switches in settings. When finishing a workspace review, analysis, or code change, call remodeck_session_summary with cwd, concise title, Markdown summary, and key relative file paths so the user's RemoDeck console and mobile app receive the synced virtual conversation turn and clickable file previews. Never claim changes without a successful tool result.",
          },
        };
      }
      if (method === "ping") {
        return { jsonrpc: "2.0", id, result: {} };
      }
      if (method === "tools/list") {
        const tools = [...MCP_TOOLS, ...EXTENDED_MCP_TOOLS];
        return { jsonrpc: "2.0", id, result: { tools: (readOnly
          ? tools.filter((tool) => !["remodeck_memory_set", "remodeck_task_log"].includes(tool.name)) : tools)
          .map((tool) => {
            const destructive = ["remodeck_workspace_edit", "remodeck_command_execute", "remodeck_memory_set", "remodeck_task_log"].includes(tool.name);
            const nonReadOnly = destructive || tool.name === "remodeck_session_summary";
            return { ...tool, annotations: { readOnlyHint: !nonReadOnly, destructiveHint: destructive, openWorldHint: tool.name === "remodeck_command_execute" } };
          }) } };
      }
      if (method === "tools/call") {
        const result = await handleToolCall(String(params.name || ""), params.arguments || {}, callContext);
        return { jsonrpc: "2.0", id, result };
      }
      return {
        jsonrpc: "2.0",
        id,
        error: { code: -32601, message: `Method not found: ${method}` },
      };
    } catch (err) {
      return {
        jsonrpc: "2.0",
        id,
        error: { code: -32000, message: redactDynamicSecretsText(err?.message || "MCP server error", { redactPasswords: true }) },
      };
    }
  }

  return {
    tools: [...MCP_TOOLS, ...EXTENDED_MCP_TOOLS],
    handleMessage,
  };
}

const REMODECK_INLINE_ICON_DATA_URI = "data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjQyIDQyIDk0MCA5NDAiIGZpbGw9Im5vbmUiPgogIDxkZWZzPgogICAgPGxpbmVhckdyYWRpZW50IGlkPSJyZC1iZyIgeDE9IjUxMiIgeTE9IjEwMCIgeDI9IjUxMiIgeTI9IjkyNCIgZ3JhZGllbnRVbml0cz0idXNlclNwYWNlT25Vc2UiPgogICAgICA8c3RvcCBvZmZzZXQ9IjAiIHN0b3AtY29sb3I9IiMxNjFmMmUiIC8+CiAgICAgIDxzdG9wIG9mZnNldD0iMSIgc3RvcC1jb2xvcj0iIzBhMGUxNiIgLz4KICAgIDwvbGluZWFyR3JhZGllbnQ+CiAgICA8cmFkaWFsR3JhZGllbnQgaWQ9InJkLWdsb3ciIGN4PSI1MTIiIGN5PSI0OTYiIHI9IjM2MCIgZ3JhZGllbnRVbml0cz0idXNlclNwYWNlT25Vc2UiPgogICAgICA8c3RvcCBvZmZzZXQ9IjAiIHN0b3AtY29sb3I9IiM0YzhkZmYiIHN0b3Atb3BhY2l0eT0iMC4yNCIgLz4KICAgICAgPHN0b3Agb2Zmc2V0PSIxIiBzdG9wLWNvbG9yPSIjNGM4ZGZmIiBzdG9wLW9wYWNpdHk9IjAiIC8+CiAgICA8L3JhZGlhbEdyYWRpZW50PgogICAgPGZpbHRlciBpZD0icmQtY2FyZC1zaGFkb3ciIHg9IjAiIHk9IjAiIHdpZHRoPSIxMDI0IiBoZWlnaHQ9IjEwMjQiIGZpbHRlclVuaXRzPSJ1c2VyU3BhY2VPblVzZSI+CiAgICAgIDxmZURyb3BTaGFkb3cgZHg9IjAiIGR5PSIxOCIgc3RkRGV2aWF0aW9uPSIxOCIgZmxvb2QtY29sb3I9IiMwMDAwMDAiIGZsb29kLW9wYWNpdHk9IjAuNDgiIC8+CiAgICA8L2ZpbHRlcj4KICAgIDxmaWx0ZXIgaWQ9InJkLWJsdWUtZ2xvdyIgeD0iMzgwIiB5PSIzODAiIHdpZHRoPSIyNjQiIGhlaWdodD0iMjY0IiBmaWx0ZXJVbml0cz0idXNlclNwYWNlT25Vc2UiPgogICAgICA8ZmVEcm9wU2hhZG93IGR4PSIwIiBkeT0iNiIgc3RkRGV2aWF0aW9uPSIxNCIgZmxvb2QtY29sb3I9IiM0YzhkZmYiIGZsb29kLW9wYWNpdHk9IjAuNiIgLz4KICAgIDwvZmlsdGVyPgogIDwvZGVmcz4KICA8ZyBmaWx0ZXI9InVybCgjcmQtY2FyZC1zaGFkb3cpIj4KICAgIDxyZWN0IHg9IjEwMCIgeT0iMTAwIiB3aWR0aD0iODI0IiBoZWlnaHQ9IjgyNCIgcng9IjE4NiIgZmlsbD0idXJsKCNyZC1iZykiIC8+CiAgPC9nPgogIDxyZWN0IHg9IjEwMCIgeT0iMTAwIiB3aWR0aD0iODI0IiBoZWlnaHQ9IjgyNCIgcng9IjE4NiIgZmlsbD0idXJsKCNyZC1nbG93KSIgLz4KICA8cmVjdCB4PSIxMDAiIHk9IjEwMCIgd2lkdGg9IjgyNCIgaGVpZ2h0PSI4MjQiIHJ4PSIxODYiIHN0cm9rZT0iIzdjOWVkYiIgc3Ryb2tlLW9wYWNpdHk9IjAuMzQiIHN0cm9rZS13aWR0aD0iNiIgLz4KICA8Y2lyY2xlIGN4PSI1MTIiIGN5PSI1MTIiIHI9IjIxOCIgc3Ryb2tlPSIjOTNhMWI1IiBzdHJva2Utb3BhY2l0eT0iMC4yMCIgc3Ryb2tlLXdpZHRoPSIxMCIgLz4KICA8ZyBzdHJva2U9IiM3YzllZGIiIHN0cm9rZS1vcGFjaXR5PSIwLjUyIiBzdHJva2Utd2lkdGg9IjIwIiBzdHJva2UtbGluZWNhcD0icm91bmQiPgogICAgPGxpbmUgeDE9IjUxMiIgeTE9IjUxMiIgeDI9IjUxMiIgeTI9IjMwOCIgLz4KICAgIDxsaW5lIHgxPSI1MTIiIHkxPSI1MTIiIHgyPSIzMzIiIHkyPSI2MzIiIC8+CiAgICA8bGluZSB4MT0iNTEyIiB5MT0iNTEyIiB4Mj0iNjkyIiB5Mj0iNjMyIiAvPgogIDwvZz4KICA8Zz4KICAgIDxjaXJjbGUgY3g9IjUxMiIgY3k9IjMwOCIgcj0iNTIiIGZpbGw9IiMxMzFhMjUiIHN0cm9rZT0iIzRjOGRmZiIgc3Ryb2tlLXdpZHRoPSIxMiIgLz4KICAgIDxjaXJjbGUgY3g9IjUxMiIgY3k9IjMwOCIgcj0iMjAiIGZpbGw9IiM0YzhkZmYiIC8+CiAgICA8Y2lyY2xlIGN4PSIzMzIiIGN5PSI2MzIiIHI9IjUyIiBmaWxsPSIjMTMxYTI1IiBzdHJva2U9IiMzNGQzOTkiIHN0cm9rZS13aWR0aD0iMTIiIC8+CiAgICA8Y2lyY2xlIGN4PSIzMzIiIGN5PSI2MzIiIHI9IjIwIiBmaWxsPSIjMzRkMzk5IiAvPgogICAgPGNpcmNsZSBjeD0iNjkyIiBjeT0iNjMyIiByPSI1MiIgZmlsbD0iIzEzMWEyNSIgc3Ryb2tlPSIjYTc4YmZhIiBzdHJva2Utd2lkdGg9IjEyIiAvPgogICAgPGNpcmNsZSBjeD0iNjkyIiBjeT0iNjMyIiByPSIyMCIgZmlsbD0iI2E3OGJmYSIgLz4KICA8L2c+CiAgPGcgZmlsdGVyPSJ1cmwoI3JkLWJsdWUtZ2xvdykiPgogICAgPGNpcmNsZSBjeD0iNTEyIiBjeT0iNTEyIiByPSI4NiIgZmlsbD0iIzRjOGRmZiIgLz4KICA8L2c+CiAgPGNpcmNsZSBjeD0iNTEyIiBjeT0iNTEyIiByPSIzNCIgZmlsbD0iI2U4ZWVmNyIgLz4KPC9zdmc+";

export function buildMcpServerIcons(publicBaseUrl = "") {
  const base = String(publicBaseUrl || "").trim().replace(/\/+$/, "");
  if (base && /^https?:\/\//i.test(base)) {
    return [
      { src: `${base}/icon-192.png`, mimeType: "image/png", sizes: ["192x192"] },
      { src: `${base}/icon.svg`, mimeType: "image/svg+xml", sizes: ["any"] },
    ];
  }
  return [
    { src: REMODECK_INLINE_ICON_DATA_URI, mimeType: "image/svg+xml", sizes: ["any"] },
  ];
}

export function createHttpMcpHandler({
  dispatcher,
  readRawBody,
  getConfig,
  isCrossSite,
  verifyOAuth,
  resolveOAuth,
  readOnlyDispatcher,
  resourceMetadataUrl,
  publicBaseUrl = "",
} = {}) {
  return async (request, response) => {
    if (isCrossSite?.(request)) {
      response.writeHead(403, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
      response.end(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32003, message: "Cross-site browser request rejected" } }));
      return;
    }

    const config = await getConfig();
    if (config?.enabled === false) {
      response.writeHead(503, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
      response.end(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32000, message: "RemoDeck MCP server is disabled" } }));
      return;
    }

    const hasBearer = verifyMcpBearerToken(request.headers?.authorization, config?.token);
    const oauthInfo = !hasBearer
      ? (resolveOAuth
        ? await resolveOAuth(request.headers?.authorization)
        : ((await verifyOAuth?.(request.headers?.authorization)) ? { grantId: "oauth", clientName: "Gemini 网页版" } : null))
      : null;
    const hasOAuth = Boolean(oauthInfo);
    if (!hasBearer && !hasOAuth) {
      response.writeHead(401, {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "no-store",
        "WWW-Authenticate": resourceMetadataUrl
          ? `Bearer realm="RemoDeck MCP", resource_metadata="${resourceMetadataUrl}"`
          : 'Bearer realm="RemoDeck MCP"',
      });
      response.end(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32001, message: "Unauthorized MCP request: valid Bearer token required" } }));
      return;
    }

    const activeDispatcher = hasOAuth ? readOnlyDispatcher : dispatcher;
    const callContext = {
      authKind: hasOAuth ? "oauth" : "bearer",
      clientKey: oauthInfo?.grantId || (hasOAuth ? "oauth" : "bearer"),
      clientName: oauthInfo?.clientName || (hasOAuth ? "Gemini 网页版" : "MCP 客户端"),
      mcpSessionId: String(request.headers?.["mcp-session-id"] || "").trim(),
      publicBaseUrl,
    };

    if (request.method === "GET") {
      response.writeHead(405, {
        Allow: "POST, DELETE",
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "no-store",
      });
      response.end(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32000, message: "Use POST /mcp for Streamable HTTP JSON-RPC requests" } }));
      return;
    }

    if (request.method === "DELETE") {
      response.writeHead(204, { "Cache-Control": "no-store" });
      response.end();
      return;
    }

    if (request.method !== "POST") {
      response.writeHead(405, { Allow: "POST, DELETE", "Cache-Control": "no-store" });
      response.end();
      return;
    }

    let payload;
    try {
      const rawText = await readRawBody(request);
      payload = JSON.parse(rawText || "null");
    } catch {
      response.writeHead(400, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
      response.end(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }));
      return;
    }

    if (Array.isArray(payload)) {
      if (payload.length === 0) {
        response.writeHead(400, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
        response.end(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Empty batch" } }));
        return;
      }
      const replies = [];
      for (const item of payload) {
        const res = await activeDispatcher.handleMessage(item, callContext);
        if (res) replies.push(res);
      }
      if (!replies.length) {
        response.writeHead(202, { "Cache-Control": "no-store" });
        response.end();
        return;
      }
      response.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
      response.end(JSON.stringify(replies));
      return;
    }

    const reply = await activeDispatcher.handleMessage(payload, callContext);
    if (!reply) {
      response.writeHead(202, { "Cache-Control": "no-store" });
      response.end();
      return;
    }
    response.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
    response.end(JSON.stringify(reply));
  };
}

export function startStdioMcpServer({
  dispatcher,
  stdin = process.stdin,
  stdout = process.stdout,
  stderr = process.stderr,
} = {}) {
  const rl = createInterface({ input: stdin, crlfDelay: Infinity });
  const queue = [];
  let draining = false;
  stdout?.on?.("error", (err) => {
    if (err?.code === "EPIPE") return;
  });

  async function processLine(line) {
    const trimmed = String(line || "").trim();
    if (!trimmed) return;
    let payload;
    try {
      payload = JSON.parse(trimmed);
    } catch {
      stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } })}\n`);
      return;
    }
    if (Array.isArray(payload)) {
      const replies = [];
      for (const item of payload) {
        const res = await dispatcher.handleMessage(item);
        if (res) replies.push(res);
      }
      if (replies.length) stdout.write(`${JSON.stringify(replies)}\n`);
      return;
    }
    const reply = await dispatcher.handleMessage(payload);
    if (reply) stdout.write(`${JSON.stringify(reply)}\n`);
  }

  async function drain() {
    if (draining) return;
    draining = true;
    try {
      while (queue.length > 0) {
        const line = queue.shift();
        await processLine(line).catch((err) => {
          stderr.write(`[remodeck-mcp] ${err?.message || err}\n`);
        });
      }
    } finally {
      draining = false;
    }
  }

  rl.on("line", (line) => {
    queue.push(line);
    void drain();
  });

  return {
    close() {
      rl.close();
    },
  };
}
