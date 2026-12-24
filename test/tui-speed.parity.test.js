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
  // A delegated child session on another model, so the family roll-up, the
  // per-model split and the delegation totals are compared, not just empty.
  tracker.onSessionCreated({ data: { sessionID: 's2', parentID: 's1', agent: 'coder' } }, 3100);
  tracker.onStepStarted(
    {
      data: {
        sessionID: 's2', assistantMessageID: 'm2', agent: 'coder', started: 3200,
        model: { id: 'other-model', providerID: 'local' },
      },
    },
    3200,
  );
  tracker.onFirstToken({ data: { sessionID: 's2', assistantMessageID: 'm2' } }, 3300);
  const childEnded = tracker.onStepEnded(
    {
      data: {
        sessionID: 's2', assistantMessageID: 'm2',
        tokens: { input: 500, output: 40, reasoning: 20, cache: { read: 100, write: 10 } },
      },
    },
    3800,
  );
  const byModel = tracker.byModel('s1');
  return {
    live,
    ended,
    childEnded,
    last: tracker.last('s1'),
    history: tracker.history('s1'),
    average: tracker.sessionAverage('s1'),
    familyHistory: tracker.history('s1', { family: true }).map((h) => h.seq),
    familyAverage: tracker.sessionAverage('s1', { family: true }),
    byModel,
    byModelNull: tracker.byModel(null),
    averageNull: tracker.sessionAverage(null),
    delegation: tracker.delegation('s1'),
    delegationOfChild: tracker.delegation('s2'),
    delegationNull: tracker.delegation(null),
    tokens: mod.formatTokens(1234),
    clipped: mod.shortModel('qwen3.8-flash-next-nvfp4'),
    clippedShort: mod.shortModel('muse'),
    stepCells: mod.formatStepCells(ended),
    stepCellsEmpty: mod.formatStepCells({ tokPerSec: null, tokens: 0, ttftMs: null }),
    modelCells: byModel.map((row) => mod.formatModelCells(row)),
    contextCells: mod.formatContextCells(ended),
    contextCellsHeavy: mod.formatContextCells({ context: 4200000 }),
    contextCellsEmpty: mod.formatContextCells(null),
    delegationCells: mod.formatDelegationCells(tracker.delegation('s1')),
    delegationCellsEmpty: mod.formatDelegationCells(null),
    today: tracker.today(ended.at),
    dailyTotals: tracker.dailyTotals(),
    // A restart is modelled by a second tracker seeded from the snapshot.
    revived: (() => {
      const revived = mod.createTracker();
      revived.seedDaily(tracker.dailyTotals());
      return revived.today(ended.at);
    })(),
    revivedIgnoresJunk: (() => {
      const revived = mod.createTracker();
      revived.seedDaily({ '1970-01-01': 'nonsense', 'not-a-date': { steps: 5 } });
      return revived.dailyTotals();
    })(),
    topSessions: tracker.topSessions(3),
    topSessionsEmpty: tracker.topSessions(0),
    dailyCells: mod.formatDailyCells(tracker.today(ended.at)),
    dailyCellsEmpty: mod.formatDailyCells(null),
    sessionCells: mod.formatSessionCells(tracker.topSessions(3)[0]),
    sessionCellsEmpty: mod.formatSessionCells(null),
    sessionIdClipped: mod.shortSession('ses_abc123def456'),
    warnThreshold: mod.CONTEXT_WARN_TOKENS,
    dayCap: mod.MAX_DAYS,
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
