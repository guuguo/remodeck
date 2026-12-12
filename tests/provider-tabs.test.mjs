import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import vm from "node:vm";
import {
  PROVIDER_TABS_PREF_KEY,
  computeDefaultHiddenProviderTabs,
  filterComposerProviders,
  filterContinueTargetProfiles,
  hasSavedProviderTabsPref,
  isComposerProfileUsable,
  isComposerProviderEligibleProfile,
  loadHiddenProviderTabs,
  saveHiddenProviderTabs,
  renderProviderTabsHtml,
  renderProviderTabsSettingsHtml,
  visibleProviderFilter,
} from "../public/provider-tabs.js";
import { renderProviderPillsHtml, resolveModelsForProvider, resolveVisibleProviderOrder } from "../public/instance-switcher.js";

test("Agent 筛选入口可隐藏并保存，全部固定保留且隐藏选中项回到全部", () => {
  const data = new Map();
  const storage = { getItem: (key) => data.get(key), setItem: (key, value) => data.set(key, value) };
  assert.deepEqual(loadHiddenProviderTabs(storage), []);
  saveHiddenProviderTabs(["claude", "grok", "all", "unknown"], storage);
  const hidden = loadHiddenProviderTabs(storage);
  assert.deepEqual(hidden, ["claude", "grok"]);
  const html = renderProviderTabsHtml(hidden);
  assert.doesNotMatch(html, /data-provider="(?:claude|grok)"/);
  assert.match(html, /data-provider="all"/);
  assert.match(html, /data-provider="qoder"/);
  assert.match(html, /data-provider-tabs-config/);
  assert.equal(visibleProviderFilter("claude", hidden), "all");
  assert.equal(visibleProviderFilter("qoder", hidden), "qoder");
  assert.match(renderProviderTabsSettingsHtml(hidden), /data-provider-tab-visible="claude">/);
  assert.match(renderProviderTabsSettingsHtml(hidden), /data-provider-tab-visible="qoder" checked/);
  assert.doesNotMatch(renderProviderTabsSettingsHtml(hidden), /data-provider-tab-visible="all"/);
  data.set(PROVIDER_TABS_PREF_KEY, "broken");
  assert.deepEqual(loadHiddenProviderTabs(storage), []);
  saveHiddenProviderTabs([], storage);
  assert.match(renderProviderTabsHtml(loadHiddenProviderTabs(storage)), /data-provider="claude"/);
});

test("Qoder 在新会话选择器和模型目录中可用，隐藏筛选入口不删 Agent", () => {
  assert.match(renderProviderPillsHtml({ selectedProvider: "qoder" }), /data-select-provider="qoder"/);
  assert.deepEqual(resolveModelsForProvider({}, [], "qoder").map((model) => model.id), ["auto", "lite", "performance"]);
  assert.match(renderProviderPillsHtml(), /data-select-provider="grok"/);
});

test("页面勾选处理保存显示偏好，隐藏当前 Agent 时重置筛选，全部显示可恢复", async () => {
  const source = await readFile(new URL("../public/app.js", import.meta.url), "utf8");
  const change = source.match(/\$\("providerTabsSettingsMenu"\)\.addEventListener\("change", \(e\) => \{[\s\S]*?\n  \}\);/)[0];
  const click = source.match(/\$\("providerTabsSettingsMenu"\)\.addEventListener\("click", \(e\) => \{[\s\S]*?\n  \}\);/)[0];
  const handlers = {};
  const state = { hiddenProviderTabs: [], providerFilter: "qoder", threads: [{ id: "qoder:default:one" }] };
  let saved;
  vm.runInNewContext(change + "\n" + click, { state, $: () => ({ addEventListener: (type, handler) => { handlers[type] = handler; } }),
    saveHiddenProviderTabs: (hidden) => { saved = [...hidden]; },
    setProviderFilter: (selected) => { state.providerFilter = visibleProviderFilter(selected, state.hiddenProviderTabs); },
  });
  handlers.change({ target: { closest: () => ({ dataset: { providerTabVisible: "qoder" }, checked: false }) } });
  assert.deepEqual(saved, ["qoder"]);
  assert.equal(state.providerFilter, "all");
  assert.equal(state.threads.length, 1);
  handlers.click({ target: { closest: () => ({}) } });
  assert.deepEqual(saved, []);
  assert.equal(state.threads.length, 1);
});

