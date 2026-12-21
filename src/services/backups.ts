/**
 * Cloudflare-native backup schedules / runs (1.12 backup notification parity).
 *
 * The upstream Python server uses rclone remotes and APScheduler. On Workers
 * there is no rclone: the built-in target is the R2 bucket already used by
 * `/admin/backups/create`, and the every-5-minute Cron fires due schedules.
 * Runs reuse the same `backups/<ledger>/<id>.json` artifact format so the
 * existing restore endpoint works unchanged.
 */
import type { Env } from '../env';
import { all, one, run } from '../lib/db';
import { listAccessibleLedgers, type LedgerRow } from '../lib/ledger';
import { buildSnapshot } from '../lib/snapshot';
import { HttpError, nowIso, parseJson, sha256Hex, toInt } from '../lib/util';
import { localCandidates } from './recurring';

export const BACKUP_TIME_ZONE = 'Asia/Shanghai';
export const BUILTIN_REMOTE_ID = 1;
export const BUILTIN_REMOTE_NAME = 'Cloudflare R2';

export type BackupScheduleRow = {
  id: number;
  user_id: string;
  name: string;
  cron_expr: string;
  retention_days: number;
  include_attachments: number;
  enabled: number;
  remote_ids_json: string;
  cron_effective_at: string | null;
  created_at: string;
  updated_at: string;
};

export type BackupRunRow = {
  id: number;
  schedule_id: number | null;
  user_id: string;
  trigger: string;
  started_at: string;
  finished_at: string | null;
  status: string;
  backup_filename: string | null;
  bytes_total: number | null;
  error_message: string | null;
  log_text: string | null;
  targets_json: string;
};

/* ------------------------------- cron parser ------------------------------- */

type CronSpec = {
  minutes: number[];
  hours: number[];
  doms: Set<number>;
  months: Set<number>;
  dows: Set<number>;
  domAny: boolean;
  dowAny: boolean;
};

const cronCache = new Map<string, CronSpec>();

function parseCronField(raw: string, min: number, max: number, normalize?: (n: number) => number): Set<number> {
  const out = new Set<number>();
  for (const part of raw.split(',')) {
    const [base, stepRaw] = part.split('/');
    const step = stepRaw === undefined ? 1 : Number(stepRaw);
    if (!Number.isInteger(step) || step < 1) throw new Error('Invalid cron step');
    let start: number;
    let end: number;
    if (base === '*') {
      start = min;
      end = max;
    } else if (base.includes('-')) {
      const [a, b] = base.split('-').map(Number);
      if (!Number.isInteger(a) || !Number.isInteger(b) || a > b) throw new Error('Invalid cron range');
      start = a;
      end = b;
    } else {
      start = end = Number(base);
      if (stepRaw !== undefined) end = max;
    }
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < min || end > max) {
      throw new Error('Cron value out of range');
    }
    for (let value = start; value <= end; value += step) {
      const normalized = normalize ? normalize(value) : value;
      out.add(normalized);
    }
  }
  if (!out.size) throw new Error('Empty cron field');
  return out;
}

export function parseCron(expr: string): CronSpec {
  const key = String(expr || '').trim();
  const cached = cronCache.get(key);
  if (cached) return cached;
  const fields = key.split(/\s+/);
  if (fields.length !== 5) throw new Error('cron_expr must have five fields');
  const dowNorm = (n: number) => (n === 7 ? 0 : n);
  const spec: CronSpec = {
    minutes: [...parseCronField(fields[0], 0, 59)].sort((a, b) => a - b),
    hours: [...parseCronField(fields[1], 0, 23)].sort((a, b) => a - b),
    doms: parseCronField(fields[2], 1, 31),
    months: parseCronField(fields[3], 1, 12),
    dows: parseCronField(fields[4], 0, 7, dowNorm),
    domAny: fields[2] === '*',
    dowAny: fields[4] === '*',
  };
  cronCache.set(key, spec);
  return spec;
}

export function isValidCron(expr: string): boolean {
  try { parseCron(expr); return true; } catch { return false; }
}

function dayMatches(spec: CronSpec, day: number, dow: number): boolean {
  const domMatch = spec.doms.has(day);
  const dowMatch = spec.dows.has(dow);
  if (spec.domAny && spec.dowAny) return true;
  if (spec.domAny) return dowMatch;
  if (spec.dowAny) return domMatch;
  return domMatch || dowMatch;
}

