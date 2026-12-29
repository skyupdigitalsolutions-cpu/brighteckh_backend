import { BadRequestException, Injectable } from '@nestjs/common';
import { ORPHAN_SQL } from '../purchase-desk/sales-quotes.service';
import { PgService } from '../../common/database/pg.service';
import { Br10Service } from '../br10/br10.service';
import { resolveStale } from './resolve-stale';
import { OPEN_SALE_ITEMS_MISSING_HSN } from '../../common/item-hsn';

interface Actor { id: string; role: string; companyId: string }

/**
 * One source of pending work behind a nav tab. `sql` returns ONE column `ts` (when the item started waiting) per pending
 * item; $1 = company id, $2 = caller's employee id. Every query is read-only and company-scoped.
 */
interface Source { key: string; parent: string; label: string; sql: string }

// ---------------------------------------------------------------- shared fragments
const ME_ROLE = `(SELECT role_code FROM employees WHERE id=$2)`;

/** Latest BR-04 revision of each quote. */
const LATEST_REPAIR_REVISION = `
  SELECT DISTINCT ON (r.quote_id) r.* FROM br04_customer_quote_revisions r ORDER BY r.quote_id, r.revision_no DESC`;

/**
 * Task-alert rows (051): one row per (entity, task type) that is still pending FOR THE CALLER, using the same two DB rules as the
 * bell: `ntf_task_role` (the role that does that work, configured approvers included) must be the caller's role, and
 * `ntf_task_pending` (the "still waiting" rule that also resolves the alert) must be true. `ts` = when the caller's alert for it
 * was raised (else `tsExpr`), so `fresh` follows the bell. `from` must alias the entity row as `x` and may pre-filter it.
 */
function tasks(table: string, from: string, tsExpr: string, types: string[], filter = 'true'): string {
  return `
    SELECT COALESCE((SELECT max(n.created_at) FROM user_notifications n
                      WHERE n.employee_id=$2 AND n.entity_id=x.id AND n.notif_type=t.type), ${tsExpr}) AS ts
      FROM ${from} CROSS JOIN unnest(ARRAY[${types.map((t) => `'${t}'`).join(',')}]::text[]) t(type)
     WHERE x.company_id=$1 AND (${filter}) AND ntf_task_role($1, t.type, x.id)=${ME_ROLE} AND ntf_task_pending(t.type, '${table}', x.id, $2)`;
}
const union = (...q: string[]) => q.join('\n  UNION ALL\n');

/** Enquiries waiting for a quote (051 ENQUIRY_TO_QUOTE), split by whether a quotation is started (`EXISTS` / `NOT EXISTS`). */
const ENQUIRY_TASKS = (quotation: 'EXISTS' | 'NOT EXISTS') => `
    SELECT COALESCE((SELECT max(n.created_at) FROM user_notifications n
                      WHERE n.employee_id=$2 AND n.entity_id=x.id AND n.notif_type IN ('ENQUIRY_TO_QUOTE','ENQUIRY_UNQUOTED')), x.created_at) AS ts
      FROM br11_sales_enquiries x
     WHERE x.company_id=$1 AND x.status<>'CANCELLED' AND ${ME_ROLE}='PURCHASE'
       AND ${quotation} (SELECT 1 FROM br11_sale_quotations q WHERE q.enquiry_id=x.id)
       AND ntf_task_pending('ENQUIRY_TO_QUOTE', 'br11_sales_enquiries', x.id, $2)`;

const JOB_TASKS = (types: string[], filter = "x.status NOT IN ('CLOSED','CANCELLED')") =>
  tasks('service_jobs', 'service_jobs x', 'x.created_at', types, filter);