test("未保存偏好时按可用状态与已有会话收敛智能体", () => {
  const store = new Map();
  const storage = { getItem: (key) => store.get(key) ?? null, setItem: (key, value) => store.set(key, value) };
  assert.equal(hasSavedProviderTabsPref(storage), false);
  const hidden = computeDefaultHiddenProviderTabs([
    { provider: "codex", account: { signedIn: true } },
    { provider: "claude", account: { signedIn: false } },
    { provider: "antigravity", account: { signedIn: true } },
    { provider: "grok", authenticated: true },
    { provider: "zcode", authenticated: true, health: { status: "unavailable" } },
  ]);
  assert.deepEqual(hidden, ["claude", "qoder", "zcode"]);
  assert.ok(!computeDefaultHiddenProviderTabs([], null, [{ id: "claude:default:one" }]).includes("claude"));
  assert.ok(computeDefaultHiddenProviderTabs([]).includes("codex"));
  assert.match(renderProviderTabsSettingsHtml(hidden), /data-overflow-provider="claude"/);
  saveHiddenProviderTabs(hidden, storage);
  assert.equal(hasSavedProviderTabsPref(storage), true);
});

test("传入动态发现的 ACP 智能体列表时自动展示标签并纳入筛选偏好", () => {
  const activeProviders = [
    { id: "codex", label: "Codex" },
    { id: "gemini", label: "Gemini CLI", autoDiscovered: true },
  ];
  const hidden = computeDefaultHiddenProviderTabs([
    { provider: "codex", account: { signedIn: true } },
    { provider: "gemini", installed: true, online: true, autoDiscovered: true },
  ], activeProviders);
  assert.equal(hidden.includes("gemini"), false);
  const tabsHtml = renderProviderTabsHtml(hidden, "all", activeProviders);
  assert.match(tabsHtml, /data-provider="gemini"/);
  const settingsHtml = renderProviderTabsSettingsHtml(hidden, activeProviders);
  assert.match(settingsHtml, /data-provider-tab-visible="gemini"/);
});

test("服务端 settings 支持持久化并规范化 hiddenProviderTabs，且前端勾选同步到 api/settings", async () => {
  const { mkdtemp, rm } = await import("node:fs/promises");
  const os = await import("node:os");
  const { join } = await import("node:path");
  const { createThreadMetaStore } = await import("../src/thread-meta-store.mjs");
  const tmpDir = await mkdtemp(join(os.tmpdir(), "ac-provider-tabs-settings-"));
  try {
    const store = createThreadMetaStore({ filePath: join(tmpDir, "thread-meta.json") });
    assert.equal(store.getSettings().hiddenProviderTabs, null);
    const updated = await store.setSettings({ hiddenProviderTabs: ["grok", "all", "grok", "claude"] });
    assert.deepEqual(updated.hiddenProviderTabs, ["grok", "claude"]);

    const reloaded = createThreadMetaStore({ filePath: join(tmpDir, "thread-meta.json") });
    await reloaded.setSettings({});
    assert.deepEqual(reloaded.getSettings().hiddenProviderTabs, ["grok", "claude"]);

    const cleared = await reloaded.setSettings({ hiddenProviderTabs: [] });
    assert.deepEqual(cleared.hiddenProviderTabs, []);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }

  const source = await readFile(new URL("../public/app.js", import.meta.url), "utf8");
  const change = source.match(/\$\("providerTabsSettingsMenu"\)\.addEventListener\("change", \(e\) => \{[\s\S]*?\n  \}\);/)[0];
  const click = source.match(/\$\("providerTabsSettingsMenu"\)\.addEventListener\("click", \(e\) => \{[\s\S]*?\n  \}\);/)[0];
  const handlers = {};
  const state = { hiddenProviderTabs: [], providerFilter: "qoder", providers: [] };
  const posted = [];
  vm.runInNewContext(change + "\n" + click, {
    state,
    $: () => ({ addEventListener: (type, handler) => { handlers[type] = handler; } }),
    saveHiddenProviderTabs: () => {},
    setProviderFilter: (selected) => { state.providerFilter = visibleProviderFilter(selected, state.hiddenProviderTabs); },
    apiPost: async (path, body) => { posted.push({ path, body }); return { ok: true }; },
  });
  handlers.change({ target: { closest: () => ({ dataset: { providerTabVisible: "qoder" }, checked: false }) } });
  handlers.click({ target: { closest: () => ({}) } });
  assert.deepEqual(JSON.parse(JSON.stringify(posted)), [
    { path: "api/settings", body: { hiddenProviderTabs: ["qoder"] } },
    { path: "api/settings", body: { hiddenProviderTabs: [] } },
  ]);
});

