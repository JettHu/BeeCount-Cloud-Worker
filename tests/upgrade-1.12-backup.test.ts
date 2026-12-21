import { SELF, env } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { runDueBackups } from '../src/services/backups';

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
async function adminSetup(prefix: string) {
  seq += 1;
  const reg = await call('/auth/register', {
    method: 'POST',
    body: JSON.stringify({
      email: `${prefix}-${seq}@example.com`, password: 'secret123',
      client_type: 'web', device_name: `${prefix}-admin`, platform: 'web',
    }),
  });
  expect(reg.status).toBe(200);
  const token = reg.body.access_token as string;
  const userId = reg.body.user.id as string;
  await env.DB.prepare(`UPDATE users SET is_admin = 1 WHERE id = ?`).bind(userId).run();
  const ledger = `${prefix}${seq}`;
  expect((await call('/write/ledgers', {
    method: 'POST', body: JSON.stringify({ ledger_id: ledger, ledger_name: ledger, currency: 'CNY' }),
  }, token)).status).toBe(200);
  return { token, userId, ledger };
}

describe('1.12 backup schedules, runs and notifications', () => {
  it('creates an R2-backed schedule, runs it now and lists artifacts', async () => {
    const { token, ledger } = await adminSetup('bkp');
    const remotes = await call('/admin/backup/remotes', {}, token);
    expect(remotes.status).toBe(200);
    expect(remotes.body[0].id).toBe(1);
    expect(remotes.body[0].backend_type).toBe('r2');

    const bad = await call('/admin/backup/schedules', {
      method: 'POST', body: JSON.stringify({ name: 'Bad', cron_expr: 'not a cron', remote_ids: [1] }),
    }, token);
    expect(bad.status).toBe(422);

    const created = await call('/admin/backup/schedules', {
      method: 'POST',
      body: JSON.stringify({
        name: 'Daily R2', cron_expr: '0 4 * * *', retention_days: 7,
        include_attachments: true, enabled: true, remote_ids: [1],
      }),
    }, token);
    expect(created.status).toBe(200);
    expect(created.body.id).toBeGreaterThan(0);
    expect(created.body.next_run_at).toBeTruthy();

    const list = await call('/admin/backup/schedules', {}, token);
    expect(list.body.some((s: any) => s.id === created.body.id && s.name === 'Daily R2')).toBe(true);

    const ran = await call(`/admin/backup/schedules/${created.body.id}/run-now`, { method: 'POST', body: '{}' }, token);
    expect(ran.status).toBe(200);
    expect(ran.body.status).toBe('succeeded');
    expect(ran.body.targets.length).toBe(1);
    expect(ran.body.targets[0].status).toBe('succeeded');
    expect(ran.body.bytes_total).toBeGreaterThan(0);

    const runs = await call('/admin/backup/runs?limit=10', {}, token);
    expect(runs.status).toBe(200);
    expect(runs.body.total).toBe(1);
    expect(runs.body.items[0].schedule_name).toBe('Daily R2');

    const detail = await call(`/admin/backup/runs/${ran.body.id}`, {}, token);
    expect(detail.status).toBe(200);
    expect(detail.body.status).toBe('succeeded');

    const artifacts = await call('/admin/backups/artifacts', {}, token);
    expect(artifacts.status).toBe(200);
    expect(artifacts.body.items.some((a: any) => a.ledger_id === ledger)).toBe(true);

    const updated = await call(`/admin/backup/schedules/${created.body.id}`, {
      method: 'PATCH', body: JSON.stringify({ enabled: false, retention_days: 14 }),
    }, token);
    expect(updated.status).toBe(200);
    expect(updated.body.enabled).toBe(false);
    expect(updated.body.retention_days).toBe(14);

    const removed = await call(`/admin/backup/schedules/${created.body.id}`, { method: 'DELETE' }, token);
    expect(removed.status).toBe(200);
    const after = await call('/admin/backup/runs?limit=10', {}, token);
    expect(after.body.total).toBe(1);
    expect(after.body.items[0].schedule_id).toBeNull();
  });

  it('emits backup_schedule_issue for consecutive failures and clears when disabled', async () => {
    const { token, userId } = await adminSetup('bkpnotice');
    const created = await call('/admin/backup/schedules', {
      method: 'POST',
      body: JSON.stringify({
        name: 'Nightly', cron_expr: '0 4 * * *', retention_days: 30,
        include_attachments: true, enabled: true, remote_ids: [1],
      }),
    }, token);
    expect(created.status).toBe(200);
    let notices = await call('/notifications', {}, token);
    expect(notices.status).toBe(200);
    expect(notices.body.some((n: any) => n.type === 'backup_schedule_issue')).toBe(false);

    const now = Date.now();
    for (let i = 0; i < 2; i++) {
      await env.DB.prepare(
        `INSERT INTO backup_runs (schedule_id, user_id, trigger, started_at, finished_at, status, error_message, targets_json)
         VALUES (?,?,'schedule',?,?,'failed','r2 error','[]')`,
      ).bind(created.body.id, userId, new Date(now + 1000 * i).toISOString(), new Date(now + 1000 * (i + 1)).toISOString()).run();
    }
    notices = await call('/notifications', {}, token);
    const notice = notices.body.find((n: any) => n.type === 'backup_schedule_issue');
    expect(notice).toBeTruthy();
    expect(notice.schedule_id).toBe(created.body.id);
    expect(notice.reason).toBe('failed');
    expect(notice.count).toBe(2);

    const read = await call('/notifications/read', { method: 'POST', body: JSON.stringify({ ids: [notice.id] }) }, token);
    expect(read.status).toBe(204);
    notices = await call('/notifications', {}, token);
    expect(notices.body.find((n: any) => n.id === notice.id)?.unread).toBe(false);

    await call(`/admin/backup/schedules/${created.body.id}`, { method: 'PATCH', body: JSON.stringify({ enabled: false }) }, token);
    notices = await call('/notifications', {}, token);
    expect(notices.body.some((n: any) => n.type === 'backup_schedule_issue')).toBe(false);
  });

  it('fires due schedules once per cron window and runs a ledger snapshot', async () => {
    const { token, userId, ledger } = await adminSetup('bkpdue');
    const twoHoursAgo = new Date(Date.now() - 2 * 3600_000).toISOString();
    const inserted = await env.DB.prepare(
      `INSERT INTO backup_schedules
        (user_id, name, cron_expr, retention_days, include_attachments, enabled, remote_ids_json, cron_effective_at, created_at, updated_at)
       VALUES (?,?,?,?,?,?,?,?,?,?)`,
    ).bind(userId, 'Every 10', '*/10 * * * *', 30, 1, 1, '[1]', twoHoursAgo, twoHoursAgo, twoHoursAgo).run();
    const scheduleId = Number(inserted.meta.last_row_id);
    const first = await runDueBackups(env as any);
    expect(first.ran).toBeGreaterThanOrEqual(1);
    const rows = await env.DB.prepare(`SELECT * FROM backup_runs WHERE schedule_id = ?`).bind(scheduleId).all<any>();
    expect(rows.results.length).toBe(1);
    expect(rows.results[0].status).toBe('succeeded');
    const second = await runDueBackups(env as any);
    expect(second.ran).toBe(0);
    const txs = await call(`/read/ledgers/${ledger}/transactions?limit=5`, {}, token);
    expect(txs.status).toBe(200);
  });
});
