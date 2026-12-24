// TokMeter TUI half: a footer status pill with the live tokens-per-second
// rate plus a /tokmeter session panel (TTFT, session average, finished
// steps). Tracking logic lives in tui/speed.mjs (native-ESM twin of
// gui/speed.js, kept in parity by test/tui-speed.parity.test.js); this
// file only wires it to server events and OpenTUI slots.
import { Plugin } from "@opencode/plugin/tui";
import { Show } from "solid-js";
import { createTracker, formatClock, formatTokens } from "./speed.mjs";

const PANEL_NAME = "tokmeter.stats";

export default Plugin.define({
  id: "tokmeter.cli",
  setup(context) {
    const tracker = createTracker();
    let lastFire = 0;

    // Delta events arrive many times a second; coalesce redraws.
    function fire(force) {
      const now = Date.now();
      if (!force && now - lastFire < 200) return;
      lastFire = now;
      // The host only re-invokes slot renders on prop changes, not on
      // plugin signals, so refresh the pill and panel by re-registering.
      if (offPill) {
        offPill();
        offPill = registerPill();
      }
      if (offPanel) {
        offPanel();
        offPanel = registerPanel();
      }
    }

    const handlers = {
      "session.created": (event) => { tracker.onSessionCreated(event); fire(true); },
      "session.step.started": (event) => { tracker.onStepStarted(event); fire(true); },
      "session.step.first-token": (event) => { tracker.onFirstToken(event); fire(true); },
      "session.text.delta": (event) => { tracker.onDelta(event); fire(false); },
      "session.reasoning.delta": (event) => { tracker.onDelta(event); fire(false); },
      "session.step.ended": (event) => { tracker.onStepEnded(event); fire(true); },
      "session.step.failed": (event) => { tracker.onStepFailed(event); fire(true); },
    };
    const seen = new Set();
    const offs = Object.entries(handlers).map(([type, fn]) =>
      context.data.on(type, (event) => {
        // The server replays durable events on subscribe, so each event
        // can arrive twice; drop repeats by id.
        if (event && event.id) {
          if (seen.has(event.id)) return;
          seen.add(event.id);
          if (seen.size > 1000) seen.clear();
        }
        if (!event || !event.data || !event.data.sessionID) return;
        fn(event);
      }),
    );

    const [settings, updateSettings] = context.storage.store("settings", {
      initial: { show: true },
    });

    function labelFor(sessionID) {
      if (!settings.show || !sessionID) return null;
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
      const sid = props.sessionID ?? props.sessionId;
      return <text fg={context.theme.text.base}>{labelFor(sid) ?? ""}</text>;
    }

    function PanelBody(props) {
      // Esc closes the panel while it is open (the layer is disposed with it).
      context.keymap.layer(() => ({
        commands: [
          {
            id: "tokmeter.cli.panel.close",
            title: "Close TokMeter panel",
            bind: "escape",
            run: () => props.panel.close(),
          },
        ],
      }));
      return (
        <box flexDirection="column" paddingLeft={1} paddingRight={1}>
          <box flexDirection="row" justifyContent="space-between">
            <text fg={context.theme.text.base}>⚡ TokMeter</text>
            <text fg={context.theme.text.base} onMouseDown={() => props.panel.close()}>×</text>
          </box>
          <text fg={context.theme.text.base}>{buildPanelRows(props.sessionID).join("\n")}</text>
        </box>
      );
    }

    function buildPanelRows(sessionID) {
      const rows = [];
      const cur = sessionID ? tracker.current(sessionID) : null;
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
      if (sessionID) {
        const avg = tracker.sessionAverage(sessionID);
        if (avg !== null) rows.push("Session average: " + Math.round(avg) + " tok/s");
        const byModel = tracker.byModel(sessionID).filter((r) => r.tokens > 0);
        if (byModel.length > 0) {
          rows.push("");
          rows.push("By model (this session + subagents):");
          for (const r of byModel) {
            rows.push(
              "  " + r.model + (r.agents.length ? " [" + r.agents.join(",") + "]" : "") +
                (r.tokPerSec !== null ? "  " + Math.round(r.tokPerSec) + " tok/s" : "") +
                "  " + formatTokens(r.tokens) + " out" +
                "  " + formatTokens(r.input) + " in" +
                (r.cacheRead > 0 ? " (" + formatTokens(r.cacheRead) + " cache)" : "") +
                "  " + r.steps + " steps" +
                (r.subagentSteps ? " (" + r.subagentSteps + " sub)" : "") +
                "  " + Math.round(r.sharePct) + "%",
            );
          }
        }
        const hist = tracker.history(sessionID);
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
      return rows;
    }

    function registerPill() {
      return context.ui.slot({
        append: "prompt.footer.status",
        render: (props) => <Pill sessionID={props?.sessionID ?? props?.sessionId} />,
      });
    }
    let offPill = registerPill();

    function registerPanel() {
      return context.ui.slot({
        append: "session.panel",
        render: (panel) => (
          <Show when={panel.name === PANEL_NAME}>
            <PanelBody sessionID={panel.sessionID} panel={panel} />
          </Show>
        ),
      });
    }
    let offPanel = registerPanel();

    context.keymap.layer(() => ({
      mode: "global",
      priority: 10,
      commands: [
        {
          id: "tokmeter.cli.panel",
          title: "Toggle TokMeter panel",
          group: "TokMeter",
          palette: true,
          slash: { name: "tokmeter" },
          run: () => {
            const current = context.ui.panel.current();
            if (current && current.name === PANEL_NAME) {
              context.ui.panel.close();
            } else {
              context.ui.panel.open(PANEL_NAME);
            }
          },
        },
        {
          id: "tokmeter.cli.toggle",
          title: "Toggle footer speed pill",
          group: "TokMeter",
          palette: true,
          run: () => updateSettings((draft) => { draft.show = !draft.show; }),
        },
      ],
      bindings: ["tokmeter.cli.panel", "tokmeter.cli.toggle"],
    }));

    return () => {
      for (const off of offs) off();
      offPill();
      offPanel();
    };
  },
});
