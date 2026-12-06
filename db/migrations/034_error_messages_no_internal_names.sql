-- =============================================================================
-- 034 -- Error messages: no internal table / function names in text users see.
--
-- Message text only: no column, rule, check or calculation changes. A scan of every RAISE EXCEPTION in the live function
-- catalogue (808 messages) found 3 that named an internal table or function; the API passes these to the UI. Each function
-- is re-created from its LATEST live definition (pg_get_functiondef) with only that string changed:
--   br09_assert_authority: '(set br09_authority_config)' -> '(a System Admin must assign the approver role for this decision)'
--   br08_build_sales_invoice: 'no active PRODUCT_SALE GST rate/HSN in br08_gst_rate_config (P-12)' -> 'no active PRODUCT_SALE GST rate / HSN is configured (P-12)'
--   br08_guard_credit_note: 'are issued only through br08_issue_sales_return_credit_note' -> 'are issued only from a customer-return (RMA) credit request'
-- =============================================================================

CREATE OR REPLACE FUNCTION public.br09_assert_authority(p_company uuid, p_kind text, p_employee uuid)
 RETURNS character varying
 LANGUAGE plpgsql
 STABLE
AS $function$
DECLARE v_role varchar;
BEGIN
  SELECT approver_role_code INTO v_role FROM br09_authority_config WHERE company_id=p_company AND decision_kind=p_kind;
  IF v_role IS NULL THEN
    RAISE EXCEPTION 'BR09: CLIENT-UNCONFIRMED -- no % approver role is configured for this company (a System Admin must assign the approver role for this decision)', p_kind;
  END IF;
  IF NOT br08_has_role(p_company, p_employee, v_role) THEN
    RAISE EXCEPTION 'BR09: % requires the configured approver role %', p_kind, v_role;
  END IF;
  RETURN v_role;
END $function$;

