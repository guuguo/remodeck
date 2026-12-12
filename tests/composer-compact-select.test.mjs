import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";
import { extractSelectDescriptor, renderCustomSelectMenuHtml, renderCustomSelectTriggerInnerHtml } from "../public/custom-select.js";
import {
  compactModelBadgeLabel,
  ensurePreferredModelInList,
  pickDefaultModelForProvider,
  resolveAntigravityModelSelection,
} from "../public/instance-switcher.js";
import { formatTurnModelBadge } from "../public/markdown.js";

test("composer compact labels preserve selected values and full dropdown information", () => {
  for (const [id, value, full, compact] of [
    ["permissionSelect", "turbo", "Turbo（自动批准）", "Turbo"],
    ["permissionSelect", "workspace", "工作区读写", "工作区"],
    ["modelSelect", "gemini-4-carbon-high", "Gemini 4 Carbon (High)", "Carbon H"],
    ["modelSelect", "gemini-4-hydrogen", "Gemini 4 Hydrogen", "Hydrogen"],
    ["modelSelect", "gemini-4-argon", "Gemini 4 Argon", "Argon"],
    ["modelSelect", "claude-opus-5-5", "Claude Opus 5.5", "Opus 5.5"],
    ["effortSelect", "high", "高思考", "高思考"],
  ]) {
    const descriptor = extractSelectDescriptor({ id, value, options: [{ value, textContent: full }] });
    assert.equal(descriptor.value, value);
    assert.equal(descriptor.selectedLabel, full);
    assert.equal(descriptor.triggerLabel, compact);
    assert.ok(renderCustomSelectTriggerInnerHtml(descriptor).includes(`>${compact}<`));
    assert.ok(renderCustomSelectMenuHtml(descriptor).includes(full));
  }

  assert.deepEqual(resolveAntigravityModelSelection("gemini-4-hydrogen-medium"), {
    baseModel: "gemini-4-hydrogen",
    effort: "medium",
  });
  const mergedAgyModels = [
    { id: "gemini-pro-orchestrator", model: "gemini-pro-orchestrator", baseModel: "gemini-pro-orchestrator", provider: "antigravity" },
    { id: "gemini-4-hydrogen", model: "gemini-4-hydrogen", baseModel: "gemini-4-hydrogen", provider: "antigravity" },
  ];
  const dedupedList = ensurePreferredModelInList(mergedAgyModels, "antigravity", "gemini-4-hydrogen-medium");
  assert.equal(dedupedList.length, 2);
  assert.equal(pickDefaultModelForProvider(dedupedList, "antigravity", "gemini-4-hydrogen-medium")?.id, "gemini-4-hydrogen");
});

test("composer profile trigger uses account label while menu retains health and quota details", () => {
  const descriptor = extractSelectDescriptor({
    id: "composerProfileSelect",
    value: "work",
    options: [{ value: "work", textContent: "Codex · guuguo自用 · alice@qq.com · 可用 · 周95%", dataset: { compactLabel: "guuguo自用" } }],
  });
  assert.equal(descriptor.triggerLabel, "guuguo自用");
  const trigger = renderCustomSelectTriggerInnerHtml(descriptor);
  assert.match(trigger, /guuguo自用/);
  assert.doesNotMatch(trigger, /Codex|qq.com|周95%/);
  assert.match(renderCustomSelectMenuHtml(descriptor), /Codex · guuguo自用 · alice@qq.com · 可用 · 周95%/);
});

