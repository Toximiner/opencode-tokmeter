// TokMeter TUI half: a footer status pill with the live tokens-per-second
// rate plus a /tokmeter session panel (TTFT, session average, finished
// steps). All tracking logic lives in gui/speed.js (pure, host-free); this
// file only wires it to server events and OpenTUI slots.
import { Plugin } from "@opencode/plugin/tui";
import { For, Show, createSignal } from "solid-js";
import { createTracker, formatClock } from "../gui/speed.js";

const PANEL_NAME = "tokmeter.stats";

export default Plugin.define({
  id: "tokmeter.cli",
  setup(context) {
    const tracker = createTracker();
    const [tick, bump] = createSignal(0);
    let lastFire = 0;

    // Delta events arrive many times a second; coalesce redraws.
    function fire(force) {
      const now = Date.now();
      if (!force && now - lastFire < 200) return;
      lastFire = now;
      bump((n) => n + 1);
    }

    const handlers = {
      "session.step.started": (event) => { tracker.onStepStarted(event); fire(true); },
      "session.step.first-token": (event) => { tracker.onFirstToken(event); fire(true); },
      "session.text.delta": (event) => { tracker.onDelta(event); fire(false); },
      "session.reasoning.delta": (event) => { tracker.onDelta(event); fire(false); },
      "session.step.ended": (event) => { tracker.onStepEnded(event); fire(true); },
      "session.step.failed": (event) => { tracker.onStepFailed(event); fire(true); },
    };
    const offs = Object.entries(handlers).map(([type, fn]) =>
      context.data.on(type, (event) => {
        if (!event || !event.data || !event.data.sessionID) return;
        fn(event);
      }),
    );

    const [settings, updateSettings] = context.storage.store("settings", {
      initial: { show: true },
    });

    function labelFor(sessionID) {
      if (!settings().show || !sessionID) return null;
      const cur = tracker.current(sessionID);
      if (cur) {
        return cur.tokPerSec !== null
          ? "⚡ " + Math.round(cur.tokPerSec) + " tok/s"
          : "⚡ … tok/s";
      }
      const last = tracker.last(sessionID);
      if (last && last.tokPerSec !== null && Date.now() - last.at < 10000) {
        return "⚡ " + Math.round(last.tokPerSec) + " tok/s";
      }
      return "⚡ — tok/s";
    }

    function Pill(props) {
      tick(); // re-render on tracker updates
      const label = () => labelFor(props.sessionID);
      return (
        <Show when={label()}>
          <text fg={context.theme.text.base}>{label()}</text>
        </Show>
      );
    }

    function PanelBody(props) {
      tick(); // re-render on tracker updates
      const rows = [];
      const cur = props.sessionID ? tracker.current(props.sessionID) : null;
      if (cur) {
        rows.push(
          cur.tokPerSec !== null
            ? "Live: " + Math.round(cur.tokPerSec) + " tok/s (estimate from streamed text)"
            : "Waiting for the first token...",
        );
        if (cur.ttftMs !== null) rows.push("TTFT: " + (cur.ttftMs / 1000).toFixed(2) + " s");
        if (cur.model) rows.push("Model: " + cur.model);
      } else {
        rows.push("Idle — no step is generating.");
      }
      if (props.sessionID) {
        const avg = tracker.sessionAverage(props.sessionID);
        if (avg !== null) rows.push("Session average: " + Math.round(avg) + " tok/s");
        const hist = tracker.history(props.sessionID);
        if (hist.length > 0) {
          rows.push("");
          rows.push("Finished steps:");
          for (const h of hist.slice(-10).reverse()) {
            rows.push(
              "#" + (hist.indexOf(h) + 1) +
                " " + formatClock(h.at) +
                (h.model ? " " + h.model : "") +
                " " + Math.round(h.tokPerSec) + " tok/s" +
                " " + h.tokens + " tokens" +
                (h.ttftMs !== null ? " TTFT " + (h.ttftMs / 1000).toFixed(1) + "s" : ""),
            );
          }
        }
      }
      return (
        <box paddingLeft={1} paddingRight={1}>
          <For each={rows}>
            {(line) => <text fg={context.theme.text.base}>{line}</text>}
          </For>
        </box>
      );
    }

    const offPill = context.ui.slot({
      append: "prompt.footer.status",
      render: (props) => <Pill sessionID={props?.sessionID ?? props?.sessionId} />,
    });

    const offPanel = context.ui.slot({
      append: "session.panel",
      render: (panel) => (
        <Show when={panel.name === PANEL_NAME}>
          <PanelBody sessionID={panel.sessionID} />
        </Show>
      ),
    });

    context.keymap.layer(() => ({
      mode: "global",
      priority: 10,
      commands: [
        {
          id: "tokmeter.cli.panel",
          title: "Show token speed and history",
          group: "TokMeter",
          palette: true,
          slash: { name: "tokmeter" },
          run: () => context.ui.panel.open(PANEL_NAME),
        },
        {
          id: "tokmeter.cli.toggle",
          title: "Toggle footer speed pill",
          group: "TokMeter",
          palette: true,
          run: () => updateSettings((draft) => { draft.show = !draft.show; }),
        },
      ],
    }));

    return () => {
      for (const off of offs) off();
      offPill();
      offPanel();
    };
  },
});
