'use strict';

// Pure, host-free measurement logic for TokMeter.
//
// Events carry no token counts while streaming: `session.text.delta` /
// `session.reasoning.delta` only carry text, and `session.step.ended`
// carries the authoritative `tokens` at the end of a step. So the live
// rate is estimated from streamed characters (calibrated per model
// after each finished step, default ~4 chars/token), while finished
// steps report exact tokens / generation duration.

const WINDOW_MS = 2000;
const MIN_SPAN_MS = 250;
const DEFAULT_CHARS_PER_TOKEN = 4;
const MAX_HISTORY = 20;
// Session bookkeeping is a flat id -> parent map; cap it so a long-lived
// Desktop run cannot grow it without bound.
const MAX_SESSIONS = 2000;

function newAgg(key) {
  return {
    key,
    model: '',
    providerID: '',
    agents: new Set(),
    steps: 0,
    subagentSteps: 0,
    tokens: 0,
    reasoning: 0,
    input: 0,
    cacheRead: 0,
    // Heaviest context this model was handed in one step: what it costs to keep
    // it in the conversation, not what it produced.
    contextMax: 0,
    seconds: 0,
    ttftSumMs: 0,
    ttftCount: 0,
    lastAt: 0,
  };
}

function findActive(active, data) {
  if (!data || !data.sessionID) return undefined;
  const step = active.get(data.sessionID);
  if (!step || (data.assistantMessageID && step.assistantMessageID !== data.assistantMessageID)) {
    return undefined;
  }
  return step;
}

// Local wall-clock time, HH:MM:SS, for history rows.
function formatClock(atMs) {
  const d = new Date(atMs);
  const pad = (n) => String(n).padStart(2, '0');
  return pad(d.getHours()) + ':' + pad(d.getMinutes()) + ':' + pad(d.getSeconds());
}

// Compact token counts for the per-model split rows (12345 -> '12.3k').
function formatTokens(n) {
  if (!Number.isFinite(n) || n <= 0) return '0';
  if (n < 1000) return String(Math.round(n));
  if (n < 10000) return (n / 1000).toFixed(1) + 'k';
  if (n < 1000000) return Math.round(n / 1000) + 'k';
  return (n / 1000000).toFixed(1) + 'M';
}

// Model ids are long ('qwen3.8-flash-next-nvfp4') and the panel is narrow:
// clip them so a row never wraps, and the full id can stay in a tooltip.
function shortModel(name, max = 12) {
  const text = String(name || '');
  if (!text || text.length <= max) return text;
  return text.slice(0, Math.max(1, max - 1)) + '…';
}

// Session ids ('ses_…') are long and meaningless to read; the tail is what the
// host's own session list shows, so keep that and mark the clip.
function shortSession(sessionID, max = 6) {
  const id = String(sessionID || '');
  if (!id || id.length <= max) return id;
  return '…' + id.slice(-(max - 1));
}

// Fixed-width cells for the step rows. The value column is rendered in a
// monospace face and right-aligned, so padding numbers to a constant width
// makes the digits line up across rows and stops a row from reflowing the
// moment a number gains a digit.
function formatStepCells(entry) {
  const speed = entry.tokPerSec === null ? '—' : String(Math.round(entry.tokPerSec));
  const ttft = entry.ttftMs === null ? '—' : (entry.ttftMs / 1000).toFixed(1) + 's';
  return (
    speed.padStart(4) + ' tok/s  ' +
    formatTokens(entry.tokens).padStart(5) + ' tok  TTFT ' + ttft.padStart(5)
  );
}

// Same idea for the per-model rows: tok/s, generated, input/cache,
// steps/subagent-steps, share of output. Every field is always present, so
// all model rows have the exact same width and line up in columns.
function formatModelCells(row) {
  const speed = row.tokPerSec === null ? '—' : String(Math.round(row.tokPerSec));
  return (
    speed.padStart(4) + ' tok/s  ' +
    // `gen` = generated tokens (text + reasoning): the rate above is computed
    // from it, so the two must not disagree. `reas` is the reasoning part.
    formatTokens(row.tokens).padStart(5) + ' gen  ' +
    formatTokens(row.reasoning).padStart(5) + ' reas  ' +
    formatTokens(row.input).padStart(5) + ' in/' + formatTokens(row.cacheRead).padStart(5) + 'c  ' +
    String(row.steps).padStart(3) + '/' + String(row.subagentSteps).padStart(2) + ' st  ' +
    String(Math.round(row.sharePct)).padStart(3) + '%' +
    warnCell(row.contextMax)
  );
}

