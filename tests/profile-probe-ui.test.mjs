import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { escapeHtml } from "../public/markdown.js";
import { t, setLocale } from "../public/i18n.js";
setLocale("zh-CN");
import { filterProfilesByProvider, providerDisplayName, renderInstanceManagerListHtml } from "../public/instance-switcher.js";

const source = await readFile(new URL("../public/app.js", import.meta.url), "utf8");
const functions = ["setProfileProbeStatus", "triggerProfileProbe", "renderInstanceManagerModal"]
  .map((name) => {
    const match = source.match(new RegExp(`(?:async )?function ${name}\\([^]*?\\n\\}`));
    assert.ok(match, name);
    return match[0];
  }).join("\n");

function harness({ open = true, provider = "codex", request, models = async () => ({}) } = {}) {
  const classes = new Set();
  const status = { hidden: true, textContent: "", classList: {
    toggle(name, enabled) { enabled ? classes.add(name) : classes.delete(name); },
  } };
  const elements = {
    instanceManagerModal: { open }, instProbeStatus: status,
    instanceManagerList: { innerHTML: "" },
    instProviderTabs: { innerHTML: "" }, instanceCreateForm: {},
    instLoginMethodLabel: {}, instImportMethod: {}, instLocalSummary: { innerHTML: "" },
  };
  const state = {
    profiles: [{ id: "alt", key: `${provider}:alt`, provider, label: "备用实例", installed: true }],
    instanceManagerProvider: provider, probingProfileKeys: new Set(),
  };
  const outside = [];
  const noop = () => {};
  const deps = {
    $: (id) => elements[id], state,
    document: { querySelectorAll: () => [], querySelector: () => null },
    t, escapeHtml,
    filterProfilesByProvider, providerDisplayName, renderInstanceManagerListHtml,
    syncComposerProfileSelect: noop, syncNewProviderPills: noop, syncNewProfileSelect: noop,
    syncProfileSelectors: noop,
    setComposerStatus: (...args) => outside.push(args),
    apiPostWithHotFallback: request, apiGet: models,
    applyProfileSnapshotPayload: (payload) => { if (payload.profiles) state.profiles = payload.profiles; },
    formatActionError: (error) => error.message,
  };
  const trigger = new Function(...Object.keys(deps), `${functions}\nreturn triggerProfileProbe;`)(...Object.values(deps));
  return { trigger: () => trigger({ provider, profileId: "alt" }), state, status, classes, outside, elements };
}

test("instance dialog shows pending probe and clears the busy button on success or failure", async (t) => {
  for (const provider of ["codex", "claude"]) {
    for (const ok of [true, false]) {
      await t.test(`${provider}: ${ok ? "success" : "failed result"}`, async () => {
        let finish;
        const ui = harness({ provider, request: () => new Promise((resolve) => { finish = resolve; }) });
        const pending = ui.trigger();
        assert.equal(ui.status.hidden, false);
        assert.equal(ui.status.textContent, "正在测通 备用实例…");
        assert.match(ui.elements.instanceManagerList.innerHTML, /data-probe-profile="alt"[^>]* disabled>/);
        assert.equal(ui.outside.length, 0);
        finish({ results: [{ ok, latencyMs: 123, error: "示例连接失败\n请检查配置" }] });
        await pending;
        assert.equal(ui.status.textContent, ok ? "测通成功 (123ms)" : "测通失败：示例连接失败\n请检查配置");
        assert.equal(ui.classes.has(ok ? "is-ok" : "is-error"), true);
        assert.doesNotMatch(ui.elements.instanceManagerList.innerHTML, /data-probe-profile="alt"[^>]* disabled>/);
        assert.equal(ui.state.probingProfileKeys.size, 0);
        assert.equal(ui.outside.length, 0);
      });
    }
  }
});

test("transport errors and old-daemon fallback remain visible inside the dialog", async () => {
  const failed = harness({ request: async () => { throw new Error("连接中断"); } });
  await failed.trigger();
  assert.equal(failed.status.textContent, "测通失败：连接中断");
  assert.equal(failed.classes.has("is-error"), true);
  assert.doesNotMatch(failed.elements.instanceManagerList.innerHTML, /data-probe-profile="alt"[^>]* disabled>/);

  const fallback = harness({ request: async () => { throw Object.assign(new Error("not found"), { status: 404 }); } });
  await fallback.trigger();
  assert.match(fallback.status.textContent, /已实时校验模型列表 \(1\/1 可用\)/);
  assert.equal(fallback.state.profiles[0].health.status, "healthy");
  assert.doesNotMatch(fallback.elements.instanceManagerList.innerHTML, /data-probe-profile="alt"[^>]* disabled>/);
  assert.equal(fallback.outside.length, 0);
});

test("probe outside the instance dialog retains composer feedback", async () => {
  const ui = harness({ open: false, request: async () => ({ results: [{ ok: true, latencyMs: 45 }] }) });
  await ui.trigger();
  assert.equal(ui.status.hidden, true);
  assert.equal(ui.outside.at(-1)[1], "测通成功 (45ms)");
});
