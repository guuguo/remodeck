import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";
import { readFile } from "node:fs/promises";
import { renderInstanceManagerListHtml } from "../public/instance-switcher.js";
import { renderPasteResult } from "../public/unified-accounts.js";
import { bindAccountApiForm } from "../public/account-api-form.js";
import { TRANSLATIONS, WAVE2_ACCOUNT_KEYS, SUPPORTED_LOCALES, setLocale } from "../public/i18n.js";

const source = await readFile(new URL("../public/app.js", import.meta.url), "utf8");
const functionSource = (name) => {
  const start = source.search(new RegExp(`^(?:async )?function ${name}\\(`, "m"));
  assert.ok(start >= 0, name);
  return source.slice(start, source.indexOf("\n}", start) + 2);
};
setLocale("zh-CN", null);

test("instance folder action follows the displayed path and stays local", () => {
  for (const provider of ["codex", "claude"]) {
    const profile = { provider, id: "sample", [provider === "codex" ? "home" : "cliConfigDir"]: "/sample folder" };
    const html = renderInstanceManagerListHtml([profile], { provider });
    assert.match(html, /data-open-profile-folder="sample"/);
    assert.match(html, /aria-label="打开实例文件夹"/);
    assert.doesNotMatch(renderInstanceManagerListHtml([profile], { provider, isRemoteRequest: true }), /data-open-profile-folder/);
  }
  assert.doesNotMatch(renderInstanceManagerListHtml([]), /data-open-profile-folder/);
});

