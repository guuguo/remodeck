import assert from 'node:assert/strict';
import test from 'node:test';
import { renderTurnHtml } from '../public/markdown.js';
import { codexErrorActivity, humanizeLiveActivity } from '../public/live-state.js';

test('Codex retry details remain visible after partial output, including long multiline upstream errors', () => {
  const activity = codexErrorActivity({
    turnId: 'turn-capacity', willRetry: true,
    error: { message: 'Reconnecting... 1/5', additionalDetails: 'Selected model is at capacity. Please try a different model.' },
  });
  const display = humanizeLiveActivity(activity, { isStreamingText: true });
  assert.equal(display.phase, '等待重试');
  assert.match(display.detail, /模型容量已满/);
  assert.match(display.detail, /Reconnecting\.\.\. 1\/5\nSelected model is at capacity/);
  const longDetail = 'upstream unavailable\n' + 'request details '.repeat(30);
  const generic = humanizeLiveActivity(codexErrorActivity({ willRetry: true, error: { message: longDetail } }));
  assert.equal(generic.detail, longDetail.trim());
  assert.deepEqual(humanizeLiveActivity({ phase: '生成回复', text: 'new reply' }, { isStreamingText: true }),
    { phase: '正在生成回复…', detail: '' });
  assert.equal(humanizeLiveActivity(codexErrorActivity({ error: 'Request failed' })).phase, '执行出错');
});


test('Codex retry reason takes precedence over previous thought or running tool and escapes upstream text', () => {
  for (const items of [
    [{ type: 'reasoning', id: 'thought', summary: [{ text: 'Earlier reasoning' }] }],
    [{ type: 'commandExecution', id: 'cmd', command: 'echo example', status: 'inProgress' }],
  ]) {
    const html = renderTurnHtml({ id: 'turn', status: 'inProgress', items }, {
      liveThought: 'Earlier reasoning',
      livePhase: '等待重试 · Selected model is at capacity. <script>alert(1)</script>',
    });
    assert.match(html, /live-frontier-status/);
    assert.match(html, /Selected model is at capacity/);
    assert.match(html, /&lt;script&gt;/);
    assert.doesNotMatch(html, /<script>/);
  }
});

test("codex retry UI state transitions and app.js delta handlers reset waiting-retry indicator", async () => {
  const { readFile } = await import("node:fs/promises");
  const { fileURLToPath } = await import("node:url");

  const retryState = codexErrorActivity({
    turnId: "turn-retry-ui",
    willRetry: true,
    error: { message: "Reconnecting... 1/5", additionalDetails: "Selected model is at capacity." },
  });
  assert.equal(humanizeLiveActivity(retryState).phase, "等待重试");

  const permanentState = codexErrorActivity({
    turnId: "turn-perm-err",
    willRetry: false,
    error: { message: "Request failed" },
  });
  assert.equal(humanizeLiveActivity(permanentState).phase, "执行出错");

  const appSource = await readFile(fileURLToPath(new URL("../public/app.js", import.meta.url)), "utf8");
  const msgDeltaCount = (appSource.match(/method === "item\/agentMessage\/delta" \|\| method === "codex\/event\/agent_message_content_delta"/g) || []).length;
  const reasonDeltaCount = (appSource.match(/method === "item\/reasoning\/summaryTextDelta"/g) || []).length;
  const retryPhaseResetCount = (appSource.match(/=== "等待重试"/g) || []).length;
  const genReplyCount = (appSource.match(/phase:\s*"生成回复"/g) || []).length;
  const thinkingCount = (appSource.match(/phase:\s*"思考中"/g) || []).length;
  assert.ok(msgDeltaCount >= 2, "both global and active handlers must handle agent message deltas");
  assert.ok(reasonDeltaCount >= 2, "both global and active handlers must handle reasoning summary deltas");
  assert.ok(retryPhaseResetCount >= 2, "active thread handler must check 等待重试 on message and reasoning deltas");
  assert.ok(genReplyCount >= 2, "both handlers must transition phase to 生成回复 on message deltas");
  assert.ok(thinkingCount >= 2, "both handlers must transition phase to 思考中 on reasoning deltas");
});
