-- 061: SERVICE / REPAIR SAC is fixed at 998732 (client feedback, 31 Dec 2026).
--
-- Rule: every repair invoice line carries SAC 998732, set automatically. No field, no prompt, never a blocker.
-- Product-sale invoices are unchanged: HSN per item (fdn_item_master.hsn_tax) with the PRODUCT_SALE row as fallback.
--
-- 1. br08_build_invoice re-created from its latest definition (033) with 'hsn_sac' = '998732' on every repair line.
--    The active rate row for the line type (else the default row) still gives the GST RATE; only the code is fixed.
-- 2. br08_gst_rate_config: a service row (anything but PRODUCT_SALE) may only carry 998732. Active rows that held another
--    code are aligned (they no longer decided the code anyway). NOT VALID: historical inactive rows are left as they were.
-- Additive: no table, no column; issued invoices keep their stored hsn_sac.

UPDATE br08_gst_rate_config SET hsn_sac = '998732'
 WHERE is_active AND quote_line_type IS DISTINCT FROM 'PRODUCT_SALE' AND hsn_sac IS DISTINCT FROM '998732';

ALTER TABLE br08_gst_rate_config ADD CONSTRAINT br08_gst_rate_service_sac_fixed
  CHECK (quote_line_type = 'PRODUCT_SALE' OR hsn_sac = '998732') NOT VALID;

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
        'description', l.line_description, 'hsn_sac', '998732', 'quantity', l.quantity, 'uom', l.uom,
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

