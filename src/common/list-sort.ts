// Server-side list sort (30 Dec 2026): ONE `sort` query param on every list endpoint, applied in SQL BEFORE LIMIT / OFFSET so the
// order holds across pages (never a client sort of one page).
//   updated_desc (default) / updated_asc  = by last activity: the row's updated_at, else the newest of its own lifecycle
//                                           timestamps, else created_at (each list passes its expression as `at`).
//   priority_desc / priority_asc           = only where the row entity has a priority column (inward_receipts, service_jobs,
//                                           br03_material_requests, br09_support_cases): CRITICAL > URGENT > NORMAL.
// Tie-break is always stable: (priority) -> activity (newest first within a priority) -> id, so a page boundary never repeats or
// skips a row. A priority sort on a list without priority = 400 (the UI hides those options there).
import { applyDecorators, BadRequestException } from '@nestjs/common';
import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsIn, IsOptional } from 'class-validator';

export const LIST_SORTS = ['updated_desc', 'updated_asc', 'priority_desc', 'priority_asc'] as const;
export type ListSort = (typeof LIST_SORTS)[number];

/** `sort` query property for a list DTO. */
export const SortParam = (opts: { priority?: boolean } = {}) =>
  applyDecorators(
    ApiPropertyOptional({
      // one enum everywhere (one generated client type); on a list without priority the priority_* values are a 400
      enum: [...LIST_SORTS],
      default: 'updated_desc',
      description: opts.priority
        ? 'Order before paging: last activity newest / oldest first, or priority (CRITICAL > URGENT > NORMAL) high / low first, then newest, then id.'
        : 'Order before paging: last activity newest / oldest first, then id. This list has no priority: priority_desc / priority_asc = 400.',
    }),
    IsOptional(),
    IsIn([...LIST_SORTS], { message: 'Sort must be one of: newest first (updated_desc), oldest first (updated_asc), priority high (priority_desc) or low (priority_asc).' }),
  );

/** SQL rank of a NORMAL / URGENT / CRITICAL column (higher = more urgent). */
export const priorityRank = (col: string) => `(CASE ${col} WHEN 'CRITICAL' THEN 3 WHEN 'URGENT' THEN 2 WHEN 'NORMAL' THEN 1 ELSE 0 END)`;

export interface SortSpec {
  /** last-activity timestamp expression */
  at: string;
  /** unique id expression (stable last key) */
  id: string;
  /** priority column (NORMAL / URGENT / CRITICAL); omit when the entity has none */
  priority?: string;
}

/** ORDER BY body (without the keywords) for `sort` over `spec`. */
export function listOrder(sort: ListSort | undefined, spec: SortSpec): string {
  const s = sort ?? 'updated_desc';
  if (s.startsWith('priority') && !spec.priority) {
    throw new BadRequestException("This list has no priority, so it can't be sorted by priority.");
  }
  const newest = `${spec.at} DESC NULLS LAST, ${spec.id} DESC`;
  switch (s) {
    case 'updated_asc':
      return `${spec.at} ASC NULLS LAST, ${spec.id} ASC`;
    case 'priority_desc':
      return `${priorityRank(spec.priority!)} DESC, ${newest}`;
    case 'priority_asc':
      return `${priorityRank(spec.priority!)} ASC, ${newest}`;
    default:
      return newest;
  }
}

/**
 * For a paged inner query wrapped by an outer SELECT: put `sortColumns(spec)` in the inner select list, order the inner query with
 * `listOrder(sort, spec)` and the outer one with `listOrder(sort, OUTER_SORT)` (alias `p`), then `stripSort(rows)`.
 */
export const sortColumns = (spec: SortSpec) =>
  `${spec.at} AS __sort_at, ${spec.id} AS __sort_id${spec.priority ? `, ${spec.priority} AS __sort_prio` : ''}`;
export const outerSort = (spec: SortSpec, alias = 'p'): SortSpec => ({
  at: `${alias}.__sort_at`, id: `${alias}.__sort_id`, priority: spec.priority ? `${alias}.__sort_prio` : undefined,
});
export function stripSort<T extends Record<string, unknown>>(rows: T[]): T[] {
  return rows.map((r) => {
    const o: Record<string, unknown> = {};
    for (const k of Object.keys(r)) if (!k.startsWith('__sort_')) o[k] = r[k];
    return o as T;
  });
}
