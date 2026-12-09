-- 039 · Product sales: partial PODs + explicit short-close (product owner request, 9 Dec 2026).
--
-- Before (018): the FIRST "DELIVERED" POD on an outward line marked the line DELIVERED whatever its quantity, and a unique
-- index allowed only one DELIVERED POD per outward line. A short first POD (e.g. 8 of 10) could never be topped up, so the
-- order line never reached DELIVERED and the order could never close.
--
-- After:
--  1. Several DELIVERED PODs per outward line. Each one is checked against the REMAINING quantity of that outward line
--     (shipped - already POD-delivered). The outward line becomes DELIVERED only once the cumulative POD qty reaches what
--     was shipped; until then it stays DISPATCHED and can take further PODs.
--  2. Short-close: Purchase (the role that already closes orders) may close the undelivered remainder of an order line
--     with a reason (POST /sales-order-lines/:id/short-close). The line's effective quantity becomes
--     accepted - short_closed; delivery status, outstanding quantity and closure reconcile against it. A short-closed line
--     takes no new reservation, sourcing, outward or POD. Refused while the line has a live reservation (REQUESTED /
--     CONFIRMED) or a DRAFT outward line (release / cancel those first), or when nothing is left to close.
--     Closure still needs invoiced = effective quantity (OPEN_CLIENT_DECISIONS B-99: who credits goods that were invoiced
--     on dispatch but never delivered).
--  3. br11_v_sales_order_lines gains short_closed_qty; outstanding_delivery_qty = accepted - short_closed - delivered.

DROP INDEX IF EXISTS uq_br11_one_pod_per_outward_line;

CREATE TABLE br11_line_short_closures (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL,
  sales_order_line_id uuid NOT NULL,
  short_closed_qty numeric(16,4) NOT NULL CHECK (short_closed_qty > 0),
  reason text NOT NULL CHECK (NULLIF(btrim(reason), '') IS NOT NULL),
  closed_by_id uuid NOT NULL,
  closed_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (company_id, sales_order_line_id) REFERENCES br11_sales_order_lines(company_id, id),
  FOREIGN KEY (company_id, closed_by_id) REFERENCES employees(company_id, id),
  UNIQUE (sales_order_line_id)
);

CREATE OR REPLACE FUNCTION br11_line_short_closed_qty(p_line uuid)
RETURNS numeric LANGUAGE sql STABLE AS $$
  SELECT COALESCE((SELECT short_closed_qty FROM br11_line_short_closures WHERE sales_order_line_id = p_line), 0)
$$;

-- Quantity still delivered on ONE outward line (all DELIVERED PODs).
CREATE OR REPLACE FUNCTION br11_outward_line_delivered_qty(p_outward_line uuid)
RETURNS numeric LANGUAGE sql STABLE AS $$
  SELECT COALESCE(sum(delivered_qty), 0) FROM br11_delivery_evidence
   WHERE outward_line_id = p_outward_line AND delivery_status = 'DELIVERED'
$$;

CREATE OR REPLACE FUNCTION br11_guard_short_closure()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE l br11_sales_order_lines%ROWTYPE; so br11_sales_orders%ROWTYPE; v_left numeric;
BEGIN
  IF NOT br08_has_role(NEW.company_id, NEW.closed_by_id, 'PURCHASE') THEN
    RAISE EXCEPTION 'Only Purchase can short-close an order line.';
  END IF;
  SELECT * INTO l FROM br11_sales_order_lines WHERE id = NEW.sales_order_line_id AND company_id = NEW.company_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Order line not found.'; END IF;
  SELECT * INTO so FROM br11_sales_orders WHERE id = l.sales_order_id;
  IF so.status NOT IN ('VERIFIED', 'PART_DELIVERED') OR l.line_status = 'CANCELLED' THEN
    RAISE EXCEPTION 'Only an open line of a verified or part-delivered order can be short-closed (order is %).', so.status;
  END IF;
  IF EXISTS (SELECT 1 FROM br11_inventory_reservation_requests
              WHERE sales_order_line_id = l.id AND state IN ('REQUESTED', 'CONFIRMED')) THEN
    RAISE EXCEPTION 'This line still has stock reserved: release the reservation (or ship it) before short-closing.';
  END IF;
  IF EXISTS (SELECT 1 FROM br11_outward_lines ol JOIN br11_outward_batches b ON b.id = ol.outward_batch_id
              WHERE ol.sales_order_line_id = l.id AND b.status = 'DRAFT') THEN
    RAISE EXCEPTION 'This line is on an outward that has not been dispatched: dispatch or cancel it before short-closing.';
  END IF;
  v_left := l.accepted_qty - br11_line_delivered_qty(l.id);
  IF v_left <= 0 THEN RAISE EXCEPTION 'Nothing is left to short-close: the line is fully delivered.'; END IF;
  NEW.short_closed_qty := v_left;
  NEW.closed_at := now();
  RETURN NEW;
