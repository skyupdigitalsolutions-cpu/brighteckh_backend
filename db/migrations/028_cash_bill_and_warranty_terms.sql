-- =============================================================================
-- 028 -- Cash bill (non-GST) + per-assembly warranty terms. Client-confirmed (26 Nov 2026 answers):
--   * a customer with no GSTIN gets a CASH BILL / non-GST bill (no CGST / SGST / IGST breakup);
--   * warranty "varies by product" (default stays 3 months from POD where no term is set).
-- Additive. Functions marked [028] are copied verbatim from their current definition (013 / 015 / 018 / 026) with only the
-- marked lines changed (built by a script with exactly-once substitutions).
--
-- 1. CASH BILL. br08_invoices.bill_kind TAX_INVOICE (default, every existing row) | CASH_BILL. A cash bill is the SAME
--    br08_invoices row (Finance-only issue, immutability, receipts, allocations, credit notes, print all unchanged) with:
--    its own FY series CB/<PREFIX>/<seq>/<YY-YY> (br08_fy_counters doc_kind 'CB'); no customer GSTIN; no place of
--    supply / tax regime; every tax column 0, so total = taxable (pre-tax) value. Works for REPAIR and PRODUCT_SALES.
--    The build functions take p_bill_kind (NULL = automatic: no GSTIN -> CASH_BILL, else TAX_INVOICE; used by previews);
--    the issue functions default to TAX_INVOICE (unchanged), so a cash bill is always issued explicitly.
--    TAX_INVOICE still needs the customer GSTIN + state; CASH_BILL is refused for a customer that HAS a GSTIN.
-- 2. WARRANTY TERMS. assemblies.warranty_months (NULL = default 3). assemblies is the customer-equipment master every
--    BR-02 unit / Job points at, and both warranty checks are about a repaired job: br08_guard_credit_note
--    (WARRANTY_FAILURE window) and br09_apply_original_job (case warranty status) now read br08_job_warranty_months(job).
--    The term is read when the check runs (not snapshotted at dispatch).
-- =============================================================================

-- 1 ---------------------------------------------------------------------------
ALTER TABLE br08_invoices ADD COLUMN bill_kind varchar(12) NOT NULL DEFAULT 'TAX_INVOICE'
  CHECK (bill_kind IN ('TAX_INVOICE','CASH_BILL'));
ALTER TABLE br08_invoices
  ALTER COLUMN customer_gstin DROP NOT NULL,
  ALTER COLUMN customer_state_code DROP NOT NULL,
  ALTER COLUMN place_of_supply_state_code DROP NOT NULL,
  ALTER COLUMN place_of_supply_state_name DROP NOT NULL,
  ALTER COLUMN tax_regime DROP NOT NULL;
ALTER TABLE br08_invoices ADD CONSTRAINT br08_invoices_bill_kind_shape CHECK (
  (bill_kind = 'TAX_INVOICE' AND customer_gstin IS NOT NULL AND customer_state_code IS NOT NULL
     AND place_of_supply_state_code IS NOT NULL AND place_of_supply_state_name IS NOT NULL AND tax_regime IS NOT NULL)
  OR (bill_kind = 'CASH_BILL' AND customer_gstin IS NULL AND place_of_supply_state_code IS NULL AND tax_regime IS NULL
     AND cgst_paise = 0 AND sgst_paise = 0 AND igst_paise = 0));
-- each series numbers independently within a fiscal year
ALTER TABLE br08_invoices DROP CONSTRAINT br08_invoices_company_id_fiscal_year_invoice_seq_key;
ALTER TABLE br08_invoices ADD CONSTRAINT br08_invoices_company_kind_fy_seq_key UNIQUE (company_id, bill_kind, fiscal_year, invoice_seq);
ALTER TABLE br08_fy_counters DROP CONSTRAINT br08_fy_counters_doc_kind_check;
ALTER TABLE br08_fy_counters ADD CONSTRAINT br08_fy_counters_doc_kind_check CHECK (doc_kind IN ('INV','DC','CN','CB'));

