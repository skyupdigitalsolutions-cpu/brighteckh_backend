-- 057 · Carry-forward of reference numbers across roles (29 Dec 2026, product owner).
-- A customer reference (customer PO / DC no.), a supplier reference (PO acknowledgement / supplier quote no.) or a part number
-- is entered ONCE at the step that owns it and READ from there by every later step and role, live (a correction propagates).
-- This migration adds READ functions only (one rule per reference, shared by every API read). No table is created or altered;
-- no stored value is copied. The only new write path (Item Master part number) uses the existing 003 table
-- fdn_item_manufacturer_parts, written by the Masters API, not here.
--
-- Where each value is captured (unchanged):
--   customer DC no.      inward_receipts.customer_dc_number            (Purchase, inward / JIN)
--   customer PO (repair) br05_customer_orders.customer_order_ref        (customer order recorded at authorisation)
--   customer PO (sales)  br11_sales_orders.customer_order_reference     (Sales, order creation), else the CUSTOMER_PO
--                        authorisation event's source_reference         (Sales, authorisation evidence)
--   supplier reference   br06_po_acknowledgements.supplier_reference    (Purchase, PO acknowledgement)
--   supplier quote no.   br04_supplier_offer_headers.supplier_quote_number (Purchase, supplier offer)
--   part number          br04_supplier_offer_lines.offered_part_number  (supplier quote), br11_quote_lines.part_number_snapshot
--                        (quote line), br11_enquiry_lines.part_number (Sales enquiry), br03_material_request_lines.
--                        preferred_part_number (engineer request), fdn_item_manufacturer_parts.mpn (Item Master)

-- ---------------------------------------------------------------- part number
-- Item Master part number = the item's first manufacturer part row (003 table; written by POST/PATCH /masters/items).
CREATE OR REPLACE FUNCTION ref_item_part_number(p_item uuid)
RETURNS TABLE(part_number varchar, manufacturer varchar)
LANGUAGE sql STABLE AS $$
  SELECT mp.mpn::varchar, m.name::varchar
    FROM fdn_item_manufacturer_parts mp JOIN fdn_manufacturers m ON m.id = mp.manufacturer_id
   WHERE mp.item_id = p_item
   ORDER BY mp.created_at, mp.id
   LIMIT 1
$$;

-- Part number of a BR-11 quote line: the line's own part (Purchase typed it or it came from the chosen supplier offer)
-- > the enquiry line it prices (Sales typed it) > the Item Master part number. part_source says which.
CREATE OR REPLACE FUNCTION br11_quote_line_part_number(p_quote_line uuid)
RETURNS TABLE(part_number varchar, part_source varchar)
LANGUAGE sql STABLE AS $$
  WITH ql AS (
    SELECT q.id, q.item_id, q.part_number_snapshot, r.quote_id
      FROM br11_quote_lines q JOIN br11_quote_revisions r ON r.id = q.revision_id
     WHERE q.id = p_quote_line
  ), enq AS (
    -- the enquiry line this quote line prices: the costing link (053) if any, else the enquiry line of the same item
    SELECT el.part_number
      FROM ql
      JOIN br11_sale_quotations sq ON sq.id = ql.quote_id
      JOIN br11_enquiry_lines el ON el.enquiry_id = sq.enquiry_id
      LEFT JOIN br11_quote_line_costings k ON k.quote_line_id = ql.id
     WHERE NULLIF(btrim(el.part_number), '') IS NOT NULL
       AND (el.id = k.enquiry_line_id OR (k.quote_line_id IS NULL AND br11_enquiry_line_item(el.id) = ql.item_id))
     ORDER BY (el.id = k.enquiry_line_id) DESC NULLS LAST, el.line_no
     LIMIT 1
  )
  SELECT COALESCE(NULLIF(btrim(ql.part_number_snapshot), ''), (SELECT part_number FROM enq),
                  (SELECT ip.part_number FROM ref_item_part_number(ql.item_id) ip))::varchar,
         CASE WHEN NULLIF(btrim(ql.part_number_snapshot), '') IS NOT NULL THEN 'QUOTE'
              WHEN (SELECT part_number FROM enq) IS NOT NULL THEN 'ENQUIRY'
              WHEN (SELECT ip.part_number FROM ref_item_part_number(ql.item_id) ip) IS NOT NULL THEN 'ITEM_MASTER' END::varchar
    FROM ql
$$;

-- Part number of a BR-11 sales order line = its quote line's (above).
CREATE OR REPLACE FUNCTION br11_order_line_part_number(p_order_line uuid)
RETURNS TABLE(part_number varchar, part_source varchar)
LANGUAGE sql STABLE AS $$
  SELECT p.part_number, p.part_source
    FROM br11_sales_order_lines l, LATERAL br11_quote_line_part_number(l.quote_line_id) p
   WHERE l.id = p_order_line
$$;