/** Next fire strictly after `afterMs`, in the backup scheduler time zone. */
export function nextCronFire(expr: string, afterMs: number, tz = BACKUP_TIME_ZONE): number | null {
  const spec = parseCron(expr);
  const p = localWall(afterMs, tz);
  const startDay = Date.UTC(p.y, p.mo - 1, p.d);
  for (let i = 0; i < 366 * 5; i++) {
    const d = new Date(startDay + i * 86400_000);
    const y = d.getUTCFullYear();
    const mo = d.getUTCMonth() + 1;
    const day = d.getUTCDate();
    if (!spec.months.has(mo)) continue;
    if (!dayMatches(spec, day, d.getUTCDay())) continue;
    for (const h of spec.hours) {
      for (const mi of spec.minutes) {
        const candidates = localCandidates({ y, mo, d: day, h, mi, s: 0 }, tz);
        for (const c of candidates) if (c > afterMs) return c;
      }
    }
  }
  return null;
}

function localWall(ms: number, tz: string) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
  }).formatToParts(new Date(ms));
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value || 0);
  return { y: get('year'), mo: get('month'), d: get('day'), h: get('hour'), mi: get('minute'), s: get('second') };
}

/* ---------------------------------- remotes -------------------------------- */

export function builtinBackupRemote() {
  return {
    id: BUILTIN_REMOTE_ID,
    name: BUILTIN_REMOTE_NAME,
    backend_type: 'r2',
    encrypted: false,
    config_summary: { bucket: 'beecount-attachments', prefix: 'backups/' },
    last_test_at: null,
    last_test_ok: true,
    last_test_error: null,
    created_at: '2026-01-01T00:00:00.000Z',
  };
}

/* -------------------------------- serializers ------------------------------ */

function parseRemoteIds(raw: unknown): number[] {
  const parsed = parseJson<any>(raw, [BUILTIN_REMOTE_ID]);
  const ids = Array.isArray(parsed) ? parsed.map((v) => Number(v)).filter((v) => Number.isInteger(v)) : [];
  const unique = [...new Set(ids)];
  return unique.length ? unique : [BUILTIN_REMOTE_ID];
}

function scheduleOut(row: BackupScheduleRow, latestRun?: BackupRunRow | null) {
  const lastRunAt = latestRun?.started_at ?? null;
  return {
    id: Number(row.id),
    name: row.name,
    cron_expr: row.cron_expr,
    retention_days: Number(row.retention_days),
    include_attachments: !!row.include_attachments,
    enabled: !!row.enabled,
    next_run_at: row.enabled ? (() => {
      const due = nextCronFire(row.cron_expr, Date.now());
      return due === null ? null : new Date(due).toISOString();
    })() : null,
    last_run_at: lastRunAt,
    last_run_status: latestRun?.status ?? null,
    remote_ids: parseRemoteIds(row.remote_ids_json),
    created_at: row.created_at,
  };
}

export function runOut(row: BackupRunRow, scheduleName: string | null = null) {
  let targets: any[] = [];
  try { targets = JSON.parse(row.targets_json || '[]'); } catch { targets = []; }
  return {
    id: Number(row.id),
    schedule_id: row.schedule_id == null ? null : Number(row.schedule_id),
    schedule_name: scheduleName,
    started_at: row.started_at,
    finished_at: row.finished_at,
    status: row.status,
    backup_filename: row.backup_filename,
    bytes_total: row.bytes_total == null ? null : Number(row.bytes_total),
    error_message: row.error_message,
    log_text: row.log_text,
    targets,
  };
}

/* --------------------------------- schedules ------------------------------- */

async function latestRun(env: Env, scheduleId: number): Promise<BackupRunRow | null> {
  return one<BackupRunRow>(
    env.DB,
    `SELECT * FROM backup_runs WHERE schedule_id = ? ORDER BY started_at DESC, id DESC LIMIT 1`,
    scheduleId,
  );
}