-- p_kind NULL = automatic by the customer's GSTIN; an explicit kind is validated against it.
CREATE OR REPLACE FUNCTION br08_resolve_bill_kind(p_kind text, p_gstin text, p_state text)
RETURNS text LANGUAGE plpgsql IMMUTABLE AS $$
BEGIN
  IF p_kind IS NULL THEN RETURN CASE WHEN p_gstin IS NULL THEN 'CASH_BILL' ELSE 'TAX_INVOICE' END; END IF;
  IF p_kind NOT IN ('TAX_INVOICE','CASH_BILL') THEN RAISE EXCEPTION 'BR08: invalid bill kind %', p_kind; END IF;
  IF p_kind = 'TAX_INVOICE' AND (p_gstin IS NULL OR p_state IS NULL) THEN
    RAISE EXCEPTION 'BR08: customer has no GSTIN -- a tax invoice needs the customer GSTIN and state; issue a cash bill (non-GST) instead';
  END IF;
  IF p_kind = 'CASH_BILL' AND p_gstin IS NOT NULL THEN
    RAISE EXCEPTION 'BR08: customer has a GSTIN -- issue a tax invoice, not a cash bill';
  END IF;
  RETURN p_kind;
END $$;

CREATE OR REPLACE FUNCTION br08_next_doc_number(p_company uuid, p_kind varchar, p_date date,
  OUT seq bigint, OUT fiscal_year char(7), OUT doc_number varchar)
LANGUAGE plpgsql AS $$
DECLARE v_prefix varchar; v_short text; v_fy char(7);
BEGIN
  IF p_kind NOT IN ('INV','DC','CN','CB') THEN RAISE EXCEPTION 'BR08: invalid document kind %', p_kind; END IF;
  SELECT doc_prefix INTO v_prefix FROM legal_entities WHERE id=p_company AND is_active;
  IF v_prefix IS NULL THEN RAISE EXCEPTION 'BR08: company has no document prefix configured'; END IF;
  v_fy := br08_fiscal_year(p_date);
  INSERT INTO br08_fy_counters AS ctr (company_id,doc_kind,fiscal_year,last_value)
  VALUES (p_company,p_kind,v_fy,1)
  ON CONFLICT ON CONSTRAINT br08_fy_counters_pkey DO UPDATE
    SET last_value=ctr.last_value+1, changed_at=now()
  RETURNING ctr.last_value INTO seq;
  fiscal_year := v_fy;
  v_short := substr(v_fy,3,2) || '-' || substr(v_fy,6,2);
  doc_number := CASE p_kind
    WHEN 'INV' THEN v_prefix || '/' || seq || '/' || v_short
    WHEN 'DC'  THEN seq || '/' || v_prefix || '/NA/' || fiscal_year
    WHEN 'CB'  THEN 'CB/' || v_prefix || '/' || seq || '/' || v_short  -- [028] cash bill
    ELSE 'CN/' || v_prefix || '/' || seq || '/' || v_short END;
END $$;

