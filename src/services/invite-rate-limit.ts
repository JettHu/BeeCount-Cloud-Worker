/** Shared-ledger invite preview/accept rate limiting and lockout (1.13.0). */
import type { Env } from '../env';
import { all, run } from '../lib/db';
import { json } from '../lib/util';

const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const CODE_SET = new Set(CODE_ALPHABET.split(''));
export const INVITE_CODE_LENGTH = 6;

const DEFAULTS = {
  windowSeconds: 60,
  userMaxRequests: 10,
  ipMaxRequests: 30,
  lockoutWindowSeconds: 900,
  userMaxFailures: 10,
  ipMaxFailures: 30,
  lockoutDurationSeconds: 900,
};

export function normalizeInviteCode(raw: unknown): string {
  return String(raw || '').replace(/[\s-]/g, '').toUpperCase();
}

export function isValidInviteCodeFormat(code: string): boolean {
  return code.length === INVITE_CODE_LENGTH && [...code].every((ch) => CODE_SET.has(ch));
}

export function inviteClientIp(c: any): string {
  const headers = c.req.raw.headers;
  const cf = headers.get('cf-connecting-ip');
  if (cf) return cf;
  const xff = headers.get('x-forwarded-for');
  if (xff) return xff.split(',')[0]!.trim() || 'unknown';
  const real = headers.get('x-real-ip');
  return real || 'unknown';
}

function envNumber(env: Env, key: string, fallback: number): number {
  const value = Number((env as any)[key]);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

function limits(env: Env) {
  return {
    windowSeconds: envNumber(env, 'INVITE_RATE_LIMIT_WINDOW_SECONDS', DEFAULTS.windowSeconds),
    userMaxRequests: envNumber(env, 'INVITE_RATE_LIMIT_MAX_REQUESTS', DEFAULTS.userMaxRequests),
    ipMaxRequests: envNumber(env, 'INVITE_IP_RATE_LIMIT_MAX_REQUESTS', DEFAULTS.ipMaxRequests),
    lockoutWindowSeconds: envNumber(env, 'INVITE_LOCKOUT_WINDOW_SECONDS', DEFAULTS.lockoutWindowSeconds),
    userMaxFailures: envNumber(env, 'INVITE_LOCKOUT_MAX_FAILURES', DEFAULTS.userMaxFailures),
    ipMaxFailures: envNumber(env, 'INVITE_IP_LOCKOUT_MAX_FAILURES', DEFAULTS.ipMaxFailures),
    lockoutDurationSeconds: envNumber(env, 'INVITE_LOCKOUT_DURATION_SECONDS', DEFAULTS.lockoutDurationSeconds),
  };
}

/** Check lockouts + sliding window; returns a 429 Response when denied. */
export async function enforceInviteRateLimit(
  env: Env,
  c: any,
  userId: string,
): Promise<Response | null> {
  const now = Date.now();
  const ip = inviteClientIp(c);
  const cfg = limits(env);

  const locked = await all<{ scope: string; until: number }>(
    env.DB,
    `SELECT scope, until FROM invite_rate_lockouts
     WHERE until > ? AND ((scope = 'user' AND key = ?) OR (scope = 'ip' AND key = ?))`,
    now,
    userId,
    ip,
  );
  if (locked.length) {
    const until = Math.max(...locked.map((row) => Number(row.until || 0)));
    const retry = Math.max(1, Math.ceil((until - now) / 1000));
    return json(
      { detail: 'Too many failed invite attempts. Please try again later.' },
      429,
      { 'Retry-After': String(retry) },
    );
  }

  const windowStart = now - cfg.windowSeconds * 1000;
  const counts = await all<{ scope: string; c: number; mn: number | null }>(
    env.DB,
    `SELECT scope, COUNT(*) AS c, MIN(at) AS mn FROM invite_rate_events
     WHERE kind = 'request' AND at > ? AND ((scope = 'user' AND key = ?) OR (scope = 'ip' AND key = ?))
     GROUP BY scope`,
    windowStart,
    userId,
    ip,
  );
  const byScope = new Map(counts.map((row) => [row.scope, row]));
  const userRow = byScope.get('user');
  const ipRow = byScope.get('ip');
  const retryFor = (row: { c: number; mn: number | null } | undefined, max: number) => {
    if (!row || Number(row.c || 0) < max) return null;
    const oldest = Number(row.mn || now);
    return Math.max(1, Math.ceil((oldest + cfg.windowSeconds * 1000 - now) / 1000));
  };
  const userRetry = retryFor(userRow, cfg.userMaxRequests);
  const ipRetry = retryFor(ipRow, cfg.ipMaxRequests);
  const retry = userRetry ?? ipRetry;
  if (retry !== null) {
    return json(
      { detail: 'Too many invite requests. Please try again later.' },
      429,
      { 'Retry-After': String(retry) },
    );
  }

  const cutoff = now - Math.max(cfg.lockoutWindowSeconds, cfg.windowSeconds) * 2 * 1000;
  await env.DB.batch([
    env.DB.prepare(`INSERT INTO invite_rate_events (scope, key, kind, at) VALUES ('user', ?, 'request', ?)`).bind(userId, now),
    env.DB.prepare(`INSERT INTO invite_rate_events (scope, key, kind, at) VALUES ('ip', ?, 'request', ?)`).bind(ip, now),
    env.DB.prepare(`DELETE FROM invite_rate_events WHERE at < ?`).bind(cutoff),
  ]);
  return null;
}

/** Record a failed code attempt and trigger a lockout when thresholds are hit. */
export async function recordInviteFailure(env: Env, c: any, userId: string): Promise<void> {
  const now = Date.now();
  const ip = inviteClientIp(c);
  const cfg = limits(env);
  const cutoff = now - cfg.lockoutWindowSeconds * 1000;
  await env.DB.batch([
    env.DB.prepare(`INSERT INTO invite_rate_events (scope, key, kind, at) VALUES ('user', ?, 'failure', ?)`).bind(userId, now),
    env.DB.prepare(`INSERT INTO invite_rate_events (scope, key, kind, at) VALUES ('ip', ?, 'failure', ?)`).bind(ip, now),
  ]);
  const counts = await all<{ scope: string; c: number }>(
    env.DB,
    `SELECT scope, COUNT(*) AS c FROM invite_rate_events
     WHERE kind = 'failure' AND at > ? AND ((scope = 'user' AND key = ?) OR (scope = 'ip' AND key = ?))
     GROUP BY scope`,
    cutoff,
    userId,
    ip,
  );
  const byScope = new Map(counts.map((row) => [row.scope, Number(row.c || 0)]));
  const until = now + cfg.lockoutDurationSeconds * 1000;
  const statements: D1PreparedStatement[] = [];
  if ((byScope.get('user') || 0) >= cfg.userMaxFailures) {
    statements.push(
      env.DB.prepare(
        `INSERT INTO invite_rate_lockouts (scope, key, until) VALUES ('user', ?, ?)
         ON CONFLICT(scope, key) DO UPDATE SET until = excluded.until`,
      ).bind(userId, until),
    );
  }
  if ((byScope.get('ip') || 0) >= cfg.ipMaxFailures) {
    statements.push(
      env.DB.prepare(
        `INSERT INTO invite_rate_lockouts (scope, key, until) VALUES ('ip', ?, ?)
         ON CONFLICT(scope, key) DO UPDATE SET until = excluded.until`,
      ).bind(ip, until),
    );
  }
  if (statements.length) await env.DB.batch(statements);
}
