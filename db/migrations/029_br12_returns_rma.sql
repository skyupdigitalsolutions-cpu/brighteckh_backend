-- =============================================================================
-- 029 -- BR-12 customer returns / RMA for BR-11 PRODUCT SALES (12A request -> RMA, 12B receipt -> inspection ->
-- disposition, 12C resolution -> replacement / credit / refund -> closure) + the BR-08 refund / sales-return credit
-- adapter + the BR-11 replacement-outward adapter.
--
-- Source: BR-12 Rev01 client review package (3 SOPs, decision register 12A-01..12C-10 + D01..D11, adapter proposals,
-- 24 Nov 2026, "CLIENT REVIEW / NOT APPROVED"). The package's fresh-staging SQL is NOT applied: it targets a baseline
-- schema we do not have (br08_invoice_drafts / br08_invoice_accounting_posts / br08_credit_note_drafts, its own counters
-- and audit table). Mapping to THIS schema:
--   package                                   -> here
--   br12_company_rma_counters / receipt ctr   -> company_number_counters kinds RMA / RREC (+ ROUT for replacements)
--   br12_audit_events                          -> activity_audit_log (written by the API, as every module)
--   br12_return_policy_assessments            -> policy columns on br12_return_cases (window, last POD, outcome)
--   br12_inventory_posting_requests           -> br12_inventory_postings (request + fdn journal id = acknowledgement)
--   br12_credit_note_requests -> BR-08 drafts -> br12_credit_requests -> br08_credit_notes reason SALES_RETURN (new, partial)
--   br08_customer_refund_posts                -> br08_customer_refunds (BR-08 owned)
--   br11_return_replacement_outward_sources   -> br11_replacement_outwards (BR-11 owned, own ROUT number)
--   br12_case_closure_reviews                 -> br12_closure_blocker() + closed_* columns (same as BR-09)
-- Ownership: BR-12 owns requests / decisions / evidence only. Stock moves ONLY through fdn_post_movement / fdn_reserve
-- (BR-12 stores the journal id it got back); credit notes and refunds are BR-08 rows; replacement shipments are BR-11 rows.
-- BR-12 never creates a BR-02 JIN / Job ID (a genuine repair is LINKED to a job created by the normal BR-02 inward).
-- Every BR-12 / adapter row is written through the functions below (br12.ctx guard): direct DML is refused.
--
-- CLIENT-UNCONFIRMED (hook built, unconfigured = BLOCKED, never defaulted):
--   * RMA authoriser       = company_policy_config.customer_return_authority_role (026; loaded value SALES)
--   * return window        = company_policy_config.customer_return_window_days (15 loaded); exclusions / per-customer
--                            terms are not modelled (12A-03, D01)
--   * advance replacement  = br09_authority_config REPLACEMENT_APPROVAL (028; loaded value SALES)
--   * cross-company custody= company_policy_config.cross_company_custody_authority_role (NEW, unseeded -> blocked, 12B-09/D03)
--   * SLA                  = not activated (12C-10 / D05): reads return PENDING_CONFIG
-- =============================================================================

-- 0 ---------------------------------------------------------------- config, numbering, write guard
ALTER TABLE company_policy_config ADD COLUMN cross_company_custody_authority_role varchar(40)
  CHECK (cross_company_custody_authority_role IN
    ('PURCHASE','ENGINEER','SALES','STORES_QUALITY','EXTERNAL_COORD','FINANCE','MANAGEMENT','SYSTEM_ADMIN'));

ALTER TABLE company_number_counters DROP CONSTRAINT company_number_counters_number_kind_check;
ALTER TABLE company_number_counters ADD CONSTRAINT company_number_counters_number_kind_check
  CHECK (number_kind IN ('JIN','JOB','MR','QT','PO','GRN','ASC','SE','SQ','SO','SOUT','RMA','RREC','ROUT'));

CREATE OR REPLACE FUNCTION br12_next_number(p_company uuid, p_kind varchar)
RETURNS varchar LANGUAGE plpgsql AS $$
DECLARE v_code varchar(3); v_seq bigint;
BEGIN
  IF p_kind NOT IN ('RMA','RREC','ROUT') THEN RAISE EXCEPTION 'BR12: invalid document kind %', p_kind; END IF;
  SELECT entity_code INTO v_code FROM legal_entities WHERE id=p_company AND is_active;
  IF v_code IS NULL THEN RAISE EXCEPTION 'Company missing or inactive'; END IF;
  INSERT INTO company_number_counters(company_id,number_kind,last_value) VALUES (p_company,p_kind,1)
  ON CONFLICT (company_id,number_kind) DO UPDATE SET last_value=company_number_counters.last_value+1, changed_at=now()
  RETURNING last_value INTO v_seq;
  RETURN p_kind||'-'||v_code||'-'||lpad(v_seq::text,6,'0');
END $$;

-- Transaction-local write context: the functions below switch it on around their own DML.
CREATE OR REPLACE FUNCTION br12_enter() RETURNS void LANGUAGE sql AS $$ SELECT set_config('br12.ctx','on',true); $$;
CREATE OR REPLACE FUNCTION br12_leave() RETURNS void LANGUAGE sql AS $$ SELECT set_config('br12.ctx','',true); $$;
CREATE OR REPLACE FUNCTION br12_guard_direct()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF COALESCE(current_setting('br12.ctx', true), '') <> 'on' THEN
    RAISE EXCEPTION 'BR12: % rows are written only through the BR-12 / adapter functions (API)', TG_TABLE_NAME;
  END IF;
  RETURN COALESCE(NEW, OLD);
END $$;

-- Configured authority roles (CLIENT-UNCONFIRMED; NULL = blocked).
CREATE OR REPLACE FUNCTION br12_configured_role(p_company uuid, p_kind text)
RETURNS text LANGUAGE sql STABLE AS $$
  SELECT CASE p_kind
    WHEN 'RMA' THEN (SELECT customer_return_authority_role FROM company_policy_config WHERE company_id=p_company)
    WHEN 'CUSTODY' THEN (SELECT cross_company_custody_authority_role FROM company_policy_config WHERE company_id=p_company)
    WHEN 'ADVANCE_REPLACEMENT' THEN (SELECT approver_role_code FROM br09_authority_config
                                      WHERE company_id=p_company AND decision_kind='REPLACEMENT_APPROVAL')
  END;
$$;
CREATE OR REPLACE FUNCTION br12_assert_configured_role(p_company uuid, p_kind text, p_actor uuid, p_label text)
RETURNS text LANGUAGE plpgsql STABLE AS $$
DECLARE v_role text := br12_configured_role(p_company, p_kind);
BEGIN
  IF v_role IS NULL THEN
    RAISE EXCEPTION 'BR12: CLIENT-UNCONFIRMED -- no % role is configured for this company', p_label;
  END IF;
  IF NOT br08_has_role(p_company, p_actor, v_role) THEN
    RAISE EXCEPTION 'BR12: % requires the configured role % (active employee of this company)', p_label, v_role;
  END IF;
  RETURN v_role;
END $$;
CREATE OR REPLACE FUNCTION br12_assert_role(p_company uuid, p_actor uuid, p_role text, p_what text)
RETURNS void LANGUAGE plpgsql STABLE AS $$
BEGIN
  IF NOT br08_has_role(p_company, p_actor, p_role) THEN
    RAISE EXCEPTION 'BR12: only an active % employee of this company can %', p_role, p_what;
  END IF;
END $$;

-- 1 ---------------------------------------------------------------- 12A cases + lines + decisions
CREATE TABLE br12_return_cases (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES legal_entities(id),
  rma_number varchar(30) UNIQUE,
  customer_id uuid NOT NULL,
  sales_order_id uuid NOT NULL,
  case_type varchar(20) NOT NULL CHECK (case_type IN
    ('CUSTOMER_RETURN','WRONG_SUPPLY','DAMAGED_DELIVERY','DEFECTIVE','DELIVERY_REFUSAL','OTHER')),
  source_channel varchar(10) NOT NULL CHECK (source_channel IN ('EMAIL','WHATSAPP','PHONE','WEB','WALK_IN','OTHER')),
  source_evidence_uri text,
  complaint_summary text NOT NULL CHECK (NULLIF(btrim(complaint_summary),'') IS NOT NULL),
  status varchar(12) NOT NULL DEFAULT 'REGISTERED'
    CHECK (status IN ('REGISTERED','ON_HOLD','AUTHORISED','REJECTED','CANCELLED','CLOSED')),
  registered_by_id uuid NOT NULL,
  registered_at timestamptz NOT NULL DEFAULT now(),
  decided_by_id uuid, decided_at timestamptz, decision_reason text, approver_role_code varchar(40),
  return_window_days integer, last_delivered_at timestamptz, policy_outcome varchar(10)
    CHECK (policy_outcome IN ('ELIGIBLE')),
  freight_payer varchar(10) CHECK (freight_payer IN ('CUSTOMER','COMPANY')),
  closed_by_id uuid, closed_at timestamptz, closure_reason text,
  UNIQUE (company_id, id),
  FOREIGN KEY (company_id, customer_id) REFERENCES customers(company_id, id),
  FOREIGN KEY (company_id, sales_order_id) REFERENCES br11_sales_orders(company_id, id),
  FOREIGN KEY (company_id, registered_by_id) REFERENCES employees(company_id, id),
  FOREIGN KEY (company_id, decided_by_id) REFERENCES employees(company_id, id),
  FOREIGN KEY (company_id, closed_by_id) REFERENCES employees(company_id, id),
  CHECK (status NOT IN ('AUTHORISED','CLOSED') OR status = 'CLOSED' AND rma_number IS NULL
         OR (rma_number IS NOT NULL AND policy_outcome = 'ELIGIBLE' AND decided_by_id IS NOT NULL)),
  CHECK (status <> 'CLOSED' OR (closed_by_id IS NOT NULL AND closed_at IS NOT NULL AND NULLIF(btrim(closure_reason),'') IS NOT NULL))
);
CREATE INDEX idx_br12_case_company ON br12_return_cases(company_id, status);

CREATE TABLE br12_return_lines (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL,
  return_case_id uuid NOT NULL,
  sales_order_line_id uuid NOT NULL,
  item_id uuid NOT NULL REFERENCES fdn_item_master(id),
  uom varchar(16) NOT NULL,
  unit_price_paise bigint NOT NULL CHECK (unit_price_paise >= 0),
  requested_qty numeric(16,4) NOT NULL CHECK (requested_qty > 0),
  authorised_qty numeric(16,4) CHECK (authorised_qty > 0),
  reason text NOT NULL CHECK (NULLIF(btrim(reason),'') IS NOT NULL),
  customer_serial_snapshot text,
  status varchar(12) NOT NULL DEFAULT 'REQUESTED' CHECK (status IN ('REQUESTED','AUTHORISED','REJECTED','CANCELLED')),
  closed_short_qty numeric(16,4) NOT NULL DEFAULT 0 CHECK (closed_short_qty >= 0),
  closed_short_reason text,
  UNIQUE (company_id, id),
  UNIQUE (return_case_id, sales_order_line_id),
  FOREIGN KEY (company_id, return_case_id) REFERENCES br12_return_cases(company_id, id),
  FOREIGN KEY (company_id, sales_order_line_id) REFERENCES br11_sales_order_lines(company_id, id),
  CHECK ((status = 'AUTHORISED') = (authorised_qty IS NOT NULL)),
  CHECK (closed_short_qty = 0 OR (status = 'AUTHORISED' AND closed_short_qty <= authorised_qty
                                  AND NULLIF(btrim(closed_short_reason),'') IS NOT NULL))
);

CREATE TABLE br12_authorisation_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL,
  return_case_id uuid NOT NULL,
  decision varchar(10) NOT NULL CHECK (decision IN ('APPROVED','REJECTED','HOLD')),
  reason text NOT NULL CHECK (NULLIF(btrim(reason),'') IS NOT NULL),
  decided_by_id uuid NOT NULL,
  role_code varchar(40) NOT NULL,
  decided_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (company_id, return_case_id) REFERENCES br12_return_cases(company_id, id),
  FOREIGN KEY (company_id, decided_by_id) REFERENCES employees(company_id, id)
);

