import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";
import { readFile } from "node:fs/promises";
import { buildProjectGroups, buildRecentTaskEntries, renderProjectBoardHtml } from "../public/project-board.js";
import { renderBoardViewSwitchHtml } from "../public/mission-overview.js";

const threads = [
  { id: "old", cwd: "/projects/alpha", title: "Older pinned task", updatedAt: 100, pinned: true, followUp: true },
  { id: "working", cwd: "/projects/beta", title: "Working now", updatedAt: 400, live: true },
  { id: "done", cwd: "/projects/alpha", title: "Completed recently", updatedAt: 300 },
  { id: "other", cwd: "/projects/beta", title: "Other recent task", updatedAt: 200 },
];
const groups = () => buildProjectGroups(threads, { projectsMeta: { "/projects/alpha": { alias: "Alpha project", pinned: true } } });

test("recent tasks interleave projects by activity, independent of pins and follow-up priority", () => {
  const input = groups();
  const before = JSON.stringify(input);
  const recent = buildRecentTaskEntries(input);
  assert.deepEqual(recent.map((t) => t.id), ["working", "done", "other", "old"]);
  assert.equal(recent[1].projectName, "Alpha project");
  assert.equal(recent[0].projectCwd, "/projects/beta");
  assert.equal(JSON.stringify(input), before);
  assert.deepEqual(buildRecentTaskEntries([]), []);
});

test("completed view excludes unfinished and failed tasks and survives marking a completion read", () => {
  const input = [{ name: "Example", cwd: "/projects/example", threads: [
    ...threads,
    { id: "approval", updatedAt: 700, pendingCount: 1 },
    { id: "queue", updatedAt: 600, queuedCount: 1 },
    { id: "goal", updatedAt: 500, goalState: { active: true } },
    { id: "failed", updatedAt: 450, lastTurnStatus: "failed" },
    { id: "error", updatedAt: 420, lastError: "Example error" },
    { id: "unread-failure", updatedAt: 410 },
  ] }];
  const unread = new Map([["unread-failure", { status: "failed" }], ["done", { status: "completed" }]]);
  const options = { sort: "completed", recentCompletedByThread: unread };
  const ids = () => buildRecentTaskEntries(input, options).map((t) => t.id);
  assert.deepEqual(ids(), ["done", "other", "old"]);
  unread.delete("done");
  assert.deepEqual(ids(), ["done", "other", "old"]);
});

test("recent task ordering handles epoch units, missing dates and equal timestamps", () => {
  const input = [{ threads: [{ id: "z", updatedAt: 1700000001000 }, { id: "b", updatedAt: 1700000000 }, { id: "a", updatedAt: 1700000000 }, { id: "missing" }] }];
  assert.deepEqual(buildRecentTaskEntries(input).map((t) => t.id), ["z", "a", "b", "missing"]);
});