export async function listBackupSchedules(env: Env, userId: string) {
  const rows = await all<BackupScheduleRow>(
    env.DB,
    `SELECT * FROM backup_schedules WHERE user_id = ? ORDER BY id`,
    userId,
  );
  const out = [];
  for (const row of rows) out.push(scheduleOut(row, await latestRun(env, Number(row.id))));
  return out;
}

function validateScheduleInput(body: Record<string, any>, partial = false) {
  const out: Record<string, any> = {};
  if (!partial || body.name !== undefined) {
    const name = String(body.name || '').trim();
    if (!name) throw new HttpError(422, 'name is required');
    if (name.length > 120) throw new HttpError(422, 'name is too long');
    out.name = name;
  }
  if (!partial || body.cron_expr !== undefined) {
    const expr = String(body.cron_expr || '').trim();
    if (!isValidCron(expr)) throw new HttpError(422, 'Invalid cron_expr');
    out.cron_expr = expr;
  }
  if (body.retention_days !== undefined) {
    const days = toInt(body.retention_days, 30);
    if (days < 1 || days > 3650) throw new HttpError(422, 'retention_days must be between 1 and 3650');
    out.retention_days = days;
  } else if (!partial) out.retention_days = 30;
  if (body.include_attachments !== undefined) out.include_attachments = body.include_attachments ? 1 : 0;
  else if (!partial) out.include_attachments = 1;
  if (body.enabled !== undefined) out.enabled = body.enabled ? 1 : 0;
  else if (!partial) out.enabled = 1;
  if (body.remote_ids !== undefined) {
    const ids = Array.isArray(body.remote_ids) ? body.remote_ids.map(Number) : [];
    if (!ids.length || ids.some((id) => id !== BUILTIN_REMOTE_ID)) {
      throw new HttpError(422, 'Only remote_id 1 (Cloudflare R2) is available in the Workers build');
    }
    out.remote_ids_json = JSON.stringify([BUILTIN_REMOTE_ID]);
  } else if (!partial) out.remote_ids_json = JSON.stringify([BUILTIN_REMOTE_ID]);
  return out;
}

export async function getBackupScheduleRow(env: Env, userId: string, id: number): Promise<BackupScheduleRow> {
  const row = await one<BackupScheduleRow>(
    env.DB,
    `SELECT * FROM backup_schedules WHERE id = ? AND user_id = ?`,
    id, userId,
  );
  if (!row) throw new HttpError(404, 'Backup schedule not found');
  return row;
}

export async function createBackupSchedule(env: Env, userId: string, body: Record<string, any>) {
  const fields = validateScheduleInput(body, false);
  const now = nowIso();
  const res = await run(
    env.DB,
    `INSERT INTO backup_schedules
      (user_id, name, cron_expr, retention_days, include_attachments, enabled, remote_ids_json, cron_effective_at, created_at, updated_at)
     VALUES (?,?,?,?,?,?,?,?,?,?)`,
    userId, fields.name, fields.cron_expr, fields.retention_days, fields.include_attachments,
    fields.enabled, fields.remote_ids_json, now, now, now,
  );
  const row = await getBackupScheduleRow(env, userId, Number(res.meta?.last_row_id || 0));
  return scheduleOut(row, null);
}

export async function updateBackupSchedule(env: Env, userId: string, id: number, body: Record<string, any>) {
  const existing = await getBackupScheduleRow(env, userId, id);
  const fields = validateScheduleInput(body, true);
  const now = nowIso();
  const sets: string[] = [];
  const binds: unknown[] = [];
  for (const [key, value] of Object.entries(fields)) {
    sets.push(`${key} = ?`);
    binds.push(value);
  }
  if (fields.cron_expr !== undefined && fields.cron_expr !== existing.cron_expr) {
    sets.push('cron_effective_at = ?');
    binds.push(now);
  }
  if (!sets.length) return scheduleOut(existing, await latestRun(env, id));
  sets.push('updated_at = ?');
  binds.push(now, id, userId);
  await run(env.DB, `UPDATE backup_schedules SET ${sets.join(', ')} WHERE id = ? AND user_id = ?`, ...binds);
  const row = await getBackupScheduleRow(env, userId, id);
  return scheduleOut(row, await latestRun(env, id));
}