const RETURN_TASKS = (types: string[]) => tasks('br12_return_cases', 'br12_return_cases x', 'x.registered_at', types, "x.status IN ('REGISTERED','AUTHORISED','REJECTED','ON_HOLD')");
const SUPPLIER_RETURN_TASKS = (types: string[]) => tasks('br13_cases', 'br13_cases x', 'x.registered_at', types, "x.status IN ('REGISTERED','AUTHORISED','ON_HOLD')");
const WARRANTY_TASKS = (types: string[]) => tasks('br09_support_cases', 'br09_support_cases x', 'x.registered_at', types, "x.case_status NOT IN ('CLOSED','CANCELLED')");
/** Customers waiting for the CONFIGURED approver (any role); the creator never approves their own. */
const CUSTOMER_APPROVALS = tasks('customers', `customers x`, 'x.created_at', ['CUSTOMER_APPROVAL'], "x.status='PENDING_APPROVAL'");
/** Every warranty-case task a configured authority role may own (claim decision, goodwill, refund / replacement review). */
const WARRANTY_AUTHORITY = ['CLAIM_TO_DECIDE', 'GOODWILL_APPROVAL', 'REFUND_REPLACEMENT_REVIEW'];

/**
 * Pending work per role (client feedback P4, 14 Dec 2026; nested 17 Dec 2026). Each source is a LEAF: `key` = the exact
 * sub-tab route it lives on, `parent` = the top-nav pill. A pill's badge = the sum of its leaves (`groups`), so the pill and
 * its sub-tabs always agree and nothing is counted twice. Rules are the 051 task rules (`ntf_task_pending`) shared with the
 * bell, or the screen's own query where the screen already defines the rule (verify units, RFQs, invoice queues).
 */
