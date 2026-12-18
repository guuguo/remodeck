import { normalizeProjectPath } from "../project-path.mjs";
import { assertCodexHomeWritable, localCodexHome } from "./codex-home-guard.mjs";
import { buildCodexChildEnv, codexErrorMeta, readCodexConnectionConfig, codexJwtClaims, detectCodexAuth, saveCodexEnvOverrides } from "./codex-env.mjs";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import { resolve } from "node:path";
import { formatCompositeThreadId } from "../composite-id.mjs";
import { execFileCrossPlatform, openUrlInBrowser, resolveUserHome } from "../platform.mjs";
import { resolveRealCliExecutable } from "./cli-maintenance.mjs";
import { codexExecutionPolicy } from "../permissions.mjs";
import { cleanPreviewText, displayThreadTitle } from "../thread-display.mjs";
import { visibleControlThreads } from "../thread-access.mjs";
import { readCodexAccount } from "./codex-account.mjs";
import { findDuplicateCodexAuth, importCodexAuth, listCodexAuthInbox, parseCodexAuthImport, restoreCodexAuth } from "./codex-auth-import.mjs";
import {
  appServerExecutable,
  appServerWorkingDirectory,
  CodexAppServerClient,
  createServerRequestResponse,
  normalizeServerRequest,
} from "./codex-app-server-client.mjs";
import { CodexExecRunner } from "./codex-exec-runner.mjs";
import {
  buildCodexAsyncQuestionSignature,
  extractPendingCodexAsyncQuestionsFromTurns,
  formatCodexAsyncQuestionReply,
  loadCodexThreadHistory,
  normalizeCodexAsyncQuestions,
} from "./codex-thread-history.mjs";
import { readRolloutActivitySnapshot } from "./codex-thread-activity.mjs";
import { codexErrorActivity } from "../../public/live-state.js";
import {
  readCodexAutomationNames,
  readCodexQueuedCountsByThread,
  readCodexQueuedItems,
  readIndexedThreadById,
  readIndexedThreads,
  readIndexedThreadsAsync,
} from "./codex-thread-index.mjs";
import { CodexThreadWriterRegistry } from "./codex-thread-writer.mjs";
import {
  discoverCodexProfiles,
  extractPublicEndpointHost,
  inferCodexEndpointLabel,
  readCodexPublicEndpoint,
  sanitizePublicEndpointUrl,
} from "./profile-discovery.mjs";

const CODEX_RETRY_TTL_MS = 15 * 60 * 1000;

const CODEX_ACTIVE_WRITER_RE = /already has an active writer|\bactive writer\b|thread is busy|already running|turn in progress/i;
const CODEX_STEER_FALLBACK_RE = /thread not found|no active turn|turn.*not.*in progress|turn not found|expectedTurnId/i;
const CODEX_ARCHIVED_RE = /\bis archived\b|codex unarchive\b/i;
const CODEX_ALREADY_UNARCHIVED_RE = /\bnot archived\b|already unarchived|already active/i;
const CODEX_ALREADY_ARCHIVED_RE = /already archived/i;

function normalizeCodexTurnError(error, { steer = false, idleLock = false } = {}) {
  const msg = String(error?.message || error || "").trim();
  if (CODEX_ARCHIVED_RE.test(msg)) {
    return Object.assign(
      new Error(`该会话已在 Codex 中归档，解除归档后即可继续发送（${msg}）`),
      {
        status: 409,
        code: "thread_archived",
        rawMessage: msg,
      },
    );
  }
  if (CODEX_ACTIVE_WRITER_RE.test(msg)) {
    let text;
    if (idleLock) {
      text = `当前会话锁仍被本地 Codex 客户端占用（桌面端可能仍停留在当前会话），请在桌面端切走或关闭该会话后重试（${msg}）`;
    } else if (steer) {
      text = `当前会话正由本地 Codex 客户端执行，控制端无法直接引导插话，请留在排队等待当前轮次完成后自动发送（${msg}）`;
    } else {
      text = `当前会话正被其他任务占用（${msg}）`;
    }
    return Object.assign(
      new Error(text),
      {
        status: 409,
        code: "thread_busy",
        rawMessage: msg,
        idleLock: Boolean(idleLock),
      },
    );
  }
  return error;
}

function toTimestampSeconds(value, fallback = 0) {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value > 1e12 ? Math.floor(value / 1000) : Math.floor(value);
  }
  const parsed = Date.parse(String(value || ""));
  return Number.isFinite(parsed) ? Math.floor(parsed / 1000) : fallback;
}

function nextResetCreditExpiry(summary, count, nowSec) {
  if (!count || !Array.isArray(summary?.credits)) return undefined;
  const available = summary.credits.filter((credit) => credit?.status === "available");
  const expiries = available.map((credit) => toTimestampSeconds(credit.expiresAt ?? credit.expires_at))
    .filter((expiry) => expiry > nowSec);
  if (expiries.length) return Math.min(...expiries);
  // Missing or capped details do not establish that all credits never expire.
  if (available.length === count && available.every((credit) => credit.expiresAt === null || credit.expires_at === null)) return null;
  return undefined;
}

function buildCodexInputItems(text, images = []) {
  const items = [];
  for (const image of images || []) {
    if (typeof image === "string" && image) {
      items.push({ type: "image", url: image });
    } else if (image?.dataUrl) {
      items.push({ type: "image", url: image.dataUrl });
    } else if (image?.url) {
      items.push({ type: "image", url: image.url });
    } else if (image?.path) {
      items.push({ type: "localImage", path: image.path });
    }
  }
  if (String(text || "").trim() || !items.length) {
    items.push({ type: "text", text: String(text || "") });
  }
  return items;
}

const CODEX_CUSTOM_PROVIDER_ID = "custom_api";
const CODEX_VALID_WIRE_APIS = new Set(["responses", "chat"]);
const codexConfigWriteLocks = new Map();

function withCodexConfigLock(codexHome, fn) {
  const key = resolve(codexHome);
  const prev = codexConfigWriteLocks.get(key) || Promise.resolve();
  const next = prev.catch(() => {}).then(fn);
  codexConfigWriteLocks.set(key, next);
  return next.finally(() => {
    if (codexConfigWriteLocks.get(key) === next) codexConfigWriteLocks.delete(key);
  });
}

function normalizeCodexApiBaseUrl(rawUrl = "") {
  const clean = String(rawUrl || "").trim().replace(/\/+$/, "");
  if (!clean) return "";
  let parsed;
  try {
    parsed = new URL(clean);
  } catch {
    throw Object.assign(new Error("Base URL 格式无效，请输入完整的 http(s) 地址"), { status: 400 });
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw Object.assign(new Error("Base URL 仅支持 http 或 https 协议"), { status: 400 });
  }
  if (parsed.username || parsed.password) {
    throw Object.assign(new Error("Base URL 不可包含账号或密码"), { status: 400 });
  }
  return clean;
}

function normalizeCodexWireApi(rawWireApi = "") {
  const clean = String(rawWireApi || "").trim().toLowerCase();
  if (!clean) return "responses";
  if (!CODEX_VALID_WIRE_APIS.has(clean)) {
    throw Object.assign(new Error("协议格式仅支持 responses 或 chat"), { status: 400 });
  }
  return clean;
}

async function writeTextAtomicPrivate(filePath, content) {
  const tmpPath = `${filePath}.${randomUUID()}.tmp`;
  try {
    await writeFile(tmpPath, content, { encoding: "utf8", mode: 0o600 });
    await rename(tmpPath, filePath);
  } catch (error) {
    await unlink(tmpPath).catch(() => {});
    throw error;
  }
}

