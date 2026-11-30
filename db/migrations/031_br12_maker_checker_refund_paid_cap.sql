-- =============================================================================
-- 031 -- BR-12 review fixes (30 Nov 2026). Functions copied verbatim from 029 with the [031] lines added.
--   1. RMA maker-checker: the employee who registered a return can never authorise / reject / hold it (br12_decide_case).
--      The configured approver role itself is data: the client value is PURCHASE (seed-client-config.js), matching SOP 12A-01.
--   2. Customer refunds are capped by the money ACTUALLY RECEIVED: a refund (br08_guard_customer_refund) must fit both
--      the credit note's un-refunded amount (029) AND the invoice's paid amount less every refund already posted against
--      that invoice's sales-return credit notes. A credit note on an unpaid invoice can no longer be refunded.
-- =============================================================================

CREATE OR REPLACE FUNCTION br12_decide_case(p_company uuid, p_actor uuid, p_case uuid, p_decision text, p_reason text)
RETURNS void LANGUAGE plpgsql AS $$
DECLARE c br12_return_cases%ROWTYPE; v_role text; l record; v_avail numeric; v_window integer; v_last timestamptz;
  v_days integer; v_freight text;
BEGIN
  SELECT * INTO c FROM br12_return_cases WHERE id = p_case AND company_id = p_company FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'BR12: return case not found in this company'; END IF;
  IF p_decision NOT IN ('APPROVED','REJECTED','HOLD') THEN RAISE EXCEPTION 'BR12: invalid decision %', p_decision; END IF;
  IF NULLIF(btrim(p_reason),'') IS NULL THEN RAISE EXCEPTION 'BR12: a decision needs a reason'; END IF;
  v_role := br12_assert_configured_role(p_company, 'RMA', p_actor, 'RMA authorisation (customer_return_authority_role)');
  -- [031] maker-checker: whoever registered the return never decides it
  IF p_actor = c.registered_by_id THEN
    RAISE EXCEPTION 'BR12: the employee who registered the return cannot decide it (maker-checker)';
  END IF;
  IF c.status NOT IN ('REGISTERED','ON_HOLD') OR (p_decision = 'HOLD' AND c.status <> 'REGISTERED') THEN
    RAISE EXCEPTION 'BR12: cannot % a return case that is %', lower(p_decision), c.status;
  END IF;
  PERFORM br12_enter();
  IF p_decision = 'APPROVED' THEN
    v_window := (SELECT customer_return_window_days FROM company_policy_config WHERE company_id = p_company);
    IF v_window IS NULL THEN
      RAISE EXCEPTION 'BR12: CLIENT-UNCONFIRMED -- no customer return window is configured for this company';
    END IF;
    FOR l IN SELECT rl.*, sol.line_no FROM br12_return_lines rl JOIN br11_sales_order_lines sol ON sol.id = rl.sales_order_line_id
              WHERE rl.return_case_id = p_case ORDER BY rl.sales_order_line_id LOOP
      PERFORM 1 FROM br11_sales_order_lines WHERE id = l.sales_order_line_id FOR UPDATE;  -- serialise concurrent approvals
      v_avail := br11_line_delivered_qty(l.sales_order_line_id) - br12_line_authorised_elsewhere(l.sales_order_line_id, p_case);
      IF l.requested_qty > v_avail THEN
        RAISE EXCEPTION 'BR12: line % -- return quantity % exceeds what can still be returned (%): already authorised on another RMA',
          l.line_no, l.requested_qty, v_avail;
      END IF;
    END LOOP;
    SELECT max(de.delivered_at) INTO v_last FROM br11_delivery_evidence de
      JOIN br11_outward_lines ol ON ol.id = de.outward_line_id
     WHERE de.delivery_status = 'DELIVERED' AND ol.sales_order_line_id IN
           (SELECT sales_order_line_id FROM br12_return_lines WHERE return_case_id = p_case);
    IF v_last IS NULL THEN RAISE EXCEPTION 'BR12: no proof of delivery for the returned lines'; END IF;
    v_days := br08_local_today(p_company) - (v_last AT TIME ZONE br08_company_tz(p_company))::date;
    IF v_days > v_window THEN
      RAISE EXCEPTION 'BR12: outside the %-day return window (last delivery % days ago) -- INELIGIBLE; exceptions / per-customer terms are CLIENT-UNCONFIRMED',
        v_window, v_days;
    END IF;
    v_freight := (SELECT return_freight_payer FROM company_policy_config WHERE company_id = p_company);
    UPDATE br12_return_cases SET status = 'AUTHORISED', rma_number = br12_next_number(p_company, 'RMA'),
           decided_by_id = p_actor, decided_at = now(), decision_reason = p_reason, approver_role_code = v_role,
           return_window_days = v_window, last_delivered_at = v_last, policy_outcome = 'ELIGIBLE', freight_payer = v_freight
     WHERE id = p_case;
    UPDATE br12_return_lines SET status = 'AUTHORISED', authorised_qty = requested_qty WHERE return_case_id = p_case;
  ELSIF p_decision = 'REJECTED' THEN
    UPDATE br12_return_cases SET status = 'REJECTED', decided_by_id = p_actor, decided_at = now(), decision_reason = p_reason,
           approver_role_code = v_role WHERE id = p_case;
    UPDATE br12_return_lines SET status = 'REJECTED' WHERE return_case_id = p_case;
  ELSE
    UPDATE br12_return_cases SET status = 'ON_HOLD' WHERE id = p_case;
  END IF;
  INSERT INTO br12_authorisation_events(company_id, return_case_id, decision, reason, decided_by_id, role_code)
  VALUES (p_company, p_case, p_decision, p_reason, p_actor, v_role);
  PERFORM br12_leave();
