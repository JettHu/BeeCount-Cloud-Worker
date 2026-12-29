/**
 * Cloud recurring rules for the Workers port (BeeCount Cloud 1.12 / App 4.2).
 *
 * Ported behaviour:
 * - CRUD + confirmation preview shared by Web / App
 * - full official DST policy (`skip` / `first` / `second`)
 * - App 4.2 handoff (`migrate`, `local_transactions`, `reviewed_mapping`,
 *   `consumed_through`, `last_generated_date`, `distinct`, `automatic`) with
 *   durable handoff receipts and source references
 * - execution claim state machine (`executing` + revision guard + fixed
 *   transaction id) so overlapping cron ticks emit exactly one transaction
 */
import type { Env } from '../env';
import { all, one, run } from '../lib/db';
import { getLedgerByExternal, type LedgerRow } from '../lib/ledger';
import { HttpError, nowIso, parseJson, sha256Hex, toFloat } from '../lib/util';

export type RuleConfig = {
  name: string;
  transaction: Record<string, any>;
  frequency: 'daily' | 'weekly' | 'monthly' | 'yearly';
  interval: number;
  starts_at: string;
  ends_at: string | null;
  day_of_month: number | null;
  day_of_week: number | null;
  month_of_year: number | null;
  time_zone: string;
  enabled: boolean;
  allow_backfill: boolean;
  dst_policy: 'skip' | 'first' | 'second';
};

export type RuleData = {
  rule: RuleConfig;
  anchor_local: string;
  next_index: number;
  executed_count: number;
  last_due_at?: string | null;
  last_local_generated_date?: string | null;
  execution_owner?: string;
  migration_origin?: Record<string, any>;
  creation_hash?: string;
};

export type Wall = { y: number; mo: number; d: number; h: number; mi: number; s: number };
type LocalOccurrence = { sync_id: string; date: string };

const pad2 = (n: number) => String(n).padStart(2, '0');

/* ------------------------------ time helpers ------------------------------- */

function cleanTz(tz: string): string {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz }).format(new Date());
    return tz;
  } catch {
    throw new HttpError(422, 'Invalid IANA time zone');
  }
}

const formatterCache = new Map<string, Intl.DateTimeFormat>();

export function localParts(ms: number, tz: string): Wall {
  let formatter = formatterCache.get(tz);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('en-CA', {
      timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
    });
    formatterCache.set(tz, formatter);
  }
  const parts = formatter.formatToParts(new Date(ms));
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value || 0);
  return { y: get('year'), mo: get('month'), d: get('day'), h: get('hour'), mi: get('minute'), s: get('second') };
}

function wallFromUtcMs(ms: number): Wall {
  const d = new Date(ms);
  return { y: d.getUTCFullYear(), mo: d.getUTCMonth() + 1, d: d.getUTCDate(), h: d.getUTCHours(), mi: d.getUTCMinutes(), s: d.getUTCSeconds() };
}

function wallToUtcMs(w: Wall): number {
  return Date.UTC(w.y, w.mo - 1, w.d, w.h, w.mi, w.s);
}

function tzOffsetMs(tz: string, ms: number): number {
  const p = localParts(ms, tz);
  return wallToUtcMs(p) - Math.floor(ms / 1000) * 1000;
}

/** All UTC instants whose local wall time equals `w` (0 = DST gap, 2 = ambiguous). */
export function localCandidates(w: Wall, tz: string): number[] {
  const naive = wallToUtcMs(w);
  const offsets = new Set<number>();
  for (const deltaHours of [-36, -12, 0, 12, 36]) {
    offsets.add(tzOffsetMs(tz, naive + deltaHours * 3600_000));
  }
  const out = new Set<number>();
  for (const off of offsets) {
    const t = naive - off;
    const p = localParts(t, tz);
    if (p.y === w.y && p.mo === w.mo && p.d === w.d && p.h === w.h && p.mi === w.mi && p.s === w.s) out.add(t);
  }
  return [...out].sort((a, b) => a - b);
}

function parseWallText(value: string): Wall {
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2}))?)?/.exec(String(value || '').trim());
  if (!m) throw new HttpError(422, 'Invalid starts_at/ends_at date');
  return {
    y: Number(m[1]), mo: Number(m[2]), d: Number(m[3]),
    h: Number(m[4] ?? 0), mi: Number(m[5] ?? 0), s: Number(m[6] ?? 0),
  };
}

function hasExplicitZone(value: string): boolean {
  return /(?:Z|[+-]\d{2}:?\d{2})$/i.test(String(value || '').trim());
}

/**
 * Official `date_boundary` equivalent: date-only or naive local time resolves
 * through the IANA zone (must be unique); explicit offset/Z is an instant.
 * With `end=true`, a date-only value means the start of the following day.
 */
export function parseDateBoundary(value: string, tz: string, end = false): number {
  const v = String(value || '').trim();
  if (hasExplicitZone(v)) {
    const ms = Date.parse(v.replace(' ', 'T'));
    if (!Number.isFinite(ms)) throw new HttpError(422, 'Invalid date');
    return Math.floor(ms / 1000) * 1000;
  }
  let w = parseWallText(v);
  if (end && /^\d{4}-\d{2}-\d{2}$/.test(v)) {
    const d = new Date(Date.UTC(w.y, w.mo - 1, w.d + 1));
    w = { ...w, y: d.getUTCFullYear(), mo: d.getUTCMonth() + 1, d: d.getUTCDate() };
  }
  const candidates = localCandidates(w, tz);
  if (candidates.length !== 1) throw new HttpError(422, 'Ambiguous or nonexistent local time');
  return candidates[0];
}

export function localIso(ms: number, tz: string): string {
  const p = localParts(ms, tz);
  return `${p.y}-${pad2(p.mo)}-${pad2(p.d)}T${pad2(p.h)}:${pad2(p.mi)}:${pad2(p.s)}`;
}

function localIsoOffset(ms: number, tz: string): string {
  const p = localParts(ms, tz);
  const offsetMinutes = Math.round((wallToUtcMs(p) - Math.floor(ms / 1000) * 1000) / 60000);
  const sign = offsetMinutes < 0 ? '-' : '+';
  const abs = Math.abs(offsetMinutes);
  return `${localIso(ms, tz)}${sign}${pad2(Math.floor(abs / 60))}:${pad2(abs % 60)}`;
}

function localDateOf(ms: number, tz: string): string {
  const p = localParts(ms, tz);
  return `${p.y}-${pad2(p.mo)}-${pad2(p.d)}`;
}