function updateCodexTomlConfig(prevText = "", {
  baseUrl = "",
  model = "",
  wireApi = "responses",
  providerLabel = "",
  clear = false,
} = {}) {
  const lines = String(prevText || "").replace(/\r\n/g, "\n").split("\n");
  const topLines = [];
  const restLines = [];
  let seenSection = false;
  let skippingManagedSection = false;

  for (const line of lines) {
    const trimmed = line.trim();
    const secMatch = trimmed.match(/^\[([^\]]+)\]\s*(?:#.*)?$/);
    const isArrayTable = /^\[\[[^\]]+\]\]\s*(?:#.*)?$/.test(trimmed);
    if (secMatch || isArrayTable) {
      seenSection = true;
      const secName = secMatch?.[1].trim() || "";
      skippingManagedSection = secName === `model_providers.${CODEX_CUSTOM_PROVIDER_ID}`;
      if (!skippingManagedSection) restLines.push(line);
      continue;
    }
    if (skippingManagedSection) continue;
    if (!seenSection) {
      if (/^(?:model_provider|model)\s*=/.test(trimmed)) {
        if (clear && /^model_provider\s*=/.test(trimmed)) {
          const valMatch = trimmed.match(/^model_provider\s*=\s*["']([^"']+)["']/);
          if (valMatch && valMatch[1] !== CODEX_CUSTOM_PROVIDER_ID) {
            topLines.push(line);
          }
          continue;
        }
        if (clear && /^model\s*=/.test(trimmed)) continue;
        if (!clear) continue;
      }
      topLines.push(line);
    } else {
      restLines.push(line);
    }
  }

  while (topLines.length && !topLines[topLines.length - 1].trim()) topLines.pop();
  while (restLines.length && !restLines[0].trim()) restLines.shift();
  while (restLines.length && !restLines[restLines.length - 1].trim()) restLines.pop();

  const headerManaged = [];
  if (!clear) {
    if (baseUrl) headerManaged.push(`model_provider = ${JSON.stringify(CODEX_CUSTOM_PROVIDER_ID)}`);
    if (model) headerManaged.push(`model = ${JSON.stringify(model)}`);
  }

  const outSections = [];
  if (headerManaged.length) outSections.push(headerManaged.join("\n"));
  if (topLines.length) outSections.push(topLines.join("\n"));
  if (restLines.length) outSections.push(restLines.join("\n"));

  if (!clear && baseUrl) {
    const sectionLines = [
      `[model_providers.${CODEX_CUSTOM_PROVIDER_ID}]`,
      `name = ${JSON.stringify(providerLabel || "Custom API")}`,
      `base_url = ${JSON.stringify(baseUrl)}`,
      `wire_api = ${JSON.stringify(wireApi)}`,
      "requires_openai_auth = true",
    ];
    outSections.push(sectionLines.join("\n"));
  }

  return outSections.length ? `${outSections.join("\n\n")}\n` : "";
}

async function writeCodexApiConfig(codexHome, {
  apiKey = "",
  baseUrl = "",
  model = "",
  wireApi = "responses",
  clear = false,
} = {}, writeOptions = {}) {
  return withCodexConfigLock(codexHome, async () => {
    await assertCodexHomeWritable(codexHome, writeOptions);
    await mkdir(codexHome, { recursive: true, mode: 0o700 });
    const authPath = resolve(codexHome, "auth.json");
    const configPath = resolve(codexHome, "config.toml");
    let prevAuth = null;
    let prevAuthValid = false;
    if (existsSync(authPath)) {
      try {
        const parsed = JSON.parse(await readFile(authPath, "utf8"));
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          prevAuth = parsed;
          prevAuthValid = true;
        }
      } catch {
        prevAuthValid = false;
      }
    }
    const prevConfig = await readFile(configPath, "utf8").catch(() => "");

    if (clear) {
      if (prevAuthValid && prevAuth) {
        if (prevAuth.tokens) {
          const nextAuth = { ...prevAuth };
          delete nextAuth.OPENAI_API_KEY;
          if (nextAuth.auth_mode === "apikey") nextAuth.auth_mode = "chatgpt";
          await writeTextAtomicPrivate(authPath, `${JSON.stringify(nextAuth, null, 2)}\n`);
        } else if (existsSync(authPath)) {
          await unlink(authPath).catch(() => {});
        }
      }
      const nextConfig = updateCodexTomlConfig(prevConfig, { clear: true });
      if (nextConfig) {
        await writeTextAtomicPrivate(configPath, nextConfig);
      } else if (existsSync(configPath)) {
        await unlink(configPath).catch(() => {});
      }
      return {
        baseUrl: "",
        model: "",
        wireApi: "",
        endpointHost: "",
        endpointLabel: "",
        hasApiKey: false,
      };
    }

    const cleanBaseUrl = normalizeCodexApiBaseUrl(baseUrl);
    const cleanWireApi = normalizeCodexWireApi(wireApi);
    const cleanModel = String(model || "").trim();
    const existingKey = String(prevAuth?.OPENAI_API_KEY || "").trim();
    const cleanKey = String(apiKey || "").trim() || existingKey;
    if (!cleanKey) {
      throw Object.assign(new Error("请输入 API Key"), { status: 400, code: "invalid_api_key" });
    }

    const nextAuth = {
      ...(prevAuthValid && prevAuth ? prevAuth : {}),
      auth_mode: "apikey",
      OPENAI_API_KEY: cleanKey,
    };
    await writeTextAtomicPrivate(authPath, `${JSON.stringify(nextAuth, null, 2)}\n`);

    const endpointHost = extractPublicEndpointHost(cleanBaseUrl);
    const endpointLabel = inferCodexEndpointLabel(cleanBaseUrl, true);
    const nextConfig = updateCodexTomlConfig(prevConfig, {
      baseUrl: cleanBaseUrl,
      model: cleanModel,
      wireApi: cleanWireApi,
      providerLabel: endpointLabel || endpointHost || "Custom API",
      clear: false,
    });
    if (nextConfig) {
      await writeTextAtomicPrivate(configPath, nextConfig);
    } else if (existsSync(configPath)) {
      await unlink(configPath).catch(() => {});
    }

    return {
      baseUrl: cleanBaseUrl,
      model: cleanModel,
      wireApi: cleanBaseUrl ? cleanWireApi : "",
      endpointHost,
      endpointLabel,
      hasApiKey: true,
    };
  });
}