-- Quantity of an SO line already committed to RMAs other than p_except_case (authorised minus closed-short).
CREATE OR REPLACE FUNCTION br12_line_authorised_elsewhere(p_so_line uuid, p_except_case uuid)
RETURNS numeric LANGUAGE sql STABLE AS $$
  SELECT COALESCE(sum(l.authorised_qty - l.closed_short_qty), 0)
    FROM br12_return_lines l JOIN br12_return_cases c ON c.id = l.return_case_id
   WHERE l.sales_order_line_id = p_so_line AND l.status = 'AUTHORISED'
     AND c.status IN ('AUTHORISED','CLOSED') AND c.id IS DISTINCT FROM p_except_case;
$$;

-- 2 ---------------------------------------------------------------- 12B receipts, evidence, ledger postings, inspection
CREATE TABLE br12_custody_exceptions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL,
  return_case_id uuid NOT NULL,
  receiving_company_id uuid NOT NULL REFERENCES legal_entities(id),
  custody_evidence_uri text NOT NULL CHECK (NULLIF(btrim(custody_evidence_uri),'') IS NOT NULL),
  requested_by_id uuid NOT NULL,
  requested_at timestamptz NOT NULL DEFAULT now(),
  status varchar(10) NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','APPROVED','REJECTED')),
  decided_by_id uuid, decided_at timestamptz, decision_reason text, approver_role_code varchar(40),
  UNIQUE (company_id, id),
  FOREIGN KEY (company_id, return_case_id) REFERENCES br12_return_cases(company_id, id),
  FOREIGN KEY (company_id, requested_by_id) REFERENCES employees(company_id, id),
  FOREIGN KEY (company_id, decided_by_id) REFERENCES employees(company_id, id),
  CHECK (receiving_company_id <> company_id),
  CHECK (status = 'PENDING' OR (decided_by_id IS NOT NULL AND decided_at IS NOT NULL AND approver_role_code IS NOT NULL))
);

CREATE TABLE br12_return_receipts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL,
  return_case_id uuid NOT NULL,
  receipt_number varchar(30) NOT NULL UNIQUE,
  receiving_company_id uuid NOT NULL REFERENCES legal_entities(id),
  custody_exception_id uuid,
  received_by_id uuid NOT NULL,
  received_at timestamptz NOT NULL DEFAULT now(),
  source_document_uri text,
  notes text,
  status varchar(10) NOT NULL DEFAULT 'RECEIVED' CHECK (status IN ('RECEIVED','VERIFIED')),
  verified_by_id uuid, verified_at timestamptz,
  UNIQUE (company_id, id),
  FOREIGN KEY (company_id, return_case_id) REFERENCES br12_return_cases(company_id, id),
  FOREIGN KEY (company_id, custody_exception_id) REFERENCES br12_custody_exceptions(company_id, id),
  FOREIGN KEY (company_id, received_by_id) REFERENCES employees(company_id, id),
  FOREIGN KEY (company_id, verified_by_id) REFERENCES employees(company_id, id),
  CHECK ((receiving_company_id = company_id) OR custody_exception_id IS NOT NULL),
  CHECK (status = 'RECEIVED' OR (verified_by_id IS NOT NULL AND verified_at IS NOT NULL))
);

CREATE TABLE br12_receipt_lines (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL,
  receipt_id uuid NOT NULL,
  return_line_id uuid NOT NULL,
  received_qty numeric(16,4) NOT NULL CHECK (received_qty > 0),
  receipt_condition varchar(10) NOT NULL CHECK (receipt_condition IN ('SEALED','GOOD','DAMAGED','INCOMPLETE','UNKNOWN')),
  serial_observed text,
  accessories_observed jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(accessories_observed) = 'array'),
  discrepancy_note text,
  status varchar(22) NOT NULL DEFAULT 'PENDING_VERIFICATION' CHECK (status IN ('PENDING_VERIFICATION','QUARANTINED')),
  UNIQUE (company_id, id),
  UNIQUE (receipt_id, return_line_id),
  FOREIGN KEY (company_id, receipt_id) REFERENCES br12_return_receipts(company_id, id),
  FOREIGN KEY (company_id, return_line_id) REFERENCES br12_return_lines(company_id, id)
);

CREATE TABLE br12_return_evidence (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL,
  return_case_id uuid NOT NULL,
  receipt_line_id uuid,
  evidence_kind varchar(16) NOT NULL CHECK (evidence_kind IN
    ('CUSTOMER_PHOTO','RECEIPT_PHOTO','PART_LABEL','DELIVERY_POD','INVOICE','TEST_REPORT','OTHER')),
  file_uri text NOT NULL CHECK (NULLIF(btrim(file_uri),'') IS NOT NULL),
  file_name varchar(255),
  recorded_by_id uuid NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (company_id, id),
  FOREIGN KEY (company_id, return_case_id) REFERENCES br12_return_cases(company_id, id),
  FOREIGN KEY (company_id, receipt_line_id) REFERENCES br12_receipt_lines(company_id, id),
  FOREIGN KEY (company_id, recorded_by_id) REFERENCES employees(company_id, id),
  CHECK (evidence_kind <> 'RECEIPT_PHOTO' OR receipt_line_id IS NOT NULL)
);

CREATE TABLE br12_technical_inspections (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL,
  receipt_line_id uuid NOT NULL UNIQUE,
  inspector_id uuid NOT NULL,
  outcome varchar(16) NOT NULL CHECK (outcome IN
    ('NO_FAULT','RETURNABLE','REFURBISH','REPAIR_REQUIRED','CUSTOMER_DAMAGE','UNFIT')),
  observed_fault text NOT NULL CHECK (NULLIF(btrim(observed_fault),'') IS NOT NULL),
  evidence_uri text,
  inspected_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (company_id, id),
  FOREIGN KEY (company_id, receipt_line_id) REFERENCES br12_receipt_lines(company_id, id),
  FOREIGN KEY (company_id, inspector_id) REFERENCES employees(company_id, id)
);

-- 3 ---------------------------------------------------------------- 12C dispositions + handoff requests
CREATE TABLE br12_dispositions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL,
  receipt_line_id uuid NOT NULL,
  inspection_id uuid NOT NULL,
  disposition varchar(14) NOT NULL CHECK (disposition IN
    ('RESTOCK','QUARANTINE','REFURBISH','REPLACE','CREDIT','REFUND','REJECT','REPAIR_INWARD')),
  qty numeric(16,4) NOT NULL CHECK (qty > 0),
  reason text NOT NULL CHECK (NULLIF(btrim(reason),'') IS NOT NULL),
  replacement_request_id uuid,
  return_to_customer_ref text,
  decided_by_id uuid NOT NULL,
  decided_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (company_id, id),
  FOREIGN KEY (company_id, receipt_line_id) REFERENCES br12_receipt_lines(company_id, id),
  FOREIGN KEY (company_id, inspection_id) REFERENCES br12_technical_inspections(company_id, id),
  FOREIGN KEY (company_id, decided_by_id) REFERENCES employees(company_id, id),
  CHECK ((disposition = 'REPLACE') = (replacement_request_id IS NOT NULL)),
  CHECK (disposition <> 'REJECT' OR NULLIF(btrim(return_to_customer_ref),'') IS NOT NULL)
);

CREATE TABLE br12_inventory_postings (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL,
  receipt_line_id uuid NOT NULL,
  disposition_id uuid,
  movement varchar(20) NOT NULL CHECK (movement IN ('RETURN_QUARANTINE','RESTOCK','RETURN_TO_CUSTOMER')),
  qty numeric(16,4) NOT NULL CHECK (qty > 0),
  idempotency_key varchar(120) NOT NULL,
  state varchar(12) NOT NULL DEFAULT 'REQUESTED' CHECK (state IN ('REQUESTED','ACKNOWLEDGED')),
  ledger_journal_id uuid UNIQUE REFERENCES fdn_inventory_journal(id),
  requested_at timestamptz NOT NULL DEFAULT now(),
  acknowledged_at timestamptz,
  UNIQUE (company_id, idempotency_key),
  FOREIGN KEY (company_id, receipt_line_id) REFERENCES br12_receipt_lines(company_id, id),
  FOREIGN KEY (company_id, disposition_id) REFERENCES br12_dispositions(company_id, id),
  CHECK (state <> 'ACKNOWLEDGED' OR (ledger_journal_id IS NOT NULL AND acknowledged_at IS NOT NULL)),
  CHECK ((movement = 'RETURN_QUARANTINE') = (disposition_id IS NULL))
);

CREATE TABLE br12_advance_replacement_exceptions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL,
  return_line_id uuid NOT NULL,
  qty numeric(16,4) NOT NULL CHECK (qty > 0),
  explanation text NOT NULL CHECK (NULLIF(btrim(explanation),'') IS NOT NULL),
  customer_consent_uri text NOT NULL CHECK (NULLIF(btrim(customer_consent_uri),'') IS NOT NULL),
  commercial_risk_reference text NOT NULL CHECK (NULLIF(btrim(commercial_risk_reference),'') IS NOT NULL),
  requested_by_id uuid NOT NULL,
  requested_at timestamptz NOT NULL DEFAULT now(),
  status varchar(10) NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','APPROVED','REJECTED')),
  decided_by_id uuid, decided_at timestamptz, decision_reason text, approver_role_code varchar(40),
  UNIQUE (company_id, id),
  FOREIGN KEY (company_id, return_line_id) REFERENCES br12_return_lines(company_id, id),
  FOREIGN KEY (company_id, requested_by_id) REFERENCES employees(company_id, id),
  FOREIGN KEY (company_id, decided_by_id) REFERENCES employees(company_id, id),
  CHECK (status = 'PENDING' OR (decided_by_id IS NOT NULL AND decided_at IS NOT NULL AND approver_role_code IS NOT NULL))
);

CREATE TABLE br12_replacement_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL,
  return_line_id uuid NOT NULL,
  advance_exception_id uuid UNIQUE,
  qty numeric(16,4) NOT NULL CHECK (qty > 0),
  requested_by_id uuid NOT NULL,
  requested_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (company_id, id),
  FOREIGN KEY (company_id, return_line_id) REFERENCES br12_return_lines(company_id, id),
  FOREIGN KEY (company_id, advance_exception_id) REFERENCES br12_advance_replacement_exceptions(company_id, id),
  FOREIGN KEY (company_id, requested_by_id) REFERENCES employees(company_id, id)
);
ALTER TABLE br12_dispositions ADD CONSTRAINT br12_disposition_replacement_fk
  FOREIGN KEY (company_id, replacement_request_id) REFERENCES br12_replacement_requests(company_id, id);
CREATE UNIQUE INDEX uq_br12_one_disposition_per_replacement ON br12_dispositions(replacement_request_id)
  WHERE replacement_request_id IS NOT NULL;

CREATE TABLE br12_credit_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL,
  disposition_id uuid NOT NULL UNIQUE,
  invoice_id uuid NOT NULL,
  invoice_sales_line_id uuid NOT NULL REFERENCES br08_invoice_sales_lines(id),
  qty numeric(16,4) NOT NULL CHECK (qty > 0),
  requested_by_id uuid NOT NULL,
  requested_at timestamptz NOT NULL DEFAULT now(),
  br08_credit_note_id uuid UNIQUE,
  issued_by_id uuid, issued_at timestamptz,
  UNIQUE (company_id, id),
  FOREIGN KEY (company_id, disposition_id) REFERENCES br12_dispositions(company_id, id),
  FOREIGN KEY (company_id, invoice_id) REFERENCES br08_invoices(company_id, id),
  FOREIGN KEY (company_id, requested_by_id) REFERENCES employees(company_id, id),
  CHECK ((br08_credit_note_id IS NULL) = (issued_at IS NULL))
);

CREATE TABLE br12_repair_links (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL,
  disposition_id uuid NOT NULL UNIQUE,
  service_job_id uuid UNIQUE,
  linked_by_id uuid, linked_at timestamptz,
  UNIQUE (company_id, id),
  FOREIGN KEY (company_id, disposition_id) REFERENCES br12_dispositions(company_id, id),
  FOREIGN KEY (company_id, service_job_id) REFERENCES service_jobs(company_id, id),
  CHECK ((service_job_id IS NULL) = (linked_at IS NULL))
);

