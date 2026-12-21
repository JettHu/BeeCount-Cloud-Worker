/**
 * Cloud recurring rules for the Workers port (BeeCount Cloud 1.11/1.12).
 *
 * This is a deliberately small, D1/Cron-friendly implementation:
 * - CRUD + confirmation preview shared by Web/App
 * - DST-aware local wall-time conversion for occurrences; DST gap is skipped
 * - cron claims each due occurrence in `recurring_executions`, then writes an
 *   ordinary transaction through emitLedger (same sync stream as App)
 *
 * Not ported: App 4.2 migration handoff (`migrate/local_transactions`) and
 * the full official DST policy/backfill/history conflict rules. Those are
 * documented in docs/UPGRADE_1.12.0.md.
 */
import type { Env } from '../env';
import { getLedgerByExternal, type LedgerRow } from '../lib/ledger';
import { HttpError, nowIso, parseJson, toFloat } from '../lib/util';

export type RuleConfig = {
  name: string;
  transaction: Record<string, any>;
  frequency: 'daily' | 'weekly' | 'monthly' | 'yearly';
  interval?: number;
  starts_at: string;
  ends_at?: string | null;
  day_of_month?: number | null;
  day_of_week?: number | null;
  month_of_year?: number | null;
  time_zone: string;
  enabled?: boolean;
  allow_backfill?: boolean;
  dst_policy?: 'skip' | 'first' | 'second';
};

export type RuleData = {
  rule: RuleConfig;
  anchor_local: string;
  next_index: number;
  executed_count: number;
  last_due_at?: string | null;
  creation_hash?: string;
};

function nowMs(): number {
  return Date.now();
}

function cleanTz(tz: string): string {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz }).format(new Date());
    return tz;
  } catch {
    throw new HttpError(422, 'Invalid IANA time zone');
  }
}

function localParts(ms: number, tz: string) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
  }).formatToParts(new Date(ms));
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value || 0);
  return { y: get('year'), mo: get('month'), d: get('day'), h: get('hour'), mi: get('minute'), s: get('second') };
}

function offsetMs(tz: string, ms: number): number {
  const p = localParts(ms, tz);
  return Date.UTC(p.y, p.mo - 1, p.d, p.h, p.mi, p.s) - Math.floor(ms / 1000) * 1000;
}

function localToUtc(y: number, mo: number, d: number, h: number, mi: number, s: number, tz: string): number | null {
  const naive = Date.UTC(y, mo - 1, d, h, mi, s);
  let guess = naive;
  for (let i = 0; i < 3; i++) guess = naive - offsetMs(tz, guess);
  // Reject DST gaps: the instant must round-trip to the same wall time.
  const back = localParts(guess, tz);
  if (back.y !== y || back.mo !== mo || back.d !== d || back.h !== h || back.mi !== mi) return null;
  return guess;
}

function parseWall(value: string): { y: number; mo: number; d: number; h: number; mi: number; s: number } {
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2}))?)?/.exec(String(value || ''));
  if (!m) throw new HttpError(422, 'Invalid starts_at/ends_at date');
  return {
    y: Number(m[1]), mo: Number(m[2]), d: Number(m[3]),
    h: Number(m[4] ?? 0), mi: Number(m[5] ?? 0), s: Number(m[6] ?? 0),
  };
}

function addDays(p: { y: number; mo: number; d: number; h: number; mi: number; s: number }, days: number) {
  const d = new Date(Date.UTC(p.y, p.mo - 1, p.d + days, p.h, p.mi, p.s));
  return { y: d.getUTCFullYear(), mo: d.getUTCMonth() + 1, d: d.getUTCDate(), h: d.getUTCHours(), mi: d.getUTCMinutes(), s: d.getUTCSeconds() };
}

