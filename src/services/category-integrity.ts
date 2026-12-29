/** Category upsert integrity validation (BeeCount Cloud 1.13 / issue #126). */
import type { Env } from '../env';
import { all, one } from '../lib/db';

export class CategoryIntegrityError extends Error {}

const VALID_KINDS = new Set(['expense', 'income', 'transfer']);

function nonEmpty(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

export async function validateCategoryUpsertPayload(
  env: Env,
  userId: string,
  syncId: string,
  merged: Record<string, any>,
): Promise<Record<string, any>> {
  const name = merged.name;
  if (typeof name !== 'string' || !name.trim()) throw new CategoryIntegrityError('invalid_category_name');
  const out: Record<string, any> = { ...merged, name: name.trim() };

  const kind = nonEmpty(out.kind);
  if (!VALID_KINDS.has(kind)) throw new CategoryIntegrityError('invalid_category_kind');
  out.kind = kind;

  let level: number;
  const levelRaw = out.level;
  if (levelRaw === null || levelRaw === undefined || levelRaw === '') {
    level = 1;
  } else if (typeof levelRaw === 'boolean') {
    throw new CategoryIntegrityError('invalid_category_level');
  } else {
    level = Number(levelRaw);
    if (!Number.isInteger(level)) throw new CategoryIntegrityError('invalid_category_level');
  }
  if (level !== 1 && level !== 2) throw new CategoryIntegrityError('invalid_category_level');

  const parentSyncId = nonEmpty(out.parentSyncId);
  const parentName = nonEmpty(out.parentName);

  const existing = await one<any>(
    env.DB,
    `SELECT * FROM user_categories WHERE user_id = ? AND sync_id = ?`,
    userId,
    syncId,
  );
  if (existing) {
    const child = await one<any>(
      env.DB,
      `SELECT sync_id FROM user_categories
       WHERE user_id = ? AND sync_id != ? AND (
         parent_sync_id = ?
         OR (NULLIF(TRIM(parent_sync_id), '') IS NULL AND parent_name = ? AND kind = ?)
       ) LIMIT 1`,
      userId,
      syncId,
      syncId,
      existing.name ?? '',
      existing.kind ?? '',
    );
    if (child && (level === 2 || parentSyncId || parentName || (existing.kind && kind !== existing.kind))) {
      throw new CategoryIntegrityError('invalid_category_parent');
    }
  }

  if (level === 1) {
    if (parentSyncId || parentName) throw new CategoryIntegrityError('invalid_category_parent');
    return out;
  }

  const parentFilters = `user_id = ? AND sync_id != ? AND kind = ?
    AND COALESCE(level, 1) = 1
    AND NULLIF(TRIM(parent_sync_id), '') IS NULL
    AND NULLIF(TRIM(parent_name), '') IS NULL`;
  let parent: any = null;
  if (parentSyncId) {
    parent = await one<any>(
      env.DB,
      `SELECT * FROM user_categories WHERE ${parentFilters} AND sync_id = ?`,
      userId,
      syncId,
      kind,
      parentSyncId,
    );
  } else if (parentName) {
    const parents = await all<any>(
      env.DB,
      `SELECT * FROM user_categories WHERE ${parentFilters} AND name = ?`,
      userId,
      syncId,
      kind,
      parentName,
    );
    if (parents.length > 1) return out;
    if (parents.length === 1) parent = parents[0];
  }
  if (!parent) throw new CategoryIntegrityError('invalid_category_parent');
  return { ...out, parentSyncId: parent.sync_id, parentName: parent.name };
}
