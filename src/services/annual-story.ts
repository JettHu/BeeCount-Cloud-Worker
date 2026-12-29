/** Annual story aggregation, ported from BeeCount Cloud 1.13 `src/annual_story.py`. */
import { localParts } from './recurring';

export class AnnualProblem extends Error {}
export class AnnualEmptyYear extends AnnualProblem {}

type StoryRow = {
  tx_type: string;
  amount: number;
  native_amount: number | null;
  currency_code: string | null;
  happened_at: string;
  category_id?: string | null;
  category_name?: string | null;
};

type Wall = { y: number; mo: number; d: number; h: number; mi: number; s: number };

function wallToUtcMs(w: Wall): number {
  return Date.UTC(w.y, w.mo - 1, w.d, w.h, w.mi, w.s);
}

function zoneOffsetMs(zone: string, ms: number): number {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
  }).formatToParts(new Date(ms));
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value || 0);
  const wall = { y: get('year'), mo: get('month'), d: get('day'), h: get('hour'), mi: get('minute'), s: get('second') };
  return wallToUtcMs(wall) - Math.floor(ms / 1000) * 1000;
}

function zonedInstant(w: Wall, zone: string): number {
  const naive = wallToUtcMs(w);
  const candidates = new Set<number>();
  for (const hours of [-36, -12, 0, 12, 36]) {
    candidates.add(naive - zoneOffsetMs(zone, naive + hours * 3600_000));
  }
  for (const t of candidates) {
    const p = localParts(t, zone);
    if (p.y === w.y && p.mo === w.mo && p.d === w.d && p.h === w.h && p.mi === w.mi && p.s === w.s) return t;
  }
  throw new AnnualProblem('Invalid local time');
}

function addDays(w: Wall, days: number): Wall {
  const d = new Date(Date.UTC(w.y, w.mo - 1, w.d + days));
  return { y: d.getUTCFullYear(), mo: d.getUTCMonth() + 1, d: d.getUTCDate(), h: w.h, mi: w.mi, s: w.s };
}

function dateKey(w: Wall): string {
  return `${w.y}-${String(w.mo).padStart(2, '0')}-${String(w.d).padStart(2, '0')}`;
}

export function validateZone(zone: string): void {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: zone }).format(new Date());
  } catch {
    throw new AnnualProblem('Invalid time zone');
  }
}

function bounds(year: number, startDay: number, zone: string, nowMs: number) {
  if (!Number.isInteger(year) || year < 1901 || year > 9997) throw new AnnualProblem('年度或统计起始日无效。');
  if (!Number.isInteger(startDay) || startDay < 1 || startDay > 28) throw new AnnualProblem('年度或统计起始日无效。');
  const startLocal: Wall = { y: year, mo: 1, d: startDay, h: 0, mi: 0, s: 0 };
  const stopWall: Wall = { y: year + 1, mo: 1, d: startDay, h: 0, mi: 0, s: 0 };
  const start = zonedInstant(startLocal, zone);
  const stop = zonedInstant(stopWall, zone);
  const cutoff = Math.min(stop, nowMs);
  if (cutoff <= start) throw new AnnualEmptyYear('这个统计年还没开始。');
  const priorStart = zonedInstant({ ...startLocal, y: year - 1 }, zone);
  const cutoffParts = localParts(cutoff, zone);
  const lastDay = new Date(Date.UTC(cutoffParts.y - 1, cutoffParts.mo, 0)).getUTCDate();
  const priorCutoffWall: Wall = { ...cutoffParts, y: cutoffParts.y - 1, d: Math.min(cutoffParts.d, lastDay) };
  const priorCutoff = zonedInstant(priorCutoffWall, zone);
  return { start, stop, cutoff, priorStart, priorCutoff };
}

function digitsFor(currency: string): number {
  if ('BIF CLP DJF GNF ISK JPY KMF KRW PYG RWF UGX VND VUV XAF XOF XPF'.split(' ').includes(currency)) return 0;
  if ('BHD IQD JOD KWD LYD OMR TND'.split(' ').includes(currency)) return 3;
  if (currency === 'CLF' || currency === 'UYW') return 4;
  return 2;
}

function money(value: number, scale: number): number {
  if (!Number.isFinite(value) || value < 0 || value > 1e15) throw new AnnualProblem('检测到异常金额，请在原账本核对。');
  return Math.floor(Number((value * scale).toFixed(6)) + 0.5 + 1e-7);
}

function safeLabel(text: string): string {
  const clean = Array.from(String(text)).filter((ch) => {
    const code = ch.codePointAt(0) || 0;
    return code >= 32 && code !== 127;
  }).join('').trim();
  return clean.slice(0, 16) || '未分类';
}

function expenseBreakdown(groups: Map<string, [number, number]>) {
  const ordered = [...groups.entries()].sort((a, b) => (b[1][0] - a[1][0]) || a[0].localeCompare(b[0]));
  let list = ordered;
  if (ordered.length > 5) {
    const combined: [number, number] = [0, 0];
    for (const [, v] of ordered.slice(4)) { combined[0] += v[0]; combined[1] += v[1]; }
    list = [...ordered.slice(0, 4), ['其余分类', combined]];
  }
  return list.map(([name, v]) => ({ name: safeLabel(name), minor: String(v[0]), count: v[1] }));
}

