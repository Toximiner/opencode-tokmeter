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

function pushSample(step, now) {
  step.samples.push({ t: now, chars: step.chars });
  step.samples = step.samples.filter((s) => now - s.t <= WINDOW_MS);
}

function createTracker() {
  let charsPerToken = DEFAULT_CHARS_PER_TOKEN;
  const active = new Map();
  const last = new Map();
  const history = new Map();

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
        model: (data.model && data.model.id) || '',
        providerID: (data.model && data.model.providerID) || '',
        startedAt: typeof data.started === 'number' && data.started > 0 ? data.started : now,
        firstTokenAt: null,
        chars: 0,
        samples: [],
        state: 'waiting',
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
        model: step.model,
        providerID: step.providerID,
        tokens: generated,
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
  };
}

module.exports = { createTracker, formatClock, WINDOW_MS, DEFAULT_CHARS_PER_TOKEN };