-- Part number of a repair supplier offer line: what the supplier quoted > the engineer's preferred part on the material
-- request line the RFQ line came from > the Item Master part number.
CREATE OR REPLACE FUNCTION br04_offer_line_part_number(p_offer_line uuid)
RETURNS TABLE(part_number varchar, part_source varchar)
LANGUAGE sql STABLE AS $$
  WITH ol AS (
    SELECT o.id, o.offered_part_number, o.rfq_line_id, b.br01_item_id
      FROM br04_supplier_offer_lines o
      JOIN br04_rfq_lines rl ON rl.id = o.rfq_line_id
      JOIN br03_item_catalog_bridge b ON b.id = rl.item_bridge_id
     WHERE o.id = p_offer_line
  ), mr AS (
    SELECT ml.preferred_part_number AS part_number
      FROM ol
      JOIN br04_rfq_line_sources s ON s.rfq_line_id = ol.rfq_line_id
      JOIN br04_shortage_sources ss ON ss.id = s.shortage_source_id
      JOIN br04_stock_check_lines scl ON scl.id = ss.stock_check_line_id
      JOIN br03_material_request_lines ml ON ml.id = scl.material_request_line_id
     WHERE NULLIF(btrim(ml.preferred_part_number), '') IS NOT NULL
     LIMIT 1
  )
  SELECT COALESCE(NULLIF(btrim(ol.offered_part_number), ''), (SELECT part_number FROM mr),
                  (SELECT ip.part_number FROM ref_item_part_number(ol.br01_item_id) ip))::varchar,
         CASE WHEN NULLIF(btrim(ol.offered_part_number), '') IS NOT NULL THEN 'SUPPLIER_QUOTE'
              WHEN (SELECT part_number FROM mr) IS NOT NULL THEN 'ENGINEER_REQUEST'
              WHEN (SELECT ip.part_number FROM ref_item_part_number(ol.br01_item_id) ip) IS NOT NULL THEN 'ITEM_MASTER' END::varchar
    FROM ol
$$;

-- Part number of a supplier PO line (repair or SALES_ORDER) -- also used for its GRN lines:
-- repair = the source offer line (above); SALES_ORDER = the sales order line (quote line > enquiry > Item Master);
-- otherwise the Item Master part number of the line's item.
CREATE OR REPLACE FUNCTION br06_po_line_part_number(p_po_line uuid)
RETURNS TABLE(part_number varchar, part_source varchar)
LANGUAGE sql STABLE AS $$
  WITH pl AS (
    SELECT l.id, l.source_br04_offer_line_id, a.sales_order_line_id, b.br01_item_id
      FROM br06_po_lines l
      JOIN br03_item_catalog_bridge b ON b.id = l.item_bridge_id
      LEFT JOIN br06_sales_sourcing_authorisations a ON a.id = l.sales_sourcing_authorisation_id
     WHERE l.id = p_po_line
  ), v AS (
    SELECT o.part_number, o.part_source, 1 AS rank FROM pl, LATERAL br04_offer_line_part_number(pl.source_br04_offer_line_id) o
     WHERE pl.source_br04_offer_line_id IS NOT NULL
    UNION ALL
    SELECT s.part_number, s.part_source, 2 FROM pl, LATERAL br11_order_line_part_number(pl.sales_order_line_id) s
     WHERE pl.sales_order_line_id IS NOT NULL
    UNION ALL
    SELECT ip.part_number, 'ITEM_MASTER', 3 FROM pl, LATERAL ref_item_part_number(pl.br01_item_id) ip
  )
  SELECT part_number, part_source FROM v WHERE part_number IS NOT NULL ORDER BY rank LIMIT 1
$$;

-- Part number of a repair (BR-04) customer quote line: its estimate cost line -> supplier offer line (above) / the engineer's
-- material request line (directly or through the stock check). Labour / service lines have none (NULL). Used by repair
-- invoice previews (lines are not stored yet) and issued invoice lines.
CREATE OR REPLACE FUNCTION br04_quote_line_part_number(p_quote_line uuid)
RETURNS TABLE(part_number varchar, part_source varchar)
LANGUAGE sql STABLE AS $$
  WITH ec AS (
    SELECT e.supplier_offer_line_id, COALESCE(e.material_request_line_id, scl.material_request_line_id) AS mr_line_id
      FROM br04_customer_quote_lines ql
      JOIN br04_estimate_cost_lines e ON e.id = ql.source_estimate_cost_line_id
      LEFT JOIN br04_stock_check_lines scl ON scl.id = e.stock_check_line_id
     WHERE ql.id = p_quote_line
  ), v AS (
    SELECT o.part_number, o.part_source, 1 AS rank FROM ec, LATERAL br04_offer_line_part_number(ec.supplier_offer_line_id) o
     WHERE ec.supplier_offer_line_id IS NOT NULL
    UNION ALL
    SELECT ml.preferred_part_number, 'ENGINEER_REQUEST'::varchar, 2 FROM ec JOIN br03_material_request_lines ml ON ml.id = ec.mr_line_id
    UNION ALL
    SELECT ip.part_number, 'ITEM_MASTER'::varchar, 3
      FROM ec JOIN br03_material_request_lines ml ON ml.id = ec.mr_line_id
      JOIN br03_item_catalog_bridge b ON b.id = ml.item_bridge_id, LATERAL ref_item_part_number(b.br01_item_id) ip
  )
  SELECT part_number, part_source FROM v WHERE NULLIF(btrim(part_number), '') IS NOT NULL ORDER BY rank LIMIT 1
