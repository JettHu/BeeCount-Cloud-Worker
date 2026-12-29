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
  return { status: res.status, body, headers: res.headers };
}

async function register(email: string, clientType = 'web') {
  const r = await call('/auth/register', {
    method: 'POST',
    body: JSON.stringify({ email, password: 'secret123', client_type: clientType, device_name: 'Upgrade113', platform: clientType }),
  });
  expect(r.status).toBe(200);
  return { token: r.body.access_token as string, device: r.body.device_id as string };
}

async function createLedger(token: string, id: string, name = id) {
  const r = await call('/write/ledgers', {
    method: 'POST',
    body: JSON.stringify({ ledger_id: id, ledger_name: name, currency: 'CNY' }),
  }, token);
  expect(r.status).toBe(200);
  return id;
}

async function push(token: string, device: string, ledgerId: string, entityType: string, entitySyncId: string, payload: any) {
  const r = await call('/sync/push', {
    method: 'POST',
    body: JSON.stringify({
      device_id: device,
      return_results: true,
      changes: [{
        ledger_id: ledgerId,
        entity_type: entityType,
        entity_sync_id: entitySyncId,
        action: 'upsert',
        payload,
        updated_at: new Date().toISOString(),
      }],
    }),
  }, token);
  expect(r.status).toBe(200);
  return r.body;
}

function todayInShanghai(): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(new Date());
}