CREATE OR REPLACE FUNCTION br08_guard_invoice()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE n record;
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NOT br08_has_role(NEW.company_id, NEW.issued_by_id, 'FINANCE') THEN
      RAISE EXCEPTION 'BR08: only Finance can issue a tax invoice or cash bill';
    END IF;
    IF NEW.invoice_status <> 'ISSUED' OR NEW.amount_paid_paise <> 0 OR NEW.cancelled_at IS NOT NULL THEN
      RAISE EXCEPTION 'BR08: an invoice starts ISSUED and unpaid';
    END IF;
    NEW.invoice_date := br08_local_today(NEW.company_id);
    NEW.due_date := NEW.invoice_date + NEW.credit_days;
    SELECT * INTO n FROM br08_next_doc_number(NEW.company_id, CASE WHEN NEW.bill_kind = 'CASH_BILL' THEN 'CB' ELSE 'INV' END, NEW.invoice_date) /* [028] */;
    NEW.invoice_seq := n.seq; NEW.fiscal_year := n.fiscal_year; NEW.invoice_number := n.doc_number;
    NEW.issued_at := now();
    RETURN NEW;
  END IF;
  -- UPDATE: everything frozen except payment/cancellation bookkeeping, which
  -- only the allocation / credit-note triggers (nested) may change.
  IF (to_jsonb(NEW) - ARRAY['amount_paid_paise','invoice_status','cancelled_at','cancelled_by_credit_note_id'])
     IS DISTINCT FROM (to_jsonb(OLD) - ARRAY['amount_paid_paise','invoice_status','cancelled_at','cancelled_by_credit_note_id']) THEN
    RAISE EXCEPTION 'BR08: an issued invoice is immutable -- corrections go through a credit note';
  END IF;
  IF pg_trigger_depth() < 2 THEN
    RAISE EXCEPTION 'BR08: invoice payment/cancellation state is maintained only by payment allocations and credit notes';
  END IF;
  IF OLD.invoice_status = 'CANCELLED' AND (NEW.cancelled_at IS DISTINCT FROM OLD.cancelled_at
       OR NEW.cancelled_by_credit_note_id IS DISTINCT FROM OLD.cancelled_by_credit_note_id
       OR NEW.invoice_status <> 'CANCELLED') THEN
    RAISE EXCEPTION 'BR08: a cancelled invoice stays cancelled';
  END IF;
  RETURN NEW;
END $$;

-- New signatures (added p_bill_kind): drop the old ones so 3/4/6-argument calls resolve to the new defaults.
DROP FUNCTION br08_build_invoice(uuid, uuid[], integer);
DROP FUNCTION br08_issue_invoice(uuid, uuid, uuid[], integer);
DROP FUNCTION br08_build_sales_invoice(uuid, uuid, jsonb, integer);
DROP FUNCTION br08_issue_sales_invoice(uuid, uuid, uuid, jsonb, integer, varchar);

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
        j.job_number, q.authorised_amount_pre_tax, v_qsum;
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