$$;

-- Part number of an issued repair invoice line = its source quote line's (above).
CREATE OR REPLACE FUNCTION br08_invoice_line_part_number(p_invoice_line uuid)
RETURNS TABLE(part_number varchar, part_source varchar)
LANGUAGE sql STABLE AS $$
  SELECT p.part_number, p.part_source
    FROM br08_invoice_lines il, LATERAL br04_quote_line_part_number(il.source_quote_line_id) p
   WHERE il.id = p_invoice_line
$$;

-- ---------------------------------------------------------------- supplier reference
-- A supplier PO's references: the supplier's own reference from the latest acknowledgement (Purchase records it) and the
-- supplier quote number(s) the PO was raised from (repair: the source offers; SALES_ORDER: the supplier offer the quote
-- line was costed from (053), when it is the same supplier as the PO).
CREATE OR REPLACE FUNCTION br06_po_supplier_refs(p_po uuid)
RETURNS TABLE(supplier_reference varchar, supplier_quote_refs varchar[])
LANGUAGE sql STABLE AS $$
  SELECT
    (SELECT a.supplier_reference FROM br06_po_acknowledgements a
      WHERE a.po_id = p_po AND NULLIF(btrim(a.supplier_reference), '') IS NOT NULL
      ORDER BY a.acknowledged_at DESC LIMIT 1)::varchar,
    COALESCE((SELECT array_agg(DISTINCT q ORDER BY q) FROM (
       SELECT h.supplier_quote_number AS q
         FROM br06_po_lines l
         JOIN br04_supplier_offer_lines o ON o.id = l.source_br04_offer_line_id
         JOIN br04_supplier_offer_versions v ON v.id = o.offer_version_id
         JOIN br04_supplier_offer_headers h ON h.id = v.offer_header_id
        WHERE l.po_id = p_po
       UNION ALL
       SELECT h.supplier_quote_number
         FROM br06_po_lines l
         JOIN br06_supplier_purchase_orders po ON po.id = l.po_id
         JOIN br06_sales_sourcing_authorisations a ON a.id = l.sales_sourcing_authorisation_id
         JOIN br11_sales_order_lines sol ON sol.id = a.sales_order_line_id
         JOIN br11_quote_line_costings k ON k.quote_line_id = sol.quote_line_id
         JOIN br04_supplier_offer_lines o ON o.id = k.offer_line_id
         JOIN br04_supplier_offer_versions v ON v.id = o.offer_version_id
         JOIN br04_supplier_offer_headers h ON h.id = v.offer_header_id
        WHERE l.po_id = p_po AND k.supplier_id IS NOT DISTINCT FROM po.supplier_id
     ) x WHERE NULLIF(btrim(q), '') IS NOT NULL), ARRAY[]::varchar[])
$$;

-- ---------------------------------------------------------------- customer reference
-- A repair job's customer references: the customer's DC number from the inward receipt and the customer PO / job order
-- reference of the job's customer order (the current authorisation's order, else the newest live allocation's).
CREATE OR REPLACE FUNCTION br02_job_customer_refs(p_job uuid)
RETURNS TABLE(customer_dc_number varchar, customer_order_ref varchar, customer_order_type varchar)
LANGUAGE sql STABLE AS $$
  SELECT ir.customer_dc_number::varchar, o.customer_order_ref::varchar, o.order_type::varchar
    FROM service_jobs sj
    JOIN inward_receipts ir ON ir.id = sj.inward_id
    LEFT JOIN LATERAL (
      SELECT co.customer_order_ref, co.order_type
        FROM br05_order_job_allocations al
        JOIN br05_customer_orders co ON co.id = al.order_id
        LEFT JOIN br05_job_authorisations ja ON ja.order_job_allocation_id = al.id AND ja.is_current
       WHERE al.job_id = sj.id AND al.allocation_status <> 'CANCELLED' AND co.order_status <> 'CANCELLED'
       ORDER BY (ja.id IS NOT NULL) DESC, al.created_at DESC
       LIMIT 1
    ) o ON true
   WHERE sj.id = p_job
$$;

-- A sales order's customer reference: the reference Sales typed on the order, else the customer PO number on its
-- CUSTOMER_PO authorisation evidence (verified first, newest first; rejected evidence never counts).
CREATE OR REPLACE FUNCTION br11_order_customer_ref(p_order uuid)
RETURNS varchar
LANGUAGE sql STABLE AS $$
  SELECT COALESCE(NULLIF(btrim(so.customer_order_reference), ''),
    (SELECT NULLIF(btrim(e.source_reference), '') FROM br11_order_authorisation_events e
      WHERE e.sales_order_id = so.id AND e.source_kind = 'CUSTOMER_PO' AND e.verified_status <> 'REJECTED'
        AND NULLIF(btrim(e.source_reference), '') IS NOT NULL
      ORDER BY (e.verified_status = 'VERIFIED') DESC, e.created_at DESC LIMIT 1))::varchar
    FROM br11_sales_orders so WHERE so.id = p_order
$$;
