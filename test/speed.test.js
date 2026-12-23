'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createTracker, formatClock } = require('../gui/speed.js');

function stepStarted(sessionID = 's1', messageID = 'm1', started = 1000) {
  return {
    type: 'session.step.started',
    data: { sessionID, assistantMessageID: messageID, model: { id: 'claude-sonnet', providerID: 'anthropic' }, started },
  };
}
function firstToken(sessionID = 's1', messageID = 'm1') {
  return { type: 'session.step.first-token', data: { sessionID, assistantMessageID: messageID } };
}
function delta(text, sessionID = 's1', messageID = 'm1', type = 'session.text.delta') {
  return { type, data: { sessionID, assistantMessageID: messageID, ordinal: 0, delta: text } };
}
function ended(tokens, sessionID = 's1', messageID = 'm1') {
  return {
    type: 'session.step.ended',
    data: { sessionID, assistantMessageID: messageID, finish: 'stop', cost: 0, tokens },
  };
}

test('formatClock renders local HH:MM:SS', () => {
  assert.equal(formatClock(new Date(2026, 11, 23, 9, 5, 3).getTime()), '09:05:03');
});

test('waiting state before first token', () => {
  const t = createTracker();
  t.onStepStarted(stepStarted(), 1000);
  const cur = t.current('s1', 1200);
  assert.equal(cur.state, 'waiting');
  assert.equal(cur.tokPerSec, null);
  assert.equal(cur.ttftMs, null);
});

test('TTFT is measured from started to first token', () => {
  const t = createTracker();
  t.onStepStarted(stepStarted(), 1000);
  t.onFirstToken(firstToken(), 1800);
  assert.equal(t.current('s1', 1800).ttftMs, 800);
});

test('live rate is estimated from streamed chars over a sliding window', () => {
  const t = createTracker();
  t.onStepStarted(stepStarted(), 1000);
  t.onFirstToken(firstToken(), 1000);
  // 40 chars in 1 s => 10 tok/s at the default 4 chars/token.
  t.onDelta(delta('a'.repeat(40)), 1000);
  const cur = t.current('s1', 2000);
  assert.equal(cur.chars, 40);
  // Window has a single sample, so the overall fallback applies:
  // 40 chars / 4 / 1 s = 10 tok/s.
  assert.equal(cur.tokPerSec, 10);
  assert.equal(cur.approx, true);
});

test('ended step reports exact tokens / generation duration', () => {
  const t = createTracker();
  t.onStepStarted(stepStarted(), 1000);
  t.onFirstToken(firstToken(), 1000);
  t.onDelta(delta('a'.repeat(400)), 1500);
  const entry = t.onStepEnded(ended({ input: 10, output: 90, reasoning: 10, cache: { read: 0, write: 0 } }), 3000);
  assert.equal(entry.tokens, 100);
  assert.equal(entry.durationMs, 2000);
  assert.equal(entry.tokPerSec, 50);
  assert.equal(t.current('s1', 3000), null);
  assert.equal(t.last('s1'), entry);
  assert.equal(t.sessionAverage('s1'), 50);
});

test('chars-per-token calibration adapts after a finished step', () => {
  const t = createTracker();
  t.onStepStarted(stepStarted(), 1000);
  t.onFirstToken(firstToken(), 1000);
  t.onDelta(delta('a'.repeat(200)), 1000); // 200 chars for 100 tokens => 2 chars/token
  t.onStepEnded(ended({ input: 0, output: 100, reasoning: 0, cache: { read: 0, write: 0 } }), 2000);
  assert.ok(t.charsPerToken < 4, `expected calibration below default, got ${t.charsPerToken}`);
});

test('deltas for another message are ignored', () => {
  const t = createTracker();
  t.onStepStarted(stepStarted(), 1000);
  t.onFirstToken(firstToken(), 1000);
  t.onDelta(delta('hello', 's1', 'other-message'), 1100);
  assert.equal(t.current('s1', 1100).chars, 0);
});

test('failed step clears the active step without history', () => {
  const t = createTracker();
  t.onStepStarted(stepStarted(), 1000);
  t.onStepFailed({ type: 'session.step.failed', data: { sessionID: 's1', assistantMessageID: 'm1' } });
  assert.equal(t.current('s1', 1100), null);
  assert.equal(t.history('s1').length, 0);
});

test('sessions are tracked independently', () => {
  const t = createTracker();
  t.onStepStarted(stepStarted('s1', 'm1', 1000), 1000);
  t.onStepStarted(stepStarted('s2', 'm2', 1000), 1000);
  t.onFirstToken(firstToken('s2', 'm2'), 1100);
  assert.equal(t.current('s1', 1200).state, 'waiting');
  assert.equal(t.current('s2', 1200).state, 'generating');
});