test("unified rows have one primary action, overflow operations, real quota only and no ChatGPT cloning", () => {
  const oauth = { provider: "codex", id: "oauth", installed: true, keySource: "oauth", managed: true, apiConfig: { baseUrl: "https://relay.example.com" } };
  const html = renderInstanceManagerListHtml([oauth]);
  assert.equal((html.match(/data-account-primary/g) || []).length, 1);
  const primary = html.match(/<span data-account-primary>(.*?)<\/span>/s)[1];
  assert.equal((primary.match(/<button/g) || []).length, 1);
  assert.match(html, /<summary[^>]*>⋯<\/summary>/);
  assert.doesNotMatch(html, /account-quota|data-clone-account/);
  assert.match(html, /data-relogin-copy/);
  const api = renderInstanceManagerListHtml([{ provider: "codex", id: "api", installed: true, isolated: false, keySource: "env", keyLast4: "abcd", quota: { summaryText: "unavailable" } }]);
  assert.match(api, /继承系统 Key …abcd/);
  assert.match(api, /data-isolate-account/);
  assert.match(api, /data-clone-account/);
  assert.doesNotMatch(api, /account-quota|data-relogin-copy/);
  assert.match(renderInstanceManagerListHtml([{ ...oauth, quota: { primary: { remainingPercent: 0 }, summaryText: "0%" } }]), /account-quota/);
  assert.doesNotMatch(source, /engineConnectController\?\.open\(/);
});

function formHarness() {
  const el = () => ({ value: "", textContent: "", innerHTML: "", hidden: true, disabled: false, dataset: {}, listeners: {}, addEventListener(type, fn) { this.listeners[type] = fn; } });
  const fields = Object.fromEntries(["baseUrl", "apiKey", "model", "name", "wireApi"].map((key) => [key, el()]));
  const nodes = Object.fromEntries(["data-api-status", "data-api-paste", "data-parse-paste", "data-paste-result", "data-accept-base-url"].map((key) => [key, el()]));
  const submit = el();
  const form = { ...el(), elements: { namedItem: (name) => fields[name] }, querySelector: (selector) => selector === '[type="submit"]' ? submit : nodes[selector.slice(1, -1)] || null };
  form.requestSubmit = () => form.listeners.submit({ preventDefault() {} });
  bindAccountApiForm(form);
  return { form, fields, nodes };
}
async function mockApi(respond, run) {
  const original = { fetch: globalThis.fetch, location: globalThis.location, confirm: globalThis.confirm };
  const calls = [];
  globalThis.location = { href: "https://relay.example.com/i/demo/" };
  globalThis.confirm = () => true;
  globalThis.fetch = async (url, options) => {
    const call = { url, body: JSON.parse(options.body) }; calls.push(call);
    return new Response(JSON.stringify(await respond(call)), { headers: { "Content-Type": "application/json" } });
  };
  try { await run(calls); } finally { Object.assign(globalThis, original); }
}

test("paste parsing shows certain, uncertain, conflict and counts, clears text and never saves", async () => {
  const parsed = { fields: { baseUrl: { confidence: "certain", value: "https://relay.example.com" }, apiKey: { confidence: "conflict", candidates: ["example-key-abcd", "example-key-efgh"] } }, notices: ["已清理格式"], preservedExtras: [{}], unusedLineCount: 2 };
  await mockApi(() => parsed, async (calls) => {
    const { fields, nodes } = formHarness();
    nodes["data-api-paste"].value = "example configuration";
    await nodes["data-parse-paste"].listeners.click();
    assert.equal(nodes["data-api-paste"].value, "");
    assert.equal(fields.baseUrl.value, parsed.fields.baseUrl.value);
    assert.match(nodes["data-paste-result"].innerHTML, /certain.*✓.*conflict/s);
    assert.match(nodes["data-paste-result"].innerHTML, /保留 1 项.*未使用 2 行/);
    assert.doesNotMatch(nodes["data-paste-result"].innerHTML, /example-key/);
    nodes["data-paste-result"].listeners.change({ target: { dataset: { pasteChoice: "apiKey" }, value: "1" } });
    assert.equal(fields.apiKey.value, "example-key-efgh");
    assert.equal(calls.length, 1);
    assert.match(calls[0].url, /\/i\/demo\/api\/profiles\/codex\/parse-paste$/);
  });
  assert.match(renderPasteResult({ fields: { apiKey: { confidence: "uncertain", reason: "internal" } } }), /data-confidence="uncertain"/);
});

test("404 fallback asks explicitly before saving the suggested /v1 address", async () => {
  await mockApi((call) => call.url.endsWith("test-connection") ? { ok: true, suggestedBaseUrl: `${call.body.baseUrl}/v1` } : call.url.endsWith("/create") ? { created: { id: "demo" } } : { ok: true }, async (calls) => {
    const { form, fields, nodes } = formHarness();
    fields.apiKey.value = "example-key-abcd"; fields.baseUrl.value = "https://relay.example.com";
    await form.requestSubmit();
    assert.equal(calls.length, 1);
    assert.match(nodes["data-api-status"].textContent, /404.*\/v1/);
    assert.equal(nodes["data-accept-base-url"].hidden, false);
    await nodes["data-accept-base-url"].listeners.click();
    await new Promise(setImmediate);
    const saved = calls.find((call) => call.url.endsWith("/login"));
    assert.equal(saved.body.baseUrl, "https://relay.example.com/v1");
  });
});

test("login shell and isolation authorize writes, use relative routes and refresh accounts; OAuth clone is blocked", async () => {
  for (const action of ["read-login-shell-env", "isolate", "clone"]) {
    const calls = [], profile = { provider: "codex", id: "demo" };
    const context = vm.createContext({ state: { profiles: [profile] }, t: (key, values) => values ? JSON.stringify(values) : key,
      accountTypeLabel: () => "API Key", globalThis: { confirm: () => true },
      authorizeProfileWrite: async (target, operation) => { assert.equal(target, profile); calls.push(operation); return { replaceExisting: true }; },
      apiPost: async (path) => { calls.push(path); return { savedCount: 1, foundKeys: [{ maskedLast4: "abcd" }] }; },
      refreshProviders: async () => calls.push("refresh"), renderInstanceManagerModal() {}, renderProjectBoard() {}, showToastBanner: (message) => calls.push(message),
    });
    vm.runInContext(functionSource("runAccountFlow"), context);
    await context.runAccountFlow(action, "demo");
    assert.deepEqual(calls.slice(0, 3), [action, `./api/profiles/codex/demo/${action}`, "refresh"]);
    if (action === "read-login-shell-env") assert.match(calls[3], /abcd/);
    context.accountTypeLabel = () => "ChatGPT 登录";
    calls.length = 0;
    await context.runAccountFlow("clone", "demo");
    assert.equal(calls.length, 0);
  }
});

test("import offers explicit local and managed duplicate choices and retains expired accounts", async () => {
  const elements = new Map();
  const $ = (id) => { if (!elements.has(id)) elements.set(id, { value: "", textContent: "", dataset: {}, hidden: true }); return elements.get(id); };
  $("instTokenImportForm").dataset.profileId = "demo"; $("instTokenJsonInput").value = "example credential file";
  let response, payload;
  const context = vm.createContext({ $, state: { profiles: [{ provider: "codex", id: "demo" }] }, t: (key) => key, escapeHtml: (value) => value,
    authorizeProfileWrite: async () => ({}), normalizeApiInput: () => ({ baseUrl: "" }), apiPost: async (path, body) => { payload = body; return response; },
    applyProfileSnapshotPayload() {}, refreshProviders: async () => {}, showToastBanner() {}, closeCodexTokenImport() {},
  });
  vm.runInContext(functionSource("submitCodexTokenImport"), context);
  for (const conflict of ["local_same_account", "managed_duplicate"]) {
    response = { imported: false, conflict };
    await context.submitCodexTokenImport();
    assert.match($("instImportDuplicateChoice").innerHTML, conflict === "local_same_account" ? /force_import.*确认继续导入/ : /replace.*import_new/s);
  }
  response = { imported: true, status: "needs_reauth" };
  await context.submitCodexTokenImport("import_new");
  assert.equal(payload.duplicateAction, "import_new");
  assert.match($("instTokenImportStatus").textContent, /已过期.*已保留/);
});

test("all five account vocabularies match placeholders and expose no internal credential names", () => {
  for (const key of WAVE2_ACCOUNT_KEYS) for (const { code } of SUPPORTED_LOCALES) {
    const value = TRANSLATIONS[code][key];
    assert.ok(value?.trim(), `${code}: ${key}`);
    assert.deepEqual(value.match(/\{\w+\}/g) || [], key.match(/\{\w+\}/g) || []);
    assert.doesNotMatch(value, /id_token|wire_api|refresh_token/);
  }
});
