import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import os from "node:os";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { renderQueuedTurnsPanelHtml, resolveComposerSubmission, submitComposerRequest } from "../public/composer-mode.js";
import { classifyProfileError, isIgnorableTurnError, normalizeProfileHealth } from "../src/profile-health.mjs";
import { ProviderHub } from "../src/provider-hub.mjs";
import { createThreadMetaStore } from "../src/thread-meta-store.mjs";

test("页面未识别运行态时，thread_busy 转入排队并保留图片与参数", async () => {
  const payload = {
    threadId: "codex:default:busy-thread",
    text: "下一步",
    images: [{ name: "image.jpg", dataUrl: "data:image/jpeg;base64,AA==" }],
    model: "gpt-6.1",
    effort: "high",
    permissionMode: "workspace",
    goalMode: true,
  };
  const calls = [];
  const queued = { items: [{ id: "queued-1", text: payload.text }] };
  const post = async (path, body, options) => {
    calls.push({ path, body, options });
    if (path === "api/turn") throw Object.assign(new Error("当前会话正在运行"), { status: 409, code: "thread_busy" });
    return queued;
  };
  const options = { timeoutMs: 60_000 };
  assert.deepEqual(await submitComposerRequest(post, { action: "turn", payload, options }), { action: "queue", result: queued });
  assert.deepEqual(calls, [
    { path: "api/turn", body: { ...payload, steer: false }, options },
    { path: "api/thread/queue", body: payload, options },
  ]);
});

test("正常发送、主动排队和插话保留原请求，其他错误不自动重发", async () => {
  const payload = { threadId: "codex:default:thread", text: "继续" };
  for (const action of ["turn", "queue", "steer"]) {
    const calls = [];
    const result = { ok: true };
    assert.deepEqual(await submitComposerRequest(async (path, body) => {
      calls.push({ path, body });
      return result;
    }, { action, payload }), { action, result });
    assert.deepEqual(calls, [{
      path: action === "queue" ? "api/thread/queue" : "api/turn",
      body: action === "queue" ? payload : { ...payload, steer: action === "steer" },
    }]);
  }
  for (const [action, code, status, msg] of [
    ["turn", "writer_conflict", 409, "会话正被本地客户端占用"],
    ["turn", "rpc_error", 500, "thread 01a178b2 already has an active writer"],
  ]) {
    const queued = { items: [{ id: "q-writer", text: payload.text }] };
    const calls = [];
    const res = await submitComposerRequest(async (path, body) => {
      calls.push({ path, body });
      if (path === "api/turn") {
        throw Object.assign(new Error(msg), { code, status });
      }
      return queued;
    }, { action, payload });
    assert.deepEqual(res, { action: "queue", result: queued });
    assert.equal(calls.length, 2);
  }
  assert.equal(isIgnorableTurnError(new Error("thread 01a178b2 already has an active writer")), true);
  assert.equal(
    normalizeProfileHealth({ status: "unavailable", detail: "thread 01a178b2 already has an active writer" }).status,
    "unknown",
  );
  for (const [action, code, status] of [["turn", "timeout", 504], ["steer", "thread_busy", 409]]) {
    let count = 0;
    const error = Object.assign(new Error(code), { code, status });
    await assert.rejects(submitComposerRequest(async () => {
      count += 1;
      throw error;
    }, { action, payload }), (err) => err === error);
    assert.equal(count, 1);
  }
});

test("Codex Mock 协议的忙碌错误转入控制端队列，前一轮结束后自动发送", async (t) => {
  const root = await mkdtemp(resolve(os.tmpdir(), "ac-composer-queue-"));
  const codexHome = resolve(root, "codex");
  await mkdir(codexHome);
  const hub = new ProviderHub({
    dataDir: resolve(root, "data"),
    env: {
      ...process.env,
      HOME: root,
      USERPROFILE: root,
      CODEX_BIN: fileURLToPath(new URL("./helpers/mock-codex-cli.mjs", import.meta.url)),
      AGENT_CONTROL_CODEX_HOMES: JSON.stringify([{ id: "default", home: codexHome }]),
      AGENT_CONTROL_CLAUDE_CONFIG_DIRS: "[]",
      AGENT_CONTROL_AGY_APP_DATA_DIRS: "[]",
      AGENT_CONTROL_GROK_HOMES: "[]",
    },
  });
  t.after(async () => {
    await hub.close();
    await rm(root, { recursive: true, force: true });
  });
  await hub.init();
  const started = await hub.startThread({ provider: "codex", cwd: root, text: "当前任务 [SLOW]" });
  const payload = {
    threadId: started.thread.id,
    text: "完成后处理这条消息",
    images: [{ name: "image.png", dataUrl: "data:image/png;base64,AA==" }],
  };
  const submitted = await submitComposerRequest((path, body) => path === "api/turn"
    ? hub.sendTurn(body)
    : hub.queueTurn(body), { action: "turn", payload });
  assert.equal(submitted.action, "queue");
  assert.equal(submitted.result.items.length, 1);
  assert.equal(submitted.result.items[0].imageCount, 1);
  await hub.interrupt({ threadId: started.thread.id });
  const deadline = Date.now() + 5_000;
  let delivered = false;
  while (Date.now() < deadline) {
    const read = await hub.readThread(started.thread.id);
    delivered = read.thread.turns.some((turn) => turn.status === "completed"
      && turn.items.some((item) => item.type === "userMessage"
        && JSON.stringify(item).includes(payload.text)));
    if (delivered) break;
    await new Promise((done) => setTimeout(done, 25));
  }
  assert.ok(delivered, "排队消息应在前一轮结束后通过 Mock CLI 执行完成");
  assert.equal((await hub.listQueuedTurns(started.thread.id)).length, 0);
});

