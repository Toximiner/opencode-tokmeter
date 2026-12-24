'use strict';

// TokMeter (variant D): a session-header pill with the live tokens-per-second
// rate, and a side panel with TTFT, the current step and step history.
// No privileged capabilities: only Server.OnEvent (read) and local UI.

const plugin = require('@opencode/plugin');
const ui = require('@opencode/ui');
const {
  createTracker,
  formatClock,
  formatTokens,
  formatStepCells,
  formatModelCells,
  formatContextCells,
  formatDelegationCells,
  formatDailyCells,
  formatSessionCells,
  shortModel,
  shortSession,
} = require('./speed.js');

// The panel renders a fixed skeleton: these are the row slots that always
// exist, filled with placeholders while there is no data for them yet. Without
// them, every section that appears mid-session pushes the rows below it down.
const MODEL_SLOTS = 3;
const STEP_SLOTS = 8;

module.exports = plugin.defineWindow((ctx) => {
  const Server = ctx.GetService('Server');
  const Sessions = ctx.GetService('Sessions');
  const Layout = ctx.GetService('Layout');
  const Store = ctx.GetService('Store');

  const showTitlebar = Store.Value('show-titlebar', true);
  const showSubagentSteps = Store.Value('show-subagent-steps', true);
  const changed = ctx.CreateSignal();
  const tracker = createTracker();
  // Day totals are the plugin's only persisted numbers: seed them at startup
  // and write them back after every finished step, so 'what did today cost'
  // survives a host restart. Declared under [[stores]] in gui/plugin.toml.
  const dailyStore = Store.Value('daily-totals', {});
  tracker.seedDaily(dailyStore.Get());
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
    'session.step.ended': (event) => {
      // Persisted: the day totals are the one thing a restart should not lose.
      if (tracker.onStepEnded(event)) dailyStore.Set(tracker.dailyTotals());
      fire(true);
    },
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

  // A row that reserves its line box while there is nothing to show, so the
  // rows below it stay put when real data arrives.
  function slotRow() {
    return ui.row({ w: 'full', justify: 'between', gap: 12 }, [
      ui.text(' ', { size: 12, color: 'text-weak' }),
      ui.text(' ', { size: 12, weight: 'semibold', mono: true }),
    ]);
  }

  // Long values are clipped instead of wrapping: a wrapped row grows taller,
  // and height changes are exactly the jitter this panel is built to avoid.
  // The untruncated model id stays available in the TUI panel, in `/sessions`,
  // and in the step list of a subagent's own session.

  function renderPanel(view, props) {
    const now = Date.now();
    const family = showSubagentSteps.Get();
    const cur = tracker.current(props.sessionId, now);
    const last = tracker.last(props.sessionId);
    const hist = tracker.history(props.sessionId, { family }).filter((h) => h.tokPerSec !== null);
    const avg = tracker.sessionAverage(props.sessionId, { family });

    return view.Memo('tokmeter-panel', props.sessionId + ':' + changed.Version(), () => {
      const children = [
        ui.text('Model speed', { size: 16, weight: 'semibold' }),
      ];

      // One headline row in every state (live / waiting / last step / idle):
      // the old 'Waiting for the first token…' block was taller than the
      // number it replaced, so the whole panel jumped twice per step.
      const head = cur
        ? cur.tokPerSec !== null
          ? {
              value: String(Math.round(cur.tokPerSec)),
              badge: 'live',
              note: 'Live estimate from streamed text; exact value lands when the step ends.',
            }
          : {
              value: '—',
              badge: 'waiting',
              note: 'The step has started, no text streamed yet, so there is no rate to measure.',
            }
        : last && last.tokPerSec !== null
          ? {
              value: String(Math.round(last.tokPerSec)),
              badge: 'last step',
              note: 'Exact rate of the last finished step.',
            }
          : { value: '—', badge: 'idle', note: 'No generation yet in this session.' };

      children.push(
        ui.tooltip(
          {},
          [
            ui.row({ gap: 8, align: 'center' }, [
              ui.text(head.value, { size: 40, weight: 'bold', mono: true }),
              ui.col({ gap: 2 }, [
                ui.text('tok/s', { size: 16, weight: 'semibold' }),
                ui.badge({ text: head.badge, variant: cur ? 'accent' : 'neutral' }),
              ]),
            ]),
            ui.text(head.note, { size: 12, color: 'text-weak' }),
          ],
        ),
      );

      // Always the same nine rows, in the same order, with the same labels:
      // a live estimate is marked with '~' instead of renaming the row, and a
      // value that only exists once a step ends shows '—' rather than
      // disappearing.
      const step = cur || last;
      const delegated = tracker.delegation(props.sessionId);
      const todayRow = tracker.today();
      const fmtSeconds = (ms) => (ms / 1000).toFixed(2) + ' s';
      children.push(
        ui.col({ w: 'full', gap: 4 }, [
          kvRow('Model', shortModel((step && step.model) || '', 22) || '—'),
          kvRow(
            'TTFT',
            step && step.ttftMs !== null && step.ttftMs !== undefined
              ? fmtSeconds(step.ttftMs)
              : '—',
          ),
          kvRow(
            cur ? 'Elapsed' : 'Generation time',
            cur ? fmtSeconds(cur.elapsedMs) : last ? fmtSeconds(last.durationMs) : '—',
          ),
          kvRow(
            'Generated tokens',
            cur
              ? '~' + formatTokens(Math.round(cur.chars / tracker.charsPerToken))
              : last
                ? formatTokens(last.tokens)
                : '—',
          ),
          // Reasoning is only known once the step ends: streamed text does not
          // say which model part it came from.
          kvRow('Reasoning tokens', last ? formatTokens(last.reasoning) : '—'),
          kvRow(
            'Streamed chars',
            cur ? formatTokens(cur.chars) : last ? formatTokens(last.chars) : '—',
          ),
          kvRow('Context carried', formatContextCells(last)),
          kvRow('Session average', avg === null ? '—' : Math.round(avg) + ' tok/s'),
          kvRow('Delegated', formatDelegationCells(delegated)),
          kvRow('Today (all)', formatDailyCells(todayRow)),
          ui.text(
            'Generated = text + reasoning · reasoning is exact from the last finished step · Context = input + cache handed to the model, ! at 300k or more',
            { size: 11, color: 'text-weak' },
          ),
        ]),
      );

      // Per-model split for this session and its subagent sessions: how much of
      // the run each model actually did, not just the last step. The column
      // legend is a static row, so the rows themselves carry no unit guesses.
      const byModel = tracker.byModel(props.sessionId).filter((r) => r.tokens > 0);
      const modelRows = byModel.map((r) =>
        kvRow(
          shortModel(r.model, 18) + (r.agents.length ? ' · ' + r.agents.join(',') : ''),
          formatModelCells(r),
        ),
      );
      while (modelRows.length < MODEL_SLOTS) modelRows.push(slotRow());
      children.push(
        ui.col({ w: 'full', gap: 4 }, [
          ui.text('By model', { size: 13, weight: 'semibold' }),
          ui.text('tok/s · gen · reas · in/cache · steps/sub · share · ! = heaviest context ≥300k', {
            size: 11,
            color: 'text-weak',
          }),
          ui.col({ w: 'full', gap: 2 }, modelRows),
        ]),
      );

      // Which sessions spent the tokens during this run: the totals are kept
      // per session anyway, so a busy day can be read without opening /sessions.
      const busiestRows = tracker.topSessions(MODEL_SLOTS).map((r) =>
        kvRow(
          shortSession(r.sessionID) +
            (r.agent ? ' [' + r.agent + ']' : '') +
            ' ' +
            shortModel(r.model, 12),
          formatSessionCells(r),
        ),
      );
      while (busiestRows.length < MODEL_SLOTS) busiestRows.push(slotRow());
      children.push(
        ui.col({ w: 'full', gap: 4 }, [
          ui.text('Busiest sessions · this run', { size: 13, weight: 'semibold' }),
          ui.text('gen · steps · share of this run', { size: 11, color: 'text-weak' }),
          ui.col({ w: 'full', gap: 2 }, busiestRows),
        ]),
      );

      const recent = hist.slice(-STEP_SLOTS).reverse();
      const stepRows = [];
      for (let i = 0; i < STEP_SLOTS; i += 1) {
        const h = recent[i];
        stepRows.push(
          h
            ? kvRow(
                '#' + String(h.seq).padStart(3) + ' · ' + formatClock(h.at) + ' · ' +
                  shortModel(h.model, 12) + (h.agent ? ' [' + h.agent + ']' : '') +
                  (h.sessionID === props.sessionId ? '' : ' *'),
                formatStepCells(h),
              )
            : slotRow(),
        );
      }
      children.push(
        ui.col({ w: 'full', gap: 4 }, [
          ui.text('Finished steps' + (family ? ' (incl. subagents)' : ''), { size: 13, weight: 'semibold' }),
          ui.text('TTFT in seconds · * marks a step from a subagent session', { size: 11, color: 'text-weak' }),
          ui.col({ w: 'full', gap: 2 }, stepRows),
        ]),
      );

      // History stays the last section on purpose: its sparkline needs two
      // points, and as the bottom block its late arrival moves nothing.
      children.push(
        ui.col({ w: 'full', gap: 4 }, [
          ui.text('History', { size: 13, weight: 'semibold' }),
          hist.length > 1
            ? ui.chart({
                kind: 'sparkline',
                w: 'full',
                height: 36,
                series: [{ name: 'tok/s', values: hist.map((h) => h.tokPerSec) }],
              })
            : ui.text(
                hist.length === 1 ? 'One step so far — the sparkline needs two.' : 'No finished steps yet.',
                { size: 12, color: 'text-weak' },
              ),
        ]),
      );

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

  ctx.AddSetting({
    id: 'show-subagent-steps',
    title: 'Include subagent steps in the panel',
    description:
      'Mix the steps of delegated (subagent) sessions into the step list, sparkline and session average. ' +
      'Each row is tagged with its agent; turn this off to see only the steps this session ran itself.',
    keywords: 'subagent coder delegation model split history',
    render: (view) =>
      ui.switch({
        checked: showSubagentSteps.Get(),
        onChange: view.Handler((ev) => {
          showSubagentSteps.Set(!!ev.checked);
          changed.Fire();
        }),
      }),
  });

  // A reset belongs in Settings rather than as a slash command: the plugin's
  // slash API is documented for a bare `/name`, with no argument parsing.
  ctx.AddSetting({
    id: 'reset-counters',
    title: 'Reset TokMeter counters',
    description:
      'Forget the step history, the per-model split, the busiest-session list and the day totals, then count ' +
      'from zero. Settings stay as they are. Useful when the host was asleep across midnight.',
    keywords: 'reset counters day totals clear',
    render: (view) =>
      ui.button({
        text: 'Reset counters',
        onPress: view.Handler(() => {
          tracker.resetAll();
          dailyStore.Set({});
          changed.Fire();
        }),
      }),
  });
});