CREATE TABLE br12_communications (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL,
  return_case_id uuid NOT NULL,
  kind varchar(22) NOT NULL CHECK (kind IN ('ACKNOWLEDGEMENT','RETURN_INSTRUCTIONS','REJECTION','OUTCOME',
    'REFUND_STATUS','REPLACEMENT_TRACKING','CLOSURE','OTHER')),
  channel varchar(10) NOT NULL CHECK (channel IN ('EMAIL','WHATSAPP','PHONE','WEB','OTHER')),
  recipient text NOT NULL CHECK (NULLIF(btrim(recipient),'') IS NOT NULL),
  summary text NOT NULL CHECK (NULLIF(btrim(summary),'') IS NOT NULL),
  evidence_uri text,
  sent_by_id uuid NOT NULL,
  sent_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (company_id, return_case_id) REFERENCES br12_return_cases(company_id, id),
  FOREIGN KEY (company_id, sent_by_id) REFERENCES employees(company_id, id)
);

-- 4 ---------------------------------------------------------------- BR-08 adapter: SALES_RETURN credit note + refunds
-- A SALES_RETURN credit note is PARTIAL and line-based (returned qty x the invoiced unit price, tax at the invoiced line
-- rates). Unlike WARRANTY_FAILURE / INVOICE_CORRECTION it does NOT cancel the invoice, release its quantity or reverse
-- payments: the invoice / BR-11 order accounting is unchanged. Same CN series, Finance only, immutable.
ALTER TABLE br08_credit_notes DROP CONSTRAINT br08_credit_notes_reason_code_check;
ALTER TABLE br08_credit_notes ADD CONSTRAINT br08_credit_notes_reason_code_check
  CHECK (reason_code IN ('WARRANTY_FAILURE','INVOICE_CORRECTION','SALES_RETURN'));
ALTER TABLE br08_credit_notes DROP CONSTRAINT br08_credit_notes_invoice_id_key;
ALTER TABLE br08_credit_notes DROP CONSTRAINT br08_credit_notes_company_id_invoice_id_key;
CREATE UNIQUE INDEX uq_br08_one_cancelling_cn_per_invoice ON br08_credit_notes(invoice_id) WHERE reason_code <> 'SALES_RETURN';

CREATE TABLE br08_credit_note_lines (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL,
  credit_note_id uuid NOT NULL REFERENCES br08_credit_notes(id),
  line_no integer NOT NULL CHECK (line_no > 0),
  invoice_sales_line_id uuid NOT NULL REFERENCES br08_invoice_sales_lines(id),
  sales_order_line_id uuid NOT NULL,
  description text NOT NULL,
  hsn_sac varchar(8) NOT NULL,
  quantity numeric(16,4) NOT NULL CHECK (quantity > 0),
  uom varchar(16) NOT NULL,
  unit_price_paise bigint NOT NULL CHECK (unit_price_paise >= 0),
  taxable_paise bigint NOT NULL CHECK (taxable_paise >= 0),
  cgst_rate numeric(5,2) NOT NULL, sgst_rate numeric(5,2) NOT NULL, igst_rate numeric(5,2) NOT NULL,
  cgst_paise bigint NOT NULL CHECK (cgst_paise >= 0),
  sgst_paise bigint NOT NULL CHECK (sgst_paise >= 0),
  igst_paise bigint NOT NULL CHECK (igst_paise >= 0),
  line_total_paise bigint NOT NULL,
  UNIQUE (credit_note_id, line_no),
  CHECK (line_total_paise = taxable_paise + cgst_paise + sgst_paise + igst_paise)
);
CREATE TRIGGER trg_br08_cn_line_append_only BEFORE UPDATE OR DELETE ON br08_credit_note_lines
  FOR EACH ROW EXECUTE FUNCTION fdn_block_mutation();

-- Quantity of an invoice sales line already credited by SALES_RETURN credit notes.
CREATE OR REPLACE FUNCTION br08_sales_line_credited_qty(p_invoice_sales_line uuid)
RETURNS numeric LANGUAGE sql STABLE AS $$
  SELECT COALESCE(sum(quantity), 0) FROM br08_credit_note_lines WHERE invoice_sales_line_id = p_invoice_sales_line;
$$;

CREATE OR REPLACE FUNCTION br08_guard_credit_note_line()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE cn br08_credit_notes%ROWTYPE; sl br08_invoice_sales_lines%ROWTYPE;
BEGIN
  SELECT * INTO cn FROM br08_credit_notes WHERE id = NEW.credit_note_id;
  IF NOT FOUND OR cn.company_id <> NEW.company_id OR cn.reason_code <> 'SALES_RETURN' THEN
    RAISE EXCEPTION 'BR08: credit-note lines belong to a SALES_RETURN credit note of this company';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM br08_credit_notes WHERE id = NEW.credit_note_id
                   AND xmin::text = (pg_current_xact_id()::xid)::text) THEN
    RAISE EXCEPTION 'BR08: an issued credit note is immutable -- lines cannot be added after issue';
  END IF;
  SELECT * INTO sl FROM br08_invoice_sales_lines WHERE id = NEW.invoice_sales_line_id FOR UPDATE;
  IF sl.invoice_id IS DISTINCT FROM cn.invoice_id THEN RAISE EXCEPTION 'BR08: credit-note line is not on the credited invoice'; END IF;
  IF br08_sales_line_credited_qty(sl.id) + NEW.quantity > sl.quantity THEN
    RAISE EXCEPTION 'BR08: credited quantity (% already + %) exceeds the invoiced quantity %',
      br08_sales_line_credited_qty(sl.id), NEW.quantity, sl.quantity;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER trg_br08_cn_line BEFORE INSERT ON br08_credit_note_lines
  FOR EACH ROW EXECUTE FUNCTION br08_guard_credit_note_line();

-- 013/028 guard verbatim for the cancelling reasons; [029] SALES_RETURN branch first.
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
  NEW.credit_note_date := br08_local_today(NEW.company_id);
  NEW.issued_at := now();

  IF NEW.reason_code = 'SALES_RETURN' THEN  -- [029] partial, line-based; totals checked against the lines at commit
    IF inv.invoice_type <> 'PRODUCT_SALES' THEN
      RAISE EXCEPTION 'BR08: a SALES_RETURN credit note credits a PRODUCT_SALES invoice';
    END IF;
    IF COALESCE(current_setting('br12.ctx', true), '') <> 'on' THEN
      RAISE EXCEPTION 'BR08: SALES_RETURN credit notes are issued only through br08_issue_sales_return_credit_note';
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
END $$;

-- 013 verbatim + [029]: a SALES_RETURN credit note changes neither the invoice nor its payments.
CREATE OR REPLACE FUNCTION br08_apply_credit_note()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE a record;
BEGIN
  IF NEW.reason_code = 'SALES_RETURN' THEN RETURN NULL; END IF;  -- [029]
  UPDATE br08_invoices SET invoice_status='CANCELLED', cancelled_at=now(), cancelled_by_credit_note_id=NEW.id
   WHERE id=NEW.invoice_id;
  UPDATE br08_invoice_jobs SET is_live=false WHERE invoice_id=NEW.invoice_id AND is_live;
  FOR a IN SELECT receipt_id, sum(amount_paise) AS net FROM br08_payment_allocations
            WHERE invoice_id=NEW.invoice_id GROUP BY receipt_id HAVING sum(amount_paise) > 0 LOOP
    INSERT INTO br08_payment_allocations(company_id,receipt_id,invoice_id,amount_paise,allocation_kind,credit_note_id,allocated_by_id)
    VALUES (NEW.company_id, a.receipt_id, NEW.invoice_id, -a.net, 'CREDIT_NOTE_REVERSAL', NEW.id, NEW.issued_by_id);
  END LOOP;
  RETURN NULL;
END $$;

-- At COMMIT: a SALES_RETURN credit note has lines and its header equals their sum.
CREATE OR REPLACE FUNCTION br08_check_credit_note_lines()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE s record;
BEGIN
  IF NEW.reason_code <> 'SALES_RETURN' THEN RETURN NULL; END IF;
  SELECT count(*) AS n, COALESCE(sum(taxable_paise),0) AS sub, COALESCE(sum(cgst_paise),0) AS cg,
         COALESCE(sum(sgst_paise),0) AS sg, COALESCE(sum(igst_paise),0) AS ig
    INTO s FROM br08_credit_note_lines WHERE credit_note_id = NEW.id;
  IF s.n = 0 OR s.sub <> NEW.sub_total_paise OR s.cg <> NEW.cgst_paise OR s.sg <> NEW.sgst_paise OR s.ig <> NEW.igst_paise THEN
    RAISE EXCEPTION 'BR08: SALES_RETURN credit note totals must equal its lines (and it needs at least one line)';
  END IF;
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER trg_br08_cn_lines_total AFTER INSERT ON br08_credit_notes
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION br08_check_credit_note_lines();

-- Issue a SALES_RETURN credit note. p_lines = [{invoice_sales_line_id, quantity}]. Amounts are computed here from the
-- invoiced line (never caller-supplied). Finance only (guard).
CREATE OR REPLACE FUNCTION br08_issue_sales_return_credit_note(p_company uuid, p_actor uuid, p_invoice uuid,
  p_lines jsonb, p_reason text)
RETURNS uuid LANGUAGE plpgsql AS $$
DECLARE e jsonb; sl br08_invoice_sales_lines%ROWTYPE; v_id uuid; v_no integer := 0; v_qty numeric;
  v_tax bigint; v_cg bigint; v_sg bigint; v_ig bigint; t_sub bigint := 0; t_cg bigint := 0; t_sg bigint := 0; t_ig bigint := 0;
  v_rows jsonb := '[]';
BEGIN
  IF p_lines IS NULL OR jsonb_typeof(p_lines) <> 'array' OR jsonb_array_length(p_lines) = 0 THEN
    RAISE EXCEPTION 'BR08: a sales-return credit note needs at least one line';
  END IF;
  FOR e IN SELECT * FROM jsonb_array_elements(p_lines) LOOP
    SELECT * INTO sl FROM br08_invoice_sales_lines WHERE id = (e->>'invoice_sales_line_id')::uuid AND company_id = p_company;
    IF NOT FOUND OR sl.invoice_id <> p_invoice THEN RAISE EXCEPTION 'BR08: credit-note line is not on the credited invoice'; END IF;
    v_qty := (e->>'quantity')::numeric;
    IF v_qty IS NULL OR v_qty <= 0 THEN RAISE EXCEPTION 'BR08: credit quantity must be > 0'; END IF;
    v_tax := round(v_qty * sl.unit_price_paise)::bigint;
    v_cg := round(v_tax::numeric * sl.cgst_rate / 100)::bigint;
    v_sg := round(v_tax::numeric * sl.sgst_rate / 100)::bigint;
    v_ig := round(v_tax::numeric * sl.igst_rate / 100)::bigint;
    t_sub := t_sub + v_tax; t_cg := t_cg + v_cg; t_sg := t_sg + v_sg; t_ig := t_ig + v_ig;
    v_rows := v_rows || jsonb_build_object('sl', sl.id, 'q', v_qty, 't', v_tax, 'cg', v_cg, 'sg', v_sg, 'ig', v_ig);
  END LOOP;
  PERFORM br12_enter();
  INSERT INTO br08_credit_notes(company_id, invoice_id, customer_id, credit_note_number, credit_note_seq, fiscal_year,
     credit_note_date, reason_code, reason, sub_total_paise, cgst_paise, sgst_paise, igst_paise, total_paise, issued_by_id)
  VALUES (p_company, p_invoice, p_company /* replaced by guard */, 'pending', 0, '0000-00', CURRENT_DATE, 'SALES_RETURN',
     p_reason, t_sub, t_cg, t_sg, t_ig, t_sub + t_cg + t_sg + t_ig, p_actor)
  RETURNING id INTO v_id;
  FOR e IN SELECT * FROM jsonb_array_elements(v_rows) LOOP
    SELECT * INTO sl FROM br08_invoice_sales_lines WHERE id = (e->>'sl')::uuid;
    v_no := v_no + 1;
    INSERT INTO br08_credit_note_lines(company_id, credit_note_id, line_no, invoice_sales_line_id, sales_order_line_id,
       description, hsn_sac, quantity, uom, unit_price_paise, taxable_paise, cgst_rate, sgst_rate, igst_rate,
       cgst_paise, sgst_paise, igst_paise, line_total_paise)
    VALUES (p_company, v_id, v_no, sl.id, sl.sales_order_line_id, sl.description, sl.hsn_sac, (e->>'q')::numeric, sl.uom,
       sl.unit_price_paise, (e->>'t')::bigint, sl.cgst_rate, sl.sgst_rate, sl.igst_rate,
       (e->>'cg')::bigint, (e->>'sg')::bigint, (e->>'ig')::bigint,
       (e->>'t')::bigint + (e->>'cg')::bigint + (e->>'sg')::bigint + (e->>'ig')::bigint);
  END LOOP;
  PERFORM br12_leave();
  RETURN v_id;
