import { BadRequestException, Injectable } from '@nestjs/common';
import { ORPHAN_SQL } from '../purchase-desk/sales-quotes.service';
import { PgService } from '../../common/database/pg.service';
import { Br10Service } from '../br10/br10.service';

interface Actor { id: string; role: string; companyId: string }

/**
 * One source of pending work behind a nav tab. `sql` returns ONE column `ts` (when the item started waiting) per pending
 * item; $1 = company id, $2 = caller's employee id. Every query is read-only and company-scoped.
 */
/**
 * A product-sales enquiry waiting for Purchase to price it (alias `e`): not cancelled, no quotation revision ISSUED yet, and
 * either no quotation started or one whose latest revision is still DRAFT (a fully cancelled quotation is not waiting).
 * Clears when Purchase issues the quote.
 */
const AWAITING_PRICE = `e.status <> 'CANCELLED'
  AND NOT EXISTS (SELECT 1 FROM br11_sale_quotations q JOIN br11_quote_revisions r ON r.quote_id = q.id
                   WHERE q.enquiry_id = e.id AND r.revision_status = 'ISSUED')
  AND (NOT EXISTS (SELECT 1 FROM br11_sale_quotations q WHERE q.enquiry_id = e.id)
       OR EXISTS (SELECT 1 FROM br11_sale_quotations q
                   WHERE q.enquiry_id = e.id
                     AND (SELECT r.revision_status FROM br11_quote_revisions r WHERE r.quote_id = q.id
                           ORDER BY r.revision_no DESC LIMIT 1) = 'DRAFT'))`;

interface Source { key: string; label: string; sql: string }

// ---------------------------------------------------------------- shared fragments
const CUSTOMER_APPROVER = `(SELECT customer_approval_authority_role FROM company_policy_config WHERE company_id=$1)`;
const RMA_APPROVER = `(SELECT customer_return_authority_role FROM company_policy_config WHERE company_id=$1)`;

/** Latest BR-04 revision of each quote. */
const LATEST_REPAIR_REVISION = `
  SELECT DISTINCT ON (r.quote_id) r.* FROM br04_customer_quote_revisions r ORDER BY r.quote_id, r.revision_no DESC`;

/**
 * Pending work per role and nav tab (client feedback P4, 14 Dec 2026). Keys are the UI's nav paths (src/auth/access.ts).
 * Rules (what counts as "waiting for this role") are read from the existing state machines; nothing new is decided here.
 */