test("编辑排队消息模式：返回 update_queue 动作且高亮编辑中的条目", () => {
  const sub = resolveComposerSubmission({
    hasActiveThread: true,
    isRunning: true,
    isSubmitting: false,
    isEditingQueue: true,
    mode: "queue",
    text: "补充图片说明",
    imageCount: 1,
  });
  assert.deepEqual(sub, { action: "update_queue", canSubmit: true, buttonLabel: "保存更新" });

  const emptySub = resolveComposerSubmission({
    hasActiveThread: true,
    isRunning: true,
    isSubmitting: false,
    isEditingQueue: true,
    mode: "queue",
    text: "   ",
    imageCount: 0,
  });
  assert.deepEqual(emptySub, { action: "noop", canSubmit: false, buttonLabel: "保存更新" });

  const html = renderQueuedTurnsPanelHtml([
    { id: "q-1", position: 1, text: "第一条", imageCount: 1, source: "control", canCancel: true },
    { id: "q-2", position: 2, text: "第二条", imageCount: 0, source: "control", canCancel: true },
  ], { editingId: "q-1" });
  assert.match(html, /class="queued-item\s+[^"]*is-editing"/);
  assert.match(html, /编辑中/);

  const fileOnlyActive = resolveComposerSubmission({
    hasActiveThread: true,
    isRunning: false,
    isSubmitting: false,
    isEditingQueue: false,
    mode: "queue",
    text: "   ",
    imageCount: 0,
    fileCount: 1,
  });
  assert.deepEqual(fileOnlyActive, { action: "turn", canSubmit: true, buttonLabel: "发送" });

  const fileOnlyNew = resolveComposerSubmission({
    hasActiveThread: false,
    isRunning: false,
    isSubmitting: false,
    isEditingQueue: false,
    mode: "queue",
    text: "",
    imageCount: 0,
    fileCount: 2,
  });
  assert.deepEqual(fileOnlyNew, { action: "new", canSubmit: true, buttonLabel: "新建并发送" });
});

test("单轮内容风控/上下文超长/等待超时不污染实例健康状态，且鉴权与订阅异常精准归类", () => {
  const nowMs = 1_800_000_000_000;
  const nowSec = Math.floor(nowMs / 1000);
  const policyMsg = "This content was flagged for possible cybersecurity risk. If this seems wrong, try rephrasing your request. If you’re doing authorized security work that requires more cyber permissive safeguards, apply for Daybreak access via https://platform.openai.com/settings/organization/status-and-access before retrying.";
  const ctxMsg = "context_length_exceeded: maximum context length reached";
  const bgWaitMsg = "the wait for background work ran out after 600 s and exit stopped 1 background task (demo-1). Pass --background-wait-timeout <secs> to wait longer";

  for (const msg of [policyMsg, ctxMsg, bgWaitMsg]) {
    assert.equal(isIgnorableTurnError(msg), true);
    assert.equal(classifyProfileError(msg, { now: nowMs }).status, "unknown");
    const healed = normalizeProfileHealth({
      status: "unavailable",
      reasonCode: "error",
      shortReason: "暂不可用",
      detail: msg,
      checkedAt: nowSec,
    }, { installed: true, now: nowMs });
    assert.equal(healed.status, "unknown");
    assert.equal(healed.reasonCode, "");
    assert.equal(healed.detail, "");
  }

  const refreshErrMsg = "Your access token could not be refreshed. Please log out and sign in again.";
  const refreshClassified = classifyProfileError(refreshErrMsg, { now: nowMs });
  assert.equal(refreshClassified.status, "unavailable");
  assert.equal(refreshClassified.reasonCode, "auth");
  assert.equal(refreshClassified.shortReason, "鉴权失效");

  const billingMsg = "Claude Code can't use your Claude subscription, usually because a payment is past due · Pay or renew at https://claude.ai/settings/billing";
  const billingClassified = classifyProfileError(billingMsg, { now: nowMs });
  assert.equal(billingClassified.status, "unavailable");
  assert.equal(billingClassified.reasonCode, "billing");
  assert.equal(billingClassified.shortReason, "订阅异常");

  // Legacy persisted reasonCode="error" entries for real auth/billing issues must stay unavailable and upgrade.
  const upgradedAuth = normalizeProfileHealth({
    status: "unavailable",
    reasonCode: "error",
    shortReason: "暂不可用",
    detail: refreshErrMsg,
    checkedAt: nowSec - 86_400,
  }, { installed: true, now: nowMs });
  assert.equal(upgradedAuth.status, "unavailable");
  assert.equal(upgradedAuth.reasonCode, "auth");
  assert.equal(upgradedAuth.shortReason, "鉴权失效");

  const upgradedBilling = normalizeProfileHealth({
    status: "unavailable",
    reasonCode: "error",
    shortReason: "暂不可用",
    detail: billingMsg,
    checkedAt: nowSec - 86_400,
  }, { installed: true, now: nowMs });
  assert.equal(upgradedBilling.status, "unavailable");
  assert.equal(upgradedBilling.reasonCode, "billing");
  assert.equal(upgradedBilling.shortReason, "订阅异常");

  // Transient network failure gets cooldownUntil and auto-recovers when expired; legacy checkedAt > 5m also recovers.
  const netClassified = classifyProfileError("fetch failed ECONNREFUSED 502 Bad Gateway", { now: nowMs });
  assert.equal(netClassified.status, "unavailable");
  assert.equal(netClassified.reasonCode, "network");
  assert.equal(netClassified.shortReason, "线路不通");
  assert.ok(netClassified.cooldownUntil > nowSec);

  assert.equal(
    normalizeProfileHealth({ ...netClassified, checkedAt: nowSec }, { installed: true, now: nowMs + 60_000 }).status,
    "unavailable",
  );
  assert.equal(
    normalizeProfileHealth({ ...netClassified, checkedAt: nowSec }, { installed: true, now: (netClassified.cooldownUntil + 5) * 1000 }).status,
    "unknown",
  );
  assert.equal(
    normalizeProfileHealth({
      status: "unavailable",
      reasonCode: "network",
      shortReason: "线路不通",
      detail: "timed out",
      cooldownUntil: 0,
      checkedAt: nowSec - 301,
    }, { installed: true, now: nowMs }).status,
    "unknown",
  );
});

