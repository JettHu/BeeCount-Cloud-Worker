import { Hono } from 'hono';
import type { AppContext } from '../lib/auth';
import { authMiddleware, SCOPE_APP_WRITE, SCOPE_WEB_READ, SCOPE_WEB_WRITE, requireScopes } from '../lib/auth';
import { json } from '../lib/util';
import { changeRecurringRule, listRecurringRules } from '../services/recurring';

export const recurringRoutes = new Hono<AppContext>();

recurringRoutes.get('/ledgers/:ledgerId/recurring-rules', authMiddleware(), requireScopes(SCOPE_APP_WRITE, SCOPE_WEB_READ), async (c) => {
  const auth = c.get('auth');
  return json(await listRecurringRules(c.env, auth.user.id, String(c.req.param('ledgerId') || '')));
});

recurringRoutes.post('/ledgers/:ledgerId/recurring-rules', authMiddleware(), requireScopes(SCOPE_APP_WRITE, SCOPE_WEB_WRITE), async (c) => {
  const auth = c.get('auth');
  const body = await c.req.json().catch(() => ({}));
  return json(await changeRecurringRule(c.env, auth.user.id, String(c.req.param('ledgerId') || ''), body));
});
