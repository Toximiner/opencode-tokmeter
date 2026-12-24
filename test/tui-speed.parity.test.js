'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const cjs = require('../gui/speed.js');

async function runScenario(mod) {
  const tracker = mod.createTracker();
  const base = { sessionID: 's1', assistantMessageID: 'm1' };
  tracker.onStepStarted(
    { data: { ...base, started: 1000, model: { id: 'test-model', providerID: 'local' } } },
    1000,
  );
  tracker.onFirstToken({ data: { ...base } }, 1200);
  tracker.onDelta({ data: { ...base, delta: 'hello world ' } }, 1500);
  tracker.onDelta({ data: { ...base, delta: 'second chunk' } }, 2000);
  const live = tracker.current('s1', 2200);
  const ended = tracker.onStepEnded(
    {
      data: {
        ...base,
        tokens: { input: 10, output: 90, reasoning: 10, cache: { read: 0, write: 0 } },
      },
    },
    3000,
  );
  const byModel = tracker.byModel('s1');
  return {
    live,
    ended,
    last: tracker.last('s1'),
    history: tracker.history('s1'),
    average: tracker.sessionAverage('s1'),
    familyHistory: tracker.history('s1', { family: true }).map((h) => h.seq),
    familyAverage: tracker.sessionAverage('s1', { family: true }),
    byModel,
    byModelNull: tracker.byModel(null),
    averageNull: tracker.sessionAverage(null),
    tokens: mod.formatTokens(1234),
    clipped: mod.shortModel('qwen3.8-flash-next-nvfp4'),
    clippedShort: mod.shortModel('muse'),
    stepCells: mod.formatStepCells(ended),
    stepCellsEmpty: mod.formatStepCells({ tokPerSec: null, tokens: 0, ttftMs: null }),
    modelCells: byModel.length ? mod.formatModelCells(byModel[0]) : '',
    charsPerToken: tracker.charsPerToken,
    currentAfterEnd: tracker.current('s1', 3100),
    clock: mod.formatClock(new Date(2026, 11, 23, 9, 5, 3).getTime()),
  };
}

test('tui/speed.mjs behaves identically to gui/speed.js', async () => {
  const esm = await import('../tui/speed.mjs');
  const fromCjs = await runScenario(cjs);
  const fromEsm = await runScenario(esm);
  assert.deepEqual(fromEsm, fromCjs);
  assert.equal(esm.WINDOW_MS, cjs.WINDOW_MS);
  assert.equal(esm.DEFAULT_CHARS_PER_TOKEN, cjs.DEFAULT_CHARS_PER_TOKEN);
});