export async function deleteBackupSchedule(env: Env, userId: string, id: number) {
  await getBackupScheduleRow(env, userId, id);
  await run(env.DB, `UPDATE backup_runs SET schedule_id = NULL WHERE schedule_id = ? AND user_id = ?`, id, userId);
  await run(env.DB, `DELETE FROM backup_schedules WHERE id = ? AND user_id = ?`, id, userId);
  return { ok: true };
}

/* ----------------------------------- runs ---------------------------------- */

async function retentionCleanup(env: Env, schedule: BackupScheduleRow, nowMs: number): Promise<void> {
  if (!env.BUCKET) return;
  const retentionDays = Number(schedule.retention_days || 30);
  if (retentionDays <= 0) return;
  const cutoff = new Date(nowMs - retentionDays * 86400_000).toISOString();
  const list = await env.BUCKET.list({ prefix: 'backups/', limit: 1000, include: ['customMetadata'] as any });
  for (const obj of list.objects) {
    const meta = (obj.customMetadata || {}) as Record<string, string>;
    if (meta.schedule_id !== String(schedule.id)) continue;
    const createdAt = meta.created_at || obj.uploaded?.toISOString() || '';
    if (createdAt && createdAt < cutoff) await env.BUCKET.delete(obj.key);
  }
}

export async function executeBackupRun(env: Env, schedule: BackupScheduleRow, trigger = 'schedule') {
  const startedAt = nowIso();
  const startedMs = Date.now();
  const insert = await run(
    env.DB,
    `INSERT INTO backup_runs (schedule_id, user_id, trigger, started_at, status, targets_json)
     VALUES (?,?,?,?,?,?)`,
    schedule.id, schedule.user_id, trigger, startedAt, 'running', '[]',
  );
  const runId = Number(insert.meta?.last_row_id || 0);
  const targets: any[] = [];
  let status = 'succeeded';
  let errorMessage: string | null = null;
  let bytesTotal = 0;
  const logs: string[] = [];
  try {
    if (!env.BUCKET) throw new Error('R2 is not configured');
    const ledgers = (await listAccessibleLedgers(env, schedule.user_id)).filter((l) => (l.role || 'owner') === 'owner');
    logs.push(`Started ${trigger} backup for ${ledgers.length} ledger(s)`);
    for (let i = 0; i < ledgers.length; i++) {
      const ledger: LedgerRow = ledgers[i];
      const tStarted = nowIso();
      try {
        const snapshot = await buildSnapshot(env, ledger);
        const content = JSON.stringify(snapshot);
        const id = `bkp_${crypto.randomUUID().replace(/-/g, '')}`;
        const checksum = await sha256Hex(content);
        const createdAt = nowIso();
        const bytes = new TextEncoder().encode(content).length;
        await env.BUCKET.put(`backups/${ledger.external_id}/${id}.json`, content, {
          httpMetadata: { contentType: 'application/json' },
          customMetadata: {
            id, ledger_id: ledger.external_id, kind: 'snapshot', checksum, created_at: createdAt,
            created_by: 'backup-schedule', note: `schedule:${schedule.id}`,
            schedule_id: String(schedule.id), run_id: String(runId),
          },
        });
        bytesTotal += bytes;
        targets.push({
          id: i + 1, remote_id: BUILTIN_REMOTE_ID, remote_name: BUILTIN_REMOTE_NAME,
          status: 'succeeded', started_at: tStarted, finished_at: nowIso(),
          bytes_transferred: bytes, error_message: null,
        });
        logs.push(`Ledger ${ledger.external_id}: uploaded ${bytes} bytes (${id})`);
      } catch (err) {
        const message = String((err as Error)?.message || err);
        targets.push({
          id: i + 1, remote_id: BUILTIN_REMOTE_ID, remote_name: BUILTIN_REMOTE_NAME,
          status: 'failed', started_at: tStarted, finished_at: nowIso(),
          bytes_transferred: null, error_message: message,
        });
        logs.push(`Ledger ${ledger.external_id}: failed: ${message}`);
      }
    }
    const failed = targets.filter((t) => t.status === 'failed').length;
    if (failed && failed === targets.length) {
      status = 'failed';
      errorMessage = targets.find((t) => t.error_message)?.error_message || 'All backup targets failed';
    } else if (failed) {
      status = 'partial';
      errorMessage = `${failed} of ${targets.length} ledger backups failed`;
    } else if (!ledgers.length) {
      logs.push('No owned ledgers to back up');
    }
    if (status !== 'failed') await retentionCleanup(env, schedule, startedMs);
  } catch (err) {
    status = 'failed';
    errorMessage = String((err as Error)?.message || err);
    logs.push(`Backup failed: ${errorMessage}`);
  }
  const finishedAt = nowIso();
  const filename = `${String(schedule.name || 'backup').replace(/[^\w.-]+/g, '_')}-${startedAt.replace(/[:.]/g, '-')}.json`;
  await run(
    env.DB,
    `UPDATE backup_runs
     SET finished_at = ?, status = ?, backup_filename = ?, bytes_total = ?, error_message = ?, log_text = ?, targets_json = ?
     WHERE id = ?`,
    finishedAt, status, filename, bytesTotal, errorMessage, logs.join('\n'), JSON.stringify(targets), runId,
  );
  const row = await one<BackupRunRow>(env.DB, `SELECT * FROM backup_runs WHERE id = ?`, runId);
  return runOut(row as BackupRunRow, schedule.name);
}