function occurrence(data: RuleData, index: number): number | null {
  const anchor = parseWall(data.anchor_local);
  const rule = data.rule;
  const interval = Math.max(1, Number(rule.interval || 1)) * index;
  let local: { y: number; mo: number; d: number; h: number; mi: number; s: number };
  if (rule.frequency === 'daily' || rule.frequency === 'weekly') {
    const weekly = rule.frequency === 'weekly';
    const weekDay = Number(rule.day_of_week || ((new Date(Date.UTC(anchor.y, anchor.mo - 1, anchor.d)).getUTCDay() || 7)));
    const anchorDow = new Date(Date.UTC(anchor.y, anchor.mo - 1, anchor.d)).getUTCDay() || 7;
    const offset = weekly ? ((weekDay - anchorDow) % 7 + 7) % 7 : 0;
    local = addDays(anchor, interval * (weekly ? 7 : 1) + offset);
  } else {
    const yearly = rule.frequency === 'yearly';
    const month = yearly ? Number(rule.month_of_year || anchor.mo) : anchor.mo;
    const day = Number(rule.day_of_month || anchor.d);
    const lastDay = new Date(Date.UTC(anchor.y, month, 0)).getUTCDate();
    const first = { ...anchor, mo: month, d: Math.min(day, lastDay) };
    let months = interval * (yearly ? 12 : 1);
    const firstMs = Date.UTC(first.y, first.mo - 1, first.d, first.h, first.mi, first.s);
    const anchorMs = Date.UTC(anchor.y, anchor.mo - 1, anchor.d, anchor.h, anchor.mi, anchor.s);
    if (firstMs < anchorMs) months += yearly ? 12 : 1;
    const idx = anchor.y * 12 + (month - 1) + months;
    const y = Math.floor(idx / 12);
    const mo = (idx % 12 + 12) % 12 + 1;
    const last = new Date(Date.UTC(y, mo, 0)).getUTCDate();
    local = { ...anchor, y, mo, d: Math.min(day, last) };
  }
  return localToUtc(local.y, local.mo, local.d, local.h, local.mi, local.s, rule.time_zone);
}

function endBoundary(data: RuleData): number | null {
  if (!data.rule.ends_at) return null;
  const p = parseWall(data.rule.ends_at);
  return localToUtc(p.y, p.mo, p.d, 23, 59, 59, data.rule.time_zone);
}

function nextOccurrence(data: RuleData, index: number, earliestMs?: number) {
  const end = endBoundary(data);
  for (let i = index; i < index + 50000; i++) {
    const due = occurrence(data, i);
    if (due === null) continue;
    if (end !== null && due > end) return { index: i, due: null };
    if (earliestMs === undefined || due >= earliestMs) return { index: i, due };
  }
  throw new HttpError(422, 'Recurring schedule exceeds the supported search range');
}

export function localIso(ms: number, tz: string): string {
  const p = localParts(ms, tz);
  const pad2 = (n: number) => String(n).padStart(2, '0');
  return `${p.y}-${pad2(p.mo)}-${pad2(p.d)}T${pad2(p.h)}:${pad2(p.mi)}:${pad2(p.s)}`;
}

function preview(data: RuleData, count = 5): string[] {
  const out: string[] = [];
  let index = data.next_index;
  for (let i = 0; i < count; i++) {
    const found = nextOccurrence(data, index);
    if (found.due === null) break;
    out.push(localIso(found.due, data.rule.time_zone));
    index = found.index + 1;
  }
  return out;
}

async function requireRuleLedger(env: Env, userId: string, externalId: string): Promise<LedgerRow> {
  const ledger = await getLedgerByExternal(env, userId, externalId);
  if (!ledger) throw new HttpError(404, 'Ledger not found');
  if (!['owner', 'editor'].includes(ledger.role || 'viewer')) throw new HttpError(403, 'Insufficient ledger role');
  return ledger;
}

function rowOut(row: any, timeZone: string) {
  const data = parseJson<RuleData>(row.data_json, { rule: {} } as any);
  const tz = data.rule?.time_zone || timeZone;
  let nextLocal: string | null = null;
  if (row.next_due_at) {
    try { nextLocal = localIso(Date.parse(row.next_due_at), tz); } catch { /* ignore */ }
  }
  return {
    id: row.id,
    revision: Number(row.revision || 1),
    status: row.status,
    next_due_at: row.next_due_at,
    next_local: nextLocal,
    can_edit: true,
    last_generated_local_date: data.last_due_at ? localIso(Date.parse(data.last_due_at), tz).slice(0, 10) : null,
    data: {
      rule: data.rule,
      executed_count: Number(data.executed_count || 0),
      last_due_at: data.last_due_at || undefined,
      anchor_local: data.anchor_local,
    },
  };
}

