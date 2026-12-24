'use strict';

// TokMeter (variant D): a session-header pill with the live tokens-per-second
// rate, and a side panel with TTFT, the current step and step history.
// No privileged capabilities: only Server.OnEvent (read) and local UI.

const plugin = require('@opencode/plugin');
const ui = require('@opencode/ui');
const { createTracker, formatClock, formatTokens } = require('./speed.js');

module.exports = plugin.defineWindow((ctx) => {
  const Server = ctx.GetService('Server');
  const Sessions = ctx.GetService('Sessions');
  const Layout = ctx.GetService('Layout');
  const Store = ctx.GetService('Store');

  const showTitlebar = Store.Value('show-titlebar', true);
  const changed = ctx.CreateSignal();
  const tracker = createTracker();
  let lastFire = 0;
  let lastEventType = null;
  let eventCount = 0;
  let lastDebugWrite = 0;

  // Diagnostic dump: lets the plugin's state be inspected from disk
  // without a GUI console. Throttled to once per second.
  function debugWrite(info) {
    const now = Date.now();
    if (now - lastDebugWrite < 1000) return;
    lastDebugWrite = now;
    const App = ctx.GetService('App');
    if (!App || typeof App.WriteDataFileAsync !== 'function' || typeof task === 'undefined') return;
    task.spawn(async () => {
      try {
        await App.WriteDataFileAsync(
          'debug.json',
          JSON.stringify({ at: now, lastEventType, eventCount, ...info }, null, 2),
        );
      } catch (err) {
        // Diagnostics must never break the plugin.
      }
    });
  }

  // Delta events can arrive many times a second; coalesce redraws.
  function fire(force) {
    const now = Date.now();
    if (!force && now - lastFire < 200) return;
    lastFire = now;
    changed.Fire();
  }

  // One subscription per exact event type (as in the docs example):
  // a 'session.' prefix subscription delivered nothing in practice.
  const handlers = {
    'session.created': (event) => { tracker.onSessionCreated(event); fire(true); },
    'session.step.started': (event) => { tracker.onStepStarted(event); fire(true); },
    'session.step.first-token': (event) => { tracker.onFirstToken(event); fire(true); },
    'session.text.delta': (event) => { tracker.onDelta(event); fire(false); },
    'session.reasoning.delta': (event) => { tracker.onDelta(event); fire(false); },
    'session.step.ended': (event) => { tracker.onStepEnded(event); fire(true); },
    'session.step.failed': (event) => { tracker.onStepFailed(event); fire(true); },
  };
  // Events can be delivered twice (e.g. after a re-subscribe); drop
  // repeats by event id when the host provides one.
  const seenEventIds = new Set();
  for (const [type, handler] of Object.entries(handlers)) {
    Server.OnEvent(type, { allServers: true }).Connect((event) => {
      if (event && event.id) {
        if (seenEventIds.has(event.id)) return;
        seenEventIds.add(event.id);
        if (seenEventIds.size > 1000) seenEventIds.clear();
      }
      lastEventType = event && event.type;
      eventCount += 1;
      const data = event && event.data;
      if (!data || !data.sessionID) return;
      handler(event);
    });
  }

  Sessions.RoutedChanged.Connect(() => changed.Fire());

  // AddTitlebarItem renders only an icon (default: download arrow), never
  // the label, so the rate goes into a slot with real text. The
  // session.header slot sits at the end of the session header, just
  // before the usage numbers.
  function computeSpeed(sessionID) {
    if (!showTitlebar.Get()) return null;
    if (!sessionID) {
      return {
        label: '⚡ no session',
        title: 'TokMeter: no session in header slot',
        debug: { sessionID: null, cur: null },
      };
    }
    const cur = tracker.current(sessionID);
    if (cur) {
      if (cur.tokPerSec !== null) {
        return {
          label: '⚡ ' + Math.round(cur.tokPerSec) + ' tok/s',
          title: 'TokMeter: tokens per second (live estimate) — click for details',
          debug: { sessionID, cur },
        };
      }
      return {
        label: '⚡ … tok/s',
        title: 'TokMeter: waiting for the first token',
        loading: true,
        debug: { sessionID, cur },
      };
    }
    // Keep the last finished step visible briefly, then go idle.
    const last = tracker.last(sessionID);
    if (last && last.tokPerSec !== null && Date.now() - last.at < 10000) {
      return {
        label: '⚡ ' + Math.round(last.tokPerSec) + ' tok/s',
        title: 'TokMeter: last step — click for details',
        debug: { sessionID, cur: null, last },
      };
    }
    return {
      label: '⚡ — tok/s',
      title: 'TokMeter: idle (session ' + sessionID + ') — click for details',
      debug: { sessionID, cur: null, last },
    };
  }

  ctx.AddSlot({
    id: 'speed',
    at: 'session.header',
    render: (view, props) => {
      const routed = Sessions.Routed();
      const sessionID = props.sessionId || (routed && routed.id);
      const speed = computeSpeed(sessionID);
      debugWrite({ showTitlebarEnabled: showTitlebar.Get(), returned: speed, ...(speed ? speed.debug : {}) });
      if (!speed) return null;
      return view.Memo('tokmeter-header', (sessionID || '') + ':' + changed.Version(), () =>
        ui.button({
          text: speed.label,
          size: 'small',
          loading: !!speed.loading,
          onPress: view.Handler(() => Layout.TogglePanel('main')),
        }),
      );
    },
  });

  function kvRow(label, value) {
    return ui.row({ w: 'full', justify: 'between', gap: 12 }, [
      ui.text(label, { color: 'text-weak' }),
      ui.text(value, { weight: 'semibold', mono: true }),
    ]);
  }

  function renderPanel(view, props) {
    const now = Date.now();
    const cur = tracker.current(props.sessionId, now);
    const last = tracker.last(props.sessionId);
    const hist = tracker.history(props.sessionId).filter((h) => h.tokPerSec !== null);
    const avg = tracker.sessionAverage(props.sessionId);

    return view.Memo('tokmeter-panel', props.sessionId + ':' + changed.Version(), () => {
      const children = [
        ui.text('Model speed', { size: 16, weight: 'semibold' }),
      ];

      if (cur && cur.tokPerSec !== null) {
        // The note lives in a tooltip on the number, not in flow, so it
        // never pushes the rows below it when it appears or disappears.
        children.push(
          ui.tooltip(
            {},
            [
              ui.row({ gap: 8, align: 'center' }, [
                ui.text(Math.round(cur.tokPerSec), { size: 40, weight: 'bold', mono: true }),
                ui.col({ gap: 2 }, [
                  ui.text('tok/s', { size: 16, weight: 'semibold' }),
                  ui.badge({ text: 'live', variant: 'accent' }),
                ]),
              ]),
              ui.text('Live estimate from streamed text; exact value lands when the step ends.', {
                size: 12,
                color: 'text-weak',
              }),
            ],
          ),
        );
      } else if (cur) {
        children.push(
          ui.text('Waiting for the first token…', { size: 16, weight: 'semibold' }),
          ui.text('The step started; no streamed text yet.', { size: 12, color: 'text-weak' }),
        );
      } else if (last && last.tokPerSec !== null) {
        children.push(
          ui.row({ gap: 8, align: 'center' }, [
            ui.text(Math.round(last.tokPerSec), { size: 40, weight: 'bold', mono: true }),
            ui.col({ gap: 2 }, [
              ui.text('tok/s', { size: 16, weight: 'semibold' }),
              ui.badge({ text: 'last step', variant: 'neutral' }),
            ]),
          ]),
        );
      } else {
        children.push(ui.text('No generation yet in this session.', { color: 'text-weak' }));
      }

      if (cur || last) {
        const step = cur || last;
        const rows = [];
        if (step.model) rows.push(kvRow('Model', step.model));
        if (step.ttftMs !== null && step.ttftMs !== undefined) {
          rows.push(kvRow('TTFT', (step.ttftMs / 1000).toFixed(2) + ' s'));
        }
        if (cur) {
          rows.push(kvRow('Elapsed', (cur.elapsedMs / 1000).toFixed(1) + ' s'));
          rows.push(kvRow('Streamed chars', String(cur.chars)));
          rows.push(kvRow('Estimated tokens', String(Math.round(cur.chars / tracker.charsPerToken))));
        } else {
          rows.push(kvRow('Tokens (output + reasoning)', String(last.tokens)));
          rows.push(kvRow('Generation time', (last.durationMs / 1000).toFixed(2) + ' s'));
        }
        if (avg !== null) rows.push(kvRow('Session average', Math.round(avg) + ' tok/s'));
        children.push(ui.col({ w: 'full', gap: 4 }, rows));
      }

      // Per-model split for this session and its subagent sessions: shows how
      // much of the run each model actually did, not just the last step.
      const byModel = tracker.byModel(props.sessionId).filter((r) => r.tokens > 0);
      if (byModel.length > 0) {
        children.push(
          ui.text('By model', { size: 13, weight: 'semibold' }),
          ui.col(
            { w: 'full', gap: 2 },
            byModel.map((r) =>
              kvRow(
                r.model + (r.agents.length ? ' · ' + r.agents.join(',') : ''),
                (r.tokPerSec !== null ? Math.round(r.tokPerSec) + ' tok/s · ' : '') +
                  formatTokens(r.tokens) + ' out · ' +
                  formatTokens(r.input) +
                  (r.cacheRead > 0 ? ' in (' + formatTokens(r.cacheRead) + ' cache)' : ' in') +
                  ' · ' + r.steps + ' steps' +
                  (r.subagentSteps ? ' (' + r.subagentSteps + ' in subagents)' : '') +
                  ' · ' + Math.round(r.sharePct) + '%',
              ),
            ),
          ),
        );
      }

      if (hist.length > 1) {
        children.push(
          ui.text('History', { size: 13, weight: 'semibold' }),
          ui.chart({
            kind: 'sparkline',
            w: 'full',
            height: 36,
            series: [{ name: 'tok/s', values: hist.map((h) => h.tokPerSec) }],
          }),
        );
      }

      if (hist.length > 0) {
        children.push(
          ui.text('Finished steps', { size: 13, weight: 'semibold' }),
          ui.col(
            { w: 'full', gap: 2 },
            hist
              .slice(-8)
              .reverse()
              .map((h) =>
                kvRow(
                  '#' + (hist.indexOf(h) + 1) + ' · ' + formatClock(h.at) +
                    (h.model ? ' · ' + h.model : ''),
                  Math.round(h.tokPerSec) + ' tok/s · ' + h.tokens + ' tokens' +
                    (h.ttftMs !== null ? ' · TTFT ' + (h.ttftMs / 1000).toFixed(1) + 's' : ''),
                ),
              ),
          ),
        );
      }

      return ui.col({ w: 'full', pad: 16, gap: 12, fill: 'bg-base' }, children);
    });
  }

  ctx.AddPanel({
    id: 'main',
    title: 'TokMeter',
    description: 'Live tokens per second for the current session',
    render: renderPanel,
  });

  ctx.AddCommand({
    id: 'toggle',
    title: 'TokMeter: Toggle speed panel',
    slash: { name: 'tokmeter' },
    run: () => Layout.TogglePanel('main'),
  });

  ctx.AddSetting({
    id: 'show-titlebar',
    title: 'Show speed in session header',
    description: 'Show the live tokens-per-second pill in the session header, before the usage numbers.',
    keywords: 'tok/s speed tokens',
    render: (view) =>
      ui.switch({
        checked: showTitlebar.Get(),
        onChange: view.Handler((ev) => {
          showTitlebar.Set(!!ev.checked);
          changed.Fire();
        }),
      }),
  });
});