export async function runBackupNow(env: Env, userId: string, scheduleId: number) {
  const schedule = await getBackupScheduleRow(env, userId, scheduleId);
  return executeBackupRun(env, schedule, 'manual');
}

export async function listBackupRuns(env: Env, userId: string, opts: { scheduleId?: number | null; limit?: number; offset?: number } = {}) {
  const limit = Math.max(1, Math.min(100, opts.limit ?? 20));
  const offset = Math.max(0, opts.offset ?? 0);
  const where = ['r.user_id = ?'];
  const binds: unknown[] = [userId];
  if (opts.scheduleId != null) {
    where.push('r.schedule_id = ?');
    binds.push(opts.scheduleId);
  }
  const totalRow = await one<{ n: number }>(env.DB, `SELECT COUNT(*) AS n FROM backup_runs r WHERE ${where.join(' AND ')}`, ...binds);
  const rows = await all<BackupRunRow & { schedule_name: string | null }>(
    env.DB,
    `SELECT r.*, s.name AS schedule_name FROM backup_runs r
     LEFT JOIN backup_schedules s ON s.id = r.schedule_id
     WHERE ${where.join(' AND ')}
     ORDER BY r.started_at DESC, r.id DESC LIMIT ? OFFSET ?`,
    ...binds, limit, offset,
  );
  return { items: rows.map((r) => runOut(r, r.schedule_name)), total: Number(totalRow?.n || 0) };
}

export async function getBackupRun(env: Env, userId: string, id: number) {
  const row = await one<BackupRunRow & { schedule_name: string | null }>(
    env.DB,
    `SELECT r.*, s.name AS schedule_name FROM backup_runs r
     LEFT JOIN backup_schedules s ON s.id = r.schedule_id
     WHERE r.id = ? AND r.user_id = ?`,
    id, userId,
  );
  if (!row) throw new HttpError(404, 'Backup run not found');
  return runOut(row, row.schedule_name);
}

/* ------------------------------ cron execution ----------------------------- */

export async function runDueBackups(env: Env): Promise<{ ran: number; errors: number }> {
  const now = Date.now();
  const schedules = await all<BackupScheduleRow>(
    env.DB,
    `SELECT * FROM backup_schedules WHERE enabled = 1 ORDER BY id`,
  );
  let ran = 0;
  let errors = 0;
  for (const schedule of schedules) {
    try {
      const effective = schedule.cron_effective_at || schedule.created_at;
      const last = await one<{ started_at: string }>(
        env.DB,
        `SELECT started_at FROM backup_runs WHERE schedule_id = ? ORDER BY started_at DESC, id DESC LIMIT 1`,
        schedule.id,
      );
      const since = Math.max(Date.parse(effective) || 0, last ? (Date.parse(last.started_at) || 0) : 0);
      const due = nextCronFire(schedule.cron_expr, since);
      if (due === null || due > now) continue;
      const outcome = await executeBackupRun(env, schedule, 'schedule');
      if (outcome.status === 'failed') errors++;
      ran++;
    } catch (err) {
      errors++;
      console.error('backup schedule failed', schedule.id, String((err as Error)?.message || err));
    }
  }
  return { ran, errors };
}
