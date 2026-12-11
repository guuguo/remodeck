import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";
import { escapeHtml, formatMessageTimeMeta, renderMessageCopyButton, renderTurnHtml } from "../public/markdown.js";

const source = await readFile(new URL("../public/app.js", import.meta.url), "utf8");
const clipboardHelper = source.match(/async function copyTextToClipboard\(text\) \{[\s\S]*?\n\}/)?.[0];
const clickBinding = source.match(/\$\("messagesViewport"\)\?\.addEventListener\("click", async \(e\) => \{[\s\S]*?\n  \}\);/)?.[0];
const copyClickHandler = source.match(/const handleCopyButtonClick = async \(e\) => \{[\s\S]*?\n  \};/)?.[0];
assert.ok(clipboardHelper && clickBinding && copyClickHandler);

test("user and agent messages expose copyable Markdown without hidden goal markers or HTML injection", () => {
  const text = '**原文**\n\n```js\nconsole.log("<tag> & 文本");\n```';
  const html = renderTurnHtml({ status: "completed", items: [
    { type: "userMessage", content: [{ type: "text", text }] },
    { type: "agentMessage", text: `${text}<!-- GOAL_COMPLETE -->` },
  ] });
  assert.equal((html.match(/data-copy-message=/g) || []).length, 2);
  assert.equal(html.split(`data-copy-message="${escapeHtml(text)}"`).length - 1, 2);
  assert.doesNotMatch(html, /GOAL_COMPLETE|<tag>/);
  assert.equal(renderMessageCopyButton("   "), "");
  assert.doesNotMatch(renderTurnHtml({ items: [{ type: "userMessage", content: [{ type: "image", url: "data:image/png;base64,AA==" }] }] }), /data-copy-message/);
});

test("message click copies only its source and restores feedback after repeated clicks", async () => {
  const writes = [];
  const timers = new Map();
  const classes = new Set();
  const label = { textContent: "复制" };
  const text = "# 回复\n\n[链接](/tmp/a.md)";
  const button = {
    dataset: { copyMessage: text },
    closest: () => null,
    querySelector: () => label,
    classList: { add: (v) => classes.add(v), remove: (v) => classes.delete(v) },
  };
  let listener;
  vm.runInNewContext(`${clipboardHelper}\n${copyClickHandler}\n${clickBinding}`, {
    Element: class Element { static [Symbol.hasInstance](v) { return Boolean(v && typeof v.closest === "function"); } },
    navigator: { clipboard: { writeText: async (value) => writes.push(value) } },
    $: () => ({ addEventListener: (_, handler) => { listener = handler; } }),
    handleMermaidInteraction: () => false,
    showToastBanner: () => {},
    setTimeout: (handler) => { const id = Symbol(); timers.set(id, handler); return id; },
    clearTimeout: (id) => timers.delete(id),
  });
  const event = { target: { closest: (selector) => selector === "[data-copy-message]" ? button : null } };
  await listener(event);
  assert.equal(label.textContent, "已复制");
  await listener(event);
  assert.deepEqual(writes, [text, text]);
  assert.equal(timers.size, 1);
  for (const handler of timers.values()) handler();
  assert.equal(label.textContent, "复制");
  assert.equal(classes.has("is-copied"), false);
});

test("clipboard falls back to browser copy when Clipboard API is denied", async () => {
  let field;
  let copied = "";
  let removed = false;
  const copy = vm.runInNewContext(`(${clipboardHelper})`, {
    navigator: { clipboard: { writeText: async () => { throw new Error("denied"); } } },
    document: {
      createElement: () => (field = { style: {}, setAttribute() {}, select() {} }),
      body: { appendChild() {}, removeChild() { removed = true; } },
      execCommand: () => { copied = field.value; return true; },
    },
  });
  assert.equal(await copy("```\n保留格式\n```"), true);
  assert.equal(copied, "```\n保留格式\n```");
  assert.equal(removed, true);
});

