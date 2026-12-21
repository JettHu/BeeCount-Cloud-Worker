import { SELF, env } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';

const BASE = 'https://example.com/api/v1';

async function call(path: string, init: RequestInit = {}, token?: string) {
  const headers = new Headers(init.headers);
  if (token) headers.set('authorization', `Bearer ${token}`);
  if (init.body && !headers.has('content-type') && typeof init.body === 'string') headers.set('content-type', 'application/json');
  const res = await SELF.fetch(`${BASE}${path}`, { ...init, headers });
  const text = await res.text();
  let body: any = null;
  try { body = text ? JSON.parse(text) : null; } catch { body = text; }
  return { status: res.status, body };
}

let seq = 0;
async function setup(prefix: string) {
  seq += 1;
  const reg = await call('/auth/register', {
    method: 'POST',
    body: JSON.stringify({
      email: `${prefix}-${seq}@example.com`, password: 'secret123',
      client_type: 'web', device_name: `${prefix}-web`, platform: 'web',
    }),
  });
  expect(reg.status).toBe(200);
  const token = reg.body.access_token as string;
  const device = reg.body.device_id as string;
  const ledger = `${prefix}${seq}`;
  expect((await call('/write/ledgers', {
    method: 'POST', body: JSON.stringify({ ledger_id: ledger, ledger_name: ledger, currency: 'CNY' }),
  }, token)).status).toBe(200);
  return { token, device, ledger };
}

function ruleData(overrides: Record<string, any> = {}) {
  return {
    name: 'QA rent',
    transaction: { tx_type: 'expense', amount: 32, note: 'rent' },
    frequency: 'monthly',
    interval: 1,
    starts_at: '2030-01-01',
    day_of_month: 5,
    time_zone: 'UTC',
    enabled: true,
    ...overrides,
  };
}

function pushBody(device: string, changes: any[], returnResults = true) {
  return JSON.stringify({ device_id: device, return_results: returnResults, changes });
}

