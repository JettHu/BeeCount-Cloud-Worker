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

describe('1.11.0 upgrade features', () => {
  let token = '';
  let device = '';
  let userId = '';

  it('registers a user and exposes version policy', async () => {
    const reg = await call('/auth/register', {
      method: 'POST',
      body: JSON.stringify({ email: 'move-owner@example.com', password: 'secret123', client_type: 'web', device_name: 'MoveTest', platform: 'web' }),
    });
    expect(reg.status).toBe(200);
    token = reg.body.access_token;
    device = reg.body.device_id;
    userId = reg.body.user.id;
    const version = await call('/version');
    expect(version.status).toBe(200);
    expect(version.body.version).toBe(process.env.APP_VERSION || 'test');
    expect(version.body.min_app_version).toBe('4.0.0');
    expect(version.body.capabilities).toContain('transaction_move_v1');
  });

  it('moves a transaction between owned private ledgers', async () => {
    expect((await call('/write/ledgers', { method: 'POST', body: JSON.stringify({ ledger_id: 'm1', ledger_name: 'M1', currency: 'CNY' }) }, token)).status).toBe(200);
    expect((await call('/write/ledgers', { method: 'POST', body: JSON.stringify({ ledger_id: 'm2', ledger_name: 'M2', currency: 'CNY' }) }, token)).status).toBe(200);
    const tx = await call('/write/ledgers/m1/transactions', {
      method: 'POST',
      headers: { 'x-device-id': device },
      body: JSON.stringify({ base_change_id: 0, tx_type: 'expense', amount: 7.5, happened_at: '2026-12-01T01:02:03Z', note: 'move me' }),
    }, token);
    expect(tx.status).toBe(200);
    const txId = tx.body.entity_id as string;

    const prep = await call('/write/ledgers/m1/transactions/batch/move/prepare', {
      method: 'POST',
      body: JSON.stringify({ target_ledger_id: 'm2', transaction_ids: [txId] }),
    }, token);
    expect(prep.status).toBe(200);
    expect(prep.body[0].sync_id).toBe(txId);

    const moved = await call('/write/ledgers/m1/transactions/batch/move', {
      method: 'POST',
      headers: { 'idempotency-key': crypto.randomUUID(), 'x-device-id': device },
      body: JSON.stringify({ target_ledger_id: 'm2', items: [{ sync_id: txId, revision: prep.body[0].revision }] }),
    }, token);
    expect(moved.status).toBe(200);
    expect(moved.body.items.length).toBe(1);
    const targetId = moved.body.items[0].target_sync_id;

    const source = await call('/read/ledgers/m1/transactions?limit=10', {}, token);
    expect(source.body.length).toBe(0);
    const target = await call('/read/ledgers/m2/transactions?limit=10', {}, token);
    expect(target.body.length).toBe(1);
    expect(target.body[0].id).toBe(targetId);
    expect(target.body[0].note).toBe('move me');

    // An old device replaying the pre-move outbox must not resurrect the source row.
    const replay = await call('/sync/push', {
      method: 'POST',
      headers: { 'x-device-id': device },
      body: JSON.stringify({
        device_id: device,
        changes: [{
          ledger_id: 'm1', entity_type: 'transaction', entity_sync_id: txId, action: 'upsert',
          payload: { type: 'expense', amount: 7.5, happenedAt: '2026-12-01T01:02:03Z', note: 'move me' },
          updated_at: '2026-12-01T01:02:03Z',
        }],
      }),
    }, token);
    expect(replay.status).toBe(200);
    expect(replay.body.conflict_samples?.[0]?.reason).toBe('transaction_moved');
  });

  it('reports category parent issues as a notification and marks it read', async () => {
    await env.DB.prepare(
      `INSERT INTO user_categories (user_id,sync_id,name,kind,level,parent_name,parent_sync_id,source_change_id)
       VALUES (?,?,?,?,?,?,?,?)`,
    ).bind(userId, 'cat_orphan', 'Orphan child', 'expense', 2, 'Gone parent', 'cat_gone', 1).run();
    const list = await call('/notifications', {}, token);
    expect(list.status).toBe(200);
    const notice = list.body.find((n: any) => n.type === 'category_missing_parent');
    expect(notice).toBeTruthy();
    expect(notice.count).toBeGreaterThanOrEqual(1);
    const read = await call('/notifications/read', {
      method: 'POST', body: JSON.stringify({ ids: [notice.id] }),
    }, token);
    expect(read.status).toBe(204);
    const again = await call('/notifications', {}, token);
    expect(again.body.find((n: any) => n.id === notice.id)?.unread).toBe(false);
  });
  it('returns durable per-operation sync receipts', async () => {
    const operationId = crypto.randomUUID();
    const change = {
      operation_id: operationId,
      ledger_id: 'm2',
      entity_type: 'transaction',
      entity_sync_id: 'tx_receipt_1',
      action: 'upsert',
      payload: { type: 'expense', amount: 3, happenedAt: '2026-12-01T03:00:00Z', note: 'receipt' },
      updated_at: '2026-12-01T03:00:01Z',
    };
    const first = await call('/sync/push', {
      method: 'POST',
      headers: { 'x-device-id': device },
      body: JSON.stringify({ device_id: device, return_results: true, changes: [change] }),
    }, token);
    expect(first.status).toBe(200);
    expect(first.body.results[0].status).toBe('accepted');
    const changeId = first.body.results[0].change_id;
    expect(changeId).toBeGreaterThan(0);

    const second = await call('/sync/push', {
      method: 'POST',
      headers: { 'x-device-id': device },
      body: JSON.stringify({ device_id: device, return_results: true, changes: [change] }),
    }, token);
    expect(second.status).toBe(200);
    expect(second.body.results[0].status).toBe('accepted');
    expect(second.body.results[0].change_id).toBe(changeId);
    expect(second.body.accepted).toBe(1);
  });

});