CREATE OR REPLACE FUNCTION br08_issue_invoice(p_company uuid, p_actor uuid, p_job_ids uuid[], p_credit_days integer, p_bill_kind text DEFAULT 'TAX_INVOICE')
RETURNS uuid LANGUAGE plpgsql AS $$
DECLARE d jsonb; v_id uuid; e jsonb;
BEGIN
  -- Serialise per job so two concurrent issues cannot both pass the live check.
  PERFORM 1 FROM service_jobs WHERE id = ANY(p_job_ids) ORDER BY id FOR UPDATE;
  d := br08_build_invoice(p_company, p_job_ids, p_credit_days, COALESCE(p_bill_kind, 'TAX_INVOICE'));  -- [028] issue is never automatic
  INSERT INTO br08_invoices
    (company_id,customer_id,invoice_number,invoice_seq,fiscal_year,invoice_date,credit_days,due_date,
     supplier_legal_name,supplier_gstin,supplier_state_code,supplier_state_name,supplier_address,
     customer_name,customer_gstin,customer_state_code,customer_address,
     place_of_supply_state_code,place_of_supply_state_name,tax_regime,
     sub_total_paise,cgst_paise,sgst_paise,igst_paise,total_paise,total_in_words,
     bank_snapshot,customer_order_refs,issued_by_id,bill_kind)
  VALUES (p_company, (d->>'customer_id')::uuid, 'pending', 0, '0000-00', CURRENT_DATE, (d->>'credit_days')::int,
     CURRENT_DATE + (d->>'credit_days')::int,
     d->'supplier'->>'legal_name', d->'supplier'->>'gstin', d->'supplier'->>'state_code', d->'supplier'->>'state_name',
     d->'supplier'->>'address',
     d->'customer'->>'name', d->'customer'->>'gstin', d->'customer'->>'state_code', d->'customer'->>'address',
     d->'place_of_supply'->>'state_code', d->'place_of_supply'->>'state_name', d->>'tax_regime',
     (d->>'sub_total_paise')::bigint, (d->>'cgst_paise')::bigint, (d->>'sgst_paise')::bigint,
     (d->>'igst_paise')::bigint, (d->>'total_paise')::bigint, d->>'total_in_words',
     d->'bank', d->'customer_order_refs', p_actor, d->>'bill_kind')
  RETURNING id INTO v_id;

  FOR e IN SELECT * FROM jsonb_array_elements(d->'jobs') LOOP
    INSERT INTO br08_invoice_jobs(company_id,invoice_id,job_id,dispatch_batch_id,job_authorisation_id,br04_quote_revision_id)
    VALUES (p_company, v_id, (e->>'job_id')::uuid, (e->>'dispatch_batch_id')::uuid,
            (e->>'job_authorisation_id')::uuid, (e->>'br04_quote_revision_id')::uuid);
  END LOOP;
  FOR e IN SELECT * FROM jsonb_array_elements(d->'lines') LOOP
    INSERT INTO br08_invoice_lines(invoice_id,line_no,job_id,source_quote_line_id,line_type,description,hsn_sac,
       quantity,uom,unit_price,taxable_paise,cgst_rate,sgst_rate,igst_rate,cgst_paise,sgst_paise,igst_paise,line_total_paise)
    VALUES (v_id, (e->>'line_no')::int, (e->>'job_id')::uuid, (e->>'source_quote_line_id')::uuid, e->>'line_type',
       e->>'description', e->>'hsn_sac', (e->>'quantity')::numeric, e->>'uom', (e->>'unit_price')::numeric,
       (e->>'taxable_paise')::bigint, (e->>'cgst_rate')::numeric, (e->>'sgst_rate')::numeric, (e->>'igst_rate')::numeric,
       (e->>'cgst_paise')::bigint, (e->>'sgst_paise')::bigint, (e->>'igst_paise')::bigint, (e->>'line_total_paise')::bigint);
  END LOOP;
  RETURN v_id;
END $$;

CREATE OR REPLACE FUNCTION br08_build_sales_invoice(p_company uuid, p_sales_order uuid, p_lines jsonb, p_credit_days integer, p_bill_kind text DEFAULT 'TAX_INVOICE')
RETURNS jsonb LANGUAGE plpgsql STABLE AS $$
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
    RAISE EXCEPTION 'BR08: CLIENT-UNCONFIRMED -- no active PRODUCT_SALE GST rate/HSN in br08_gst_rate_config (P-12); the repair SAC default is not used for goods';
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
END $$;

CREATE OR REPLACE FUNCTION br08_issue_sales_invoice(p_company uuid, p_actor uuid, p_sales_order uuid, p_lines jsonb,
                                                    p_credit_days integer, p_idem varchar,
                                                    p_bill_kind text DEFAULT 'TAX_INVOICE')
