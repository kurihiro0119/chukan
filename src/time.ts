import type { Interval } from './types.ts';

const fmtCache = new Map<string, Intl.DateTimeFormat>();
function fmt(tz: string): Intl.DateTimeFormat {
  let f = fmtCache.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat('en-CA', {
      timeZone: tz, hourCycle: 'h23',
      year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
    });
    fmtCache.set(tz, f);
  }
  return f;
}

function parts(at: Date, tz: string): Record<string, number> {
  const out: Record<string, number> = {};
  for (const p of fmt(tz).formatToParts(at)) if (p.type !== 'literal') out[p.type] = Number(p.value);
  return out;
}

const pad = (n: number): string => String(n).padStart(2, '0');

/** その人のタイムゾーンでの日付 'YYYY-MM-DD' */
export function localDate(at: Date, tz: string): string {
  const p = parts(at, tz);
  return `${p.year}-${pad(p.month!)}-${pad(p.day!)}`;
}

/** その人のタイムゾーンでの時刻 'HH:MM' */
export function localHM(at: Date, tz: string): string {
  const p = parts(at, tz);
  return `${pad(p.hour!)}:${pad(p.minute!)}`;
}

function offsetMs(at: Date, tz: string): number {
  const p = parts(at, tz);
  return Date.UTC(p.year!, p.month! - 1, p.day!, p.hour!, p.minute!, p.second!) - Math.floor(at.getTime() / 1000) * 1000;
}

/** タイムゾーン上の日付と時刻を UTC の Date にする */
export function zonedToUtc(date: string, hm: string, tz: string): Date {
  const [y, m, d] = date.split('-').map(Number) as [number, number, number];
  const [h, mi] = hm.split(':').map(Number) as [number, number];
  const guess = Date.UTC(y, m - 1, d, h, mi);
  let t = guess - offsetMs(new Date(guess), tz);
  const off2 = offsetMs(new Date(t), tz);
  if (guess - off2 !== t) t = guess - off2;
  return new Date(t);
}

export function addDays(date: string, days: number): string {
  const [y, m, d] = date.split('-').map(Number) as [number, number, number];
  return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
}

export function dayDiff(from: string, to: string): number {
  return Math.round((Date.parse(to + 'T00:00:00Z') - Date.parse(from + 'T00:00:00Z')) / 86400000);
}

export function isWeekend(date: string): boolean {
  const dow = new Date(date + 'T00:00:00Z').getUTCDay();
  return dow === 0 || dow === 6;
}

export function hoursBetween(from: string | Date, to: Date): number {
  return (to.getTime() - new Date(from).getTime()) / 3600000;
}

/** [from, to) から busy を引いた空き時間(分) */
export function freeMinutes(from: Date, to: Date, busy: Interval[]): number {
  if (to <= from) return 0;
  const clipped = busy
    .map((b) => ({ s: Math.max(b.start.getTime(), from.getTime()), e: Math.min(b.end.getTime(), to.getTime()) }))
    .filter((b) => b.e > b.s)
    .sort((a, b) => a.s - b.s);
  let busyMs = 0;
  let cursor = from.getTime();
  for (const b of clipped) {
    const s = Math.max(b.s, cursor);
    if (b.e > s) {
      busyMs += b.e - s;
      cursor = b.e;
    }
  }
  return Math.max(0, Math.round((to.getTime() - from.getTime() - busyMs) / 60000));
}

/** 90 → '1.5時間', 30 → '30分' */
export function fmtMin(min: number): string {
  if (min < 60) return `${min}分`;
  const h = Math.round((min / 60) * 10) / 10;
  return `${h}時間`;
}

/** 26.3 → '26時間', 60 → '2日' */
export function fmtWait(hours: number): string {
  if (hours < 1) return '1時間未満';
  if (hours < 48) return `${Math.floor(hours)}時間`;
  return `${Math.floor(hours / 24)}日`;
}

export function fmtDateJa(date: string): string {
  const [, m, d] = date.split('-').map(Number) as [number, number, number];
  const dow = '日月火水木金土'[new Date(date + 'T00:00:00Z').getUTCDay()];
  return `${m}月${d}日(${dow})`;
}
