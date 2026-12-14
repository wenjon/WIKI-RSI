import { readJson, workPaths } from './state.mjs';
import { DEFAULT_SCHEDULE } from './schedule-defaults.mjs';

const MODES = new Set(['manual', 'active']);
const TIERS = new Set(['quick', 'nightly', 'deep']);
const TRIGGERS = new Set(['on_change', 'daily', 'weekly']);
const WEEKDAYS = new Set(['SUN', 'MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT']);
const WEEKDAY_INDEX = { SUN: 0, MON: 1, TUE: 2, WED: 3, THU: 4, FRI: 5, SAT: 6 };

function addError(errors, message) {
  errors.push(message);
}

function isFinitePositive(value) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

function isFiniteNonNegative(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function validTimeZone(timezone) {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: timezone }).format(new Date());
    return true;
  } catch {
    return false;
  }
}

function parseLocalTime(text) {
  const match = String(text ?? '').match(/^(\d{2}):(\d{2})$/);
  if (!match) return null;
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (hour > 23 || minute > 59) return null;
  return { hour, minute };
}

export function validateSchedule(schedule) {
  const errors = [];
  if (!schedule || typeof schedule !== 'object' || Array.isArray(schedule)) {
    return { valid: false, errors: ['schedule 必须是对象'] };
  }
  if (!MODES.has(schedule.mode)) addError(errors, `非法 mode: ${schedule.mode ?? '(missing)'}`);
  if (!validTimeZone(schedule.timezone)) addError(errors, `非法时区: ${schedule.timezone ?? '(missing)'}`);
  if (!Number.isInteger(schedule.preview_count) || schedule.preview_count < 1 || schedule.preview_count > 20) {
    addError(errors, 'preview_count 必须是 1 到 20 的整数');
  }
  if (!Array.isArray(schedule.jobs) || schedule.jobs.length === 0) {
    addError(errors, 'jobs 必须是非空数组');
    return { valid: errors.length === 0, errors };
  }
  const ids = new Set();
  for (const [index, job] of schedule.jobs.entries()) {
    const prefix = `jobs[${index}]`;
    if (!job || typeof job !== 'object' || Array.isArray(job)) {
      addError(errors, `${prefix} 必须是对象`);
      continue;
    }
    if (!job.id || typeof job.id !== 'string') addError(errors, `${prefix} 缺少 id`);
    else if (ids.has(job.id)) addError(errors, `${prefix} id 重复: ${job.id}`);
    else ids.add(job.id);
    if (!TIERS.has(job.tier)) addError(errors, `${prefix} 未知 tier: ${job.tier}`);
    if (!TRIGGERS.has(job.trigger)) addError(errors, `${prefix} 未知 trigger: ${job.trigger}`);
    if (typeof job.enabled !== 'boolean') addError(errors, `${prefix} enabled 必须是布尔值`);
    if (!job.scope || typeof job.scope !== 'string') addError(errors, `${prefix} 缺少 scope`);
    if (typeof job.requires_llm !== 'boolean') addError(errors, `${prefix} requires_llm 必须是布尔值`);
    if (job.trigger === 'daily' || job.trigger === 'weekly') {
      if (!parseLocalTime(job.local_time)) addError(errors, `${prefix} local_time 必须是 HH:MM`);
    }
    if (job.trigger === 'weekly' && !WEEKDAYS.has(job.by_day)) {
      addError(errors, `${prefix} by_day 必须是 SUN..SAT`);
    }
    if (job.trigger === 'on_change') {
      if (!isFiniteNonNegative(job.debounce_minutes)) addError(errors, `${prefix} debounce_minutes 必须是非负数`);
    }
    const budget = job.budget;
    if (!budget || typeof budget !== 'object') {
      addError(errors, `${prefix} 缺少 budget`);
      continue;
    }
    if (!isFinitePositive(budget.max_pages)) addError(errors, `${prefix} budget.max_pages 必须是正数`);
    if (!isFinitePositive(budget.max_minutes)) addError(errors, `${prefix} budget.max_minutes 必须是正数`);
    if (!isFiniteNonNegative(budget.max_llm_calls)) addError(errors, `${prefix} budget.max_llm_calls 必须是非负数`);
  }
  return { valid: errors.length === 0, errors };
}

export function loadSchedule(workDir) {
  const file = workPaths(workDir).schedule;
  const raw = readJson(file);
  if (!raw || typeof raw !== 'object' || !raw.schedule) {
    throw new Error(`扫描计划配置缺失或格式错误: ${file}`);
  }
  const result = validateSchedule(raw.schedule);
  if (!result.valid) {
    const error = new Error(`扫描计划配置无效: ${result.errors.join('；')}`);
    error.errors = result.errors;
    throw error;
  }
  return raw.schedule;
}

function zonedParts(date, timezone) {
  const formatter = new Intl.DateTimeFormat('en-CA', {
    timeZone: timezone,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
  const parts = formatter.formatToParts(date);
  const out = {};
  for (const part of parts) {
    if (part.type !== 'literal') out[part.type] = Number(part.value);
  }
  return out;
}

function zoneOffsetMs(date, timezone) {
  const parts = zonedParts(date, timezone);
  const localAsUtc = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second);
  return localAsUtc - date.getTime();
}

function localTimeToUtc(parts, timezone) {
  const target = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, 0, 0);
  let guess = target;
  for (let i = 0; i < 3; i++) {
    const offset = zoneOffsetMs(new Date(guess), timezone);
    const next = target - offset;
    if (next === guess) break;
    guess = next;
  }
  return new Date(guess);
}