test("messages render formatted timestamps when turn or item timestamps exist", () => {
  const nowMs = new Date(2026, 10, 20, 12, 0, 0).getTime();
  const sameDaySec = Math.floor(new Date(2026, 10, 20, 9, 5, 8).getTime() / 1000);
  const sameYearSec = Math.floor(new Date(2026, 10, 19, 22, 59, 12).getTime() / 1000);
  const crossYearSec = Math.floor(new Date(2025, 11, 31, 23, 45, 0).getTime() / 1000);

  assert.deepEqual(formatMessageTimeMeta(sameDaySec, nowMs), {
    label: "09:05",
    full: "2026-11-20 09:05:08",
  });
  assert.deepEqual(formatMessageTimeMeta(sameYearSec, nowMs), {
    label: "11-19 22:59",
    full: "2026-11-19 22:59:12",
  });
  assert.deepEqual(formatMessageTimeMeta(crossYearSec, nowMs), {
    label: "2025-12-31 23:45",
    full: "2025-12-31 23:45:00",
  });
  assert.equal(formatMessageTimeMeta(0, nowMs), null);

  const html = renderTurnHtml({
    status: "completed",
    startedAt: sameYearSec,
    completedAt: sameDaySec,
    items: [
      { type: "userMessage", content: [{ type: "text", text: "你好" }] },
      { type: "agentMessage", text: "已收到" },
    ],
  });
  assert.equal((html.match(/class="msg-time"/g) || []).length, 2);
  assert.match(html, /title="2026-11-19 22:59:12"/);
  assert.match(html, /title="2026-11-20 09:05:08"/);

  const noTimeHtml = renderTurnHtml({
    status: "completed",
    items: [
      { type: "userMessage", content: [{ type: "text", text: "无时间" }] },
      { type: "agentMessage", text: "无时间回复" },
    ],
  });
  assert.doesNotMatch(noTimeHtml, /class="msg-time"/);
});

test("multi-reply and running turns guard against leaking turn.completedAt onto earlier replies", () => {
  const ts1 = Math.floor(new Date(2026, 10, 20, 14, 3, 0).getTime() / 1000);
  const ts2 = Math.floor(new Date(2026, 10, 20, 14, 18, 0).getTime() / 1000);
  const ts3 = Math.floor(new Date(2026, 10, 20, 15, 35, 0).getTime() / 1000);

  // 1. When each agentMessage has its own completedAt, each renders its own timestamp.
  const ownTimesHtml = renderTurnHtml({
    status: "completed",
    startedAt: ts1,
    completedAt: ts3,
    items: [
      { type: "userMessage", createdAt: ts1, content: [{ type: "text", text: "开始" }] },
      { type: "agentMessage", text: "第一段回复", completedAt: ts2 },
      { type: "commandExecution", command: "echo step", status: "completed" },
      { type: "agentMessage", text: "第二段回复", completedAt: ts3 },
    ],
  });
  assert.match(ownTimesHtml, /title="2026-11-20 14:03:00"/);
  assert.match(ownTimesHtml, /title="2026-11-20 14:18:00"/);
  assert.equal((ownTimesHtml.match(/title="2026-11-20 15:35:00"/g) || []).length, 1);

  // 2. When earlier agentMessage lacks item timestamp, only the final primary reply falls back to turn.completedAt.
  const fallbackGuardedHtml = renderTurnHtml({
    status: "completed",
    startedAt: ts1,
    completedAt: ts3,
    items: [
      { type: "userMessage", content: [{ type: "text", text: "开始" }] },
      { type: "agentMessage", text: "早期无时间戳回复" },
      { type: "commandExecution", command: "echo next", status: "completed" },
      { type: "agentMessage", text: "最终回复" },
    ],
  });
  assert.equal((fallbackGuardedHtml.match(/class="msg-time"/g) || []).length, 2);
  assert.match(fallbackGuardedHtml, /title="2026-11-20 14:03:00"/);
  assert.equal((fallbackGuardedHtml.match(/title="2026-11-20 15:35:00"/g) || []).length, 1);

  // 3. While running with trailing process items, an agentMessage without item timestamp must not render moving turn.completedAt.
  const runningTailHtml = renderTurnHtml({
    status: "inProgress",
    startedAt: ts1,
    completedAt: ts3,
    items: [
      { type: "userMessage", content: [{ type: "text", text: "开始" }] },
      { type: "agentMessage", text: "中间汇报" },
      { type: "commandExecution", command: "npm test", status: "inProgress" },
    ],
  });
  assert.equal((runningTailHtml.match(/class="msg-time"/g) || []).length, 1);
  assert.match(runningTailHtml, /title="2026-11-20 14:03:00"/);
  assert.doesNotMatch(runningTailHtml, /title="2026-11-20 15:35:00"/);
});