// A step's context is everything the model was handed: uncached input plus the
// cache it read from and wrote to. Past this size a session is usually cheaper
// to hand to a fresh subagent than to keep feeding, so the panel flags it.
const CONTEXT_WARN_TOKENS = 300000;

function warnCell(context) {
  return context >= CONTEXT_WARN_TOKENS ? ' !' : '  ';
}

// The 'Context carried' row: how expensive the conversation has become to
// carry, plus the flag when it crosses CONTEXT_WARN_TOKENS.
function formatContextCells(entry) {
  const context = (entry && entry.context) || 0;
  return formatTokens(context).padStart(6) + ' tok' + warnCell(context);
}

// The 'Delegated' row: child sessions that ran work, their steps, what they
// produced and what they had to be given to get oriented.
function formatDelegationCells(delegation) {
  const d = delegation || {};
  return (
    String(d.sessions || 0).padStart(2) + ' sess ' +
    String(d.steps || 0).padStart(3) + ' st  ' +
    formatTokens(d.tokens || 0).padStart(5) + ' gen  ' +
    formatTokens(d.input || 0).padStart(5) + ' in'
  );
}

// Day totals are the one number worth keeping across restarts, so both halves
// persist them. Enough days to cover a couple of working weeks.
const MAX_DAYS = 60;

// The 'Today (all sessions)' row: what a calendar day of work has cost so far.
function formatDailyCells(day) {
  const d = day || {};
  return (
    String(d.steps || 0).padStart(3) + ' st  ' +
    formatTokens(d.tokens || 0).padStart(5) + ' gen  ' +
    formatTokens(d.input || 0).padStart(5) + ' in  ' +
    formatTokens(d.cacheRead || 0).padStart(5) + 'c'
  );
}

// A 'Busiest sessions' row: each session's share of everything measured since
// the host started, so a background subagent cannot spend tokens quietly.
function formatSessionCells(row) {
  const r = row || {};
  return (
    formatTokens(r.tokens || 0).padStart(6) + ' gen  ' +
    String(r.steps || 0).padStart(3) + ' st  ' +
    String(Math.round(r.sharePct || 0)).padStart(3) + '%'
  );
}

function pushSample(step, now) {
  step.samples.push({ t: now, chars: step.chars });
  step.samples = step.samples.filter((s) => now - s.t <= WINDOW_MS);
}

