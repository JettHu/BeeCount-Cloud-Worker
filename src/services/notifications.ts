/**
 * 个人通知中心（对齐上游 1.10.x/1.11.0 services/notifications）。
 *
 * 已实现：
 * - category_missing_parent：残留子分类
 * - device_sync_failure：设备连续同步失败 >=3 次
 *
 * 未实现（Worker 备份子系统是占位实现，没有真实计划/运行记录）：
 * - backup_schedule_issue
 */
import { all } from '../lib/db';
import { listCategoryParentIssues } from './category-orphans';
import { listSyncFailures, SYNC_FAILURE_THRESHOLD, type SyncFailureDetail } from './sync-health';

export interface NoticeBase {
  id: string;
  unread: boolean;
  receipt_ids?: string[];
}

export interface CategoryParentNotice extends NoticeBase {
  type: 'category_missing_parent';
  count: number;
  categories: { id: string; name: string | null; parent_name: string | null }[];
}

export interface DeviceSyncNotice extends NoticeBase {
  type: 'device_sync_failure';
  device_id: string;
  device_name: string;
  failures: SyncFailureDetail[];
}

export type CloudNotice = CategoryParentNotice | DeviceSyncNotice;

async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export async function noticeId(kind: string, ...identity: unknown[]): Promise<string> {
  return `${kind}:${await sha256Hex(JSON.stringify(identity))}`;
}

export function readKeysOf(notice: NoticeBase): string[] {
  return notice.receipt_ids?.length ? notice.receipt_ids : [notice.id];
}

async function categoryNotices(db: D1Database, userId: string): Promise<CategoryParentNotice[]> {
  const issues = await listCategoryParentIssues(db, { userId });
  if (!issues.length) return [];
  const identity = issues.map((issue) => [issue.sync_id, issue.name, issue.parent_id, issue.parent_name, issue.parent_event_id]);
  return [{
    id: await noticeId('category_missing_parent', userId, identity),
    unread: true,
    type: 'category_missing_parent',
    count: issues.length,
    categories: issues.slice(0, 5).map((issue) => ({
      id: issue.sync_id,
      name: issue.name,
      parent_name: issue.parent_name,
    })),
  }];
}

async function deviceNotices(db: D1Database, userId: string): Promise<DeviceSyncNotice[]> {
  const rows = await all<any>(
    db,
    `SELECT d.id, d.name, f.direction, f.failure_count, f.reason, f.first_failed_at, f.last_failed_at, f.incident_id
     FROM devices d
     JOIN device_sync_failures f ON f.device_id = d.id
     WHERE d.user_id = ? AND d.revoked_at IS NULL AND f.failure_count >= ?
     ORDER BY d.id, f.direction`,
    userId,
    SYNC_FAILURE_THRESHOLD,
  );
  const byDevice = new Map<string, any[]>();
  for (const row of rows) {
    const list = byDevice.get(row.id) || [];
    list.push(row);
    byDevice.set(row.id, list);
  }
  const notices: DeviceSyncNotice[] = [];
  for (const [deviceId, list] of byDevice) {
    const failures = await listSyncFailures(db, deviceId);
    const incidents = list.map((row) => row.incident_id);
    notices.push({
      id: await noticeId('device_sync_failure', userId, deviceId, incidents),
      unread: true,
      receipt_ids: await Promise.all(incidents.map((incident) => noticeId('device_sync_failure', incident))),
      type: 'device_sync_failure',
      device_id: deviceId,
      device_name: list[0]?.name || 'Unknown Device',
      failures,
    });
  }
  return notices;
}

export async function activeNotices(db: D1Database, userId: string): Promise<CloudNotice[]> {
  return [...(await categoryNotices(db, userId)), ...(await deviceNotices(db, userId))];
}

export async function applyReadState(
  db: D1Database,
  userId: string,
  notices: CloudNotice[],
): Promise<CloudNotice[]> {
  if (!notices.length) return notices;
  const keys = [...new Set(notices.flatMap((notice) => readKeysOf(notice)))];
  const ph = keys.map(() => '?').join(',');
  const rows = await all<{ notification_id: string }>(
    db,
    `SELECT notification_id FROM user_notification_reads WHERE user_id = ? AND notification_id IN (${ph})`,
    userId,
    ...keys,
  );
  const read = new Set(rows.map((row) => row.notification_id));
  return notices.map((notice) => {
    const own = readKeysOf(notice);
    return { ...notice, unread: !own.every((key) => read.has(key)) };
  });
}
