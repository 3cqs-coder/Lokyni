'use strict';
// Connector sync schedules. ONE definition of the allowed intervals, the due check,
// and the retry backoff is shared by the background runner, the connector routes, and
// the page (the page receives clientOptions()). A schedule is off by default.
//
// Bounds: 15 minutes to 7 days. A shorter interval would hammer a remote server; a
// longer one is not meaningfully different from manual sync.

const MIN_MINUTES = 15;
const MAX_MINUTES = 7 * 24 * 60;
const DEFAULT_MINUTES = 60;
const MAX_FAILURES = 8;

const OPTIONS = Object.freeze([
  { minutes: 15, label: 'Every 15 minutes' },
  { minutes: 30, label: 'Every 30 minutes' },
  { minutes: 60, label: 'Every hour' },
  { minutes: 180, label: 'Every 3 hours' },
  { minutes: 360, label: 'Every 6 hours' },
  { minutes: 720, label: 'Every 12 hours' },
  { minutes: 1440, label: 'Every day' },
]);

const clampInterval = (v) => {
  const n = Number(v);
  if (!Number.isFinite(n)) return DEFAULT_MINUTES;
  return Math.max(MIN_MINUTES, Math.min(MAX_MINUTES, Math.round(n)));
};

const empty = () => ({
  enabled: false,
  intervalMinutes: DEFAULT_MINUTES,
  nextAt: 0,
  lastAttempt: null,
  lastSuccess: null,
  lastError: '',
  failures: 0,
});

const normalize = (raw) => {
  const out = empty();
  if (!raw || typeof raw !== 'object') return out;
  out.enabled = raw.enabled === true;
  out.intervalMinutes = clampInterval(raw.intervalMinutes);
  out.nextAt = Number.isFinite(raw.nextAt) ? raw.nextAt : 0;
  out.lastAttempt = Number.isFinite(raw.lastAttempt) ? raw.lastAttempt : null;
  out.lastSuccess = Number.isFinite(raw.lastSuccess) ? raw.lastSuccess : null;
  out.lastError = typeof raw.lastError === 'string' ? raw.lastError.slice(0, 300) : '';
  out.failures = Math.max(0, Math.min(MAX_FAILURES, Number(raw.failures) || 0));
  return out;
};

const isDue = (raw, now = Date.now()) => {
  const s = normalize(raw);
  if (!s.enabled) return false;
  return !s.nextAt || s.nextAt <= now;
};

// A failed run backs off up to the configured interval, capped at 6 hours. This keeps
// a down server from being hit every 15 minutes forever without making the user wait
// a day to recover.
const nextAfterFailure = (schedule, now = Date.now()) => {
  const s = normalize(schedule);
  const failures = Math.min(MAX_FAILURES, (s.failures || 0) + 1);
  const delay = Math.min(6 * 60 * 60 * 1000, Math.min(s.intervalMinutes * 60 * 1000, 5 * 60 * 1000 * 2 ** Math.min(6, failures - 1)));
  return { ...s, failures, nextAt: now + Math.max(60 * 1000, delay) };
};

const nextAfterSuccess = (schedule, now = Date.now()) => {
  const s = normalize(schedule);
  return { ...s, failures: 0, lastSuccess: now, lastError: '', nextAt: now + s.intervalMinutes * 60 * 1000 };
};

const clientOptions = () => Object.freeze({
  minMinutes: MIN_MINUTES,
  maxMinutes: MAX_MINUTES,
  defaultMinutes: DEFAULT_MINUTES,
  options: OPTIONS.map(o => ({ ...o })),
});

module.exports = { MIN_MINUTES, MAX_MINUTES, DEFAULT_MINUTES, OPTIONS, empty, normalize, isDue, nextAfterFailure, nextAfterSuccess, clientOptions, clampInterval };