test("ProviderHub 在 turn/completed 失败时忽略单轮拦截与未知错误，仅在真实账号鉴权失效时标为不可用", async (t) => {
  const tmpDir = await mkdtemp(resolve(os.tmpdir(), "ac-turn-health-"));
  const store = createThreadMetaStore({ filePath: resolve(tmpDir, "thread-meta.json") });
  await store.setProfileMeta("codex:main", { status: "healthy" });
  await store.setProfileMeta("codex:authfail", { status: "healthy" });

  let callbacks;
  const hub = new ProviderHub({
    providers: [{
      id: "codex",
      label: "Codex",
      setCallbacks(value) { callbacks = value; },
      async listProfiles() {
        return [
          { id: "main", provider: "codex", label: "Codex Main", installed: true, account: { signedIn: true, email: "alice@example.com" } },
          { id: "authfail", provider: "codex", label: "Codex Alt", installed: true, account: { signedIn: true, email: "bob@example.com" } },
        ];
      },
      async close() {},
    }],
    metaStore: store,
    dataDir: tmpDir,
    enableQueueDrain: false,
    autoMaintainClis: false,
  });
  t.after(async () => {
    await hub.close();
    await store.flush?.();
    await rm(tmpDir, { recursive: true, force: true, maxRetries: 5 });
  });

  // 1. Content-policy refusal & generic unclassified turn error must NOT poison codex:main.
  callbacks.onEvent({
    type: "codex_notification",
    provider: "codex",
    profileId: "main",
    threadId: "codex:main:t1",
    method: "turn/completed",
    params: {
      turn: {
        id: "turn-policy",
        status: "failed",
        error: { message: "This content was flagged for possible cybersecurity risk. If this seems wrong, try rephrasing your request." },
      },
    },
  });
  callbacks.onEvent({
    type: "codex_notification",
    provider: "codex",
    profileId: "main",
    threadId: "codex:main:t1",
    method: "turn/completed",
    params: {
      turn: {
        id: "turn-generic",
        status: "failed",
        error: { message: "Some unexpected single-turn model output failure" },
      },
    },
  });

  // 2. Real token refresh error on codex:authfail MUST mark codex:authfail unavailable/auth (also serializes profileWriteChain).
  callbacks.onEvent({
    type: "codex_notification",
    provider: "codex",
    profileId: "authfail",
    threadId: "codex:authfail:t2",
    method: "turn/completed",
    params: {
      turn: {
        id: "turn-auth",
        status: "failed",
        error: { message: "Your access token could not be refreshed. Please log out and sign in again." },
      },
    },
  });

  const deadline = Date.now() + 2_000;
  while (Date.now() < deadline) {
    if (store.getProfileMeta("codex:authfail")?.status === "unavailable") break;
    await new Promise((done) => setTimeout(done, 20));
  }

  const mainHealth = store.getProfileMeta("codex:main");
  assert.equal(mainHealth?.status, "healthy");

  const authFailHealth = store.getProfileMeta("codex:authfail");
  assert.equal(authFailHealth?.status, "unavailable");
  assert.equal(authFailHealth?.reasonCode, "auth");
  assert.equal(authFailHealth?.shortReason, "鉴权失效");
});