function normalizeRule(input: any): RuleConfig {
  if (!input || typeof input !== 'object') throw new HttpError(422, 'data is required');
  const frequency = String(input.frequency || '');
  if (!['daily', 'weekly', 'monthly', 'yearly'].includes(frequency)) throw new HttpError(422, 'Invalid frequency');
  const name = String(input.name || '').trim();
  if (!name) throw new HttpError(422, 'name is required');
  const timeZone = cleanTz(String(input.time_zone || ''));
  const tx = input.transaction && typeof input.transaction === 'object' ? input.transaction : null;
  if (!tx) throw new HttpError(422, 'data.transaction is required');
  return {
    name,
    transaction: tx,
    frequency: frequency as RuleConfig['frequency'],
    interval: Math.max(1, Math.min(365, Number(input.interval || 1))),
    starts_at: String(input.starts_at || ''),
    ends_at: input.ends_at ? String(input.ends_at) : null,
    day_of_month: input.day_of_month == null ? null : Number(input.day_of_month),
    day_of_week: input.day_of_week == null ? null : Number(input.day_of_week),
    month_of_year: input.month_of_year == null ? null : Number(input.month_of_year),
    time_zone: timeZone,
    enabled: input.enabled !== false,
    allow_backfill: input.allow_backfill === true,
    dst_policy: input.dst_policy || 'skip',
  };
}

function initialData(rule: RuleConfig, prev?: RuleData): RuleData {
  const starts = parseWall(rule.starts_at);
  const anchorMs = localToUtc(starts.y, starts.mo, starts.d, starts.h, starts.mi, starts.s, rule.time_zone);
  if (anchorMs === null) throw new HttpError(422, 'starts_at falls in a DST gap');
  const anchorLocal = localIso(anchorMs, rule.time_zone);
  return {
    rule,
    anchor_local: anchorLocal,
    next_index: 0,
    executed_count: Number(prev?.executed_count || 0),
    last_due_at: prev?.last_due_at || null,
  };
}

export async function listRecurringRules(env: Env, userId: string, externalId: string) {
  const ledger = await requireRuleLedger(env, userId, externalId);
  const rows = await env.DB.prepare(
    `SELECT * FROM mcp_state_records WHERE ledger_id = ? AND user_id = ? AND kind = 'recurring_rule' AND status != 'deleted' ORDER BY created_at, id`,
  ).bind(ledger.id, userId).all<any>();
  const timeZone = 'Asia/Shanghai';
  return {
    items: (rows.results || []).map((row) => rowOut(row, timeZone)),
    can_create: true,
    scheduler_enabled: true,
    time_zone: timeZone,
    tag_ids_supported: true,
  };
}