END $$;

-- Customer refund (BR-08 owned): money paid back against a SALES_RETURN credit note. Capped by the credit-note amount,
-- customer must match, idempotent on (company, key). A refund row is the POSTED fact (bank reference required).
CREATE TABLE br08_customer_refunds (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES legal_entities(id),
  credit_note_id uuid NOT NULL REFERENCES br08_credit_notes(id),
  customer_id uuid NOT NULL,
  amount_paise bigint NOT NULL CHECK (amount_paise > 0),
  payment_mode varchar(30) NOT NULL CHECK (NULLIF(btrim(payment_mode),'') IS NOT NULL),
  payment_reference varchar(120) NOT NULL CHECK (NULLIF(btrim(payment_reference),'') IS NOT NULL),
  refunded_on date NOT NULL,
  idempotency_key varchar(120) NOT NULL,
  posted_by_id uuid NOT NULL,
  posted_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (company_id, idempotency_key),
  FOREIGN KEY (company_id, customer_id) REFERENCES customers(company_id, id),
  FOREIGN KEY (company_id, posted_by_id) REFERENCES employees(company_id, id)
);
CREATE OR REPLACE FUNCTION br08_guard_customer_refund()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE cn br08_credit_notes%ROWTYPE; v_done bigint;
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
  NEW.posted_at := now();
  RETURN NEW;
END $$;
CREATE TRIGGER trg_br08_customer_refund BEFORE INSERT ON br08_customer_refunds
  FOR EACH ROW EXECUTE FUNCTION br08_guard_customer_refund();
CREATE TRIGGER trg_br08_customer_refund_append_only BEFORE UPDATE OR DELETE ON br08_customer_refunds
  FOR EACH ROW EXECUTE FUNCTION fdn_block_mutation();

-- 5 ---------------------------------------------------------------- BR-11 adapter: replacement outwards
-- Separate from br11_outward_batches on purpose: a replacement must not raise the original order line's shipped /
-- invoiceable quantity (no double billing). Same ledger: reserve (fdn_reserve) + ISSUE out of MAIN_STORE.
CREATE TABLE br11_replacement_outwards (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES legal_entities(id),
  outward_number varchar(30) UNIQUE,
  br12_replacement_request_id uuid NOT NULL UNIQUE,
  original_sales_order_line_id uuid NOT NULL,
  customer_id uuid NOT NULL,
  item_id uuid NOT NULL REFERENCES fdn_item_master(id),
  uom varchar(16) NOT NULL,
  qty numeric(16,4) NOT NULL CHECK (qty > 0),
  dispatch_mode varchar(16) NOT NULL CHECK (dispatch_mode IN ('COURIER','CUSTOMER_PICKUP','OWN_TRANSPORT','OTHER')),
  recipient_name varchar(150) NOT NULL,
  destination_address text NOT NULL,
  carrier_name varchar(180),
  tracking_reference varchar(180),
  status varchar(12) NOT NULL DEFAULT 'DRAFT' CHECK (status IN ('DRAFT','DISPATCHED','DELIVERED')),
  created_by_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  packing_photo_uri text,
  custody_handover_evidence_uri text,
  ledger_reservation_id uuid REFERENCES fdn_inventory_reservations(id),
  ledger_issue_journal_id uuid UNIQUE REFERENCES fdn_inventory_journal(id),
  dispatched_by_id uuid, dispatched_at timestamptz,
  delivered_at timestamptz, received_by_name varchar(150), pod_uri text, delivery_recorded_by_id uuid,
  UNIQUE (company_id, id),
  FOREIGN KEY (company_id, br12_replacement_request_id) REFERENCES br12_replacement_requests(company_id, id),
  FOREIGN KEY (company_id, original_sales_order_line_id) REFERENCES br11_sales_order_lines(company_id, id),
  FOREIGN KEY (company_id, customer_id) REFERENCES customers(company_id, id),
  FOREIGN KEY (company_id, created_by_id) REFERENCES employees(company_id, id),
  FOREIGN KEY (company_id, dispatched_by_id) REFERENCES employees(company_id, id),
  FOREIGN KEY (company_id, delivery_recorded_by_id) REFERENCES employees(company_id, id),
  CHECK (dispatch_mode <> 'COURIER' OR NULLIF(btrim(carrier_name),'') IS NOT NULL),
  CHECK (status = 'DRAFT' OR (outward_number IS NOT NULL AND ledger_issue_journal_id IS NOT NULL
         AND NULLIF(btrim(packing_photo_uri),'') IS NOT NULL AND NULLIF(btrim(custody_handover_evidence_uri),'') IS NOT NULL
         AND dispatched_by_id IS NOT NULL AND dispatched_at IS NOT NULL)),
  CHECK (status <> 'DELIVERED' OR (delivered_at IS NOT NULL AND NULLIF(btrim(pod_uri),'') IS NOT NULL
         AND NULLIF(btrim(received_by_name),'') IS NOT NULL))
);
-- The outward must match the original order line's company, customer and item, and its request.
CREATE OR REPLACE FUNCTION br11_guard_replacement_outward()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE r br12_replacement_requests%ROWTYPE; rl br12_return_lines%ROWTYPE; v_customer uuid; x br12_advance_replacement_exceptions%ROWTYPE;
BEGIN
  IF TG_OP = 'UPDATE' AND (NEW.br12_replacement_request_id, NEW.original_sales_order_line_id, NEW.customer_id, NEW.item_id,
       NEW.qty, NEW.company_id) IS DISTINCT FROM (OLD.br12_replacement_request_id, OLD.original_sales_order_line_id,
       OLD.customer_id, OLD.item_id, OLD.qty, OLD.company_id) THEN
    RAISE EXCEPTION 'BR11: replacement outward identity fields are immutable';
  END IF;
  IF TG_OP = 'UPDATE' AND OLD.status = 'DELIVERED' THEN RAISE EXCEPTION 'BR11: a delivered replacement outward is immutable'; END IF;
  SELECT * INTO r FROM br12_replacement_requests WHERE id = NEW.br12_replacement_request_id;
  IF NOT FOUND OR r.company_id <> NEW.company_id THEN RAISE EXCEPTION 'BR11: replacement request not found in this company'; END IF;
  SELECT * INTO rl FROM br12_return_lines WHERE id = r.return_line_id;
  SELECT so.customer_id INTO v_customer FROM br11_sales_orders so JOIN br11_sales_order_lines l ON l.sales_order_id = so.id
   WHERE l.id = rl.sales_order_line_id;
  IF NEW.original_sales_order_line_id <> rl.sales_order_line_id OR NEW.customer_id <> v_customer OR NEW.item_id <> rl.item_id THEN
    RAISE EXCEPTION 'BR11: a replacement must match the original sales order line, customer and item';
  END IF;
  IF NEW.qty > r.qty THEN RAISE EXCEPTION 'BR11: replacement quantity exceeds the approved RMA replacement quantity'; END IF;
  IF r.advance_exception_id IS NOT NULL THEN
    SELECT * INTO x FROM br12_advance_replacement_exceptions WHERE id = r.advance_exception_id;
    IF x.status <> 'APPROVED' THEN
      RAISE EXCEPTION 'BR11: replacement before the return arrives needs an APPROVED advance-replacement exception';
    END IF;
  ELSIF NOT EXISTS (SELECT 1 FROM br12_dispositions d WHERE d.replacement_request_id = r.id) THEN
    RAISE EXCEPTION 'BR11: replacement needs the received + inspected return line (REPLACE disposition) or an approved advance exception';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER trg_br11_replacement_outward BEFORE INSERT OR UPDATE ON br11_replacement_outwards
  FOR EACH ROW EXECUTE FUNCTION br11_guard_replacement_outward();

-- 6 ---------------------------------------------------------------- write guards (functions only) + append-only
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['br12_return_cases','br12_return_lines','br12_authorisation_events','br12_custody_exceptions',
    'br12_return_receipts','br12_receipt_lines','br12_return_evidence','br12_technical_inspections','br12_dispositions',
    'br12_inventory_postings','br12_advance_replacement_exceptions','br12_replacement_requests','br12_credit_requests',
    'br12_repair_links','br12_communications','br11_replacement_outwards','br08_credit_note_lines'] LOOP
    EXECUTE format('CREATE TRIGGER trg_%s_direct BEFORE INSERT OR UPDATE OR DELETE ON %I FOR EACH ROW EXECUTE FUNCTION br12_guard_direct()', t, t);
  END LOOP;
  FOREACH t IN ARRAY ARRAY['br12_authorisation_events','br12_technical_inspections','br12_dispositions',
    'br12_communications','br12_replacement_requests'] LOOP
    EXECUTE format('CREATE TRIGGER trg_%s_append_only BEFORE UPDATE OR DELETE ON %I FOR EACH ROW EXECUTE FUNCTION fdn_block_mutation()', t, t);
  END LOOP;
END $$;

-- Verified receipt photos: the last RECEIPT_PHOTO of a line on a VERIFIED receipt can never be removed or changed.
CREATE OR REPLACE FUNCTION br12_guard_evidence_change()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE v_status text;
BEGIN
  IF TG_OP = 'UPDATE' THEN RAISE EXCEPTION 'BR12: evidence is immutable (remove + re-add before verification)'; END IF;
  IF OLD.evidence_kind = 'RECEIPT_PHOTO' THEN
    SELECT r.status INTO v_status FROM br12_receipt_lines rl JOIN br12_return_receipts r ON r.id = rl.receipt_id
     WHERE rl.id = OLD.receipt_line_id;
    IF v_status = 'VERIFIED' AND NOT EXISTS (
         SELECT 1 FROM br12_return_evidence e WHERE e.receipt_line_id = OLD.receipt_line_id
            AND e.evidence_kind = 'RECEIPT_PHOTO' AND e.id <> OLD.id) THEN
      RAISE EXCEPTION 'BR12: cannot remove the last receipt photo of a verified return-receipt line';
    END IF;
  ELSIF OLD.evidence_kind <> 'CUSTOMER_PHOTO' THEN
    RAISE EXCEPTION 'BR12: only receipt / customer photos can be removed';
  END IF;
  RETURN OLD;
END $$;
CREATE TRIGGER trg_br12_evidence_change BEFORE UPDATE OR DELETE ON br12_return_evidence
  FOR EACH ROW EXECUTE FUNCTION br12_guard_evidence_change();

-- Lines are frozen once the case is decided (only the short-close bookkeeping may change on an AUTHORISED line).
CREATE OR REPLACE FUNCTION br12_guard_line_change()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'BR12: return lines are never deleted (cancel the request)'; END IF;
  IF (NEW.return_case_id, NEW.sales_order_line_id, NEW.item_id, NEW.requested_qty, NEW.unit_price_paise, NEW.company_id)
     IS DISTINCT FROM (OLD.return_case_id, OLD.sales_order_line_id, OLD.item_id, OLD.requested_qty, OLD.unit_price_paise, OLD.company_id) THEN
    RAISE EXCEPTION 'BR12: a return line is immutable once registered (no revision workflow)';
  END IF;
  IF OLD.status <> 'REQUESTED' AND (NEW.status IS DISTINCT FROM OLD.status OR NEW.authorised_qty IS DISTINCT FROM OLD.authorised_qty) THEN
    RAISE EXCEPTION 'BR12: a decided return line cannot be revised';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER trg_br12_line_change BEFORE UPDATE OR DELETE ON br12_return_lines
  FOR EACH ROW EXECUTE FUNCTION br12_guard_line_change();

-- 7 ---------------------------------------------------------------- 12A functions
-- Register a return request (SALES). p_lines = [{sales_order_line_id, qty, reason, serial?}].
CREATE OR REPLACE FUNCTION br12_register_case(p_company uuid, p_actor uuid, p_customer uuid, p_sales_order uuid,
  p_case_type text, p_channel text, p_evidence text, p_summary text, p_lines jsonb)