test("filterComposerProviders 保留已显示且结构可用但运行时暂不可用的 Agent，同时过滤隐藏与未登录入口", () => {
  const profiles = [
    { provider: "antigravity", id: "desktop", installed: true, online: true, health: { status: "healthy" }, account: { signedIn: true } },
    { provider: "codex", id: "codex", installed: true, online: true, health: { status: "unavailable" }, account: { signedIn: true } },
    { provider: "codex", id: "default", installed: true, online: true, health: { status: "unavailable" }, account: { signedIn: true } },
    { provider: "claude", id: "claude-hotmail", installed: true, online: true, authenticated: true, health: { status: "healthy" } },
    { provider: "grok", id: "default", installed: true, online: false, authenticated: false, account: { signedIn: false }, health: { status: "unknown" } },
    { provider: "grok", id: "work", installed: true, online: true, authenticated: true, health: { status: "unavailable" } },
    { provider: "zcode", id: "default", installed: true, online: true, authenticated: true, health: { status: "unknown" } },
    { provider: "web", id: "chatgpt", installed: false, online: false, health: { status: "unavailable" } },
    { provider: "kimi", id: "default", installed: true, online: true, health: { status: "unknown", disabled: true } },
    { provider: "codebuddy", id: "default", installed: true, online: true, authenticated: false, health: { status: "unknown" } },
  ];

  // Runtime health=unavailable stays unusable for preferred profile selection, yet structurally eligible for provider dropdown.
  assert.equal(isComposerProfileUsable(profiles[0]), true);
  assert.equal(isComposerProfileUsable(profiles[1]), false);
  assert.equal(isComposerProviderEligibleProfile(profiles[1]), true);
  assert.equal(isComposerProfileUsable(profiles[4]), false);
  assert.equal(isComposerProviderEligibleProfile(profiles[4]), false);
  assert.equal(isComposerProviderEligibleProfile(profiles[5]), true);
  assert.equal(isComposerProviderEligibleProfile(profiles[7]), false);
  assert.equal(isComposerProviderEligibleProfile(profiles[8]), false);
  assert.equal(isComposerProviderEligibleProfile(profiles[9]), false);

  const visibleOrder = ["antigravity", "codex", "claude", "grok", "zcode", "web", "gemini", "kimi", "codebuddy"];
  assert.deepEqual(
    filterComposerProviders(visibleOrder, profiles, ["grok", "zcode", "gemini", "kimi", "codebuddy"]),
    ["antigravity", "codex", "claude", "web"],
  );
  assert.deepEqual(
    filterComposerProviders(visibleOrder, profiles, ["gemini", "kimi", "codebuddy"]),
    ["antigravity", "codex", "claude", "grok", "zcode", "web"],
  );
});

test("离线网页 AI 默认显示且保留新建入口，显式隐藏仍生效", () => {
  const profiles = [
    { provider: "codex", id: "default", installed: true, online: true, authenticated: true },
    { provider: "web", id: "gemini", installed: false, online: false },
    { provider: "web", id: "aistudio", installed: false, online: false },
    { provider: "web", id: "chatgpt", installed: false, online: false },
  ];
  assert.equal(computeDefaultHiddenProviderTabs(profiles, ["web"]).includes("web"), false);
  assert.equal(computeDefaultHiddenProviderTabs(profiles, ["web"]).includes("claude"), true);
  assert.deepEqual(filterComposerProviders(["codex", "web"], profiles), ["codex", "web"]);
  assert.deepEqual(filterComposerProviders(["codex", "web"], profiles, ["web"]), ["codex"]);
  assert.deepEqual(filterComposerProviders(["web"], profiles, ["web"]), []);
  assert.deepEqual(filterComposerProviders(["claude", "web"], profiles, ["web"]), ["claude"]);
  assert.doesNotMatch(renderProviderTabsHtml(["web"], "all", ["web"]), /data-provider="web"/);

  for (const visiblePrefs of [[], { selectedKeys: ["codex:default"], knownKeys: ["codex:default"] }]) {
    assert.ok(resolveVisibleProviderOrder(profiles, visiblePrefs).includes("web"));
    const online = profiles.map((p) => p.provider === "web" ? { ...p, installed: true, online: true } : p);
    assert.ok(resolveVisibleProviderOrder(online, visiblePrefs).includes("web"));
  }
});