export async function changeRecurringRule(env: Env, userId: string, externalId: string, body: any) {
  const ledger = await requireRuleLedger(env, userId, externalId);
  const action = String(body.action || '');
  const confirm = body.confirm === true;
  if (!['create', 'update', 'pause', 'resume', 'delete'].includes(action)) throw new HttpError(422, 'Invalid action');
  const now = nowMs();
  const nowIsoStr = nowIso();

  if (action === 'create') {
    if (!body.client_id) throw new HttpError(422, 'client_id required');
    const rule = normalizeRule(body.data);
    const id = 'rec_' + (await sha256Hex(`${ledger.id}:${userId}:${body.client_id}`)).slice(0, 32);
    const existing = await env.DB.prepare(`SELECT * FROM mcp_state_records WHERE id = ?`).bind(id).first<any>();
    if (existing && confirm) return { ...rowOut(existing, rule.time_zone), next_occurrences: preview(parseJson<RuleData>(existing.data_json, {} as any)) };
    const data = initialData(rule);
    const earliest = rule.allow_backfill ? undefined : now;
    const found = nextOccurrence(data, 0, earliest);
    data.next_index = found.index;
    const previews = preview({ ...data, next_index: found.index });
    if (!confirm) return { status: 'confirmation_required', next_occurrences: previews };
    const status = rule.enabled && found.due !== null ? 'active' : (found.due === null ? 'completed' : 'paused');
    await env.DB.prepare(
      `INSERT OR REPLACE INTO mcp_state_records (id,user_id,ledger_id,kind,revision,status,data_json,next_due_at,created_at,updated_at)
       VALUES (?,?,?,'recurring_rule',1,?,?,?,?,?)`,
    ).bind(id, userId, ledger.id, status, JSON.stringify(data), found.due ? new Date(found.due).toISOString() : null, nowIsoStr, nowIsoStr).run();
    return { status: 'ok', id, revision: 1, next_occurrences: previews };
  }

  const id = String(body.record_id || '');
  if (!id) throw new HttpError(422, 'record_id required');
  const row = await env.DB.prepare(`SELECT * FROM mcp_state_records WHERE id = ? AND user_id = ? AND ledger_id = ? AND kind = 'recurring_rule'`).bind(id, userId, ledger.id).first<any>();
  if (!row || row.status === 'deleted') throw new HttpError(404, 'Record not found');
  if (body.expected_revision != null && Number(row.revision) !== Number(body.expected_revision)) throw new HttpError(409, 'REVISION_CONFLICT: recurring rule changed');
  const prev = parseJson<RuleData>(row.data_json, { rule: {} } as any);

  if (action === 'delete') {
    if (!confirm) return { status: 'confirmation_required', next_occurrences: [] };
    await env.DB.prepare(`UPDATE mcp_state_records SET status='deleted', revision=revision+1, updated_at=? WHERE id=? AND revision=?`).bind(nowIsoStr, id, row.revision).run();
    return { status: 'ok', next_occurrences: [] };
  }
  if (action === 'pause' || action === 'resume') {
    const enabled = action === 'resume';
    const data: RuleData = { ...prev, rule: { ...prev.rule, enabled } };
    let nextDue: string | null = row.next_due_at;
    let status = enabled ? 'active' : 'paused';
    let nextIndex = Number(prev.next_index || 0);
    if (enabled) {
      const found = nextOccurrence(data, nextIndex, now);
      nextIndex = found.index;
      nextDue = found.due ? new Date(found.due).toISOString() : null;
      status = found.due ? 'active' : 'completed';
    }
    data.next_index = nextIndex;
    await env.DB.prepare(`UPDATE mcp_state_records SET data_json=?, next_due_at=?, status=?, revision=revision+1, updated_at=? WHERE id=? AND revision=?`)
      .bind(JSON.stringify(data), nextDue, status, nowIsoStr, id, row.revision).run();
    return { status: 'ok', next_occurrences: preview(data) };
  }

  if (action === 'update') {
    const rule = normalizeRule(body.data);
    const data = initialData(rule, prev);
    const earliest = rule.allow_backfill ? undefined : now;
    const found = nextOccurrence(data, 0, earliest);
    data.next_index = found.index;
    const previews = preview(data);
    if (!confirm) return { status: 'confirmation_required', next_occurrences: previews };
    const status = rule.enabled && found.due !== null ? 'active' : (found.due === null ? 'completed' : 'paused');
    await env.DB.prepare(`UPDATE mcp_state_records SET data_json=?, next_due_at=?, status=?, revision=revision+1, updated_at=? WHERE id=? AND revision=?`)
      .bind(JSON.stringify(data), found.due ? new Date(found.due).toISOString() : null, status, nowIsoStr, id, row.revision).run();
    return { status: 'ok', id, revision: Number(row.revision) + 1, next_occurrences: previews };
  }
  throw new HttpError(422, 'Unsupported action');
}

async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