/** Exported for the e2e test (each query must run). */
export const SOURCES: Record<string, Source[]> = {
  PURCHASE: [
    { key: '/p/inward', parent: '/p/inward', label: 'Units to verify', sql: `
      SELECT u.created_at AS ts FROM inward_equipment_units u
       WHERE u.company_id=$1 AND u.verification_status='PENDING'` },
    { key: '/p/jobs', parent: '/p/jobs',
      label: 'Jobs to assign, reports to review, quotes to authorise, parts to issue / verify, test reviews, dispatch releases',
      sql: JOB_TASKS(['JOB_TO_ASSIGN', 'INSPECTION_REVIEW', 'QUOTE_ACCEPTED', 'PARTS_TO_ISSUE', 'PARTS_RETURN_TO_VERIFY',
        'TEST_REVIEW', 'DISPATCH_RELEASE_DUE'], "x.status NOT IN ('CLOSED','CANCELLED')") },
    // 052: jobs sent to an external vendor: to ship, at the vendor (receive back), vendor invoice to record
    { key: '/p/outsourced', parent: '/p/outsourced', label: 'Outsourced jobs to ship, receive back or cost', sql:
      tasks('br02_job_outsourcings', 'br02_job_outsourcings x', 'x.created_at',
        ['OUTSOURCE_TO_SHIP', 'OUTSOURCE_AT_VENDOR', 'OUTSOURCE_COST_TO_RECORD'], "x.status IN ('PLANNED','SENT','IN_PROGRESS','RECEIVED_BACK')") },
    { key: '/p/requests', parent: '/p/requests', label: 'Material requests', sql:
      tasks('br03_material_requests', 'br03_material_requests x', 'COALESCE(x.submitted_at, x.created_at)',
        ['MATERIAL_REQUEST', 'MATERIAL_CHANGE_REQUEST'], "x.status IN ('SUBMITTED','CHANGE_REQUESTED')") },
    { key: '/p/sourcing', parent: '/p/sourcing', label: 'RFQs not sent yet', sql: `
      SELECT q.created_at AS ts FROM br04_rfqs q WHERE q.company_id=$1 AND q.rfq_status='DRAFT'
         AND NOT EXISTS (SELECT 1 FROM br11_enquiry_rfqs er WHERE er.rfq_id = q.id)` },
    { key: '/p/quotes', parent: '/p/quotes', label: 'Customer counter-offers / questions on repair quotes', sql:
      tasks('br04_customer_quotes', 'br04_customer_quotes x', 'x.created_at', ['QUOTE_QUERY']) },
    { key: '/p/orders', parent: '/p/orders', label: 'Supplier POs to release', sql:
      tasks('br06_supplier_purchase_orders', 'br06_supplier_purchase_orders x', 'x.created_at', ['PO_TO_RELEASE'], "x.po_status='DRAFT'") },
    // 053: the enquiry waits on the Enquiries sub-tab (source from suppliers, price) until a quotation is started, then on
    // Quotes to price until it is issued. Same ENQUIRY_TO_QUOTE rule split by "quotation exists", so nothing counts twice;
    // the 2-day reminder (ENQUIRY_UNQUOTED) refreshes `fresh`.
    { key: '/p/supply/enquiries', parent: '/p/supply', label: 'Enquiries to source from suppliers and price', sql:
      ENQUIRY_TASKS('NOT EXISTS') },
    { key: '/p/supply/quotes', parent: '/p/supply', label: 'Quotes started, not issued yet', sql: ENQUIRY_TASKS('EXISTS') },
    { key: '/p/supply/orders', parent: '/p/supply', label: 'Orders to verify, reserve / source, or change', sql:
      tasks('br11_sales_orders', 'br11_sales_orders x', 'x.created_at', ['ORDER_TO_VERIFY', 'ORDER_TO_FULFIL', 'ORDER_CHANGE_REQUEST'], "x.status IN ('DRAFT','VERIFIED','PART_DELIVERED','DELIVERED')") },
    { key: '/p/stock/customers', parent: '/p/stock', label: 'Customers to approve', sql: CUSTOMER_APPROVALS },
    { key: '/p/dispatch', parent: '/p/dispatch', label: 'Released jobs to dispatch', sql:
      JOB_TASKS(['READY_TO_DISPATCH'], "x.status NOT IN ('CLOSED','CANCELLED')") },
    { key: '/p/warranty', parent: '/p/warranty', label: 'Warranty cases to review / decide', sql:
      WARRANTY_TASKS(['SUPPORT_CASE', ...WARRANTY_AUTHORITY]) },
    { key: '/p/returns', parent: '/p/returns', label: 'Customer returns to decide, receive or dispose', sql:
      RETURN_TASKS(['RETURN_APPROVAL', 'RETURN_TO_RECEIVE', 'RETURN_DISPOSITION', 'CUSTODY_EXCEPTION_APPROVAL', 'ADVANCE_REPLACEMENT_APPROVAL']) },
    { key: '/p/returns/supplier', parent: '/p/returns', label: 'Supplier returns to decide, ship, settle or close', sql:
      SUPPLIER_RETURN_TASKS(['SUPPLIER_RETURN_APPROVAL', 'SUPPLIER_RETURN_TO_SHIP', 'SUPPLIER_ACK_TO_RECORD', 'SUPPLIER_REMEDY_TO_RECORD',
        'SUPPLIER_INVOICE_TO_REGISTER', 'SUPPLIER_AP_TO_REQUEST', 'SUPPLIER_DISPUTE', 'SUPPLIER_SETTLEMENT_APPROVAL', 'SUPPLIER_RETURN_TO_CLOSE']) },
  ],
  SALES: [
    { key: '/s/to-send', parent: '/s/to-send', label: 'Repair quotes to send', sql: `
      SELECT h.released_at AS ts FROM (${LATEST_REPAIR_REVISION}) r
        JOIN br04_customer_quotes q ON q.id=r.quote_id
        JOIN br04_quote_sales_handoffs h ON h.quote_revision_id=r.id
        LEFT JOIN employees asg ON asg.id=h.assigned_sales_id
       WHERE q.company_id=$1 AND r.quote_status='RELEASED_TO_SALES' AND (h.assigned_sales_id=$2 OR ${ORPHAN_SQL})` },
    { key: '/s/product-quotes', parent: '/s/product-quotes', label: 'Product quotes to send', sql: `
      SELECT COALESCE(r.released_at, r.created_at) AS ts FROM br11_quote_revisions r
        JOIN br11_sale_quotations q ON q.id=r.quote_id
        JOIN br11_sales_enquiries e ON e.id=q.enquiry_id
        LEFT JOIN employees asg ON asg.id=e.sales_owner_id
       WHERE r.company_id=$1 AND r.revision_status='ISSUED' AND (e.sales_owner_id=$2 OR ${ORPHAN_SQL})
         AND r.revision_no=(SELECT max(r2.revision_no) FROM br11_quote_revisions r2 WHERE r2.quote_id=r.quote_id)
         AND NOT EXISTS (SELECT 1 FROM br11_quote_dispatch_events d WHERE d.revision_id=r.id)` },
    { key: '/s/returns', parent: '/s/returns', label: 'Customer returns: outcome to tell the customer / approvals', sql:
      RETURN_TASKS(['RETURN_OUTCOME_TO_SEND', 'RETURN_APPROVAL', 'CUSTODY_EXCEPTION_APPROVAL', 'ADVANCE_REPLACEMENT_APPROVAL']) },
    { key: '/s/customers', parent: '/s/customers', label: 'Customers sent back to fix (+ to approve)', sql: union(`
      SELECT COALESCE(c.decided_at, c.created_at) AS ts FROM customers c
       WHERE c.company_id=$1 AND c.status='REJECTED' AND c.created_by_id=$2`, CUSTOMER_APPROVALS) },
    { key: '/s/warranty', parent: '/s/warranty', label: 'Warranty cases to acknowledge / resolve', sql:
      WARRANTY_TASKS(['CASE_TO_ACKNOWLEDGE', 'RESOLUTION_TO_SEND', ...WARRANTY_AUTHORITY]) },
  ],
  STORES_QUALITY: [
    { key: '/st/receive', parent: '/st/receive', label: 'POs to receive', sql:
      tasks('br06_supplier_purchase_orders', 'br06_supplier_purchase_orders x',
        `COALESCE((SELECT max(s.shipped_at) FROM br06_shipments s WHERE s.po_id=x.id),
                  (SELECT max(a.acknowledged_at) FROM br06_po_acknowledgements a WHERE a.po_id=x.id), x.created_at)`, ['GOODS_TO_RECEIVE'], "x.po_status IN ('ACKNOWLEDGED','SHIPPED')") },
    { key: '/st/grns', parent: '/st/grns', label: 'GRN lines to inspect + post', sql:
      tasks('br06_grns', 'br06_grns x', 'x.received_at', ['QC_PENDING'],
        'EXISTS (SELECT 1 FROM br06_grn_lines l WHERE l.grn_id=x.id AND l.posted_at IS NULL)') },
  ],
  FINANCE: [
    // same rule as the Product invoices queue and the 'Product invoice due' reminder (050 br11_order_invoice_pending)
    { key: '/f', parent: '/f', label: 'Product orders ready to invoice', sql: `
      SELECT o.verified_at AS ts FROM br11_sales_orders o
       WHERE o.company_id=$1 AND o.status IN ('VERIFIED','PART_DELIVERED','DELIVERED') AND br11_order_invoice_pending(o.id)` },
    { key: '/f/advances', parent: '/f/advances', label: 'Advances to confirm', sql:
      tasks('br11_sales_orders', 'br11_sales_orders x', 'x.created_at', ['ADVANCE_TO_CONFIRM'], "x.status NOT IN ('CANCELLED','CLOSED')") },
    { key: '/f/repair-invoices', parent: '/f/repair-invoices', label: 'Dispatched repair jobs to invoice', sql: `
      SELECT b.dispatched_at AS ts FROM br08_dispatch_batch_jobs bj JOIN br08_dispatch_batches b ON b.id=bj.batch_id
        JOIN service_jobs j ON j.id=bj.job_id
       WHERE bj.company_id=$1 AND b.batch_status='DISPATCHED' AND j.status NOT IN ('CLOSED','CANCELLED')
         AND NOT EXISTS (SELECT 1 FROM br08_invoice_jobs ij WHERE ij.job_id=bj.job_id AND ij.is_live)` },
    // 051: every issued invoice / cash bill not yet fully paid (the 'collect the payment' alert), not only overdue ones
    { key: '/f/receipts', parent: '/f/receipts', label: 'Invoices awaiting payment', sql:
      tasks('br08_invoices', 'br08_invoices x', 'x.issued_at', ['PAYMENT_TO_COLLECT'], "x.invoice_status IN ('ISSUED','PARTIALLY_PAID')") },
    { key: '/f/returns', parent: '/f/returns', label: 'Return credit notes / refunds to issue', sql:
      RETURN_TASKS(['RETURN_CREDIT', 'RETURN_REFUND', 'RETURN_APPROVAL', 'CUSTODY_EXCEPTION_APPROVAL', 'ADVANCE_REPLACEMENT_APPROVAL']) },
    { key: '/f/supplier-ap', parent: '/f/supplier-ap', label: 'Supplier AP requests to post', sql:
      SUPPLIER_RETURN_TASKS(['SUPPLIER_AP_TO_POST']) },
    { key: '/f/supplier-ap/returns', parent: '/f/supplier-ap', label: 'Supplier invoices to register / settlements to approve', sql:
      SUPPLIER_RETURN_TASKS(['SUPPLIER_INVOICE_TO_REGISTER', 'SUPPLIER_SETTLEMENT_APPROVAL', 'SUPPLIER_RETURN_APPROVAL']) },
    { key: '/f/warranty', parent: '/f/warranty', label: 'Warranty refunds / replacements to review', sql: WARRANTY_TASKS(WARRANTY_AUTHORITY) },
    { key: '/f/warranty/credit-requests', parent: '/f/warranty', label: 'Warranty credit-note requests', sql:
      WARRANTY_TASKS(['CREDIT_NOTE_PENDING']) },
    { key: '/f/masters/customers', parent: '/f/masters', label: 'Customers to approve', sql: CUSTOMER_APPROVALS },
    // one row per item an open product sale (live order line still to invoice / open quote) needs that has no usable HSN code:
    // the product invoice refuses such a line (br08_build_sales_invoice), so Finance sets it before anyone reaches invoicing
    { key: '/f/masters', parent: '/f/masters', label: 'Items on open sales missing an HSN code', sql: `
      SELECT h.ts FROM (${OPEN_SALE_ITEMS_MISSING_HSN}) h` },
  ],
  ENGINEER: [
    { key: '/jobs', parent: '/jobs', label: 'Jobs to accept, reports to revise, parts to request / acknowledge', sql:
      JOB_TASKS(['JOB_ASSIGNED', 'INSPECTION_RETURNED', 'INSPECTION_ACCEPTED', 'PARTS_ISSUED', 'OUTSOURCE_RETURNED'], `x.status NOT IN ('CLOSED','CANCELLED')
           AND EXISTS (SELECT 1 FROM job_assignments a WHERE a.job_id=x.id AND a.is_current AND a.engineer_id=$2)`) },
    { key: '/jobs/returns', parent: '/jobs/returns', label: 'Returns to inspect / give an opinion on', sql: union(
      tasks('br12_receipt_lines', `br12_receipt_lines x
           CROSS JOIN LATERAL (SELECT COALESCE(r.verified_at, r.received_at) AS ts FROM br12_return_receipts r WHERE r.id=x.receipt_id) x_ts`,
        'x_ts.ts', ['RETURN_TO_INSPECT'], "x.status='QUARANTINED'"),
      tasks('br13_case_lines', 'br13_case_lines x', '(SELECT c.registered_at FROM br13_cases c WHERE c.id=x.case_id)', ['SUPPLIER_OPINION'], "x.reason_code='WARRANTY_DEFECT'")) },
    { key: '/jobs/warranty', parent: '/jobs/warranty', label: 'Warranty assessments due', sql:
      tasks('br09_case_repeat_jobs', 'br09_case_repeat_jobs x', 'x.linked_at', ['WARRANTY_ASSESSMENT']) },
  ],
  MANAGEMENT: [
    { key: '/mg/masters/customers', parent: '/mg/masters', label: 'Customers to approve', sql: CUSTOMER_APPROVALS },
  ],
  SYSTEM_ADMIN: [
    { key: '/a/masters', parent: '/a/masters', label: 'Customers to approve', sql: CUSTOMER_APPROVALS },
  ],
};

