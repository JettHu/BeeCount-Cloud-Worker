/**
 * 认证设备的增量同步连续失败计数（对齐上游 1.10.x services/sync_health.py）。
 * 连续 >= 3 次失败会出现在通知中心。
 */
export type SyncDirection = 'push' | 'pull';
export type SyncFailureReason = 'changes_rejected' | 'server_error';

export const SYNC_FAILURE_THRESHOLD = 3;

function nowUtc(): string {
  return new Date().toISOString();
}

export async function recordSyncFailure(
  db: D1Database,
  deviceId: string | null | undefined,
  direction: SyncDirection,
  reason: SyncFailureReason,
): Promise<void> {
  if (!deviceId) return;
  const now = nowUtc();
  try {
    await db
      .prepare(
        `INSERT INTO device_sync_failures
           (device_id, direction, incident_id, failure_count, reason, first_failed_at, last_failed_at)
         VALUES (?, ?, ?, 1, ?, ?, ?)
         ON CONFLICT(device_id, direction) DO UPDATE SET
           failure_count = failure_count + 1,
           reason = excluded.reason,
           last_failed_at = excluded.last_failed_at`,
      )
      .bind(deviceId, direction, crypto.randomUUID(), reason, now, now)
      .run();
  } catch (error) {
    console.error('[sync-health] record failure error:', error);
  }
}

export async function recordSyncRecovery(
  db: D1Database,
  deviceId: string | null | undefined,
  direction: SyncDirection,
): Promise<void> {
  if (!deviceId) return;
  try {
    await db
      .prepare('DELETE FROM device_sync_failures WHERE device_id = ? AND direction = ?')
      .bind(deviceId, direction)
      .run();
  } catch (error) {
    console.error('[sync-health] record recovery error:', error);
  }
}

export interface SyncFailureDetail {
  direction: SyncDirection;
  count: number;
  reason: SyncFailureReason;
  first_failed_at: string;
  last_failed_at: string;
}

export async function listSyncFailures(db: D1Database, deviceId: string): Promise<SyncFailureDetail[]> {
  const rows = await db
    .prepare(
      `SELECT direction, failure_count, reason, first_failed_at, last_failed_at
       FROM device_sync_failures WHERE device_id = ? ORDER BY direction`,
    )
    .bind(deviceId)
    .all<any>();
  return (rows.results ?? []).map((row) => ({
    direction: row.direction as SyncDirection,
    count: Number(row.failure_count),
    reason: row.reason as SyncFailureReason,
    first_failed_at: row.first_failed_at,
    last_failed_at: row.last_failed_at,
  }));
}