RETURNS uuid LANGUAGE plpgsql AS $$
DECLARE d jsonb; v_id uuid; e jsonb;
BEGIN
  IF NULLIF(btrim(p_idem),'') IS NULL THEN RAISE EXCEPTION 'BR08: Idempotency-Key required for a product-sales invoice'; END IF;
  SELECT invoice_id INTO v_id FROM br08_sales_invoice_sources WHERE company_id=p_company AND idempotency_key=p_idem;
  IF v_id IS NOT NULL THEN RETURN v_id; END IF;
  -- serialise per order so two concurrent issues cannot both pass the quantity check
  PERFORM 1 FROM br11_sales_orders WHERE id=p_sales_order FOR UPDATE;
  PERFORM 1 FROM br11_sales_order_lines WHERE sales_order_id=p_sales_order ORDER BY id FOR UPDATE;
  d := br08_build_sales_invoice(p_company, p_sales_order, p_lines, p_credit_days, COALESCE(p_bill_kind, 'TAX_INVOICE'));  -- [028]
  INSERT INTO br08_invoices
    (company_id,customer_id,invoice_number,invoice_seq,fiscal_year,invoice_date,credit_days,due_date,
     supplier_legal_name,supplier_gstin,supplier_state_code,supplier_state_name,supplier_address,
     customer_name,customer_gstin,customer_state_code,customer_address,
     place_of_supply_state_code,place_of_supply_state_name,tax_regime,
     sub_total_paise,cgst_paise,sgst_paise,igst_paise,total_paise,total_in_words,
     bank_snapshot,customer_order_refs,issued_by_id,invoice_type,bill_kind)
  VALUES (p_company, (d->>'customer_id')::uuid, 'pending', 0, '0000-00', CURRENT_DATE, (d->>'credit_days')::int,
     CURRENT_DATE + (d->>'credit_days')::int,
     d->'supplier'->>'legal_name', d->'supplier'->>'gstin', d->'supplier'->>'state_code', d->'supplier'->>'state_name',
     d->'supplier'->>'address',
     d->'customer'->>'name', d->'customer'->>'gstin', d->'customer'->>'state_code', d->'customer'->>'address',
     d->'place_of_supply'->>'state_code', d->'place_of_supply'->>'state_name', d->>'tax_regime',
     (d->>'sub_total_paise')::bigint, (d->>'cgst_paise')::bigint, (d->>'sgst_paise')::bigint,
     (d->>'igst_paise')::bigint, (d->>'total_paise')::bigint, d->>'total_in_words',
     d->'bank', d->'customer_order_refs', p_actor, 'PRODUCT_SALES', d->>'bill_kind')
  RETURNING id INTO v_id;
  INSERT INTO br08_sales_invoice_sources(company_id,invoice_id,sales_order_id,invoice_trigger_snapshot,idempotency_key)
  VALUES (p_company, v_id, p_sales_order, d->>'invoice_trigger', p_idem);
  FOR e IN SELECT * FROM jsonb_array_elements(d->'lines') LOOP
    INSERT INTO br08_invoice_sales_lines(company_id,invoice_id,line_no,sales_order_line_id,item_id,description,hsn_sac,
       quantity,uom,unit_price_paise,taxable_paise,cgst_rate,sgst_rate,igst_rate,cgst_paise,sgst_paise,igst_paise,line_total_paise)
    VALUES (p_company, v_id, (e->>'line_no')::int, (e->>'sales_order_line_id')::uuid, (e->>'item_id')::uuid,
       e->>'description', e->>'hsn_sac', (e->>'quantity')::numeric, e->>'uom', (e->>'unit_price_paise')::bigint,
       (e->>'taxable_paise')::bigint, (e->>'cgst_rate')::numeric, (e->>'sgst_rate')::numeric, (e->>'igst_rate')::numeric,
       (e->>'cgst_paise')::bigint, (e->>'sgst_paise')::bigint, (e->>'igst_paise')::bigint, (e->>'line_total_paise')::bigint);
  END LOOP;
  RETURN v_id;
END $$;

-- 2 ---------------------------------------------------------------------------
ALTER TABLE assemblies ADD COLUMN warranty_months integer CHECK (warranty_months BETWEEN 1 AND 120);
COMMENT ON COLUMN assemblies.warranty_months IS
  'Repair warranty term in months from proof of delivery (028). NULL = default 3 months (BR-08 client-confirmed rule).';

CREATE OR REPLACE FUNCTION br08_job_warranty_months(p_job uuid)
RETURNS integer LANGUAGE sql STABLE AS $$
  SELECT COALESCE((SELECT a.warranty_months
                     FROM service_jobs j
                     JOIN inward_equipment_units u ON u.id = j.unit_id
                     JOIN inward_equipment_groups g ON g.id = u.group_id
                     JOIN assemblies a ON a.id = g.assembly_id
                    WHERE j.id = p_job), 3);
