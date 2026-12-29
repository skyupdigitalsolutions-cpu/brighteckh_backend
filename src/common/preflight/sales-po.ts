// Pre-flight for "Raise PO" on a sales order (POST /sales-orders/:id/purchase-orders). ONE rule, shared by the action itself
// (refuses with the same sentence before any insert), the sourcing list (`raise_po_blocker` per authorisation, so the button
// shows the reason before the click) and the sales-order Next step (RAISE_PO blocker). Each check mirrors the DB guard that
// would refuse the insert, in the order the insert hits them:
//   br06_guard_po_purpose      -> order VERIFIED / PART_DELIVERED                      (018)
//   br11_guard_sales_po_accepted -> br11_order_customer_accepted (customer accepted)   (053)
//   br06_guard_po_line_source  -> authorisation APPROVED, item has an approved catalogue entry (018)
//   br06_po_lines.sales_sourcing_authorisation_id UNIQUE -> not already on a live PO   (018)

type Db = { query: (text: string, params?: unknown[]) => Promise<{ rows: any[] }> };

export interface SalesPoPreflightRow {
  id: string;
  sales_order_line_id: string;
  line_no: number;
  item_code: string | null;
  authorisation_status: string;
  supplier_name_snapshot: string;
  po_id: string | null;
  po_number: string | null;
  po_status: string | null;
  /** Why "Raise PO" would be refused for this authorisation now; null = it can be raised. */
  raise_po_blocker: string | null;
  /** What the blocker needs: ORDER | ACCEPTANCE | AUTHORISATION | ITEM | EXISTING_PO (null when not blocked). */
  blocker_kind: 'ORDER' | 'ACCEPTANCE' | 'AUTHORISATION' | 'ITEM' | 'EXISTING_PO' | null;
}

const PO_STATUS_WORD: Record<string, string> = {
  DRAFT: 'draft', RELEASED: 'released', ACKNOWLEDGED: 'acknowledged', SHIPPED: 'shipped', RECEIVED: 'received', CLOSED: 'closed',
};

/** Every sourcing authorisation of the order (or only `ids`) with the reason Raise PO would be refused now. */
export async function salesPoPreflight(db: Db, orderId: string, ids?: string[]): Promise<SalesPoPreflightRow[]> {
  const rows = (await db.query(`
    SELECT a.id, a.sales_order_line_id, l.line_no, i.item_code, a.authorisation_status, a.supplier_name_snapshot,
           so.status AS order_status, so.sales_order_number,
           br11_order_customer_accepted(so.id) AS accepted,
           q.quote_number || ' rev ' || r.revision_no AS quote_ref,
           EXISTS (SELECT 1 FROM br03_item_catalog_bridge b WHERE b.br01_item_id = l.item_id AND b.approval_status = 'APPROVED' AND b.is_active) AS orderable,
           po.id AS po_id, po.po_number, po.po_status
      FROM br06_sales_sourcing_authorisations a
      JOIN br11_sales_order_lines l ON l.id = a.sales_order_line_id
      JOIN br11_sales_orders so ON so.id = l.sales_order_id
      LEFT JOIN fdn_item_master i ON i.id = l.item_id
      LEFT JOIN br11_quote_revisions r ON r.id = so.quote_revision_id
      LEFT JOIN br11_sale_quotations q ON q.id = r.quote_id
      LEFT JOIN LATERAL (SELECT p.id, p.po_number, p.po_status FROM br06_po_lines pl
                           JOIN br06_supplier_purchase_orders p ON p.id = pl.po_id
                          WHERE pl.sales_sourcing_authorisation_id = a.id AND p.po_status <> 'CANCELLED' LIMIT 1) po ON true
     WHERE l.sales_order_id = $1 AND ($2::uuid[] IS NULL OR a.id = ANY($2::uuid[]))
     ORDER BY l.line_no, a.authorised_at`, [orderId, ids ?? null])).rows;
  return rows.map((x) => {
    let blocker: string | null = null;
    let kind: SalesPoPreflightRow['blocker_kind'] = null;
    if (x.po_id) {
      kind = 'EXISTING_PO';
      blocker = x.po_status === 'DRAFT'
        ? `Line ${x.line_no} is already on draft supplier PO ${x.po_number}. Release that PO instead of raising another.`
        : `Line ${x.line_no} is already on supplier PO ${x.po_number} (${PO_STATUS_WORD[x.po_status] ?? String(x.po_status).toLowerCase()}); a second PO can't be raised for it.`;
    } else if (x.authorisation_status !== 'APPROVED') {
      kind = 'AUTHORISATION';
      blocker = `The sourcing for line ${x.line_no} is ${String(x.authorisation_status).toLowerCase()}; only an approved sourcing line can go on a PO.`;
    } else if (!['VERIFIED', 'PART_DELIVERED'].includes(x.order_status)) {
      kind = 'ORDER';
      blocker = `A supplier PO needs a verified sales order that is still open; this order is ${String(x.order_status).toLowerCase().replace(/_/g, ' ')}.`;
    } else if (!x.accepted) {
      kind = 'ACCEPTANCE';
      blocker = `Raise the supplier PO only after the customer accepts the quotation: Sales must record the customer's acceptance on ${x.quote_ref ?? 'the quotation'}.`;
    } else if (!x.orderable) {
      kind = 'ITEM';
      blocker = `Item ${x.item_code ?? 'on line ' + x.line_no} is not approved for ordering yet; Purchase approves it in the Item Master first.`;
    }
    return {
      id: x.id, sales_order_line_id: x.sales_order_line_id, line_no: x.line_no, item_code: x.item_code,
      authorisation_status: x.authorisation_status, supplier_name_snapshot: x.supplier_name_snapshot,
      po_id: x.po_id, po_number: x.po_number, po_status: x.po_status, raise_po_blocker: blocker, blocker_kind: kind,
    };
  });
}