function startOfLocalDay(ms: number, tz: string): number {
  const p = localParts(ms, tz);
  const wall = { y: p.y, mo: p.mo, d: p.d, h: 0, mi: 0, s: 0 };
  const candidates = localCandidates(wall, tz);
  if (candidates.length) return candidates[0];
  // Midnight skipped by a DST jump: use the first wall instant of that day.
  for (let h = 1; h < 24; h++) {
    const c = localCandidates({ ...wall, h }, tz);
    if (c.length) return c[0];
  }
  return wallToUtcMs(wall) - tzOffsetMs(tz, ms);
}

function addDaysWall(p: Wall, days: number): Wall {
  const d = new Date(Date.UTC(p.y, p.mo - 1, p.d + days));
  return { y: d.getUTCFullYear(), mo: d.getUTCMonth() + 1, d: d.getUTCDate(), h: p.h, mi: p.mi, s: p.s };
}

/* ---------------------------- schedule calculator -------------------------- */

/** One logical occurrence in wall time, resolved per the official DST policy. */
function occurrence(data: RuleData, index: number): number | null {
  const anchor = parseWallText(data.anchor_local);
  const rule = data.rule;
  const interval = Math.max(1, Number(rule.interval || 1)) * index;
  let local: Wall;
  if (rule.frequency === 'daily' || rule.frequency === 'weekly') {
    const weekly = rule.frequency === 'weekly';
    const anchorDow = new Date(Date.UTC(anchor.y, anchor.mo - 1, anchor.d)).getUTCDay() || 7;
    const weekDay = Number(rule.day_of_week || anchorDow);
    const offset = weekly ? ((weekDay - anchorDow) % 7 + 7) % 7 : 0;
    local = addDaysWall(anchor, interval * (weekly ? 7 : 1) + offset);
  } else {
    const yearly = rule.frequency === 'yearly';
    const month = yearly ? Number(rule.month_of_year || anchor.mo) : anchor.mo;
    const day = Number(rule.day_of_month || anchor.d);
    const firstLast = new Date(Date.UTC(anchor.y, month, 0)).getUTCDate();
    const first: Wall = { ...anchor, mo: month, d: Math.min(day, firstLast) };
    const step = yearly ? 12 : 1;
    const months = interval * step + (wallToUtcMs(first) < wallToUtcMs(anchor) ? step : 0);
    const idx = anchor.y * 12 + (month - 1) + months;
    if (idx < 0 || Math.floor(idx / 12) > 9999) return null;
    const y = Math.floor(idx / 12);
    const mo = ((idx % 12) + 12) % 12 + 1;
    const last = new Date(Date.UTC(y, mo, 0)).getUTCDate();
    local = { ...anchor, y, mo, d: Math.min(day, last) };
  }
  const instants = localCandidates(local, rule.time_zone);
  if (!instants.length) return null;
  if (instants.length === 2) {
    if (rule.dst_policy === 'skip') return null;
    return rule.dst_policy === 'second' ? instants[1] : instants[0];
  }
  return instants[0];
}

function endBoundary(data: RuleData): number | null {
  if (!data.rule.ends_at) return null;
  return parseDateBoundary(data.rule.ends_at, data.rule.time_zone, true);
}

export function nextOccurrence(data: RuleData, index: number, earliestMs?: number): { index: number; due: number | null } {
  const end = endBoundary(data);
  for (let i = index; i < index + 50000; i++) {
    const due = occurrence(data, i);
    if (due === null) continue;
    if (end !== null && due >= end) return { index: i, due: null };
    if (earliestMs === undefined || due >= earliestMs) return { index: i, due };
  }
  throw new HttpError(422, 'Recurring schedule exceeds the supported search range');
}

function previewOccurrences(data: RuleData, count = 5): string[] {
  const out: string[] = [];
  let index = Number(data.next_index || 0);
  for (let i = 0; i < count; i++) {
    const found = nextOccurrence(data, index);
    if (found.due === null) break;
    out.push(localIsoOffset(found.due, data.rule.time_zone));
    index = found.index + 1;
  }
  return out;
}

/* ------------------------------ serialization ------------------------------ */

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((v) => canonicalJson(v === undefined ? null : v)).join(',')}]`;
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).filter((k) => obj[k] !== undefined).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(',')}}`;
}

async function stableHash(value: unknown): Promise<string> {
  return sha256Hex(canonicalJson(value));
}

async function requireRuleLedger(env: Env, userId: string, externalId: string): Promise<LedgerRow> {
  const ledger = await getLedgerByExternal(env, userId, externalId);
  if (!ledger) throw new HttpError(404, 'Ledger not found');
  if (!['owner', 'editor'].includes(ledger.role || 'viewer')) throw new HttpError(403, 'Insufficient ledger role');
  return ledger;
}

async function importedDates(env: Env, ledgerId: string, ruleId?: string): Promise<Record<string, string>> {
  const prefix = 'beecount.recurring.';
  const rows = ruleId
    ? await all<any>(
        env.DB,
        `SELECT source_system, MAX(json_extract(metadata_json, '$.date')) AS day
         FROM mcp_source_references
         WHERE ledger_id = ? AND source_system = ?
         GROUP BY source_system`,
        ledgerId, prefix + ruleId,
      )
    : await all<any>(
        env.DB,
        `SELECT source_system, MAX(json_extract(metadata_json, '$.date')) AS day
         FROM mcp_source_references
         WHERE ledger_id = ? AND source_system LIKE ?
         GROUP BY source_system`,
        ledgerId, prefix + '%',
      );
  const out: Record<string, string> = {};
  for (const row of rows) {
    if (row.day) out[String(row.source_system).slice(prefix.length)] = String(row.day);
  }
  return out;
}

function lastGeneratedLocalDate(data: RuleData, importedDay: string | null | undefined): string | null {
  const localDate = data.last_local_generated_date || importedDay || null;
  let cloudDate: string | null = null;
  if (data.last_due_at && data.rule?.time_zone) {
    const t = Date.parse(data.last_due_at);
    if (Number.isFinite(t)) cloudDate = localDateOf(t, data.rule.time_zone);
  }
  if (localDate && cloudDate) return cloudDate > localDate ? cloudDate : localDate;
  return cloudDate || localDate || null;
}

