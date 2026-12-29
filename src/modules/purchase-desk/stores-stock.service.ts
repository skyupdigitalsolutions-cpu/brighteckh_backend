import { listOrder } from '../../common/list-sort';
import { Injectable, NotFoundException } from '@nestjs/common';
import { PgService } from '../../common/database/pg.service';
import { Actor, likeTerm, paging } from './purchase-desk.service';
import {
  QUARANTINE_STATUSES, QuarantineStatus, StoresInventoryItemsQueryDto, StoresQuarantineQueryDto,
} from './dto/stores-stock.dto';

/**
 * Stores / Quality stock reads (SQ0 Quarantine, SI0 Inventory). CLAUDE.md §4i "Stores stock reads".
 * Read-only, company from the token, quantities only. Ledger maths stays in the DB (fdn_allocatable, fdn_inventory_balances).
 * The supplier return stays PURCHASE only (POST /grn-lines/:id/supplier-return); Stores only sees the outcome.
 */

/** One row per posted GRN line and hold type (HELD / REJECTED) with qty > 0. $1 = company, $2 = search. */
const QUARANTINE_SQL = `
  SELECT gl.id AS grn_line_id, s.hold_type, trim_scale(s.qty)::text AS qty, gl.uom,
         CASE WHEN gl.returned_quantity >= gl.rejected_quantity + gl.held_quantity
              THEN 'RETURNED_TO_SUPPLIER' ELSE 'IN_QUARANTINE' END AS status,
         b.br01_item_id AS item_id, b.item_code, b.item_name,
         g.id AS grn_id, g.grn_number, pl.line_no, p.id AS po_id, p.po_number, p.supplier_name_snapshot AS supplier_name,
         j.job_number, so.sales_order_number, gl.posted_at, e.full_name AS posted_by_name, rt.returned_at
    FROM br06_grn_lines gl
    JOIN br06_grns g ON g.id = gl.grn_id AND g.company_id = $1
    JOIN br06_po_lines pl ON pl.id = gl.po_line_id
    JOIN br06_supplier_purchase_orders p ON p.id = g.po_id AND p.company_id = g.company_id
    JOIN br03_item_catalog_bridge b ON b.id = gl.item_bridge_id
    LEFT JOIN service_jobs j       ON j.id = p.job_id AND j.company_id = p.company_id
    LEFT JOIN br11_sales_orders so ON so.id = p.sales_order_id AND so.company_id = p.company_id
    CROSS JOIN LATERAL (VALUES ('HELD', gl.held_quantity), ('REJECTED', gl.rejected_quantity)) s(hold_type, qty)
    LEFT JOIN LATERAL (
      SELECT l.actor_id FROM activity_audit_log l
       WHERE l.entity_id = gl.id AND l.company_id = $1 AND l.entity_table = 'br06_grn_lines'
         AND l.action = 'BR06_GRN_LINE_DISPOSED'
       ORDER BY l.changed_at DESC, l.id DESC LIMIT 1) pb ON true
    LEFT JOIN employees e ON e.id = pb.actor_id
    LEFT JOIN LATERAL (
      SELECT min(jr.posted_at) AS returned_at FROM fdn_inventory_journal jr
       WHERE jr.reference_id = gl.id AND jr.company_id = $1 AND jr.movement_type = 'SUPPLIER_RETURN') rt ON true
   WHERE gl.posted_at IS NOT NULL AND s.qty > 0
     AND ($2::text IS NULL OR b.item_code ILIKE $2 OR b.item_name ILIKE $2 OR g.grn_number ILIKE $2
          OR p.po_number ILIKE $2 OR p.supplier_name_snapshot ILIKE $2)`;

const nextStep = (status: string, holdType: string) =>
  status === 'RETURNED_TO_SUPPLIER' ? 'RETURNED' : holdType === 'HELD' ? 'PURCHASE_DECIDES' : 'SUPPLIER_RETURN_BY_PURCHASE';

@Injectable()
export class StoresStockService {
  constructor(private readonly pg: PgService) {}