test("recent view renders project capsules, search matches, selection and incremental expansion", () => {
  const html = renderProjectBoardHtml({ groups: groups(), viewMode: "recent", recentTaskLimit: 2, selectionMode: true, selectedThreadIds: new Set(["done"]), activeThreadId: "done" });
  assert.match(html, /data-board-view-mode="recent" aria-selected="true"/);
  assert.equal((html.match(/class="board-task-row/g) || []).length, 2);
  assert.match(html, /board-project-capsule[^>]*title="\/projects\/alpha"/);
  assert.match(html, /Alpha project/);
  assert.match(html, /is-selected is-batch-checked/);
  assert.match(html, /data-recent-tasks-more/);
  assert.doesNotMatch(html, /最近项目|我关注的项目/);
  const filtered = buildProjectGroups(threads, { searchText: "Other" });
  const searchHtml = renderProjectBoardHtml({ groups: filtered, viewMode: "recent", searchText: "Other" });
  assert.match(searchHtml, /<mark class="search-hit-mark">Other<\/mark>/);
  assert.doesNotMatch(searchHtml, /data-board-open-thread="done"/);
  const escaped = renderProjectBoardHtml({ groups: [{ name: '<img src=x>', cwd: '/projects/"example', threads: [threads[2]] }], viewMode: "recent" });
  assert.match(escaped, /&lt;img src=x&gt;/);
  assert.doesNotMatch(escaped, /<img src=x>/);
  assert.match(renderProjectBoardHtml({ viewMode: "recent", recentTaskSort: "completed" }), /暂无匹配的已结束任务/);
  assert.doesNotMatch(renderProjectBoardHtml({ groups: groups() }), /board-project-capsule/);
  assert.match(renderBoardViewSwitchHtml("overview"), /data-board-view-mode="recent"/);
});

test("list navigation remembers recent tasks across switching to the 3D view", async () => {
  const source = await readFile(new URL("../public/app.js", import.meta.url), "utf8");
  const start = source.indexOf("function setBoardViewMode(");
  const fn = source.slice(start, source.indexOf("\n}", start) + 2);
  const stored = new Map();
  const state = { boardViewMode: "folders" };
  let rendered = 0;
  const context = vm.createContext({ state, localStorage: { getItem: (key) => stored.get(key), setItem: (key, value) => stored.set(key, value) }, isOverviewBoardMode: () => false, renderProjectBoard: () => rendered++ });
  vm.runInContext(`${fn}\nsetBoardViewMode('recent'); setBoardViewMode('tycoon3d'); setBoardViewMode('list');`, context);
  assert.equal(state.boardViewMode, "recent");
  assert.equal(stored.get("ac-board-view-mode-v3"), "recent");
  assert.equal(rendered, 3);
});

test("sidebar recent conversations reuse row actions, interleave projects and ignore folded project limits", async () => {
  const { renderSidebarThreadListHtml } = await import("../public/project-board.js");
  const options = { viewMode: "activity", recentTaskLimit: 3, maxVisiblePerGroup: 1, collapsedGroups: new Set(["/projects/alpha", "/projects/beta"]), activeThreadId: "done" };
  const html = renderSidebarThreadListHtml(groups(), options);
  assert.deepEqual([...html.matchAll(/data-thread-id="([^"]+)"/g)].map((m) => m[1]), ["working", "done", "other"]);
  assert.match(html, /data-thread-menu="done"/);
  assert.match(html, /board-project-capsule[^>]*title="\/projects\/alpha"/);
  assert.match(html, /Alpha project/);
  assert.match(html, /data-sidebar-recent-more/);
  assert.doesNotMatch(html, /data-toggle-cwd=|data-sidebar-expand-cwd=/);
  const batch = renderSidebarThreadListHtml(groups(), { ...options, selectionMode: true, selectedThreadIds: new Set(["done"]) });
  assert.match(batch, /is-batch-checked[^>]*data-thread-id="done" aria-pressed="true"/);
  assert.doesNotMatch(batch, /data-thread-menu=/);
  const completed = renderSidebarThreadListHtml(groups(), { viewMode: "completed" });
  assert.deepEqual([...completed.matchAll(/data-thread-id="([^"]+)"/g)].map((m) => m[1]), ["done", "other", "old"]);
  const normal = renderSidebarThreadListHtml(groups(), { autoFoldProjects: false });
  assert.match(normal, /data-toggle-cwd="\/projects\/alpha"/);
  assert.doesNotMatch(normal, /thread-item-project|sidebar-recent-list/);
});

test("relative time formatters normalize millisecond timestamps and dynamic load-more copy translates", async () => {
  const { formatCompactRelativeTime, formatRelativeTimeShort } = await import("../public/project-board.js");
  const { translateText } = await import("../public/i18n.js");
  const threeMinAgoMs = Date.now() - 180_000;
  assert.equal(formatCompactRelativeTime(threeMinAgoMs), "3m");
  assert.equal(formatRelativeTimeShort(threeMinAgoMs), "3分钟前");
  assert.equal(translateText("再显示 30 个任务", "en"), "Show 30 more tasks");
  assert.equal(translateText("再显示 12 个任务", "ja"), "さらに 12 件のタスクを表示");
});

test("batch select-all and select-idle in completed views never select hidden active, queued, or failed tasks", async () => {
  const { isThreadFailed } = await import("../public/project-board.js");
  const source = await readFile(new URL("../public/app.js", import.meta.url), "utf8");
  const extractFn = (name) => {
    const start = source.indexOf(`function ${name}(`);
    assert.ok(start >= 0, `missing ${name}`);
    return source.slice(start, source.indexOf("\n}", start) + 2);
  };
  const groupFixture = [{
    name: "Example",
    cwd: "/projects/example",
    threads: [
      { id: "done-1", updatedAt: 300 },
      { id: "done-2", updatedAt: 200 },
      { id: "live-1", updatedAt: 900, live: true },
      { id: "pending-1", updatedAt: 800, pendingCount: 1 },
      { id: "queued-1", updatedAt: 700, queuedCount: 2 },
      { id: "goal-1", updatedAt: 600, goalState: { active: true } },
      { id: "failed-1", updatedAt: 500, lastTurnStatus: "failed" },
    ],
  }];
  const state = {
    sidebarListMode: "completed",
    boardViewMode: "recent",
    recentTaskSort: "completed",
    recentCompletedByThread: new Map(),
    batchSelect: { active: true, submitting: false, selectedIds: new Set(), lastTouchedThreadId: "", lastTouchedSelected: true },
  };
  const ctx = vm.createContext({
    state,
    buildRecentTaskEntries,
    isThreadFailed,
    isBoardViewActive: () => false,
    getBatchScopeProjectGroups: () => groupFixture,
    renderThreadList: () => {},
    renderProjectBoard: () => {},
    renderBatchActionBars: () => {},
    exitBatchSelectMode: () => {},
    executeBatchArchive: () => {},
  });
  vm.runInContext(
    [extractFn("getBatchScopeThreads"), extractFn("isBatchIdleThread"), extractFn("handleBatchActionClick")].join("\n"),
    ctx,
  );
  ctx.handleBatchActionClick("select-all", { scope: "sidebar" });
  assert.deepEqual([...state.batchSelect.selectedIds], ["done-1", "done-2"]);
  state.batchSelect.selectedIds.clear();
  state.sidebarListMode = "projects";
  ctx.handleBatchActionClick("select-idle", { scope: "sidebar" });
  assert.deepEqual([...state.batchSelect.selectedIds], ["done-1", "done-2"]);
});