function rowOut(row: any, importedDay?: string | null) {
  const data = parseJson<RuleData>(row.data_json, { rule: {} } as any);
  const tz = data.rule?.time_zone || 'Asia/Shanghai';
  let nextLocal: string | null = null;
  if (row.next_due_at) {
    const t = Date.parse(row.next_due_at);
    if (Number.isFinite(t)) nextLocal = localIsoOffset(t, tz);
  }
  return {
    id: row.id,
    revision: Number(row.revision || 1),
    status: row.status,
    next_due_at: row.next_due_at || null,
    next_local: nextLocal,
    can_edit: true,
    created_at: row.created_at,
    updated_at: row.updated_at,
    last_generated_local_date: lastGeneratedLocalDate(data, importedDay),
    data: {
      rule: data.rule,
      executed_count: Number(data.executed_count || 0),
      last_due_at: data.last_due_at || undefined,
      anchor_local: data.anchor_local,
      execution_owner: data.execution_owner || 'cloud',
      ...(data.last_local_generated_date ? { last_local_generated_date: data.last_local_generated_date } : {}),
      ...(data.migration_origin ? { migration_origin: data.migration_origin } : {}),
    },
  };
}

/* ------------------------------ rule validation ---------------------------- */

function normalizeRule(input: any): RuleConfig {
  if (!input || typeof input !== 'object') throw new HttpError(422, 'data is required');
  const frequency = String(input.frequency || '');
  if (!['daily', 'weekly', 'monthly', 'yearly'].includes(frequency)) throw new HttpError(422, 'Invalid frequency');
  const name = String(input.name || '').trim();
  if (!name) throw new HttpError(422, 'name is required');
  const timeZone = cleanTz(String(input.time_zone || ''));
  const tx = input.transaction && typeof input.transaction === 'object' && !Array.isArray(input.transaction) ? { ...input.transaction } : null;
  if (!tx) throw new HttpError(422, 'data.transaction is required');
  if (tx.amount === undefined || tx.amount === null || !Number.isFinite(Number(tx.amount))) {
    throw new HttpError(422, 'data.transaction.amount is required');
  }
  const dstPolicy = input.dst_policy == null ? 'skip' : String(input.dst_policy);
  if (!['skip', 'first', 'second'].includes(dstPolicy)) throw new HttpError(422, 'Invalid dst_policy');
  const startsAt = String(input.starts_at || '').trim();
  if (!startsAt) throw new HttpError(422, 'starts_at is required');
  const interval = Number(input.interval ?? 1);
  if (!Number.isInteger(interval) || interval < 1 || interval > 365) throw new HttpError(422, 'Invalid interval');
  const intInRange = (v: any, min: number, max: number) => v == null || (Number.isInteger(Number(v)) && Number(v) >= min && Number(v) <= max);
  if (!intInRange(input.day_of_month, 1, 31)) throw new HttpError(422, 'Invalid day_of_month');
  if (!intInRange(input.day_of_week, 1, 7)) throw new HttpError(422, 'Invalid day_of_week');
  if (!intInRange(input.month_of_year, 1, 12)) throw new HttpError(422, 'Invalid month_of_year');
  return {
    name,
    transaction: tx,
    frequency: frequency as RuleConfig['frequency'],
    interval,
    starts_at: startsAt,
    ends_at: input.ends_at ? String(input.ends_at) : null,
    day_of_month: input.day_of_month == null ? null : Number(input.day_of_month),
    day_of_week: input.day_of_week == null ? null : Number(input.day_of_week),
    month_of_year: input.month_of_year == null ? null : Number(input.month_of_year),
    time_zone: timeZone,
    enabled: input.enabled !== false,
    allow_backfill: input.allow_backfill === true,
    dst_policy: dstPolicy as RuleConfig['dst_policy'],
  };
}

function migrationSignature(rule: RuleConfig) {
  const tx = rule.transaction || {};
  return {
    name: String(rule.name || '').trim().toLowerCase(),
    type: tx.tx_type || tx.type || 'expense',
    amount: toFloat(tx.amount, 0),
    frequency: rule.frequency,
  };
}

function similarSchedule(incoming: any, existing: any): boolean {
  if (!incoming || !existing) return false;
  if (incoming.type !== existing.type) return false;
  const namedMatch = !['', 'expense', 'income', 'transfer'].includes(incoming.name) && incoming.name === existing.name;
  return namedMatch || (Number(incoming.amount) === Number(existing.amount) && incoming.frequency === existing.frequency);
}

function sameSchedule(a: RuleConfig, b: RuleConfig): boolean {
  const keys: (keyof RuleConfig)[] = ['frequency', 'interval', 'starts_at', 'time_zone', 'dst_policy', 'day_of_month', 'month_of_year', 'day_of_week'];
  return keys.every((key) => (a as any)[key] === (b as any)[key]);
}

async function checkRuleTagsAndAccounts(env: Env, userId: string, tx: Record<string, any>, appSchedule: boolean) {
  if (Array.isArray(tx.tag_ids) && tx.tag_ids.length) {
    const ids = [...new Set(tx.tag_ids.map((v: any) => String(v)))];
    const rows = await all<{ sync_id: string }>(env.DB, `SELECT sync_id FROM user_tags WHERE user_id = ?`, userId);
    const known = new Set(rows.map((r) => r.sync_id));
    if (ids.some((id) => !known.has(id))) throw new HttpError(422, 'A recurring tag is not available in this ledger');
  }
  if (appSchedule) {
    const accountIds = [tx.account_id, tx.from_account_id, tx.to_account_id].filter(Boolean).map(String);
    if (accountIds.length) {
      const ph = accountIds.map(() => '?').join(',');
      const hidden = await one<any>(
        env.DB,
        `SELECT sync_id FROM user_accounts WHERE user_id = ? AND sync_id IN (${ph}) AND hidden = 1 LIMIT 1`,
        userId, ...accountIds,
      );
      if (hidden) throw new HttpError(422, 'A recurring account is hidden');
    }
  }
}

/* --------------------------- heartbeat / handoff --------------------------- */

async function sourceRules(env: Env, ledgerId: string, occurrences: LocalOccurrence[]): Promise<Set<string>> {
  const ids = [...new Set(occurrences.map((o) => o.sync_id))];
  const prefix = 'beecount.recurring.';
  const found = new Set<string>();
  for (let i = 0; i < ids.length; i += 80) {
    const page = ids.slice(i, i + 80);
    const rows = await all<any>(
      env.DB,
      `SELECT DISTINCT source_system FROM mcp_source_references
       WHERE ledger_id = ? AND tx_sync_id IN (${page.map(() => '?').join(',')})
         AND source_system LIKE ?`,
      ledgerId, ...page, prefix + '%',
    );
    for (const row of rows) found.add(String(row.source_system).slice(prefix.length));
  }
  return found;
}

