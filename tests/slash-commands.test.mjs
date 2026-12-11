import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import { resolve } from "node:path";
import test from "node:test";
import vm from "node:vm";
import {
  applySlashCommandSelection,
  filterSlashCommands,
  parseSlashTrigger,
  prepareSlashCommandInput,
  renderSlashMenuHtml,
} from "../public/slash-commands.js";
import { ProviderHub } from "../src/provider-hub.mjs";
import { createAgentControlServer } from "../src/server.mjs";
import { listSlashCommands } from "../src/slash-commands.mjs";

test("listSlashCommands 按智能体隔离高频原生命令、扫描工作流并按搜索过滤技能", async (t) => {
  const home = await mkdtemp(resolve(os.tmpdir(), "ac-slash-home-"));
  const cwd = await mkdtemp(resolve(os.tmpdir(), "ac-slash-cwd-"));
  t.after(async () => {
    await rm(home, { recursive: true, force: true });
    await rm(cwd, { recursive: true, force: true });
  });

  await mkdir(resolve(home, ".gemini", "antigravity", "global_workflows"), { recursive: true });
  await writeFile(
    resolve(home, ".gemini", "antigravity", "global_workflows", "vibe-coding.md"),
    "---\ndescription: 快速原型与迭代工作流\n---\n# Vibe Coding\n",
    "utf8",
  );

  await mkdir(resolve(home, ".claude", "commands"), { recursive: true });
  await writeFile(
    resolve(home, ".claude", "commands", "deploy-check.md"),
    "# 发布前校验清单\n检查构建与环境变量",
    "utf8",
  );

  // 普通技能（无 query 时不展示）
  await mkdir(resolve(home, ".agents", "skills", "alpha-beta-gamma"), { recursive: true });
  await writeFile(
    resolve(home, ".agents", "skills", "alpha-beta-gamma", "SKILL.md"),
    "---\nname: alpha-beta-gamma\ndescription: 示例通用技能\n---\n",
    "utf8",
  );
  await mkdir(resolve(home, ".agents", "skills", "demo-lab-code"), { recursive: true });
  await writeFile(
    resolve(home, ".agents", "skills", "demo-lab-code", "SKILL.md"),
    "---\nname: demo-lab-code\ndescription: 示例实验命令\n---\n",
    "utf8",
  );

  const agyPinned = await listSlashCommands({ provider: "antigravity", cwd, homeDir: home, useCache: false });
  assert.ok(agyPinned.some((c) => c.command === "/goal"));
  assert.ok(agyPinned.some((c) => c.command === "/plan"));
  assert.ok(agyPinned.some((c) => c.command === "/vibe-coding"));
  assert.ok(!agyPinned.some((c) => c.command === "/alpha-beta-gamma"));
  assert.ok(!agyPinned.some((c) => c.command === "/deploy-check"), "Antigravity 不应混入 Claude 专属命令");
  assert.ok(!agyPinned.some((c) => c.command === "/demo-lab-code"), "无搜索词时不铺出未置顶技能");

  const claudePinned = await listSlashCommands({ provider: "claude", cwd, homeDir: home, useCache: false });
  assert.ok(claudePinned.some((c) => c.command === "/deploy-check"));
  assert.ok(!claudePinned.some((c) => c.command === "/teamwork"), "Claude 不应混入 Antigravity 专属命令");

  const codexSearch = await listSlashCommands({
    provider: "codex",
    cwd,
    query: "lab",
    homeDir: home,
    useCache: false,
  });
  const matchedSkill = codexSearch.find((c) => c.id === "skill:demo-lab-code");
  assert.ok(matchedSkill, "输入关键词时应检索到未置顶技能");
  assert.equal(matchedSkill.command, "$demo-lab-code", "Codex 技能前缀应自动使用 $");
});

test("前端 slash trigger 仅在行首触发且不误伤文件路径", () => {
  assert.deepEqual(parseSlashTrigger("/pl", 3), {
    triggerPrefix: "/",
    query: "pl",
    start: 0,
    end: 3,
  });
  assert.deepEqual(parseSlashTrigger("第一行\n$dia", 8), {
    triggerPrefix: "$",
    query: "dia",
    start: 4,
    end: 8,
  });
  assert.equal(parseSlashTrigger("修改 src/app.js", 15), null);

  const applied = applySlashCommandSelection(
    "/pl",
    { command: "/plan", insertText: "/plan " },
    parseSlashTrigger("/pl", 3),
  );
  assert.deepEqual(applied, { text: "/plan ", cursorPos: 6 });

  const filtered = filterSlashCommands([
    { command: "/plan", description: "规划", pinned: true, priority: 95 },
    { command: "/demo-lab-code", description: "清理", pinned: false, priority: 30 },
  ], "");
  assert.equal(filtered.length, 1);

  const html = renderSlashMenuHtml([
    { id: "native:agy:plan", label: "/plan", command: "/plan", description: "先规划后动手", category: "native", categoryLabel: "原生" },
  ], 0);
  assert.match(html, /slash-command-item is-active/);
  assert.match(html, /\/plan/);
});

