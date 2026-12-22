import { SELF, env } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { runDueRecurring } from '../src/services/recurring';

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

describe('1.12.0 upgrade features', () => {
  let token = '';
  let device = '';
  let accountId = '';
  let parentId = '';
  let childId = '';

  it('registers and reports 4.2.0 as recommended app version', async () => {
    const reg = await call('/auth/register', {
      method: 'POST',
      body: JSON.stringify({ email: 'upgrade-112@example.com', password: 'secret123', client_type: 'web', device_name: '112Test', platform: 'web' }),
    });
    expect(reg.status).toBe(200);
    token = reg.body.access_token;
    device = reg.body.device_id;
    const version = await call('/version');
    expect(version.body.min_app_version).toBe('4.0.0');
    expect(version.body.recommended_app_version).toBe('4.2.0');
    expect((await call('/write/ledgers', { method: 'POST', body: JSON.stringify({ ledger_id: 'b112', ledger_name: 'B112', currency: 'CNY' }) }, token)).status).toBe(200);
  });

  it('keeps recording_category_sort when an older client patches appearance', async () => {
    let p = await call('/profile/me', { method: 'PATCH', body: JSON.stringify({ appearance: { compact_amount: true, recording_category_sort: 'count' } }) }, token);
    expect(p.status).toBe(200);
    expect(p.body.appearance.recording_category_sort).toBe('count');
    p = await call('/profile/me', { method: 'PATCH', body: JSON.stringify({ appearance: { compact_amount: false } }) }, token);
    expect(p.body.appearance.compact_amount).toBe(false);
    expect(p.body.appearance.recording_category_sort).toBe('count');
    p = await call('/profile/me', { method: 'PATCH', body: JSON.stringify({ recording_category_sort: 'recent' }) }, token);
    expect(p.body.appearance.recording_category_sort).toBe('recent');
  });

  it('persists and returns billing_day_rule on accounts', async () => {
    const acc = await call('/write/ledgers/b112/accounts', {
      method: 'POST',
      body: JSON.stringify({ name: 'Credit Card', account_type: 'credit_card', billing_day: 20, billing_day_rule: 'current_cycle' }),
    }, token);
    expect(acc.status).toBe(200);
    accountId = acc.body.entity_id;
    const list = await call('/read/ledgers/b112/accounts', {}, token);
    expect(list.status).toBe(200);
    const row = list.body.find((a: any) => a.id === accountId);
    expect(row.billing_day_rule).toBe('current_cycle');
    const bad = await call(`/write/ledgers/b112/accounts/${accountId}`, {
      method: 'PATCH', body: JSON.stringify({ billing_day_rule: 'bad' }),
    }, token);
    expect(bad.status).toBe(422);
  });

  it('rolls up L1 category analytics and filters direct vs descendants', async () => {
    const parent = await call('/write/ledgers/b112/categories', { method: 'POST', body: JSON.stringify({ name: 'Food', kind: 'expense' }) }, token);
    expect(parent.status).toBe(200);
    parentId = parent.body.entity_id;
    const child = await call('/write/ledgers/b112/categories', { method: 'POST', body: JSON.stringify({ name: 'Coffee', kind: 'expense', parent_sync_id: parentId }) }, token);
    expect(child.status).toBe(200);
    childId = child.body.entity_id;
    for (const [amount, categoryId] of [[10, parentId], [20, childId]] as const) {
      const tx = await call('/write/ledgers/b112/transactions', {
        method: 'POST',
        headers: { 'x-device-id': device },
        body: JSON.stringify({ tx_type: 'expense', amount, happened_at: '2026-12-01T04:00:00Z', category_id: categoryId, category_kind: 'expense' }),
      }, token);
      expect(tx.status).toBe(200);
    }
    const all = await call('/read/workspace/transactions?category_sync_id=' + parentId + '&limit=10', {}, token);
    expect(all.status).toBe(200);
    expect(all.body.total).toBe(2);
    const direct = await call('/read/workspace/transactions?category_sync_id=' + parentId + '&direct_only=true&limit=10', {}, token);
    expect(direct.body.total).toBe(1);
    const analytics = await call('/read/workspace/analytics?scope=year&period=2026&metric=expense', {}, token);
    expect(analytics.status).toBe(200);
    const rank = analytics.body.category_ranks.find((r: any) => r.category_id === parentId);
    expect(rank).toBeTruthy();
    expect(rank.total).toBe(30);
    expect(rank.direct_total).toBe(10);
    expect(rank.sub_categories[0].category_id).toBe(childId);
  });
  it('creates a cloud recurring rule and generates a due transaction', async () => {
    const todayShanghai = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
    }).format(new Date());
    const data = {
      name: 'Rent', transaction: { tx_type: 'expense', amount: 12, note: 'rent' },
      frequency: 'monthly', interval: 1, starts_at: todayShanghai, time_zone: 'Asia/Shanghai', enabled: true,
    };
    const clientId = crypto.randomUUID();
    const preview = await call('/ledgers/b112/recurring-rules', {
      method: 'POST', body: JSON.stringify({ action: 'create', client_id: clientId, data, confirm: false }),
    }, token);
    expect(preview.status).toBe(200);
    expect(Array.isArray(preview.body.next_occurrences)).toBe(true);
    const created = await call('/ledgers/b112/recurring-rules', {
      method: 'POST', body: JSON.stringify({ action: 'create', client_id: clientId, data, confirm: true }),
    }, token);
    expect(created.status).toBe(200);
    const list = await call('/ledgers/b112/recurring-rules', {}, token);
    expect(list.status).toBe(200);
    expect(list.body.can_create).toBe(true);
    const rule = list.body.items.find((r: any) => r.data.rule.name === 'Rent');
    expect(rule).toBeTruthy();
    await env.DB.prepare(`UPDATE mcp_state_records SET next_due_at = ?, revision = revision + 1 WHERE id = ?`)
      .bind('2026-12-20T00:00:00.000Z', rule.id).run();
    const tick = await runDueRecurring(env as any);
    expect(tick.processed).toBeGreaterThanOrEqual(1);
    const txs = await call('/read/ledgers/b112/transactions?limit=50', {}, token);
    expect(txs.body.some((t: any) => t.note === 'rent' && Number(t.amount) === 12)).toBe(true);
  });

});