END $$;

CREATE OR REPLACE FUNCTION br08_guard_customer_refund()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE cn br08_credit_notes%ROWTYPE; v_done bigint; v_paid bigint; v_refunded_inv bigint;
BEGIN
  IF NOT br08_has_role(NEW.company_id, NEW.posted_by_id, 'FINANCE') THEN
    RAISE EXCEPTION 'BR08: only Finance can post a customer refund';
  END IF;
  SELECT * INTO cn FROM br08_credit_notes WHERE id = NEW.credit_note_id FOR UPDATE;
  IF NOT FOUND OR cn.company_id <> NEW.company_id THEN RAISE EXCEPTION 'BR08: credit note not found in this company'; END IF;
  IF cn.reason_code <> 'SALES_RETURN' THEN
    RAISE EXCEPTION 'BR08: a customer refund is posted against a SALES_RETURN credit note (other credit notes reverse payments to receipts)';
  END IF;
  IF cn.customer_id <> NEW.customer_id THEN RAISE EXCEPTION 'BR08: refund customer does not match the credit note customer'; END IF;
  IF NEW.refunded_on > br08_local_today(NEW.company_id) THEN RAISE EXCEPTION 'BR08: refund date cannot be in the future'; END IF;
  SELECT COALESCE(sum(amount_paise), 0) INTO v_done FROM br08_customer_refunds WHERE credit_note_id = NEW.credit_note_id;
  IF v_done + NEW.amount_paise > cn.total_paise THEN
    RAISE EXCEPTION 'BR08: refunds (% already + %) exceed the issued credit note amount %', v_done, NEW.amount_paise, cn.total_paise;
  END IF;
  -- [031] never refund money the customer has not paid: cap by what was actually received against the credited invoice
  -- (net payment allocations = br08_invoices.amount_paid_paise) less every refund already posted against ANY sales-return
  -- credit note of that invoice. The invoice row is locked so concurrent refunds serialise.
  SELECT amount_paid_paise INTO v_paid FROM br08_invoices WHERE id = cn.invoice_id FOR UPDATE;
  SELECT COALESCE(sum(r.amount_paise), 0) INTO v_refunded_inv
    FROM br08_customer_refunds r JOIN br08_credit_notes x ON x.id = r.credit_note_id
   WHERE x.invoice_id = cn.invoice_id;
  IF v_refunded_inv + NEW.amount_paise > v_paid THEN
    RAISE EXCEPTION 'BR08: refund exceeds the amount received from the customer (paid % on invoice, already refunded %, requested %)',
      v_paid, v_refunded_inv, NEW.amount_paise;
  END IF;
  NEW.posted_at := now();
  RETURN NEW;
END $$;
