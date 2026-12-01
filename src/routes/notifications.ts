import { Hono } from 'hono';
import type { AppContext } from '../lib/auth';
import { authMiddleware, SCOPE_APP_WRITE, SCOPE_WEB_READ, SCOPE_WEB_WRITE, requireScopes } from '../lib/auth';
import { all, run } from '../lib/db';
import { json } from '../lib/util';
import { activeNotices, applyReadState, readKeysOf } from '../services/notifications';

export const notificationRoutes = new Hono<AppContext>();

notificationRoutes.use('*', authMiddleware());

notificationRoutes.get('/', requireScopes(SCOPE_WEB_READ, SCOPE_APP_WRITE), async (c) => {
  const auth = c.get('auth');
  const notices = await applyReadState(c.env.DB, auth.user.id, await activeNotices(c.env.DB, auth.user.id));
  return json(
    notices.map((notice) => {
      const { receipt_ids: _receiptIds, ...rest } = notice as any;
      return rest;
    }),
    200,
    { 'cache-control': 'no-store' },
  );
});

notificationRoutes.post('/read', requireScopes(SCOPE_WEB_WRITE, SCOPE_APP_WRITE), async (c) => {
  const auth = c.get('auth');
  const body = await c.req.json().catch(() => ({}));
  const ids = Array.isArray(body?.ids) ? [...new Set(body.ids.map((v: any) => String(v)).filter(Boolean))] : [];
  if (!ids.length || ids.length > 200) return json({ detail: 'ids must contain 1..200 items' }, 422);
  const requested = new Set(ids);
  const active = await activeNotices(c.env.DB, auth.user.id);
  const keys = new Set<string>();
  for (const notice of active) {
    if (!requested.has(notice.id)) continue;
    for (const key of readKeysOf(notice)) keys.add(key);
  }
  if (keys.size) {
    const statements = [...keys].map((key) =>
      c.env.DB.prepare(
        `INSERT INTO user_notification_reads (user_id, notification_id) VALUES (?, ?)
         ON CONFLICT(user_id, notification_id) DO NOTHING`,
      ).bind(auth.user.id, key),
    );
    for (let i = 0; i < statements.length; i += 100) {
      await c.env.DB.batch(statements.slice(i, i + 100));
    }
  }
  return c.body(null, 204);
});