describe('1.13.0 upgrade features', () => {
  it('returns the 4.3.0 recommended app version', async () => {
    const version = await call('/version');
    expect(version.status).toBe(200);
    expect(version.body.min_app_version).toBe('4.0.0');
    expect(version.body.recommended_app_version).toBe('4.3.0');
  });

  it('supports exclude_from_total across push, write, reads and snapshots', async () => {
    const { token, device } = await register('acc113@example.com', 'app');
    const ledger = await createLedger(token, 'lg113');
    // Full push with flag, then partial push keeps it.
    await push(token, device, ledger, 'account', 'acc-ex', {
      syncId: 'acc-ex', name: 'Excluded Cash', type: 'cash', currency: 'cny', initialBalance: 1000, excludeFromTotal: true,
    });
    await push(token, device, ledger, 'account', 'acc-ex', { syncId: 'acc-ex', name: 'Excluded Cash Renamed' });
    let accounts = await call(`/read/ledgers/${ledger}/accounts`, {}, token);
    let acc = accounts.body.find((a: any) => a.id === 'acc-ex');
    expect(acc.name).toBe('Excluded Cash Renamed');
    expect(acc.exclude_from_total).toBe(true);
    expect(acc.currency).toBe('CNY');
    expect(acc.icon).toBeUndefined();

    await push(token, device, ledger, 'account', 'acc-ex', { syncId: 'acc-ex', excludeFromTotal: false });
    accounts = await call(`/read/ledgers/${ledger}/accounts`, {}, token);
    expect(accounts.body.find((a: any) => a.id === 'acc-ex').exclude_from_total).toBe(false);

    // Web create / patch with flag
    const created = await call(`/write/ledgers/${ledger}/accounts`, {
      method: 'POST',
      body: JSON.stringify({ base_change_id: 0, name: 'Deposit', account_type: 'deposit', currency: 'cny', initial_balance: 2000, exclude_from_total: true }),
    }, token);
    expect(created.status).toBe(200);
    const depId = created.body.entity_id;
    const patched = await call(`/write/ledgers/${ledger}/accounts/${depId}`, {
      method: 'PATCH', body: JSON.stringify({ base_change_id: 0, note: 'keep flag' }),
    }, token);
    expect(patched.status).toBe(200);
    accounts = await call(`/read/ledgers/${ledger}/accounts`, {}, token);
    const dep = accounts.body.find((a: any) => a.id === depId);
    expect(dep.exclude_from_total).toBe(true);
    expect(dep.currency).toBe('CNY');
    const off = await call(`/write/ledgers/${ledger}/accounts/${depId}`, {
      method: 'PATCH', body: JSON.stringify({ base_change_id: 0, exclude_from_total: false }),
    }, token);
    expect(off.status).toBe(200);
    accounts = await call(`/read/ledgers/${ledger}/accounts`, {}, token);
    expect(accounts.body.find((a: any) => a.id === depId).exclude_from_total).toBe(false);

    // Asset <-> liability type switching is rejected.
    const badSwitch = await call(`/write/ledgers/${ledger}/accounts/${depId}`, {
      method: 'PATCH', body: JSON.stringify({ base_change_id: 0, account_type: 'credit_card' }),
    }, token);
    expect(badSwitch.status).toBe(422);

    // Workspace accounts aggregate all ledgers and expose the flags/balance.
    await push(token, device, ledger, 'account', 'acc-bank', {
      syncId: 'acc-bank', name: 'Bank', type: 'bank_card', currency: 'CNY', initialBalance: 5000,
    });
    await push(token, device, ledger, 'transaction', 'tx-dep', {
      syncId: 'tx-dep', type: 'transfer', amount: 500, happenedAt: '2026-02-01T00:00:00Z',
      fromAccountId: 'acc-bank', toAccountId: depId,
    },);
    const ws = await call('/read/workspace/accounts', {}, token);
    expect(ws.status).toBe(200);
    const wsDep = ws.body.find((a: any) => a.id === depId);
    expect(wsDep.balance).toBe(2500);
    expect(wsDep.exclude_from_total).toBe(false);

    // Net worth skips excluded accounts and counts positive liability balances as assets.
    const ledgerNw = await createLedger(token, 'lg-nw');
    await push(token, device, ledgerNw, 'account', 'nw-loan', {
      syncId: 'nw-loan', name: 'Loan', type: 'loan', currency: 'CNY', initialBalance: 200,
    });
    await push(token, device, ledgerNw, 'account', 'nw-card', {
      syncId: 'nw-card', name: 'Card', type: 'credit_card', currency: 'CNY', initialBalance: -1000,
    });
    await push(token, device, ledgerNw, 'account', 'nw-excluded', {
      syncId: 'nw-excluded', name: 'Hidden Wealth', type: 'cash', currency: 'CNY', initialBalance: 99999, excludeFromTotal: true,
    });
    const nw = await call('/read/workspace/net-worth-history', {}, token);
    expect(nw.status).toBe(200);
    const latest = nw.body.series[nw.body.series.length - 1];
    // assets: loan +200 + dep 2200 + bank 4500 = 6900; liabilities: card -1000; excluded ignored.
    expect(latest.net_worth).toBe(7200);

    // Full snapshot carries flags; non-owner sees masked initialBalance.
    const full = await call(`/sync/full?ledger_id=${ledger}`, {}, token);
    const snap = JSON.parse(full.body.snapshot.payload.content);
    expect(snap.accounts.find((a: any) => a.syncId === 'acc-ex').excludeFromTotal).toBe(false);
  });

  it('validates category integrity and fills default Material icons', async () => {
    const { token, device } = await register('cat113@example.com', 'app');
    const ledger = await createLedger(token, 'lgcat');
    const badEmpty = await push(token, device, ledger, 'category', 'c-bad', {
      syncId: 'c-bad', name: '   ', kind: 'expense',
    });
    expect(badEmpty.rejected).toBe(1);
    expect(badEmpty.results?.[0]?.reason).toBe('invalid_category_name');

    const badParent = await push(token, device, ledger, 'category', 'c-child-bad', {
      syncId: 'c-child-bad', name: 'Coffee', kind: 'expense', level: 2, parentSyncId: 'missing',
    });
    expect(badParent.rejected).toBe(1);
    expect(badParent.results?.[0]?.reason).toBe('invalid_category_parent');

    const parent = await push(token, device, ledger, 'category', 'c-food', {
      syncId: 'c-food', name: '餐饮', kind: 'expense',
    });
    expect(parent.accepted).toBe(1);
    const child = await push(token, device, ledger, 'category', 'c-coffee', {
      syncId: 'c-coffee', name: '咖啡', kind: 'expense', level: 2, parentName: '餐饮',
    });
    expect(child.accepted).toBe(1);
    const cats = await call(`/read/ledgers/${ledger}/categories`, {}, token);
    const food = cats.body.find((c: any) => c.id === 'c-food');
    const coffee = cats.body.find((c: any) => c.id === 'c-coffee');
    expect(food.icon).toBe('restaurant');
    expect(coffee.parent_sync_id).toBe('c-food');
    expect(coffee.parent_name).toBe('餐饮');
  });

  it('computes recurring budget reserves with timezone period boundaries', async () => {
    const { token } = await register('budget113@example.com', 'web');
    const ledger = await createLedger(token, 'lgb');
    const today = todayInShanghai();
    const created = await call(`/ledgers/${ledger}/recurring-rules`, {
      method: 'POST',
      body: JSON.stringify({
        action: 'create', client_id: crypto.randomUUID(), confirm: true,
        data: {
          name: 'Rent', transaction: { tx_type: 'expense', amount: 12, note: 'rent' },
          frequency: 'monthly', interval: 1, starts_at: today, time_zone: 'Asia/Shanghai', enabled: true,
        },
      }),
    }, token);
    expect(created.status).toBe(200);
    const usage = await call(
      `/read/ledgers/${ledger}/budgets/usage?include_recurring=true&time_zone=Asia%2FShanghai&tz_offset_minutes=480`,
      {},
      token,
    );
    expect(usage.status).toBe(200);
    expect(typeof usage.body.period_start).toBe('string');
    expect(typeof usage.body.period_end).toBe('string');
    expect(usage.body.recurring_reserve).toBe(12);
    expect(usage.body.recurring_reserve_items).toHaveLength(1);
    expect(usage.body.recurring_reserve_items[0].name).toBe('Rent');
    expect(usage.body.recurring_reserve_items[0].due_date).toBe(today);

    const legacy = await call(`/read/ledgers/${ledger}/budgets/usage?tz_offset_minutes=480`, {}, token);
    expect(legacy.body.period_start).toBeUndefined();
    expect(legacy.body.items).toEqual([]);
  });

  it('supports annual story aggregation and annual reminder state transitions', async () => {
    const { token, device } = await register('annual113@example.com', 'app');
    const ledger = await createLedger(token, 'lg-an');
    const parent = await call(`/write/ledgers/${ledger}/categories`, {
      method: 'POST', body: JSON.stringify({ name: 'Food', kind: 'expense' }),
    }, token);
    const child = await call(`/write/ledgers/${ledger}/categories`, {
      method: 'POST', body: JSON.stringify({ name: 'Coffee', kind: 'expense', parent_sync_id: parent.body.entity_id }),
    }, token);
    await push(token, device, ledger, 'transaction', 'tx-a1', {
      syncId: 'tx-a1', type: 'expense', amount: 20, happenedAt: '2025-03-05T04:00:00Z',
      categoryId: child.body.entity_id, categoryName: 'Coffee', categoryKind: 'expense',
    });
    await push(token, device, ledger, 'transaction', 'tx-a2', {
      syncId: 'tx-a2', type: 'income', amount: 1000, happenedAt: '2025-03-10T04:00:00Z',
    });
    await push(token, device, ledger, 'transaction', 'tx-a3', {
      syncId: 'tx-a3', type: 'expense', amount: 30, happenedAt: '2025-01-02T04:00:00Z',
      categoryId: parent.body.entity_id, categoryName: 'Food', categoryKind: 'expense',
    });
    const story = await call(`/read/ledgers/${ledger}/annual-story?year=2025&zone=Asia%2FShanghai`, {}, token);
    expect(story.status).toBe(200);
    expect(story.body.schema).toBe(1);
    expect(story.body.source).toBe('web');
    expect(story.body.year).toBe(2025);
    expect(story.body.currency).toBe('CNY');
    expect(story.body.digits).toBe(2);
    expect(story.body.fullYear).toBe(true);
    expect(story.body.entries).toBe(3);
    expect(story.body.days.length).toBe(365);
    expect(story.body.days.reduce((a: number, b: number) => a + b, 0)).toBe(3);
    expect(story.body.totals).toEqual(['100000', '5000']);
    expect(story.body.categories[0].name).toBe('Food');
    expect(story.body.categories[0].minor).toBe('5000');

    const preview = await call(`/read/ledgers/${ledger}/annual-story?year=2025&zone=Asia%2FShanghai&preview=true`, {}, token);
    expect(preview.status).toBe(200);
    expect(preview.body).toEqual({ active: 3, entries: 3 });

    const status0 = await call('/profile/annual-reminder', {
      method: 'POST', body: JSON.stringify({ action: 'status', year: 2025 }),
    }, token);
    expect(status0.status).toBe(200);
    expect(status0.body.shownYear).toBe(0);
    const claim1 = await call('/profile/annual-reminder', {
      method: 'POST', body: JSON.stringify({ action: 'claim', year: 2025 }),
    }, token);
    expect(claim1.body.granted).toBe(true);
    expect(claim1.body.shownYear).toBe(2025);
    expect(claim1.body.shownAt).toBeGreaterThan(0);
    const claim2 = await call('/profile/annual-reminder', {
      method: 'POST', body: JSON.stringify({ action: 'claim', year: 2025 }),
    }, token);
    expect(claim2.body.granted).toBe(false);
    const mute = await call('/profile/annual-reminder', {
      method: 'POST', body: JSON.stringify({ action: 'mute', year: 2025 }),
    }, token);
    expect(mute.body.muted).toBe(true);
    const enable = await call('/profile/annual-reminder', {
      method: 'POST', body: JSON.stringify({ action: 'enable', year: 2025 }),
    }, token);
    expect(enable.body.muted).toBe(false);
    const hide = await call('/profile/annual-reminder', {
      method: 'POST', body: JSON.stringify({ action: 'hide', year: 2025 }),
    }, token);
    expect(hide.body.hiddenYear).toBe(2025);
    const view = await call('/profile/annual-reminder', {
      method: 'POST', body: JSON.stringify({ action: 'view', year: 2025 }),
    }, token);
    expect(view.body.viewedYear).toBe(2025);
  });

  it('masks shared ledger account privacy and rejects foreign references', async () => {
    const owner = await register('owner113@example.com', 'app');
    const editor = await register('editor113@example.com', 'app');
    const ledger = await createLedger(owner.token, 'lg-shared113');
    await push(owner.token, owner.device, ledger, 'account', 'sh-secret', {
      syncId: 'sh-secret', name: 'Secret', type: 'cash', currency: 'CNY', initialBalance: 123456, excludeFromTotal: true,
    });
    await push(owner.token, owner.device, ledger, 'transaction', 'sh-tx', {
      syncId: 'sh-tx', type: 'expense', amount: 10, happenedAt: '2026-02-01T00:00:00Z', accountId: 'sh-secret',
    });
    // Editor personal ledger also has a transaction to ensure it is not mixed with the shared ledger.
    await push(editor.token, editor.device, 'ed-own', 'ledger', 'ed-own', {
      syncId: 'ed-own', ledgerName: 'Personal', currency: 'CNY',
    });
    const inv = await call(`/ledgers/${ledger}/invites`, {
      method: 'POST', body: JSON.stringify({ role: 'editor', expires_in_hours: 24 }),
    }, owner.token);
    expect([200, 201]).toContain(inv.status);
    const accepted = await call(`/invites/${inv.body.code}/accept`, { method: 'POST', body: '{}' }, editor.token);
    expect(accepted.status).toBe(200);

    const ownerResources = await call(`/ledgers/${ledger}/shared-resources`, {}, owner.token);
    const edResources = await call(`/ledgers/${ledger}/shared-resources`, {}, editor.token);
    expect(ownerResources.body.accounts[0].initial_balance).toBe(123456);
    expect(ownerResources.body.accounts[0].exclude_from_total).toBe(true);
    expect(edResources.body.accounts[0].initial_balance).toBe(0);
    expect(edResources.body.accounts[0].exclude_from_total).toBe(true);

    const edFull = await call(`/sync/full?ledger_id=${ledger}`, {}, editor.token);
    const edSnap = JSON.parse(edFull.body.snapshot.payload.content);
    expect(edSnap.accounts[0].initialBalance).toBe(0);
    expect(edSnap.accounts[0].excludeFromTotal).toBe(true);
    const ownerFull = await call(`/sync/full?ledger_id=${ledger}`, {}, owner.token);
    const ownerSnap = JSON.parse(ownerFull.body.snapshot.payload.content);
    expect(ownerSnap.accounts[0].initialBalance).toBe(123456);

    // Foreign account/category IDs in shared ledger writes are rejected for non-owner.
    const foreign = await call(`/write/ledgers/${ledger}/transactions`, {
      method: 'POST',
      body: JSON.stringify({ tx_type: 'expense', amount: 5, account_id: 'not-owner-account' }),
    }, editor.token);
    expect(foreign.status).toBe(400);

    // Invite invalid format attempts trigger lockout with Retry-After.
    const attacker = await register('rate113@example.com', 'web');
    let last: any = null;
    for (let i = 0; i < 11; i++) {
      last = await call('/invites/ZZZZZZ/preview', { method: 'POST', body: '{}' }, attacker.token);
      if (last.status === 429) break;
    }
    expect(last.status).toBe(429);
    expect(Number(last.headers.get('retry-after'))).toBeGreaterThan(0);
  });
});
