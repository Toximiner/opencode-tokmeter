'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  createTracker,
  formatClock,
  formatTokens,
  shortModel,
  formatStepCells,
  formatModelCells,
  formatContextCells,
  formatDelegationCells,
} = require('../gui/speed.js');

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

function agentStep(sessionID, messageID, model, providerID, agent, started = 1000) {
  return {
    type: 'session.step.started',
    data: { sessionID, assistantMessageID: messageID, agent, model: { id: model, providerID }, started },
  };
}

test('byModel splits generated tokens per model for the whole session', () => {
  const t = createTracker();
  t.onStepStarted(agentStep('s1', 'm1', 'flash', 'local-qwen-flash', 'build'), 1000);
  t.onFirstToken(firstToken('s1', 'm1'), 1000);
  t.onStepEnded(ended({ input: 100, output: 300, reasoning: 0, cache: { read: 50, write: 0 } }, 's1', 'm1'), 3000);

  t.onStepStarted(agentStep('s1', 'm2', 'muse', 'local-qwen', 'coder', 4000), 4000);
  t.onFirstToken(firstToken('s1', 'm2'), 4500);
  t.onStepEnded(ended({ input: 50, output: 100, reasoning: 0, cache: { read: 0, write: 0 } }, 's1', 'm2'), 5500);

  const rows = t.byModel('s1');
  assert.deepEqual(rows.map((r) => r.model), ['flash', 'muse'], 'sorted by generated tokens');
  assert.equal(rows[0].tokens, 300);
  assert.equal(rows[0].tokPerSec, 150, '300 tokens over 2 s');
  assert.equal(rows[0].input, 100);
  assert.equal(rows[0].cacheRead, 50);
  assert.equal(rows[0].sharePct, 75);
  assert.deepEqual(rows[1].agents, ['coder']);
  assert.equal(rows[1].tokPerSec, 100, '100 tokens over 1 s');
  assert.equal(rows[1].ttftAvgMs, 500);
  assert.deepEqual(t.byModel(null), []);
});

test('byModel rolls subagent sessions into the parent session', () => {
  const t = createTracker();
  t.onStepStarted(agentStep('s1', 'm1', 'flash', 'local-qwen-flash', 'build'), 1000);
  t.onFirstToken(firstToken('s1', 'm1'), 1000);
  t.onStepEnded(ended({ input: 10, output: 100, reasoning: 0, cache: { read: 0, write: 0 } }, 's1', 'm1'), 2000);

  // A subagent runs in its own child session on another model.
  t.onSessionCreated({ data: { sessionID: 's2', parentID: 's1', agent: 'coder' } }, 2100);
  t.onStepStarted(agentStep('s2', 'm2', 'muse', 'local-qwen', 'coder', 2200), 2200);
  t.onFirstToken(firstToken('s2', 'm2'), 2200);
  t.onStepEnded(ended({ input: 20, output: 100, reasoning: 0, cache: { read: 0, write: 0 } }, 's2', 'm2'), 3200);

  const rows = t.byModel('s1');
  assert.equal(rows.length, 2);
  const muse = rows.find((r) => r.model === 'muse');
  assert.equal(muse.tokens, 100);
  assert.equal(muse.subagentSteps, 1, 'the whole muse run came from a child session');
  assert.equal(muse.sharePct, 50);

  const childRows = t.byModel('s2');
  assert.deepEqual(childRows.map((r) => r.model), ['muse'], 'child sees only its own work');
  assert.equal(childRows[0].subagentSteps, 0);
  assert.deepEqual(t.byModel('unseen-session'), []);
});

test('byModel totals survive the capped history window', () => {
  const t = createTracker();
  for (let i = 0; i < 25; i += 1) {
    const id = 'm' + i;
    const started = 1000 + i * 1000;
    t.onStepStarted(agentStep('s1', id, 'flash', 'local-qwen-flash', 'build'), started);
    t.onFirstToken(firstToken('s1', id), started);
    t.onStepEnded(ended({ input: 1, output: 10, reasoning: 0, cache: { read: 0, write: 0 } }, 's1', id), started + 1000);
  }
  assert.equal(t.history('s1').length, 20, 'the step list stays capped');
  assert.equal(t.byModel('s1')[0].steps, 25, 'the split covers every step');

  // A row numbered by its index in the capped list would be renamed every time
  // the window slides; `seq` is the tracker-wide step counter instead.
  const list = t.history('s1');
  assert.equal(list[0].seq, 6, 'the window dropped steps 1-5, so the oldest row left is still #6');
  assert.equal(list[list.length - 1].seq, 25);
});