END $$;
CREATE TRIGGER trg_br11_short_closure BEFORE INSERT ON br11_line_short_closures
  FOR EACH ROW EXECUTE FUNCTION br11_guard_short_closure();
CREATE TRIGGER trg_br11_short_closure_append_only BEFORE UPDATE OR DELETE ON br11_line_short_closures
  FOR EACH ROW EXECUTE FUNCTION fdn_block_mutation();

CREATE OR REPLACE FUNCTION br11_apply_short_closure()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE v_order uuid;
BEGIN
  SELECT sales_order_id INTO v_order FROM br11_sales_order_lines WHERE id = NEW.sales_order_line_id;
  PERFORM br11_refresh_order(v_order);
  RETURN NULL;
END $$;
CREATE TRIGGER trg_br11_short_closure_apply AFTER INSERT ON br11_line_short_closures
  FOR EACH ROW EXECUTE FUNCTION br11_apply_short_closure();

-- A short-closed line takes no new reservation / sourcing / outward.
CREATE OR REPLACE FUNCTION br11_block_short_closed_line()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM br11_line_short_closures WHERE sales_order_line_id = NEW.sales_order_line_id) THEN
    RAISE EXCEPTION 'This order line was short-closed: nothing more can be reserved, sourced or shipped for it.';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER trg_br11_reservation_short_closed BEFORE INSERT ON br11_inventory_reservation_requests
  FOR EACH ROW EXECUTE FUNCTION br11_block_short_closed_line();
CREATE TRIGGER trg_br11_outward_line_short_closed BEFORE INSERT ON br11_outward_lines
  FOR EACH ROW EXECUTE FUNCTION br11_block_short_closed_line();
CREATE TRIGGER trg_br06_sourcing_short_closed BEFORE INSERT ON br06_sales_sourcing_authorisations
  FOR EACH ROW EXECUTE FUNCTION br11_block_short_closed_line();

-- Line / order status against the EFFECTIVE quantity (accepted - short-closed).
CREATE OR REPLACE FUNCTION br11_refresh_order(p_order uuid)
RETURNS void LANGUAGE plpgsql AS $$
DECLARE l record; v_del numeric; v_eff numeric; v_new text; v_status text; v_active integer; v_done integer; v_any integer;
BEGIN
  SELECT status INTO v_status FROM br11_sales_orders WHERE id=p_order FOR UPDATE;
  FOR l IN SELECT * FROM br11_sales_order_lines WHERE sales_order_id=p_order AND line_status<>'CANCELLED' FOR UPDATE LOOP
    v_del := br11_line_delivered_qty(l.id);
    v_eff := l.accepted_qty - br11_line_short_closed_qty(l.id);
    v_new := CASE WHEN v_del >= v_eff THEN 'DELIVERED' WHEN v_del > 0 THEN 'PART_DELIVERED' ELSE 'OPEN' END;
    IF v_new <> l.line_status THEN UPDATE br11_sales_order_lines SET line_status=v_new WHERE id=l.id; END IF;
  END LOOP;
  IF v_status NOT IN ('VERIFIED','PART_DELIVERED','DELIVERED') THEN RETURN; END IF;
  SELECT count(*) FILTER (WHERE line_status<>'CANCELLED'),
         count(*) FILTER (WHERE line_status='DELIVERED'),
         count(*) FILTER (WHERE line_status IN ('DELIVERED','PART_DELIVERED'))
    INTO v_active, v_done, v_any FROM br11_sales_order_lines WHERE sales_order_id=p_order;
  v_new := CASE WHEN v_active = 0 THEN 'CANCELLED' WHEN v_done = v_active THEN 'DELIVERED'
                WHEN v_any > 0 THEN 'PART_DELIVERED' ELSE 'VERIFIED' END;
  IF v_new <> v_status THEN UPDATE br11_sales_orders SET status=v_new WHERE id=p_order; END IF;