RETURNS uuid LANGUAGE plpgsql AS $$
DECLARE so br11_sales_orders%ROWTYPE; e jsonb; l br11_sales_order_lines%ROWTYPE; v_id uuid; v_qty numeric; v_avail numeric;
BEGIN
  PERFORM br12_assert_role(p_company, p_actor, 'SALES', 'register a customer return');
  SELECT * INTO so FROM br11_sales_orders WHERE id = p_sales_order AND company_id = p_company;
  IF NOT FOUND THEN RAISE EXCEPTION 'BR12: sales order not found in this company'; END IF;
  IF so.customer_id <> p_customer THEN RAISE EXCEPTION 'BR12: the customer does not match the original sales order customer'; END IF;
  IF so.status NOT IN ('VERIFIED','PART_DELIVERED','DELIVERED','CLOSED') THEN
    RAISE EXCEPTION 'BR12: a return needs a verified, delivered sales order (order is %)', so.status;
  END IF;
  IF p_lines IS NULL OR jsonb_typeof(p_lines) <> 'array' OR jsonb_array_length(p_lines) = 0 THEN
    RAISE EXCEPTION 'BR12: a return request needs at least one line';
  END IF;
  IF jsonb_array_length(p_lines) <> (SELECT count(DISTINCT x->>'sales_order_line_id') FROM jsonb_array_elements(p_lines) x) THEN
    RAISE EXCEPTION 'BR12: duplicate sales order line in the return request';
  END IF;
  PERFORM br12_enter();
  INSERT INTO br12_return_cases(company_id, customer_id, sales_order_id, case_type, source_channel, source_evidence_uri,
     complaint_summary, registered_by_id)
  VALUES (p_company, p_customer, p_sales_order, p_case_type, p_channel, p_evidence, p_summary, p_actor)
  RETURNING id INTO v_id;
  FOR e IN SELECT * FROM jsonb_array_elements(p_lines) LOOP
    -- serialise with approvals on the SO line
    SELECT * INTO l FROM br11_sales_order_lines WHERE id = (e->>'sales_order_line_id')::uuid FOR UPDATE;
    IF NOT FOUND OR l.sales_order_id <> p_sales_order THEN
      RAISE EXCEPTION 'BR12: line % is not on the original sales order', e->>'sales_order_line_id';
    END IF;
    v_qty := (e->>'qty')::numeric;
    IF v_qty IS NULL OR v_qty <= 0 THEN RAISE EXCEPTION 'BR12: return quantity must be > 0'; END IF;
    v_avail := br11_line_delivered_qty(l.id) - br12_line_authorised_elsewhere(l.id, v_id);
    IF v_qty > v_avail THEN
      RAISE EXCEPTION 'BR12: return quantity % exceeds what can still be returned on line % (delivered % minus already authorised returns = %)',
        v_qty, l.line_no, br11_line_delivered_qty(l.id), v_avail;
    END IF;
    INSERT INTO br12_return_lines(company_id, return_case_id, sales_order_line_id, item_id, uom, unit_price_paise,
       requested_qty, reason, customer_serial_snapshot)
    VALUES (p_company, v_id, l.id, l.item_id, l.uom, l.unit_price_paise, v_qty, e->>'reason', NULLIF(e->>'serial',''));
  END LOOP;
  PERFORM br12_leave();
  RETURN v_id;
END $$;

-- Authorise / reject / hold (configured RMA authority). Approval serialises on the SO lines and re-checks the
-- cumulative authorised quantity, then applies the return window from the latest POD.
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

CREATE OR REPLACE FUNCTION br12_cancel_case(p_company uuid, p_actor uuid, p_case uuid, p_reason text)
RETURNS void LANGUAGE plpgsql AS $$
DECLARE c br12_return_cases%ROWTYPE;
BEGIN
  SELECT * INTO c FROM br12_return_cases WHERE id = p_case AND company_id = p_company FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'BR12: return case not found in this company'; END IF;
  IF NOT (br08_has_role(p_company, p_actor, 'SALES') OR br08_has_role(p_company, p_actor, 'PURCHASE')) THEN
    RAISE EXCEPTION 'BR12: only an active Sales or Purchase employee can cancel a return request';
  END IF;
  IF c.status NOT IN ('REGISTERED','ON_HOLD') THEN RAISE EXCEPTION 'BR12: only an undecided return request can be cancelled (case is %)', c.status; END IF;
  IF NULLIF(btrim(p_reason),'') IS NULL THEN RAISE EXCEPTION 'BR12: cancellation needs a reason'; END IF;
  PERFORM br12_enter();
  UPDATE br12_return_cases SET status = 'CANCELLED', decision_reason = p_reason, decided_by_id = p_actor, decided_at = now() WHERE id = p_case;
  UPDATE br12_return_lines SET status = 'CANCELLED' WHERE return_case_id = p_case;
  PERFORM br12_leave();
END $$;

-- 8 ---------------------------------------------------------------- 12B functions
CREATE OR REPLACE FUNCTION br12_request_custody_exception(p_company uuid, p_actor uuid, p_case uuid, p_receiving uuid, p_evidence text)
RETURNS uuid LANGUAGE plpgsql AS $$
DECLARE v_id uuid;
BEGIN
  PERFORM br12_assert_role(p_company, p_actor, 'PURCHASE', 'request a cross-company custody exception');
  IF NOT EXISTS (SELECT 1 FROM br12_return_cases WHERE id = p_case AND company_id = p_company AND status = 'AUTHORISED') THEN
    RAISE EXCEPTION 'BR12: custody exceptions are for an AUTHORISED RMA of this company';
  END IF;
  PERFORM br12_enter();
  INSERT INTO br12_custody_exceptions(company_id, return_case_id, receiving_company_id, custody_evidence_uri, requested_by_id)
  VALUES (p_company, p_case, p_receiving, p_evidence, p_actor) RETURNING id INTO v_id;
  PERFORM br12_leave();
  RETURN v_id;
END $$;

CREATE OR REPLACE FUNCTION br12_decide_custody_exception(p_company uuid, p_actor uuid, p_exception uuid, p_decision text, p_reason text)
RETURNS void LANGUAGE plpgsql AS $$
DECLARE v_role text;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM br12_custody_exceptions WHERE id = p_exception AND company_id = p_company AND status = 'PENDING') THEN
    RAISE EXCEPTION 'BR12: pending custody exception not found in this company';
  END IF;
  IF p_decision NOT IN ('APPROVED','REJECTED') THEN RAISE EXCEPTION 'BR12: invalid decision %', p_decision; END IF;
  v_role := br12_assert_configured_role(p_company, 'CUSTODY', p_actor, 'cross-company custody approval (cross_company_custody_authority_role)');
  PERFORM br12_enter();
  UPDATE br12_custody_exceptions SET status = p_decision, decided_by_id = p_actor, decided_at = now(),
         decision_reason = p_reason, approver_role_code = v_role WHERE id = p_exception;
  PERFORM br12_leave();
END $$;

-- Physical receipt (PURCHASE). p_lines = [{return_line_id, qty, condition, serial?, accessories?, discrepancy?}].
CREATE OR REPLACE FUNCTION br12_record_receipt(p_company uuid, p_actor uuid, p_case uuid, p_receiving uuid,
  p_custody_exception uuid, p_lines jsonb, p_source_doc text, p_notes text)
RETURNS uuid LANGUAGE plpgsql AS $$
DECLARE c br12_return_cases%ROWTYPE; e jsonb; rl br12_return_lines%ROWTYPE; v_id uuid; v_qty numeric; v_done numeric;
BEGIN
  PERFORM br12_assert_role(p_company, p_actor, 'PURCHASE', 'record a customer return receipt');
  SELECT * INTO c FROM br12_return_cases WHERE id = p_case AND company_id = p_company FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'BR12: return case not found in this company'; END IF;
  IF c.status <> 'AUTHORISED' THEN RAISE EXCEPTION 'BR12: goods are received only against an AUTHORISED RMA (case is %)', c.status; END IF;
  IF COALESCE(p_receiving, p_company) <> p_company THEN
    IF p_custody_exception IS NULL OR NOT EXISTS (
         SELECT 1 FROM br12_custody_exceptions x WHERE x.id = p_custody_exception AND x.company_id = p_company
            AND x.return_case_id = p_case AND x.receiving_company_id = p_receiving AND x.status = 'APPROVED') THEN
      RAISE EXCEPTION 'BR12: a cross-company receipt needs an APPROVED custody exception for this RMA and receiving company';
    END IF;
  END IF;
  IF p_lines IS NULL OR jsonb_typeof(p_lines) <> 'array' OR jsonb_array_length(p_lines) = 0 THEN
    RAISE EXCEPTION 'BR12: a return receipt needs at least one line';
  END IF;
  PERFORM br12_enter();
  INSERT INTO br12_return_receipts(company_id, return_case_id, receipt_number, receiving_company_id, custody_exception_id,
     received_by_id, source_document_uri, notes)
  VALUES (p_company, p_case, br12_next_number(p_company, 'RREC'), COALESCE(p_receiving, p_company),
     CASE WHEN COALESCE(p_receiving, p_company) <> p_company THEN p_custody_exception END, p_actor, p_source_doc, p_notes)
  RETURNING id INTO v_id;
  FOR e IN SELECT * FROM jsonb_array_elements(p_lines) LOOP
    SELECT * INTO rl FROM br12_return_lines WHERE id = (e->>'return_line_id')::uuid AND company_id = p_company FOR UPDATE;
    IF NOT FOUND OR rl.return_case_id <> p_case THEN
      RAISE EXCEPTION 'BR12: return line % belongs to another RMA', e->>'return_line_id';
    END IF;
    IF rl.status <> 'AUTHORISED' THEN RAISE EXCEPTION 'BR12: return line is %, not AUTHORISED', rl.status; END IF;
    v_qty := (e->>'qty')::numeric;
    IF v_qty IS NULL OR v_qty <= 0 THEN RAISE EXCEPTION 'BR12: received quantity must be > 0'; END IF;
    SELECT COALESCE(sum(received_qty), 0) INTO v_done FROM br12_receipt_lines WHERE return_line_id = rl.id;
    IF v_done + v_qty > rl.authorised_qty - rl.closed_short_qty THEN
      RAISE EXCEPTION 'BR12: over-receipt -- % already received + % exceeds the authorised % (less closed-short %)',
        v_done, v_qty, rl.authorised_qty, rl.closed_short_qty;
    END IF;
    INSERT INTO br12_receipt_lines(company_id, receipt_id, return_line_id, received_qty, receipt_condition, serial_observed,
       accessories_observed, discrepancy_note)
    VALUES (p_company, v_id, rl.id, v_qty, COALESCE(e->>'condition','UNKNOWN'), NULLIF(e->>'serial',''),
       COALESCE(e->'accessories', '[]'::jsonb), NULLIF(e->>'discrepancy',''));
  END LOOP;
  PERFORM br12_leave();
  RETURN v_id;
END $$;

CREATE OR REPLACE FUNCTION br12_add_evidence(p_company uuid, p_actor uuid, p_case uuid, p_receipt_line uuid,
  p_kind text, p_uri text, p_name text)
RETURNS uuid LANGUAGE plpgsql AS $$
DECLARE v_id uuid; v_status text;
BEGIN
  SELECT status INTO v_status FROM br12_return_cases WHERE id = p_case AND company_id = p_company;
  IF v_status IS NULL THEN RAISE EXCEPTION 'BR12: return case not found in this company'; END IF;
  IF v_status IN ('CLOSED','CANCELLED') THEN RAISE EXCEPTION 'BR12: the return case is %', v_status; END IF;
  IF p_kind = 'RECEIPT_PHOTO' THEN
    PERFORM br12_assert_role(p_company, p_actor, 'PURCHASE', 'add a receipt photo');
    IF NOT EXISTS (SELECT 1 FROM br12_receipt_lines rl JOIN br12_return_receipts r ON r.id = rl.receipt_id
                    WHERE rl.id = p_receipt_line AND r.return_case_id = p_case) THEN
      RAISE EXCEPTION 'BR12: receipt line is not on this return case';
    END IF;
  ELSIF NOT (br08_has_role(p_company, p_actor, 'SALES') OR br08_has_role(p_company, p_actor, 'PURCHASE')
             OR br08_has_role(p_company, p_actor, 'ENGINEER')) THEN
    RAISE EXCEPTION 'BR12: only Sales, Purchase or an Engineer can add return evidence';
  END IF;
  PERFORM br12_enter();
  INSERT INTO br12_return_evidence(company_id, return_case_id, receipt_line_id, evidence_kind, file_uri, file_name, recorded_by_id)
  VALUES (p_company, p_case, CASE WHEN p_kind = 'RECEIPT_PHOTO' THEN p_receipt_line END, p_kind, p_uri, p_name, p_actor)
  RETURNING id INTO v_id;
  PERFORM br12_leave();
  RETURN v_id;
