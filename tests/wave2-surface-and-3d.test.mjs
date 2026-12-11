import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import { bindCommandPalette } from "../public/command-palette.js";
import { computeDefaultHiddenProviderTabs, renderProviderTabsHtml, renderProviderTabsSettingsHtml, saveHiddenProviderTabs, loadHiddenProviderTabs } from "../public/provider-tabs.js";
import { buildTycoonWorldLayout } from "../public/tycoon-3d.js";

const source = (file) => readFile(new URL(`../public/${file}`, import.meta.url), "utf8");

test("Agent tabs keep available agents and historical sessions; overflow retains direct access and explicit preferences", () => {
  const hidden = computeDefaultHiddenProviderTabs([{ provider: "codex", authenticated: true }], null, [{ provider: "claude" }]);
  const tabs = renderProviderTabsHtml(hidden);
  assert.match(tabs, /data-provider="codex"/);
  assert.match(tabs, /data-provider="claude"/);
  assert.doesNotMatch(tabs, /data-provider="grok"/);
  assert.match(tabs, /data-provider-tabs-config/);
  assert.match(renderProviderTabsSettingsHtml(hidden), /data-overflow-provider="grok"/);
  const data = new Map();
  const storage = { getItem: (key) => data.get(key), setItem: (key, value) => data.set(key, value) };
  saveHiddenProviderTabs([], storage);
  assert.match(renderProviderTabsHtml(loadHiddenProviderTabs(storage)), /data-provider="grok"/);
});

test("command palette binds only Cmd/Ctrl+K; empty N and selected commands execute", async (t) => {
  const surface = () => ({
    handlers: {}, value: "", innerHTML: "", open: false,
    addEventListener(type, handler) { this.handlers[type] = handler; },
    showModal() { this.open = true; }, close() { this.open = false; }, focus() {},
  });
  const document = surface();
  const previous = globalThis.document;
  globalThis.document = document;
  t.after(() => { if (previous === undefined) delete globalThis.document; else globalThis.document = previous; });
  const dialog = surface(), input = surface(), list = surface();
  const executed = [];
  bindCommandPalette({ dialog, input, list, getCommands: () => [
    { label: "新会话", run: () => executed.push("new") },
    { label: "设置", run: () => executed.push("settings") },
  ], onError: (error) => { throw error; } });
  let prevented = 0;
  const key = (key, modifiers = {}) => ({ key, ...modifiers, preventDefault() { prevented++; } });
  for (const modifiers of [{ metaKey: true }, { ctrlKey: true }]) {
    document.handlers.keydown(key("k", modifiers));
    assert.equal(dialog.open, true);
    dialog.handlers.keydown(key("N"));
    await Promise.resolve();
    assert.equal(dialog.open, false);
  }
  assert.deepEqual(executed, ["new", "new"]);
  const before = prevented;
  for (const letter of ["n", "o"]) {
    document.handlers.keydown(key(letter, { metaKey: true }));
    document.handlers.keydown(key(letter, { ctrlKey: true }));
  }
  assert.equal(prevented, before);
  document.handlers.keydown(key("k", { ctrlKey: true }));
  input.value = "设置";
  input.handlers.input();
  assert.doesNotMatch(list.innerHTML, /新会话/);
  dialog.handlers.keydown(key("Enter"));
  await Promise.resolve();
  assert.equal(executed.at(-1), "settings");
});

test("logo navigates home; appearance owns theme controls; palette covers navigation and touch hides hints", async () => {
  const [html, app, css] = await Promise.all([source("index.html"), source("app.js"), source("app.css")]);
  const brand = html.slice(html.indexOf('class="brand-row"'), html.indexOf('class="brand-row-meta"'));
  assert.match(brand, /id="brandHomeBtn"/);
  assert.doesNotMatch(brand, /themeToggle/);
  assert.match(html.slice(html.indexOf('id="settingsModal"')), /id="themeModeSelect"/);
  assert.match(app, /\$\("brandHomeBtn"\)\.addEventListener\("click", goHome\)/);
  assert.match(app, /const THEME_STORAGE_KEY = "ac-theme-mode"/);
  for (const label of ["新会话", "首页", "看板", "3D", "智能体与账号", "添加项目", "切换主题", "设置"]) assert.ok(app.includes(`label: "${label}"`), label);
  assert.match(app, /state\.threads\.slice\(0, 12\)/);
  assert.match(app, /detail: group\.name/);
  assert.match(css, /@media \(hover: none\), \(pointer: coarse\)[\s\S]*?\[data-shortcut-hint\][^}]*display: none/);
});

test("registered projects with zero sessions remain independent 3D buildings beyond the room slot limit", async () => {
  const topics = Array.from({ length: 9 }, (_, index) => ({ id: `project-${index}`, name: `示例 ${index}`, registered: true, primaryCwd: `/workspace/example-${index}`, activeThreads: [], primaryActiveCount: 0 }));
  const layout = buildTycoonWorldLayout({ domains: [{ id: "indie-lab", topics }] });
  for (const topic of topics) {
    const station = layout.workstations.find((item) => item.topicId === topic.id);
    assert.ok(station, topic.id);
    assert.equal(station.isClusterHub, false);
    assert.equal(station.activeCount, 0);
  }
  const world = await source("tycoon-3d.js");
  assert.match(world, /onSelectTopic\?\.\(next\.ws\.topicId, next\.ws\.roomId\)/);
});

test("non-3D surfaces use Agent and project terminology; task tab still opens the task tree", async () => {
  for (const file of ["index.html", "app.js", "onboarding.js", "wave1-ux.js", "instance-switcher.js", "account-setup.js", "account-api-form.js", "unified-accounts.js", "project-board.js", "usage-modal.js"]) {
    assert.doesNotMatch(await source(file), /AI 引擎|派工|产线|园区/, file);
  }
  const overview = await source("mission-overview.js");
  assert.doesNotMatch(overview.split("export function renderTycoonHudHtml")[0], /AI 引擎|派工|产线|园区/);
  const html = await source("index.html");
  assert.match(html, /id="sidebarTasksBtn"[^>]*title="树状任务/);
});
