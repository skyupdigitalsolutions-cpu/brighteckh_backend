import { PgService } from './pg.service';

/**
 * Employee-id columns that appear in the BR-12 / BR-13 case reads (actor columns only — never a customer / supplier /
 * item id). Every one of them references employees(id).
 */
const EMPLOYEE_ID_KEYS = new Set([
  'registered_by_id', 'decided_by_id', 'closed_by_id', 'received_by_id', 'verified_by_id', 'inspector_id', 'requested_by_id',
  'issued_by_id', 'sent_by_id', 'recorded_by_id', 'created_by_id', 'dispatched_by_id', 'delivery_recorded_by_id', 'linked_by_id',
  'engineer_id', 'raised_by_id', 'resolved_by_id', 'handed_over_by_id', 'packed_by_id', 'released_by_id',
  'settlement_approved_by_id', 'posted_by_id',
]);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Every employee id found anywhere in `value` under one of the actor keys above (deep walk, arrays included). */
export function collectEmployeeIds(value: unknown, out = new Set<string>()): Set<string> {
  if (Array.isArray(value)) {
    for (const v of value) collectEmployeeIds(v, out);
  } else if (value && typeof value === 'object' && !(value instanceof Date)) {
    for (const [k, v] of Object.entries(value)) {
      if (EMPLOYEE_ID_KEYS.has(k) && typeof v === 'string' && UUID.test(v)) out.add(v);
      else if (v && typeof v === 'object') collectEmployeeIds(v, out);
    }
  }
  return out;
}

/**
 * `{ employee id -> full_name }` for every actor id in `value`, restricted to the caller's company (an id of another company
 * simply stays unresolved). One query; additive read used by the case detail endpoints.
 */
export async function employeeNames(pg: PgService, companyId: string, value: unknown): Promise<Record<string, string>> {
  const ids = [...collectEmployeeIds(value)];
  if (ids.length === 0) return {};
  const rows = (await pg.query<{ id: string; full_name: string }>(
    `SELECT id, full_name FROM employees WHERE company_id = $1 AND id = ANY($2::uuid[])`, [companyId, ids])).rows;
  return Object.fromEntries(rows.map((r) => [r.id, r.full_name]));
}