test('history with family:true joins subagent steps in time order', () => {
  const t = createTracker();
  t.onStepStarted(agentStep('s1', 'm1', 'flash', 'local-qwen-flash', 'build'), 1000);
  t.onFirstToken(firstToken('s1', 'm1'), 1000);
  t.onStepEnded(ended({ input: 10, output: 300, reasoning: 0, cache: { read: 0, write: 0 } }, 's1', 'm1'), 3000);

  t.onSessionCreated({ data: { sessionID: 's2', parentID: 's1', agent: 'coder' } }, 3100);
  t.onStepStarted(agentStep('s2', 'm2', 'muse', 'local-qwen', 'coder', 3200), 3200);
  t.onFirstToken(firstToken('s2', 'm2'), 3200);
  t.onStepEnded(ended({ input: 20, output: 100, reasoning: 0, cache: { read: 0, write: 0 } }, 's2', 'm2'), 4200);

  t.onStepStarted(agentStep('s1', 'm3', 'flash', 'local-qwen-flash', 'build', 4300), 4300);
  t.onFirstToken(firstToken('s1', 'm3'), 4300);
  t.onStepEnded(ended({ input: 30, output: 200, reasoning: 0, cache: { read: 0, write: 0 } }, 's1', 'm3'), 6300);

  assert.deepEqual(t.history('s1').map((h) => h.model), ['flash', 'flash'], 'default: own steps only');
  const all = t.history('s1', { family: true });
  assert.deepEqual(all.map((h) => h.model), ['flash', 'muse', 'flash'], 'the delegated step lands in the middle');
  assert.deepEqual(all.map((h) => h.seq), [1, 2, 3], 'numbering follows the merged order');
  assert.deepEqual(all.map((h) => h.agent), ['build', 'coder', 'build']);
  assert.deepEqual(t.history('s2', { family: true }).map((h) => h.model), ['muse'], 'a child does not see its parent');
  assert.equal(t.sessionAverage('s1'), 125, '500 tokens over 4 s of parent steps');
  assert.equal(t.sessionAverage('s1', { family: true }), 120, '600 tokens over 5 s including the child');
  assert.equal(t.sessionAverage(null), null);
});

test('a step reports reasoning and the context the model was handed', () => {
  const t = createTracker();
  t.onStepStarted(agentStep('s1', 'm1', 'flash', 'local-qwen-flash', 'build'), 1000);
  t.onFirstToken(firstToken('s1', 'm1'), 1000);
  const entry = t.onStepEnded(
    ended({ input: 1200, output: 300, reasoning: 200, cache: { read: 40000, write: 1000 } }, 's1', 'm1'),
    3000,
  );
  assert.equal(entry.tokens, 500, 'generated = output + reasoning');
  assert.equal(entry.reasoning, 200, 'reasoning stays visible on its own');
  assert.equal(entry.context, 42200, 'input + cache read + cache write');

  const row = t.byModel('s1')[0];
  assert.equal(row.reasoning, 200);
  assert.equal(row.contextMax, 42200);

  // The heaviest step wins: context is about how expensive the conversation
  // became to carry, not about the average.
  t.onStepStarted(agentStep('s1', 'm2', 'flash', 'local-qwen-flash', 'build', 4000), 4000);
  t.onFirstToken(firstToken('s1', 'm2'), 4000);
  t.onStepEnded(ended({ input: 100, output: 50, reasoning: 0, cache: { read: 1000, write: 0 } }, 's1', 'm2'), 5000);
  assert.equal(t.byModel('s1')[0].contextMax, 42200);
  assert.equal(t.byModel('s1')[0].tokens, 550);
});