END $$;

CREATE OR REPLACE FUNCTION br12_remove_evidence(p_company uuid, p_actor uuid, p_evidence uuid)
RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  PERFORM br12_assert_role(p_company, p_actor, 'PURCHASE', 'remove return evidence');
  IF NOT EXISTS (SELECT 1 FROM br12_return_evidence WHERE id = p_evidence AND company_id = p_company) THEN
    RAISE EXCEPTION 'BR12: evidence not found in this company';
  END IF;
  PERFORM br12_enter();
  DELETE FROM br12_return_evidence WHERE id = p_evidence;
  PERFORM br12_leave();
END $$;

-- Verify a receipt (PURCHASE): every line needs >= 1 RECEIPT_PHOTO, then each line is posted to the ledger
-- (RECEIPT into QUARANTINE, idempotent). The line becomes QUARANTINED only with the journal id (acknowledgement).
CREATE OR REPLACE FUNCTION br12_verify_receipt(p_company uuid, p_actor uuid, p_receipt uuid)
RETURNS void LANGUAGE plpgsql AS $$
DECLARE r br12_return_receipts%ROWTYPE; rl record; v_loc uuid; v_jid uuid; v_post uuid;
BEGIN
  PERFORM br12_assert_role(p_company, p_actor, 'PURCHASE', 'verify a customer return receipt');
  SELECT * INTO r FROM br12_return_receipts WHERE id = p_receipt AND company_id = p_company FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'BR12: return receipt not found in this company'; END IF;
  IF r.status <> 'RECEIVED' THEN RAISE EXCEPTION 'BR12: return receipt is already %', r.status; END IF;
  FOR rl IN SELECT x.*, l.item_id, l.uom FROM br12_receipt_lines x JOIN br12_return_lines l ON l.id = x.return_line_id
             WHERE x.receipt_id = p_receipt ORDER BY x.id LOOP
    IF NOT EXISTS (SELECT 1 FROM br12_return_evidence e WHERE e.receipt_line_id = rl.id AND e.evidence_kind = 'RECEIPT_PHOTO') THEN
      RAISE EXCEPTION 'BR12: receipt line has no condition photo (12B-03: one photo per physical return line)';
    END IF;
  END LOOP;
  SELECT id INTO v_loc FROM fdn_inventory_locations WHERE company_id = p_company AND role = 'QUARANTINE' AND is_active LIMIT 1;
  IF v_loc IS NULL THEN RAISE EXCEPTION 'BR12: no active QUARANTINE location configured for this company'; END IF;
  PERFORM br12_enter();
  FOR rl IN SELECT x.*, l.item_id, l.uom FROM br12_receipt_lines x JOIN br12_return_lines l ON l.id = x.return_line_id
             WHERE x.receipt_id = p_receipt ORDER BY x.id LOOP
    INSERT INTO br12_inventory_postings(company_id, receipt_line_id, movement, qty, idempotency_key)
    VALUES (p_company, rl.id, 'RETURN_QUARANTINE', rl.received_qty, 'br12-rq-' || rl.id)
    ON CONFLICT (company_id, idempotency_key) DO NOTHING;
    SELECT id INTO v_post FROM br12_inventory_postings WHERE company_id = p_company AND idempotency_key = 'br12-rq-' || rl.id;
    v_jid := fdn_post_movement(p_company, rl.item_id, rl.uom, rl.received_qty, NULL, v_loc, 'RECEIPT',
                               'BR12_RETURN_RECEIPT', rl.id, 'br12-rq-' || rl.id, p_actor);
    UPDATE br12_inventory_postings SET state = 'ACKNOWLEDGED', ledger_journal_id = v_jid, acknowledged_at = now() WHERE id = v_post;
    UPDATE br12_receipt_lines SET status = 'QUARANTINED' WHERE id = rl.id;
  END LOOP;
  UPDATE br12_return_receipts SET status = 'VERIFIED', verified_by_id = p_actor, verified_at = now() WHERE id = p_receipt;
  PERFORM br12_leave();
END $$;

CREATE OR REPLACE FUNCTION br12_record_inspection(p_company uuid, p_actor uuid, p_receipt_line uuid, p_outcome text,
  p_fault text, p_evidence text)
RETURNS uuid LANGUAGE plpgsql AS $$
DECLARE v_id uuid; v_status text;
BEGIN
  PERFORM br12_assert_role(p_company, p_actor, 'ENGINEER', 'record the technical inspection of a returned line');
  SELECT status INTO v_status FROM br12_receipt_lines WHERE id = p_receipt_line AND company_id = p_company;
  IF v_status IS NULL THEN RAISE EXCEPTION 'BR12: receipt line not found in this company'; END IF;
  IF v_status <> 'QUARANTINED' THEN
    RAISE EXCEPTION 'BR12: inspect only goods in quarantine (receipt verified with ledger acknowledgement)';
  END IF;
  IF EXISTS (SELECT 1 FROM br12_technical_inspections WHERE receipt_line_id = p_receipt_line) THEN
    RAISE EXCEPTION 'BR12: this receipt line is already inspected';
  END IF;
  PERFORM br12_enter();
  INSERT INTO br12_technical_inspections(company_id, receipt_line_id, inspector_id, outcome, observed_fault, evidence_uri)
  VALUES (p_company, p_receipt_line, p_actor, p_outcome, p_fault, p_evidence) RETURNING id INTO v_id;
  PERFORM br12_leave();
  RETURN v_id;
END $$;

-- Short-close the unreceived remainder of an authorised line (PURCHASE) so the case can resolve.
CREATE OR REPLACE FUNCTION br12_close_line_remainder(p_company uuid, p_actor uuid, p_line uuid, p_reason text)
RETURNS void LANGUAGE plpgsql AS $$
DECLARE rl br12_return_lines%ROWTYPE; v_rcv numeric;
BEGIN
  PERFORM br12_assert_role(p_company, p_actor, 'PURCHASE', 'close the unreceived remainder of a return line');
  SELECT * INTO rl FROM br12_return_lines WHERE id = p_line AND company_id = p_company FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'BR12: return line not found in this company'; END IF;
  IF rl.status <> 'AUTHORISED' THEN RAISE EXCEPTION 'BR12: return line is %, not AUTHORISED', rl.status; END IF;
  SELECT COALESCE(sum(received_qty), 0) INTO v_rcv FROM br12_receipt_lines WHERE return_line_id = p_line;
  IF rl.authorised_qty - rl.closed_short_qty - v_rcv <= 0 THEN RAISE EXCEPTION 'BR12: nothing left to close on this line'; END IF;
  IF NULLIF(btrim(p_reason),'') IS NULL THEN RAISE EXCEPTION 'BR12: closing a remainder needs a reason'; END IF;
  PERFORM br12_enter();
  UPDATE br12_return_lines SET closed_short_qty = authorised_qty - v_rcv, closed_short_reason = p_reason WHERE id = p_line;
  PERFORM br12_leave();
END $$;

-- 9 ---------------------------------------------------------------- 12C functions
-- The live PRODUCT_SALES invoice line covering an SO line with at least p_qty still uncredited.
CREATE OR REPLACE FUNCTION br12_creditable_invoice_line(p_company uuid, p_so_line uuid, p_qty numeric)
RETURNS uuid LANGUAGE sql STABLE AS $$
  SELECT sl.id FROM br08_invoice_sales_lines sl JOIN br08_invoices i ON i.id = sl.invoice_id
   WHERE sl.company_id = p_company AND sl.sales_order_line_id = p_so_line AND i.invoice_status <> 'CANCELLED'
     AND sl.quantity - br08_sales_line_credited_qty(sl.id)
         - COALESCE((SELECT sum(cr.qty) FROM br12_credit_requests cr
                      WHERE cr.invoice_sales_line_id = sl.id AND cr.br08_credit_note_id IS NULL), 0) >= p_qty
   ORDER BY i.issued_at, sl.line_no LIMIT 1;
$$;

-- Disposition (PURCHASE): only for quarantined + inspected goods. RESTOCK / REJECT post to the ledger in the same
-- transaction (idempotent) and record the journal id; CREDIT / REFUND need a live BR-08 invoice; REPLACE creates (or
-- links an advance) replacement request; REPAIR_INWARD opens a pending link to a NEW BR-02 job (never created here).
CREATE OR REPLACE FUNCTION br12_decide_disposition(p_company uuid, p_actor uuid, p_receipt_line uuid, p_kind text,
  p_qty numeric, p_reason text, p_replacement_request uuid, p_return_ref text)
RETURNS uuid LANGUAGE plpgsql AS $$
DECLARE x record; ins br12_technical_inspections%ROWTYPE; v_done numeric; v_id uuid; v_req uuid; v_loc_q uuid; v_loc_m uuid;
  v_jid uuid; v_post uuid; v_isl uuid; rr br12_replacement_requests%ROWTYPE;