END $$;

-- POD: checked against what is still undelivered on this outward line; several PODs allowed.
CREATE OR REPLACE FUNCTION br11_guard_delivery()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE l br11_outward_lines%ROWTYPE; b br11_outward_batches%ROWTYPE; v_left numeric;
BEGIN
  SELECT * INTO l FROM br11_outward_lines WHERE id=NEW.outward_line_id AND company_id=NEW.company_id FOR UPDATE;
  SELECT * INTO b FROM br11_outward_batches WHERE id=l.outward_batch_id;
  IF b.status IS DISTINCT FROM 'DISPATCHED' THEN RAISE EXCEPTION 'BR11: physical outward must be dispatched before delivery evidence'; END IF;
  IF NOT br08_has_role(NEW.company_id, NEW.recorded_by_id, 'PURCHASE') THEN
    RAISE EXCEPTION 'BR11: only Purchase records proof of delivery';
  END IF;
  IF NEW.delivery_status = 'DELIVERED' THEN
    IF EXISTS (SELECT 1 FROM br11_line_short_closures WHERE sales_order_line_id = l.sales_order_line_id) THEN
      RAISE EXCEPTION 'This order line was short-closed: no further delivery can be recorded for it.';
    END IF;
    v_left := l.outward_qty - br11_outward_line_delivered_qty(l.id);
    IF v_left <= 0 THEN
      RAISE EXCEPTION 'Everything shipped on this line is already recorded as delivered.';
    END IF;
    IF NEW.delivered_qty > v_left THEN
      RAISE EXCEPTION 'POD quantity % is more than the % still undelivered on this line.', NEW.delivered_qty, v_left;
    END IF;
    IF NEW.delivered_at < b.dispatched_at OR NEW.delivered_at > now() THEN
      RAISE EXCEPTION 'BR11: delivery time must be between dispatch and now';
    END IF;
  END IF;
  NEW.created_at := now();
  RETURN NEW;
END $$;

-- The outward line becomes DELIVERED only when the cumulative POD qty reaches the shipped qty.
CREATE OR REPLACE FUNCTION br11_apply_delivery()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE v_order uuid; l br11_outward_lines%ROWTYPE;
BEGIN
  IF NEW.delivery_status = 'DELIVERED' THEN
    SELECT * INTO l FROM br11_outward_lines WHERE id = NEW.outward_line_id;
    IF l.status = 'DISPATCHED' AND br11_outward_line_delivered_qty(l.id) >= l.outward_qty THEN
      UPDATE br11_outward_lines SET status='DELIVERED' WHERE id=NEW.outward_line_id;
    END IF;
    SELECT ol.sales_order_id INTO v_order FROM br11_sales_order_lines ol WHERE ol.id = l.sales_order_line_id;
    PERFORM br11_refresh_order(v_order);
  END IF;
  RETURN NULL;
END $$;