async function buildTxPayload(env: Env, ledger: LedgerRow, rule: RuleConfig, dueMs: number): Promise<Record<string, any>> {
  const tx = rule.transaction || {};
  const type = tx.tx_type || tx.type || 'expense';
  const amount = toFloat(tx.amount, 0);
  let categoryName: string | null = tx.category || null;
  let categoryKind: string | null = tx.category_kind || type;
  if (tx.category_id) {
    const c = await env.DB.prepare(`SELECT name,kind FROM user_categories WHERE user_id=? AND sync_id=?`).bind(ledger.user_id, tx.category_id).first<any>();
    if (c) { categoryName = c.name; categoryKind = c.kind; }
  }
  let accountName: string | null = tx.account || null;
  if (tx.account_id) {
    const a = await env.DB.prepare(`SELECT name FROM user_accounts WHERE user_id=? AND sync_id=?`).bind(ledger.user_id, tx.account_id).first<any>();
    if (a) accountName = a.name;
  }
  let fromName: string | null = tx.from_account || null;
  if (tx.from_account_id) {
    const a = await env.DB.prepare(`SELECT name FROM user_accounts WHERE user_id=? AND sync_id=?`).bind(ledger.user_id, tx.from_account_id).first<any>();
    if (a) fromName = a.name;
  }
  let toName: string | null = tx.to_account || null;
  if (tx.to_account_id) {
    const a = await env.DB.prepare(`SELECT name FROM user_accounts WHERE user_id=? AND sync_id=?`).bind(ledger.user_id, tx.to_account_id).first<any>();
    if (a) toName = a.name;
  }
  const tagIds = Array.isArray(tx.tag_ids) ? tx.tag_ids : null;
  let tags = tx.tags ?? null;
  if (tagIds?.length) {
    const rows = await env.DB.prepare(`SELECT sync_id,name FROM user_tags WHERE user_id=?`).bind(ledger.user_id).all<any>();
    const map = new Map((rows.results || []).map((r: any) => [r.sync_id, r.name]));
    tags = tagIds.map((id: string) => map.get(id)).filter(Boolean).join(',');
  }
  const payload: Record<string, any> = {
    syncId: '', // filled by caller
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

async function advanceRule(env: Env, row: any, data: RuleData, dueIso: string): Promise<void> {
  const found = nextOccurrence(data, Number(data.next_index || 0) + 1);
  const nextData: RuleData = {
    ...data,
    next_index: found.index,
    executed_count: Number(data.executed_count || 0) + 1,
    last_due_at: dueIso,
  };
  const status = found.due === null ? 'completed' : 'active';
  await env.DB.prepare(
    `UPDATE mcp_state_records SET data_json=?, next_due_at=?, status=?, revision=revision+1, updated_at=?
     WHERE id=? AND revision=?`,
  ).bind(JSON.stringify(nextData), found.due ? new Date(found.due).toISOString() : null, status, nowIso(), row.id, row.revision).run();
}

export async function runDueRecurring(env: Env): Promise<{ processed: number; errors: number }> {
  const now = nowMs();
  const rows = await env.DB.prepare(
    `SELECT * FROM mcp_state_records WHERE kind='recurring_rule' AND status='active' AND next_due_at IS NOT NULL AND next_due_at <= ? ORDER BY next_due_at LIMIT 50`,
  ).bind(new Date(now).toISOString()).all<any>();
  let processed = 0;
  let errors = 0;
  const { emitLedger } = await import('../routes/write');
  for (const row of rows.results || []) {
    try {
      const data = parseJson<RuleData>(row.data_json, { rule: {} } as any);
      if (!data.rule?.time_zone) continue;
      const dueMs = Date.parse(row.next_due_at);
      if (!Number.isFinite(dueMs) || dueMs > now) continue;
      const dueIso = new Date(dueMs).toISOString();
      const txId = 'rec_' + (await sha256Hex(`${row.id}:${dueIso}`)).slice(0, 32);
      // Claim the occurrence. If a previous crash claimed it but never wrote the
      // transaction, allow a retry after five minutes.
      const existing = await env.DB.prepare(`SELECT * FROM recurring_executions WHERE rule_id=? AND due_at=?`).bind(row.id, dueIso).first<any>();
      if (existing) {
        const tx = await env.DB.prepare(`SELECT 1 AS ok FROM read_tx WHERE ledger_id=? AND sync_id=?`).bind(row.ledger_id, txId).first<any>();
        if (tx) {
          // Crash after the transaction was written but before the rule advanced.
          await advanceRule(env, row, data, dueIso);
          processed++;
          continue;
        }
        if (Date.parse(existing.created_at) > now - 5 * 60_000) continue;
        await env.DB.prepare(`DELETE FROM recurring_executions WHERE rule_id=? AND due_at=?`).bind(row.id, dueIso).run();
      }
      const claim = await env.DB.prepare(`INSERT OR IGNORE INTO recurring_executions (rule_id,due_at,tx_sync_id,created_at) VALUES (?,?,?,?)`)
        .bind(row.id, dueIso, txId, nowIso()).run();
      if (!claim.meta?.changes) continue;

      const ledger = await env.DB.prepare(`SELECT * FROM ledgers WHERE id=? AND deleted_at IS NULL`).bind(row.ledger_id).first<any>();
      const user = await env.DB.prepare(`SELECT id FROM users WHERE id=? AND is_enabled=1`).bind(row.user_id).first<any>();
      if (!ledger || !user) {
        await env.DB.prepare(`DELETE FROM recurring_executions WHERE rule_id=? AND due_at=?`).bind(row.id, dueIso).run();
        continue;
      }
      const payload = await buildTxPayload(env, ledger as LedgerRow, data.rule, dueMs);
      payload.syncId = txId;
      try {
        await emitLedger(env, ledger as LedgerRow, row.user_id, 'transaction', txId, 'upsert', payload, 'recurring-scheduler');
      } catch (err) {
        await env.DB.prepare(`DELETE FROM recurring_executions WHERE rule_id=? AND due_at=?`).bind(row.id, dueIso).run();
        throw err;
      }

      await advanceRule(env, row, data, dueIso);
      processed++;
    } catch (err) {
      errors++;
      console.error('recurring tick failed', row.id, String((err as Error)?.message || err));
    }
  }
  return { processed, errors };
}