BEGIN
  PERFORM br12_assert_role(p_company, p_actor, 'PURCHASE', 'decide the disposition of a returned line');
  SELECT rl.*, l.item_id, l.uom, l.sales_order_line_id, l.id AS return_line_id, c.status AS case_status, c.id AS case_id
    INTO x FROM br12_receipt_lines rl JOIN br12_return_lines l ON l.id = rl.return_line_id
    JOIN br12_return_cases c ON c.id = l.return_case_id
   WHERE rl.id = p_receipt_line AND rl.company_id = p_company FOR UPDATE OF rl;
  IF NOT FOUND THEN RAISE EXCEPTION 'BR12: receipt line not found in this company'; END IF;
  IF x.case_status <> 'AUTHORISED' THEN RAISE EXCEPTION 'BR12: the return case is %', x.case_status; END IF;
  IF x.status <> 'QUARANTINED' THEN
    RAISE EXCEPTION 'BR12: no disposition before the receipt is verified and acknowledged by the ledger (goods not yet in quarantine)';
  END IF;
  SELECT * INTO ins FROM br12_technical_inspections WHERE receipt_line_id = p_receipt_line;
  IF NOT FOUND THEN RAISE EXCEPTION 'BR12: the returned line needs the engineer technical inspection before any disposition'; END IF;
  IF p_qty IS NULL OR p_qty <= 0 THEN RAISE EXCEPTION 'BR12: disposition quantity must be > 0'; END IF;
  SELECT COALESCE(sum(qty), 0) INTO v_done FROM br12_dispositions WHERE receipt_line_id = p_receipt_line;
  IF v_done + p_qty > x.received_qty THEN
    RAISE EXCEPTION 'BR12: dispositions (% already + %) exceed the received quantity %', v_done, p_qty, x.received_qty;
  END IF;
  IF p_kind = 'RESTOCK' AND ins.outcome NOT IN ('NO_FAULT','RETURNABLE') THEN
    RAISE EXCEPTION 'BR12: saleable restock needs an inspection outcome NO_FAULT or RETURNABLE (got %)', ins.outcome;
  END IF;
  IF p_kind = 'REPAIR_INWARD' AND ins.outcome <> 'REPAIR_REQUIRED' THEN
    RAISE EXCEPTION 'BR12: repair inward needs an inspection outcome REPAIR_REQUIRED (got %)', ins.outcome;
  END IF;
  IF p_kind IN ('CREDIT','REFUND') THEN
    v_isl := br12_creditable_invoice_line(p_company, x.sales_order_line_id, p_qty);
    IF v_isl IS NULL THEN
      RAISE EXCEPTION 'BR12: no issued BR-08 invoice with % uncredited on this sales order line -- credit / refund is held until the original invoice is verified (12C-07)', p_qty;
    END IF;
  END IF;
  PERFORM br12_enter();
  IF p_kind = 'REPLACE' THEN
    IF p_replacement_request IS NOT NULL THEN
      SELECT * INTO rr FROM br12_replacement_requests WHERE id = p_replacement_request AND company_id = p_company;
      IF NOT FOUND OR rr.return_line_id <> x.return_line_id OR rr.advance_exception_id IS NULL THEN
        RAISE EXCEPTION 'BR12: the advance replacement request is not for this return line';
      END IF;
      IF rr.qty <> p_qty THEN RAISE EXCEPTION 'BR12: the disposition quantity must equal the advance replacement quantity %', rr.qty; END IF;
      v_req := rr.id;
    ELSE
      INSERT INTO br12_replacement_requests(company_id, return_line_id, qty, requested_by_id)
      VALUES (p_company, x.return_line_id, p_qty, p_actor) RETURNING id INTO v_req;
    END IF;
  END IF;
  INSERT INTO br12_dispositions(company_id, receipt_line_id, inspection_id, disposition, qty, reason, replacement_request_id,
     return_to_customer_ref, decided_by_id)
  VALUES (p_company, p_receipt_line, ins.id, p_kind, p_qty, p_reason, v_req, p_return_ref, p_actor) RETURNING id INTO v_id;
  IF p_kind IN ('RESTOCK','REJECT') THEN
    SELECT id INTO v_loc_q FROM fdn_inventory_locations WHERE company_id = p_company AND role = 'QUARANTINE' AND is_active LIMIT 1;
    SELECT id INTO v_loc_m FROM fdn_inventory_locations WHERE company_id = p_company AND role = 'MAIN_STORE' AND is_active LIMIT 1;
    IF v_loc_q IS NULL OR (p_kind = 'RESTOCK' AND v_loc_m IS NULL) THEN
      RAISE EXCEPTION 'BR12: QUARANTINE / MAIN_STORE location missing for this company';
    END IF;
    INSERT INTO br12_inventory_postings(company_id, receipt_line_id, disposition_id, movement, qty, idempotency_key)
    VALUES (p_company, p_receipt_line, v_id, CASE p_kind WHEN 'RESTOCK' THEN 'RESTOCK' ELSE 'RETURN_TO_CUSTOMER' END, p_qty,
            'br12-d-' || v_id) RETURNING id INTO v_post;
    IF p_kind = 'RESTOCK' THEN
      v_jid := fdn_post_movement(p_company, x.item_id, x.uom, p_qty, v_loc_q, v_loc_m, 'TRANSFER', 'BR12_RETURN_RESTOCK',
                                 v_id, 'br12-d-' || v_id, p_actor);
    ELSE
      v_jid := fdn_post_movement(p_company, x.item_id, x.uom, p_qty, v_loc_q, NULL, 'ISSUE', 'BR12_RETURN_REJECT',
                                 v_id, 'br12-d-' || v_id, p_actor);
    END IF;
    UPDATE br12_inventory_postings SET state = 'ACKNOWLEDGED', ledger_journal_id = v_jid, acknowledged_at = now() WHERE id = v_post;
  ELSIF p_kind IN ('CREDIT','REFUND') THEN
    INSERT INTO br12_credit_requests(company_id, disposition_id, invoice_id, invoice_sales_line_id, qty, requested_by_id)
    SELECT p_company, v_id, sl.invoice_id, sl.id, p_qty, p_actor FROM br08_invoice_sales_lines sl WHERE sl.id = v_isl;
  ELSIF p_kind = 'REPAIR_INWARD' THEN
    INSERT INTO br12_repair_links(company_id, disposition_id) VALUES (p_company, v_id);
  END IF;
  PERFORM br12_leave();
  RETURN v_id;
END $$;

-- Advance replacement (before the return arrives): Sales / Purchase request, the configured REPLACEMENT_APPROVAL role
-- decides; approval creates the replacement request the BR-11 adapter can ship.
CREATE OR REPLACE FUNCTION br12_request_advance_replacement(p_company uuid, p_actor uuid, p_line uuid, p_qty numeric,
  p_explanation text, p_consent text, p_risk text)
RETURNS uuid LANGUAGE plpgsql AS $$
DECLARE rl br12_return_lines%ROWTYPE; v_id uuid; v_used numeric;
BEGIN
  IF NOT (br08_has_role(p_company, p_actor, 'SALES') OR br08_has_role(p_company, p_actor, 'PURCHASE')) THEN
    RAISE EXCEPTION 'BR12: only an active Sales or Purchase employee can request an advance replacement';
  END IF;
  SELECT * INTO rl FROM br12_return_lines WHERE id = p_line AND company_id = p_company FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'BR12: return line not found in this company'; END IF;
  IF rl.status <> 'AUTHORISED' THEN RAISE EXCEPTION 'BR12: advance replacement needs an AUTHORISED RMA line'; END IF;
  SELECT COALESCE(sum(qty), 0) INTO v_used FROM br12_advance_replacement_exceptions WHERE return_line_id = p_line AND status <> 'REJECTED';
  IF p_qty IS NULL OR p_qty <= 0 OR v_used + p_qty > rl.authorised_qty THEN
    RAISE EXCEPTION 'BR12: advance replacement quantity must be > 0 and within the authorised quantity';
  END IF;
  PERFORM br12_enter();
  INSERT INTO br12_advance_replacement_exceptions(company_id, return_line_id, qty, explanation, customer_consent_uri,
     commercial_risk_reference, requested_by_id)
  VALUES (p_company, p_line, p_qty, p_explanation, p_consent, p_risk, p_actor) RETURNING id INTO v_id;
  PERFORM br12_leave();
  RETURN v_id;
END $$;

CREATE OR REPLACE FUNCTION br12_decide_advance_replacement(p_company uuid, p_actor uuid, p_exception uuid, p_decision text, p_reason text)
RETURNS uuid LANGUAGE plpgsql AS $$
DECLARE x br12_advance_replacement_exceptions%ROWTYPE; v_role text; v_req uuid;
BEGIN
  SELECT * INTO x FROM br12_advance_replacement_exceptions WHERE id = p_exception AND company_id = p_company FOR UPDATE;
  IF NOT FOUND OR x.status <> 'PENDING' THEN RAISE EXCEPTION 'BR12: pending advance-replacement exception not found in this company'; END IF;
  IF p_decision NOT IN ('APPROVED','REJECTED') THEN RAISE EXCEPTION 'BR12: invalid decision %', p_decision; END IF;
  v_role := br12_assert_configured_role(p_company, 'ADVANCE_REPLACEMENT', p_actor, 'advance replacement approval (REPLACEMENT_APPROVAL)');
  IF x.requested_by_id = p_actor THEN RAISE EXCEPTION 'BR12: the requester cannot approve their own advance replacement'; END IF;
  PERFORM br12_enter();
  UPDATE br12_advance_replacement_exceptions SET status = p_decision, decided_by_id = p_actor, decided_at = now(),
         decision_reason = p_reason, approver_role_code = v_role WHERE id = p_exception;
  IF p_decision = 'APPROVED' THEN
    INSERT INTO br12_replacement_requests(company_id, return_line_id, advance_exception_id, qty, requested_by_id)
    VALUES (p_company, x.return_line_id, x.id, x.qty, p_actor) RETURNING id INTO v_req;
  END IF;
  PERFORM br12_leave();
  RETURN v_req;
END $$;

-- Finance issues the BR-08 SALES_RETURN credit note for a credit request (CREDIT or REFUND disposition).
CREATE OR REPLACE FUNCTION br12_fulfil_credit_request(p_company uuid, p_actor uuid, p_request uuid, p_reason text)
RETURNS uuid LANGUAGE plpgsql AS $$
DECLARE cr br12_credit_requests%ROWTYPE; v_cn uuid; v_rma text;
BEGIN
  SELECT * INTO cr FROM br12_credit_requests WHERE id = p_request AND company_id = p_company FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'BR12: credit request not found in this company'; END IF;
  IF cr.br08_credit_note_id IS NOT NULL THEN RAISE EXCEPTION 'BR12: the credit note for this request is already issued'; END IF;
  IF NOT br08_has_role(p_company, p_actor, 'FINANCE') THEN RAISE EXCEPTION 'BR08: only Finance can raise a credit note'; END IF;
  SELECT c.rma_number INTO v_rma FROM br12_dispositions d JOIN br12_receipt_lines rl ON rl.id = d.receipt_line_id
    JOIN br12_return_lines l ON l.id = rl.return_line_id JOIN br12_return_cases c ON c.id = l.return_case_id WHERE d.id = cr.disposition_id;
  v_cn := br08_issue_sales_return_credit_note(p_company, p_actor, cr.invoice_id,
            jsonb_build_array(jsonb_build_object('invoice_sales_line_id', cr.invoice_sales_line_id, 'quantity', cr.qty)),
            COALESCE(NULLIF(btrim(p_reason),''), 'Sales return ' || v_rma));
  PERFORM br12_enter();
  UPDATE br12_credit_requests SET br08_credit_note_id = v_cn, issued_by_id = p_actor, issued_at = now() WHERE id = p_request;
  PERFORM br12_leave();
  RETURN v_cn;
END $$;

-- Link a genuine repair inward (PURCHASE): the NEW job must be the case customer's, created by BR-02 after the return
-- was received. BR-12 never creates the JIN / Job.
CREATE OR REPLACE FUNCTION br12_link_repair_job(p_company uuid, p_actor uuid, p_link uuid, p_job uuid)
RETURNS void LANGUAGE plpgsql AS $$
DECLARE k br12_repair_links%ROWTYPE; v_customer uuid; v_received timestamptz; v_job_created timestamptz;
BEGIN
  PERFORM br12_assert_role(p_company, p_actor, 'PURCHASE', 'link a repair inward');
  SELECT * INTO k FROM br12_repair_links WHERE id = p_link AND company_id = p_company FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'BR12: repair link not found in this company'; END IF;
  IF k.service_job_id IS NOT NULL THEN RAISE EXCEPTION 'BR12: a repair job is already linked'; END IF;
  SELECT c.customer_id, r.received_at INTO v_customer, v_received FROM br12_dispositions d
    JOIN br12_receipt_lines rl ON rl.id = d.receipt_line_id JOIN br12_return_receipts r ON r.id = rl.receipt_id
    JOIN br12_return_cases c ON c.id = r.return_case_id WHERE d.id = k.disposition_id;
  SELECT created_at INTO v_job_created FROM service_jobs WHERE id = p_job AND company_id = p_company;
  IF v_job_created IS NULL THEN RAISE EXCEPTION 'BR12: job not found in this company'; END IF;
  IF br08_job_customer(p_job) IS DISTINCT FROM v_customer THEN RAISE EXCEPTION 'BR12: the repair job belongs to a different customer'; END IF;
  IF v_job_created < v_received THEN
    RAISE EXCEPTION 'BR12: link a NEW BR-02 job created after the return was received (genuine repair inward)';
  END IF;
  PERFORM br12_enter();
  UPDATE br12_repair_links SET service_job_id = p_job, linked_by_id = p_actor, linked_at = now() WHERE id = p_link;
  PERFORM br12_leave();
END $$;

CREATE OR REPLACE FUNCTION br12_record_communication(p_company uuid, p_actor uuid, p_case uuid, p_kind text, p_channel text,
  p_recipient text, p_summary text, p_evidence text)
RETURNS uuid LANGUAGE plpgsql AS $$
DECLARE v_id uuid; v_status text;
BEGIN
  PERFORM br12_assert_role(p_company, p_actor, 'SALES', 'record a customer communication');
  SELECT status INTO v_status FROM br12_return_cases WHERE id = p_case AND company_id = p_company;
  IF v_status IS NULL THEN RAISE EXCEPTION 'BR12: return case not found in this company'; END IF;
  IF v_status = 'CLOSED' THEN RAISE EXCEPTION 'BR12: the return case is CLOSED'; END IF;
  PERFORM br12_enter();
  INSERT INTO br12_communications(company_id, return_case_id, kind, channel, recipient, summary, evidence_uri, sent_by_id)
  VALUES (p_company, p_case, p_kind, p_channel, p_recipient, p_summary, p_evidence, p_actor) RETURNING id INTO v_id;
  PERFORM br12_leave();
  RETURN v_id;
END $$;