/** Exported for the e2e test (each query must run). */
export const SOURCES: Record<string, Source[]> = {
  PURCHASE: [
    { key: '/p/inward', label: 'Units to verify', sql: `
      SELECT u.created_at AS ts FROM inward_equipment_units u
       WHERE u.company_id=$1 AND u.verification_status='PENDING'` },
    { key: '/p/jobs', label: 'Jobs to assign + inspection reports to review', sql: `
      SELECT j.created_at AS ts FROM service_jobs j
       WHERE j.company_id=$1 AND j.status NOT IN ('CLOSED','CANCELLED','ON_HOLD')
         AND NOT EXISTS (SELECT 1 FROM job_assignments a WHERE a.job_id=j.id AND a.is_current)
      UNION ALL
      SELECT r.updated_at FROM br03_inspection_reports r WHERE r.company_id=$1 AND r.status='SUBMITTED'` },
    { key: '/p/requests', label: 'Material requests', sql: `
      SELECT COALESCE(m.submitted_at, m.created_at) AS ts FROM br03_material_requests m
       WHERE m.company_id=$1 AND m.status IN ('SUBMITTED','CHANGE_REQUESTED')` },
    { key: '/p/sourcing', label: 'RFQs not sent yet', sql: `
      SELECT q.created_at AS ts FROM br04_rfqs q WHERE q.company_id=$1 AND q.rfq_status='DRAFT'` },
    { key: '/p/orders', label: 'Supplier POs to release', sql: `
      SELECT p.created_at AS ts FROM br06_supplier_purchase_orders p WHERE p.company_id=$1 AND p.po_status='DRAFT'` },
    { key: '/p/supply', label: 'Enquiries to quote + orders to verify', sql: `
      SELECT e.created_at AS ts FROM br11_sales_enquiries e WHERE e.company_id=$1 AND ${AWAITING_PRICE}
      UNION ALL
      SELECT o.created_at FROM br11_sales_orders o WHERE o.company_id=$1 AND o.status='DRAFT'
         AND EXISTS (SELECT 1 FROM br11_order_authorisation_events a WHERE a.sales_order_id=o.id AND a.verified_status='PENDING')` },
    // Sub-tab of Sales & Supply (the pill above also counts these): enquiries Purchase has not issued a quote for yet.
    { key: '/p/supply/quotes', label: 'Enquiries awaiting a quote', sql: `
      SELECT e.created_at AS ts FROM br11_sales_enquiries e WHERE e.company_id=$1 AND ${AWAITING_PRICE}` },
    { key: '/p/stock', label: 'Customers to approve', sql: `
      SELECT c.created_at AS ts FROM customers c
       WHERE c.company_id=$1 AND c.status='PENDING_APPROVAL' AND ${CUSTOMER_APPROVER}='PURCHASE'
         AND c.created_by_id IS DISTINCT FROM $2` },
    { key: '/p/returns', label: 'Customer returns to decide', sql: `
      SELECT c.registered_at AS ts FROM br12_return_cases c
       WHERE c.company_id=$1 AND c.status='REQUESTED' AND ${RMA_APPROVER}='PURCHASE' AND c.registered_by_id<>$2` },
  ],
  SALES: [
    { key: '/s/to-send', label: 'Repair quotes to send', sql: `
      SELECT h.released_at AS ts FROM (${LATEST_REPAIR_REVISION}) r
        JOIN br04_customer_quotes q ON q.id=r.quote_id
        JOIN br04_quote_sales_handoffs h ON h.quote_revision_id=r.id
        LEFT JOIN employees asg ON asg.id=h.assigned_sales_id
       WHERE q.company_id=$1 AND r.quote_status='RELEASED_TO_SALES' AND (h.assigned_sales_id=$2 OR ${ORPHAN_SQL})` },
    { key: '/s/product-quotes', label: 'Product quotes to send', sql: `
      SELECT COALESCE(r.released_at, r.created_at) AS ts FROM br11_quote_revisions r
        JOIN br11_sale_quotations q ON q.id=r.quote_id
        JOIN br11_sales_enquiries e ON e.id=q.enquiry_id
        LEFT JOIN employees asg ON asg.id=e.sales_owner_id
       WHERE r.company_id=$1 AND r.revision_status='ISSUED' AND (e.sales_owner_id=$2 OR ${ORPHAN_SQL})
         AND r.revision_no=(SELECT max(r2.revision_no) FROM br11_quote_revisions r2 WHERE r2.quote_id=r.quote_id)
         AND NOT EXISTS (SELECT 1 FROM br11_quote_dispatch_events d WHERE d.revision_id=r.id)` },
    { key: '/s/customers', label: 'Customers sent back to fix', sql: `
      SELECT COALESCE(c.decided_at, c.created_at) AS ts FROM customers c
       WHERE c.company_id=$1 AND c.status='REJECTED' AND c.created_by_id=$2` },
  ],
  STORES_QUALITY: [
    { key: '/st/receive', label: 'POs to receive', sql: `
      SELECT COALESCE((SELECT max(s.shipped_at) FROM br06_shipments s WHERE s.po_id=p.id),
                      (SELECT max(a.acknowledged_at) FROM br06_po_acknowledgements a WHERE a.po_id=p.id), p.created_at) AS ts
        FROM br06_supplier_purchase_orders p
       WHERE p.company_id=$1 AND p.po_status IN ('ACKNOWLEDGED','SHIPPED')
         AND NOT EXISTS (SELECT 1 FROM br06_grns g WHERE g.po_id=p.id
                          AND EXISTS (SELECT 1 FROM br06_grn_lines l WHERE l.grn_id=g.id AND l.posted_at IS NULL))` },
    { key: '/st/grns', label: 'GRN lines to inspect + post', sql: `
      SELECT g.received_at AS ts FROM br06_grns g
       WHERE g.company_id=$1 AND EXISTS (SELECT 1 FROM br06_grn_lines l WHERE l.grn_id=g.id AND l.posted_at IS NULL)` },
  ],
  FINANCE: [
    { key: '/f', label: 'Product orders ready to invoice', sql: `
      SELECT o.verified_at AS ts FROM br11_sales_orders o
       WHERE o.company_id=$1 AND o.status IN ('VERIFIED','PART_DELIVERED','DELIVERED')
         AND EXISTS (SELECT 1 FROM br11_sales_order_lines l WHERE l.sales_order_id=o.id AND l.line_status<>'CANCELLED'
                      AND br11_line_invoiceable_qty(l.id) - br11_line_invoiced_qty(l.id) > 0)` },
    { key: '/f/advances', label: 'Advances to confirm', sql: `
      SELECT pc.recorded_at AS ts FROM br11_order_payment_conditions pc
       WHERE pc.company_id=$1 AND pc.advance_kind<>'NOT_REQUIRED' AND pc.finance_confirmed_at IS NULL` },
    { key: '/f/repair-invoices', label: 'Dispatched repair jobs to invoice', sql: `
      SELECT b.dispatched_at AS ts FROM br08_dispatch_batch_jobs bj JOIN br08_dispatch_batches b ON b.id=bj.batch_id
        JOIN service_jobs j ON j.id=bj.job_id
       WHERE bj.company_id=$1 AND b.batch_status='DISPATCHED' AND j.status NOT IN ('CLOSED','CANCELLED')
         AND NOT EXISTS (SELECT 1 FROM br08_invoice_jobs ij WHERE ij.job_id=bj.job_id AND ij.is_live)` },
    { key: '/f/receipts', label: 'Invoices past their due date', sql: `
      SELECT (i.due_date::timestamp AT TIME ZONE 'Asia/Kolkata') AS ts FROM br08_invoices i
       WHERE i.company_id=$1 AND i.invoice_status NOT IN ('PAID','CANCELLED')
         AND i.due_date < (now() AT TIME ZONE 'Asia/Kolkata')::date` },
    { key: '/f/returns', label: 'Return credit notes to issue', sql: `
      SELECT r.requested_at AS ts FROM br12_credit_requests r WHERE r.company_id=$1 AND r.issued_at IS NULL` },
    { key: '/f/warranty', label: 'Warranty credit-note requests', sql: `
      SELECT r.requested_at AS ts FROM br09_credit_note_requests r WHERE r.company_id=$1 AND r.request_status='REQUESTED'` },
    { key: '/f/supplier-ap', label: 'Supplier AP requests to post', sql: `
      SELECT r.requested_at AS ts FROM br13_ap_requests r WHERE r.company_id=$1 AND r.status='REQUESTED'` },
  ],
  ENGINEER: [
    { key: '/jobs', label: 'New jobs to accept + parts to acknowledge', sql: `
      SELECT a.assigned_at AS ts FROM job_assignments a JOIN service_jobs j ON j.id=a.job_id
       WHERE a.company_id=$1 AND a.engineer_id=$2 AND a.is_current AND a.response='PENDING'
         AND j.status NOT IN ('CLOSED','CANCELLED')
      UNION ALL
      SELECT COALESCE(i.posted_at, i.created_at) FROM br07_material_issues i
       WHERE i.company_id=$1 AND i.issued_to_engineer_id=$2 AND i.acknowledged_at IS NULL AND i.posted_at IS NOT NULL` },
    { key: '/jobs/returns', label: 'Returns to inspect / give an opinion on', sql: `
      SELECT COALESCE(r.verified_at, r.received_at) AS ts FROM br12_receipt_lines rl
        JOIN br12_return_receipts r ON r.id=rl.receipt_id JOIN br12_return_cases c ON c.id=r.return_case_id
       WHERE rl.company_id=$1 AND rl.status='QUARANTINED' AND c.status='AUTHORISED'
         AND NOT EXISTS (SELECT 1 FROM br12_technical_inspections ti WHERE ti.receipt_line_id=rl.id)
      UNION ALL
      SELECT c.registered_at FROM br13_case_lines cl JOIN br13_cases c ON c.id=cl.case_id
       WHERE cl.company_id=$1 AND cl.reason_code='WARRANTY_DEFECT' AND c.status IN ('REGISTERED','ON_HOLD','AUTHORISED')
         AND NOT EXISTS (SELECT 1 FROM br13_engineer_opinions o WHERE o.case_line_id=cl.id)` },
  ],
  MANAGEMENT: [],
  SYSTEM_ADMIN: [],
};