  /** GET /stores/quarantine */
  async quarantine(q: StoresQuarantineQueryDto, actor: Actor) {
    const { page, pageSize, offset } = paging(q);
    const base = `WITH base AS (${QUARANTINE_SQL})`;
    const baseParams = [actor.companyId, likeTerm(q.search)];
    const filtered = `${base} SELECT * FROM base
      WHERE ($3::text[] IS NULL OR status = ANY($3)) AND ($4::text[] IS NULL OR hold_type = ANY($4))`;
    const params = [...baseParams, q.status?.length ? q.status : null, q.hold_type?.length ? q.hold_type : null];

    const [counts, total, rows, mismatches] = await Promise.all([
      this.pg.query<{ status: QuarantineStatus; n: number }>(`${base} SELECT status, count(*)::int AS n FROM base GROUP BY status`, baseParams),
      this.pg.query<{ n: number }>(`SELECT count(*)::int AS n FROM (${filtered}) f`, params),
      this.pg.query(`${filtered}
        ORDER BY ${listOrder(q.sort, { at: 'GREATEST(posted_at, returned_at)', id: "grn_line_id::text || ':' || hold_type" })}
        LIMIT $5 OFFSET $6`, [...params, pageSize, offset]),
      this.pg.query(`
        WITH ledger AS (
          SELECT bal.item_id, SUM(bal.qty_on_hand) AS qty
            FROM fdn_inventory_balances bal JOIN fdn_inventory_locations l ON l.id = bal.location_id AND l.role = 'QUARANTINE'
           WHERE bal.company_id = $1 GROUP BY bal.item_id),
        grn AS (
          SELECT b.br01_item_id AS item_id, SUM(gl.rejected_quantity + gl.held_quantity - gl.returned_quantity) AS qty
            FROM br06_grn_lines gl
            JOIN br06_grns g ON g.id = gl.grn_id AND g.company_id = $1
            JOIN br03_item_catalog_bridge b ON b.id = gl.item_bridge_id
           WHERE gl.posted_at IS NOT NULL GROUP BY b.br01_item_id)
        SELECT i.id AS item_id, i.item_code, i.standard_name AS item_name, i.base_uom AS uom,
               trim_scale(COALESCE(ledger.qty, 0))::text AS ledger_qty, trim_scale(COALESCE(grn.qty, 0))::text AS grn_open_qty
          FROM ledger FULL JOIN grn ON grn.item_id = ledger.item_id
          JOIN fdn_item_master i ON i.id = COALESCE(ledger.item_id, grn.item_id)
         WHERE COALESCE(ledger.qty, 0) <> COALESCE(grn.qty, 0)
         ORDER BY i.item_code LIMIT 50`, [actor.companyId]),
    ]);

    const counts_by_status = Object.fromEntries(QUARANTINE_STATUSES.map((s) => [s, 0])) as Record<QuarantineStatus, number>;
    for (const r of counts.rows) counts_by_status[r.status] = r.n;
    return {
      rows: rows.rows.map((r) => ({ ...r, reason: null, next_step: nextStep(r.status, r.hold_type) })),
      total: total.rows[0].n, page, page_size: pageSize, counts_by_status, ledger_mismatches: mismatches.rows,
    };
  }

  /** GET /stores/inventory/items -- APPROVED / ACTIVE items for the picker; `ids` resolves any status. */
  async items(q: StoresInventoryItemsQueryDto, actor: Actor) {
    void actor; // Item Master is global (no company column); the role guard is the scope.
    const { page, pageSize, offset } = paging(q);
    const where = `WHERE (CASE WHEN $1::uuid[] IS NOT NULL THEN id = ANY($1) ELSE status IN ('APPROVED','ACTIVE') END)
        AND ($2::text IS NULL OR item_code ILIKE $2 OR standard_name ILIKE $2 OR short_description ILIKE $2)`;
    const params = [q.ids?.length ? q.ids : null, likeTerm(q.search)];
    const [total, rows] = await Promise.all([
      this.pg.query<{ n: number }>(`SELECT count(*)::int AS n FROM fdn_item_master ${where}`, params),
      this.pg.query(`SELECT id, item_code, standard_name, base_uom, status FROM fdn_item_master ${where}
        ORDER BY item_code LIMIT $3 OFFSET $4`, [...params, pageSize, offset]),
    ]);
    return { rows: rows.rows, total: total.rows[0].n, page, page_size: pageSize };
  }

  /** GET /stores/inventory/items/:id -- one item's allocatable + every location balance of the caller company. */
  async item(id: string, actor: Actor) {
    const [item, alloc, balances] = await Promise.all([
      this.pg.query(`SELECT id, item_code, standard_name, base_uom, status FROM fdn_item_master WHERE id = $1`, [id]),
      this.pg.query<{ allocatable: string; reserved: string }>(`
        SELECT trim_scale(fdn_allocatable($1, $2))::text AS allocatable,
               trim_scale(COALESCE((SELECT SUM(qty) FROM fdn_inventory_reservations
                                     WHERE company_id = $1 AND item_id = $2 AND status = 'ACTIVE'), 0))::text AS reserved`,
        [actor.companyId, id]),
      this.pg.query(`
        SELECT l.role, l.code, trim_scale(b.qty_on_hand)::text AS qty_on_hand
          FROM fdn_inventory_balances b JOIN fdn_inventory_locations l ON l.id = b.location_id
         WHERE b.company_id = $1 AND b.item_id = $2
         ORDER BY l.role, l.code`, [actor.companyId, id]),
    ]);
    if (!item.rows[0]) throw new NotFoundException('item not found');
    return { ...item.rows[0], allocatable: alloc.rows[0].allocatable, reserved: alloc.rows[0].reserved, balances: balances.rows };
  }
}
