import { createHash, randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { mkdir, readFile, realpath, rename, stat, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, resolve } from "node:path";
import { formatCompositeThreadId } from "../composite-id.mjs";
import { hasValidImageMagic } from "../file-preview.mjs";
import { defaultDataDir } from "../instance-identity.mjs";
import { isBypassPermissionMode, normalizePermissionMode } from "../permissions.mjs";
import {
  isSubpathOrEqual,
  killProcessTreeCrossPlatform,
  prepareCrossPlatformSpawn,
  resolveExecutableCrossPlatform,
  resolveUserHome,
} from "../platform.mjs";
import { cleanPreviewText, displayThreadTitle } from "../thread-display.mjs";
import {
  AntigravityAcpClient,
  createAcpPermissionResponse,
  normalizeAcpPermissionRequest,
} from "./antigravity-acp-client.mjs";
import { resolveAcpCliExecutable } from "./generic-acp-catalog.mjs";

function isSessionLoadUnsupportedError(error) {
  if (!error) return false;
  if (Number(error.code) === -32601) return true;
  const msg = String(error.message || "");
  return /method not found|not implemented|unsupported|load.?session|session\/load/i.test(msg);
}

function isActiveAcpPromptError(error) {
  return /already has an active acp prompt/i.test(String(error?.message || ""));
}

const ACP_INLINE_IMAGE_EXT_BY_SUBTYPE = {
  png: ".png",
  jpg: ".jpg",
  jpeg: ".jpg",
  webp: ".webp",
  gif: ".gif",
  "svg+xml": ".svg",
};

async function persistAcpUserImagePart(image, { cacheRoot = "", threadKey = "" } = {}) {
  const rawUrl = typeof image === "string" ? image : (image?.dataUrl || image?.url || "");
  const name = (typeof image === "object" && String(image?.name || "").trim()) || "图片";
  if (!cacheRoot || !threadKey || rawUrl.length <= 64 * 1024) {
    return { type: "image", url: rawUrl, ...(name !== "图片" ? { name } : {}) };
  }
  const match = rawUrl.match(/^data:image\/(png|jpe?g|webp|gif|svg\+xml);base64,([A-Za-z0-9+/=\s]+)$/i);
  const ext = match ? ACP_INLINE_IMAGE_EXT_BY_SUBTYPE[match[1].toLowerCase()] : "";
  if (!ext) return { type: "image", url: rawUrl };
  const bytes = Buffer.from(match[2], "base64");
  if (!bytes.length || !hasValidImageMagic(bytes.subarray(0, ext === ".svg" ? 4096 : 12), ext)) {
    return { type: "image", url: rawUrl };
  }
  const scopeHash = createHash("sha256").update(String(threadKey)).digest("hex").slice(0, 16);
  const digest = createHash("sha256").update(bytes).digest("hex").slice(0, 24);
  const dir = resolve(cacheRoot, "inline", scopeHash);
  const filePath = resolve(dir, `inline-${digest}${ext}`);
  const exists = await stat(filePath).then((st) => st.isFile()).catch(() => false);
  if (!exists) {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    await writeFile(filePath, bytes, { mode: 0o600 });
  }
  return { type: "localImage", path: filePath, name };
}

function shouldRecycleClientOnPromptError(error) {
  if (!error) return false;
  return (
    error.code === "request_timeout"
    || /ACP 请求超时 \(session\/prompt\)/.test(String(error.message || ""))
    || isActiveAcpPromptError(error)
  );
}

function buildResumeContextPrompt(thread, latestText) {
  const turns = Array.isArray(thread?.turns) ? thread.turns : [];
  if (!turns.length) return String(latestText || "");
  const snippets = [];
  for (const turn of turns.slice(-4)) {
    const items = Array.isArray(turn?.items) ? turn.items : [];
    const userMsg = items.find((i) => i?.type === "userMessage");
    const userText = Array.isArray(userMsg?.content)
      ? userMsg.content.filter((c) => c?.type === "text" && c.text).map((c) => c.text).join("\n")
      : String(userMsg?.text || "");
    const agentText = items
      .filter((i) => i?.type === "agentMessage" && i.text)
      .map((i) => i.text)
      .join("\n");
    if (userText.trim()) snippets.push(`用户：${userText.trim().slice(0, 400)}`);
    if (agentText.trim()) snippets.push(`助手：${agentText.trim().slice(0, 600)}`);
  }
  if (!snippets.length) return String(latestText || "");
  return `以下是同一会话之前的上下文摘要，请衔接继续处理当前请求：\n\n${snippets.join("\n")}\n\n---\n当前请求：\n${String(latestText || "")}`;
}

export class GenericAcpClient extends AntigravityAcpClient {
  #terminals = new Map();
  #env;
  #authorize;
  #spawn;
  #agentName;

  constructor({
    executable,
    args = ["--acp"],
    cwd,
    env = process.env,
    agentName = "ACP Agent",
    clientCapabilities = { fs: { readTextFile: true, writeTextFile: true }, terminal: true },
    authorize = async () => false,
    spawnImpl = spawn,
    promptTimeoutMs,
  } = {}) {
    super({
      executable,
      env,
      spawnImpl,
      agentName,
      launch: { args: [...args], cwd, env },
      clientCapabilities,
      promptTimeoutMs,
    });
    this.#env = env;
    this.#authorize = authorize;
    this.#spawn = spawnImpl;
    this.#agentName = agentName;
  }

  async #checkPath(targetPath, thread) {
    if (!isAbsolute(targetPath || "")) {
      throw new Error(`${this.#agentName} 文件或工作目录必须是绝对路径`);
    }
    if (isBypassPermissionMode(thread.permissionMode)) return;
    const root = await realpath(thread.cwd);
    const resolvedTarget = await realpath(targetPath).catch(async (error) => {
      if (error.code !== "ENOENT") throw error;
      return resolve(await realpath(dirname(targetPath)), targetPath.slice(dirname(targetPath).length + 1));
    });
    if (!isSubpathOrEqual(root, resolvedTarget)) {
      throw new Error(`${this.#agentName} 请求超出当前项目目录，请调整权限后重试`);
    }
  }

  async handleClientRequest(msg, thread, expectedSessionId = "") {
    const p = msg.params || {};
    const validSessionId = expectedSessionId || thread?.rawId || "";
    try {
      if (!thread || (p.sessionId && validSessionId && p.sessionId !== validSessionId && p.sessionId !== thread.rawId)) {
        throw new Error(`${this.#agentName} 会话不匹配`);
      }
      let result;
      if (msg.method === "fs/read_text_file" || msg.method === "fs/write_text_file") {
        await this.#checkPath(p.path, thread);
        if (msg.method === "fs/read_text_file") {
          const text = await readFile(p.path, "utf8");
          const start = Math.max(0, (Number(p.line) || 1) - 1);
          result = {
            content: p.line || p.limit
              ? text.split(/(?<=\n)/).slice(start, p.limit == null ? undefined : start + Number(p.limit)).join("")
              : text,
          };
        } else {
          if (["safe", "plan"].includes(thread.permissionMode)) {
            throw new Error(`当前 ${this.#agentName} 权限模式不允许写文件`);
          }
          await writeFile(p.path, String(p.content ?? ""), "utf8");
          result = {};
        }
      } else if (msg.method === "terminal/create") {
        const cwd = p.cwd || thread.cwd;
        await this.#checkPath(cwd, thread);
        if (thread.permissionMode === "plan") {
          throw new Error(`${this.#agentName} 规划模式不允许执行终端命令`);
        }
        if (!isBypassPermissionMode(thread.permissionMode) && !(await this.#authorize(msg, thread))) {
          throw new Error(`用户拒绝执行 ${this.#agentName} 命令`);
        }
        const commandEnv = { ...this.#env };
        for (const entry of p.env || []) commandEnv[entry.name] = entry.value;
        const launch = prepareCrossPlatformSpawn(p.command, p.args || [], {
          cwd,
          env: commandEnv,
          stdio: ["ignore", "pipe", "pipe"],
        });
        const proc = this.#spawn(launch.command, launch.args, launch.options);
        const terminalId = randomUUID();
        const term = { proc, output: "", truncated: false, exitStatus: null, sessionId: String(p.sessionId || "") };
        const publish = () => {
          if (term.sessionId) this.touchSessionPrompt(term.sessionId);
          this.emit("terminalOutput", {
            terminalId,
            command: [p.command, ...(p.args || [])].join(" "),
            output: term.output,
            exitStatus: term.exitStatus,
          });
        };
        const limit = Math.max(1, Math.min(Number(p.outputByteLimit) || 64 * 1024, 1024 * 1024));
        const append = (chunk) => {
          term.output += chunk;
          while (Buffer.byteLength(term.output) > limit) {
            const excess = Buffer.byteLength(term.output) - limit;
            const bytes = Buffer.from(term.output);
            let start = excess;
            while (start < bytes.length && (bytes[start] & 0xc0) === 0x80) start += 1;
            term.output = bytes.subarray(start).toString("utf8");
            term.truncated = true;
          }
          publish();
        };
        proc.stdout.setEncoding("utf8").on("data", append);
        proc.stderr.setEncoding("utf8").on("data", append);
        term.done = new Promise((done) => {
          proc.once("close", (exitCode, signal) => {
            term.exitStatus = { exitCode, signal };
            publish();
            done(term.exitStatus);
          });
          proc.once("error", () => {
            term.exitStatus = { exitCode: 1, signal: null };
            done(term.exitStatus);
          });
        });
        await new Promise((done, fail) => {
          proc.once("spawn", done);
          proc.once("error", fail);
        });
        this.#terminals.set(terminalId, term);
        publish();
        result = { terminalId };
      } else if (msg.method.startsWith("terminal/")) {
        const term = this.#terminals.get(p.terminalId);
        if (!term) throw new Error(`${this.#agentName} 终端不存在或已释放`);
        if (msg.method === "terminal/output") {
          result = {
            output: term.output,
            truncated: term.truncated,
            ...(term.exitStatus ? { exitStatus: term.exitStatus } : {}),
          };
        } else if (msg.method === "terminal/wait_for_exit") {
          result = await term.done;
        } else if (["terminal/kill", "terminal/release"].includes(msg.method)) {
          if (!term.exitStatus) killProcessTreeCrossPlatform(term.proc);
          if (msg.method === "terminal/release") this.#terminals.delete(p.terminalId);
          result = {};
        }
      }
      if (result === undefined) {
        this.respondError(msg.id, -32601, `不支持的 ${this.#agentName} 客户端方法：${msg.method}`);
        return;
      }
      this.respond(msg.id, result);
    } catch (error) {
      this.respondError(msg.id, -32000, error.message);
    }
  }

  async close() {
    for (const term of this.#terminals.values()) {
      if (!term.exitStatus) killProcessTreeCrossPlatform(term.proc);
    }
    this.#terminals.clear();
    await super.close();
  }

  async cancel(sessionId) {
    for (const term of this.#terminals.values()) {
      if (!term.exitStatus) killProcessTreeCrossPlatform(term.proc);
    }
    await super.cancel(sessionId);
  }
}

export class GenericAcpProvider {
  id;
  label;
  short;
  spec;
  isGenericAcp = true;
  threadsFile;

  #env;
  #dataDir;
  #resolveImpl;
  #spawnImpl;
  #loaded;
  #writes = Promise.resolve();
  #threads = new Map();
  #clients = new Map();
  #busyClients = new Set();
  #idleClientTtlMs;
  #maxClients;
  #promptTimeoutMs;
  #idleClientTimer;
  #runtimeSessionIds = new Map();
  #active = new Map();
  #operations = new Map();
  #discoveredModels = [];
  #onEvent;
  #onServerRequest;
  #resolveMcpServers;

  constructor({
    spec,
    env = process.env,
    dataDir = defaultDataDir(env),
    onEvent = () => {},
    onServerRequest = () => {},
    resolveImpl = resolveExecutableCrossPlatform,
    spawnImpl = spawn,
    resolveMcpServers = null,
    idleClientTtlMs = Number(env.AGENT_CONTROL_ACP_IDLE_TTL_MS ?? 10 * 60 * 1000),
    maxClients = Number(env.AGENT_CONTROL_ACP_MAX_CLIENTS ?? 3),
    promptTimeoutMs,
  } = {}) {
    if (!spec?.id) {
      throw new Error("GenericAcpProvider requires a valid spec.id");
    }
    this.spec = { ...spec };
    this.id = spec.id;
    this.label = spec.label || spec.id;
    this.short = spec.short || this.label;
    this.#env = env;
    this.#dataDir = dataDir;
    this.#resolveImpl = resolveImpl;
    this.#spawnImpl = spawnImpl;
    this.#idleClientTtlMs = idleClientTtlMs;
    this.#maxClients = maxClients;
    this.#promptTimeoutMs = promptTimeoutMs;
    this.#resolveMcpServers = typeof resolveMcpServers === "function" ? resolveMcpServers : null;
    this.threadsFile = resolve(dataDir, `acp-threads-${this.id}.json`);
    this.setCallbacks({ onEvent, onServerRequest });
  }

  #sessionMcpServers() {
    if (typeof this.#resolveMcpServers !== "function") return [];
    const list = this.#resolveMcpServers(this.id);
    return Array.isArray(list) ? list : [];
  }

  setCallbacks({ onEvent, onServerRequest } = {}) {
    if (onEvent) this.#onEvent = onEvent;
    if (onServerRequest) this.#onServerRequest = onServerRequest;
  }

  updateSpec(nextSpec = {}) {
    this.spec = { ...this.spec, ...nextSpec, id: this.id };
    this.label = this.spec.label || this.id;
    this.short = this.spec.short || this.label;
  }

  #childEnv() {
    if (!this.spec?.env || !Object.keys(this.spec.env).length) return this.#env;
    return { ...this.#env, ...this.spec.env };
  }

  #profile(profileId = "default") {
    if (profileId !== "default") {
      throw Object.assign(new Error(`未知的 ${this.label} 实例`), { status: 404 });
    }
    const executable = resolveAcpCliExecutable(this.spec, {
      env: this.#env,
      resolveImpl: this.#resolveImpl,
    }) || "";
    const installed = Boolean(executable);
    return {
      id: "default",
      provider: this.id,
      label: this.label,
      home: this.#dataDir,
      executable,
      installed,
      online: installed,
      autoDiscovered: Boolean(this.spec.autoDiscovered),
      customConfigured: Boolean(this.spec.customConfigured),
      protocol: "acp",
      account: { label: installed ? "本机 CLI 自动接入" : "未安装" },
    };
  }

  async refreshProfiles() {
    return [this.#profile()];
  }

  async listProfiles() {
    return this.refreshProfiles();
  }

  async listModels(profileId = "default") {
    this.#profile(profileId);
    let source = [];
    if (this.#discoveredModels.length) {
      source = this.#discoveredModels;
    } else if (Array.isArray(this.spec.models) && this.spec.models.length) {
      source = this.spec.models;
    } else {
      source = [{
        id: "default",
        model: "default",
        displayName: "默认模型 (Auto)",
        provider: this.id,
        isDefault: true,
        defaultReasoningEffort: "",
        supportedReasoningEfforts: [],
      }];
    }
    return source.map((item) => ({ ...item, provider: this.id, profileId }));
  }

  #captureDiscoveredModels(sessionPayload) {
    if (!sessionPayload || typeof sessionPayload !== "object") return;
    const candidates = [];
    const avail = sessionPayload.models?.availableModels;
    if (Array.isArray(avail) && avail.length) {
      const currentId = String(sessionPayload.models?.currentModelId || "").trim();
      for (const m of avail) {
        const id = String(m?.modelId || m?.id || "").trim();
        if (!id) continue;
        candidates.push({
          id,
          model: id,
          displayName: String(m?.name || m?.displayName || id),
          provider: this.id,
          isDefault: currentId ? id === currentId : candidates.length === 0,
          defaultReasoningEffort: "",
          supportedReasoningEfforts: [],
        });
      }
    } else if (Array.isArray(sessionPayload.configOptions)) {
      const modelOpt = sessionPayload.configOptions.find(
        (opt) => opt?.id === "model" || opt?.category === "model",
      );
      if (Array.isArray(modelOpt?.options)) {
        const currentVal = String(modelOpt.currentValue || "").trim();
        for (const opt of modelOpt.options) {
          const id = String(opt?.value || opt?.id || "").trim();
          if (!id) continue;
          candidates.push({
            id,
            model: id,
            displayName: String(opt?.name || opt?.label || id),
            provider: this.id,
            isDefault: currentVal ? id === currentVal : candidates.length === 0,
            defaultReasoningEffort: "",
            supportedReasoningEfforts: [],
          });
        }
      }
    }
    if (candidates.length) {
      this.#discoveredModels = candidates;
    }
  }

  async #load() {
    if (!this.#loaded) {
      this.#loaded = (async () => {
        const raw = await readFile(this.threadsFile, "utf8").catch((error) => {
          if (error.code !== "ENOENT") throw error;
          return "";
        });
        if (!raw) return;
        const parsed = JSON.parse(raw);
        for (const thread of parsed?.threads || []) {
          if (thread?.rawId) this.#threads.set(thread.rawId, thread);
        }
      })();
    }
    await this.#loaded;
  }

  #save() {
    const json = JSON.stringify({ version: 1, threads: [...this.#threads.values()] });
    this.#writes = this.#writes.catch(() => {}).then(async () => {
      await mkdir(dirname(this.threadsFile), { recursive: true, mode: 0o700 });
      await writeFile(`${this.threadsFile}.tmp`, json, { mode: 0o600 });
      await rename(`${this.threadsFile}.tmp`, this.threadsFile);
    });
    return this.#writes;
  }

  #summary(thread, includeTurns = false) {
    const { turns, ...summary } = thread;
    return {
      ...summary,
      id: formatCompositeThreadId(this.id, "default", thread.rawId),
      provider: this.id,
      providerLabel: this.label,
      profileId: "default",
      profileLabel: this.label,
      title: displayThreadTitle(thread),
      live: this.#active.has(thread.rawId),
      ...(includeTurns ? { turns } : {}),
    };
  }

  #emit(type, rawId, payload) {
    this.#onEvent({
      type,
      provider: this.id,
      profileId: "default",
      rawId,
      threadId: formatCompositeThreadId(this.id, "default", rawId),
      ...payload,
    });
  }

  #runtimeSessionIdFor(rawId) {
    return this.#runtimeSessionIds.get(rawId) || rawId;
  }

  #syncIdleClientTimer() {
    if (!this.#clients.size || !(this.#idleClientTtlMs > 0)) {
      clearInterval(this.#idleClientTimer);
      this.#idleClientTimer = null;
    } else if (!this.#idleClientTimer) {
      this.#idleClientTimer = setInterval(() => {
        const cutoff = Date.now() - this.#idleClientTtlMs;
        for (const [rawId, entry] of this.#clients) {
          if (!this.#active.has(rawId) && !this.#busyClients.has(rawId) && entry.lastUsedAt <= cutoff) {
            void this.closeThreadClient(rawId);
          }
        }
      }, Math.min(this.#idleClientTtlMs, 30_000));
      this.#idleClientTimer.unref();
    }
  }

  async #client(thread) {
    const settings = JSON.stringify([thread.model, thread.reasoningEffort, thread.permissionMode]);
    const previous = this.#clients.get(thread.rawId);
    if (previous?.settings === settings && previous.client.isConnected) {
      previous.lastUsedAt = Date.now();
      return previous.client;
    }
    if (previous) {
      await this.closeThreadClient(thread.rawId);
    }

    const profile = this.#profile();
    if (!profile.installed) {
      throw Object.assign(
        new Error(`未安装 ${this.label} CLI${this.spec.manualHint ? `，${this.spec.manualHint}` : ""}`),
        { status: 503, code: "cli_not_installed" },
      );
    }

    const args = Array.isArray(this.spec.acpArgs) ? this.spec.acpArgs : ["--acp"];
    const client = new GenericAcpClient({
      executable: profile.executable,
      args,
      cwd: thread.cwd,
      env: this.#childEnv(),
      agentName: this.label,
      spawnImpl: this.#spawnImpl,
      promptTimeoutMs: this.#promptTimeoutMs,
      authorize: (msg) => new Promise((done) => {
        const id = `operation-${randomUUID()}`;
        this.#operations.set(id, { done, rawId: thread.rawId, thread });
        this.#onServerRequest({
          id,
          rawId: id,
          provider: this.id,
          profileId: "default",
          method: "client/operation",
          kind: "acpPermission",
          threadId: formatCompositeThreadId(this.id, "default", thread.rawId),
          title: `${this.label} 请求运行命令`,
          command: JSON.stringify({
            command: msg.params.command,
            args: msg.params.args || [],
            env: msg.params.env || [],
            cwd: msg.params.cwd || thread.cwd,
          }),
          options: [
            { optionId: "allow", name: "允许一次", kind: "allow_once" },
            { optionId: "deny", name: "拒绝", kind: "reject_once" },
          ],
          availableDecisions: ["accept", "decline"],
        });
      }),
    });

    client.on("sessionUpdate", (params) => this.#update(thread, params));
    client.on("terminalOutput", ({ terminalId, command, output, exitStatus }) => {
      const active = this.#active.get(thread.rawId);
      if (!active) return;
      const id = `terminal-${terminalId}`;
      let item = active.turn.items.find((entry) => entry.id === id);
      if (!item) {
        item = { id, type: "commandExecution", command };
        active.turn.items.push(item);
      }
      item.aggregatedOutput = output;
      item.status = exitStatus ? (exitStatus.exitCode === 0 ? "completed" : "failed") : "inProgress";
      if (exitStatus) {
        item.exitCode = exitStatus.exitCode;
        this.#emit("item_completed", thread.rawId, { turnId: active.turn.id, item });
      }
    });
    client.on("serverRequest", (msg) => {
      const runtimeSid = this.#runtimeSessionIdFor(thread.rawId);
      if (msg.method === "session/request_permission") {
        const request = {
          ...normalizeAcpPermissionRequest(msg),
          provider: this.id,
          profileId: "default",
          title: msg.params?.toolCall?.title || `${this.label} 请求授权`,
          threadId: formatCompositeThreadId(this.id, "default", thread.rawId),
          sessionId: thread.rawId,
          runtimeSessionId: runtimeSid,
        };
        if (thread.permissionMode === "plan") {
          client.respond(msg.id, createAcpPermissionResponse(request, { decision: "decline" }));
        } else if (isBypassPermissionMode(thread.permissionMode)) {
          client.respond(msg.id, createAcpPermissionResponse(request, { decision: "acceptForSession" }));
        } else {
          this.#onServerRequest(request);
        }
      } else {
        void client.handleClientRequest(msg, thread, runtimeSid).catch(() => {});
      }
    });

    client.once("exit", () => {
      const current = this.#clients.get(thread.rawId);
      if (current?.client === client) {
        this.#clients.delete(thread.rawId);
        this.#runtimeSessionIds.delete(thread.rawId);
        this.#syncIdleClientTimer();
      }
      for (const [opId, op] of [...this.#operations.entries()]) {
        if (op?.thread === thread || op?.rawId === thread.rawId) {
          this.#operations.delete(opId);
          try { op.done(false); } catch {}
        }
      }
    });

    this.#clients.set(thread.rawId, { client, settings, lastUsedAt: Date.now() });
    this.#syncIdleClientTimer();
    if (this.#maxClients > 0 && this.#clients.size > this.#maxClients) {
      const oldest = [...this.#clients.entries()].sort((a, b) => a[1].lastUsedAt - b[1].lastUsedAt);
      for (const [rawId] of oldest) {
        if (this.#clients.size <= this.#maxClients) break;
        if (rawId === thread.rawId || this.#active.has(rawId) || this.#busyClients.has(rawId)) continue;
        await this.closeThreadClient(rawId);
      }
    }
    return client;
  }

  #update(thread, params) {
    const incomingSid = String(params?.sessionId || "").trim();
    const expectedRuntimeSid = this.#runtimeSessionIdFor(thread.rawId);
    if (incomingSid && incomingSid !== thread.rawId && incomingSid !== expectedRuntimeSid) return;
    const active = this.#active.get(thread.rawId);
    if (!active) return;
    const update = params?.update || {};
    const type = update.sessionUpdate;
    active.seq += 1;

    if (type === "agent_message_chunk" || type === "agent_thought_chunk") {
      const thought = type === "agent_thought_chunk";
      const text = update.content?.text || "";
      const id = `${active.turn.id}:${thought ? "thought" : "agent"}:${active.segment}`;
      const nowSec = Math.floor(Date.now() / 1000);
      let item = active.turn.items.find((entry) => entry.id === id);
      if (!item) {
        item = {
          id,
          type: thought ? "reasoning" : "agentMessage",
          text: "",
          ...(!thought ? { createdAt: nowSec, completedAt: nowSec } : {}),
        };
        active.turn.items.push(item);
      } else if (!thought) {
        item.completedAt = nowSec;
      }
      item.text += text;
      if (thought) active.thought += text;
      else active.text += text;
      this.#emit("stream_delta", thread.rawId, {
        turnId: active.turn.id,
        itemId: id,
        kind: thought ? "reasoning" : "text",
        delta: text,
      });
    } else if (type === "tool_call" || type === "tool_call_update") {
      if (type === "tool_call") {
        active.segment += 1;
        active.text = "";
        active.thought = "";
      }
      active.phase = update.title || active.phase;
      const id = String(update.toolCallId || update.id);
      let item = active.turn.items.find((entry) => entry.id === id);
      if (!item) {
        item = {
          id,
          type: "mcpToolCall",
          tool: update.title || update.kind || `${this.label} 工具`,
          server: this.id,
        };
        active.turn.items.push(item);
      }
      if (update.status) item.status = update.status;
      if (update.content) item.result = { content: update.content };
      this.#emit("acp_tool_update", thread.rawId, { turnId: active.turn.id, update });
    } else if (type === "plan") {
      this.#emit("acp_plan_update", thread.rawId, { turnId: active.turn.id, entries: update.entries || [] });
    }
  }

  async #configureSessionModel(client, sessionId, model) {
    const cleanModel = String(model || "").trim();
    if (!cleanModel || cleanModel === "default" || cleanModel === "auto") return;
    const ok = await client.request("session/set_config_option", {
      sessionId,
      configId: "model",
      value: cleanModel,
      _meta: null,
    }).then(() => true).catch(() => false);
    if (!ok) {
      await client.request("session/set_model", {
        sessionId,
        modelId: cleanModel,
      }).catch(() => null);
    }
  }

  async listThreads(profileId = "default", { limit = 300 } = {}) {
    this.#profile(profileId);
    await this.#load();
    return [...this.#threads.values()]
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, limit)
      .map((thread) => this.#summary(thread));
  }

  async readThread(profileId, rawId) {
    this.#profile(profileId);
    await this.#load();
    const thread = this.#threads.get(rawId);
    if (!thread) throw Object.assign(new Error(`找不到 ${this.label} 会话`), { status: 404 });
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
    this.#profile(profileId);
    const active = this.#active.get(rawId);
    const next = active ? `${active.turn.id}:${active.seq}` : "idle";
    return {
      live: Boolean(active),
      cursor: next,
      changed: cursor !== next,
      activity: active
        ? { turnId: active.turn.id, status: "running", phase: active.phase, updatedAt: Math.floor(Date.now() / 1000) }
        : null,
      streaming: active ? { turnId: active.turn.id, text: active.text, thought: active.thought } : null,
      nativeQueuedTurns: [],
    };
  }

  async startThread({
    profileId = "default",
    cwd = resolveUserHome(this.#env),
    text = "",
    images = [],
    model = "",
    effort = "",
    permissionMode = "workspace",
  } = {}) {
    this.#profile(profileId);
    await this.#load();
    const now = Math.floor(Date.now() / 1000);
    const defaultModel = this.spec.defaultModel || this.spec.models?.[0]?.id || "default";
    const thread = {
      rawId: `draft-${randomUUID()}`,
      cwd: resolve(cwd),
      model: model || defaultModel,
      reasoningEffort: effort || "",
      permissionMode: normalizePermissionMode(permissionMode),
      createdAt: now,
      updatedAt: now,
      preview: cleanPreviewText(text),
      firstUserText: text,
      turns: [],
    };
    this.#busyClients.add(thread.rawId);
    let client;
    try {
      client = await this.#client(thread);
      const created = await client.newSession({ cwd: thread.cwd, mcpServers: this.#sessionMcpServers() });
      this.#captureDiscoveredModels(created);
      if (!created?.sessionId) throw new Error(`${this.label} 未返回会话 ID`);
      const draft = thread.rawId;
      thread.rawId = created.sessionId;
      this.#busyClients.add(thread.rawId);
      this.#busyClients.delete(draft);
      this.#clients.set(thread.rawId, this.#clients.get(draft));
      this.#clients.delete(draft);
      this.#clients.get(thread.rawId).lastUsedAt = Date.now();
      this.#runtimeSessionIds.set(thread.rawId, created.sessionId);
      await this.#configureSessionModel(client, created.sessionId, thread.model);
      this.#threads.set(thread.rawId, thread);
      await this.#save();
      const sent = (text.trim() || images.length)
        ? await this.sendTurn({ profileId, rawId: thread.rawId, text, images })
        : { turn: null };
      return { thread: this.#summary(thread), turn: sent.turn };
    } catch (error) {
      await client?.close().catch(() => {});
      this.#clients.delete(thread.rawId);
      this.#runtimeSessionIds.delete(thread.rawId);
      this.#syncIdleClientTimer();
      throw error;
    } finally {
      this.#busyClients.delete(thread.rawId);
      const entry = this.#clients.get(thread.rawId);
      if (entry) entry.lastUsedAt = Date.now();
    }
  }

  async #prepareSession(thread, { text = "", images = [], excludeTurn = null } = {}) {
    const rawId = thread.rawId;
    const client = await this.#client(thread);
    await client.ensureReady();
    const loadSupported = client.initializeResult?.agentCapabilities?.loadSession !== false;
    const existingRuntime = this.#runtimeSessionIds.get(rawId);
    let sessionIdToPrompt = rawId;
    let usedFreshFallback = false;
    if (existingRuntime) {
      sessionIdToPrompt = existingRuntime;
    } else if (loadSupported) {
      try {
        const loaded = await client.ensureSessionLoaded(rawId, { cwd: thread.cwd, mcpServers: this.#sessionMcpServers() });
        this.#captureDiscoveredModels(loaded);
        this.#runtimeSessionIds.set(rawId, rawId);
        sessionIdToPrompt = rawId;
      } catch (loadErr) {
        if (!isSessionLoadUnsupportedError(loadErr)) throw loadErr;
        const fresh = await client.newSession({ cwd: thread.cwd, mcpServers: this.#sessionMcpServers() });
        this.#captureDiscoveredModels(fresh);
        if (!fresh?.sessionId) throw loadErr;
        this.#runtimeSessionIds.set(rawId, fresh.sessionId);
        sessionIdToPrompt = fresh.sessionId;
        usedFreshFallback = true;
      }
    } else {
      const fresh = await client.newSession({ cwd: thread.cwd, mcpServers: this.#sessionMcpServers() });
      this.#captureDiscoveredModels(fresh);
      if (!fresh?.sessionId) throw new Error(`${this.label} 未返回会话 ID`);
      this.#runtimeSessionIds.set(rawId, fresh.sessionId);
      sessionIdToPrompt = fresh.sessionId;
      usedFreshFallback = true;
    }

    await this.#configureSessionModel(client, sessionIdToPrompt, thread.model);

    const priorTurns = excludeTurn
      ? (thread.turns || []).filter((item) => item !== excludeTurn)
      : (thread.turns || []);
    const promptText = usedFreshFallback && priorTurns.length > 0
      ? buildResumeContextPrompt({ turns: priorTurns }, text)
      : String(text);
    const prompt = [{ type: "text", text: promptText }];
    for (const image of images) {
      const url = typeof image === "string" ? image : image.dataUrl || image.url || "";
      const match = url.match(/^data:([^;]+);base64,([\s\S]+)$/);
      if (!match) {
        throw Object.assign(new Error(`${this.label} 图片需要上传为内嵌图片`), { status: 400 });
      }
      prompt.push({ type: "image", mimeType: match[1], data: match[2] });
    }
    return { client, sessionIdToPrompt, prompt };
  }

  async sendTurn({
    profileId = "default",
    rawId,
    text = "",
    images = [],
    model = "",
    effort = "",
    permissionMode = "",
    steer = false,
  } = {}) {
    this.#profile(profileId);
    await this.#load();
    if (steer && this.#active.has(rawId)) {
      await this.interrupt({ rawId, waitMs: 4_500, forceRelease: true }).catch(() => {});
    }
    if (this.#active.has(rawId)) {
      throw Object.assign(new Error(`${this.label} 会话正在运行，请加入排队`), { status: 409, code: "thread_busy" });
    }
    const thread = this.#threads.get(rawId);
    if (!thread) throw Object.assign(new Error(`找不到 ${this.label} 会话`), { status: 404 });

    thread.model = model || thread.model;
    thread.reasoningEffort = effort || thread.reasoningEffort;
    thread.permissionMode = normalizePermissionMode(permissionMode || thread.permissionMode);

    const compositeThreadId = formatCompositeThreadId(this.id, "default", rawId);
    const previewCacheRoot = resolve(dirname(this.threadsFile), "image-previews");
    const persistedImages = await Promise.all(
      images.map((image) => persistAcpUserImagePart(image, { cacheRoot: previewCacheRoot, threadKey: compositeThreadId })),
    );
    const turn = {
      id: `${this.id}-turn-${randomUUID()}`,
      status: "inProgress",
      startedAt: Math.floor(Date.now() / 1000),
      model: thread.model,
      effort: thread.reasoningEffort,
      items: [{
        id: randomUUID(),
        type: "userMessage",
        content: [
          { type: "text", text },
          ...persistedImages,
        ],
      }],
    };
    let resolveDone;
    const done = new Promise((r) => { resolveDone = r; });
    const active = { turn, text: "", thought: "", phase: `${this.label} 执行中`, seq: 0, segment: 0, done };
    this.#active.set(rawId, active);

    let client;
    let sessionIdToPrompt = rawId;
    let prompt;
    try {
      ({ client, sessionIdToPrompt, prompt } = await this.#prepareSession(thread, { text, images }));

      thread.turns.push(turn);
      thread.updatedAt = turn.startedAt;
      thread.preview = cleanPreviewText(text);
      await this.#save();

      this.#emit("turn_started", rawId, { turn, model: thread.model, effort: thread.reasoningEffort });
      const finish = async (error, response) => {
        turn.status = active.interrupted || response?.stopReason === "cancelled"
          ? "interrupted"
          : error ? "failed" : "completed";
        turn.completedAt = Math.floor(Date.now() / 1000);
        if (error && turn.status === "failed") turn.error = { message: error.message };
        thread.updatedAt = turn.completedAt;
        await this.#save();
        if (error && shouldRecycleClientOnPromptError(error) && this.#clients.get(rawId)?.client === client) {
          await this.closeThreadClient(rawId);
        }
        if (this.#active.get(rawId) === active) this.#active.delete(rawId);
        const entry = this.#clients.get(rawId);
        if (entry) entry.lastUsedAt = Date.now();
        resolveDone();
        this.#emit("turn_completed", rawId, {
          turnId: turn.id,
          status: turn.status,
          lastAgentMessage: active.text,
          error: turn.error || null,
        });
      };

      const runPrompt = async () => {
        try {
          return await client.sendPrompt(sessionIdToPrompt, prompt);
        } catch (error) {
          if (active.interrupted || active.seq > 0 || !isActiveAcpPromptError(error)) {
            throw error;
          }
          if (this.#clients.get(rawId)?.client === client) {
            await this.closeThreadClient(rawId);
          }
          if (active.interrupted) return { stopReason: "cancelled" };
          ({ client, sessionIdToPrompt, prompt } = await this.#prepareSession(thread, { text, images, excludeTurn: turn }));
          if (active.interrupted) return { stopReason: "cancelled" };
          return client.sendPrompt(sessionIdToPrompt, prompt);
        }
      };

      void runPrompt()
        .then((response) => finish(null, response), (error) => finish(error))
        .catch((error) => {
          if (this.#active.get(rawId) === active) this.#active.delete(rawId);
          resolveDone();
          this.#emit("turn_completed", rawId, { turnId: turn.id, status: "failed", error: { message: error.message } });
        });

      return { thread: this.#summary(thread), turn: { id: turn.id, status: "inProgress", startedAt: turn.startedAt } };
    } catch (error) {
      if (this.#active.get(rawId) === active) this.#active.delete(rawId);
      resolveDone();
      throw error;
    }
  }

  respondServerRequest(profileId, request, input) {
    this.#profile(profileId);
    if (request.method === "client/operation") {
      const pending = this.#operations.get(request.rawId);
      if (!pending) throw new Error(`${this.label} 命令审批已过期`);
      this.#operations.delete(request.rawId);
      pending.done(input.optionId === "allow" || ["accept", "acceptForSession", "approved"].includes(input.decision));
    } else {
      const client = this.#clients.get(request.sessionId)?.client;
      if (!client) throw new Error(`${this.label} 客户端已断开`);
      client.respond(request.rawId, createAcpPermissionResponse(request, input));
    }
    return { ok: true };
  }

  async interrupt({ rawId, waitMs = 0, forceRelease = false } = {}) {
    const active = this.#active.get(rawId);
    if (!active) return { ok: true, alreadyIdle: true };
    active.interrupted = true;
    for (const [id, pending] of this.#operations) {
      if (pending.rawId === rawId) {
        pending.done(false);
        this.#operations.delete(id);
      }
    }
    const targetSessionId = this.#runtimeSessionIdFor(rawId);
    const client = this.#clients.get(rawId)?.client;
    await client?.cancel(targetSessionId).catch(() => {});
    if (waitMs > 0 && this.#active.get(rawId) === active) {
      let timer;
      await Promise.race([
        active.done,
        new Promise((r) => {
          timer = setTimeout(r, waitMs);
          timer.unref?.();
        }),
      ]);
      clearTimeout(timer);
    }
    let forceReleased = false;
    if (forceRelease && this.#active.get(rawId) === active) {
      forceReleased = (client?.abortSessionPrompt(targetSessionId, "中断等待超时，已强制释放会话") || 0) > 0;
      if (this.#clients.get(rawId)?.client === client) {
        await this.closeThreadClient(rawId);
      }
      let timer;
      await Promise.race([
        active.done,
        new Promise((r) => {
          timer = setTimeout(r, 200);
          timer.unref?.();
        }),
      ]);
      clearTimeout(timer);
      if (this.#active.get(rawId) === active) {
        this.#active.delete(rawId);
      }
    }
    return { ok: true, turnId: active.turn.id, ...(forceRelease ? { forceReleased } : {}) };
  }

  async probeProfile(profileId = "default") {
    const profile = this.#profile(profileId);
    if (!profile.installed) {
      throw Object.assign(
        new Error(`未安装 ${this.label} CLI${this.spec.manualHint ? `，${this.spec.manualHint}` : ""}`),
        { status: 503, code: "cli_not_installed" },
      );
    }
    const args = Array.isArray(this.spec.acpArgs) ? this.spec.acpArgs : ["--acp"];
    const client = new GenericAcpClient({
      executable: profile.executable,
      args,
      cwd: resolveUserHome(this.#env),
      env: this.#childEnv(),
      agentName: this.label,
      spawnImpl: this.#spawnImpl,
      promptTimeoutMs: this.#promptTimeoutMs,
    });
    const started = Date.now();
    try {
      await client.ensureReady();
      const agentInfo = client.initializeResult?.agentInfo || null;
      return {
        ok: true,
        latencyMs: Date.now() - started,
        agentInfo,
        note: "ACP 协议可连接；账号可用性以实际任务为准",
      };
    } finally {
      await client.close().catch(() => {});
    }
  }

  async startProfileLogin(profileId = "default", {
    mode = "embedded",
    createLoginTerminal = null,
  } = {}) {
    const profile = this.#profile(profileId);
    if (!profile.installed || !profile.executable) {
      throw Object.assign(
        new Error(`未安装 ${this.label} CLI${this.spec.manualHint ? `，${this.spec.manualHint}` : ""}`),
        { status: 503, code: "cli_not_installed" },
      );
    }
    const loginArgs = Array.isArray(this.spec.loginArgs) ? [...this.spec.loginArgs] : [];
    const cmdText = [this.spec.binaryName || this.id, ...loginArgs].join(" ").trim();
    if (typeof createLoginTerminal === "function" && mode !== "terminal") {
      const session = await createLoginTerminal({
        command: profile.executable,
        args: loginArgs,
        cwd: resolveUserHome(this.#env),
        title: `登录 ${this.label}`,
        meta: { provider: this.id, profileId },
      });
      return {
        ok: true,
        provider: this.id,
        profileId,
        mode: "embedded",
        terminalSessionId: session.id,
        loginCommand: cmdText,
      };
    }
    return {
      ok: true,
      provider: this.id,
      profileId,
      mode: "terminal",
      openedTerminal: false,
      loginCommand: cmdText,
    };
  }

  async closeThreadClient(rawId) {
    const entry = this.#clients.get(rawId);
    if (!entry) return;
    this.#clients.delete(rawId);
    this.#runtimeSessionIds.delete(rawId);
    this.#syncIdleClientTimer();
    await entry.client.close().catch(() => {});
  }

  async recycleIdleClients() {
    for (const [rawId] of [...this.#clients.entries()]) {
      if (this.#active.has(rawId) || this.#busyClients.has(rawId)) continue;
      await this.closeThreadClient(rawId);
    }
  }

  async close() {
    for (const pending of this.#operations.values()) pending.done(false);
    this.#operations.clear();
    const entries = [...this.#clients.values()];
    this.#clients.clear();
    this.#syncIdleClientTimer();
    this.#runtimeSessionIds.clear();
    await Promise.all(entries.map(({ client }) => client.close().catch(() => {})));
    await this.#writes.catch(() => {});
  }
}
