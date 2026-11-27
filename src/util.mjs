import { createHash } from 'node:crypto';

// 用途只允许三种：现场表演、内部留存、公开播映。
export const USES = ['stage', 'internal', 'public'];

// 日期可为 ISO 日期(2026-11-01)或带时刻的 ISO 字符串。
// 纯日期按当日 00:00 UTC 生效，结束日期的下一日 00:00 UTC 失效（左闭右开）。
export function parseStart(value) {
  if (typeof value !== 'string' || !value) throw Object.assign(new Error('invalid_date'), { status: 422, code: 'invalid_date' });
  const dateOnly = /^\d{4}-\d{2}-\d{2}$/.test(value);
  const ms = Date.parse(dateOnly ? `${value}T00:00:00Z` : value);
  if (Number.isNaN(ms)) throw Object.assign(new Error('invalid_date'), { status: 422, code: 'invalid_date' });
  return { ms, dateOnly };
}

export function startMs(value) {
  return parseStart(value).ms;
}

export function endMs(value) {
  const parsed = parseStart(value);
  return parsed.dateOnly ? parsed.ms + 24 * 60 * 60 * 1000 : parsed.ms;
}

export function consentActive(consent, atMs) {
  return startMs(consent.startsAt) <= atMs && atMs < endMs(consent.until);
}

export function iso(ms) {
  return new Date(ms).toISOString();
}

// 左闭右开时间区间是否重叠。
export function overlaps(aStart, aEnd, bStart, bEnd) {
  return aStart < bEnd && bStart < aEnd;
}

export function validInterval(pair, maxSeconds) {
  return Array.isArray(pair) && pair.length === 2
    && Number.isInteger(pair[0]) && Number.isInteger(pair[1])
    && pair[0] >= 0 && pair[1] > pair[0]
    && (maxSeconds === undefined || pair[1] <= maxSeconds);
}

// 合并区间列表，便于与镜头线索求交。
export function mergeIntervals(intervals) {
  const sorted = intervals.map(x => [...x]).sort((a, b) => a[0] - b[0]);
  const out = [];
  for (const item of sorted) {
    const last = out[out.length - 1];
    if (last && item[0] <= last[1]) last[1] = Math.max(last[1], item[1]);
    else out.push([...item]);
  }
  return out;
}

// 求两组左闭右开区间的交集。
export function intersectIntervals(a, b) {
  const out = [];
  for (const [as, ae] of a) {
    for (const [bs, be] of b) {
      const s = Math.max(as, bs);
      const e = Math.min(ae, be);
      if (s < e) out.push([s, e]);
    }
  }
  return mergeIntervals(out);
}

// 片段引用区间命中的镜头线索里可辨认的学生。
export function studentsInIntervals(cues, intervals) {
  const students = new Set();
  for (const cue of cues) {
    if (intervals.some(pair => overlaps(pair[0], pair[1], cue.start, cue.end))) {
      cue.students.forEach(id => students.add(id));
    }
  }
  return [...students];
}

export function sha256(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

export function requireArray(value, name) {
  if (!Array.isArray(value)) throw Object.assign(new Error(name), { status: 422, code: `${name}_required` });
  return value;
}

export function requireString(value, name) {
  if (typeof value !== 'string' || !value) throw Object.assign(new Error(name), { status: 422, code: `${name}_required` });
  return value;
}

export function requireUses(value) {
  const list = requireArray(value, 'uses');
  const bad = list.find(u => !USES.includes(u));
  if (bad || new Set(list).size !== list.length) {
    throw Object.assign(new Error('invalid_uses'), { status: 422, code: 'invalid_uses' });
  }
  return list;
}

export function nowAt(body, query, fallbackMs) {
  const raw = body?.at ?? query?.get('at');
  if (raw === undefined || raw === null) return fallbackMs;
  return startMs(raw);
}

export function publicView(record) {
  const { state: _state, ...rest } = record;
  return rest;
}
