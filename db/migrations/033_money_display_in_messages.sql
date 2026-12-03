-- =============================================================================
-- 033 -- Money in error messages: never show raw minor units (paise) to users.
--
-- Display only: no column, rule, check or calculation changes. Several guards interpolated *_paise values straight into
-- RAISE EXCEPTION text (e.g. the BR-12 refund cap said "paid 100000 on invoice"), and the API passes those messages to
-- the UI. This adds money formatters and re-creates each affected function from its LATEST definition with only the
-- message arguments wrapped in them (bodies otherwise identical; generated from the source text, then reviewed):
--   fmt_money_paise(paise, currency DEFAULT 'INR')  100000        -> '₹1,000.00'  (INR: ₹ + Indian grouping 1,24,500.00)
--                                                  12345, 'USD'  -> 'USD 123.45' (other ISO codes: code + 1,234,567.89)
--   fmt_money_rupees(numeric, currency)            12450.5       -> '₹12,450.50' (numeric rupee columns: BR-04 / BR-06)
-- Regression guard: test/money-messages.spec.ts fails if a RAISE in the live function catalogue interpolates a money
-- value without one of these formatters.
-- Functions re-created (source migration):
--   br08_guard_allocation (013_br08_dispatch_invoicing.sql)
--   br11_guard_payment_condition (018_br11_sales_supply.sql)
--   br08_guard_customer_refund (031_br12_maker_checker_refund_paid_cap.sql)
--   br08_guard_supplier_ap_posting (032_br13_supplier_returns_ap.sql)
--   br13_request_ap (032_br13_supplier_returns_ap.sql)
--   br08_build_invoice (028_cash_bill_and_warranty_terms.sql)
-- =============================================================================

CREATE OR REPLACE FUNCTION fmt_money_group(p_digits text, p_indian boolean)
RETURNS text LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE
    WHEN length(p_digits) <= 3 THEN p_digits
    WHEN p_indian THEN regexp_replace(left(p_digits, -3), '(\d)(?=(\d\d)+$)', '\1,', 'g') || ',' || right(p_digits, 3)
    ELSE regexp_replace(p_digits, '(\d)(?=(\d\d\d)+$)', '\1,', 'g')
  END
$$;

-- Integer minor units -> display text. NULL -> '—'. A fractional value is rounded half away from zero first.
CREATE OR REPLACE FUNCTION fmt_money_paise(p_paise numeric, p_currency text DEFAULT 'INR')
RETURNS text LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE WHEN p_paise IS NULL THEN '—' ELSE
    (CASE WHEN p_paise < 0 THEN '-' ELSE '' END)
    || (CASE WHEN COALESCE(upper(p_currency), 'INR') = 'INR' THEN '₹' ELSE upper(p_currency) || ' ' END)
    || fmt_money_group((round(abs(p_paise))::bigint / 100)::text, COALESCE(upper(p_currency), 'INR') = 'INR')
    || '.' || lpad((round(abs(p_paise))::bigint % 100)::text, 2, '0')
  END
$$;

-- Major-unit (rupee) numeric -> display text, via paise (half away from zero at 2 decimals).
CREATE OR REPLACE FUNCTION fmt_money_rupees(p_amount numeric, p_currency text DEFAULT 'INR')
RETURNS text LANGUAGE sql IMMUTABLE AS $$
  SELECT fmt_money_paise(round(p_amount * 100), p_currency)
$$;