-- Is a disposition's handoff done? Verified independently against the owning module's rows (ledger journal, BR-11
-- replacement outward, BR-08 credit note / refunds, BR-02 job), never against a BR-12 status flag.
CREATE OR REPLACE FUNCTION br12_disposition_done(p_disposition uuid)
RETURNS boolean LANGUAGE plpgsql STABLE AS $$
DECLARE d br12_dispositions%ROWTYPE; v_cn uuid; v_total bigint; v_refunded bigint;
BEGIN
  SELECT * INTO d FROM br12_dispositions WHERE id = p_disposition;
  IF d.disposition IN ('QUARANTINE','REFURBISH') THEN RETURN true; END IF;
  IF d.disposition IN ('RESTOCK','REJECT') THEN
    RETURN EXISTS (SELECT 1 FROM br12_inventory_postings p JOIN fdn_inventory_journal j ON j.id = p.ledger_journal_id
                    WHERE p.disposition_id = d.id AND p.state = 'ACKNOWLEDGED' AND j.status = 'POSTED' AND j.qty = d.qty);
  END IF;
  IF d.disposition = 'REPLACE' THEN
    RETURN EXISTS (SELECT 1 FROM br11_replacement_outwards o JOIN fdn_inventory_journal j ON j.id = o.ledger_issue_journal_id
                    WHERE o.br12_replacement_request_id = d.replacement_request_id AND o.status IN ('DISPATCHED','DELIVERED')
                      AND j.status = 'POSTED' AND o.company_id = d.company_id);
  END IF;
  IF d.disposition IN ('CREDIT','REFUND') THEN
    SELECT cn.id, cn.total_paise INTO v_cn, v_total FROM br12_credit_requests cr JOIN br08_credit_notes cn ON cn.id = cr.br08_credit_note_id
     WHERE cr.disposition_id = d.id AND cn.reason_code = 'SALES_RETURN' AND cn.company_id = d.company_id;
    IF v_cn IS NULL THEN RETURN false; END IF;
    IF d.disposition = 'CREDIT' THEN RETURN true; END IF;
    SELECT COALESCE(sum(amount_paise), 0) INTO v_refunded FROM br08_customer_refunds WHERE credit_note_id = v_cn;
    RETURN v_refunded = v_total;
  END IF;
  IF d.disposition = 'REPAIR_INWARD' THEN
    RETURN EXISTS (SELECT 1 FROM br12_repair_links k JOIN service_jobs j ON j.id = k.service_job_id
                    WHERE k.disposition_id = d.id AND j.company_id = d.company_id);
  END IF;
  RETURN false;
END $$;

-- Reason the case cannot close yet (NULL = closable).
CREATE OR REPLACE FUNCTION br12_closure_blocker(p_case uuid)
RETURNS text LANGUAGE plpgsql STABLE AS $$
DECLARE c br12_return_cases%ROWTYPE; ln record; v_rcv numeric; v_last timestamptz; v_n integer;
BEGIN
  SELECT * INTO c FROM br12_return_cases WHERE id = p_case;
  IF c.status IN ('CLOSED','CANCELLED') THEN RETURN 'case is ' || c.status; END IF;
  IF c.status IN ('REGISTERED','ON_HOLD') THEN RETURN 'the return request is not decided yet'; END IF;
  IF c.status = 'REJECTED' THEN
    IF EXISTS (SELECT 1 FROM br12_return_receipts WHERE return_case_id = p_case) THEN
      RETURN 'a rejected request cannot have physical receipts';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM br12_communications WHERE return_case_id = p_case
                     AND kind IN ('REJECTION','OUTCOME','CLOSURE') AND sent_at >= c.decided_at) THEN
      RETURN 'Sales has not communicated the rejection to the customer';
    END IF;
    RETURN NULL;
  END IF;
  -- AUTHORISED
  IF EXISTS (SELECT 1 FROM br12_return_receipts WHERE return_case_id = p_case AND status <> 'VERIFIED') THEN
    RETURN 'a return receipt is not verified (photos + ledger acknowledgement)';
  END IF;
  FOR ln IN SELECT * FROM br12_return_lines WHERE return_case_id = p_case LOOP
    SELECT COALESCE(sum(received_qty), 0) INTO v_rcv FROM br12_receipt_lines WHERE return_line_id = ln.id;
    IF v_rcv + ln.closed_short_qty < ln.authorised_qty THEN
      RETURN 'a return line is not fully received or closed short';
    END IF;
  END LOOP;
  SELECT count(*) INTO v_n FROM br12_receipt_lines rl JOIN br12_return_lines l ON l.id = rl.return_line_id
   WHERE l.return_case_id = p_case
     AND rl.received_qty > COALESCE((SELECT sum(qty) FROM br12_dispositions d WHERE d.receipt_line_id = rl.id), 0);
  IF v_n > 0 THEN RETURN 'a received line has no disposition for all of its quantity'; END IF;
  IF EXISTS (SELECT 1 FROM br12_dispositions d JOIN br12_receipt_lines rl ON rl.id = d.receipt_line_id
              JOIN br12_return_lines l ON l.id = rl.return_line_id
             WHERE l.return_case_id = p_case AND NOT br12_disposition_done(d.id)) THEN
    RETURN 'a disposition handoff is not verified (ledger / BR-11 replacement / BR-08 credit note or refund / BR-02 repair job)';
  END IF;
  SELECT max(d.decided_at) INTO v_last FROM br12_dispositions d JOIN br12_receipt_lines rl ON rl.id = d.receipt_line_id
    JOIN br12_return_lines l ON l.id = rl.return_line_id WHERE l.return_case_id = p_case;
  IF NOT EXISTS (SELECT 1 FROM br12_communications WHERE return_case_id = p_case AND kind IN ('OUTCOME','CLOSURE')
                   AND sent_at >= COALESCE(v_last, c.decided_at)) THEN
    RETURN 'Sales has not communicated the outcome to the customer';
  END IF;
  RETURN NULL;
END $$;

-- Close (PURCHASE). Never touches BR-11 orders or BR-08 documents.
CREATE OR REPLACE FUNCTION br12_close_case(p_company uuid, p_actor uuid, p_case uuid, p_reason text)
RETURNS void LANGUAGE plpgsql AS $$
DECLARE v_block text;
BEGIN
  PERFORM br12_assert_role(p_company, p_actor, 'PURCHASE', 'close a return case');
  PERFORM 1 FROM br12_return_cases WHERE id = p_case AND company_id = p_company FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'BR12: return case not found in this company'; END IF;
  v_block := br12_closure_blocker(p_case);
  IF v_block IS NOT NULL THEN RAISE EXCEPTION 'BR12: cannot close -- %', v_block; END IF;
  IF NULLIF(btrim(p_reason),'') IS NULL THEN RAISE EXCEPTION 'BR12: closure needs a reason'; END IF;
  PERFORM br12_enter();
  UPDATE br12_return_cases SET status = 'CLOSED', closed_by_id = p_actor, closed_at = now(), closure_reason = p_reason WHERE id = p_case;
  PERFORM br12_leave();
END $$;

-- 10 --------------------------------------------------------------- BR-11 adapter functions
CREATE OR REPLACE FUNCTION br11_create_replacement_outward(p_company uuid, p_actor uuid, p_request uuid, p_mode text,
  p_mode_note text, p_recipient text, p_address text, p_carrier text)
RETURNS uuid LANGUAGE plpgsql AS $$
DECLARE r br12_replacement_requests%ROWTYPE; rl br12_return_lines%ROWTYPE; v_customer uuid; v_id uuid;
BEGIN
  IF NOT br08_has_role(p_company, p_actor, 'PURCHASE') THEN RAISE EXCEPTION 'BR11: only Purchase creates a replacement outward'; END IF;
  SELECT * INTO r FROM br12_replacement_requests WHERE id = p_request AND company_id = p_company;
  IF NOT FOUND THEN RAISE EXCEPTION 'BR11: replacement request not found in this company'; END IF;
  SELECT * INTO rl FROM br12_return_lines WHERE id = r.return_line_id;
  SELECT so.customer_id INTO v_customer FROM br11_sales_orders so JOIN br11_sales_order_lines l ON l.sales_order_id = so.id
   WHERE l.id = rl.sales_order_line_id;
  PERFORM br12_enter();
  INSERT INTO br11_replacement_outwards(company_id, br12_replacement_request_id, original_sales_order_line_id, customer_id,
     item_id, uom, qty, dispatch_mode, recipient_name, destination_address, carrier_name, created_by_id)
  VALUES (p_company, p_request, rl.sales_order_line_id, v_customer, rl.item_id, rl.uom, r.qty, p_mode, p_recipient, p_address,
     p_carrier, p_actor) RETURNING id INTO v_id;
  PERFORM br12_leave();
  RETURN v_id;
END $$;

-- Dispatch: evidence first, then reserve (confirmed stock) + ISSUE out of MAIN_STORE through the ledger, idempotent.
CREATE OR REPLACE FUNCTION br11_dispatch_replacement_outward(p_company uuid, p_actor uuid, p_outward uuid, p_packing text,
  p_custody text, p_tracking text)
RETURNS void LANGUAGE plpgsql AS $$
DECLARE o br11_replacement_outwards%ROWTYPE; v_loc uuid; v_res uuid; v_jid uuid;
BEGIN
  IF NOT br08_has_role(p_company, p_actor, 'PURCHASE') THEN RAISE EXCEPTION 'BR11: only Purchase dispatches a replacement'; END IF;
  SELECT * INTO o FROM br11_replacement_outwards WHERE id = p_outward AND company_id = p_company FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'BR11: replacement outward not found in this company'; END IF;
  IF o.status <> 'DRAFT' THEN RAISE EXCEPTION 'BR11: replacement outward is already %', o.status; END IF;
  IF NULLIF(btrim(p_packing),'') IS NULL OR NULLIF(btrim(p_custody),'') IS NULL THEN
    RAISE EXCEPTION 'BR11: dispatch needs the packing photo and the custody handover evidence';
  END IF;
  SELECT id INTO v_loc FROM fdn_inventory_locations WHERE company_id = p_company AND role = 'MAIN_STORE' AND is_active LIMIT 1;
  IF v_loc IS NULL THEN RAISE EXCEPTION 'BR11: no active MAIN_STORE location configured for this company'; END IF;
  v_res := fdn_reserve(p_company, o.item_id, o.qty, 'BR11_REPLACEMENT_RESERVATION', o.id, 'br11-rr-' || o.id, p_actor, NULL);
  v_jid := fdn_post_movement(p_company, o.item_id, o.uom, o.qty, v_loc, NULL, 'ISSUE', 'BR11_REPLACEMENT_ISSUE', o.id,
                             'br11-ri-' || o.id, p_actor);
  PERFORM fdn_release_reservation(v_res, 'CONSUMED');
  PERFORM br12_enter();
  UPDATE br11_replacement_outwards SET status = 'DISPATCHED', outward_number = br12_next_number(p_company, 'ROUT'),
         packing_photo_uri = p_packing, custody_handover_evidence_uri = p_custody, tracking_reference = p_tracking,
         ledger_reservation_id = v_res, ledger_issue_journal_id = v_jid, dispatched_by_id = p_actor, dispatched_at = now()
   WHERE id = p_outward;
  PERFORM br12_leave();
END $$;

CREATE OR REPLACE FUNCTION br11_record_replacement_delivery(p_company uuid, p_actor uuid, p_outward uuid, p_delivered_at timestamptz,
  p_received_by text, p_pod text)
RETURNS void LANGUAGE plpgsql AS $$
DECLARE o br11_replacement_outwards%ROWTYPE;
BEGIN
  IF NOT br08_has_role(p_company, p_actor, 'PURCHASE') THEN RAISE EXCEPTION 'BR11: only Purchase records replacement delivery'; END IF;
  SELECT * INTO o FROM br11_replacement_outwards WHERE id = p_outward AND company_id = p_company FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'BR11: replacement outward not found in this company'; END IF;
  IF o.status <> 'DISPATCHED' THEN RAISE EXCEPTION 'BR11: only a dispatched replacement can be delivered (it is %)', o.status; END IF;
  IF p_delivered_at < o.dispatched_at OR p_delivered_at > now() THEN RAISE EXCEPTION 'BR11: delivery time must be between dispatch and now'; END IF;
  PERFORM br12_enter();
  UPDATE br11_replacement_outwards SET status = 'DELIVERED', delivered_at = p_delivered_at, received_by_name = p_received_by,
         pod_uri = p_pod, delivery_recorded_by_id = p_actor WHERE id = p_outward;
  PERFORM br12_leave();
END $$;