export function buildAnnualStory(
  rows: StoryRow[],
  ledger: { currency: string; month_start_day: number | null },
  year: number,
  zone: string,
  nowMs: number,
  source: 'web' | 'app' = 'web',
  resolveCategory: (row: StoryRow) => string | null = () => null,
) {
  validateZone(zone);
  const startDay = Number(ledger.month_start_day || 1);
  const currency = String(ledger.currency || 'CNY').toUpperCase();
  if (!/^[A-Z]{3}$/.test(currency)) throw new AnnualProblem('无法识别账本币种。');
  const digits = digitsFor(currency);
  const scale = 10 ** digits;
  const { priorStart, priorCutoff, start, cutoff, stop } = bounds(year, startDay, zone, nowMs);

  const totals: [number, number][] = Array.from({ length: 12 }, () => [0, 0]);
  const prior: [number, number] = [0, 0];
  let priorCount = 0;
  const monthlyDays = Array.from({ length: 12 }, () => 0);
  const startWall = localParts(start, zone);
  const stopWall = localParts(stop, zone);
  const totalDays = Math.round((Date.UTC(stopWall.y, stopWall.mo - 1, stopWall.d) - Date.UTC(startWall.y, startWall.mo - 1, startWall.d)) / 86400000);
  const daily = Array.from({ length: totalDays }, () => 0);
  const clock = Array.from({ length: 24 }, () => 0);
  const groups = new Map<string, [number, number]>();
  const stats = { income: 0, expense: 0, excluded: 0, outOfRange: 0, missing: 0, missingPrior: 0, fetched: 0 };

  for (const row of rows) {
    stats.fetched += 1;
    const kind = row.tx_type;
    if (kind !== 'income' && kind !== 'expense') { stats.excluded += 1; continue; }
    const atMs = Date.parse(String(row.happened_at));
    if (!Number.isFinite(atMs)) { stats.outOfRange += 1; continue; }
    const p = localParts(atMs, zone);
    const earlier = atMs >= priorStart && atMs < priorCutoff;
    if (!earlier && !(atMs >= start && atMs < cutoff)) { stats.outOfRange += 1; continue; }
    let value = row.native_amount;
    if (value === null || value === undefined) {
      if (String(row.currency_code || currency).toUpperCase() !== currency) {
        if (earlier) stats.missingPrior += 1; else stats.missing += 1;
        value = 0;
      } else {
        value = Number(row.amount || 0);
      }
    }
    const minor = money(Number(value), scale);
    const k = kind === 'expense' ? 1 : 0;
    if (earlier) {
      prior[k] += minor;
      priorCount += 1;
      continue;
    }
    const m = (p.y - year) * 12 + p.mo - 1 - (p.d < startDay ? 1 : 0);
    const idx = Math.round((Date.UTC(p.y, p.mo - 1, p.d) - Date.UTC(startWall.y, startWall.mo - 1, startWall.d)) / 86400000);
    if (idx < 0 || idx >= daily.length || m < 0 || m >= 12) { stats.outOfRange += 1; continue; }
    if (!daily[idx]) monthlyDays[m] += 1;
    daily[idx] += 1;
    totals[m][k] += minor;
    stats[kind] += 1;
    if (k) {
      clock[p.h] += 1;
      const label = resolveCategory(row) || row.category_name || '未分类';
      const g = groups.get(label) || [0, 0];
      g[0] += minor;
      g[1] += 1;
      groups.set(label, g);
    }
  }

  const sums: [number, number] = [
    totals.reduce((sum, row) => sum + row[0], 0),
    totals.reduce((sum, row) => sum + row[1], 0),
  ];
  if (
    daily.reduce((a, b) => a + b, 0) !== stats.income + stats.expense ||
    monthlyDays.reduce((a, b) => a + b, 0) !== daily.filter((d) => d > 0).length ||
    clock.reduce((a, b) => a + b, 0) !== stats.expense ||
    [...groups.values()].reduce((sum, g) => sum + g[0], 0) !== sums[1]
  ) {
    throw new AnnualProblem('本地汇总交叉核对失败。');
  }
  if (!daily.some((d) => d > 0)) throw new AnnualEmptyYear('所选账本本年度没有可计入统计的收支。');
  if (Math.max(...sums, ...prior) > 2 ** 52) throw new AnnualProblem('合计超出浏览器的安全精度范围。');

  const missing = stats.missing;
  const through = localParts(cutoff - 1, zone);
  return {
    schema: 1,
    source,
    year,
    currency,
    digits,
    zone,
    start: dateKey(startWall),
    firstDay: startDay,
    through: dateKey(through),
    fullYear: cutoff === stop,
    missing,
    days: daily,
    hours: clock,
    entries: daily.reduce((a, b) => a + b, 0),
    active: monthlyDays.reduce((a, b) => a + b, 0),
    incomeCount: stats.income,
    expenseCount: stats.expense,
    monthlyDays,
    monthCount: Array.from({ length: 12 }, (_, i) => i).filter((m) => {
      const monthStart = zonedInstant({ y: year, mo: m + 1, d: startDay, h: 0, mi: 0, s: 0 }, zone);
      return monthStart < cutoff;
    }).length,
    months: missing ? null : totals.map((row) => [String(row[0]), String(row[1])]),
    categories: missing ? [] : expenseBreakdown(groups),
    totals: missing ? null : [String(sums[0]), String(sums[1])],
    previous: priorCount && !missing && !stats.missingPrior ? [String(prior[0]), String(prior[1])] : null,
  };
}

export function annualBounds(year: number, startDay: number, zone: string, nowMs: number) {
  validateZone(zone);
  return bounds(year, startDay, zone, nowMs);
}