-- br08_guard_allocation: from 013_br08_dispatch_invoicing.sql, messages only.
CREATE OR REPLACE FUNCTION br08_guard_allocation()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE rc br08_payment_receipts%ROWTYPE; inv br08_invoices%ROWTYPE; v_paid bigint; v_status text; jb record;
BEGIN
  SELECT * INTO rc FROM br08_payment_receipts WHERE id=NEW.receipt_id FOR UPDATE;
  SELECT * INTO inv FROM br08_invoices WHERE id=NEW.invoice_id FOR UPDATE;
  IF rc.id IS NULL OR inv.id IS NULL OR rc.company_id<>NEW.company_id OR inv.company_id<>NEW.company_id THEN
    RAISE EXCEPTION 'BR08: receipt/invoice do not belong to this company';
  END IF;
  IF rc.customer_id <> inv.customer_id THEN
    RAISE EXCEPTION 'BR08: a receipt can only be allocated to invoices of the same customer';
  END IF;

  IF NEW.allocation_kind = 'ALLOCATION' THEN
    IF NOT br08_has_role(NEW.company_id, NEW.allocated_by_id, 'FINANCE') THEN
      RAISE EXCEPTION 'BR08: only Finance can allocate a payment';
    END IF;
    IF inv.invoice_status = 'CANCELLED' THEN RAISE EXCEPTION 'BR08: cannot allocate a payment to a cancelled invoice'; END IF;
    IF rc.allocated_paise + NEW.amount_paise > rc.amount_paise THEN
      RAISE EXCEPTION 'BR08: allocation exceeds the receipt''s unallocated amount (% left)', fmt_money_paise(rc.amount_paise - rc.allocated_paise);
    END IF;
    IF inv.amount_paid_paise + NEW.amount_paise > inv.total_paise THEN
      RAISE EXCEPTION 'BR08: allocation exceeds the invoice balance (% outstanding)', fmt_money_paise(inv.total_paise - inv.amount_paid_paise);
    END IF;
  ELSE
    IF pg_trigger_depth() < 2 THEN
      RAISE EXCEPTION 'BR08: payment reversals are created only by a credit note';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM br08_credit_notes WHERE id=NEW.credit_note_id AND invoice_id=NEW.invoice_id) THEN
      RAISE EXCEPTION 'BR08: reversal credit note does not match the invoice';
    END IF;
  END IF;

  UPDATE br08_payment_receipts SET allocated_paise = allocated_paise + NEW.amount_paise WHERE id=rc.id;
  v_paid := inv.amount_paid_paise + NEW.amount_paise;
  v_status := CASE WHEN inv.invoice_status='CANCELLED' THEN 'CANCELLED'
                   WHEN v_paid = inv.total_paise THEN 'PAID'
                   WHEN v_paid > 0 THEN 'PARTIALLY_PAID' ELSE 'ISSUED' END;
  UPDATE br08_invoices SET amount_paid_paise=v_paid, invoice_status=v_status WHERE id=inv.id;

  -- Job closure after confirmed full payment (client decision: automatic).
  IF v_status = 'PAID' AND inv.invoice_status <> 'PAID' THEN
    FOR jb IN SELECT sj.id, sj.status FROM br08_invoice_jobs ij JOIN service_jobs sj ON sj.id=ij.job_id
               WHERE ij.invoice_id=inv.id AND ij.is_live AND sj.status NOT IN ('CLOSED','CANCELLED')
               FOR UPDATE OF sj LOOP
      UPDATE service_jobs SET status='CLOSED', closed_at=now() WHERE id=jb.id;
      INSERT INTO job_status_history(job_id,old_status,new_status,changed_by_id,reason)
      VALUES (jb.id, jb.status, 'CLOSED', NEW.allocated_by_id, 'BR08: invoice ' || inv.invoice_number || ' fully paid');
    END LOOP;
  END IF;
  RETURN NEW;
END $$;

