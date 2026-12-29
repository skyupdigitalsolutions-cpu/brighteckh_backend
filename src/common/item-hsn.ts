// Item HSN readiness for product invoicing (BR-11 -> BR-08). ONE definition shared by the Finance badge / dashboard task, the HSN
// screen, item lists and the sales Next step, so they can never disagree.
//
// The rule it mirrors (not a new rule): br08_build_sales_invoice (026 / 028) refuses a product line whose item has no valid HSN
// (^[0-9]{4,8}$) unless the active PRODUCT_SALE GST rate row carries a fallback HSN. Repair invoices never read the item HSN: their
// lines take hsn_sac from br08_gst_rate_config by quote line type (default SAC 998732), so this file is about product sales only.

/** SQL boolean: item alias `i` has a valid HSN code. */
export const ITEM_HSN_OK = (i = 'i') => `(COALESCE(${i}.hsn_tax, '') ~ '^[0-9]{4,8}$')`;

/** SQL boolean: the active PRODUCT_SALE rate row carries a fallback HSN (then no item needs its own). */
export const PRODUCT_RATE_HAS_HSN = `EXISTS (SELECT 1 FROM br08_gst_rate_config gr
  WHERE gr.is_active AND gr.quote_line_type = 'PRODUCT_SALE' AND gr.hsn_sac IS NOT NULL)`;

/** SQL boolean: item alias `i` would be refused on a product invoice for want of an HSN code. */
export const ITEM_HSN_MISSING = (i = 'i') => `(NOT ${ITEM_HSN_OK(i)} AND NOT ${PRODUCT_RATE_HAS_HSN})`;

/**
 * Rows (item_id, ts, kind, record_id) = every place an OPEN product sale will need to invoice an item, for company `$1`:
 *  - a live sales order line (order DRAFT / VERIFIED / PART_DELIVERED / DELIVERED, line not cancelled) with quantity still to invoice
 *    (accepted - short-closed - invoiced > 0);
 *  - a line on the LATEST revision of a quotation that is DRAFT or ISSUED and has no live order yet (the order takes over).
 * `ts` = when that use started (order created / revision created): the Finance task's "waiting since".
 */
export const OPEN_SALE_ITEM_USES = `
  SELECT v.item_id, o.created_at AS ts, 'ORDER'::text AS kind, o.id AS record_id
    FROM br11_v_sales_order_lines v JOIN br11_sales_orders o ON o.id = v.sales_order_id
   WHERE o.company_id = $1 AND o.status IN ('DRAFT','VERIFIED','PART_DELIVERED','DELIVERED') AND v.line_status <> 'CANCELLED'
     AND v.accepted_qty - COALESCE(v.short_closed_qty, 0) - COALESCE(v.invoiced_qty, 0) > 0
  UNION ALL
  SELECT ql.item_id, r.created_at, 'QUOTE', r.quote_id
    FROM br11_quote_lines ql JOIN br11_quote_revisions r ON r.id = ql.revision_id
   WHERE r.company_id = $1 AND r.revision_status IN ('DRAFT','ISSUED')
     AND r.revision_no = (SELECT max(r2.revision_no) FROM br11_quote_revisions r2 WHERE r2.quote_id = r.quote_id)
     AND NOT EXISTS (SELECT 1 FROM br11_sales_orders so WHERE so.quote_id = r.quote_id AND so.status <> 'CANCELLED')`;

/** One row per item (item_id, ts = earliest use) that an open product sale needs and that has no usable HSN, for company `$1`. */
export const OPEN_SALE_ITEMS_MISSING_HSN = `
  SELECT u.item_id, min(u.ts) AS ts, count(DISTINCT u.record_id)::int AS open_sales
    FROM (${OPEN_SALE_ITEM_USES}) u JOIN fdn_item_master i ON i.id = u.item_id
   WHERE ${ITEM_HSN_MISSING('i')}
   GROUP BY u.item_id`;
