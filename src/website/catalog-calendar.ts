import {
  reject,
  type Train,
  type Evidence,
  type Attraction,
} from './catalog.schema';

export const minute = (s: string) =>
  Number(s.slice(0, 2)) * 60 + Number(s.slice(3));
export const duration = (train: Train) =>
  train.dayOffset * 1440 + minute(train.arrival) - minute(train.departure);
const dayNumber = (day: string) => Date.parse(day) / 86400000;
const weekday = (n: number) => ((((n + 3) % 7) + 7) % 7) + 1;
export const tomorrow = (d: string) =>
  new Date((dayNumber(d) + 1) * 86400000).toISOString().slice(0, 10);
export const inPeriod = (period: Evidence, d: string) =>
  (!period?.validFrom || period.validFrom <= d) &&
  (!period?.validTo || period.validTo >= d);
type Schedule = {
  start?: string;
  end?: string;
  weekdays?: number[];
  added?: string[];
  cancelled?: string[];
};
export function runs(t: Schedule, d: string) {
  if (t.cancelled?.includes(d)) return false;
  if (t.added?.includes(d)) return true;
  return (
    !!t.start &&
    !!t.end &&
    t.start <= d &&
    d <= t.end &&
    (!t.weekdays?.length || t.weekdays.includes(weekday(dayNumber(d))))
  );
}
// Only the first occurrence of each common weekday and explicitly excluded days need checking.
function overlap(a: Schedule, b: Schedule, shift = 0) {
  if (a.added?.some((d) => runs(b, d)) || b.added?.some((d) => runs(a, d)))
    return true;
  const first = Math.max(
    dayNumber(a.start ?? '1000-01-01') + shift,
    dayNumber(b.start ?? '1000-01-01'),
  );
  const last = Math.min(
    dayNumber(a.end ?? '9999-12-31') + shift,
    dayNumber(b.end ?? '9999-12-31'),
  );
  const excluded = new Set(
    [...(a.cancelled ?? []), ...(b.cancelled ?? [])].map(dayNumber),
  );
  for (let n = first; n <= last && n < first + 7; n++) {
    if (a.weekdays?.length && !a.weekdays.includes(weekday(n - shift)))
      continue;
    if (b.weekdays?.length && !b.weekdays.includes(weekday(n))) continue;
    let d = n;
    while (excluded.has(d)) d += 7;
    if (d <= last) return true;
  }
  return false;
}
export function validateTrains(trains: Train[]) {
  const active = new Map<string, Train[]>();
  for (const t of trains) {
    if (duration(t) <= 0) reject('列车运行时长必须为正，请核对到达日');
    if (!!t.start !== !!t.end || (t.start && t.end && t.start > t.end))
      reject('请填写完整且有序的乘车日期');
    if (t.added?.some((d) => t.cancelled?.includes(d)))
      reject('同日不能同时加开和停开');
    if (!t.start) t.evidence = { ...t.evidence, pending: true };
    const fares = t.fares ?? [];
    fares.forEach((f, i) => {
      if (
        fares
          .slice(0, i)
          .some(
            (p) =>
              p.seat === f.seat &&
              overlap(period(p.evidence), period(f.evidence)),
          )
      )
        reject('同席别票价适用期重叠');
    });
    if (
      t.status === 'disabled' ||
      t.service === 'suspended' ||
      (!t.start && !t.added?.length)
    )
      continue;
    const key = [t.number, t.fromStationId, t.toStationId].join('/');
    const peers = active.get(key) ?? [];
    if (
      peers.some((p) =>
        p.start && t.start
          ? overlap(p, t)
          : p.added?.some((d) => runs(t, d)) ||
            t.added?.some((d) => runs(p, d)),
      )
    )
      reject('同车次和站对存在重复开行日', { id: t.id });
    peers.push(t);
    active.set(key, peers);
  }
}
const period = (e: Evidence) => ({ start: e?.validFrom, end: e?.validTo });
type Opening = NonNullable<Attraction['openings']>[number];
const schedule = (o: Opening) => ({
  ...period(o.evidence),
  weekdays: o.weekdays,
});
const range = (o: Opening) => [
  o.start ? minute(o.start) : 0,
  o.end ? minute(o.end) + (o.nextDay ? 1440 : 0) : 1440,
];
export function validateHours(a: Attraction) {
  const slots = a.openings ?? [];
  slots.forEach((o, i) => {
    const [start, end] = range(o);
    if (
      o.level !== 'weekly' &&
      (!o.evidence?.validFrom ||
        !o.evidence.validTo ||
        (o.level === 'date' && o.evidence.validFrom !== o.evidence.validTo))
    )
      reject('请指定开放安排的适用日期');
    if (
      !!o.start !== !!o.end ||
      (!o.closed && !o.start) ||
      start >= end ||
      end - start > 1440
    )
      reject('请核对开闭时间及次日标记');
    for (const cutoff of [o.stopSales, o.lastEntry]) {
      if (!cutoff) continue;
      const value = minute(cutoff);
      if (o.closed || value + (o.nextDay && value < start ? 1440 : 0) > end)
        reject('停售或最晚入园时间无效');
    }
    for (const p of slots.slice(0, i)) {
      if (o.level !== p.level || o.targetId !== p.targetId) continue;
      const [s, e] = range(p);
      for (const shift of [-1, 0, 1]) {
        if (
          start + shift * 1440 < e &&
          s < end + shift * 1440 &&
          overlap(schedule(p), schedule(o), shift)
        )
          reject('同级开放或关闭时段重叠');
      }
    }
  });
  for (const s of a.sessions ?? []) {
    const length = minute(s.end) + (s.nextDay ? 1440 : 0) - minute(s.start);
    if (length <= 0 || length > 1440)
      reject('活动结束时间须晚于开始时间，请核对次日标记');
  }
}
// Higher priority exceptions replace only the minutes they cover. An open schedule
// establishes the day's windows, a closure alone subtracts from the preceding level.
export function openingWindows(slots: Opening[], day: string) {
  const previous = new Date((dayNumber(day) - 1) * 86400000)
    .toISOString()
    .slice(0, 10);
  let windows: number[][] = [];
  let known = false;
  let hasOpenHours = false;
  for (const level of ['weekly', 'season', 'date']) {
    const intervals = slots
      .filter((o) => o.level === level)
      .flatMap((o) => {
        const [s, e] = range(o);
        return [previous, day].flatMap((d, i) => {
          if (
            !inPeriod(o.evidence, d) ||
            (o.weekdays?.length && !o.weekdays.includes(weekday(dayNumber(d))))
          )
            return [];
          const start = Math.max(0, s + (i - 1) * 1440),
            end = Math.min(1440, e + (i - 1) * 1440);
          return start < end ? [{ start, end, closed: o.closed }] : [];
        });
      });
    const opened = intervals.filter((r) => !r.closed);
    if (opened.length) {
      hasOpenHours = true;
      windows = opened.map((r) => [r.start, r.end]);
      known = true;
    }
    for (const { start, end, closed } of intervals) {
      if (!closed) continue;
      if (!known) windows = [[0, 1440]];
      known = true;
      windows = windows.flatMap(([s, e]) =>
        [
          [s, Math.min(e, start)],
          [Math.max(s, end), e],
        ].filter(([l, r]) => l < r),
      );
    }
  }
  return known
    ? { windows: windows.sort(([s], [t]) => s - t), hasOpenHours }
    : null;
}