-- br11_guard_payment_condition: from 018_br11_sales_supply.sql, messages only.
CREATE OR REPLACE FUNCTION br11_guard_payment_condition()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE so br11_sales_orders%ROWTYPE; rc br08_payment_receipts%ROWTYPE; v_used bigint;
BEGIN
  SELECT * INTO so FROM br11_sales_orders WHERE id=NEW.sales_order_id AND company_id=NEW.company_id;
  IF so.status IN ('CANCELLED','CLOSED') THEN RAISE EXCEPTION 'BR11: the Sales Order is %', so.status; END IF;
  IF TG_OP = 'INSERT' THEN
    IF NOT br08_has_role(NEW.company_id, NEW.recorded_by_id, 'PURCHASE') THEN
      RAISE EXCEPTION 'BR11: only Purchase records the accepted order payment terms';
    END IF;
    IF NEW.br08_receipt_id IS NOT NULL OR NEW.finance_confirmed_at IS NOT NULL THEN
      RAISE EXCEPTION 'BR11: an advance receipt is confirmed by Finance separately';
    END IF;
    NEW.recorded_at := now();
    RETURN NEW;
  END IF;
  IF (to_jsonb(NEW) - ARRAY['br08_receipt_id','finance_confirmation_reference','finance_confirmed_by_id','finance_confirmed_at'])
     IS DISTINCT FROM (to_jsonb(OLD) - ARRAY['br08_receipt_id','finance_confirmation_reference','finance_confirmed_by_id','finance_confirmed_at'])
     OR OLD.finance_confirmed_at IS NOT NULL THEN
    RAISE EXCEPTION 'BR11: recorded payment terms / a confirmed advance are immutable';
  END IF;
  IF NOT br08_has_role(NEW.company_id, NEW.finance_confirmed_by_id, 'FINANCE') THEN
    RAISE EXCEPTION 'BR11: only Finance confirms an advance receipt';
  END IF;
  IF NEW.advance_kind = 'NOT_REQUIRED' THEN RAISE EXCEPTION 'BR11: these terms require no advance'; END IF;
  SELECT * INTO rc FROM br08_payment_receipts WHERE id=NEW.br08_receipt_id FOR UPDATE;
  IF rc.company_id <> NEW.company_id OR rc.customer_id <> so.customer_id THEN
    RAISE EXCEPTION 'BR11: the BR-08 receipt must belong to the order''s customer in this company';
  END IF;
  SELECT COALESCE(sum(required_amount_paise),0) INTO v_used FROM br11_order_payment_conditions
   WHERE br08_receipt_id=rc.id AND id<>NEW.id;
  IF rc.amount_paise - v_used < NEW.required_amount_paise THEN
    RAISE EXCEPTION 'BR11: the receipt (%, % already counted as other advances) does not cover the required advance (%)',
      fmt_money_paise(rc.amount_paise), fmt_money_paise(v_used), fmt_money_paise(NEW.required_amount_paise);
  END IF;
  NEW.finance_confirmed_at := now();
  RETURN NEW;
END $$;

-- br08_guard_customer_refund: from 031_br12_maker_checker_refund_paid_cap.sql, messages only.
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
    RAISE EXCEPTION 'BR08: refunds (% already + %) exceed the issued credit note amount %', fmt_money_paise(v_done), fmt_money_paise(NEW.amount_paise), fmt_money_paise(cn.total_paise);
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
      fmt_money_paise(v_paid), fmt_money_paise(v_refunded_inv), fmt_money_paise(NEW.amount_paise);
  END IF;
  NEW.posted_at := now();
  RETURN NEW;
END $$;

-- br08_guard_supplier_ap_posting: from 032_br13_supplier_returns_ap.sql, messages only.
CREATE OR REPLACE FUNCTION br08_guard_supplier_ap_posting()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE r br13_ap_requests%ROWTYPE; inv br08_supplier_invoice_refs%ROWTYPE; v_done bigint;
BEGIN
  SELECT * INTO r FROM br13_ap_requests WHERE id = NEW.ap_request_id FOR UPDATE;
  IF NOT FOUND OR r.company_id <> NEW.company_id THEN RAISE EXCEPTION 'BR08: AP request not found in this company'; END IF;
  IF r.status <> 'REQUESTED' THEN RAISE EXCEPTION 'BR08: AP request is already %', r.status; END IF;
  NEW.role_code := br13_assert_configured_role(NEW.company_id, 'AP', NEW.posted_by_id,
                                               'supplier AP posting (supplier_refund_authority_role)');
  SELECT * INTO inv FROM br08_supplier_invoice_refs WHERE id = NEW.supplier_invoice_ref_id FOR UPDATE;
  IF NOT FOUND OR inv.company_id <> NEW.company_id THEN RAISE EXCEPTION 'BR08: supplier invoice not found in this company'; END IF;
  IF NEW.supplier_invoice_ref_id <> r.supplier_invoice_ref_id OR NEW.supplier_id <> r.supplier_id
     OR inv.supplier_id IS DISTINCT FROM r.supplier_id THEN
    RAISE EXCEPTION 'BR08: the posting supplier / invoice does not match the AP request';
  END IF;
  IF NEW.posting_kind <> r.request_kind OR NEW.amount_paise <> r.amount_paise THEN
    RAISE EXCEPTION 'BR08: the posting kind / amount must equal the AP request (% %)', r.request_kind, fmt_money_paise(r.amount_paise, r.currency_code);
  END IF;
  IF NEW.currency_code <> inv.currency_code OR NEW.currency_code <> r.currency_code THEN
    RAISE EXCEPTION 'BR08: currency % does not match the supplier invoice currency %', NEW.currency_code, inv.currency_code;
  END IF;
  IF NEW.posting_kind = 'SUPPLIER_REFUND' AND NULLIF(btrim(NEW.bank_reference),'') IS NULL THEN
    RAISE EXCEPTION 'BR08: a supplier refund needs the posted bank reference (correspondence is not payment)';
  END IF;
  IF NEW.posted_on > br08_local_today(NEW.company_id) THEN RAISE EXCEPTION 'BR08: posted_on cannot be in the future'; END IF;
  IF NEW.posting_kind = 'VENDOR_CREDIT' THEN
    SELECT COALESCE(sum(amount_paise), 0) INTO v_done FROM br08_supplier_ap_postings
     WHERE supplier_invoice_ref_id = inv.id AND posting_kind = 'VENDOR_CREDIT';
    IF v_done + NEW.amount_paise > inv.total_paise THEN
      RAISE EXCEPTION 'BR08: vendor credit exceeds the supplier invoice (total %, already credited %, requested %)',
        fmt_money_paise(inv.total_paise, inv.currency_code), fmt_money_paise(v_done, inv.currency_code), fmt_money_paise(NEW.amount_paise, inv.currency_code);
    END IF;
  ELSE
    SELECT COALESCE(sum(amount_paise), 0) INTO v_done FROM br08_supplier_ap_postings
     WHERE supplier_invoice_ref_id = inv.id AND posting_kind = 'SUPPLIER_REFUND';
    IF v_done + NEW.amount_paise > inv.paid_paise THEN
      RAISE EXCEPTION 'BR08: supplier refund exceeds what was paid on the supplier invoice (paid %, already refunded %, requested %)',
        fmt_money_paise(inv.paid_paise, inv.currency_code), fmt_money_paise(v_done, inv.currency_code), fmt_money_paise(NEW.amount_paise, inv.currency_code);
    END IF;
  END IF;
  NEW.posted_at := now();
  RETURN NEW;