function shellQuote(value) {
  const str = String(value || "");
  if (/^[A-Za-z0-9_./:-]+$/.test(str)) return str;
  return `'${str.replace(/'/g, `'\\''`)}'`;
}

function applescriptQuote(value) {
  return `"${String(value || "").replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

export class CodexProvider {
  id = "codex";
  label = "Codex";
  #env;
  #dataDir;
  #profiles = [];
  #clients = new Map();
  #writers = new CodexThreadWriterRegistry();
  #modelsCache = new Map();
  #modelsRefreshInFlight = new Map();
  #rateLimitsByProfile = new Map();
  #authRefreshFailures = new Map();
  #resumedThreads = new Set();
  #resolvedAskKeys = new Set();
  #resolvedAskSignatures = new Map();
  #recentlyEmittedAsyncAsk = new Map();
  #retryActivity = new Map();
  #execFileImpl;
  #execRunner;
  #onEvent;
  #onServerRequest;

  constructor({
    env = process.env,
    dataDir = "",
    execFileImpl = execFileCrossPlatform,
    spawnImpl = undefined,
    onEvent = () => {},
    onServerRequest = () => {},
  } = {}) {
    this.#env = env;
    this.#dataDir = dataDir;
    this.#execFileImpl = execFileImpl;
    this.#onEvent = onEvent;
    this.#onServerRequest = onServerRequest;
    this.#execRunner = new CodexExecRunner({
      env: this.#env,
      ...(spawnImpl ? { spawnImpl } : {}),
      onNotification: (profileId, msg) => this.#handleNotification(profileId, msg),
    });
  }

  setCallbacks({ onEvent, onServerRequest } = {}) {
    if (onEvent) this.#onEvent = onEvent;
    if (onServerRequest) this.#onServerRequest = onServerRequest;
  }

  #detectAuth(profile) {
    return detectCodexAuth(profile, this.#env, {
      dataDir: this.#dataDir,
      refreshFailedAtMtime: this.#authRefreshFailures.get(profile.id),
    });
  }

  #recordAuthRefresh(profile, failed) {
    if (failed) this.#authRefreshFailures.set(profile.id, detectCodexAuth(profile, this.#env).authMtimeMs);
    else {
      this.#authRefreshFailures.delete(profile.id);
      // Cached profiles must not retain the previous failed-refresh marker.
      const cached = this.#profiles.find((item) => item.id === profile.id);
      if (cached) cached.needsRelogin = false;
    }
  }

  async refreshProfiles() {
    const discovered = await discoverCodexProfiles({ env: this.#env, dataDir: this.#dataDir });
    const next = await Promise.all(discovered.map(async (profile) => {
      const detection = this.#detectAuth(profile);
      const hasEnvApiKey = detection.localDetectionState === "api_env";
      const [rawAccount, endpoint] = await Promise.all([
        readCodexAccount(profile.home),
        readCodexPublicEndpoint(profile.home),
      ]);
      const account = (!rawAccount.signedIn && (endpoint.hasApiKey || hasEnvApiKey))
        ? {
            ...rawAccount,
            signedIn: true,
            authMethod: "api_key",
            label: endpoint.endpointLabel ? `API · ${endpoint.endpointLabel}` : "API Key",
          }
        : rawAccount;
      const needsLogin = Boolean(
        !account.signedIn
        && !endpoint.apiConfigured
        && !hasEnvApiKey
        && (profile.managed || (profile.exists && profile.id !== "default")),
      );
      const apiConfig = {
        configured: Boolean(endpoint.apiConfigured),
        hasApiKey: Boolean(endpoint.hasApiKey),
        baseUrl: endpoint.baseUrl || "",
        model: endpoint.model || "",
        wireApi: endpoint.wireApi || "",
        modelProvider: endpoint.modelProvider || "",
        endpointHost: endpoint.endpointHost || "",
        endpointLabel: endpoint.endpointLabel || "",
      };
      return {
        ...profile,
        ...detection,
        account,
        authenticated: detection.ready,
        modelProvider: endpoint.modelProvider || "",
        endpointHost: endpoint.endpointHost || "",
        endpointLabel: endpoint.endpointLabel || "",
        apiConfig,
        needsLogin,
        loginCommand: `CODEX_HOME=${shellQuote(profile.home)} codex login`,
        installed: Boolean(profile.exists || account.signedIn || endpoint.apiConfigured),
      };
    }));
    // Clients and their rate-limit snapshots are bound to a specific home, not just the display ID.
    const previous = this.#profiles;
    this.#profiles = next;
    for (const old of previous) {
      const current = next.find((profile) => profile.id === old.id);
      if (current?.home !== old.home || (old.account?.email && current?.account?.email !== old.account.email)) {
        await this.closeProfile(old.id);
      }
    }
    return this.#profiles;
  }

  async listProfiles() {
    if (!this.#profiles.length) await this.refreshProfiles();
    return this.#profiles.map((profile) => {
      const detection = this.#detectAuth(profile);
      return {
        ...profile,
        ...detection,
        authenticated: detection.ready,
        online: Boolean(this.#clients.get(profile.id)?.isConnected),
      };
    });
  }

  async #getProfile(profileId) {
    const profiles = await this.listProfiles();
    const found = profiles.find((item) => item.id === profileId);
    if (!found) {
      throw Object.assign(new Error("未找到 Codex 实例配置"), { status: 404 });
    }
    return found;
  }

  async #getClient(profileId) {
    const existing = this.#clients.get(profileId);
    if (existing) return existing;
    const profile = await this.#getProfile(profileId);
    // A login notification can start a second probe while the profile lookup is pending.
    if (this.#clients.has(profileId)) return this.#clients.get(profileId);
    const client = new CodexAppServerClient({
      codexHome: profile.home,
      profile,
      dataDir: this.#dataDir,
      env: this.#env,
    });
    client.on("notification", (msg) => this.#handleNotification(profileId, msg));
    client.on("serverRequest", (msg) => this.#handleServerRequest(profileId, msg));
    client.on("exit", (info) => {
      for (const key of this.#retryActivity.keys()) {
        if (key.startsWith(`${profileId}:`)) this.#retryActivity.delete(key);
      }
      this.#resumedThreads.forEach((key) => {
        if (key.startsWith(`${profileId}:`)) this.#resumedThreads.delete(key);
      });
      this.#onEvent({
        type: "provider_exit",
        provider: "codex",
        profileId,
        info,
      });
    });
    this.#clients.set(profileId, client);
    return client;
  }

  #getValidRetryActivity(retryKey) {
    const entry = this.#retryActivity.get(retryKey);
    if (!entry) return null;
    const updatedMs = Number(entry.updatedAt || 0) * 1000;
    if (updatedMs > 0 && (Date.now() - updatedMs) > CODEX_RETRY_TTL_MS) {
      this.#retryActivity.delete(retryKey);
      return null;
    }
    return entry;
  }

  #handleNotification(profileId, msg) {
    const method = msg?.method || "";
    const params = msg?.params || {};
    const rawId = params.threadId || params.thread?.id || "";
    const compositeId = rawId ? formatCompositeThreadId("codex", profileId, rawId) : "";

    const retryKey = `${profileId}:${rawId}`;
    if (rawId && method === "error" && params.willRetry) {
      this.#retryActivity.set(retryKey, codexErrorActivity(params));
    } else if (rawId && (
      (method === "error" && !params.willRetry)
      || method === "turn/started"
      || method === "turn/completed"
      || method.startsWith("item/")
      || method === "codex/event/agent_message_content_delta"
      || method === "codex/event/agent_reasoning_delta"
      || method === "codex/event/exec_command_begin"
      || method === "codex/event/task_complete"
      || method === "codex/event/turn_aborted"
    )) {
      this.#retryActivity.delete(retryKey);
    }

    if (method === "turn/started" && rawId) {
      this.#writers.markActive(rawId, { turnId: params.turn?.id || "" });
      this.#recentlyEmittedAsyncAsk.delete(`${profileId}:${rawId}`);
      this.#onEvent({
        type: "ask_question_cleared",
        provider: "codex",
        profileId,
        rawId,
        threadId: compositeId,
      });
    } else if (method === "turn/completed" && rawId) {
      this.#writers.clearActive(rawId, params.turn?.id || "");
    } else if (method === "account/login/completed" || method === "account/updated") {
      this.#modelsCache.delete(profileId);
      this.#modelsRefreshInFlight.delete(profileId);
      this.#rateLimitsByProfile.delete(profileId);
      this.#onEvent({
        type: "profile_auth_updated",
        provider: "codex",
        profileId,
        loginId: params?.loginId || null,
        success: method === "account/login/completed" ? Boolean(params?.success) : true,
        error: params?.error || null,
      });
    } else if (method === "account/rateLimits/updated") {
      const rl = params?.rateLimits || params?.rate_limits || params;
      const byLimit = params?.rateLimitsByLimitId || params?.rate_limits_by_limit_id || null;
      if (rl && typeof rl === "object") {
        this.#rateLimitsByProfile.set(profileId, {
          rateLimits: rl,
          rateLimitsByLimitId: byLimit && typeof byLimit === "object" ? byLimit : null,
          // Rolling updates omit the account-wide reset credit summary.
          resetCreditsAvailable: this.#rateLimitsByProfile.get(profileId)?.resetCreditsAvailable,
          resetCreditExpiresAt: this.#rateLimitsByProfile.get(profileId)?.resetCreditExpiresAt,
          updatedAt: Math.floor(Date.now() / 1000),
          source: "rpc-push",
        });
      }
    }

    const notificationError = params.turn?.error || (method === "error" ? params.error : null);
    const sourceProfile = this.#profiles.find((item) => item.id === profileId);
    const errorMeta = notificationError ? codexErrorMeta(notificationError, { profileId, turnCreated: true, ...(sourceProfile ? buildCodexChildEnv(sourceProfile, this.#env, { dataDir: this.#dataDir }) : {}), envKeyName: sourceProfile ? readCodexConnectionConfig(sourceProfile.home).envKey || "OPENAI_API_KEY" : "" }) : null;
    this.#onEvent({
      ...(errorMeta ? { errorMeta } : {}),
      type: "codex_notification",
      provider: "codex",
      profileId,
      rawId,
      threadId: compositeId,
      method,
      params,
    });

    if (method === "item/completed" && rawId && params?.item) {
      const itemType = String(params.item.type || "").toLowerCase();
      if (itemType === "agentmessage" || itemType === "agent_message") {
        const questions = normalizeCodexAsyncQuestions(params.item.questions);
        if (questions.length) {
          this.#emitAsyncQuestionRequest(profileId, rawId, {
            turnId: String(params.turnId || params.turn_id || ""),
            itemId: String(params.item.id || ""),
            questions,
          });
        } else {
          const completedText = String(
            params.item.text
            || (Array.isArray(params.item.content) ? params.item.content.map((p) => p?.text || "").join("") : "")
            || "",
          ).trim();
          if (params.item.delivery !== "async" && params.item.phase !== "commentary" && completedText) {
            this.#clearAsyncAskState(profileId, rawId, compositeId);
          }
        }
      } else if (itemType === "usermessage" || itemType === "user_message") {
        this.#clearAsyncAskState(profileId, rawId, compositeId);
      }
    }
  }

  #clearAsyncAskState(profileId, rawId, compositeId) {
    this.#recentlyEmittedAsyncAsk.delete(`${profileId}:${rawId}`);
    this.#onEvent({
      type: "ask_question_cleared",
      provider: "codex",
      profileId,
      rawId,
      threadId: compositeId,
    });
  }

  #emitAsyncQuestionRequest(profileId, rawId, { turnId = "", itemId = "", questions = [] } = {}) {
    if (!rawId || !Array.isArray(questions) || !questions.length) return false;
    const askKey = `${profileId}:${rawId}:${itemId || turnId || questions[0]?.question || "ask"}`;
    if (this.#resolvedAskKeys.has(askKey)) return false;
    const askSignature = buildCodexAsyncQuestionSignature(questions);
    const sigKey = askSignature ? `${profileId}:${rawId}:${askSignature}` : "";
    if (sigKey && this.#resolvedAskSignatures.has(sigKey)) {
      const entry = this.#resolvedAskSignatures.get(sigKey);
      if (entry?.skipped || (Date.now() - Number(entry?.at || 0)) < 30_000) {
        return false;
      }
      this.#resolvedAskSignatures.delete(sigKey);
    }
    this.#recentlyEmittedAsyncAsk.set(`${profileId}:${rawId}`, Date.now());
    const reqId = `codex-ask-${rawId}-${itemId || turnId || "latest"}`;
    const hasOptions = questions.some((q) => Array.isArray(q.options) && q.options.length > 0);
    this.#onServerRequest({
      id: reqId,
      rawId: reqId,
      askKey,
      askSignature,
      provider: "codex",
      profileId,
      rawThreadId: rawId,
      threadId: formatCompositeThreadId("codex", profileId, rawId),
      turnId,
      itemId,
      kind: "userInput",
      isPromptFollowUp: true,
      isBlocking: false,
      title: hasOptions ? "Codex 需要你做出选择" : "Codex 需要你确认信息",
      questions,
    });
    return true;
  }

  markFollowUpRequestResolved(profileId, rawRequest, { skipped = false } = {}) {
    if (!rawRequest) return;
    const targetProfileId = rawRequest.profileId || profileId;
    if (rawRequest.askKey) this.#resolvedAskKeys.add(rawRequest.askKey);
    const sig = rawRequest.askSignature || buildCodexAsyncQuestionSignature(rawRequest.questions);
    if (rawRequest.rawThreadId && sig) {
      this.#resolvedAskSignatures.set(`${targetProfileId}:${rawRequest.rawThreadId}:${sig}`, {
        at: Date.now(),
        skipped: Boolean(skipped),
      });
    }
    if (rawRequest.rawThreadId) {
      this.#recentlyEmittedAsyncAsk.delete(`${targetProfileId}:${rawRequest.rawThreadId}`);
    }
  }

  unmarkFollowUpRequestResolved(profileId, rawRequest) {
    if (!rawRequest) return;
    const targetProfileId = rawRequest.profileId || profileId;
    if (rawRequest.askKey) this.#resolvedAskKeys.delete(rawRequest.askKey);
    const sig = rawRequest.askSignature || buildCodexAsyncQuestionSignature(rawRequest.questions);
    if (rawRequest.rawThreadId && sig) {
      this.#resolvedAskSignatures.delete(`${targetProfileId}:${rawRequest.rawThreadId}:${sig}`);
    }
  }

  #handleServerRequest(profileId, msg) {
    const normalized = normalizeServerRequest(msg);
    const rawId = normalized.threadId || "";
    this.#onServerRequest({
      ...normalized,
      provider: "codex",
      profileId,
      rawThreadId: rawId,
      threadId: rawId ? formatCompositeThreadId("codex", profileId, rawId) : "",
    });
  }

  respondServerRequest(profileId, rawRequest, input = {}) {
    if (rawRequest?.kind === "userInput" && rawRequest?.isPromptFollowUp) {
      const decision = String(input?.decision || "accept");
      if (decision === "decline" || decision === "cancel") {
        this.markFollowUpRequestResolved(profileId, rawRequest, { skipped: true });
        return { ok: true, skipped: true };
      }
      const followUpText = formatCodexAsyncQuestionReply(rawRequest.questions, input?.answers);
      if (!followUpText) {
        this.markFollowUpRequestResolved(profileId, rawRequest, { skipped: true });
        return { ok: true, skipped: true };
      }
      this.markFollowUpRequestResolved(profileId, rawRequest, { skipped: false });
      return {
        ok: true,
        followUpText,
        preferSteer: true,
      };
    }
    const client = this.#clients.get(profileId);
    if (!client) {
      throw Object.assign(new Error("Codex 实例客户端未连接"), { status: 409 });
    }
    if (input?.rejectError) {
      client.respondError(rawRequest.rawId, -32000, input.rejectError);
      return { ok: true };
    }
    const payload = input?.payload ?? createServerRequestResponse(rawRequest, input);
    client.respond(rawRequest.rawId, payload);
    return { ok: true };
  }

  #refreshModelsForProfile(profileId = "default") {
    let pending = this.#modelsRefreshInFlight.get(profileId);
    if (!pending) {
      pending = (async () => {
        const client = await this.#getClient(profileId);
        const result = await client.request("model/list", { limit: 100 });
        const items = (result?.data || result?.models || []).map((model) => ({
          id: model.id || model.model,
          model: model.model || model.id,
          displayName: model.displayName || model.model || model.id,
          description: model.description || "",
          provider: "codex",
          profileId,
          isDefault: Boolean(model.isDefault),
          defaultReasoningEffort: model.defaultReasoningEffort || "medium",
          supportedReasoningEfforts: (model.supportedReasoningEfforts || []).map((item) =>
            typeof item === "string" ? item : item.reasoningEffort,
          ).filter(Boolean),
        }));
        const profile = await this.#getProfile(profileId).catch(() => null);
        if (profile?.home) {
          const isRealOpenAiProfile = !profile.endpointHost || String(profile.modelProvider || "").includes("openai");
          const isTempTestHome = String(profile.home).startsWith(os.tmpdir());
          const cachePaths = [resolve(profile.home, "models_cache.json")];
          if (isRealOpenAiProfile && !isTempTestHome) {
            const defaultCodexCache = resolve(this.#env.HOME || os.homedir(), ".codex", "models_cache.json");
            if (defaultCodexCache !== cachePaths[0]) cachePaths.push(defaultCodexCache);
          }
          const existingIds = new Set(items.map((item) => item.id));
          const extra = [];
          for (const cachePath of cachePaths) {
            try {
              const rawCache = JSON.parse(readFileSync(cachePath, "utf8"));
              for (const entry of Array.isArray(rawCache?.models) ? rawCache.models : []) {
                const slug = String(entry?.slug || entry?.id || "").trim();
                if (!slug || existingIds.has(slug) || entry?.visibility !== "list") continue;
                existingIds.add(slug);
                extra.push({
                  id: slug,
                  model: slug,
                  displayName: String(entry.display_name || slug),
                  description: String(entry.description || ""),
                  provider: "codex",
                  profileId,
                  isDefault: false,
                  defaultReasoningEffort: String(entry.default_reasoning_level || "medium"),
                  supportedReasoningEfforts: (entry.supported_reasoning_levels || [])
                    .map((lvl) => (typeof lvl === "string" ? lvl : lvl?.effort))
                    .filter(Boolean),
                });
              }
            } catch {
              // Ignore missing or unreadable models_cache.json.
            }
          }
          if (extra.length) items.unshift(...extra);
        }
        const configuredModel = String(profile?.apiConfig?.model || "").trim();
        if (configuredModel) {
          for (const item of items) item.isDefault = false;
          const existingIdx = items.findIndex((item) => item.id === configuredModel || item.model === configuredModel);
          if (existingIdx >= 0) {
            const [matched] = items.splice(existingIdx, 1);
            items.unshift({ ...matched, isDefault: true });
          } else {
            items.unshift({
              id: configuredModel,
              model: configuredModel,
              displayName: configuredModel,
              description: "自定义 API 默认模型",
              provider: "codex",
              profileId,
              isDefault: true,
              defaultReasoningEffort: "medium",
              supportedReasoningEfforts: ["low", "medium", "high"],
            });
          }
        }
        this.#modelsCache.set(profileId, { at: Date.now(), items });
        return items;
      })().finally(() => {
        this.#modelsRefreshInFlight.delete(profileId);
      });
      this.#modelsRefreshInFlight.set(profileId, pending);
    }
    return pending;
  }

  async readRateLimits(profileId = "default", { refresh = false, timeoutMs = 3_000 } = {}) {
    if (!refresh) {
      const cached = this.#rateLimitsByProfile.get(profileId);
      if (cached) return cached;
    }

    const existingClient = this.#clients.get(profileId);
    const shouldQuery = Boolean(existingClient?.isConnected || refresh);
    if (!shouldQuery) return null;

    const profile = await this.#getProfile(profileId).catch(() => null);
    if (!profile?.installed) return null;
    if (profile.endpointHost && !profile.modelProvider?.includes("openai") && profile.modelProvider) {
      // Custom third-party endpoints usually do not expose ChatGPT rate limits.
      if (!existingClient?.isConnected && !refresh) return null;
    }

    let timer;
    try {
      const client = existingClient || await this.#getClient(profileId);
      const res = await Promise.race([
        client.request("account/rateLimits/read", { excludeResetCreditDetails: false }),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error("Codex rateLimits read timeout")), timeoutMs);
          timer.unref?.();
        }),
      ]);
      const rateLimits = res?.rateLimits || res?.rate_limits || null;
      const byLimit = res?.rateLimitsByLimitId || res?.rate_limits_by_limit_id || null;
      const resets = res?.rateLimitResetCredits ?? res?.rate_limit_reset_credits;
      const count = resets?.availableCount ?? resets?.available_count;
      if (!rateLimits || typeof rateLimits !== "object") return null;
      const nowSec = Math.floor(Date.now() / 1000);
      const entry = {
        rateLimits,
        rateLimitsByLimitId: byLimit && typeof byLimit === "object" ? byLimit : null,
        resetCreditsAvailable: Number.isSafeInteger(count) && count >= 0 ? count : null,
        resetCreditExpiresAt: nextResetCreditExpiry(resets, count, nowSec),
        updatedAt: nowSec,
        source: "rpc",
      };
      this.#rateLimitsByProfile.set(profileId, entry);
      return entry;
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  async consumeRateLimitResetCredit(profileId, { home, email = "" } = {}) {
    const client = await this.#getClient(profileId);
    const matches = this.#profiles.filter((item) => item.id === profileId);
    if (matches.length !== 1 || matches[0].home !== home || (matches[0].account?.email || "") !== email
        || client !== this.#clients.get(profileId)) {
      throw Object.assign(new Error("账号已变更或标识重复，请刷新后核对账号"), { status: 409 });
    }
    const { outcome } = await client.request("account/rateLimitResetCredit/consume", {
      idempotencyKey: randomUUID(),
    });
    this.#rateLimitsByProfile.delete(profileId);
    return { outcome };
  }

  async listModels(profileId = "default") {
    const cached = this.#modelsCache.get(profileId);
    if (cached) {
      if (Date.now() - cached.at >= 60_000) {
        void this.#refreshModelsForProfile(profileId).catch(() => {});
      }
      return cached.items;
    }
    return this.#refreshModelsForProfile(profileId);
  }

  async probeProfile(profileId = "default", { timeoutMs = 8_000 } = {}) {
    await this.#getProfile(profileId);
    const started = Date.now();
    this.#modelsCache.delete(profileId);
    this.#modelsRefreshInFlight.delete(profileId);
    let timer;
    try {
      const items = await Promise.race([
        this.listModels(profileId),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error(`Codex 测通超时 (${timeoutMs}ms)`)), timeoutMs);
        }),
      ]);
      return {
        ok: true,
        latencyMs: Math.max(1, Date.now() - started),
        modelCount: Array.isArray(items) ? items.length : 0,
      };
    } finally {
      clearTimeout(timer);
    }
  }

  #resolveCleanThreadPreview(rawThread) {
    const candidates = [
      rawThread.preview,
      rawThread.firstUserText,
      rawThread.firstUserMessage,
      rawThread.lastUserText,
      rawThread.name,
      rawThread.title,
    ];
    for (const candidate of candidates) {
      const clean = cleanPreviewText(candidate, 120);
      if (clean) return clean;
    }
    const hintSources = [...candidates, rawThread.rawPreviewHint];
    const hadImageHint = hintSources.some((c) => /<image\b|Image attachment:\s*true/i.test(String(c || "")))
      || (Array.isArray(rawThread.turns) && rawThread.turns.some((turn) => (
        Array.isArray(turn?.items) && turn.items.some((item) => (
          item?.type === "userMessage"
          && Array.isArray(item.content)
          && item.content.some((part) => part?.type === "localImage" || part?.type === "image")
        ))
      )));
    return hadImageHint ? "[图片]" : "";
  }

  #normalizeThread(profile, rawThread) {
    const rawId = String(rawThread.id || "");
    const preview = this.#resolveCleanThreadPreview(rawThread);
    const cleanRawName = String(rawThread.name || "").trim();
    const cleanRawFirst = String(rawThread.firstUserText || rawThread.firstUserMessage || "").trim();
    const isLegacyTwoPartBracket = /^【[^】｜|]+[｜|][^】｜|]+】/.test(cleanRawName);
    const upstreamCustomTitle = (cleanRawName && cleanRawName !== cleanRawFirst && !isLegacyTwoPartBracket)
      ? cleanRawName
      : "";
    const thread = {
      id: formatCompositeThreadId("codex", profile.id, rawId),
      rawId,
      provider: "codex",
      providerLabel: "Codex",
      profileId: profile.id,
      profileLabel: profile.label,
      name: rawThread.name || "",
      upstreamTitle: rawThread.name || rawThread.title || "",
      ...(upstreamCustomTitle ? { upstreamCustomTitle } : {}),
      firstUserText: rawThread.firstUserText || rawThread.firstUserMessage || "",
      lastUserText: rawThread.lastUserText || "",
      hasFollowUpTurns: Boolean(rawThread.hasFollowUpTurns),
      title: displayThreadTitle({ ...rawThread, preview }),
      preview,
      cwd: rawThread.cwd || os.homedir(),
      createdAt: toTimestampSeconds(rawThread.createdAt),
      updatedAt: toTimestampSeconds(rawThread.updatedAt),
      model: rawThread.model || "",
      reasoningEffort: rawThread.reasoningEffort || "",
      source: rawThread.source || null,
      threadSource: rawThread.threadSource || "",
      rolloutPath: rawThread.rolloutPath || rawThread.path || "",
      archived: Boolean(rawThread.archived),
      live: Boolean(this.#writers.getActive(rawId) || rawThread.live),
      ...(rawThread.livePhase ? { livePhase: String(rawThread.livePhase) } : {}),
      ...(rawThread.liveDetail ? { liveDetail: String(rawThread.liveDetail) } : {}),
      gitInfo: rawThread.gitInfo || null,
      turns: rawThread.turns,
      largeHistory: Boolean(rawThread.largeHistory),
      nativeQueuedCount: Number(rawThread.nativeQueuedCount) || 0,
    };
    return thread;
  }

  async listThreads(profileId, { limit = 300, includeArchived = false } = {}) {
    const profile = await this.#getProfile(profileId);
    let rows = await readIndexedThreadsAsync(profile.home, { limit, includeArchived });
    if (!rows) {
      const client = await this.#getClient(profileId);
      const res = await client.request("thread/list", { limit, archived: includeArchived });
      rows = res?.data || res?.threads || [];
    }
    const nowSec = Math.floor(Date.now() / 1000);
    const recentCandidates = [];
    for (const row of rows) {
      if (!row?.rolloutPath) continue;
      if (recentCandidates.length >= 16) break;
      const updatedSec = toTimestampSeconds(row.updatedAt);
      if (updatedSec > 0 && (nowSec - updatedSec) <= 15 * 60) {
        recentCandidates.push(row);
      }
    }
    if (recentCandidates.length) {
      await Promise.all(recentCandidates.map(async (row) => {
        const snap = await readRolloutActivitySnapshot(row.rolloutPath).catch(() => null);
        if (snap?.activity?.status === "running") {
          row.live = true;
          row.livePhase = snap.activity.phase || "Codex 执行中";
          row.liveDetail = snap.activity.text || "";
        }
      }));
    }
    const nativeQueuedCounts = readCodexQueuedCountsByThread(profile.home);
    return visibleControlThreads(rows.map((row) => {
      const retry = this.#getValidRetryActivity(`${profileId}:${row.id}`);
      return this.#normalizeThread(profile, {
        ...row,
        ...(retry ? {
          live: true,
          livePhase: retry.phase,
          liveDetail: retry.text,
        } : {}),
        nativeQueuedCount: nativeQueuedCounts.get(row.id) || row.nativeQueuedCount || 0,
      });
    }));
  }

  async listNativeQueuedTurns(profileId, rawId) {
    const profile = await this.#getProfile(profileId);
    const compositeId = formatCompositeThreadId("codex", profile.id, rawId);
    return readCodexQueuedItems(profile.home, rawId).map((item) => ({ ...item, threadId: compositeId }));
  }

  async resolveThreadContext(profileId, rawId) {
    const profile = await this.#getProfile(profileId);
    const indexed = readIndexedThreadById(profile.home, rawId);
    if (!indexed) return null;
    return {
      cwd: indexed.cwd || os.homedir(),
      rolloutPath: indexed.rolloutPath || indexed.path || "",
    };
  }

  async readThread(profileId, rawId, { cursor = null, detail = "auto", limit = 12, passive = false } = {}) {
    const profile = await this.#getProfile(profileId);
    const indexed = readIndexedThreadById(profile.home, rawId);
    const automationNames = readCodexAutomationNames(profile.home);
    const indexedRolloutPath = indexed?.rolloutPath || indexed?.path || "";
    const [{ thread, nextCursor }, preloadedActivitySnapshot] = await Promise.all([
      loadCodexThreadHistory({
        getClient: () => this.#getClient(profileId),
        rawId,
        indexedThread: indexed,
        cursor,
        detail,
        limit,
        automationNames,
      }),
      indexedRolloutPath ? readRolloutActivitySnapshot(indexedRolloutPath) : Promise.resolve(null),
    ]);
    const compositeId = formatCompositeThreadId("codex", profile.id, rawId);
    const nativeQueuedTurns = readCodexQueuedItems(profile.home, rawId)
      .map((item) => ({ ...item, threadId: compositeId }));
    const resolvedRolloutPath = indexedRolloutPath || thread.rolloutPath || thread.path || "";
    const activitySnapshot = (preloadedActivitySnapshot && resolvedRolloutPath === indexedRolloutPath)
      ? preloadedActivitySnapshot
      : await readRolloutActivitySnapshot(resolvedRolloutPath);
    const retryActivity = this.#getValidRetryActivity(`${profileId}:${rawId}`);
    if (retryActivity) activitySnapshot.activity = retryActivity;
    const isLive = Boolean(this.#writers.getActive(rawId) || activitySnapshot?.activity?.status === "running");
    const normalized = this.#normalizeThread(profile, {
      ...indexed,
      ...thread,
      archived: Boolean(indexed?.archived ?? thread?.archived),
      cwd: indexed?.cwd || thread.cwd || "",
      firstUserText: thread.firstUserText || indexed?.firstUserText || "",
      lastUserText: thread.lastUserText || indexed?.lastUserText || "",
      hasFollowUpTurns: Boolean(thread.hasFollowUpTurns || indexed?.hasFollowUpTurns),
      nativeQueuedCount: nativeQueuedTurns.length,
      live: isLive,
      ...(isLive && activitySnapshot?.activity?.phase ? { livePhase: activitySnapshot.activity.phase } : {}),
      ...(isLive && activitySnapshot?.activity?.text ? { liveDetail: activitySnapshot.activity.text } : {}),
    });
    const queueSig = nativeQueuedTurns.map((item) => item.id).join(",");
    const baseCursor = `${activitySnapshot.cursor || ""}${retryActivity ? `|retry=${retryActivity.updatedAt}` : ""}`;
    const combinedCursor = queueSig ? `${baseCursor}|q=${queueSig}` : baseCursor;
    if (!cursor && !passive) {
      const pendingAsyncAsk = isLive
        ? extractPendingCodexAsyncQuestionsFromTurns(thread.turns)
        : null;
      if (pendingAsyncAsk) {
        this.#emitAsyncQuestionRequest(profileId, rawId, pendingAsyncAsk);
      } else {
        const recentAt = this.#recentlyEmittedAsyncAsk.get(`${profileId}:${rawId}`) || 0;
        if (!recentAt || (Date.now() - recentAt) >= 3_000) {
          this.#onEvent({
            type: "ask_question_cleared",
            provider: "codex",
            profileId,
            rawId,
            threadId: compositeId,
          });
        }
      }
    }
    return {
      thread: normalized,
      nextCursor,
      activity: activitySnapshot.activity,
      activityCursor: combinedCursor,
      nativeQueuedTurns,
    };
  }

  async getActivity(profileId, rawId, { cursor = null, rolloutPath = "" } = {}) {
    const profile = await this.#getProfile(profileId);
    const compositeId = formatCompositeThreadId("codex", profile.id, rawId);
    let resolvedPath = rolloutPath;
    if (!resolvedPath) {
      const indexed = readIndexedThreadById(profile.home, rawId);
      resolvedPath = indexed?.rolloutPath || "";
    }
    const baseInCursor = typeof cursor === "string" ? cursor.replace(/\|(?:retry=|q=).*$/, "") : cursor;
    const snapshot = await readRolloutActivitySnapshot(resolvedPath, baseInCursor);
    const retryActivity = this.#getValidRetryActivity(`${profileId}:${rawId}`);
    if (retryActivity) snapshot.activity = retryActivity;
    const nativeQueuedTurns = readCodexQueuedItems(profile.home, rawId)
      .map((item) => ({ ...item, threadId: compositeId }));
    const queueSig = nativeQueuedTurns.map((item) => item.id).join(",");
    const baseCursor = `${snapshot.cursor || ""}${retryActivity ? `|retry=${retryActivity.updatedAt}` : ""}`;
    const combinedCursor = queueSig ? `${baseCursor}|q=${queueSig}` : baseCursor;
    const live = Boolean(this.#writers.getActive(rawId) || snapshot.activity?.status === "running");
    const changed = Boolean(snapshot.changed || (cursor && cursor !== combinedCursor));
    return {
      ...snapshot,
      cursor: combinedCursor,
      changed,
      live,
      nativeQueuedTurns,
    };
  }

  async #ensureThreadResumed(client, profileId, rawId, cwd = "", policy = null) {
    const key = `${profileId}:${rawId}`;
    if (this.#resumedThreads.has(key)) return;
    await client.request("thread/resume", {
      threadId: rawId,
      ...(cwd ? { cwd } : {}),
      ...(policy?.approvalPolicy ? { approvalPolicy: policy.approvalPolicy } : {}),
      ...(policy?.sandbox ? { sandbox: policy.sandbox } : {}),
    });
    this.#resumedThreads.add(key);
  }

  async startThread({
    profileId = "default",
    cwd = os.homedir(),
    text = "",
    images = [],
    model = "",
    effort = "",
    permissionMode = "workspace",
    executionMode = "app-server",
  } = {}) {
    const profile = await this.#getProfile(profileId);
    const hasInitialInput = Boolean(String(text || "").trim() || (images && images.length));
    if (executionMode === "exec" && hasInitialInput) {
      const started = await this.#execRunner.runTurn({
        profileId,
        codexHome: profile.home,
      profile,
      dataDir: this.#dataDir,
        rawId: "",
        cwd,
        text,
        images,
        model,
        effort,
        permissionMode,
      });
      const rawId = String(started?.rawId || "");
      const turn = started?.turn || { id: `exec-turn-${Date.now()}`, status: "inProgress" };
      const now = Math.floor(Date.now() / 1000);
      const isLive = this.#execRunner.isActive(rawId);
      if (isLive) {
        this.#writers.markActive(rawId, { turnId: turn.id || "" });
      }
      const thread = this.#normalizeThread(profile, {
        id: rawId,
        cwd,
        model,
        reasoningEffort: effort,
        preview: String(text || "").trim().slice(0, 120),
        firstUserText: String(text || "").trim(),
        createdAt: now,
        updatedAt: now,
        live: isLive,
      });
      return { thread, turn };
    }

    const client = await this.#getClient(profileId);
    const policy = codexExecutionPolicy(permissionMode);
    const created = await client.request("thread/start", {
      cwd,
      ...(model ? { model } : {}),
      approvalPolicy: policy.approvalPolicy,
      sandbox: policy.sandbox,
    });
    const rawThread = created?.thread || created;
    const rawId = String(rawThread.id || "");
    this.#resumedThreads.add(`${profileId}:${rawId}`);
    const thread = this.#normalizeThread(profile, rawThread);

    if (hasInitialInput) {
      const sent = await this.sendTurn({
        profileId,
        rawId,
        cwd,
        text,
        images,
        model,
        effort,
        permissionMode,
        executionMode,
      });
      return {
        thread: sent.thread || thread,
        turn: sent.turn,
      };
    }
    return { thread, turn: null };
  }

  async forkThread({
    profileId = "default",
    rawId,
    lastTurnId = "",
    cwd = "",
    model = "",
    permissionMode = "workspace",
  } = {}) {
    const profile = await this.#getProfile(profileId);
    const client = await this.#getClient(profileId);
    const policy = codexExecutionPolicy(permissionMode);
    const forked = await client.request("thread/fork", {
      threadId: rawId,
      ...(lastTurnId ? { lastTurnId } : {}),
      ...(cwd ? { cwd } : {}),
      ...(model ? { model } : {}),
      approvalPolicy: policy.approvalPolicy,
      sandbox: policy.sandbox,
    });
    const rawThread = forked?.thread || forked;
    const newRawId = String(rawThread?.id || "");
    if (!newRawId) {
      throw Object.assign(new Error("Codex 未返回分叉后的新会话 ID"), { status: 502 });
    }
    this.#resumedThreads.add(`${profileId}:${newRawId}`);
    return {
      thread: this.#normalizeThread(profile, rawThread),
    };
  }

  async sendTurn(options = {}) {
    const profileId = options.profileId || "default";
    const state = { turnCreated: false };
    let connection = {};
    let envKeyName = "";
    try {
      const profile = await this.#getProfile(profileId);
      connection = buildCodexChildEnv(profile, this.#env, { dataDir: this.#dataDir });
      envKeyName = readCodexConnectionConfig(profile.home).envKey || "OPENAI_API_KEY";
      if (connection.keySource === "missing") throw Object.assign(new Error("该账号缺少 API Key，请填写密钥或读取登录环境"), { status: 400, code: "local_missing_key" });
      return await this.#sendTurn(options, state);
    } catch (error) {
      error.errorMeta = codexErrorMeta(error, { profileId, ...connection, ...state, envKeyName });
      throw error;
    }
  }

  async #sendTurn({
    profileId = "default",
    rawId,
    cwd = "",
    text = "",
    images = [],
    model = "",
    effort = "",
    permissionMode = "workspace",
    steer = false,
    expectedTurnId = "",
    writerConflictPolicy = "reject",
    executionMode = "app-server",
    allowInterruptOnSteerFallback = true,
  } = {}, state) {
    const profile = await this.#getProfile(profileId);
    const indexed = readIndexedThreadById(profile.home, rawId);
    const resolvedCwd = cwd || indexed?.cwd || "";
    const inMemoryActive = this.#writers.getActive(rawId);
    const ownAppServerPid = this.#clients.get(profileId)?.pid || null;
    const ignorePids = ownAppServerPid ? [ownAppServerPid] : [];

    if (executionMode === "exec") {
      if (steer && inMemoryActive) {
        if (!allowInterruptOnSteerFallback) {
          throw Object.assign(new Error("当前会话正在运行，等待当前轮次完成后自动发送"), {
            status: 409,
            code: "thread_busy",
          });
        }
        await this.interrupt({ profileId, rawId }).catch(() => {});
        this.#writers.clearActive(rawId, inMemoryActive.turnId || "");
      } else if (!steer && inMemoryActive && writerConflictPolicy === "reject") {
        throw Object.assign(new Error("当前会话正在运行，请等待完成、插入引导或加入排队"), {
          status: 409,
          code: "thread_busy",
        });
      }
      if (writerConflictPolicy === "reject") {
        const conflict = await this.#writers.detectExternalWriter({
          rolloutPath: indexed?.rolloutPath || "",
          ignorePids,
        });
        if (conflict.busy) {
          throw Object.assign(new Error(conflict.message || "会话正被本地客户端占用"), {
            status: 409,
            code: conflict.source || "writer_conflict",
          });
        }
      }
      this.#resumedThreads.delete(`${profileId}:${rawId}`);
      this.#retryActivity.delete(`${profileId}:${rawId}`);
      state.turnCreated = true;
      const started = await this.#execRunner.runTurn({
        profileId,
        codexHome: profile.home,
      profile,
      dataDir: this.#dataDir,
        rawId,
        cwd: resolvedCwd || os.homedir(),
        text,
        images,
        model,
        effort,
        permissionMode,
      });
      const turn = started?.turn || { id: `exec-turn-${Date.now()}`, status: "inProgress" };
      if (this.#execRunner.isActive(rawId)) {
        this.#writers.markActive(rawId, { turnId: turn.id || "" });
      }
      return {
        turn,
        thread: this.#normalizeThread(profile, indexed || { id: rawId, cwd: resolvedCwd || os.homedir() }),
      };
    }

    const client = await this.#getClient(profileId);
    const policy = codexExecutionPolicy(permissionMode);
    const input = buildCodexInputItems(text, images);

    let activeTurnId = inMemoryActive?.turnId || expectedTurnId || "";
    if (steer && !activeTurnId && inMemoryActive) {
      const read = await this.readThread(profileId, rawId, { detail: "auto" }).catch(() => null);
      const runningTurn = (read?.thread?.turns || []).find((item) => item.status === "inProgress");
      activeTurnId = runningTurn?.id || "";
    }

    if (steer && activeTurnId) {
      state.turnCreated = true;
      let externalBusy = false;
      if (!inMemoryActive && writerConflictPolicy === "reject") {
        const conflict = await this.#writers.detectExternalWriter({
          rolloutPath: indexed?.rolloutPath || "",
          ignorePids,
        });
        externalBusy = Boolean(conflict.busy);
        if (conflict.busy) {
          throw Object.assign(
            new Error("当前会话正由本地 Codex 客户端执行，控制端无法直接引导插话，请留在排队等待当前轮次完成后自动发送"),
            { status: 409, code: "thread_busy" },
          );
        }
      }

      try {
        await this.#ensureThreadResumed(client, profileId, rawId, resolvedCwd, policy);
      } catch (error) {
        const idleLock = Boolean(!inMemoryActive && !externalBusy);
        throw normalizeCodexTurnError(error, { steer: !idleLock, idleLock });
      }

      let steerRes;
      let shouldFallbackToTurnStart = false;
      try {
        steerRes = await client.request("turn/steer", {
          threadId: rawId,
          expectedTurnId: activeTurnId,
          input,
        });
      } catch (error) {
        const msg = String(error?.message || error || "");
        if (CODEX_STEER_FALLBACK_RE.test(msg)) {
          this.#resumedThreads.delete(`${profileId}:${rawId}`);
          this.#writers.clearActive(rawId, activeTurnId);
          shouldFallbackToTurnStart = true;
        } else {
          const idleLock = Boolean(!inMemoryActive && !externalBusy);
          throw normalizeCodexTurnError(error, { steer: !idleLock, idleLock });
        }
      }
      if (!shouldFallbackToTurnStart) {
        return {
          turn: steerRes?.turn || { id: steerRes?.turnId || activeTurnId, status: "inProgress" },
          steered: true,
        };
      }
    }

    const activeAfterSteerAttempt = this.#writers.getActive(rawId);
    if (steer && activeAfterSteerAttempt) {
      if (!allowInterruptOnSteerFallback) {
        throw Object.assign(new Error("当前会话正在运行，等待当前轮次完成后自动发送"), {
          status: 409,
          code: "thread_busy",
        });
      }
      await this.interrupt({ profileId, rawId }).catch(() => {});
      this.#writers.clearActive(rawId, activeAfterSteerAttempt.turnId || "");
    } else if (!steer && activeAfterSteerAttempt && writerConflictPolicy === "reject") {
      throw Object.assign(new Error("当前会话正在运行，请等待完成、插入引导或加入排队"), {
        status: 409,
        code: "thread_busy",
      });
    }

    if (writerConflictPolicy === "reject") {
      const conflict = await this.#writers.detectExternalWriter({
        rolloutPath: indexed?.rolloutPath || "",
        ignorePids,
      });
      if (conflict.busy) {
        throw Object.assign(new Error(conflict.message || "会话正被本地客户端占用"), {
          status: 409,
          code: conflict.source || "writer_conflict",
        });
      }
    }

    let result;
    try {
      await this.#ensureThreadResumed(client, profileId, rawId, resolvedCwd, policy);
      this.#retryActivity.delete(`${profileId}:${rawId}`);
      state.turnCreated = true;
      result = await client.request("turn/start", {
        threadId: rawId,
        input,
        ...(model ? { model } : {}),
        ...(effort ? { effort } : {}),
        approvalPolicy: policy.approvalPolicy,
        sandboxPolicy: policy.sandboxPolicy,
      });
    } catch (error) {
      const msg = String(error?.message || error || "");
      let idleLock = false;
      if (!this.#writers.getActive(rawId) && CODEX_ACTIVE_WRITER_RE.test(msg)) {
        const conflict = await this.#writers.detectExternalWriter({
          rolloutPath: indexed?.rolloutPath || "",
          ignorePids,
        }).catch(() => ({ busy: false }));
        idleLock = !conflict.busy;
      }
      throw normalizeCodexTurnError(error, { steer: false, idleLock });
    }
    const turn = result?.turn || result || { id: `turn-${Date.now()}`, status: "inProgress" };
    this.#writers.markActive(rawId, { turnId: turn.id || "" });
    return {
      turn,
      thread: this.#normalizeThread(profile, indexed || { id: rawId, cwd }),
    };
  }

  async queueNative({ profileId = "default", rawId, text = "" } = {}) {
    const profile = await this.#getProfile(profileId);
    const { env } = buildCodexChildEnv(profile, this.#env, { dataDir: this.#dataDir });
    const { stdout = "" } = await this.#execFileImpl(
      appServerExecutable(env),
      ["queue", "--thread", rawId, "--message", String(text || "")],
      { env, shell: false, timeout: 15_000, maxBuffer: 64 * 1024 },
    );
    const messageId = String(stdout).match(/Queued message\s+(\S+)\s+for thread/i)?.[1] || "";
    return { supported: true, messageId };
  }

  async interrupt({ profileId = "default", rawId, turnId = "" } = {}) {
    this.#retryActivity.delete(`${profileId}:${rawId}`);
    if (this.#execRunner.isActive(rawId)) {
      const res = await this.#execRunner.interrupt(rawId);
      const interruptedTurnId = res?.turnId || turnId || "";
      this.#writers.clearActive(rawId, interruptedTurnId);
      return { ok: true, turnId: interruptedTurnId };
    }
    const client = await this.#getClient(profileId);
    const resolvedTurnId = turnId || this.#writers.getActive(rawId)?.turnId || "";
    if (!resolvedTurnId) {
      const read = await this.readThread(profileId, rawId, { detail: "auto" }).catch(() => null);
      const active = (read?.thread?.turns || []).find((item) => item.status === "inProgress");
      if (!active?.id) return { ok: true, alreadyIdle: true };
      await client.request("turn/interrupt", { threadId: rawId, turnId: active.id });
      this.#writers.clearActive(rawId, active.id);
      return { ok: true, turnId: active.id };
    }
    await client.request("turn/interrupt", { threadId: rawId, turnId: resolvedTurnId });
    this.#writers.clearActive(rawId, resolvedTurnId);
    return { ok: true, turnId: resolvedTurnId };
  }

  async renameThread(profileId, rawId, name) {
    const client = await this.#getClient(profileId);
    await client.request("thread/name/set", { threadId: rawId, name }).catch((err) => {
      if (err?.code === -32601) return null;
      throw err;
    });
    return { ok: true };
  }

  async archiveThread(profileId, rawId) {
    const key = `${profileId}:${rawId}`;
    this.#resumedThreads.delete(key);
    this.#retryActivity.delete(key);
    const client = await this.#getClient(profileId);
    try {
      await client.request("thread/archive", { threadId: rawId });
    } catch (err) {
      if (err?.code !== -32601) throw err;
      const profile = await this.#getProfile(profileId);
      const { env } = buildCodexChildEnv(profile, this.#env, { dataDir: this.#dataDir });
      try {
        await this.#execFileImpl(
          appServerExecutable(env),
          ["archive", rawId],
          { env, shell: false, timeout: 15_000, maxBuffer: 64 * 1024 },
        );
      } catch (cliErr) {
        const cliMsg = `${cliErr?.stderr || ""} ${cliErr?.stdout || ""} ${cliErr?.message || ""}`.trim();
        if (!CODEX_ALREADY_ARCHIVED_RE.test(cliMsg)) throw cliErr;
      }
    }
    this.#resumedThreads.delete(key);
    return { ok: true };
  }

  async unarchiveThread(profileId, rawId) {
    const key = `${profileId}:${rawId}`;
    this.#resumedThreads.delete(key);
    const client = await this.#getClient(profileId);
    try {
      await client.request("thread/unarchive", { threadId: rawId });
    } catch (rpcErr) {
      const profile = await this.#getProfile(profileId);
      const { env } = buildCodexChildEnv(profile, this.#env, { dataDir: this.#dataDir });
      try {
        await this.#execFileImpl(
          appServerExecutable(env),
          ["unarchive", rawId],
          { env, shell: false, timeout: 15_000, maxBuffer: 64 * 1024 },
        );
      } catch (cliErr) {
        const cliMsg = `${cliErr?.stderr || ""} ${cliErr?.stdout || ""} ${cliErr?.message || ""}`.trim();
        if (CODEX_ALREADY_UNARCHIVED_RE.test(cliMsg)) {
          this.#resumedThreads.delete(key);
          return { ok: true, alreadyUnarchived: true };
        }
        const detail = String(cliErr?.stderr || cliErr?.message || rpcErr?.message || "解除归档失败").trim();
        throw Object.assign(new Error(detail), { status: 502, code: "unarchive_failed", cause: cliErr });
      }
    }
    this.#resumedThreads.delete(key);
    return { ok: true };
  }

  async setNativeGoal(profileId, rawId, enabled, options = {}) {
    const client = await this.#getClient(profileId);
    try {
      const result = await client.request("thread/goal/set", {
        threadId: rawId,
        enabled: Boolean(enabled),
        ...options,
      });
      return { supported: true, goalState: result?.goalState || result };
    } catch (error) {
      if (error?.code === -32601 || /unknown method|not found/i.test(String(error?.message || ""))) {
        return { supported: false };
      }
      throw error;
    }
  }

  async listProfileAuthInbox(profileId = "default") {
    const profile = await this.#getProfile(profileId);
    return { items: await listCodexAuthInbox(profile.home, { dataDir: this.#dataDir }) };
  }

  async authStatus(profileId = "default") {
    const profile = await this.#getProfile(profileId);
    return { ok: true, provider: "codex", profileId, ...this.#detectAuth(profile) };
  }

  async setEnvOverrides(profileId, overrides) {
    const profile = await this.#getProfile(profileId);
    saveCodexEnvOverrides(this.#dataDir, profileId, overrides);
    await this.closeProfile(profileId);
    const { keySource, keyLast4, hasEnvOverrides } = this.#detectAuth(profile);
    await this.refreshProfiles();
    return { ok: true, keySource, keyLast4, hasEnvOverrides };
  }

  async fixKeyringStore(profileId, options = {}) {
    const profile = await this.#getProfile(profileId);
    return withCodexConfigLock(profile.home, async () => {
      await assertCodexHomeWritable(profile.home, { ...options, env: this.#env, dataDir: this.#dataDir, managed: profile.managed, action: "fix-keyring-store", replaceExisting: true });
      const configPath = resolve(profile.home, "config.toml");
      const text = await readFile(configPath, "utf8").catch((error) => { if (error.code === "ENOENT") return ""; throw error; });
      // A root setting must precede any TOML table.
      const clean = text.replace(/^\s*cli_auth_credentials_store\s*=.*(?:\n|$)/gm, "");
      await mkdir(profile.home, { recursive: true, mode: 0o700 });
      await writeTextAtomicPrivate(configPath, `cli_auth_credentials_store = "file"\n${clean}`);
      await this.closeProfile(profileId);
      await this.refreshProfiles();
      return { ok: true, repaired: true };
    });
  }

  async startProfileLogin(profileId = "default", {
    mode = "oauth",
    subMode = "",
    apiKey = "",
    baseUrl = "",
    model = "",
    wireApi = "",
    authJson = "",
    archiveId = "",
    openOnHost = false,
    createLoginTerminal = null,
    localWriteNonce,
    replaceExisting = false,
    importMode,
    duplicateAction,
    providerMode,
    testConnection = false,
  } = {}) {
    const profile = await this.#getProfile(profileId);
    const loginCommand = `CODEX_HOME=${shellQuote(profile.home)} codex login`;
    const canOpenHost = Boolean(openOnHost && this.#env.AGENT_CONTROL_NO_HOST_OPEN !== "1");
    const childEnv = buildCodexChildEnv(profile, this.#env, { dataDir: this.#dataDir }).env;
    const terminalEnvOverrides = { ...Object.fromEntries(Object.keys(this.#env).filter((key) => !(key in childEnv)).map((key) => [key, null])), ...Object.fromEntries(Object.entries(childEnv).filter(([key, value]) => value !== this.#env[key])) };

    const writeOptions = { localWriteNonce, replaceExisting, dataDir: this.#dataDir, env: this.#env, managed: profile.managed, action: mode };
    if (mode === "token" || mode === "restore-token") {
      const auth = mode === "token" ? parseCodexAuthImport(authJson, { importMode }) : null;
      if (auth?.needsImportMode) return { ok: true, imported: false, ...auth };
      if (auth?.auth_mode === "apikey" && !baseUrl && !["official", "openai"].includes(providerMode)) return { ok: true, imported: false, authType: "api_key", needsEndpointChoice: true };
      const duplicateProfiles = await this.listProfiles();
      const localHome = localCodexHome(this.#env).path;
      if (!duplicateProfiles.some((item) => normalizeProjectPath(item.home).pathKey === normalizeProjectPath(localHome).pathKey)) {
        duplicateProfiles.push({ id: "default", home: localHome, label: "本机 Codex", isolated: false });
      }
      const duplicateOf = auth ? await findDuplicateCodexAuth(auth, duplicateProfiles, profileId, { env: this.#env, dataDir: this.#dataDir, targetHome: profile.home }) : null;
      if (duplicateOf) {
        const conflict = duplicateOf.isLocalDefault ? "local_same_account" : "managed_duplicate";
        const allowed = duplicateOf.isLocalDefault ? ["force_import"] : ["replace", "import_new"];
        if (!allowed.includes(duplicateAction)) return { ok: false, imported: false, conflict, duplicateOf, choices: allowed, message: duplicateOf.isLocalDefault ? "与本机账号相同，建议在独立副本中重新登录；也可确认强制导入" : "该账号已存在，请选择替换或仍作为新账号" };
        if (duplicateAction === "replace" && duplicateOf.profileId !== profileId) return this.startProfileLogin(duplicateOf.profileId, { mode, authJson, importMode, baseUrl, model, wireApi, providerMode, replaceExisting: true, duplicateAction: "import_new" });
      }
      await this.closeProfile(profileId);
      let saved;
      if (auth?.auth_mode === "apikey") {
        const api = await writeCodexApiConfig(profile.home, { apiKey: auth.OPENAI_API_KEY, baseUrl, model, wireApi: wireApi || "responses" }, writeOptions);
        saved = { authType: "api_key", endpointHost: api.endpointHost };
      } else saved = mode === "token"
        ? await importCodexAuth(profile.home, auth, writeOptions)
        : await restoreCodexAuth(profile.home, archiveId, writeOptions);
      let needsRelogin = false;
      const expiry = codexJwtClaims(auth?.tokens?.id_token).exp;
      if (expiry && Number(expiry) * 1000 <= Date.now()) {
        try {
          const client = await this.#getClient(profileId);
          const result = await client.request("account/read", { refreshToken: true });
          needsRelogin = result?.account?.type !== "chatgpt";
        } catch { needsRelogin = true; }
        this.#recordAuthRefresh(profile, needsRelogin);
      }
      await this.refreshProfiles();
      return { ok: true, imported: true, provider: "codex", profileId, mode, ...saved, ...(duplicateOf ? { duplicateOf } : {}), ...(needsRelogin ? { needsRelogin: true, status: "needs_reauth" } : {}) };
    }

    if (!["apikey", "clear-apikey"].includes(mode)) {
      await assertCodexHomeWritable(profile.home, { ...writeOptions, replaceExisting: replaceExisting || mode === "refresh", files: ["auth.json"] });
    }

    if (mode === "refresh") {
      const client = await this.#getClient(profileId);
      let result;
      try {
        result = await client.request("account/read", { refreshToken: true });
      } catch (error) {
        // Never forward provider diagnostics that could include credentials.
        const unsupported = error?.code === -32601;
        if (!unsupported) this.#recordAuthRefresh(profile, true);
        throw Object.assign(new Error(unsupported
          ? "当前 Codex CLI 不支持刷新凭证，请升级后重试"
          : "Token 刷新失败，请检查网络或重新登录后重试"), {
          status: unsupported ? 400 : 502,
          code: "codex_token_refresh_failed",
        });
      }
      if (result?.account?.type !== "chatgpt") {
        this.#recordAuthRefresh(profile, true);
        throw Object.assign(new Error("该实例没有可刷新的 ChatGPT 登录凭证，请先登录或导入 Token"), {
          status: 400, code: "codex_oauth_required",
        });
      }
      this.#recordAuthRefresh(profile, false);
      this.#modelsCache.delete(profileId);
      this.#rateLimitsByProfile.delete(profileId);
      await this.refreshProfiles();
      return { ok: true, provider: "codex", profileId, mode: "refresh" };
    }

    if (mode === "app") {
      try {
        const child = spawn(appServerExecutable(this.#env), ["app"], {
          env: buildCodexChildEnv(profile, this.#env, { dataDir: this.#dataDir }).env,
          detached: true,
          stdio: "ignore",
        });
        child.on("error", () => {});
        child.unref();
      } catch {}
      return {
        ok: true,
        provider: "codex",
        profileId,
        mode: "app",
        loginCommand,
        message: "已使用独立实例目录启动 Codex 桌面端，登录或查看后可随时关闭窗口。",
      };
    }

    if (mode === "apikey") {
      const saved = await writeCodexApiConfig(profile.home, {
        apiKey,
        baseUrl,
        model,
        wireApi: wireApi || "responses",
        clear: false,
      }, writeOptions);
      await this.closeProfile(profileId).catch(() => {});
      await this.refreshProfiles().catch(() => {});
      if (testConnection) {
        const { env } = buildCodexChildEnv(profile, this.#env, { dataDir: this.#dataDir });
        const config = readCodexConnectionConfig(profile.home);
        const args = ["exec", "--json", "--ephemeral", "--skip-git-repo-check", "-s", "read-only"];
        if (saved.model) args.push("-m", saved.model);
        const run = async (extra = [], childEnv = env) => {
          const result = await this.#execFileImpl(appServerExecutable(childEnv), [...args, ...extra, "Reply with OK."], {
            env: childEnv, cwd: appServerWorkingDirectory(childEnv), shell: false, timeout: 30_000, maxBuffer: 128 * 1024,
          });
          if (/<html\b|<!doctype|text\/html/i.test(`${result?.stdout || ""} ${result?.stderr || ""}`)) throw Object.assign(new Error("接口返回网页"), { html: true });
        };
        try {
          const checked = await this.probeProfile(profileId);
          if (checked?.ok === false) throw new Error();
          await run();
        } catch (error) {
          const details = `${error?.message || ""} ${error?.stdout || ""} ${error?.stderr || ""}`;
          if (error?.html || /<html\b|<!doctype|text\/html/i.test(details)) return { ok: false, saved: true, tested: true, provider: "codex", profileId, error: "这是网页后台地址，请填写 API 接口地址" };
          if (/\b404\b/.test(details) && saved.baseUrl && !/\/v1\/?$/.test(saved.baseUrl)) {
            const suggestedBaseUrl = `${saved.baseUrl.replace(/\/+$/, "")}/v1`;
            try {
              await run(["-c", `model_providers.${config.providerName}.base_url=${JSON.stringify(suggestedBaseUrl)}`], { ...env, OPENAI_BASE_URL: suggestedBaseUrl });
              return { ok: true, saved: true, tested: true, provider: "codex", profileId, suggestedBaseUrl: sanitizePublicEndpointUrl(suggestedBaseUrl) };
            } catch (retryError) {
              if (retryError?.html || /<html\b|<!doctype|text\/html/i.test(`${retryError?.message || ""} ${retryError?.stdout || ""} ${retryError?.stderr || ""}`)) return { ok: false, saved: true, tested: true, provider: "codex", profileId, error: "这是网页后台地址，请填写 API 接口地址" };
            }
          }
          return { ok: false, saved: true, tested: true, provider: "codex", profileId, error: "接口测通失败，请检查接口地址、密钥、模型或协议设置" };
        }
      }
      return {
        ok: true,
        provider: "codex",
        profileId,
        mode: "apikey",
        signedIn: true,
        baseUrl: sanitizePublicEndpointUrl(saved.baseUrl),
        model: saved.model,
        wireApi: saved.wireApi,
        endpointHost: saved.endpointHost,
        endpointLabel: saved.endpointLabel,
      };
    }

    if (mode === "clear-apikey") {
      await writeCodexApiConfig(profile.home, { clear: true }, { ...writeOptions, replaceExisting: true });
      await this.closeProfile(profileId).catch(() => {});
      await this.refreshProfiles().catch(() => {});
      return {
        ok: true,
        provider: "codex",
        profileId,
        mode: "clear-apikey",
        cleared: true,
      };
    }

    if (mode === "embedded" || mode === "device") {
      const isDevice = mode === "device" || subMode === "device";
      const effectiveCommand = isDevice ? `${loginCommand} --device-auth` : loginCommand;
      const exe = resolveRealCliExecutable("codex", { env: this.#env });
      if (!exe) {
        throw Object.assign(new Error("未安装 Codex CLI，请先安装后再登录"), { status: 503, code: "cli_not_installed" });
      }
      if (typeof createLoginTerminal === "function") {
        const session = await createLoginTerminal({
          command: exe,
          args: isDevice ? ["login", "--device-auth"] : ["login"],
          cwd: resolveUserHome(this.#env),
          envOverrides: terminalEnvOverrides,
          title: isDevice ? "Codex 设备码登录" : "登录 Codex",
          meta: { provider: "codex", profileId },
        });
        return {
          ok: true,
          provider: "codex",
          profileId,
          mode: "embedded",
          terminalSessionId: session.id,
          loginCommand: effectiveCommand,
        };
      }
      return {
        ok: true,
        provider: "codex",
        profileId,
        mode: "terminal",
        openedTerminal: false,
        loginCommand: effectiveCommand,
      };
    }

    if (mode === "terminal") {
      let openedTerminal = false;
      if (process.platform === "darwin" && canOpenHost) {
        try {
          await this.#execFileImpl("osascript", [
            "-e",
            `tell application "Terminal" to do script ${applescriptQuote(loginCommand)}`,
            "-e",
            `tell application "Terminal" to activate`,
          ]);
          openedTerminal = true;
        } catch {}
      }
      return {
        ok: true,
        provider: "codex",
        profileId,
        mode: "terminal",
        openedTerminal,
        loginCommand,
      };
    }

    const client = await this.#getClient(profileId);
    const res = await client.request("account/login/start", { type: "chatgpt" });
    const authUrl = String(res?.authUrl || "");
    const loginId = String(res?.loginId || "");
    const openedBrowser = Boolean(canOpenHost && authUrl && openUrlInBrowser(authUrl, { env: this.#env }));
    return {
      ok: true,
      provider: "codex",
      profileId,
      mode: "oauth",
      authUrl,
      loginId,
      openedBrowser,
      loginCommand,
    };
  }

  async closeProfile(profileId = "default") {
    this.#modelsCache.delete(profileId);
    this.#modelsRefreshInFlight.delete(profileId);
    this.#rateLimitsByProfile.delete(profileId);
    for (const key of this.#retryActivity.keys()) {
      if (key.startsWith(`${profileId}:`)) this.#retryActivity.delete(key);
    }
    const client = this.#clients.get(profileId);
    if (client) {
      this.#clients.delete(profileId);
      await client.close().catch(() => {});
    }
  }

  async close() {
    this.#retryActivity.clear();
    await this.#execRunner.close().catch(() => {});
    for (const client of this.#clients.values()) {
      await client.close();
    }
    this.#clients.clear();
  }
}