test('delegation reports only what ran in subagent sessions', () => {
  const t = createTracker();
  t.onStepStarted(agentStep('s1', 'm1', 'flash', 'local-qwen-flash', 'build'), 1000);
  t.onFirstToken(firstToken('s1', 'm1'), 1000);
  t.onStepEnded(ended({ input: 5000, output: 400, reasoning: 100, cache: { read: 30000, write: 0 } }, 's1', 'm1'), 3000);

  t.onSessionCreated({ data: { sessionID: 's2', parentID: 's1', agent: 'coder' } }, 3100);
  t.onStepStarted(agentStep('s2', 'm2', 'muse', 'local-qwen', 'coder', 3200), 3200);
  t.onFirstToken(firstToken('s2', 'm2'), 3200);
  t.onStepEnded(ended({ input: 10849, output: 190, reasoning: 240, cache: { read: 4096, write: 0 } }, 's2', 'm2'), 4200);
  t.onStepStarted(agentStep('s2', 'm3', 'muse', 'local-qwen', 'coder', 4300), 4300);
  t.onFirstToken(firstToken('s2', 'm3'), 4300);
  t.onStepEnded(ended({ input: 1355, output: 264, reasoning: 72, cache: { read: 18432, write: 0 } }, 's2', 'm3'), 5300);

  const delegated = t.delegation('s1');
  assert.equal(delegated.sessions, 1, 'one child session ran work');
  assert.equal(delegated.steps, 2);
  assert.equal(delegated.tokens, 766, 'the cold start price, in generated tokens');
  assert.equal(delegated.input, 12204, 'and in the input it needed to get oriented');
  assert.equal(delegated.reasoning, 312);

  assert.deepEqual(t.delegation(null), { sessions: 0, steps: 0, tokens: 0, reasoning: 0, input: 0, cacheRead: 0 });
  assert.equal(t.delegation('s2').sessions, 0, 'a child has nothing delegated below it');
  assert.equal(t.delegation('unseen-session').sessions, 0);
});

test('context and delegation cells keep a constant width', () => {
  assert.equal(formatContextCells(null), '     0 tok  ', 'no step yet reads as no context');
  assert.equal(formatContextCells({ context: 0 }).length, formatContextCells({ context: 4200000 }).length);
  assert.match(formatContextCells({ context: 300000 }), /!$/, 'the flag appears at the threshold');
  assert.match(formatContextCells({ context: 299999 }), / {2}$/, 'and is padded away below it');

  const few = formatDelegationCells({ sessions: 1, steps: 2, tokens: 300, input: 4000 });
  const many = formatDelegationCells({ sessions: 12, steps: 345, tokens: 2500000, input: 999999 });
  assert.equal(few.length, many.length, 'the Delegated row cannot reflow');
  assert.equal(formatDelegationCells(null), formatDelegationCells({ sessions: 0, steps: 0, tokens: 0, input: 0 }));
});

test('shortModel clips long ids without touching short ones', () => {
  assert.equal(shortModel('qwen3.8-flash-next-nvfp4'), 'qwen3.8-fla…');
  assert.equal(shortModel('muse'), 'muse');
  assert.equal(shortModel(''), '');
  assert.equal(shortModel(undefined), '');
  assert.equal(shortModel('1234567890', 5).length, 5, 'never exceeds the requested width');
});

test('row cells keep a constant width so digits line up in columns', () => {
  const small = formatStepCells({ tokPerSec: 8, tokens: 12, ttftMs: 90 });
  const big = formatStepCells({ tokPerSec: 1234, tokens: 2500000, ttftMs: 61234 });
  const empty = formatStepCells({ tokPerSec: null, tokens: 0, ttftMs: null });
  assert.equal(small.length, big.length, 'a step row cannot reflow when a number grows');
  assert.equal(empty.length, small.length, 'a missing value still occupies its column');
  assert.match(empty, /^\s+—/, 'a missing rate keeps its column');

  const few = formatModelCells({
    tokPerSec: 8, tokens: 12, reasoning: 0, input: 0, cacheRead: 0, steps: 1, subagentSteps: 0, sharePct: 0, contextMax: 0,
  });
  const many = formatModelCells({
    tokPerSec: 1234, tokens: 2500000, reasoning: 900000, input: 4164424, cacheRead: 999999,
    steps: 123, subagentSteps: 45, sharePct: 100, contextMax: 4000000,
  });
  assert.equal(few.length, many.length);
  assert.match(many, /123\/45 st/, 'steps and subagent steps share one cell');
  assert.match(many, /!$/, 'a model that saw a full context is flagged in the same cell');
});

test('formatTokens compacts big counts', () => {
  assert.equal(formatTokens(0), '0');
  assert.equal(formatTokens(undefined), '0');
  assert.equal(formatTokens(999), '999');
  assert.equal(formatTokens(1234), '1.2k');
  assert.equal(formatTokens(45678), '46k');
  assert.equal(formatTokens(2500000), '2.5M');
});