/** Tabs whose count comes from the BR-10 "grants I can approve now" read (same rules as the approval guard). */
const GRANT_APPROVAL_TAB: Record<string, string> = { MANAGEMENT: '/mg/approvals', SYSTEM_ADMIN: '/a/grants' };

export interface NavCount { key: string; label: string; pending: number; fresh: number }

@Injectable()
export class NavCountsService {
  constructor(private readonly pg: PgService, private readonly br10: Br10Service) {}

  /** Nav keys the caller's role may report "seen" for. */
  keysFor(role: string): string[] {
    const keys = (SOURCES[role] ?? []).map((s) => s.key);
    if (GRANT_APPROVAL_TAB[role]) keys.push(GRANT_APPROVAL_TAB[role]);
    return keys;
  }

  async counts(a: Actor): Promise<{ unread: number; tabs: NavCount[] }> {
    const seen = new Map((await this.pg.query<{ nav_key: string; seen_at: string }>(
      `SELECT nav_key, seen_at FROM nav_tab_views WHERE employee_id=$1`, [a.id])).rows.map((r) => [r.nav_key, r.seen_at]));
    const sources = SOURCES[a.role] ?? [];
    const tabs: NavCount[] = [];
    // Sequential on purpose: the pool is small and these are cheap counts.
    for (const s of sources) {
      const r = await this.pg.query<{ pending: number; fresh: number }>(
        `SELECT count(*)::int AS pending, count(*) FILTER (WHERE $3::timestamptz IS NULL OR x.ts > $3)::int AS fresh
           FROM (${s.sql}) x WHERE $2::uuid IS NOT NULL`, [a.companyId, a.id, seen.get(s.key) ?? null]);
      tabs.push({ key: s.key, label: s.label, ...r.rows[0] });
    }
    const grantTab = GRANT_APPROVAL_TAB[a.role];
    if (grantTab) {
      const rows = (await this.br10.pendingMyApproval(a)) as { created_at: string }[];
      const since = seen.get(grantTab);
      tabs.push({ key: grantTab, label: 'Report grants to approve', pending: rows.length,
        fresh: rows.filter((g) => !since || new Date(g.created_at) > new Date(since)).length });
    }
    const unread = (await this.pg.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM user_notifications WHERE employee_id=$1 AND company_id=$2 AND read_at IS NULL`,
      [a.id, a.companyId])).rows[0].n;
    return { unread, tabs };
  }

  /** The caller opened a tab: everything pending there now counts as seen. */
  async markSeen(key: string, a: Actor) {
    if (!this.keysFor(a.role).includes(key)) throw new BadRequestException('This tab has no count for your role.');
    const r = await this.pg.query<{ nav_key: string; seen_at: string }>(
      `INSERT INTO nav_tab_views(employee_id, nav_key, seen_at) VALUES ($1,$2,now())
       ON CONFLICT (employee_id, nav_key) DO UPDATE SET seen_at=now() RETURNING nav_key, seen_at`, [a.id, key]);
    return r.rows[0];
  }
}