async function localPeriods(
  env: Env,
  ledger: LedgerRow,
  userId: string,
  ruleId: string,
  rule: RuleConfig,
  items: LocalOccurrence[],
  commit: boolean,
): Promise<Record<string, string>> {
  if (!items.length) return {};
  const source = 'beecount.recurring.' + ruleId;
  const refs = await all<any>(
    env.DB,
    `SELECT source_id, tx_sync_id, metadata_json FROM mcp_source_references
     WHERE ledger_id = ? AND source_system = ?`,
    ledger.id, source,
  );
  const known = new Set<string>();
  const candidates = new Map<string, Set<string>>();
  const addCandidate = (day: string, sid: string) => {
    const set = candidates.get(day) || new Set<string>();
    set.add(sid);
    candidates.set(day, set);
  };
  for (const ref of refs) {
    known.add(String(ref.tx_sync_id));
    const meta = parseJson<any>(ref.metadata_json, {});
    if (meta?.date) addCandidate(String(meta.date), String(ref.tx_sync_id));
  }
  // Completed Cloud occurrences count even if their ordinary transaction was deleted.
  const executions = await all<any>(
    env.DB,
    `SELECT due_at, tx_sync_id FROM recurring_executions WHERE rule_id = ? AND tx_sync_id IS NOT NULL`,
    ruleId,
  );
  for (const execution of executions) {
    const t = Date.parse(execution.due_at);
    if (!Number.isFinite(t)) continue;
    const sid = String(execution.tx_sync_id);
    known.add(sid);
    addCandidate(localDateOf(t, rule.time_zone), sid);
  }

  const byId = new Map<string, string>();
  const counts = new Map<string, number>();
  for (const item of items) {
    if (byId.has(item.sync_id)) throw new HttpError(409, 'HISTORY_CONFLICT: duplicate transaction identities in local history');
    byId.set(item.sync_id, item.date);
    counts.set(item.date, (counts.get(item.date) || 0) + 1);
  }
  const mappings: Record<string, string> = {};
  for (const [sid, day] of byId) {
    if (known.has(sid)) {
      mappings[sid] = sid;
      continue;
    }
    const matches = candidates.get(day);
    if (!matches || matches.size === 0) {
      mappings[sid] = sid;
      if (commit) {
        const sourceId = 'history:' + (await sha256Hex(sid)).slice(0, 32);
        await run(
          env.DB,
          `INSERT OR IGNORE INTO mcp_source_references
            (ledger_id, source_system, source_id, tx_sync_id, created_by_user_id, metadata_json, created_at)
           VALUES (?,?,?,?,?,?,?)`,
          ledger.id, source, sourceId, sid, userId, JSON.stringify({ date: day }), nowIso(),
        );
      }
      continue;
    }
    if (matches.size !== 1 || (counts.get(day) || 0) !== 1) {
      throw new HttpError(409, 'HISTORY_CONFLICT: several transactions share this date');
    }
    const canonical = [...matches][0];
    const existing = await one<any>(
      env.DB,
      `SELECT sync_id FROM read_tx WHERE ledger_id = ? AND sync_id = ?`,
      ledger.id, sid,
    );
    if (existing) {
      throw new HttpError(409, 'Already synchronized copies for the same period must be reviewed in the ledger');
    }
    mappings[sid] = canonical;
  }
  return mappings;
}

async function handoffUploadState(env: Env, ledgerId: string, mappings: Record<string, string>) {
  const candidates = Object.keys(mappings).filter((sid) => mappings[sid] === sid).sort();
  const uploads: string[] = [];
  const deleted: string[] = [];
  for (let i = 0; i < candidates.length; i += 80) {
    const page = candidates.slice(i, i + 80);
    const ph = page.map(() => '?').join(',');
    const presentRows = await all<any>(
      env.DB,
      `SELECT sync_id FROM read_tx WHERE ledger_id = ? AND sync_id IN (${ph})`,
      ledgerId, ...page,
    );
    const present = new Set(presentRows.map((r) => String(r.sync_id)));
    const missing = page.filter((sid) => !present.has(sid));
    if (!missing.length) continue;
    const mPh = missing.map(() => '?').join(',');
    const changes = await all<any>(
      env.DB,
      `SELECT entity_sync_id, action, change_id FROM sync_changes
       WHERE ledger_id = ? AND entity_type = 'transaction' AND entity_sync_id IN (${mPh})
       ORDER BY change_id`,
      ledgerId, ...missing,
    );
    const latest = new Map<string, string>();
    for (const change of changes) latest.set(String(change.entity_sync_id), String(change.action));
    for (const sid of missing) {
      const lastAction = latest.get(sid);
      if (lastAction === 'delete') deleted.push(sid);
      else if (!lastAction) uploads.push(sid);
    }
  }
  return { required_uploads: uploads, deleted_transactions: deleted };
}

async function handoffReceipt(env: Env, key: string) {
  if (!key) return null;
  const prior = await one<any>(env.DB, `SELECT * FROM mcp_state_records WHERE id = ?`, key);
  if (!prior || prior.kind !== 'recurring_handoff') return null;
  const data = parseJson<any>(prior.data_json, {});
  const transactions = data.transactions || {};
  const state = await handoffUploadState(env, String(prior.ledger_id), transactions);
  return {
    id: data.rule_id,
    handoff_confirmed: true,
    local_transactions: transactions,
    ...state,
  };
}

function mappingHash(mappings: Record<string, string>): Promise<string> {
  return stableHash(mappings);
}

/* --------------------------------- CRUD ----------------------------------- */

export async function listRecurringRules(env: Env, userId: string, externalId: string) {
  const ledger = await requireRuleLedger(env, userId, externalId);
  const rows = await all<any>(
    env.DB,
    `SELECT * FROM mcp_state_records WHERE ledger_id = ? AND user_id = ? AND kind = 'recurring_rule' AND status != 'deleted' ORDER BY created_at, id`,
    ledger.id, userId,
  );
  const imported = await importedDates(env, ledger.id);
  return {
    items: rows.map((row) => rowOut(row, imported[String(row.id)])),
    can_create: true,
    scheduler_enabled: true,
    time_zone: 'Asia/Shanghai',
    tag_ids_supported: true,
  };
}

async function ruleOutById(env: Env, rowId: string, ledgerId: string, timeZone: string) {
  const row = await one<any>(
    env.DB,
    `SELECT * FROM mcp_state_records WHERE id = ? AND ledger_id = ? AND kind = 'recurring_rule'`,
    rowId, ledgerId,
  );
  if (!row) return null;
  const imported = await importedDates(env, ledgerId, rowId);
  return rowOut(row, imported[rowId] || null);
}