test("filterContinueTargetProfiles 仅保留已显示且有可用账号的 Agent，并过滤隐藏与未登录项", async () => {
  const profiles = [
    { provider: "antigravity", id: "desktop", installed: true, online: true, account: { signedIn: true }, health: { status: "healthy" } },
    { provider: "codex", id: "primary", installed: true, online: true, authenticated: true, account: { signedIn: true }, health: { status: "unavailable" } },
    { provider: "codex", id: "disabled", installed: true, online: true, authenticated: true, account: { signedIn: true }, health: { status: "healthy", disabled: true } },
    { provider: "codex", id: "unauthed", installed: true, online: true, needsLogin: true, authenticated: false, account: { signedIn: false }, health: { status: "unknown" } },
    { provider: "claude", id: "alice-work", installed: true, online: true, authenticated: true, account: { signedIn: true }, health: { status: "healthy" } },
    { provider: "claude", id: "default", installed: true, online: true, authenticated: true, account: { signedIn: true }, health: { status: "unavailable" } },
    { provider: "claude", id: "hidden-by-pref", installed: true, online: true, authenticated: true, account: { signedIn: true }, health: { status: "healthy" } },
    { provider: "grok", id: "signed", installed: true, online: true, authenticated: true, account: { signedIn: true }, health: { status: "healthy" } },
    { provider: "grok", id: "default", installed: true, online: false, authenticated: false, account: { signedIn: false }, health: { status: "unknown" } },
    { provider: "qoder", id: "default", installed: true, online: true, health: { status: "unknown" } },
    { provider: "web", id: "gemini", installed: true, online: true, authenticated: true, account: { signedIn: true }, health: { status: "healthy" } },
    { provider: "web", id: "offline", installed: false, online: false, authenticated: false, account: { signedIn: false }, health: { status: "unavailable" } },
    { provider: "opencode", id: "default", installed: true, online: true, health: { status: "healthy" } },
  ];
  const visibleProfiles = profiles.filter((p) => !(p.provider === "claude" && p.id === "hidden-by-pref"));
  const visibleProviders = ["antigravity", "codex", "claude", "grok", "qoder", "web", "opencode"];

  const picked = filterContinueTargetProfiles({
    profiles,
    visibleProfiles,
    visibleProviders,
    hiddenProviderTabs: ["grok", "qoder"],
  });
  assert.deepEqual(
    picked.map((p) => `${p.provider}:${p.id}`),
    ["antigravity:desktop", "codex:primary", "claude:alice-work", "web:gemini", "opencode:default"],
  );

  // When web tab is explicitly hidden, web profiles are also excluded.
  const withoutWeb = filterContinueTargetProfiles({
    profiles,
    visibleProfiles,
    visibleProviders,
    hiddenProviderTabs: ["grok", "qoder", "web"],
  });
  assert.deepEqual(
    withoutWeb.map((p) => `${p.provider}:${p.id}`),
    ["antigravity:desktop", "codex:primary", "claude:alice-work", "opencode:default"],
  );

  // Even when a provider tab is shown, unauthenticated / needsLogin profiles are excluded.
  const withGrokShown = filterContinueTargetProfiles({
    profiles,
    visibleProfiles,
    visibleProviders,
    hiddenProviderTabs: ["qoder", "web"],
  });
  assert.ok(withGrokShown.some((p) => p.provider === "grok" && p.id === "signed"));
  assert.ok(!withGrokShown.some((p) => p.provider === "grok" && p.id === "default"));

  const appSource = await readFile(new URL("../public/app.js", import.meta.url), "utf8");
  assert.match(appSource, /function openContinueThreadModal\(threadId\)[\s\S]*?filterContinueTargetProfiles\(/);
});
