'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');

// Stub the host modules before init.js loads it.
const eventHandlers = [];
const contributions = [];
let defineWindowFn = null;

const uiStub = new Proxy(
  {},
  {
    get: (_target, name) => (props, children) => ({ __node: name, props, children }),
  },
);

const originalLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === '@opencode/plugin') {
    return { defineWindow: (fn) => { defineWindowFn = fn; return { __fn: fn }; } };
  }
  if (request === '@opencode/ui') return uiStub;
  return originalLoad.apply(this, arguments);
};

let pluginExport;
try {
  delete require.cache[require.resolve('../gui/init.js')];
  pluginExport = require('../gui/init.js');
} finally {
  Module._load = originalLoad;
}

test('init registers header slot, panel, command and setting', () => {
  assert.equal(typeof defineWindowFn, 'function');

  const services = {
    Server: { OnEvent: (prefix, opts) => ({ Connect: (cb) => eventHandlers.push({ prefix, opts, cb }) }) },
    Sessions: {
      Routed: () => ({ id: 's1' }),
      RoutedChanged: { Connect: () => {} },
    },
    Layout: { TogglePanel: () => {} },
    Store: {
      // Records what the plugin writes, so a test can prove the persistence
      // wiring in both directions (seed at startup, write-back on each step).
      saved: {},
      Value(name, def) {
        const self = this;
        return {
          Get: () => (name in self.saved ? self.saved[name] : def),
          Set: (value) => { self.saved[name] = JSON.parse(JSON.stringify(value)); },
        };
      },
    },
  };
  const ctx = {
    CreateSignal: () => ({ Fire: () => {}, Version: () => 0 }),
    GetService: (name) => services[name],
    AddSlot: (spec) => contributions.push(['slot', spec]),
    AddPanel: (spec) => contributions.push(['panel', spec]),
    AddCommand: (spec) => contributions.push(['command', spec]),
    AddSetting: (spec) => contributions.push(['setting', spec]),
  };
  defineWindowFn(ctx);

  const kinds = contributions.map(([k]) => k).sort();
  assert.deepEqual(kinds, ['command', 'panel', 'setting', 'setting', 'setting', 'slot']);
  assert.deepEqual(
    eventHandlers.map((h) => h.prefix).sort(),
    [
      'session.created',
      'session.reasoning.delta',
      'session.step.ended',
      'session.step.failed',
      'session.step.first-token',
      'session.step.started',
      'session.text.delta',
    ],
  );

  // Host rejects a sequence here (SettingSpec.keywords is a string).
  const settings = contributions.filter(([k]) => k === 'setting').map(([, s]) => s);
  assert.deepEqual(settings.map((s) => s.id), [
    'show-titlebar',
    'show-subagent-steps',
    'reset-counters',
  ]);
  for (const spec of settings) {
    assert.equal(typeof spec.keywords, 'string', spec.id + ': keywords must be a string');
  }

  // Titlebar items render icon-only in the host, so the rate lives in a
  // session.header slot with real text, before the usage numbers.
  const slot = contributions.find(([k]) => k === 'slot')[1];
  assert.equal(slot.at, 'session.header');
  const view = { Memo: (_k, _v, build) => build(), Handler: (cb) => cb };
  assert.equal(slot.render(view, { sessionId: 's1' }).props.text, '⚡ — tok/s', 'idle: placeholder pill');

  // Panel renders without throwing, and keeps one skeleton in every state:
  // sections that appear or grow mid-session used to push the rows below them
  // down twice per step (headline block and key/value rows changed shape).
  const panel = contributions.find(([k]) => k === 'panel')[1];
  const renderPanel = () => panel.render(view, { sessionId: 's1' });

  const idleTree = renderPanel();
  assert.equal(idleTree.__node, 'col', 'panel renders while nothing ran yet');

  // Simulate a step: started -> first token -> streamed text.
  const fire = (type, data) => {
    const h = eventHandlers.find((x) => x.prefix === type);
    assert.ok(h, 'no handler for ' + type);
    h.cb({ type, data });
  };
  fire('session.step.started', {
    sessionID: 's1', assistantMessageID: 'm1',
    model: { id: 'claude-sonnet', providerID: 'anthropic' }, started: Date.now(),
  });
  fire('session.step.first-token', { sessionID: 's1', assistantMessageID: 'm1' });
  fire('session.text.delta', { sessionID: 's1', assistantMessageID: 'm1', ordinal: 0, delta: 'hello world' });

  const live = slot.render(view, { sessionId: 's1' });
  assert.ok(live, 'pill appears while generating');
  assert.match(live.props.text, /tok\/s/);
  const liveTree = renderPanel();

  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5); // a real step takes > 0 ms
  fire('session.step.ended', {
    sessionID: 's1', assistantMessageID: 'm1', finish: 'stop', cost: 0,
    tokens: { input: 10, output: 90, reasoning: 10, cache: { read: 0, write: 0 } },
  });
  const last = slot.render(view, { sessionId: 's1' });
  assert.ok(last, 'last step stays visible briefly');
  assert.match(last.props.text, /^\S+ \d+ tok\/s$/);
  const endedTree = renderPanel();

  const trees = [idleTree, liveTree, endedTree];
  for (const tree of trees) {
    // title, headline, key/value rows, By model, Busiest sessions,
    // Finished steps, History.
    assert.equal(tree.children.length, 7, 'panel section count is fixed');
    assert.equal(tree.children[2].children.length, 11, 'the same ten rows plus their legend in every state');
    assert.ok(texts(tree.children[tree.children.length - 1])[0].startsWith('History'),
      'History is the bottom section, so its sparkline cannot move anything');
  }
  assert.equal(new Set(trees.map((t) => t.children.length)).size, 1);
  assert.equal(sectionRows(endedTree, 'By model').length, 3, 'By model always shows its slots');
  assert.equal(sectionRows(endedTree, 'Busiest sessions').length, 3, 'the busiest list always shows its slots');
  assert.equal(sectionRows(endedTree, 'Finished steps').length, 8, 'step list always shows its slots');
  assert.equal(sectionRows(idleTree, 'Finished steps').length, 8, 'empty slots before the first step');
  assert.ok(texts(endedTree).some((t) => t.includes('claude-sonnet')), 'the step row names its model');

  // Day totals are the one number the plugin keeps, so both directions of that
  // wiring are part of the contract: seed at startup, write back per step.
  const savedDays = services.Store.saved['daily-totals'];
  assert.ok(savedDays, 'a finished step must reach the daily store');
  const dates = Object.keys(savedDays);
  assert.equal(dates.length, 1, 'one day bucket');
  assert.equal(savedDays[dates[0]].steps, 1);
  assert.equal(savedDays[dates[0]].tokens, 100, '90 text + 10 reasoning');

  // Reset lives in Settings: the documented slash command takes no arguments.
  const resetButton = settings[2].render(view);
  assert.equal(resetButton.__node, 'button');
  resetButton.props.onPress();
  assert.deepEqual(services.Store.saved['daily-totals'], {}, 'reset clears the persisted day');
  assert.ok(!texts(renderPanel()).some((t) => t.includes('claude-sonnet')), 'reset clears the step list');
});

// Collects every text node value in a rendered subtree.
function texts(node, out = []) {
  if (!node) return out;
  if (typeof node.props === 'string') out.push(node.props);
  else if (node.props && typeof node.props.text === 'string') out.push(node.props.text);
  if (Array.isArray(node.children)) {
    for (const child of node.children) texts(child, out);
  }
  return out;
}

// Rows of a titled panel section, matched by its heading text.
function sectionRows(tree, title) {
  const section = tree.children.find((node) => texts(node)[0].startsWith(title));
  assert.ok(section, 'no ' + title + ' section');
  const rows = section.children.find((node) => node.__node === 'col');
  assert.ok(rows, 'no rows in ' + title);
  return rows.children;
}