export async function changeRecurringRule(env: Env, userId: string, externalId: string, body: any) {
  const ledger = await requireRuleLedger(env, userId, externalId);
  const action = String(body.action || '');
  const confirm = body.confirm === true;
  if (!['create', 'update', 'pause', 'resume', 'delete'].includes(action)) throw new HttpError(422, 'Invalid action');
  const pid = (action === 'create') !== (!body.record_id);
  if (pid) throw new HttpError(422, 'Create requires a new rule; other actions require a record_id');
  const clientId = body.client_id ? String(body.client_id) : null;
  const migrate = body.migrate === true;
  if (action === 'create' && !clientId) throw new HttpError(422, 'client_id required');
  if (action !== 'create' && (body.record_id == null || body.expected_revision == null)) {
    throw new HttpError(422, 'record_id and expected_revision required');
  }
  if (migrate && (!['create', 'update'].includes(action) || !clientId)) {
    throw new HttpError(422, 'A migration requires a stable client_id');
  }
  const expectedRevision = action === 'create' ? null : Number(body.expected_revision);
  if (expectedRevision !== null && (!Number.isInteger(expectedRevision) || expectedRevision < 1)) {
    throw new HttpError(422, 'expected_revision must be >= 1');
  }

  const recordId = action === 'create' ? null : String(body.record_id);
  const localTransactions: LocalOccurrence[] = migrate && Array.isArray(body.local_transactions)
    ? body.local_transactions.map((item: any) => ({
        sync_id: String(item?.sync_id ?? ''),
        date: String(item?.date ?? '').slice(0, 10),
      }))
    : [];
  if (localTransactions.some((item) => !item.sync_id || !/^\d{4}-\d{2}-\d{2}$/.test(item.date))) {
    throw new HttpError(422, 'local_transactions needs sync_id and date');
  }
  if (localTransactions.length > 50000) throw new HttpError(422, 'Too many local transactions');
  const consumedThrough = migrate && body.consumed_through ? String(body.consumed_through).slice(0, 10) : null;
  const lastGeneratedDate = migrate && body.last_generated_date ? String(body.last_generated_date).slice(0, 10) : null;
  const reviewedMapping = migrate && body.reviewed_mapping != null ? String(body.reviewed_mapping) : null;
  const automatic = body.automatic === true;
  const distinct = body.distinct === true;

  const nowMs = Date.now();
  const nowIsoStr = nowIso();
  const handoffKey = migrate && clientId
    ? 'handoff_' + (await sha256Hex(`beecount:handoff:${ledger.id}:${userId}:${clientId}`)).slice(0, 32)
    : null;

  // Replayed handoff receipts return the original rule mapping, refreshed
  // against current upload/delete admission.
  if (handoffKey) {
    const committed = await handoffReceipt(env, handoffKey);
    if (committed) return committed;
  }

  // A transaction already claimed by another rule proves another device
  // adopted this schedule.
  if (migrate && localTransactions.length) {
    const known = await sourceRules(env, ledger.id, localTransactions);
    if (known.size && !(known.size === 1 && known.has(String(recordId)))) {
      if (automatic && !recordId && known.size === 1) {
        const linkedId = [...known][0];
        const linked = await one<any>(
          env.DB,
          `SELECT * FROM mcp_state_records WHERE id = ? AND user_id = ? AND ledger_id = ? AND kind = 'recurring_rule'`,
          linkedId, userId, ledger.id,
        );
        if (linked && linked.status !== 'deleted') {
          if (linked.status === 'executing') throw new HttpError(409, 'OCCURRENCE_PENDING');
          if (confirm) throw new HttpError(409, 'REVISION_CONFLICT: another device adopted this schedule');
          const imported = await importedDates(env, ledger.id, linkedId);
          return { matched_rule: rowOut(linked, imported[linkedId] || null) };
        }
      }
      throw new HttpError(409, 'HISTORY_CONFLICT: some transactions belong to another recurring rule');
    }
  }

  let previous: RuleData | null = null;
  let previousRow: any = null;
  let createId: string | null = null;
  let fingerprint: string | null = null;
  let config: RuleConfig | null = null;
  const hasData = body.data !== undefined && body.data !== null;
  if (hasData) config = normalizeRule(body.data);

  if (action === 'create' && clientId && config) {
    createId = 'rec_' + (await sha256Hex(`beecount:recurring:${ledger.id}:${userId}:${clientId}`)).slice(0, 32);
    fingerprint = await stableHash([config, migrate ? consumedThrough : null]);
    const prior = await one<any>(env.DB, `SELECT * FROM mcp_state_records WHERE id = ?`, createId);
    if (prior && confirm) {
      const priorData = parseJson<RuleData>(prior.data_json, { rule: config } as any);
      if (!priorData.creation_hash) {
        // Rule created by 1.12.0-worker.0 before creation_hash was stored:
        // deterministic id agreement is enough to replay it.
      } else if (priorData.creation_hash !== fingerprint) {
        throw new HttpError(409, 'REVISION_CONFLICT: creation key already used');
      }
      const imported = await importedDates(env, ledger.id, createId);
      return { ...rowOut(prior, imported[createId] || null), next_occurrences: previewOccurrences(priorData) };
    }
  }

  if (recordId) {
    previousRow = await one<any>(
      env.DB,
      `SELECT * FROM mcp_state_records WHERE id = ? AND user_id = ? AND ledger_id = ? AND kind = 'recurring_rule'`,
      recordId, userId, ledger.id,
    );
    if (!previousRow) throw new HttpError(404, 'Record not found');
    if (previousRow.status === 'deleted') throw new HttpError(404, 'Record not found');
    if (expectedRevision !== Number(previousRow.revision)) {
      throw new HttpError(409, 'REVISION_CONFLICT: recurring rule changed');
    }
    if (previousRow.status === 'executing') throw new HttpError(409, 'OCCURRENCE_PENDING');
    previous = parseJson<RuleData>(previousRow.data_json, { rule: {} } as any);
    if (action === 'update' && previousRow.next_due_at) {
      const pending = await one<any>(
        env.DB,
        `SELECT * FROM recurring_executions WHERE rule_id = ? AND due_at = ?`,
        recordId, previousRow.next_due_at,
      );
      if (pending) {
        const tx = await one<any>(
          env.DB,
          `SELECT 1 AS ok FROM read_tx WHERE ledger_id = ? AND sync_id = ?`,
          ledger.id, pending.tx_sync_id,
        );
        const age = nowMs - Date.parse(pending.created_at);
        if (tx || !Number.isFinite(age) || age < 5 * 60_000) {
          throw new HttpError(409, 'OCCURRENCE_PENDING');
        }
      }
    }
  }

  const appSchedule = createId !== null || Boolean(previous?.creation_hash);
  let payload: RuleData;
  let due: number | null;
  let status: string;
  let nextIndex: number;

  if (action === 'create' || action === 'update') {
    if (!config) throw new HttpError(422, 'data is required');
    const tz = config.time_zone;
    const anchorMs = parseDateBoundary(config.starts_at, tz, false);
    if (config.ends_at && parseDateBoundary(config.ends_at, tz, true) <= anchorMs) {
      throw new HttpError(422, 'End must follow start');
    }
    const transaction: Record<string, any> = { ...config.transaction };
    const previousTx = previous?.rule?.transaction || {};
    if (!('tag_ids' in transaction) && transaction.tags === undefined && 'tag_ids' in previousTx) {
      transaction.tag_ids = previousTx.tag_ids;
    }
    config = { ...config, transaction };
    await checkRuleTagsAndAccounts(env, userId, transaction, appSchedule);

    payload = {
      ...(previous || {}),
      rule: config,
      anchor_local: localIso(anchorMs, tz),
      execution_owner: 'cloud',
      executed_count: Number(previous?.executed_count || 0),
      next_index: 0,
    } as RuleData;
    if (migrate && action === 'create') payload.migration_origin = migrationSignature(config);
    if (fingerprint) payload.creation_hash = fingerprint;

    const same = previous ? sameSchedule(previous.rule, config) : false;
    const startIndex = previous && same ? Number(previous.next_index || 0) : 0;
    let earliest: number | undefined = config.allow_backfill || same ? undefined : nowMs;
    if (appSchedule && earliest !== undefined && config.starts_at.length === 10) {
      earliest = startOfLocalDay(earliest, tz);
    }
    if (consumedThrough) {
      const boundary = parseDateBoundary(consumedThrough, tz, true);
      earliest = earliest === undefined ? Math.max(anchorMs, boundary) : Math.max(earliest, anchorMs, boundary);
    }

    // A handoff's consumed_through may only position the first occurrence;
    // actual local or Cloud postings close the rest of their billing period.
    if (migrate || (previous && !same)) {
      let localDay = payload.last_local_generated_date || null;
      if (recordId && !localDay) {
        const imported = await importedDates(env, ledger.id, recordId);
        localDay = imported[recordId] || null;
      }
      if (migrate) {
        const dates = localTransactions.map((item) => item.date).sort();
        const incomingDay = lastGeneratedDate || (dates.length ? dates[dates.length - 1] : null);
        if (incomingDay) {
          localDay = localDay && localDay > incomingDay ? localDay : incomingDay;
        }
      }
      if (localDay) payload.last_local_generated_date = localDay;
      let last: number | null = null;
      if (localDay) last = parseDateBoundary(localDay, tz, false);
      if (payload.last_due_at) {
        const cloudPosting = Date.parse(payload.last_due_at);
        if (Number.isFinite(cloudPosting)) last = last === null ? cloudPosting : Math.max(last, cloudPosting);
      }
      if (last !== null) {
        const p = localParts(last, tz);
        const midnight = { y: p.y, mo: p.mo, d: p.d, h: 0, mi: 0, s: 0 };
        let boundaryWall = midnight;
        if (!previous || previous.rule.frequency === config.frequency) {
          if (config.frequency === 'monthly') {
            boundaryWall = { ...midnight, d: 1, mo: midnight.mo === 12 ? 1 : midnight.mo + 1, y: midnight.mo === 12 ? midnight.y + 1 : midnight.y };
          } else if (config.frequency === 'yearly') {
            boundaryWall = { ...midnight, d: 1, mo: 1, y: midnight.y + 1 };
          } else if (config.frequency === 'weekly') {
            const isoweekday = new Date(Date.UTC(midnight.y, midnight.mo - 1, midnight.d)).getUTCDay() || 7;
            boundaryWall = addDaysWall(midnight, 8 - isoweekday);
          } else {
            boundaryWall = addDaysWall(midnight, 1);
          }
        } else {
          boundaryWall = addDaysWall(midnight, 1);
        }
        const boundaryCandidates = localCandidates(boundaryWall, tz);
        const boundary = boundaryCandidates.length ? boundaryCandidates[0] : wallToUtcMs(boundaryWall) - tzOffsetMs(tz, last);
        earliest = earliest === undefined ? boundary : Math.max(earliest, boundary);
      }
    }
    const found = nextOccurrence(payload, startIndex, earliest);
    nextIndex = found.index;
    due = found.due;
    payload.next_index = nextIndex;
    status = config.enabled && due !== null ? 'active' : (due === null ? 'completed' : 'paused');
  } else {
    if (!previous || !previousRow) throw new HttpError(404, 'Record not found');
    payload = { ...previous };
    let earliest: number | undefined;
    if (appSchedule && action === 'resume' && previousRow.status === 'paused') earliest = nowMs;
    const found = nextOccurrence(payload, Number(payload.next_index || 0), earliest);
    nextIndex = found.index;
    due = found.due;
    payload.next_index = nextIndex;
    payload.rule = { ...payload.rule, enabled: action === 'resume' };
    status = action === 'pause' ? 'paused' : action === 'resume' ? (due !== null ? 'active' : 'completed') : 'deleted';
  }

  // Handoff preview: map local history against rows/occurrences already known.
  let mapping: Record<string, string> = {};
  let deleted: string[] = [];
  if (handoffKey) {
    mapping = await localPeriods(env, ledger, userId, String(recordId || createId), payload.rule, localTransactions, false);
    deleted = (await handoffUploadState(env, ledger.id, mapping)).deleted_transactions;
  }
  const reviewedHash = handoffKey ? await mappingHash(mapping) : null;
  if (confirm && handoffKey && localTransactions.length && reviewedMapping !== reviewedHash) {
    throw new HttpError(409, 'REVISION_CONFLICT: review local transactions again');
  }

  const previews = previewOccurrences(payload);

  if (!confirm) {
    return {
      status: 'confirmation_required',
      next_occurrences: previews,
      local_transactions: mapping,
      deleted_transactions: deleted,
      reviewed_mapping: reviewedHash,
      execution_owner: 'cloud',
      backfill: payload.rule.allow_backfill,
      dst_policy: payload.rule.dst_policy,
    };
  }

  const finishHandoff = async (ruleId: string, revision?: number) => {
    if (!handoffKey) return null;
    const existing = await handoffReceipt(env, handoffKey);
    if (existing) return existing;
    const accepted = await localPeriods(env, ledger, userId, ruleId, payload.rule, localTransactions, true);
    const admission = await handoffUploadState(env, ledger.id, accepted);
    if (canonicalJson(accepted) !== canonicalJson(mapping)) {
      throw new HttpError(409, 'REVISION_CONFLICT: another device handed off this period');
    }
    await run(
      env.DB,
      `INSERT OR IGNORE INTO mcp_state_records
        (id, user_id, ledger_id, kind, revision, status, data_json, next_due_at, created_at, updated_at)
       VALUES (?,?,?,?,?,?,?,?,?,?)`,
      handoffKey, userId, ledger.id, 'recurring_handoff', 1, 'completed',
      JSON.stringify({ rule_id: ruleId, transactions: accepted, ...admission }),
      null, nowIso(), nowIso(),
    );
    return { handoff_confirmed: true, local_transactions: accepted, ...admission };
  };

  if (action === 'create') {
    if (!createId) throw new HttpError(422, 'client_id required');
    if (migrate && !distinct && payload.migration_origin) {
      const rows = await all<any>(
        env.DB,
        `SELECT data_json FROM mcp_state_records
         WHERE ledger_id = ? AND kind = 'recurring_rule' AND status != 'deleted'`,
        ledger.id,
      );
      for (const row of rows) {
        const otherData = parseJson<RuleData>(row.data_json, {} as any);
        if (!otherData?.rule) continue;
        const other = migrationSignature(otherData.rule);
        const origin = otherData.migration_origin || other;
        if (similarSchedule(payload.migration_origin, other) || similarSchedule(payload.migration_origin, origin)) {
          throw new HttpError(409, 'SIMILAR_RULE: review existing rules before creating another');
        }
      }
    }
    const insert = await run(
      env.DB,
      `INSERT OR IGNORE INTO mcp_state_records
        (id,user_id,ledger_id,kind,revision,status,data_json,next_due_at,created_at,updated_at)
       VALUES (?,?,?,'recurring_rule',1,?,?,?,?,?)`,
      createId, userId, ledger.id, status, JSON.stringify(payload),
      due !== null ? new Date(due).toISOString() : null, nowIsoStr, nowIsoStr,
    );
    if (!insert.meta?.changes) {
      const prior = await one<any>(env.DB, `SELECT * FROM mcp_state_records WHERE id = ?`, createId);
      if (prior) {
        const priorData = parseJson<RuleData>(prior.data_json, { rule: config! } as any);
        if (priorData.creation_hash && priorData.creation_hash !== fingerprint) {
          throw new HttpError(409, 'REVISION_CONFLICT: creation key already used');
        }
        const imported = await importedDates(env, ledger.id, createId);
        return { ...rowOut(prior, imported[createId] || null), next_occurrences: previewOccurrences(priorData) };
      }
      throw new HttpError(409, 'REVISION_CONFLICT');
    }
    const handoff = await finishHandoff(createId);
    const imported = await importedDates(env, ledger.id, createId);
    const out = await ruleOutById(env, createId, ledger.id, config!.time_zone);
    return {
      ...(out || {}),
      next_occurrences: previews,
      ...(handoff || {}),
      ...(imported[createId] ? {} : {}),
    };
  }

  const nextDueIso = due !== null ? new Date(due).toISOString() : null;
  const update = await run(
    env.DB,
    `UPDATE mcp_state_records SET data_json=?, next_due_at=?, status=?, revision=revision+1, updated_at=?
     WHERE id=? AND revision=?`,
    JSON.stringify(payload), nextDueIso, status, nowIso(), recordId, previousRow.revision,
  );
  if (!update.meta?.changes) throw new HttpError(409, 'REVISION_CONFLICT: recurring rule changed');
  const handoff = await finishHandoff(String(recordId));
  const out = await ruleOutById(env, String(recordId), ledger.id, payload.rule.time_zone);
  return { ...(out || {}), next_occurrences: previews, ...(handoff || {}) };
}