-- Closure reconciles against the effective quantity.
CREATE OR REPLACE FUNCTION br11_guard_closure_review()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE so br11_sales_orders%ROWTYPE; v_pay boolean; v_bad integer; v_unpaid integer; v_inv jsonb;
BEGIN
  IF NOT br08_has_role(NEW.company_id, NEW.reviewed_by_id, 'PURCHASE') THEN
    RAISE EXCEPTION 'BR11: only Purchase approves Sales Order closure (11C-09 proposal)';
  END IF;
  SELECT * INTO so FROM br11_sales_orders WHERE id=NEW.sales_order_id AND company_id=NEW.company_id FOR UPDATE;
  SELECT requires_full_payment_for_closure INTO v_pay FROM br11_company_policies WHERE company_id=NEW.company_id;
  IF v_pay IS NULL THEN
    RAISE EXCEPTION 'BR11: CLIENT-UNCONFIRMED -- whether full payment is required before Sales Order closure (11C-09) is not configured for this company';
  END IF;
  IF so.status <> 'DELIVERED' THEN
    RAISE EXCEPTION 'BR11: closure needs every open line fully POD-delivered or short-closed (order is %)', so.status;
  END IF;
  SELECT count(*) INTO v_bad FROM br11_sales_order_lines l
   WHERE l.sales_order_id=so.id AND l.line_status<>'CANCELLED'
     AND (br11_line_delivered_qty(l.id) < l.accepted_qty - br11_line_short_closed_qty(l.id)
          OR br11_line_invoiced_qty(l.id) <> l.accepted_qty - br11_line_short_closed_qty(l.id));
  IF v_bad > 0 THEN
    RAISE EXCEPTION 'BR11: closure needs ordered, delivered and invoiced quantities reconciled on every line (% line(s) are not)', v_bad;
  END IF;
  SELECT COALESCE(jsonb_agg(jsonb_build_object('invoice_id', i.id, 'invoice_number', i.invoice_number,
           'invoice_status', i.invoice_status, 'total_paise', i.total_paise, 'amount_paid_paise', i.amount_paid_paise)
           ORDER BY i.invoice_number), '[]'::jsonb),
         count(*) FILTER (WHERE i.invoice_status <> 'PAID')
    INTO v_inv, v_unpaid
    FROM br08_sales_invoice_sources s JOIN br08_invoices i ON i.id=s.invoice_id
   WHERE s.sales_order_id=so.id AND i.invoice_status<>'CANCELLED';
  IF jsonb_array_length(v_inv) = 0 THEN RAISE EXCEPTION 'BR11: closure needs a live BR-08 product-sales invoice'; END IF;
  NEW.delivery_verified := true;
  NEW.billing_verified := true;
  NEW.payment_required := v_pay;
  NEW.payment_verified := (v_unpaid = 0);
  NEW.finance_evidence := v_inv;
  IF v_pay AND v_unpaid > 0 THEN
    RAISE EXCEPTION 'BR11: company policy requires full payment before closure -- % invoice(s) not PAID in BR-08', v_unpaid;
  END IF;
  NEW.reviewed_at := now();
  RETURN NEW;
END $$;

CREATE OR REPLACE VIEW br11_v_sales_order_lines AS
SELECT l.company_id, l.sales_order_id, so.sales_order_number, so.status AS order_status,
       l.id AS sales_order_line_id, l.line_no, l.item_id, l.description_snapshot, l.uom,
       l.accepted_qty, l.unit_price_paise, l.line_status,
       COALESCE((SELECT sum(requested_qty) FROM br11_inventory_reservation_requests r
                  WHERE r.sales_order_line_id=l.id AND r.state='REQUESTED'),0) AS reservation_pending_qty,
       COALESCE((SELECT sum(requested_qty) FROM br11_inventory_reservation_requests r
                  WHERE r.sales_order_line_id=l.id AND r.state='CONFIRMED'),0) AS reserved_qty,
       COALESCE((SELECT sum(quantity) FROM br06_sales_sourcing_authorisations a
                  WHERE a.sales_order_line_id=l.id AND a.authorisation_status='APPROVED'),0) AS sourcing_authorised_qty,
       br11_line_shipped_qty(l.id) AS shipped_qty,
       br11_line_delivered_qty(l.id) AS delivered_qty,
       br11_line_invoiced_qty(l.id) AS invoiced_qty,
       l.accepted_qty - br11_line_short_closed_qty(l.id) - br11_line_delivered_qty(l.id) AS outstanding_delivery_qty,
       br11_line_short_closed_qty(l.id) AS short_closed_qty
  FROM br11_sales_order_lines l JOIN br11_sales_orders so ON so.id=l.sales_order_id;