describe('1.12 recurring handoff, DST and sync completion', () => {
  it('advertises recurring_rules_v1 capability', async () => {
    const version = await call('/version');
    expect(version.status).toBe(200);
    expect(version.body.capabilities).toContain('recurring_rules_v1');
  });

  it('applies the official DST policy for ambiguous and skipped local times', async () => {
    const { token, ledger } = await setup('dst');
    const path = `/ledgers/${ledger}/recurring-rules`;
    const base = ruleData({
      frequency: 'daily',
      day_of_month: null,
      starts_at: '2030-11-02T01:30:00',
      time_zone: 'America/New_York',
    });
    const first = await call(path, {
      method: 'POST',
      body: JSON.stringify({ action: 'create', client_id: crypto.randomUUID(), data: { ...base, dst_policy: 'first' }, confirm: false }),
    }, token);
    expect(first.status).toBe(200);
    expect(first.body.next_occurrences[1]).toBe('2030-11-03T01:30:00-04:00');

    const second = await call(path, {
      method: 'POST',
      body: JSON.stringify({ action: 'create', client_id: crypto.randomUUID(), data: { ...base, dst_policy: 'second' }, confirm: false }),
    }, token);
    expect(second.body.next_occurrences[1]).toBe('2030-11-03T01:30:00-05:00');

    const skip = await call(path, {
      method: 'POST',
      body: JSON.stringify({ action: 'create', client_id: crypto.randomUUID(), data: { ...base, dst_policy: 'skip' }, confirm: false }),
    }, token);
    expect(skip.body.next_occurrences[1]).toBe('2030-11-04T01:30:00-05:00');

    const gap = await call(path, {
      method: 'POST',
      body: JSON.stringify({
        action: 'create', client_id: crypto.randomUUID(), confirm: false,
        data: { ...base, starts_at: '2030-03-09T02:30:00', dst_policy: 'first' },
      }),
    }, token);
    expect(gap.status).toBe(200);
    expect(gap.body.next_occurrences[1]).toBe('2030-03-11T02:30:00-04:00');
  });

  it('hands off local recurring history with receipts and reconciles a second phone', async () => {
    const { token, ledger } = await setup('ho');
    const path = `/ledgers/${ledger}/recurring-rules`;
    const sid = crypto.randomUUID();
    const clientA = crypto.randomUUID();
    const data = ruleData();
    const request: any = {
      action: 'create', client_id: clientA, data, confirm: false,
      migrate: true, consumed_through: '2030-01-05',
      local_transactions: [{ date: '2030-01-05', sync_id: sid }],
    };
    const preview = await call(path, { method: 'POST', body: JSON.stringify(request) }, token);
    expect(preview.status).toBe(200);
    expect(preview.body.local_transactions).toEqual({ [sid]: sid });
    expect(typeof preview.body.reviewed_mapping).toBe('string');
    expect(preview.body.next_occurrences[0].startsWith('2030-02-05')).toBe(true);

    const confirmed = await call(path, {
      method: 'POST',
      body: JSON.stringify({ ...request, confirm: true, reviewed_mapping: preview.body.reviewed_mapping }),
    }, token);
    expect(confirmed.status).toBe(200);
    expect(confirmed.body.handoff_confirmed).toBe(true);
    expect(confirmed.body.required_uploads).toEqual([sid]);
    expect(confirmed.body.next_occurrences[0].startsWith('2030-02-05')).toBe(true);
    const ruleId = confirmed.body.id;
    expect(ruleId).toBeTruthy();

    const replay = await call(path, { method: 'POST', body: JSON.stringify(request) }, token);
    expect(replay.status).toBe(200);
    expect(replay.body.local_transactions).toEqual({ [sid]: sid });
    expect(replay.body.required_uploads).toEqual([sid]);

    const listed = await call(path, {}, token);
    const row = listed.body.items.find((item: any) => item.id === ruleId);
    expect(row.last_generated_local_date).toBe('2030-01-05');

    // A second phone with another local copy of the same period maps to the
    // canonical transaction, then links through an update.
    const sid2 = crypto.randomUUID();
    const clientB = crypto.randomUUID();
    const other: any = {
      ...request,
      client_id: clientB,
      local_transactions: [{ date: '2030-01-05', sync_id: sid2 }],
    };
    const otherPreview = await call(path, { method: 'POST', body: JSON.stringify(other) }, token);
    expect(otherPreview.status).toBe(200);
    expect(otherPreview.body.next_occurrences[0].startsWith('2030-02-05')).toBe(true);
    const rejected = await call(path, {
      method: 'POST',
      body: JSON.stringify({ ...other, confirm: true, reviewed_mapping: otherPreview.body.reviewed_mapping }),
    }, token);
    expect(rejected.status).toBe(409);
    expect(String(rejected.body.detail)).toContain('SIMILAR_RULE');

    const link: any = {
      ...other,
      action: 'update',
      record_id: ruleId,
      expected_revision: confirmed.body.revision,
      confirm: false,
    };
    const linkPreview = await call(path, { method: 'POST', body: JSON.stringify(link) }, token);
    expect(linkPreview.status).toBe(200);
    expect(linkPreview.body.local_transactions).toEqual({ [sid2]: sid });
    const linked = await call(path, {
      method: 'POST',
      body: JSON.stringify({ ...link, confirm: true, reviewed_mapping: linkPreview.body.reviewed_mapping }),
    }, token);
    expect(linked.status).toBe(200);
    expect(linked.body.id).toBe(ruleId);
    expect(linked.body.local_transactions).toEqual({ [sid2]: sid });
    expect(linked.body.required_uploads).toEqual([]);

    const afterLink = await call(path, { method: 'POST', body: JSON.stringify(other) }, token);
    expect(afterLink.status).toBe(200);
    expect(afterLink.body.handoff_confirmed).toBe(true);
    expect(afterLink.body.id).toBe(ruleId);
  });

  it('reports HISTORY_CONFLICT when several transactions share an already-known date', async () => {
    const { token, ledger } = await setup('hist');
    const path = `/ledgers/${ledger}/recurring-rules`;
    const a = crypto.randomUUID();
    const b = crypto.randomUUID();
    const request: any = {
      action: 'create', client_id: crypto.randomUUID(), data: ruleData(), confirm: false,
      migrate: true, automatic: true, consumed_through: '2030-01-12',
      local_transactions: [
        { date: '2030-01-05', sync_id: crypto.randomUUID() },
        { date: '2030-01-12', sync_id: a },
        { date: '2030-01-12', sync_id: b },
      ],
    };
    const preview = await call(path, { method: 'POST', body: JSON.stringify(request) }, token);
    expect(preview.status).toBe(200);
    const created = await call(path, {
      method: 'POST',
      body: JSON.stringify({ ...request, confirm: true, reviewed_mapping: preview.body.reviewed_mapping }),
    }, token);
    expect(created.status).toBe(200);

    const ambiguous: any = {
      ...request,
      client_id: crypto.randomUUID(),
      action: 'update',
      record_id: created.body.id,
      expected_revision: created.body.revision,
      local_transactions: [{ date: '2030-01-12', sync_id: crypto.randomUUID() }],
    };
    const conflict = await call(path, { method: 'POST', body: JSON.stringify(ambiguous) }, token);
    expect(conflict.status).toBe(409);
    expect(String(conflict.body.detail)).toContain('HISTORY_CONFLICT');
  });

  it('guards protected ledgers, refreshes handoff receipts and rejects stale restores', async () => {
    const { token, device, ledger } = await setup('guard');
    const path = `/ledgers/${ledger}/recurring-rules`;
    const sid = crypto.randomUUID();
    const request: any = {
      action: 'create', client_id: crypto.randomUUID(), data: ruleData(), confirm: false,
      migrate: true, consumed_through: '2030-01-05',
      local_transactions: [{ date: '2030-01-05', sync_id: sid }],
    };
    const preview = await call(path, { method: 'POST', body: JSON.stringify(request) }, token);
    const confirmed = await call(path, {
      method: 'POST',
      body: JSON.stringify({ ...request, confirm: true, reviewed_mapping: preview.body.reviewed_mapping }),
    }, token);
    expect(confirmed.status).toBe(200);
    expect(confirmed.body.required_uploads).toEqual([sid]);

    const txChange = (action: string, extra: Record<string, any> = {}) => ({
      ledger_id: ledger,
      entity_type: 'transaction',
      entity_sync_id: sid,
      action,
      updated_at: new Date().toISOString(),
      payload: {
        syncId: sid, type: 'expense', amount: 32, happenedAt: '2030-01-05T00:00:00Z',
        localRecurringOrigin: true, ...extra,
      },
    });
    const push = (changes: any[], recurring = 'cloud-v1') => call('/sync/push', {
      method: 'POST',
      headers: recurring ? { 'x-beecount-recurring': recurring } : {},
      body: pushBody(device, changes),
    }, token);

    const legacy = await push([txChange('upsert')], '');
    expect(legacy.status).toBe(426);

    const uploaded = await push([txChange('upsert')]);
    expect(uploaded.status).toBe(200);
    expect((await call(path, { method: 'POST', body: JSON.stringify(request) }, token)).body.required_uploads).toEqual([]);

    expect((await push([txChange('delete')])).status).toBe(200);
    const afterDelete = await call(path, { method: 'POST', body: JSON.stringify(request) }, token);
    expect(afterDelete.body.required_uploads).toEqual([]);
    expect(afterDelete.body.deleted_transactions).toEqual([sid]);

    const manual = crypto.randomUUID();
    const batch = await push([
      txChange('upsert', { restoredSnapshot: true }),
      {
        ledger_id: ledger, entity_type: 'transaction', entity_sync_id: manual, action: 'upsert',
        updated_at: new Date().toISOString(),
        payload: { syncId: manual, type: 'expense', amount: 5, happenedAt: '2030-01-06T00:00:00Z' },
      },
    ]);
    expect(batch.status).toBe(200);
    expect(batch.body.accepted).toBe(1);
    expect(batch.body.rejected).toBe(1);
    expect(batch.body.conflict_samples[0].reason).toBe('restore_deleted_transaction');

    const revived = await push([txChange('upsert')]);
    expect(revived.status).toBe(409);
    expect(String(revived.body.detail)).toContain('HISTORY_CONFLICT');
  });

  it('requires review for pending local recurring transactions on protected ledgers', async () => {
    const { token, device, ledger } = await setup('pend');
    const created = await call(`/ledgers/${ledger}/recurring-rules`, {
      method: 'POST',
      body: JSON.stringify({
        action: 'create', client_id: crypto.randomUUID(), data: ruleData(), confirm: true,
      }),
    }, token);
    expect(created.status).toBe(200);
    const sid = crypto.randomUUID();
    const change = {
      ledger_id: ledger, entity_type: 'transaction', entity_sync_id: sid, action: 'upsert',
      updated_at: new Date().toISOString(),
      payload: {
        syncId: sid, type: 'expense', amount: 32, happenedAt: '2030-01-05T00:00:00Z',
        localRecurringOrigin: true,
      },
    };
    const review = await call('/sync/push', {
      method: 'POST', headers: { 'x-beecount-recurring': 'cloud-v1' },
      body: pushBody(device, [change]),
    }, token);
    expect(review.status).toBe(409);
    expect(String(review.body.detail)).toContain('Review this device');

    const manualId = crypto.randomUUID();
    const manual = await call('/sync/push', {
      method: 'POST', headers: { 'x-beecount-recurring': 'cloud-v1' },
      body: pushBody(device, [{
        ...change, entity_sync_id: manualId,
        payload: { ...change.payload, syncId: manualId, localRecurringOrigin: false },
      }]),
    }, token);
    expect(manual.status).toBe(200);
    expect(manual.body.accepted).toBe(1);
  });

  it('merges changed_fields into a complete change and returns the materialized winner', async () => {
    const { token, device, ledger } = await setup('cf');
    const sid = crypto.randomUUID();
    const first = await call('/sync/push', {
      method: 'POST',
      body: pushBody(device, [{
        ledger_id: ledger, entity_type: 'transaction', entity_sync_id: sid, action: 'upsert',
        updated_at: '2026-12-20T10:00:00.000Z',
        payload: {
          syncId: sid, type: 'expense', amount: 12, note: 'old', happenedAt: '2026-12-20T01:00:00Z',
          tags: 'Food', tagIds: [],
        },
      }]),
    }, token);
    expect(first.status).toBe(200);

    const patch = await call('/sync/push', {
      method: 'POST',
      body: pushBody(device, [{
        ledger_id: ledger, entity_type: 'transaction', entity_sync_id: sid, action: 'upsert',
        updated_at: '2026-12-20T11:00:00.000Z',
        changed_fields: ['note'],
        payload: { syncId: sid, note: 'new' },
      }]),
    }, token);
    expect(patch.status).toBe(200);
    expect(patch.body.results[0].status).toBe('accepted');
    expect(patch.body.results[0].winner.payload.amount).toBe(12);
    expect(patch.body.results[0].winner.payload.note).toBe('new');

    const list = await call(`/read/ledgers/${ledger}/transactions?limit=10`, {}, token);
    expect(list.body.length).toBe(1);
    expect(Number(list.body[0].amount)).toBe(12);
    expect(list.body[0].note).toBe('new');

    const stale = await call('/sync/push', {
      method: 'POST',
      body: pushBody(device, [{
        ledger_id: ledger, entity_type: 'transaction', entity_sync_id: sid, action: 'upsert',
        updated_at: '2026-12-20T09:00:00.000Z',
        changed_fields: ['note'],
        payload: { syncId: sid, note: 'stale' },
      }]),
    }, token);
    expect(stale.status).toBe(200);
    expect(stale.body.results[0].status).toBe('conflict');
    expect(stale.body.results[0].winner.payload.amount).toBe(12);
    expect(stale.body.results[0].winner.payload.note).toBe('new');

    const pulled = await call(`/sync/pull?since=0&limit=100`, {}, token);
    expect(pulled.status).toBe(200);
    const events = (pulled.body.changes || pulled.body.items || []).filter((c: any) => c.entity_sync_id === sid && c.entity_type === 'transaction');
    const newest = events[events.length - 1];
    expect(newest.payload.amount).toBe(12);
    expect(newest.payload.note).toBe('new');
  });

  it('blocks updates while an occurrence is executing and recovers a stale claim', async () => {
    const { token, ledger } = await setup('exec');
    const path = `/ledgers/${ledger}/recurring-rules`;
    const created = await call(path, {
      method: 'POST',
      body: JSON.stringify({
        action: 'create', client_id: crypto.randomUUID(), confirm: true,
        data: ruleData({ starts_at: '2026-12-01', allow_backfill: true }),
      }),
    }, token);
    expect(created.status).toBe(200);
    const ruleId = created.body.id;

    const running = await env.DB.prepare(`UPDATE mcp_state_records SET status='executing', updated_at=? WHERE id=?`)
      .bind(new Date().toISOString(), ruleId).run();
    expect(running.meta.changes).toBe(1);
    const blocked = await call(path, {
      method: 'POST',
      body: JSON.stringify({
        action: 'update', record_id: ruleId, expected_revision: created.body.revision,
        data: ruleData({ starts_at: '2026-12-01', day_of_month: 15, allow_backfill: true }), confirm: true,
      }),
    }, token);
    expect(blocked.status).toBe(409);
    expect(String(blocked.body.detail)).toBe('OCCURRENCE_PENDING');

    // A stale executing claim (worker crashed) is reclaimed by the scheduler.
    await env.DB.prepare(`UPDATE mcp_state_records SET updated_at=? WHERE id=?`)
      .bind(new Date(Date.now() - 10 * 60_000).toISOString(), ruleId).run();
    const { runDueRecurring } = await import('../src/services/recurring');
    const tick = await runDueRecurring(env as any);
    expect(tick.processed).toBeGreaterThanOrEqual(1);
    const txs = await call(`/read/ledgers/${ledger}/transactions?limit=50`, {}, token);
    expect(txs.body.some((t: any) => t.note === 'rent' && Number(t.amount) === 32)).toBe(true);
    const second = await runDueRecurring(env as any);
    expect(second.processed).toBe(0);
    const again = await call(`/read/ledgers/${ledger}/transactions?limit=50`, {}, token);
    expect(again.body.filter((t: any) => t.note === 'rent' && Number(t.amount) === 32).length).toBe(1);
  });
});