/* ------------------------------ scheduler --------------------------------- */

async function buildTxPayload(env: Env, ledger: LedgerRow, rule: RuleConfig, dueMs: number): Promise<Record<string, any>> {
  const tx = rule.transaction || {};
  const type = tx.tx_type || tx.type || 'expense';
  const amount = toFloat(tx.amount, 0);
  let categoryName: string | null = tx.category || null;
  let categoryKind: string | null = tx.category_kind || type;
  if (tx.category_id) {
    const c = await one<any>(env.DB, `SELECT name,kind FROM user_categories WHERE user_id=? AND sync_id=?`, ledger.user_id, tx.category_id);
    if (c) { categoryName = c.name; categoryKind = c.kind; }
  }
  let accountName: string | null = tx.account || null;
  if (tx.account_id) {
    const a = await one<any>(env.DB, `SELECT name FROM user_accounts WHERE user_id=? AND sync_id=?`, ledger.user_id, tx.account_id);
    if (a) accountName = a.name;
  }
  let fromName: string | null = tx.from_account || null;
  if (tx.from_account_id) {
    const a = await one<any>(env.DB, `SELECT name FROM user_accounts WHERE user_id=? AND sync_id=?`, ledger.user_id, tx.from_account_id);
    if (a) fromName = a.name;
  }
  let toName: string | null = tx.to_account || null;
  if (tx.to_account_id) {
    const a = await one<any>(env.DB, `SELECT name FROM user_accounts WHERE user_id=? AND sync_id=?`, ledger.user_id, tx.to_account_id);
    if (a) toName = a.name;
  }
  const tagIds = Array.isArray(tx.tag_ids) ? tx.tag_ids : null;
  let tags = tx.tags ?? null;
  if (tagIds?.length) {
    const rows = await all<any>(env.DB, `SELECT sync_id,name FROM user_tags WHERE user_id=?`, ledger.user_id);
    const map = new Map(rows.map((r: any) => [r.sync_id, r.name]));
    tags = tagIds.map((id: string) => map.get(id)).filter(Boolean).join(',');
  }
  const payload: Record<string, any> = {
    syncId: '',
    type,
    amount,
    happenedAt: new Date(dueMs).toISOString(),
    excludeFromStats: !!tx.exclude_from_stats,
    excludeFromBudget: !!tx.exclude_from_budget,
    createdByUserId: ledger.user_id,
    updatedByUserId: ledger.user_id,
  };
  if (tx.note) payload.note = tx.note;
  if (tx.category_id) payload.categoryId = tx.category_id;
  if (categoryName) payload.categoryName = categoryName;
  if (categoryKind) payload.categoryKind = categoryKind;
  if (tx.account_id) payload.accountId = tx.account_id;
  if (accountName) payload.accountName = accountName;
  if (tx.from_account_id) payload.fromAccountId = tx.from_account_id;
  if (fromName) payload.fromAccountName = fromName;
  if (tx.to_account_id) payload.toAccountId = tx.to_account_id;
  if (toName) payload.toAccountName = toName;
  if (tags) payload.tags = Array.isArray(tags) ? tags.join(',') : tags;
  if (tagIds?.length) payload.tagIds = tagIds;
  if (tx.currency) payload.currencyCode = String(tx.currency).toUpperCase();
  if (tx.native_amount != null) payload.nativeAmount = toFloat(tx.native_amount, 0);
  return payload;
}