$$;

CREATE OR REPLACE FUNCTION br08_guard_credit_note()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE inv br08_invoices%ROWTYPE; n record; v_pod date; v_months integer;
BEGIN
  IF NOT br08_has_role(NEW.company_id, NEW.issued_by_id, 'FINANCE') THEN
    RAISE EXCEPTION 'BR08: only Finance can raise a credit note';
  END IF;
  SELECT * INTO inv FROM br08_invoices WHERE id=NEW.invoice_id FOR UPDATE;
  IF NOT FOUND OR inv.company_id<>NEW.company_id THEN RAISE EXCEPTION 'BR08: invoice does not belong to this company'; END IF;
  IF inv.invoice_status = 'CANCELLED' THEN RAISE EXCEPTION 'BR08: invoice is already cancelled'; END IF;

  NEW.customer_id := inv.customer_id;
  NEW.sub_total_paise := inv.sub_total_paise; NEW.cgst_paise := inv.cgst_paise;
  NEW.sgst_paise := inv.sgst_paise; NEW.igst_paise := inv.igst_paise; NEW.total_paise := inv.total_paise;
  NEW.payments_reversed_paise := inv.amount_paid_paise;
  NEW.credit_note_date := br08_local_today(NEW.company_id);
  NEW.issued_at := now();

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
    v_months := br08_job_warranty_months(NEW.failed_job_id);  -- [028] per-assembly term, else 3 months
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

  SELECT * INTO n FROM br08_next_doc_number(NEW.company_id, 'CN', NEW.credit_note_date);
  NEW.credit_note_seq := n.seq; NEW.fiscal_year := n.fiscal_year; NEW.credit_note_number := n.doc_number;
  RETURN NEW;
END $$;

CREATE OR REPLACE FUNCTION br09_apply_original_job(c br09_support_cases)
RETURNS br09_support_cases LANGUAGE plpgsql STABLE AS $$
DECLARE v_pod date; v_registered date;
BEGIN
  IF br08_job_customer(c.original_job_id) IS DISTINCT FROM c.customer_id THEN
    RAISE EXCEPTION 'BR09: original job belongs to a different customer than the case';
  END IF;
  IF EXISTS (SELECT 1 FROM job_repeat_links WHERE job_id=c.original_job_id) THEN
    RAISE EXCEPTION 'BR09: match the ORIGINAL job of the chain, not a repeat job';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM br08_dispatch_batch_jobs bj JOIN br08_dispatch_batches b ON b.id=bj.batch_id
                  WHERE bj.job_id=c.original_job_id AND b.batch_status='DISPATCHED') THEN
    RAISE EXCEPTION 'BR09: original job was never dispatched (BR-08) -- an after-sales case needs a delivered job';
  END IF;
  -- Original invoice: the live one, else the most recent (e.g. cancelled by a credit note).
  SELECT ij.invoice_id INTO c.original_invoice_id
    FROM br08_invoice_jobs ij JOIN br08_invoices i ON i.id=ij.invoice_id
   WHERE ij.job_id=c.original_job_id ORDER BY ij.is_live DESC, i.issued_at DESC LIMIT 1;
  SELECT p.delivered_on INTO v_pod
    FROM br08_dispatch_batch_jobs bj JOIN br08_delivery_acknowledgements p ON p.batch_id=bj.batch_id
   WHERE bj.job_id=c.original_job_id;
  v_registered := (c.registered_at AT TIME ZONE br08_company_tz(c.company_id))::date;
  c.original_pod_date := v_pod;
  c.warranty_end_date := (v_pod + make_interval(months => br08_job_warranty_months(c.original_job_id)))::date;  -- [028]
  c.warranty_status := CASE WHEN v_pod IS NULL THEN 'UNKNOWN'
                            WHEN v_registered <= c.warranty_end_date THEN 'IN_WARRANTY' ELSE 'OUT_OF_WARRANTY' END;
  RETURN c;
END $$;
