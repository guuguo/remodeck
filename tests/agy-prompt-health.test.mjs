import test from 'node:test';
import assert from 'node:assert/strict';
import { classifyProfileError, normalizeProfileHealth } from '../src/profile-health.mjs';

test('Agy 单次 prompt 超时不封禁账号，并恢复历史误标', () => {
  const detail = 'Antigravity ACP 请求超时 (session/prompt)';
  assert.equal(classifyProfileError(detail).status, 'unknown');
  assert.equal(normalizeProfileHealth({ status: 'unavailable', reasonCode: 'network', detail }).status, 'unknown');
  const activePromptDetail = 'Internal error: Session already has an active ACP prompt: ses_123';
  assert.equal(classifyProfileError(activePromptDetail).status, 'unknown');
  assert.equal(normalizeProfileHealth({ status: 'unavailable', reasonCode: 'error', detail: activePromptDetail }).status, 'unknown');
  assert.equal(classifyProfileError('Antigravity ACP 请求超时 (initialize)').status, 'unavailable');
  assert.equal(classifyProfileError('401 unauthorized').status, 'unavailable');
  assert.equal(normalizeProfileHealth({ status: 'unavailable', detail, disabled: true }).disabled, true);
});