END $$;

-- br13_request_ap: from 032_br13_supplier_returns_ap.sql, messages only.
CREATE OR REPLACE FUNCTION br13_request_ap(p_company uuid, p_actor uuid, p_remedy uuid, p_invoice uuid, p_amount bigint, p_idem text)
RETURNS uuid LANGUAGE plpgsql AS $$
DECLARE m br13_remedies%ROWTYPE; c br13_cases%ROWTYPE; inv br08_supplier_invoice_refs%ROWTYPE; v_existing br13_ap_requests%ROWTYPE;
  v_kind text; v_price numeric; v_basis bigint; v_req bigint; v_inv_used bigint; v_block text; v_id uuid; v_po_line uuid;
BEGIN
  PERFORM br13_assert_role(p_company, p_actor, 'PURCHASE', 'request a supplier credit / refund');
  IF NULLIF(btrim(p_idem),'') IS NULL THEN RAISE EXCEPTION 'BR13: an AP request needs an Idempotency-Key'; END IF;
  SELECT * INTO v_existing FROM br13_ap_requests WHERE company_id = p_company AND idempotency_key = p_idem;
  IF FOUND THEN
    IF v_existing.remedy_id = p_remedy AND v_existing.supplier_invoice_ref_id = p_invoice AND v_existing.amount_paise = p_amount THEN
      RETURN v_existing.id;
    END IF;
    RAISE EXCEPTION 'BR13: Idempotency-Key already used for a different AP request';
  END IF;
  SELECT * INTO m FROM br13_remedies WHERE id = p_remedy AND company_id = p_company FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'BR13: remedy not found in this company'; END IF;
  SELECT c2.* INTO c FROM br13_cases c2 JOIN br13_case_lines cl ON cl.case_id = c2.id WHERE cl.id = m.case_line_id;
  IF c.status <> 'AUTHORISED' THEN RAISE EXCEPTION 'BR13: the supplier return case is %', c.status; END IF;
  v_kind := CASE m.remedy_kind WHEN 'VENDOR_CREDIT' THEN 'VENDOR_CREDIT' WHEN 'SUPPLIER_REFUND' THEN 'SUPPLIER_REFUND'
                               WHEN 'PARTIAL_SETTLEMENT' THEN 'VENDOR_CREDIT' END;
  IF v_kind IS NULL THEN RAISE EXCEPTION 'BR13: a % remedy has no AP action', m.remedy_kind; END IF;
  IF m.remedy_kind = 'PARTIAL_SETTLEMENT' AND m.settlement_approved_by_id IS NULL THEN
    RAISE EXCEPTION 'BR13: the partial settlement is not approved by the write-off authority';
  END IF;
  v_block := br13_supplier_master_blocker(c.id);
  IF v_block IS NOT NULL THEN RAISE EXCEPTION 'BR13: AP request blocked: %', v_block; END IF;
  IF NOT EXISTS (SELECT 1 FROM br13_formal_claims WHERE case_id = c.id) THEN
    RAISE EXCEPTION 'BR13: raise the formal supplier claim before requesting an AP action';
  END IF;
  SELECT * INTO inv FROM br08_supplier_invoice_refs WHERE id = p_invoice AND company_id = p_company FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'BR13: supplier invoice not found in this company'; END IF;
  IF inv.po_id <> c.po_id OR inv.supplier_id IS DISTINCT FROM c.supplier_id THEN
    RAISE EXCEPTION 'BR13: the supplier invoice is not the original invoice of this return (wrong PO / supplier)';
  END IF;
  IF p_amount IS NULL OR p_amount <= 0 THEN RAISE EXCEPTION 'BR13: AP amount must be greater than zero'; END IF;
  SELECT COALESCE(sum(amount_paise), 0) INTO v_req FROM br13_ap_requests WHERE remedy_id = p_remedy;
  IF v_req + p_amount > m.amount_paise THEN
    RAISE EXCEPTION 'BR13: AP amount exceeds the remedy amount (remedy %, already requested %, requested %)', fmt_money_paise(m.amount_paise, inv.currency_code), fmt_money_paise(v_req, inv.currency_code), fmt_money_paise(p_amount, inv.currency_code);
  END IF;
  SELECT l.po_line_id INTO v_po_line FROM br06_supplier_return_lines l JOIN br13_case_lines cl ON cl.br06_return_line_id = l.id
   WHERE cl.id = m.case_line_id;
  SELECT unit_price INTO v_price FROM br06_po_lines WHERE id = v_po_line;
  v_basis := round(m.qty * v_price * 100 * inv.total_paise / inv.taxable_paise);
  IF p_amount > v_basis THEN
    RAISE EXCEPTION 'BR13: AP amount % exceeds the line value % (qty % x PO rate % incl. invoice tax)', fmt_money_paise(p_amount, inv.currency_code),
      fmt_money_paise(v_basis, inv.currency_code), trim_scale(m.qty), fmt_money_rupees(v_price, inv.currency_code);
  END IF;
  SELECT COALESCE(sum(amount_paise), 0) INTO v_inv_used FROM br13_ap_requests
   WHERE supplier_invoice_ref_id = inv.id AND request_kind = v_kind;
  IF v_kind = 'VENDOR_CREDIT' AND v_inv_used + p_amount > inv.total_paise THEN
    RAISE EXCEPTION 'BR13: credit exceeds the supplier invoice (total %, already credited / requested %, requested %)',
      fmt_money_paise(inv.total_paise, inv.currency_code), fmt_money_paise(v_inv_used, inv.currency_code), fmt_money_paise(p_amount, inv.currency_code);
  END IF;
  IF v_kind = 'SUPPLIER_REFUND' AND v_inv_used + p_amount > inv.paid_paise THEN
    RAISE EXCEPTION 'BR13: refund exceeds what was paid on the supplier invoice (paid %, already requested %, requested %)',
      fmt_money_paise(inv.paid_paise, inv.currency_code), fmt_money_paise(v_inv_used, inv.currency_code), fmt_money_paise(p_amount, inv.currency_code);
  END IF;
  PERFORM br13_enter();
  INSERT INTO br13_ap_requests(company_id, case_id, remedy_id, request_kind, supplier_invoice_ref_id, supplier_id, amount_paise,
     currency_code, line_basis_paise, idempotency_key, requested_by_id)
  VALUES (p_company, c.id, p_remedy, v_kind, inv.id, c.supplier_id, p_amount, inv.currency_code, v_basis, p_idem, p_actor)
  RETURNING id INTO v_id;
  PERFORM br13_leave();
  RETURN v_id;