function addLocalDays(parts, days) {
  const date = new Date(Date.UTC(parts.year, parts.month - 1, parts.day + days));
  return {
    year: date.getUTCFullYear(),
    month: date.getUTCMonth() + 1,
    day: date.getUTCDate(),
  };
}

function localWeekday(parts) {
  return new Date(Date.UTC(parts.year, parts.month - 1, parts.day)).getUTCDay();
}

function candidateFor(parts, time, timezone) {
  return localTimeToUtc({ ...parts, hour: time.hour, minute: time.minute }, timezone);
}

export function nextRunForJob(job, now = new Date(), timezone = 'Asia/Shanghai') {
  const time = parseLocalTime(job?.local_time);
  if (!time || !['daily', 'weekly'].includes(job.trigger)) return null;
  const nowDate = new Date(now);
  const nowParts = zonedParts(nowDate, timezone);
  if (job.trigger === 'daily') {
    let parts = { year: nowParts.year, month: nowParts.month, day: nowParts.day };
    let candidate = candidateFor(parts, time, timezone);
    if (candidate.getTime() <= nowDate.getTime()) {
      parts = addLocalDays(parts, 1);
      candidate = candidateFor(parts, time, timezone);
    }
    return candidate;
  }
  const targetDay = WEEKDAY_INDEX[job.by_day];
  if (targetDay === undefined) return null;
  const today = { year: nowParts.year, month: nowParts.month, day: nowParts.day };
  let delta = (targetDay - localWeekday(today) + 7) % 7;
  let parts = addLocalDays(today, delta);
  let candidate = candidateFor(parts, time, timezone);
  if (candidate.getTime() <= nowDate.getTime()) {
    delta += 7;
    parts = addLocalDays(today, delta);
    candidate = candidateFor(parts, time, timezone);
  }
  return candidate;
}

export function latestRunAtOrBefore(job, now = new Date(), timezone = 'Asia/Shanghai') {
  const time = parseLocalTime(job?.local_time);
  if (!time || !['daily', 'weekly'].includes(job.trigger)) return null;
  const nowDate = new Date(now);
  const nowParts = zonedParts(nowDate, timezone);
  if (job.trigger === 'daily') {
    let parts = { year: nowParts.year, month: nowParts.month, day: nowParts.day };
    let candidate = candidateFor(parts, time, timezone);
    if (candidate.getTime() > nowDate.getTime()) {
      parts = addLocalDays(parts, -1);
      candidate = candidateFor(parts, time, timezone);
    }
    return candidate;
  }
  const targetDay = WEEKDAY_INDEX[job.by_day];
  if (targetDay === undefined) return null;
  const today = { year: nowParts.year, month: nowParts.month, day: nowParts.day };
  let delta = (localWeekday(today) - targetDay + 7) % 7;
  let parts = addLocalDays(today, -delta);
  let candidate = candidateFor(parts, time, timezone);
  if (candidate.getTime() > nowDate.getTime()) {
    parts = addLocalDays(parts, -7);
    candidate = candidateFor(parts, time, timezone);
  }
  return candidate;
}

export function planSchedule(schedule, now = new Date(), count = 3) {
  const validation = validateSchedule(schedule);
  if (!validation.valid) {
    const error = new Error(`扫描计划配置无效: ${validation.errors.join('；')}`);
    error.errors = validation.errors;
    throw error;
  }
  const nowDate = new Date(now);
  const requested = Math.min(Math.max(1, Number.isInteger(count) ? count : schedule.preview_count), 20);
  const jobs = [];
  for (const job of schedule.jobs) {
    if (!job.enabled) continue;
    if (job.trigger === 'on_change') {
      jobs.push({
        id: job.id,
        tier: job.tier,
        trigger: job.trigger,
        enabled: job.enabled,
        scope: job.scope,
        requires_llm: job.requires_llm,
        budget: job.budget,
        next_run: null,
        next_runs: [],
        event_driven: true,
      });
      continue;
    }
    const nextRuns = [];
    let cursor = nowDate;
    for (let i = 0; i < requested; i++) {
      const next = nextRunForJob(job, cursor, schedule.timezone);
      if (!next) break;
      nextRuns.push(next.toISOString());
      cursor = new Date(next.getTime() + 1000);
    }
    jobs.push({
      id: job.id,
      tier: job.tier,
      trigger: job.trigger,
      enabled: job.enabled,
      scope: job.scope,
      requires_llm: job.requires_llm,
      budget: job.budget,
      next_run: nextRuns[0] ?? null,
      next_runs: nextRuns,
      event_driven: false,
    });
  }
  return {
    generated_at: nowDate.toISOString(),
    mode: schedule.mode,
    timezone: schedule.timezone,
    preview_count: requested,
    jobs,
  };
}

export function readScheduleFile(workDir) {
  const raw = readJson(workPaths(workDir).schedule);
  return raw?.schedule ?? null;
}

export { DEFAULT_SCHEDULE };