function createTracker() {
  let charsPerToken = DEFAULT_CHARS_PER_TOKEN;
  const active = new Map();
  const last = new Map();
  const history = new Map();
  // sessionID -> { parentID, agent }: lets a per-session split roll child
  // (subagent) sessions into the parent the panel is showing.
  const sessions = new Map();
  // sessionID -> Map<modelKey, agg>: never truncated, unlike `history`.
  const totals = new Map();
  // Monotonic step number over the tracker's lifetime. History is a sliding
  // window, so numbering rows by their index in it would rename the same step
  // every time the window shifts; `seq` keeps a step's number stable.
  let stepSeq = 0;
  // Calendar-day totals in local time, keyed 'YYYY-MM-DD' so keys sort as
  // strings. These are the only numbers the plugin persists: both halves seed
  // them from their host store at startup and write them back after a step.
  const daily = new Map();

  function dayKey(atMs) {
    const d = new Date(atMs);
    return (
      d.getFullYear() +
      '-' + String(d.getMonth() + 1).padStart(2, '0') +
      '-' + String(d.getDate()).padStart(2, '0')
    );
  }

  function dayFor(key) {
    let day = daily.get(key);
    if (day) return day;
    if (daily.size >= MAX_DAYS) {
      for (const old of [...daily.keys()].sort().slice(0, daily.size - MAX_DAYS + 1)) {
        daily.delete(old);
      }
    }
    day = { steps: 0, tokens: 0, reasoning: 0, input: 0, cacheRead: 0 };
    daily.set(key, day);
    return day;
  }

  function recordDaily(entry, atMs) {
    const day = dayFor(dayKey(atMs));
    day.steps += 1;
    day.tokens += entry.tokens;
    day.reasoning += entry.reasoning;
    day.input += entry.input;
    day.cacheRead += entry.cacheRead;
  }

  function normalizeDay(key, day) {
    return {
      date: key,
      steps: day.steps,
      tokens: day.tokens,
      reasoning: day.reasoning,
      input: day.input,
      cacheRead: day.cacheRead,
    };
  }

  function totalsFor(sessionID) {
    let perModel = totals.get(sessionID);
    if (!perModel) {
      perModel = new Map();
      totals.set(sessionID, perModel);
    }
    return perModel;
  }

  function familyOf(sessionID) {
    const ids = [sessionID];
    const seen = new Set([sessionID]);
    for (let i = 0; i < ids.length && ids.length < MAX_SESSIONS; i += 1) {
      for (const [id, info] of sessions) {
        if (info.parentID && info.parentID === ids[i] && !seen.has(id)) {
          seen.add(id);
          ids.push(id);
        }
      }
    }
    return ids;
  }

  // Finished steps in view for a panel: one session, or that session plus its
  // child (subagent) sessions, oldest first and capped at MAX_HISTORY.
  function listFor(sessionID, opts) {
    if (!sessionID) return [];
    if (!opts || !opts.family) return history.get(sessionID) || [];
    const merged = [];
    for (const id of familyOf(sessionID)) merged.push(...(history.get(id) || []));
    merged.sort((a, b) => a.at - b.at || a.seq - b.seq);
    return merged.length > MAX_HISTORY ? merged.slice(-MAX_HISTORY) : merged;
  }

  return {
    get charsPerToken() {
      return charsPerToken;
    },

    onStepStarted(event, now = Date.now()) {
      const data = event && event.data;
      if (!data || !data.sessionID) return;
      active.set(data.sessionID, {
        sessionID: data.sessionID,
        assistantMessageID: data.assistantMessageID,
        agent: data.agent || '',
        model: (data.model && data.model.id) || '',
        providerID: (data.model && data.model.providerID) || '',
        startedAt: typeof data.started === 'number' && data.started > 0 ? data.started : now,
        firstTokenAt: null,
        chars: 0,
        samples: [],
        state: 'waiting',
      });
    },

    // Child sessions carry their own steps; remembering the parent keeps the
    // per-model split honest for the session the panel is showing.
    onSessionCreated(event, now = Date.now()) {
      const data = event && event.data;
      if (!data || !data.sessionID) return;
      if (sessions.size > MAX_SESSIONS) sessions.clear();
      sessions.set(data.sessionID, {
        parentID: data.parentID || null,
        agent: data.agent || '',
        createdAt: now,
      });
    },

    onFirstToken(event, now = Date.now()) {
      const step = findActive(active, event && event.data);
      if (!step || step.firstTokenAt !== null) return;
      step.firstTokenAt = now;
      step.state = 'generating';
      pushSample(step, now);
    },

    onDelta(event, now = Date.now()) {
      const data = event && event.data;
      const step = findActive(active, data);
      if (!step || typeof data.delta !== 'string') return;
      step.chars += data.delta.length;
      step.state = 'generating';
      pushSample(step, now);
    },

    onStepEnded(event, now = Date.now()) {
      const data = event && event.data;
      const step = findActive(active, data);
      if (!step) return null;
      active.delete(step.sessionID);

      const tokens = (data.tokens && data.tokens.output) || 0;
      const reasoning = (data.tokens && data.tokens.reasoning) || 0;
      const generated = tokens + reasoning;
      const cache = (data.tokens && data.tokens.cache) || {};
      const input = data.tokens && data.tokens.input ? data.tokens.input : 0;
      const cacheRead = cache.read ? cache.read : 0;
      const cacheWrite = cache.write ? cache.write : 0;
      const base = step.firstTokenAt !== null ? step.firstTokenAt : step.startedAt;
      const durationMs = now - base;
      const entry = {
        sessionID: step.sessionID,
        assistantMessageID: step.assistantMessageID,
        agent: step.agent,
        model: step.model,
        providerID: step.providerID,
        tokens: generated,
        reasoning,
        input,
        cacheRead,
        // Everything the model was handed for this step — what keeping the
        // conversation costs, as opposed to what the model produced.
        context: input + cacheRead + cacheWrite,
        chars: step.chars,
        seq: (stepSeq += 1),
        ttftMs: step.firstTokenAt !== null ? step.firstTokenAt - step.startedAt : null,
        durationMs,
        tokPerSec: generated > 0 && durationMs > 0 ? generated / (durationMs / 1000) : null,
        at: now,
      };

      if (step.chars > 0 && generated > 0) {
        const observed = Math.min(8, Math.max(2, step.chars / generated));
        charsPerToken = 0.7 * charsPerToken + 0.3 * observed;
      }

      const list = history.get(step.sessionID) || [];
      list.push(entry);
      if (list.length > MAX_HISTORY) list.shift();
      history.set(step.sessionID, list);
      last.set(step.sessionID, entry);

      const key = entry.model || entry.providerID || 'unknown';
      const perModel = totalsFor(step.sessionID);
      const agg = perModel.get(key) || newAgg(key);
      agg.model = entry.model;
      agg.providerID = entry.providerID;
      if (entry.agent) agg.agents.add(entry.agent);
      agg.steps += 1;
      agg.tokens += generated;
      agg.reasoning += reasoning;
      agg.input += entry.input;
      agg.cacheRead += entry.cacheRead;
      if (entry.context > agg.contextMax) agg.contextMax = entry.context;
      if (entry.tokPerSec !== null && entry.durationMs > 0) agg.seconds += entry.durationMs / 1000;
      if (entry.ttftMs !== null) {
        agg.ttftSumMs += entry.ttftMs;
        agg.ttftCount += 1;
      }
      agg.lastAt = entry.at;
      recordDaily(entry, entry.at);
      perModel.set(key, agg);

      return entry;
    },

    onStepFailed(event) {
      const data = event && event.data;
      if (data && data.sessionID) active.delete(data.sessionID);
    },

    // Live snapshot for the active step, or null when idle.
    current(sessionID, now = Date.now()) {
      const step = active.get(sessionID);
      if (!step) return null;

      let tokPerSec = null;
      if (step.samples.length >= 2) {
        const first = step.samples[0];
        const lastSample = step.samples[step.samples.length - 1];
        const spanMs = lastSample.t - first.t;
        if (spanMs >= MIN_SPAN_MS) {
          tokPerSec =
            ((lastSample.chars - first.chars) / (spanMs / 1000)) / charsPerToken;
        }
      }
      if (tokPerSec === null && step.firstTokenAt !== null && now - step.firstTokenAt >= 500) {
        tokPerSec = (step.chars / charsPerToken) / ((now - step.firstTokenAt) / 1000);
      }

      return {
        sessionID: step.sessionID,
        assistantMessageID: step.assistantMessageID,
        model: step.model,
        providerID: step.providerID,
        state: step.state,
        startedAt: step.startedAt,
        firstTokenAt: step.firstTokenAt,
        ttftMs: step.firstTokenAt !== null ? step.firstTokenAt - step.startedAt : null,
        elapsedMs: now - step.startedAt,
        chars: step.chars,
        tokPerSec,
        approx: true,
      };
    },

    last(sessionID) {
      return last.get(sessionID) || null;
    },

    // Finished steps, oldest first. With `{ family: true }` the steps of child
    // (subagent) sessions join this session's own, so a panel showing the
    // parent can also show what a delegated model did.
    history(sessionID, opts) {
      return listFor(sessionID, opts).slice();
    },

    // Token-weighted average over the finished steps in view.
    sessionAverage(sessionID, opts) {
      let tokens = 0;
      let seconds = 0;
      for (const entry of listFor(sessionID, opts)) {
        if (entry.tokPerSec !== null && entry.durationMs > 0) {
          tokens += entry.tokens;
          seconds += entry.durationMs / 1000;
        }
      }
      return seconds > 0 ? tokens / seconds : null;
    },

    // Per-model split for this session *and its subagent sessions*: generated
    // tokens, token-weighted rate, share of the output, and how much of the
    // work ran in child sessions. Totals cover the whole run, not the
    // MAX_HISTORY window, and reset when the host restarts.
    // Today's totals, normalized for display, or null when nothing ran yet.
    // The timestamp is a parameter so tests (and any future backfill) can ask
    // about a specific moment instead of the wall clock.
    today(atMs = Date.now()) {
      const key = dayKey(atMs);
      const day = daily.get(key);
      return day ? normalizeDay(key, day) : null;
    },

    // JSON-safe snapshot for the host store: plain objects, no Maps.
    dailyTotals() {
      const out = {};
      for (const [key, day] of daily) {
        out[key] = {
          steps: day.steps,
          tokens: day.tokens,
          reasoning: day.reasoning,
          input: day.input,
          cacheRead: day.cacheRead,
        };
      }
      return out;
    },

    // Hydrate from a persisted snapshot. Keys the tracker has already seen win:
    // live counts are never overwritten by an older copy on disk. A snapshot
    // written by an older plugin version may carry a `models` map — ignored.
    seedDaily(totals) {
      if (!totals || typeof totals !== 'object') return;
      for (const key of Object.keys(totals)) {
        const src = totals[key];
        if (!src || typeof src !== 'object' || daily.has(key)) continue;
        const day = dayFor(key);
        day.steps = src.steps || 0;
        day.tokens = src.tokens || 0;
        day.reasoning = src.reasoning || 0;
        day.input = src.input || 0;
        day.cacheRead = src.cacheRead || 0;
      }
    },

    // Forget everything the panels show, without restarting the host. Day
    // totals are dropped too — the caller clears its store in the same action.
    resetAll() {
      active.clear();
      last.clear();
      history.clear();
      sessions.clear();
      totals.clear();
      daily.clear();
      stepSeq = 0;
      charsPerToken = DEFAULT_CHARS_PER_TOKEN;
    },

    // Sessions ranked by what they generated since the host started. Live
    // state only: sessions that ended before startup are not reconstructed.
    topSessions(limit = 3) {
      const rows = [];
      let all = 0;
      for (const [sessionID, perModel] of totals) {
        let tokens = 0;
        let steps = 0;
        let model = '';
        let best = -1;
        const agents = new Set();
        for (const agg of perModel.values()) {
          tokens += agg.tokens;
          steps += agg.steps;
          for (const agent of agg.agents) agents.add(agent);
          if (agg.tokens > best) {
            best = agg.tokens;
            model = agg.model;
          }
        }
        if (steps === 0) continue;
        all += tokens;
        // Agents come from the steps themselves: the host does not always
        // announce sessions that were already running when it started.
        rows.push({ sessionID, agent: [...agents].sort().join(','), model, tokens, steps });
      }
      rows.sort((a, b) => b.tokens - a.tokens);
      const top = rows.slice(0, Math.max(0, limit));
      for (const row of top) row.sharePct = all > 0 ? (row.tokens / all) * 100 : 0;
      return top;
    },

    byModel(sessionID) {
      if (!sessionID) return [];
      const merged = new Map();
      for (const id of familyOf(sessionID)) {
        const perModel = totals.get(id);
        if (!perModel) continue;
        for (const agg of perModel.values()) {
          const row = merged.get(agg.key) || newAgg(agg.key);
          row.model = row.model || agg.model;
          row.providerID = row.providerID || agg.providerID;
          for (const agent of agg.agents) row.agents.add(agent);
          row.steps += agg.steps;
          if (id !== sessionID) row.subagentSteps += agg.steps;
          row.tokens += agg.tokens;
          row.reasoning += agg.reasoning;
          row.input += agg.input;
          row.cacheRead += agg.cacheRead;
          if (agg.contextMax > row.contextMax) row.contextMax = agg.contextMax;
          row.seconds += agg.seconds;
          row.ttftSumMs += agg.ttftSumMs;
          row.ttftCount += agg.ttftCount;
          if (agg.lastAt > row.lastAt) row.lastAt = agg.lastAt;
          merged.set(agg.key, row);
        }
      }
      const rows = [...merged.values()].map((agg) => ({
        model: agg.model,
        providerID: agg.providerID,
        agents: [...agg.agents].sort(),
        steps: agg.steps,
        subagentSteps: agg.subagentSteps,
        tokens: agg.tokens,
        reasoning: agg.reasoning,
        input: agg.input,
        cacheRead: agg.cacheRead,
        contextMax: agg.contextMax,
        tokPerSec: agg.seconds > 0 ? agg.tokens / agg.seconds : null,
        ttftAvgMs: agg.ttftCount > 0 ? agg.ttftSumMs / agg.ttftCount : null,
        lastAt: agg.lastAt,
      }));
      const total = rows.reduce((sum, row) => sum + row.tokens, 0);
      for (const row of rows) row.sharePct = total > 0 ? (row.tokens / total) * 100 : 0;
      rows.sort((a, b) => b.tokens - a.tokens || String(a.model).localeCompare(String(b.model)));
      return rows;
    },

    // What delegation cost: the work that ran in this session's child (subagent)
    // sessions. A subagent starts with a fresh context, so its input is the
    // price of moving a task to another model — the number that decides whether
    // a small task was worth handing over at all. Sessions that have not run a
    // step yet are not counted.
    delegation(sessionID) {
      const total = { sessions: 0, steps: 0, tokens: 0, reasoning: 0, input: 0, cacheRead: 0 };
      if (!sessionID) return total;
      for (const id of familyOf(sessionID)) {
        if (id === sessionID) continue;
        const perModel = totals.get(id);
        if (!perModel) continue;
        total.sessions += 1;
        for (const agg of perModel.values()) {
          total.steps += agg.steps;
          total.tokens += agg.tokens;
          total.reasoning += agg.reasoning;
          total.input += agg.input;
          total.cacheRead += agg.cacheRead;
        }
      }
      return total;
    },
  };
}

module.exports = {
  createTracker,
  formatClock,
  formatTokens,
  shortModel,
  shortSession,
  formatStepCells,
  formatModelCells,
  formatContextCells,
  formatDelegationCells,
  formatDailyCells,
  formatSessionCells,
  WINDOW_MS,
  DEFAULT_CHARS_PER_TOKEN,
  CONTEXT_WARN_TOKENS,
  MAX_DAYS,
};