END $$;

-- br08_build_invoice: from 028_cash_bill_and_warranty_terms.sql, messages only.
CREATE OR REPLACE FUNCTION br08_build_invoice(p_company uuid, p_job_ids uuid[], p_credit_days integer, p_bill_kind text DEFAULT 'TAX_INVOICE')
RETURNS jsonb LANGUAGE plpgsql STABLE AS $$
DECLARE
  v_kind text;  -- [028]
  le legal_entities%ROWTYPE; c customers%ROWTYPE; v_pos_name text; v_sup_state_name text;
  v_customer uuid; v_job uuid; v_regime text; v_today date; v_credit integer;
  j record; q record; l record; rate br08_gst_rate_config%ROWTYPE;
  v_jobs jsonb := '[]'; v_lines jsonb := '[]'; v_refs jsonb := '[]';
  v_line_no integer := 0; v_taxable bigint; v_cg bigint; v_sg bigint; v_ig bigint;
  v_sub bigint := 0; v_cgt bigint := 0; v_sgt bigint := 0; v_igt bigint := 0; v_qsum numeric;
BEGIN
  IF p_job_ids IS NULL OR cardinality(p_job_ids) = 0 THEN RAISE EXCEPTION 'BR08: at least one job is required'; END IF;
  IF cardinality(p_job_ids) <> (SELECT count(DISTINCT x) FROM unnest(p_job_ids) x) THEN
    RAISE EXCEPTION 'BR08: duplicate job in invoice request';
  END IF;

  SELECT * INTO le FROM legal_entities WHERE id=p_company;
  IF le.doc_prefix IS NULL OR le.gstin IS NULL OR le.state_code IS NULL OR le.registered_address IS NULL
     OR le.bank_name IS NULL OR le.bank_account_no IS NULL OR le.bank_ifsc IS NULL THEN
    RAISE EXCEPTION 'BR08: company invoicing profile incomplete (prefix, GSTIN, state, address, bank name/account/IFSC required)';
  END IF;
  SELECT state_name INTO v_sup_state_name FROM gst_states WHERE state_code=le.state_code;

  FOREACH v_job IN ARRAY p_job_ids LOOP
    SELECT sj.id, sj.company_id, sj.job_number, sj.status, br08_job_customer(sj.id) AS customer_id,
           bj.batch_id, b.batch_status, dc.challan_number
      INTO j
      FROM service_jobs sj
      LEFT JOIN br08_dispatch_batch_jobs bj ON bj.job_id=sj.id
      LEFT JOIN br08_dispatch_batches b ON b.id=bj.batch_id
      LEFT JOIN br08_delivery_challans dc ON dc.batch_id=b.id
     WHERE sj.id=v_job;
    IF NOT FOUND OR j.company_id <> p_company THEN RAISE EXCEPTION 'BR08: job % not found in this company', v_job; END IF;
    IF v_customer IS NULL THEN v_customer := j.customer_id;
    ELSIF v_customer <> j.customer_id THEN RAISE EXCEPTION 'BR08: all jobs on an invoice must belong to one customer'; END IF;
    IF j.status = 'CANCELLED' THEN RAISE EXCEPTION 'BR08: job % is cancelled', j.job_number; END IF;
    IF EXISTS (SELECT 1 FROM br08_job_waivers WHERE job_id=v_job) THEN
      RAISE EXCEPTION 'BR08: job % was closed as no-charge (waiver) and cannot be invoiced', j.job_number;
    END IF;
    IF j.batch_id IS NULL OR j.batch_status <> 'DISPATCHED' THEN
      RAISE EXCEPTION 'BR08: a tax invoice is raised at-or-after dispatch -- job % is not in a dispatched batch', j.job_number;
    END IF;
    IF EXISTS (SELECT 1 FROM br08_invoice_jobs WHERE job_id=v_job AND is_live) THEN
      RAISE EXCEPTION 'BR08: job % is already on a live invoice', j.job_number;
    END IF;

    SELECT ja.id AS authorisation_id, ja.authorised_amount_pre_tax, a.order_id, r.id AS revision_id,
           r.freight_charge, r.inspection_fee_pre_tax, a2.assembly_status
      INTO q
      FROM br05_job_authorisations ja
      JOIN br05_order_job_allocations a ON a.id=ja.order_job_allocation_id
      JOIN br05_quote_revision_refs rr ON rr.id=a.accepted_quote_revision_id
      JOIN br04_customer_quote_revisions r ON r.id=rr.source_br04_quote_id
      CROSS JOIN LATERAL (SELECT asm.status AS assembly_status FROM service_jobs sj
                            JOIN inward_equipment_units u ON u.id=sj.unit_id
                            JOIN inward_equipment_groups g ON g.id=u.group_id
                            JOIN assemblies asm ON asm.id=g.assembly_id WHERE sj.id=v_job) a2
     WHERE ja.job_id=v_job AND ja.is_current AND ja.authorisation_status='AUTHORISED';
    IF NOT FOUND THEN RAISE EXCEPTION 'BR08: job % has no current AUTHORISED BR-05 authorisation', j.job_number; END IF;
    IF q.assembly_status <> 'APPROVED' THEN
      RAISE EXCEPTION 'BR08: invoice blocked until customer and assembly are both APPROVED (D6) -- assembly for job % is %',
        j.job_number, q.assembly_status;
    END IF;
    IF q.freight_charge <> 0 OR q.inspection_fee_pre_tax <> 0 THEN
      RAISE EXCEPTION 'BR08: job % quote has a revision-level freight/inspection fee -- quote total composition is pending client sign-off (CLAUDE.md s5); cannot invoice', j.job_number;
    END IF;
    SELECT COALESCE(sum(net_line_pre_tax),0) INTO v_qsum FROM br04_customer_quote_lines WHERE quote_revision_id=q.revision_id;
    IF v_qsum = 0 AND NOT EXISTS (SELECT 1 FROM br04_customer_quote_lines WHERE quote_revision_id=q.revision_id) THEN
      RAISE EXCEPTION 'BR08: job % authorised quote revision has no lines', j.job_number;
    END IF;
    IF v_qsum <> q.authorised_amount_pre_tax THEN
      RAISE EXCEPTION 'BR08: job % authorised amount (%) differs from the quote lines total (%) -- partial-acceptance invoicing is not defined',
        j.job_number, fmt_money_rupees(q.authorised_amount_pre_tax), fmt_money_rupees(v_qsum);
    END IF;

    v_jobs := v_jobs || jsonb_build_object('job_id', v_job, 'job_number', j.job_number, 'dispatch_batch_id', j.batch_id,
                 'challan_number', j.challan_number, 'job_authorisation_id', q.authorisation_id,
                 'br04_quote_revision_id', q.revision_id);
    v_refs := v_refs || COALESCE((SELECT jsonb_build_object('job_number', j.job_number, 'order_type', o.order_type,
                 'customer_order_ref', o.customer_order_ref, 'received_at', o.received_at,
                 'customer_email_sender', o.customer_email_sender)
                 FROM br05_customer_orders o WHERE o.id=q.order_id), '{}'::jsonb);

    FOR l IN SELECT * FROM br04_customer_quote_lines WHERE quote_revision_id=q.revision_id ORDER BY line_no LOOP
      SELECT * INTO rate FROM br08_gst_rate_config WHERE is_active AND quote_line_type=l.line_type;
      IF NOT FOUND THEN
        SELECT * INTO rate FROM br08_gst_rate_config WHERE is_active AND quote_line_type IS NULL;
      END IF;
      IF NOT FOUND THEN RAISE EXCEPTION 'BR08: no active GST rate config (default row missing)'; END IF;
      v_line_no := v_line_no + 1;
      v_taxable := round(l.net_line_pre_tax * 100)::bigint;
      v_lines := v_lines || jsonb_build_object(
        'line_no', v_line_no, 'job_id', v_job, 'source_quote_line_id', l.id, 'line_type', l.line_type,
        'description', l.line_description, 'hsn_sac', rate.hsn_sac, 'quantity', l.quantity, 'uom', l.uom,
        'unit_price', l.net_unit_price_pre_tax, 'taxable_paise', v_taxable,
        'cgst_rate', rate.cgst_rate, 'sgst_rate', rate.sgst_rate, 'igst_rate', rate.igst_rate);
    END LOOP;
  END LOOP;

  SELECT * INTO c FROM customers WHERE id=v_customer;
  IF c.status <> 'APPROVED' THEN
    RAISE EXCEPTION 'BR08: invoice blocked until customer and assembly are both APPROVED (D6) -- customer is %', c.status;
  END IF;
  v_kind := br08_resolve_bill_kind(p_bill_kind, c.gstin, c.state_code);  -- [028]
  SELECT state_name INTO v_pos_name FROM gst_states WHERE state_code=c.state_code;

  -- Place of supply = customer state. Same state as the issuing entity ->
  -- CGST+SGST; otherwise IGST. Never caller-supplied.
  v_regime := CASE WHEN v_kind = 'CASH_BILL' THEN NULL  -- [028] no GST on a cash bill: every tax column computes to 0
                   WHEN c.state_code = le.state_code THEN 'INTRA_STATE' ELSE 'INTER_STATE' END;

  -- Tax per line, rounded half-up to the paisa; header = sum of lines.
  SELECT jsonb_agg(x.line ORDER BY (x.line->>'line_no')::int) INTO v_lines FROM (
    SELECT e || jsonb_build_object(
             'cgst_rate', CASE WHEN v_regime='INTRA_STATE' THEN (e->>'cgst_rate')::numeric ELSE 0 END,
             'sgst_rate', CASE WHEN v_regime='INTRA_STATE' THEN (e->>'sgst_rate')::numeric ELSE 0 END,
             'igst_rate', CASE WHEN v_regime='INTER_STATE' THEN (e->>'igst_rate')::numeric ELSE 0 END,
             'cgst_paise', CASE WHEN v_regime='INTRA_STATE' THEN round((e->>'taxable_paise')::numeric * (e->>'cgst_rate')::numeric / 100)::bigint ELSE 0 END,
             'sgst_paise', CASE WHEN v_regime='INTRA_STATE' THEN round((e->>'taxable_paise')::numeric * (e->>'sgst_rate')::numeric / 100)::bigint ELSE 0 END,
             'igst_paise', CASE WHEN v_regime='INTER_STATE' THEN round((e->>'taxable_paise')::numeric * (e->>'igst_rate')::numeric / 100)::bigint ELSE 0 END
           ) AS line
      FROM jsonb_array_elements(v_lines) e) x;
  SELECT jsonb_agg(e || jsonb_build_object('line_total_paise',
           (e->>'taxable_paise')::bigint + (e->>'cgst_paise')::bigint + (e->>'sgst_paise')::bigint + (e->>'igst_paise')::bigint)
           ORDER BY (e->>'line_no')::int),
         sum((e->>'taxable_paise')::bigint), sum((e->>'cgst_paise')::bigint),
         sum((e->>'sgst_paise')::bigint), sum((e->>'igst_paise')::bigint)
    INTO v_lines, v_sub, v_cgt, v_sgt, v_igt
    FROM jsonb_array_elements(v_lines) e;

  v_today := br08_local_today(p_company);
  v_credit := COALESCE(p_credit_days, c.credit_days);
  IF v_credit < 0 THEN RAISE EXCEPTION 'BR08: credit days must be >= 0'; END IF;

  RETURN jsonb_build_object(
    'company_id', p_company, 'customer_id', c.id,
    'invoice_date', v_today, 'credit_days', v_credit, 'due_date', v_today + v_credit,
    'supplier', jsonb_build_object('legal_name', COALESCE(le.legal_name, le.name), 'gstin', le.gstin,
                  'state_code', le.state_code, 'state_name', v_sup_state_name, 'address', le.registered_address),
    'customer', jsonb_build_object('name', c.customer_name, 'gstin', c.gstin, 'state_code', c.state_code,
                  'state_name', v_pos_name, 'address', c.billing_address),
    'place_of_supply', CASE WHEN v_kind = 'CASH_BILL' THEN jsonb_build_object('state_code', NULL, 'state_name', NULL)
                           ELSE jsonb_build_object('state_code', c.state_code, 'state_name', v_pos_name) END,
    'bill_kind', v_kind, 'tax_regime', v_regime,
    'bank', jsonb_build_object('account_name', COALESCE(le.bank_account_name, le.legal_name, le.name), 'bank_name', le.bank_name,
              'account_no', le.bank_account_no, 'ifsc', le.bank_ifsc, 'branch', le.bank_branch),
    'customer_order_refs', v_refs, 'jobs', v_jobs, 'lines', v_lines,
    'sub_total_paise', v_sub, 'cgst_paise', v_cgt, 'sgst_paise', v_sgt, 'igst_paise', v_igt,
    'total_paise', v_sub + v_cgt + v_sgt + v_igt,
    'total_in_words', br08_amount_in_words(v_sub + v_cgt + v_sgt + v_igt));
END $$;
