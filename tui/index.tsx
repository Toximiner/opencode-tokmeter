// TokMeter TUI half: a footer status pill with the live tokens-per-second
// rate plus a /tokmeter session panel (TTFT, session average, finished
// steps). Tracking logic lives in tui/speed.mjs (native-ESM twin of
// gui/speed.js, kept in parity by test/tui-speed.parity.test.js); this
// file only wires it to server events and OpenTUI slots.
import { Plugin } from "@opencode/plugin/tui";
import { Show } from "solid-js";
import {
  createTracker,
  formatClock,
  formatTokens,
  formatStepCells,
  formatModelCells,
  formatContextCells,
  formatDelegationCells,
  formatDailyCells,
  formatSessionCells,
  shortSession,
  shortModel,
} from "./speed.mjs";

const PANEL_NAME = "tokmeter.stats";
// The panel prints a fixed number of rows (see buildPanelRows): a list that
// grows mid-session would shift everything under it in a terminal viewport.
const MODEL_SLOTS = 3;
const STEP_SLOTS = 8;
const KV_LABEL = 16;
const KV_VALUE = 15;
const AGENT_WIDTH = 8;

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
      "session.step.ended": (event) => {
        // Day totals are the one number a restart should not lose, so they are
        // written to plugin storage on every finished step. The payload is a
        // few lines per day and the tracker caps how many days it keeps.
        if (tracker.onStepEnded(event)) {
          updateSettings((draft) => {
            draft.daily = tracker.dailyTotals();
          });
        }
        fire(true);
      },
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
      // `daily` lives inside the settings store rather than a store of its own:
      // the TUI storage API is only documented for a named store per plugin,
      // and one key is enough for a few lines per day.
      initial: { show: true, substeps: true, daily: {} },
    });
    tracker.seedDaily(settings.daily || {});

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

    function kvLine(label, value) {
      return "  " + label.padEnd(KV_LABEL) + String(value).padStart(KV_VALUE);
    }

    // Fixed row count: the headline, six key/value rows, the per-model split
    // and the step list always print the same number of lines, filled with '·'
    // where there is no data yet, so nothing shifts as a session progresses.
    function buildPanelRows(sessionID) {
      const rows = [];
      const family = settings.substeps !== false;
      const cur = sessionID ? tracker.current(sessionID) : null;
      const last = sessionID ? tracker.last(sessionID) : null;
      const hist = tracker.history(sessionID, { family }).filter((h) => h.tokPerSec !== null);
      const avg = tracker.sessionAverage(sessionID, { family });

      const speed = cur
        ? cur.tokPerSec !== null
          ? Math.round(cur.tokPerSec)
          : null
        : last && last.tokPerSec !== null
          ? Math.round(last.tokPerSec)
          : null;
      const badge = cur
        ? cur.tokPerSec !== null
          ? "live (estimate from streamed text)"
          : "waiting for the first token"
        : speed !== null
          ? "last step"
          : "idle";
      rows.push("  " + (speed === null ? "—" : String(speed)).padStart(5) + " tok/s  " + badge);

      const step = cur || last;
      const seconds = (ms) => (ms / 1000).toFixed(2) + " s";
      rows.push(kvLine("Model", shortModel((step && step.model) || "", 22) || "—"));
      rows.push(
        kvLine(
          "TTFT",
          step && step.ttftMs !== null && step.ttftMs !== undefined ? seconds(step.ttftMs) : "—",
        ),
      );
      rows.push(
        kvLine(
          cur ? "Elapsed" : "Generation time",
          cur ? seconds(cur.elapsedMs) : last ? seconds(last.durationMs) : "—",
        ),
      );
      rows.push(
        kvLine(
          "Generated tokens",
          cur
            ? "~" + formatTokens(Math.round(cur.chars / tracker.charsPerToken))
            : last
              ? formatTokens(last.tokens)
              : "—",
        ),
      );
      rows.push(
        kvLine("Reasoning tokens", last ? formatTokens(last.reasoning) : "—"),
      );
      rows.push(
        kvLine("Streamed chars", cur ? formatTokens(cur.chars) : last ? formatTokens(last.chars) : "—"),
      );
      rows.push(kvLine("Context carried", formatContextCells(last)));
      rows.push(kvLine("Session average", avg === null ? "—" : Math.round(avg) + " tok/s"));
      rows.push(kvLine("Delegated", formatDelegationCells(tracker.delegation(sessionID))));
      rows.push(kvLine("Today (all)", formatDailyCells(tracker.today())));
      rows.push(
        "  Generated = text + reasoning · reasoning is exact from the last finished step · Context = input + cache handed to the model, ! at 300k or more",
      );

      rows.push("");
      rows.push(
        "  By model · tok/s · gen · reas · in/cache · steps/sub · share · ! = heaviest context ≥300k",
      );
      const byModel = tracker.byModel(sessionID).filter((r) => r.tokens > 0);
      for (let i = 0; i < Math.max(MODEL_SLOTS, byModel.length); i += 1) {
        const r = byModel[i];
        rows.push(
          r
            ? "  " +
                shortModel(r.model, 12).padEnd(12) +
                " " +
                (r.agents.join(",") || "—").slice(0, AGENT_WIDTH).padEnd(AGENT_WIDTH) +
                " " +
                formatModelCells(r)
            : "  ·",
        );
      }

      const busiest = tracker.topSessions(MODEL_SLOTS);
      rows.push("");
      rows.push("  Busiest sessions · this run");
      rows.push("  gen · steps · share of this run");
      for (let i = 0; i < MODEL_SLOTS; i += 1) {
        const r = busiest[i];
        rows.push(
          r
            ? "  " +
                shortSession(r.sessionID).padEnd(8) +
                " " +
                (r.agent || "—").slice(0, AGENT_WIDTH).padEnd(AGENT_WIDTH) +
                " " +
                shortModel(r.model, 12).padEnd(12) +
                " " +
                formatSessionCells(r)
            : "  ·",
        );
      }

      rows.push("");
      rows.push("  Finished steps" + (family ? " (incl. subagents)" : ""));
      rows.push("  TTFT in seconds · * marks a step from a subagent session");
      const recent = hist.slice(-STEP_SLOTS).reverse();
      for (let i = 0; i < STEP_SLOTS; i += 1) {
        const h = recent[i];
        rows.push(
          h
            ? "  #" +
                String(h.seq).padStart(3) +
                " " +
                formatClock(h.at) +
                " " +
                shortModel(h.model, 12).padEnd(12) +
                " " +
                (h.agent || "—").slice(0, AGENT_WIDTH).padEnd(AGENT_WIDTH) +
                " " +
                formatStepCells(h) +
                (h.sessionID === sessionID ? "" : " *")
            : "  ·",
        );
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
        {
          id: "tokmeter.cli.substeps",
          title: "Toggle subagent steps in the TokMeter panel",
          group: "TokMeter",
          palette: true,
          run: () => updateSettings((draft) => { draft.substeps = draft.substeps === false; }),
        },
        {
          id: "tokmeter.cli.reset",
          title: "Reset TokMeter counters",
          group: "TokMeter",
          palette: true,
          run: () => {
            tracker.resetAll();
            updateSettings((draft) => {
              draft.daily = {};
            });
          },
        },
      ],
      bindings: [
        "tokmeter.cli.panel",
        "tokmeter.cli.toggle",
        "tokmeter.cli.substeps",
        "tokmeter.cli.reset",
      ],
    }));

    return () => {
      for (const off of offs) off();
      offPill();
      offPanel();
    };
  },
});
