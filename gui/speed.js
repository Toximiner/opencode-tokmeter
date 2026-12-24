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
    input: 0,
    cacheRead: 0,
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
      const base = step.firstTokenAt !== null ? step.firstTokenAt : step.startedAt;
      const durationMs = now - base;
      const entry = {
        sessionID: step.sessionID,
        assistantMessageID: step.assistantMessageID,
        agent: step.agent,
        model: step.model,
        providerID: step.providerID,
        tokens: generated,
        input: (data.tokens && data.tokens.input) || 0,
        cacheRead: (data.tokens && data.tokens.cache && data.tokens.cache.read) || 0,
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
      agg.input += entry.input;
      agg.cacheRead += entry.cacheRead;
      if (entry.tokPerSec !== null && entry.durationMs > 0) agg.seconds += entry.durationMs / 1000;
      if (entry.ttftMs !== null) {
        agg.ttftSumMs += entry.ttftMs;
        agg.ttftCount += 1;
      }
      agg.lastAt = entry.at;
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

    history(sessionID) {
      return (history.get(sessionID) || []).slice();
    },

    // Token-weighted average over finished steps of this session.
    sessionAverage(sessionID) {
      const list = history.get(sessionID) || [];
      let tokens = 0;
      let seconds = 0;
      for (const entry of list) {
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
          row.input += agg.input;
          row.cacheRead += agg.cacheRead;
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
        input: agg.input,
        cacheRead: agg.cacheRead,
        tokPerSec: agg.seconds > 0 ? agg.tokens / agg.seconds : null,
        ttftAvgMs: agg.ttftCount > 0 ? agg.ttftSumMs / agg.ttftCount : null,
        lastAt: agg.lastAt,
      }));
      const total = rows.reduce((sum, row) => sum + row.tokens, 0);
      for (const row of rows) row.sharePct = total > 0 ? (row.tokens / total) * 100 : 0;
      rows.sort((a, b) => b.tokens - a.tokens || String(a.model).localeCompare(String(b.model)));
      return rows;
    },
  };
}

module.exports = { createTracker, formatClock, formatTokens, WINDOW_MS, DEFAULT_CHARS_PER_TOKEN };
