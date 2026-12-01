/**
 * 残留子分类检测与清理（对齐上游 1.10.x services/data_cleanup/category_orphans.py）。
 *
 * 只有「父分类最新事件是 delete 且晚于子分类」才认为父分类确实被删除；
 * 仅缺 parent_sync_id 不能证明父级已删（可能是尚未上传）。
 */
export interface CategoryParentIssue {
  user_id: string;
  sync_id: string;
  name: string | null;
  source_change_id: number | null;
  parent_id: string | null;
  parent_name: string | null;
  parent_event_id: number | null;
  parent_deleted: number;
  referenced: number;
}

export async function listCategoryParentIssues(
  db: D1Database,
  options: { userId?: string; syncId?: string } = {},
): Promise<CategoryParentIssue[]> {
  const filters: string[] = [];
  const params: string[] = [];
  if (options.userId) {
    filters.push('c.user_id = ?');
    params.push(options.userId);
  }
  if (options.syncId) {
    filters.push('c.sync_id = ?');
    params.push(options.syncId);
  }
  const where = filters.length ? ` AND ${filters.join(' AND ')}` : '';
  const rows = await db
    .prepare(
      `SELECT
         c.user_id AS user_id,
         c.sync_id AS sync_id,
         c.name AS name,
         c.source_change_id AS source_change_id,
         NULLIF(TRIM(c.parent_sync_id), '') AS parent_id,
         NULLIF(TRIM(c.parent_name), '') AS parent_name,
         (SELECT MAX(sc.change_id) FROM sync_changes sc
           WHERE sc.user_id = c.user_id
             AND sc.scope = 'user'
             AND sc.entity_type = 'category'
             AND sc.entity_sync_id = NULLIF(TRIM(c.parent_sync_id), '')) AS parent_event_id,
         (
           NOT EXISTS (
             SELECT 1 FROM user_categories p
             WHERE p.user_id = c.user_id
               AND p.sync_id = NULLIF(TRIM(c.parent_sync_id), '')
           )
           AND EXISTS (
             SELECT 1 FROM sync_changes sc2
             WHERE sc2.change_id = (
                 SELECT MAX(sc.change_id) FROM sync_changes sc
                 WHERE sc.user_id = c.user_id
                   AND sc.scope = 'user'
                   AND sc.entity_type = 'category'
                   AND sc.entity_sync_id = NULLIF(TRIM(c.parent_sync_id), '')
               )
               AND sc2.action = 'delete'
               AND sc2.change_id > c.source_change_id
           )
         ) AS parent_deleted,
         (
           EXISTS (
             SELECT 1 FROM read_tx tx
             WHERE tx.ledger_id IN (SELECT id FROM ledgers WHERE user_id = c.user_id)
               AND (
                 tx.category_sync_id = c.sync_id
                 OR (tx.category_sync_id IS NULL AND tx.category_name = c.name)
               )
           )
           OR EXISTS (
             SELECT 1 FROM read_budgets b
             WHERE b.ledger_id IN (SELECT id FROM ledgers WHERE user_id = c.user_id)
               AND b.category_sync_id = c.sync_id
           )
           OR EXISTS (
             SELECT 1 FROM user_categories d
             WHERE d.user_id = c.user_id
               AND d.sync_id <> c.sync_id
               AND (
                 d.parent_sync_id = c.sync_id
                 OR (d.parent_sync_id IS NULL AND d.parent_name = c.name AND d.kind = c.kind)
               )
           )
         ) AS referenced
       FROM user_categories c
       WHERE (c.level = 2
              OR NULLIF(TRIM(c.parent_sync_id), '') IS NOT NULL
              OR NULLIF(TRIM(c.parent_name), '') IS NOT NULL)
         AND NOT EXISTS (
           SELECT 1 FROM user_categories p
           WHERE p.user_id = c.user_id
             AND p.sync_id <> c.sync_id
             AND p.kind = c.kind
             AND COALESCE(p.level, 1) = 1
             AND NULLIF(TRIM(p.parent_sync_id), '') IS NULL
             AND NULLIF(TRIM(p.parent_name), '') IS NULL
             AND (
               p.sync_id = NULLIF(TRIM(c.parent_sync_id), '')
               OR (NULLIF(TRIM(c.parent_sync_id), '') IS NULL AND TRIM(p.name) = NULLIF(TRIM(c.parent_name), ''))
             )
         )${where}
       ORDER BY c.sync_id`,
    )
    .bind(...params)
    .all<CategoryParentIssue>();
  return (rows.results ?? []).map((row) => ({
    ...row,
    parent_deleted: Number(row.parent_deleted),
    referenced: Number(row.referenced),
  }));
}

export async function deleteOrphanCategory(
  db: D1Database,
  params: { userId: string; syncId: string; sourceChangeId: number; actorUserId: string | null },
): Promise<'deleted' | 'stale' | 'missing'> {
  const { userId, syncId, sourceChangeId, actorUserId } = params;
  if (!userId || !syncId || !Number.isInteger(sourceChangeId)) {
    throw new Error('分类清理缺少扫描版本，请重新扫描');
  }
  const candidate = (await listCategoryParentIssues(db, { userId, syncId }))[0];
  if (!candidate) {
    const exists = await db
      .prepare('SELECT 1 AS ok FROM user_categories WHERE user_id = ? AND sync_id = ?')
      .bind(userId, syncId)
      .first();
    return exists ? 'stale' : 'missing';
  }
  if (candidate.source_change_id !== sourceChangeId) return 'stale';
  if (!candidate.parent_deleted || candidate.referenced) return 'stale';

  const now = new Date().toISOString();
  const statements = [
    db.prepare('DELETE FROM user_categories WHERE user_id = ? AND sync_id = ? AND source_change_id = ?')
      .bind(userId, syncId, sourceChangeId),
    db.prepare(
      `INSERT INTO sync_changes
       (user_id, ledger_id, scope, entity_type, entity_sync_id, action, payload_json, updated_at,
        updated_by_device_id, updated_by_user_id, created_at)
       VALUES (?, NULL, 'user', 'category', ?, 'delete', '{}', ?, 'admin-data-cleanup', ?, ?)`,
    ).bind(userId, syncId, now, actorUserId, now),
    db.prepare(
      `DELETE FROM sync_changes
       WHERE user_id = ? AND scope = 'user' AND entity_type = 'category'
         AND entity_sync_id = ? AND action <> 'delete'`,
    ).bind(userId, syncId),
  ];
  const result = await db.batch(statements);
  const deleted = Number((result[0] as any)?.meta?.changes ?? 0);
  return deleted > 0 ? 'deleted' : 'missing';
}
