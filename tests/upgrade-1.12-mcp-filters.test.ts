import { SELF } from 'cloudflare:test';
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

describe('MCP read tool filter parity', () => {
  let token = '';
  let pat = '';
  let device = '';
  let ledger = '';
  let foodId = '';
  let coffeeId = '';
  let transportId = '';
  let walletId = '';
  let cardId = '';
  let tripTagId = '';

  async function mcp(name: string, args: Record<string, any>) {
    const res = await SELF.fetch(`${BASE}/mcp`, {
      method: 'POST',
      headers: { authorization: `Bearer ${pat}`, 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
    });
    const body = await res.json() as any;
    const text = body.result.content[0].text as string;
    return { text, isError: !!body.result.isError, data: text.startsWith('Error:') ? null : JSON.parse(text) };
  }

  it('prepares categories, accounts, tag and transactions', async () => {
    const reg = await call('/auth/register', {
      method: 'POST',
      body: JSON.stringify({
        email: 'mcp-filters@example.com', password: 'secret123',
        client_type: 'web', device_name: 'MCPFilter', platform: 'web',
      }),
    });
    expect(reg.status).toBe(200);
    token = reg.body.access_token;
    device = reg.body.device_id;
    ledger = 'mcpf';
    expect((await call('/write/ledgers', {
      method: 'POST', body: JSON.stringify({ ledger_id: ledger, ledger_name: 'MCPF', currency: 'CNY' }),
    }, token)).status).toBe(200);

    const patRes = await call('/profile/pats', {
      method: 'POST', body: JSON.stringify({ name: 'Filters', scopes: ['mcp:read', 'mcp:write'], expires_in_days: 30 }),
    }, token);
    expect(patRes.status).toBe(201);
    pat = patRes.body.token;

    foodId = (await call(`/write/ledgers/${ledger}/categories`, {
      method: 'POST', body: JSON.stringify({ name: 'Food', kind: 'expense' }),
    }, token)).body.entity_id;
    coffeeId = (await call(`/write/ledgers/${ledger}/categories`, {
      method: 'POST', body: JSON.stringify({ name: 'Coffee', kind: 'expense', parent_sync_id: foodId }),
    }, token)).body.entity_id;
    transportId = (await call(`/write/ledgers/${ledger}/categories`, {
      method: 'POST', body: JSON.stringify({ name: 'Transport', kind: 'expense' }),
    }, token)).body.entity_id;
    expect((await call(`/write/ledgers/${ledger}/categories`, {
      method: 'POST', body: JSON.stringify({ name: 'Salary', kind: 'income' }),
    }, token)).status).toBe(200);
    expect(foodId && coffeeId && transportId).toBeTruthy();

    walletId = (await call(`/write/ledgers/${ledger}/accounts`, {
      method: 'POST', body: JSON.stringify({ name: 'Wallet', account_type: 'cash' }),
    }, token)).body.entity_id;
    cardId = (await call(`/write/ledgers/${ledger}/accounts`, {
      method: 'POST', body: JSON.stringify({ name: 'Card', account_type: 'credit_card' }),
    }, token)).body.entity_id;
    tripTagId = (await call(`/write/ledgers/${ledger}/tags`, {
      method: 'POST', body: JSON.stringify({ name: 'Trip' }),
    }, token)).body.entity_id;
    expect(walletId && cardId && tripTagId).toBeTruthy();

    const tx = async (body: Record<string, any>) => {
      const res = await call(`/write/ledgers/${ledger}/transactions`, {
        method: 'POST',
        headers: { 'x-device-id': device },
        body: JSON.stringify({ base_change_id: 0, tx_type: 'expense', category_kind: 'expense', ...body }),
      }, token);
      expect(res.status).toBe(200);
    };
    await tx({ amount: 10, happened_at: '2026-12-01T04:00:00Z', note: 'food one', category_id: foodId, category_name: 'Food', account_id: walletId, account_name: 'Wallet', tag_ids: [tripTagId] });
    await tx({ amount: 25, happened_at: '2026-12-02T04:00:00Z', note: 'coffee', category_id: coffeeId, category_name: 'Coffee', account_id: walletId, account_name: 'Wallet' });
    await tx({ amount: 40, happened_at: '2026-12-03T04:00:00Z', note: 'bus', category_id: transportId, category_name: 'Transport', account_id: cardId, account_name: 'Card', exclude_from_stats: true });
    await tx({ amount: 100, happened_at: '2026-12-04T04:00:00Z', note: 'food four', category_id: foodId, category_name: 'Food', account_id: walletId, account_name: 'Wallet' });
    await tx({ amount: 7, happened_at: '2026-11-30T20:00:00Z', note: 'food five', category_id: foodId, category_name: 'Food', account_id: walletId, account_name: 'Wallet' });
  });

  it('supports amount, category expansion, account, tag, excluded and date-timezone filters', async () => {
    const all = await mcp('list_transactions', { ledger_id: ledger });
    expect(all.data.total).toBe(5);
    expect(all.data.items.length).toBe(5);
    expect(all.data.transactions.length).toBe(5);
    expect(all.data.has_more).toBe(false);
    expect(all.data.next_cursor).toBeNull();

    const excluded = await mcp('list_transactions', { ledger_id: ledger, include_excluded: false });
    expect(excluded.data.total).toBe(4);
    expect(excluded.data.items.some((t: any) => t.note === 'bus')).toBe(false);

    const amountRange = await mcp('list_transactions', { ledger_id: ledger, min_amount: 20, max_amount: 50 });
    expect(amountRange.data.total).toBe(2);
    expect(amountRange.data.items.map((t: any) => t.amount).sort()).toEqual([25, 40]);
    const amountRangeNoExcluded = await mcp('list_transactions', { ledger_id: ledger, min_amount: 20, max_amount: 50, include_excluded: false });
    expect(amountRangeNoExcluded.data.total).toBe(1);

    const parentExpanded = await mcp('list_transactions', { ledger_id: ledger, category_id: foodId });
    expect(parentExpanded.data.total).toBe(4);
    const parentDirect = await mcp('list_transactions', { ledger_id: ledger, category_id: foodId, direct_only: true });
    expect(parentDirect.data.total).toBe(3);
    const parentNoChildren = await mcp('list_transactions', { ledger_id: ledger, category_id: foodId, include_children: false });
    expect(parentNoChildren.data.total).toBe(3);

    const multi = await mcp('list_transactions', { ledger_id: ledger, category_id: transportId, category_ids: [foodId], include_children: false });
    expect(multi.data.total).toBe(3); // category_ids takes precedence over category_id
    const byName = await mcp('list_transactions', { ledger_id: ledger, category: 'Food' });
    expect(byName.data.total).toBe(4);
    const byChildName = await mcp('list_transactions', { ledger_id: ledger, category: 'Coffee' });
    expect(byChildName.data.total).toBe(1);
    const partialName = await mcp('list_transactions', { ledger_id: ledger, category: 'Fo' });
    expect(partialName.data.total).toBe(0);

    const accountName = await mcp('list_transactions', { ledger_id: ledger, account: 'Wallet' });
    expect(accountName.data.total).toBe(4);
    const accountPartial = await mcp('list_transactions', { ledger_id: ledger, account: 'Wall' });
    expect(accountPartial.data.total).toBe(0);
    const accountId = await mcp('list_transactions', { ledger_id: ledger, account_id: cardId });
    expect(accountId.data.total).toBe(1);

    const tag = await mcp('list_transactions', { ledger_id: ledger, tag_id: tripTagId });
    expect(tag.data.total).toBe(1);
    expect(tag.data.items[0].note).toBe('food one');

    const localDay = await mcp('list_transactions', {
      ledger_id: ledger, date_from: '2026-12-02', date_to: '2026-12-02', time_zone: 'Asia/Shanghai',
    });
    expect(localDay.data.total).toBe(1);
    expect(localDay.data.items[0].note).toBe('coffee');
    const utcRange = await mcp('list_transactions', {
      ledger_id: ledger, date_from: '2026-12-01', date_to: '2026-12-02', time_zone: 'UTC',
    });
    expect(utcRange.data.total).toBe(2);

    const badType = await mcp('list_transactions', { ledger_id: ledger, tx_type: 'bogus' });
    expect(badType.isError).toBe(true);
    expect(badType.text).toContain('Invalid tx_type');
  });

  it('paginates with signed continuation cursors and invalidates stale filters', async () => {
    const page1 = await mcp('list_transactions', { ledger_id: ledger, limit: 2 });
    expect(page1.data.total).toBe(5);
    expect(page1.data.items.length).toBe(2);
    expect(page1.data.has_more).toBe(true);
    expect(typeof page1.data.next_cursor).toBe('string');

    const page2 = await mcp('list_transactions', { ledger_id: ledger, limit: 2, cursor: page1.data.next_cursor });
    expect(page2.data.items.length).toBe(2);
    expect(page2.data.has_more).toBe(true);
    const page3 = await mcp('list_transactions', { ledger_id: ledger, limit: 2, cursor: page2.data.next_cursor });
    expect(page3.data.items.length).toBe(1);
    expect(page3.data.has_more).toBe(false);
    expect(page3.data.next_cursor).toBeNull();
    const ids = [...page1.data.items, ...page2.data.items, ...page3.data.items].map((t: any) => t.id);
    expect(new Set(ids).size).toBe(5);

    const invalidated = await mcp('list_transactions', { ledger_id: ledger, limit: 2, include_excluded: false, cursor: page1.data.next_cursor });
    expect(invalidated.isError).toBe(true);
    expect(invalidated.text).toContain('CURSOR_INVALIDATED');

    const badCursor = await mcp('list_transactions', { ledger_id: ledger, cursor: 'not-a-cursor' });
    expect(badCursor.isError).toBe(true);
    expect(badCursor.text).toContain('Invalid continuation cursor');
  });

  it('filters categories/accounts by kind/type and honors analytics timezone offset', async () => {
    const expenseCats = await mcp('list_categories', { ledger_id: ledger, kind: 'expense' });
    expect(expenseCats.data.some((c: any) => c.name === 'Food')).toBe(true);
    expect(expenseCats.data.some((c: any) => c.name === 'Salary')).toBe(false);
    const incomeCats = await mcp('list_categories', { ledger_id: ledger, kind: 'income' });
    expect(incomeCats.data.map((c: any) => c.name)).toEqual(['Salary']);

    const cards = await mcp('list_accounts', { ledger_id: ledger, account_type: 'credit_card' });
    expect(cards.data.map((a: any) => a.name)).toEqual(['Card']);
    const cash = await mcp('list_accounts', { ledger_id: ledger, account_type: 'cash' });
    expect(cash.data.map((a: any) => a.name)).toEqual(['Wallet']);

    const decLocal = await mcp('get_analytics_summary', {
      ledger_id: ledger, scope: 'month', period: '2026-12', tz_offset_minutes: 480,
    });
    expect(decLocal.data.summary.expense).toBe(142);
    const novUtc = await mcp('get_analytics_summary', {
      ledger_id: ledger, scope: 'month', period: '2026-11', tz_offset_minutes: 0,
    });
    expect(novUtc.data.summary.expense).toBe(7);
  });
});