CREATE OR REPLACE FUNCTION public.br08_build_sales_invoice(p_company uuid, p_sales_order uuid, p_lines jsonb, p_credit_days integer, p_bill_kind text DEFAULT 'TAX_INVOICE'::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE
AS $function$
DECLARE
  v_kind text;  -- [028]
  le legal_entities%ROWTYPE; c customers%ROWTYPE; so br11_sales_orders%ROWTYPE; rate br08_gst_rate_config%ROWTYPE;
  v_trigger text; v_pos_name text; v_sup_state_name text; v_regime text; v_today date; v_credit integer;
  ol record; v_req jsonb; v_qty numeric; v_ceiling numeric; v_done numeric; v_hsn text;
  v_lines jsonb := '[]'; v_refs jsonb; v_line_no integer := 0; v_taxable bigint;
  v_sub bigint; v_cgt bigint; v_sgt bigint; v_igt bigint;
BEGIN
  SELECT * INTO le FROM legal_entities WHERE id=p_company;
  IF le.doc_prefix IS NULL OR le.gstin IS NULL OR le.state_code IS NULL OR le.registered_address IS NULL
     OR le.bank_name IS NULL OR le.bank_account_no IS NULL OR le.bank_ifsc IS NULL THEN
    RAISE EXCEPTION 'BR08: company invoicing profile incomplete (prefix, GSTIN, state, address, bank name/account/IFSC required)';
  END IF;
  SELECT state_name INTO v_sup_state_name FROM gst_states WHERE state_code=le.state_code;

  SELECT * INTO so FROM br11_sales_orders WHERE id=p_sales_order AND company_id=p_company;
  IF NOT FOUND THEN RAISE EXCEPTION 'BR08: Sales Order not found in this company'; END IF;
  IF so.status NOT IN ('VERIFIED','PART_DELIVERED','DELIVERED') THEN
    RAISE EXCEPTION 'BR08: a product-sales invoice needs a verified, open Sales Order (order is %)', so.status;
  END IF;

  SELECT invoice_trigger INTO v_trigger FROM br11_company_policies WHERE company_id=p_company;
  IF v_trigger IS NULL THEN
    RAISE EXCEPTION 'BR08: CLIENT-UNCONFIRMED -- product-sales invoice trigger (11C-07) is not configured for this company';
  END IF;
  IF v_trigger = 'MILESTONE' THEN
    RAISE EXCEPTION 'BR08: MILESTONE invoicing has no milestone schedule (11C-07) -- not modelled';
  END IF;
  SELECT * INTO rate FROM br08_gst_rate_config WHERE is_active AND quote_line_type='PRODUCT_SALE';
  IF NOT FOUND THEN
    RAISE EXCEPTION 'BR08: CLIENT-UNCONFIRMED -- no active PRODUCT_SALE GST rate / HSN is configured (P-12); the repair SAC default is not used for goods';
  END IF;

  SELECT * INTO c FROM customers WHERE id=so.customer_id;
  IF c.status <> 'APPROVED' THEN
    RAISE EXCEPTION 'BR08: invoice blocked until the customer is APPROVED (D6) -- customer is %', c.status;
  END IF;
  v_kind := br08_resolve_bill_kind(p_bill_kind, c.gstin, c.state_code);  -- [028]
  SELECT state_name INTO v_pos_name FROM gst_states WHERE state_code=c.state_code;
  v_regime := CASE WHEN v_kind = 'CASH_BILL' THEN NULL  -- [028] no GST on a cash bill: every tax column computes to 0
                   WHEN c.state_code = le.state_code THEN 'INTRA_STATE' ELSE 'INTER_STATE' END;

  IF p_lines IS NOT NULL AND (jsonb_typeof(p_lines) <> 'array' OR jsonb_array_length(p_lines) = 0) THEN
    RAISE EXCEPTION 'BR08: lines must be a non-empty array (or omitted)';
  END IF;
  IF p_lines IS NOT NULL AND jsonb_array_length(p_lines) <> (SELECT count(DISTINCT e->>'sales_order_line_id') FROM jsonb_array_elements(p_lines) e) THEN
    RAISE EXCEPTION 'BR08: duplicate Sales Order line in invoice request';
  END IF;
  IF p_lines IS NOT NULL AND EXISTS (
       SELECT 1 FROM jsonb_array_elements(p_lines) e
        WHERE NOT EXISTS (SELECT 1 FROM br11_sales_order_lines l WHERE l.sales_order_id=so.id AND l.id::text = e->>'sales_order_line_id')) THEN
    RAISE EXCEPTION 'BR08: a requested line is not on this Sales Order';
  END IF;

  FOR ol IN SELECT l.*, i.status AS item_status, i.hsn_tax FROM br11_sales_order_lines l JOIN fdn_item_master i ON i.id=l.item_id
             WHERE l.sales_order_id=so.id AND l.line_status<>'CANCELLED' ORDER BY l.line_no LOOP
    v_ceiling := br11_line_invoiceable_qty(ol.id);
    v_done := br11_line_invoiced_qty(ol.id);
    IF p_lines IS NULL THEN
      v_qty := v_ceiling - v_done;
      IF v_qty <= 0 THEN CONTINUE; END IF;
    ELSE
      v_req := NULL;
      SELECT e INTO v_req FROM jsonb_array_elements(p_lines) e WHERE e->>'sales_order_line_id' = ol.id::text;
      IF v_req IS NULL THEN CONTINUE; END IF;
      v_qty := (v_req->>'quantity')::numeric;
      IF v_qty IS NULL OR v_qty <= 0 THEN RAISE EXCEPTION 'BR08: line % quantity must be > 0', ol.line_no; END IF;
      IF v_done + v_qty > v_ceiling THEN
        RAISE EXCEPTION 'BR08: line % invoice quantity (% already + %) exceeds the invoiceable quantity % under the % trigger',
          ol.line_no, v_done, v_qty, v_ceiling, v_trigger;
      END IF;
    END IF;
    IF ol.item_status NOT IN ('APPROVED','ACTIVE') THEN
      RAISE EXCEPTION 'BR08: invoice blocked -- item on line % is % in the Item Master', ol.line_no, ol.item_status;
    END IF;
    v_hsn := CASE WHEN ol.hsn_tax ~ '^[0-9]{4,8}$' THEN ol.hsn_tax ELSE rate.hsn_sac END;
    -- [026] product HSN is per item: no valid item HSN and no rate-level HSN = refused
    IF v_hsn IS NULL THEN
      RAISE EXCEPTION 'BR08: invoice blocked -- item on line % has no valid HSN code in the Item Master (hsn_tax); product HSN is per item', ol.line_no;
    END IF;
    v_line_no := v_line_no + 1;
    v_taxable := round(v_qty * ol.unit_price_paise)::bigint;
    v_lines := v_lines || jsonb_build_object(
      'line_no', v_line_no, 'sales_order_line_id', ol.id, 'item_id', ol.item_id, 'description', ol.description_snapshot,
      'hsn_sac', v_hsn, 'quantity', v_qty, 'uom', ol.uom, 'unit_price_paise', ol.unit_price_paise, 'taxable_paise', v_taxable,
      'cgst_rate', CASE WHEN v_regime='INTRA_STATE' THEN rate.cgst_rate ELSE 0 END,
      'sgst_rate', CASE WHEN v_regime='INTRA_STATE' THEN rate.sgst_rate ELSE 0 END,
      'igst_rate', CASE WHEN v_regime='INTER_STATE' THEN rate.igst_rate ELSE 0 END,
      'cgst_paise', CASE WHEN v_regime='INTRA_STATE' THEN round(v_taxable::numeric * rate.cgst_rate / 100)::bigint ELSE 0 END,
      'sgst_paise', CASE WHEN v_regime='INTRA_STATE' THEN round(v_taxable::numeric * rate.sgst_rate / 100)::bigint ELSE 0 END,
      'igst_paise', CASE WHEN v_regime='INTER_STATE' THEN round(v_taxable::numeric * rate.igst_rate / 100)::bigint ELSE 0 END);
  END LOOP;
  IF v_line_no = 0 THEN
    RAISE EXCEPTION 'BR08: nothing to invoice on this Sales Order under the % trigger', v_trigger;
  END IF;

  SELECT jsonb_agg(e || jsonb_build_object('line_total_paise',
           (e->>'taxable_paise')::bigint + (e->>'cgst_paise')::bigint + (e->>'sgst_paise')::bigint + (e->>'igst_paise')::bigint)
           ORDER BY (e->>'line_no')::int),
         sum((e->>'taxable_paise')::bigint), sum((e->>'cgst_paise')::bigint),
         sum((e->>'sgst_paise')::bigint), sum((e->>'igst_paise')::bigint)
    INTO v_lines, v_sub, v_cgt, v_sgt, v_igt
    FROM jsonb_array_elements(v_lines) e;

  SELECT COALESCE(jsonb_agg(jsonb_build_object('sales_order_number', so.sales_order_number, 'order_type', a.source_kind,
           'customer_order_ref', a.source_reference, 'received_at', a.received_at, 'customer_email_sender', a.customer_email_sender)), '[]')
    INTO v_refs FROM br11_order_authorisation_events a WHERE a.sales_order_id=so.id AND a.verified_status='VERIFIED';

  v_today := br08_local_today(p_company);
  v_credit := COALESCE(p_credit_days, c.credit_days);
  IF v_credit < 0 THEN RAISE EXCEPTION 'BR08: credit days must be >= 0'; END IF;

  RETURN jsonb_build_object(
    'invoice_type', 'PRODUCT_SALES', 'invoice_trigger', v_trigger,
    'company_id', p_company, 'customer_id', c.id, 'sales_order_id', so.id, 'sales_order_number', so.sales_order_number,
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
    'customer_order_refs', v_refs, 'lines', v_lines,
    'sub_total_paise', v_sub, 'cgst_paise', v_cgt, 'sgst_paise', v_sgt, 'igst_paise', v_igt,
    'total_paise', v_sub + v_cgt + v_sgt + v_igt,
    'total_in_words', br08_amount_in_words(v_sub + v_cgt + v_sgt + v_igt));
END $function$;

CREATE OR REPLACE FUNCTION public.br08_guard_credit_note()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
DECLARE inv br08_invoices%ROWTYPE; n record; v_pod date; v_months integer;
BEGIN
  IF NOT br08_has_role(NEW.company_id, NEW.issued_by_id, 'FINANCE') THEN
    RAISE EXCEPTION 'BR08: only Finance can raise a credit note';
  END IF;
  SELECT * INTO inv FROM br08_invoices WHERE id=NEW.invoice_id FOR UPDATE;
  IF NOT FOUND OR inv.company_id<>NEW.company_id THEN RAISE EXCEPTION 'BR08: invoice does not belong to this company'; END IF;
  IF inv.invoice_status = 'CANCELLED' THEN RAISE EXCEPTION 'BR08: invoice is already cancelled'; END IF;

  NEW.customer_id := inv.customer_id;
  NEW.credit_note_date := br08_local_today(NEW.company_id);
  NEW.issued_at := now();

  IF NEW.reason_code = 'SALES_RETURN' THEN  -- [029] partial, line-based; totals checked against the lines at commit
    IF inv.invoice_type <> 'PRODUCT_SALES' THEN
      RAISE EXCEPTION 'BR08: a SALES_RETURN credit note credits a PRODUCT_SALES invoice';
    END IF;
    IF COALESCE(current_setting('br12.ctx', true), '') <> 'on' THEN
      RAISE EXCEPTION 'BR08: SALES_RETURN credit notes are issued only from a customer-return (RMA) credit request';
    END IF;
    NEW.payments_reversed_paise := 0;
    NEW.failed_job_id := NULL; NEW.warranty_start_date := NULL; NEW.warranty_end_date := NULL;
    NEW.warranty_return_job_id := NULL;
  ELSE
    NEW.sub_total_paise := inv.sub_total_paise; NEW.cgst_paise := inv.cgst_paise;
    NEW.sgst_paise := inv.sgst_paise; NEW.igst_paise := inv.igst_paise; NEW.total_paise := inv.total_paise;
    NEW.payments_reversed_paise := inv.amount_paid_paise;

    IF NEW.reason_code = 'WARRANTY_FAILURE' THEN
      IF NOT EXISTS (SELECT 1 FROM br08_invoice_jobs WHERE invoice_id=inv.id AND job_id=NEW.failed_job_id AND is_live) THEN
        RAISE EXCEPTION 'BR08: the failed job is not on this invoice';
      END IF;
      SELECT p.delivered_on INTO v_pod
        FROM br08_invoice_jobs ij JOIN br08_delivery_acknowledgements p ON p.batch_id=ij.dispatch_batch_id
       WHERE ij.invoice_id=inv.id AND ij.job_id=NEW.failed_job_id;
      IF v_pod IS NULL THEN
        RAISE EXCEPTION 'BR08: no proof of delivery recorded for the failed job -- the warranty has not started';
      END IF;
      NEW.warranty_start_date := v_pod;
      v_months := br08_job_warranty_months(NEW.failed_job_id);
      NEW.warranty_end_date := (v_pod + make_interval(months => v_months))::date;
      IF NEW.credit_note_date > NEW.warranty_end_date THEN
        RAISE EXCEPTION 'BR08: outside the %-month warranty (delivered %, warranty ended %)', v_months, v_pod, NEW.warranty_end_date;
      END IF;
      IF NEW.warranty_return_job_id IS NOT NULL AND NOT EXISTS (
           SELECT 1 FROM job_repeat_links l JOIN service_jobs sj ON sj.id=l.job_id
            WHERE l.job_id=NEW.warranty_return_job_id AND sj.company_id=NEW.company_id
              AND (l.original_job_id=NEW.failed_job_id OR l.previous_job_id=NEW.failed_job_id)) THEN
        RAISE EXCEPTION 'BR08: warranty return job is not a BR-02 repeat of the failed job';
      END IF;
    ELSE
      NEW.failed_job_id := NULL; NEW.warranty_start_date := NULL; NEW.warranty_end_date := NULL;
      NEW.warranty_return_job_id := NULL;
    END IF;
  END IF;

  SELECT * INTO n FROM br08_next_doc_number(NEW.company_id, 'CN', NEW.credit_note_date);
  NEW.credit_note_seq := n.seq; NEW.fiscal_year := n.fiscal_year; NEW.credit_note_number := n.doc_number;
  RETURN NEW;
END $function$;

