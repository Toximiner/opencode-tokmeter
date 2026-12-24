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
    Store: { Value: (name, def) => ({ Get: () => def, Set: () => {} }) },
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
  assert.deepEqual(kinds, ['command', 'panel', 'setting', 'slot']);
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
  const setting = contributions.find(([k]) => k === 'setting')[1];
  assert.equal(typeof setting.keywords, 'string');

  // Titlebar items render icon-only in the host, so the rate lives in a
  // session.header slot with real text, before the usage numbers.
  const slot = contributions.find(([k]) => k === 'slot')[1];
  assert.equal(slot.at, 'session.header');
  const view = { Memo: (_k, _v, build) => build(), Handler: (cb) => cb };
  assert.equal(slot.render(view, { sessionId: 's1' }).props.text, '⚡ — tok/s', 'idle: placeholder pill');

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

  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5); // a real step takes > 0 ms
  fire('session.step.ended', {
    sessionID: 's1', assistantMessageID: 'm1', finish: 'stop', cost: 0,
    tokens: { input: 10, output: 90, reasoning: 10, cache: { read: 0, write: 0 } },
  });
  const last = slot.render(view, { sessionId: 's1' });
  assert.ok(last, 'last step stays visible briefly');
  assert.match(last.props.text, /^\S+ \d+ tok\/s$/);

  // Panel renders without throwing.
  const panel = contributions.find(([k]) => k === 'panel')[1];
  const tree = panel.render(view, { sessionId: 's1' });
  assert.equal(tree.__node, 'col');
});