async function advanceRule(
  env: Env,
  row: any,
  data: RuleData,
  dueIso: string,
  claimTime: string,
  nextIndex: number,
  nextDue: number | null,
  txId: string,
): Promise<void> {
  const nextData: RuleData = {
    ...data,
    next_index: nextIndex,
    executed_count: Number(data.executed_count || 0) + 1,
    last_due_at: dueIso,
    last_operation_id: txId,
  } as RuleData;
  const status = nextDue === null ? 'completed' : 'active';
  await run(
    env.DB,
    `UPDATE mcp_state_records SET data_json=?, next_due_at=?, status=?, revision=revision+1, updated_at=?
     WHERE id=? AND revision=? AND status='executing' AND updated_at=?`,
    JSON.stringify(nextData), nextDue !== null ? new Date(nextDue).toISOString() : null,
    status, nowIso(), row.id, row.revision, claimTime,
  );
}

async function revertClaim(env: Env, rowId: string, revision: number, claimTime: string, status = 'active'): Promise<void> {
  await run(
    env.DB,
    `UPDATE mcp_state_records SET status=?, updated_at=? WHERE id=? AND revision=? AND status='executing' AND updated_at=?`,
    status, nowIso(), rowId, revision, claimTime,
  );
}

export async function runDueRecurring(env: Env): Promise<{ processed: number; errors: number }> {
  const now = Date.now();
  const nowStr = new Date(now).toISOString();
  const staleCutoff = new Date(now - 5 * 60_000).toISOString();
  const rows = await all<any>(
    env.DB,
    `SELECT * FROM mcp_state_records
     WHERE kind='recurring_rule' AND next_due_at IS NOT NULL AND next_due_at <= ?
       AND (status='active' OR (status='executing' AND updated_at < ?))
     ORDER BY next_due_at LIMIT 50`,
    nowStr, staleCutoff,
  );
  let processed = 0;
  let errors = 0;
  const { emitLedger } = await import('../routes/write');
  for (const row of rows) {
    let claimedRow = false;
    try {
      const data = parseJson<RuleData>(row.data_json, { rule: {} } as any);
      if (!data.rule?.time_zone || !Number.isFinite(Date.parse(row.next_due_at))) continue;
      const found = nextOccurrence(data, Number(data.next_index || 0));
      if (found.due === null || found.due > now) {
        // Nothing actually due yet (stale next_due_at); put the rule back.
        if (row.status === 'executing') await revertClaim(env, row.id, row.revision, row.updated_at);
        continue;
      }
      const dueMs = found.due;
      const dueIso = new Date(dueMs).toISOString();
      const claimTime = nowIso();

      // Commit the claim: only one worker holds a revision in `executing`.
      const claim = await run(
        env.DB,
        `UPDATE mcp_state_records SET status='executing', updated_at=?
         WHERE id=? AND revision=? AND next_due_at=?
           AND (status='active' OR (status='executing' AND updated_at < ?))`,
        claimTime, row.id, row.revision, row.next_due_at, staleCutoff,
      );
      if (!claim.meta?.changes) continue;
      claimedRow = true;

      const txId = 'rec_' + (await sha256Hex(`${row.id}:${dueIso}`)).slice(0, 32);
      const existing = await one<any>(
        env.DB,
        `SELECT * FROM recurring_executions WHERE rule_id=? AND due_at=?`,
        row.id, dueIso,
      );
      if (existing) {
        const tx = await one<any>(
          env.DB,
          `SELECT 1 AS ok FROM read_tx WHERE ledger_id=? AND sync_id=?`,
          row.ledger_id, txId,
        );
        if (tx) {
          // Crash after the transaction was written but before the rule advanced.
          const nextFound = nextOccurrence(data, found.index + 1);
          await advanceRule(env, row, data, dueIso, claimTime, nextFound.index, nextFound.due, txId);
          processed++;
          claimedRow = false;
          continue;
        }
        const age = now - Date.parse(existing.created_at);
        if (!Number.isFinite(age) || age < 5 * 60_000) {
          await revertClaim(env, row.id, row.revision, claimTime);
          claimedRow = false;
          continue;
        }
        await run(env.DB, `DELETE FROM recurring_executions WHERE rule_id=? AND due_at=?`, row.id, dueIso);
      }
      const insertExec = await run(
        env.DB,
        `INSERT OR IGNORE INTO recurring_executions (rule_id,due_at,tx_sync_id,created_at) VALUES (?,?,?,?)`,
        row.id, dueIso, txId, nowIso(),
      );
      if (!insertExec.meta?.changes) {
        await revertClaim(env, row.id, row.revision, claimTime);
        claimedRow = false;
        continue;
      }

      const ledger = await one<any>(env.DB, `SELECT * FROM ledgers WHERE id=? AND deleted_at IS NULL`, row.ledger_id);
      const user = await one<any>(env.DB, `SELECT id FROM users WHERE id=? AND is_enabled=1`, row.user_id);
      if (!ledger || !user) {
        await run(env.DB, `DELETE FROM recurring_executions WHERE rule_id=? AND due_at=?`, row.id, dueIso);
        await revertClaim(env, row.id, row.revision, claimTime);
        claimedRow = false;
        continue;
      }
      const payload = await buildTxPayload(env, ledger as LedgerRow, data.rule, dueMs);
      payload.syncId = txId;
      try {
        // `creation_hash` marks rules created by App/Web; MCP-created rules do
        // not exist in this Worker yet, so no extra MCP tag is added here.
        await emitLedger(env, ledger as LedgerRow, row.user_id, 'transaction', txId, 'upsert', payload, 'recurring-scheduler');
      } catch (err) {
        const tx = await one<any>(env.DB, `SELECT 1 AS ok FROM read_tx WHERE ledger_id=? AND sync_id=?`, row.ledger_id, txId);
        if (!tx) {
          await run(env.DB, `DELETE FROM recurring_executions WHERE rule_id=? AND due_at=?`, row.id, dueIso);
          await revertClaim(env, row.id, row.revision, claimTime);
          claimedRow = false;
          throw err;
        }
      }
      const nextFound = nextOccurrence(data, found.index + 1);
      await advanceRule(env, row, data, dueIso, claimTime, nextFound.index, nextFound.due, txId);
      claimedRow = false;
      processed++;
    } catch (err) {
      errors++;
      console.error('recurring tick failed', row.id, String((err as Error)?.message || err));
    }
  }
  return { processed, errors };
}