/** Tabs whose count comes from the BR-10 "grants I can approve now" read (same rules as the approval guard). */
const GRANT_APPROVAL_TAB: Record<string, string> = { MANAGEMENT: '/mg/approvals', SYSTEM_ADMIN: '/a/grants' };

export interface NavCount { key: string; parent: string; label: string; pending: number; fresh: number }
export interface NavGroup { key: string; pending: number; fresh: number }

@Injectable()
export class NavCountsService {
  constructor(private readonly pg: PgService, private readonly br10: Br10Service) {}

  /** Nav keys (leaves) the caller's role may report "seen" for. */
  keysFor(role: string): string[] {
    const keys = (SOURCES[role] ?? []).map((s) => s.key);
    if (GRANT_APPROVAL_TAB[role]) keys.push(GRANT_APPROVAL_TAB[role]);
    return keys;
  }

  /**
   * Leaves (`tabs`, one per sub-tab route) + `groups` (one per top-nav pill = the sum of its leaves). The caller's task alerts
   * whose work is done are resolved first (051 `ntf_resolve_stale`), so the bell and the badges agree on every call.
   */
  async counts(a: Actor): Promise<{ unread: number; tabs: NavCount[]; groups: NavGroup[] }> {
    await resolveStale(this.pg, a.companyId, a.id);
    const sources = SOURCES[a.role] ?? [];
    // ONE round trip for every leaf: each source tagged with its index, counted against the caller's
    // seen stamp for that key.
    const parts = sources.map((src, i) => `SELECT ${i} AS i, q.ts FROM (${src.sql}) q`);
    const keys = sources.map((src) => src.key);
    const r = await this.pg.query<{ i: number; pending: number; fresh: number }>(
      `WITH seen AS (SELECT nav_key, seen_at FROM nav_tab_views WHERE employee_id=$2),
            k AS (SELECT (ord - 1)::int AS i, key FROM unnest($3::text[]) WITH ORDINALITY u(key, ord)),
            x AS (${parts.length ? parts.join('\n UNION ALL \n') : 'SELECT NULL::int AS i, NULL::timestamptz AS ts WHERE false'})
       SELECT k.i, count(x.i)::int AS pending,
              count(x.i) FILTER (WHERE s.seen_at IS NULL OR x.ts > s.seen_at)::int AS fresh
         FROM k LEFT JOIN x ON x.i = k.i LEFT JOIN seen s ON s.nav_key = k.key
        WHERE $1::uuid IS NOT NULL
        GROUP BY k.i ORDER BY k.i`, [a.companyId, a.id, keys]);
    const tabs: NavCount[] = r.rows.map((row) => ({ key: sources[row.i].key, parent: sources[row.i].parent, label: sources[row.i].label,
      pending: row.pending, fresh: row.fresh }));
    const grantTab = GRANT_APPROVAL_TAB[a.role];
    if (grantTab) {
      const rows = (await this.br10.pendingMyApproval(a)) as { created_at: string }[];
      const since = (await this.pg.query<{ seen_at: string }>(
        `SELECT seen_at FROM nav_tab_views WHERE employee_id=$1 AND nav_key=$2`, [a.id, grantTab])).rows[0]?.seen_at;
      tabs.push({ key: grantTab, parent: grantTab, label: 'Report grants to approve', pending: rows.length,
        fresh: rows.filter((g) => !since || new Date(g.created_at) > new Date(since)).length });
    }
    const groups = new Map<string, NavGroup>();
    for (const t of tabs) {
      const g = groups.get(t.parent) ?? { key: t.parent, pending: 0, fresh: 0 };
      g.pending += t.pending; g.fresh += t.fresh;
      groups.set(t.parent, g);
    }
    const unread = (await this.pg.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM user_notifications WHERE employee_id=$1 AND company_id=$2 AND read_at IS NULL`,
      [a.id, a.companyId])).rows[0].n;
    return { unread, tabs, groups: [...groups.values()] };
  }

  /** The caller opened a sub-tab (leaf): everything pending there now counts as seen. */
  async markSeen(key: string, a: Actor) {
    if (!this.keysFor(a.role).includes(key)) throw new BadRequestException('This tab has no count for your role.');
    const r = await this.pg.query<{ nav_key: string; seen_at: string }>(
      `INSERT INTO nav_tab_views(employee_id, nav_key, seen_at) VALUES ($1,$2,now())
       ON CONFLICT (employee_id, nav_key) DO UPDATE SET seen_at=now() RETURNING nav_key, seen_at`, [a.id, key]);
    return r.rows[0];
  }
}