test("HTTP GET /api/slash-commands 返回当前引擎常用指令列表", async (t) => {
  const dir = await mkdtemp(resolve(os.tmpdir(), "ac-slash-http-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const hub = new ProviderHub({ dataDir: dir, providers: [], enableQueueDrain: false });
  const srv = await createAgentControlServer({ hub, host: "127.0.0.1", port: 0, disableRelay: true, dataDir: dir });
  await hub.init();
  await srv.start();
  t.after(async () => {
    await srv.close();
    await hub.close();
  });

  const res = await fetch(`${srv.url}/api/slash-commands?provider=codex`);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.ok, true);
  assert.ok(Array.isArray(body.items));
  assert.ok(body.items.some((item) => item.command === "/goal"));
  assert.ok(body.items.some((item) => item.command === "/review"));
});

test("点击斜杠按钮在行首、行中和选区插入有效空触发词，续输仍触发", () => {
  const cases = [
    ["", 0, 0, "/", 1],
    ["原文", 0, 0, "/ 原文", 1],
    ["原文", null, null, "原文\n/", 4],
    ["原文", 1, 1, "原\n/ 文", 3],
    ["首行\n原文", 3, 3, "首行\n/ 原文", 4],
    ["首行\n 原文", 3, 3, "首行\n/ 原文", 4],
    ["原文\n尾行", 2, 2, "原文\n/\n尾行", 4],
    ["原文", 0, 2, "/", 1],
    ["首行\n原文尾行", 3, 5, "首行\n/ 尾行", 4],
    ["原文", 1, 2, "原\n/", 3],
  ];
  for (const [text, start, end, nextText, cursorPos] of cases) {
    const next = prepareSlashCommandInput(text, start, end);
    assert.deepEqual(next, { text: nextText, cursorPos });
    assert.deepEqual(parseSlashTrigger(next.text, next.cursorPos), {
      triggerPrefix: "/", query: "", start: cursorPos - 1, end: cursorPos,
    });
    for (const query of ["dlc", "gld", "规划"]) {
      const continued = next.text.slice(0, cursorPos) + query + next.text.slice(cursorPos);
      assert.equal(parseSlashTrigger(continued, cursorPos + query.length)?.query, query);
    }
  }
  for (const text of ["/", "/dlc", "$demo", "原文\n$glc"]) {
    assert.deepEqual(prepareSlashCommandInput(text, text.length), { text, cursorPos: text.length });
  }
  const middle = "原文\n/dlc 尾行";
  assert.deepEqual(prepareSlashCommandInput(middle, 5, 7), { text: middle, cursorPos: 5 });
});

test("斜杠触发片段整体替换为命令或 Codex 技能，不残留前导斜杠", () => {
  for (const prefix of ["/", "$"]) {
    for (const command of ["/alpha-beta-gamma", "$demo-lab-code"]) {
      const text = `原文\n${prefix}dlc 尾行`;
      const applied = applySlashCommandSelection(text, { command, insertText: `${command} ` }, parseSlashTrigger(text, 7));
      assert.deepEqual(applied, { text: `原文\n${command}  尾行`, cursorPos: 3 + command.length + 1 });
      assert.ok(!applied.text.includes("/$"));
    }
  }
});

test("共享匹配支持标识、标题、描述及跨字段的非连续子序列并严格分层", () => {
  const items = [
    { command: "$demo-lab-code", description: "示例实验工具" },
    { command: "/gamma-lab-code" },
    { command: "/alpha-beta-gamma", description: "Gather unrelated letters later during a long ordinary description" },
    { command: "/another-demo", name: "DeltaLabCode", aliases: ["glc-alias"] },
    { command: "/title-demo", title: "实验标题" },
    { command: "/video-helper", description: "视频上传与多平台发布工具" },
    { command: "/demo-publish", description: "多平台发布工具" },
    { command: "/exact-desc-sub", description: "视频发工具箱" },
  ];
  assert.ok(filterSlashCommands(items, "DLC").some((item) => item.command === "$demo-lab-code"));
  assert.ok(filterSlashCommands(items, "glc").some((item) => item.command === "/gamma-lab-code"));
  assert.equal(filterSlashCommands(items, "glc")[0].command, "/another-demo");
  // gld hits identifier subsequence (/gamma-lab-code) strictly ahead of description subsequence (/alpha-beta-gamma).
  const gldHits = filterSlashCommands(items, "gld").map((item) => item.command);
  assert.equal(gldHits[0], "/gamma-lab-code");
  assert.ok(gldHits.includes("/alpha-beta-gamma"));
  // Title supports %a%b% subsequence and outranks description matches.
  assert.equal(filterSlashCommands(items, "实标")[0].command, "/title-demo");
  // Description supports %a%b% subsequence, while contiguous description substring ranks higher.
  assert.deepEqual(
    filterSlashCommands(items, "视频发").map((item) => item.command),
    ["/exact-desc-sub", "/video-helper"],
  );
  // Cross-field %a%b% (command + description) matches below single-field hits.
  assert.equal(filterSlashCommands(items, "demo发")[0].command, "/demo-publish");
  assert.equal(filterSlashCommands(items, "ordinary")[0].command, "/alpha-beta-gamma");
});

test("搜索按严格质量分层，边界、连续段、间隔和起点影响最优对齐", () => {
  const commands = ["/dlc", "/dlc-demo", "/alpha-dlc", "/demo-lab-code", "/dxxxxxlxxxxxc", "/description-demo"];
  const items = commands.map((command, index) => ({ command, priority: index * 10000,
    description: command === "/description-demo" ? "包含 dlc 的示例文案" : "" }));
  assert.deepEqual(filterSlashCommands(items.reverse(), "dlc").map((item) => item.command), commands);
  for (const [better, worse, query] of [
    ["/alpha-dlc", "/alphadlc", "dlc"],
    ["/alpha_dlc", "/alphadlc", "dlc"],
    ["/alpha.dlc", "/alphadlc", "dlc"],
    ["/alpha dlc", "/alphadlc", "dlc"],
    ["/alphaDlc", "/alphadlc", "dlc"],
    ["/demo-lab-code", "/demolabcodes", "dlc"],
    ["/demo-lab-code", "/demo-longer-lab-code", "dlc"],
    ["/dl-code", "/dxl-code", "dlc"],
    ["/demo-lab-code", "/alpha-demo-lab-code", "dlc"],
    // Skip an earlier interior hit when a later boundary alignment is better.
    ["/ad-d-l-c", "/dxxxx-l-c", "dlc"],
  ]) {
    assert.equal(filterSlashCommands([{ command: worse }, { command: better }], query)[0].command, better);
  }
  assert.deepEqual(filterSlashCommands([
    { command: "/dlc-z", priority: 1 }, { command: "/dlc-b", priority: 2 }, { command: "/dlc-a", priority: 2 },
  ], "dlc").map((item) => item.command), ["/dlc-a", "/dlc-b", "/dlc-z"]);
});

test("前端对全量候选排序再截断，空查询保留原顺序与置顶规则", () => {
  const noise = Array.from({ length: 20 }, (_, i) => ({ command: `/noise-${i}`, description: "dlc 示例", priority: 100 }));
  const strong = ["/dlc", "/dlc-demo", "/alpha-dlc", "/demo-lab-code"].map((command) => ({ command, priority: 1 }));
  const result = filterSlashCommands([...noise, ...strong], "dlc");
  assert.equal(result.length, 12);
  assert.deepEqual(result.slice(0, 4), strong);
  const defaults = [
    { command: "/z-demo", pinned: true, priority: 100 },
    { command: "/hidden-demo", pinned: false, priority: 200 },
    { command: "/a-demo", pinned: true, priority: 90 },
  ];
  assert.deepEqual(filterSlashCommands(defaults, ""), [defaults[0], defaults[2]]);
});

test("服务端与前端共享排序，超过 14 项时仍保留强匹配，默认置顶不变", async (t) => {
  const home = await mkdtemp(resolve(os.tmpdir(), "ac-slash-ranking-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const workflows = resolve(home, ".gemini", "antigravity", "global_workflows");
  await mkdir(workflows, { recursive: true });
  for (let i = 0; i < 20; i += 1) {
    await writeFile(resolve(workflows, `noise-${i}.md`), "---\ndescription: dlc 示例描述\n---\n");
  }
  const names = ["dlc", "dlc-demo", "alpha-dlc", "demo-lab-code", "dxxxxxlxxxxxc"];
  for (const name of names) {
    const dir = resolve(home, ".agents", "skills", name);
    await mkdir(dir, { recursive: true });
    await writeFile(resolve(dir, "SKILL.md"), `---\nname: ${name}\ndescription: 示例技能\n---\n`);
  }
  const all = [
    ...Array.from({ length: 20 }, (_, i) => ({ command: `/noise-${i}`, description: "dlc 示例描述", priority: 82 })),
    ...names.map((name) => ({ command: `$${name}`, description: "示例技能", priority: 30 })),
  ];
  const result = await listSlashCommands({ provider: "codex", homeDir: home, query: "dlc", useCache: false });
  assert.equal(result.length, 14);
  assert.deepEqual(result.map((item) => item.command), filterSlashCommands(all, "dlc", { maxItems: 14 }).map((item) => item.command));
  assert.deepEqual(result.slice(0, names.length).map((item) => item.command), names.map((name) => `$${name}`));
  const pinned = await listSlashCommands({ provider: "codex", homeDir: home, useCache: false });
  assert.equal(pinned[0].command, "/goal");
  assert.equal(pinned[1].command, "/review");
  assert.ok(pinned.every((item) => item.pinned));
  for (let i = 1; i < pinned.length; i += 1) assert.ok(pinned[i - 1].priority >= pinned[i].priority);
});

test("按钮事件保留选区、同步输入副作用，续输和 IME 完成后保持菜单过滤", async () => {
  const source = await readFile(new URL("../public/app.js", import.meta.url), "utf8");
  const bindings = source.match(/  \$\("composerSlashBtn"\)\?\.addEventListener\("mousedown"[\s\S]*?(?=\n  \$\("slashCommandMenu"\))/)?.[0];
  const inputBindings = source.match(/  \$\("promptInput"\).addEventListener\("input"[\s\S]*?(?=\n  \$\("runningSubmitMode"\))/)?.[0];
  const updater = source.match(/async function updateSlashCommandMenu\([^]*?\n\}/)?.[0];
  assert.ok(bindings && inputBindings && updater);
  const listeners = {};
  const state = { slashMenuOpen: false, slashManualOpen: false, slashFetchSeq: 0, slashCatalogByKey: new Map() };
  const document = { activeElement: null };
  let renders = 0;
  let queries = [];
  const input = {
    value: "原文", selectionStart: 0, selectionEnd: 0,
    addEventListener: (name, handler) => { listeners[name] = handler; },
    focus() { document.activeElement = input; },
    setSelectionRange(start, end) { input.selectionStart = start; input.selectionEnd = end; },
    dispatchEvent(event) { listeners[event.type](); },
  };
  const button = { addEventListener: (name, handler) => { listeners[`button:${name}`] = handler; } };
  vm.runInNewContext(`${updater}\n${inputBindings}\n${bindings}`, {
    $: (id) => id === "promptInput" ? input : button,
    state, document, Event, parseSlashTrigger, prepareSlashCommandInput, filterSlashCommands,
    renderComposerControls: () => { renders += 1; },
    renderSlashCommandMenu: () => {},
    closeSlashCommandMenu: () => { state.slashMenuOpen = false; state.slashManualOpen = false; },
    currentComposerProvider: () => "codex",
    fetchSlashCatalogForContext: async ({ query }) => {
      queries.push(query);
      return [{ command: "$demo-lab-code", description: "规划" }];
    },
    window: {}, minVisualViewportHeightWhileFocused: 0, lastPromptBlurAt: 0,
  });
  let prevented = false;
  listeners["button:mousedown"]({ preventDefault() { prevented = true; } });
  assert.ok(prevented);
  const click = () => listeners["button:click"]({ stopPropagation() {} });
  click();
  await new Promise(setImmediate);
  assert.equal(input.value, "原文\n/");
  assert.equal(input.selectionStart, input.value.length);
  assert.equal(state.slashMenuOpen, true);
  assert.equal(renders, 1);
  for (const [query, event] of [["dlc", "input"], ["规划", "compositionend"]]) {
    input.value = `原文\n/${query}`;
    input.setSelectionRange(input.value.length, input.value.length);
    listeners[event]();
    await new Promise(setImmediate);
    assert.equal(state.slashMenuOpen, true);
    assert.equal(state.slashTrigger.query, query);
  }
  assert.deepEqual(queries, ["", "dlc", "规划"]);
  click();
  assert.equal(state.slashMenuOpen, false);
  assert.equal(input.value, "原文\n/规划");
  input.value = "$dlc";
  input.setSelectionRange(4, 4);
  click();
  await new Promise(setImmediate);
  assert.equal(input.value, "$dlc");
  assert.equal(state.slashMenuOpen, true);
  click();
  input.value = "原文";
  input.focus();
  input.setSelectionRange(0, 1);
  click();
  await new Promise(setImmediate);
  assert.equal(input.value, "/ 文");
  assert.equal(input.selectionStart, 1);
});

async function createSlashMenuHarness({ value = "/dlc", cached = [] } = {}) {
  const source = await readFile(new URL("../public/app.js", import.meta.url), "utf8");
  const functions = ["closeSlashCommandMenu", "renderSlashCommandMenu", "fetchSlashCatalogForContext", "updateSlashCommandMenu"]
    .map((name) => source.match(new RegExp(`(?:async )?function ${name}\\([^]*?\\n\\}`))?.[0]);
  assert.ok(functions.every(Boolean));
  const state = {
    provider: "codex",
    slashMenuOpen: false, slashManualOpen: false, slashFetchSeq: 0,
    slashCatalogByKey: new Map([["codex::/demo-project::", { at: Date.now(), items: cached }]]),
    activeThread: { cwd: "/demo-project" },
  };
  const input = { value, selectionStart: value.length };
  const menu = { hidden: true, innerHTML: "", querySelector: () => null };
  const button = { setAttribute() {} };
  const requests = [];
  const context = vm.createContext({
    state, parseSlashTrigger, filterSlashCommands, renderSlashMenuHtml, URLSearchParams,
    $: (id) => ({ promptInput: input, slashCommandMenu: menu, composerSlashBtn: button })[id],
    currentComposerProvider: () => state.provider,
    apiGet: (url) => new Promise((resolveRequest) => { requests.push({ url, resolve: resolveRequest }); }),
  });
  vm.runInContext(functions.join("\n"), context);
  return { state, input, menu, requests,
    update: () => context.updateSlashCommandMenu(),
    close: () => context.closeSlashCommandMenu(),
  };
}

test("后端空响应保留同作用域本地模糊命中并沿用统一排序", async () => {
  const cached = [
    { id: "skill:demo-lab-code", command: "$demo-lab-code" },
    { id: "skill:dlc", command: "$dlc" },
    { command: "$unrelated-demo" },
  ];
  const harness = await createSlashMenuHarness({ cached });
  harness.state.slashCatalogByKey.set("claude::/demo-project::", { items: [{ command: "/dlc-other-provider" }] });
  harness.state.slashCatalogByKey.set("codex::/other-project::", { items: [{ command: "$dlc-other-project" }] });
  const pending = harness.update();
  assert.deepEqual(harness.state.slashMenuItems, filterSlashCommands(cached, "dlc"));
  harness.requests[0].resolve({ items: [] });
  await pending;
  assert.equal(harness.state.slashMenuOpen, true);
  assert.equal(harness.menu.hidden, false);
  assert.deepEqual(harness.state.slashMenuItems, filterSlashCommands(cached, "dlc"));

  harness.input.value = "/zzzz";
  harness.input.selectionStart = 5;
  const noMatch = harness.update();
  harness.requests[1].resolve({ items: [] });
  await noMatch;
  assert.equal(harness.state.slashMenuOpen, false, "两端均无有效命中才关闭");
});

test("有有效后端命中时保留后端结果，且不会使用其他作用域缓存兜底", async () => {
  const harness = await createSlashMenuHarness({ cached: [{ command: "$demo-lab-code" }] });
  const pending = harness.update();
  const fetched = [{ command: "$dlc-server", description: "后端示例" }];
  harness.requests[0].resolve({ items: fetched });
  await pending;
  assert.deepEqual(harness.state.slashMenuItems, filterSlashCommands(fetched, "dlc"));
  const isolated = await createSlashMenuHarness();
  isolated.state.slashCatalogByKey.set("claude::/demo-project::", { items: [{ command: "/dlc" }] });
  isolated.state.slashCatalogByKey.set("codex::/other-project::", { items: [{ command: "$dlc" }] });
  const empty = isolated.update();
  isolated.requests[0].resolve({ items: [] });
  await empty;
  assert.equal(isolated.state.slashMenuOpen, false);
});

test("关闭或失去触发态后，迟到响应不能复开菜单（含尚未显示菜单）", async () => {
  for (const cached of [[], [{ command: "$demo-lab-code" }]]) {
    for (const action of ["close", "lose-trigger", "lose-manual-trigger"]) {
      const harness = await createSlashMenuHarness({ cached });
      const pending = harness.update();
      const requestedSeq = harness.state.slashFetchSeq;
      if (action === "close") harness.close();
      else {
        harness.state.slashManualOpen = action === "lose-manual-trigger";
        harness.input.value = "普通文本";
        harness.input.selectionStart = harness.input.value.length;
        await harness.update();
      }
      assert.equal(harness.menu.hidden, true);
      const invalidatedSeq = harness.state.slashFetchSeq;
      assert.ok(invalidatedSeq > requestedSeq, action);
      harness.requests[0].resolve({ items: [{ command: "$demo-lab-code" }] });
      await pending;
      assert.equal(harness.state.slashFetchSeq, invalidatedSeq);
      assert.equal(harness.state.slashMenuOpen, false, action);
      assert.equal(harness.menu.hidden, true, action);
    }
  }
});

test("等待响应期间查询、光标或作用域改变，丢弃旧结果", async () => {
  for (const change of ["query", "cursor", "provider", "cwd"]) {
    const harness = await createSlashMenuHarness();
    const pending = harness.update();
    if (change === "cursor") harness.input.selectionStart = 0;
    else if (change === "query") harness.input.value = "/glc";
    else if (change === "provider") harness.state.provider = "claude";
    else harness.state.activeThread.cwd = "/other-project";
    harness.requests[0].resolve({ items: [{ command: "$demo-lab-code" }] });
    await pending;
    assert.equal(harness.state.slashMenuOpen, false, change);
  }
});

test("外部点击豁免输入框、菜单及按钮，仅真正外部区域关闭菜单", async () => {
  const source = await readFile(new URL("../public/app.js", import.meta.url), "utf8");
  const binding = source.match(/  document.addEventListener\("click", \(e\) => \{\n    if \(!state.slashMenuOpen\)[^]*?\n  \}\);/)?.[0];
  assert.ok(binding);
  const state = { slashMenuOpen: true };
  let click;
  let closes = 0;
  vm.runInNewContext(binding, {
    state,
    document: { addEventListener: (name, handler) => { click = handler; } },
    closeSlashCommandMenu: () => { closes += 1; state.slashMenuOpen = false; },
  });
  for (const selector of ["#promptInput", "#slashCommandMenu", "#composerSlashBtn"]) {
    click({ target: { closest: (query) => query === selector ? {} : null } });
    assert.equal(closes, 0, selector);
  }
  click({ target: { closest: () => null } });
  assert.equal(closes, 1);
  click({ target: { closest: () => null } });
  assert.equal(closes, 1);
});

test("菜单选项通过 mousedown 保焦并保留 click 选择，不拦截触屏起始事件", async () => {
  const source = await readFile(new URL("../public/app.js", import.meta.url), "utf8");
  const bindings = source.match(/  \$\("slashCommandMenu"\)\?\.addEventListener\("mousedown"[^]*?(?=\n  document.addEventListener\("click")/)?.[0];
  assert.ok(bindings);
  const listeners = {};
  const choices = [];
  vm.runInNewContext(bindings, {
    $: () => ({ addEventListener: (name, handler) => { listeners[name] = handler; } }),
    applySlashMenuChoice: (index) => { choices.push(index); },
  });
  assert.deepEqual(Object.keys(listeners).sort(), ["click", "mousedown"]);
  const item = { dataset: { slashIndex: "2" } };
  let prevented = 0;
  let stopped = 0;
  const event = {
    target: { closest: () => item },
    preventDefault: () => { prevented += 1; },
    stopPropagation: () => { stopped += 1; },
  };
  listeners.mousedown(event);
  assert.equal(prevented, 1, "阻止默认焦点转移");
  listeners.click(event);
  assert.deepEqual(choices, [2]);
  assert.equal(prevented, 1, "click 本身不被取消");
  assert.equal(stopped, 1);
  event.target.closest = () => null;
  listeners.mousedown(event);
  listeners.click(event);
  assert.equal(prevented, 1, "菜单空白区域保留默认交互");
  assert.deepEqual(choices, [2]);
});