test("continue modal selects use field variant with provider icon, full labels, and dialog top-layer wiring", async () => {
  const agentDesc = extractSelectDescriptor({
    id: "continueAgentSelect",
    value: "codex:work",
    options: [
      { value: "codex:work", textContent: "Codex · Work", selected: true },
      { value: "", textContent: "暂无已安装的 Agent", selected: false },
    ],
  });
  assert.equal(agentDesc.variant, "field");
  assert.match(agentDesc.leadingHtml, /ac-provider-icon is-codex/);
  const agentTriggerHtml = renderCustomSelectTriggerInnerHtml(agentDesc);
  assert.match(agentTriggerHtml, /ac-provider-icon is-codex/);
  assert.match(agentTriggerHtml, /Codex · Work/);

  const agentMenuHtml = renderCustomSelectMenuHtml(agentDesc);
  assert.match(agentMenuHtml, /data-ac-option-value="codex:work"[^>]*>[\s\S]*ac-provider-icon is-codex/);

  const emptyAgentDesc = extractSelectDescriptor({
    id: "continueAgentSelect",
    value: "",
    options: [{ value: "", textContent: "暂无已安装的 Agent", selected: true }],
  });
  assert.equal(emptyAgentDesc.variant, "field");
  assert.equal(emptyAgentDesc.leadingHtml, "");
  assert.doesNotMatch(renderCustomSelectTriggerInnerHtml(emptyAgentDesc), /ac-provider-icon/);

  const modelDesc = extractSelectDescriptor({
    id: "continueModelSelect",
    value: "gemini-4-carbon-high",
    options: [{ value: "gemini-4-carbon-high", textContent: "Gemini 4 Carbon (High)", selected: true }],
  });
  assert.equal(modelDesc.variant, "field");
  assert.equal(modelDesc.triggerLabel, "Gemini 4 Carbon (High)");
  assert.ok(renderCustomSelectTriggerInnerHtml(modelDesc).includes(">Gemini 4 Carbon (High)<"));

  const effortDesc = extractSelectDescriptor({
    id: "continueEffortSelect",
    disabled: true,
    value: "",
    options: [{ value: "", textContent: "默认强度", selected: true }],
  });
  assert.equal(effortDesc.variant, "field");
  assert.equal(effortDesc.disabled, true);
  assert.ok(renderCustomSelectTriggerInnerHtml(effortDesc).includes(">默认强度<"));

  const [indexHtml, appJs, appCss, customSelectJs] = await Promise.all([
    readFile(new URL("../public/index.html", import.meta.url), "utf8"),
    readFile(new URL("../public/app.js", import.meta.url), "utf8"),
    readFile(new URL("../public/app.css", import.meta.url), "utf8"),
    readFile(new URL("../public/custom-select.js", import.meta.url), "utf8"),
  ]);

  assert.match(indexHtml, /<div class="field"><span>Agent · 账号<\/span><select id="continueAgentSelect"/);
  assert.match(indexHtml, /<div class="field"><span>模型<\/span><select id="continueModelSelect"/);
  assert.match(indexHtml, /<div class="field"><span>思考强度<\/span><select id="continueEffortSelect"/);

  const initMatch = appJs.match(/initComposerCustomSelects\(\[([\s\S]*?)\]\)/);
  assert.ok(initMatch?.[1], "app.js should invoke initComposerCustomSelects");
  for (const id of ["continueAgentSelect", "continueModelSelect", "continueEffortSelect"]) {
    assert.ok(initMatch[1].includes(`"${id}"`), `initComposerCustomSelects missing ${id}`);
  }

  assert.match(customSelectJs, /closest\?\.\("dialog\[open\]"\)/);
  assert.match(appCss, /select\.is-custom-enhanced[\s\S]*?display:\s*none\s*!important;/);
  assert.match(appCss, /\.ac-select-trigger\.is-variant-field\s*\{/);
});

test("provider-prefixed model labels show concrete model names in trigger and turn badges", () => {
  for (const [value, full, compact] of [
    ["google-ai-plan/gemini-4-neon", "Google AI Ultra plan / Gemini 4 Neon", "Neon"],
    ["google-ai-plan/gemini-3.5-flash-lite", "Google AI Ultra plan / Gemini 3.5 Flash-Lite", "3.5 Flash Lite"],
    ["google-ai-plan/gemini-flash-lite-latest", "Google AI Ultra plan / Gemini Flash-Lite Latest", "Flash-Lite Latest"],
    ["opencode/big-pickle", "OpenCode / Big Pickle", "Big Pickle"],
    ["opencode/flint-1.1-free", "OpenCode / Flint 1.1 Free", "Flint 1.1 Free"],
  ]) {
    assert.equal(compactModelBadgeLabel(full), compact);
    const descriptor = extractSelectDescriptor({ id: "modelSelect", value, options: [{ value, textContent: full }] });
    assert.equal(descriptor.triggerLabel, compact);
    assert.ok(renderCustomSelectTriggerInnerHtml(descriptor).includes(`>${compact}<`));
    assert.ok(renderCustomSelectMenuHtml(descriptor).includes(full));
  }
  assert.equal(compactModelBadgeLabel("google-ai-plan/gemini-4-neon"), "Neon");
  assert.equal(compactModelBadgeLabel("zai/GLM-5.3"), "GLM-5.3");
  assert.equal(formatTurnModelBadge({ model: "google-ai-plan/gemini-4-neon" })?.label, "Neon");
  assert.equal(formatTurnModelBadge({ model: "Google AI Ultra plan / Gemini 3.5 Flash-Lite" })?.label, "3.5 Flash Lite");
});

test("composer Agent selector stays visible and shows the locked Agent for existing threads", async () => {
  const appJs = await readFile(new URL("../public/app.js", import.meta.url), "utf8");
  const start = appJs.indexOf("function syncProfileSelectors()");
  const end = appJs.indexOf("const CLIENT_TELEMETRY_WINDOW_MS", start);
  assert.ok(start > 0 && end > start, "syncProfileSelectors source should exist");
  const providers = ["codex", "claude"];
  for (const activeThread of [null, { provider: "codex" }, { provider: "antigravity" }]) {
    const providerSelect = { dataset: {}, value: "", hidden: true, disabled: false };
    const newProviderSelect = { dataset: {}, value: "" };
    const ctx = vm.createContext({
      $: (id) => id === "composerProviderSelect" ? providerSelect : newProviderSelect,
      state: { activeThread, profiles: [], hiddenProviderTabs: [] },
      visibleProviderOrderForSelection: () => providers,
      visibleProfilesForSelection: () => [],
      filterComposerProviders: () => providers,
      defaultProviderValue: () => "codex",
      providerDisplayName: (id) => ({ codex: "Codex", claude: "Claude", antigravity: "Agy" })[id],
      escapeHtml: (v) => String(v ?? ""),
      ...Object.fromEntries([
        "renderProviderTabs", "syncComposerProfileSelect", "syncModelAndEffortSelectors",
        "syncNewProviderPills", "syncNewProfileSelect", "syncNewModelSelect",
        "syncAutomationProviderSelect", "syncAutomationProfileSelect", "syncPermissionSelectors",
        "syncCfgFieldVisibility", "renderComposerConfigChip", "renderQuotaStrip", "syncAllCustomSelects",
      ].map((name) => [name, () => {}])),
    });
    vm.runInContext(appJs.slice(start, end), ctx);
    ctx.syncProfileSelectors();
    assert.equal(providerSelect.hidden, false);
    assert.equal(providerSelect.disabled, Boolean(activeThread));
    assert.equal(providerSelect.value, activeThread?.provider || "codex");
    const descriptor = extractSelectDescriptor({
      id: "composerProviderSelect",
      ...providerSelect,
      options: [...providerSelect.innerHTML.matchAll(/<option value="([^"]*)">([^<]*)<\/option>/g)]
        .map(([, value, textContent]) => ({ value, textContent })),
    });
    const expectedLabel = activeThread?.provider === "antigravity" ? "Agy" : "Codex";
    assert.equal(descriptor.hidden, false);
    assert.equal(descriptor.disabled, Boolean(activeThread));
    assert.equal(descriptor.triggerLabel, expectedLabel);
    assert.ok(renderCustomSelectTriggerInnerHtml(descriptor).includes(`>${expectedLabel}<`));
  }
});

test("syncComposerProfileSelect hides single-profile selector while preserving its selected value", async () => {
  const appJs = await readFile(new URL("../public/app.js", import.meta.url), "utf8");
  const start = appJs.indexOf("function syncComposerProfileSelect()");
  const end = appJs.indexOf("function syncNewProviderPills()", start);
  assert.ok(start > 0 && end > start, "syncComposerProfileSelect source should exist");
  const fnSource = appJs.slice(start, end);

  const runWithProfiles = (profiles) => {
    const select = {
      value: "",
      disabled: false,
      hidden: false,
      _html: "",
      options: [],
      set innerHTML(html) {
        this._html = html;
        this.options = [...html.matchAll(/<option value="([^"]*)"/g)].map((m) => ({ value: m[1] }));
      },
      get innerHTML() {
        return this._html;
      },
    };
    const ctx = vm.createContext({
      $: (id) => (id === "composerProfileSelect" ? select : null),
      state: { activeThread: null, profiles, probingProfileKeys: new Set() },
      currentComposerProvider: () => "opencode",
      visibleProfilesForSelection: () => profiles,
      filterProfilesByProvider: (list, provider) => list.filter((p) => p.provider === provider),
      isComposerProfileUsable: () => true,
      sortProfilesByAvailability: (list) => list,
      defaultProfileForProvider: () => profiles[0]?.id || "default",
      escapeHtml: (v) => String(v ?? ""),
      resolveDistinctProfileChipText: (p) => p.label || p.id,
      profileOptionLabel: (p) => p.label || p.id,
      renderProfilePillsHtml: () => "",
      renderCodexCompatBanner: () => {},
      syncCfgFieldVisibility: () => {},
      renderComposerConfigChip: () => {},
      syncAllCustomSelects: () => {},
    });
    vm.runInContext(fnSource, ctx);
    ctx.syncComposerProfileSelect();
    return select;
  };

  const single = runWithProfiles([{ id: "default", provider: "opencode", label: "OpenCode" }]);
  assert.equal(single.hidden, true);
  assert.equal(single.value, "default");

  const multi = runWithProfiles([
    { id: "default", provider: "opencode", label: "OpenCode 默认" },
    { id: "work", provider: "opencode", label: "OpenCode 工作" },
  ]);
  assert.equal(multi.hidden, false);
  assert.equal(multi.value, "default");
});
