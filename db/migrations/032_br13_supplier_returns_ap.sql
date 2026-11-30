-- =============================================================================
-- 032 -- BR-13 supplier returns & AP recovery (13A request -> authorisation, 13B outward -> supplier acknowledgement ->
-- replacement GRN, 13C remedy -> AP recovery -> closure) + the BR-06 supplier-return SOURCE tables + replacement GRN
-- + a SEPARATE BR-08 supplier-AP adapter (no customer-AR table is reused).
--
-- Source: BR-13 Rev01 client review package (SOPs 13A/B/C, decision register 13A-01..13C-10 accepted + 15 pending gates,
-- BR-06 / BR-08 adapter proposals; "CLIENT REVIEW / NOT APPROVED"). The package's fresh-staging SQL is NOT applied.
-- Mapping to THIS schema:
--   package                                  -> here
--   br06 supplier return header / lines      -> br06_supplier_returns / br06_supplier_return_lines (NEW, BR-06 owned):
--                                               source GRN line + source location + qty. Their UUID is the source identity.
--   BR-06 return-line write guard            -> br06_return_line_eligible() (aggregate <= GRN quantities, under row lock)
--                                               + frozen after authorisation (br13 ctx guard + functions)
--   replacement receipt                      -> a NEW br06_grns / br06_grn_lines row (br06_create_replacement_grn) with
--                                               br06_grn_lines.replacement_of_return_line_id; photo gate, post and ledger
--                                               receipt are the normal BR-06 path (POST /grn-lines/:id/media|post)
--   ledger VENDOR_OUTWARD                    -> fdn_post_movement movement SUPPLIER_RETURN, reference_kind
--                                               BR13_VENDOR_OUTWARD, to the SUPPLIER_RETURN location (no new movement type)
--   counters                                 -> company_number_counters kinds SRN (case) / VOUT (supplier outward)
--   audit events                             -> activity_audit_log (written by the API, as every module)
--   br08_supplier_ap_handoffs                -> br13_ap_requests (Purchase request) + br08_supplier_ap_postings (Finance
--                                               posting, BR-08 owned) against br08_supplier_invoice_refs (Finance-entered
--                                               original supplier invoice: there is no AP / payables module)
-- Ownership: BR-13 owns requests, decisions, evidence and links. Return quantities = BR-06 rows; stock = ledger
-- (fdn_post_movement / fdn_reserve, BR-13 stores the journal id it got back); credits / refunds = BR-08 supplier-AP rows.
-- BR-13 never creates a BR-02 JIN / Job ID. Every BR-13 / adapter row is written through the functions below
-- (br13.ctx guard): direct DML is refused.
--
-- CLIENT-UNCONFIRMED (hook built, unconfigured = BLOCKED, never defaulted):
--   * return authoriser   = company_policy_config.supplier_return_authority_role (027 column; seed value PURCHASE)
--   * AP officer          = company_policy_config.supplier_refund_authority_role (026; seed value FINANCE)
--   * canonical Supplier Master = company_policy_config.canonical_supplier_master_live (NEW, unset): formal claim and
--                           every AP request blocked until it is true and the PO names an ACTIVE fdn_suppliers row
--   * write-off / partial settlement = company_policy_config.supplier_writeoff_authority_role (NEW, unseeded)
--   * supplier return window (15-20 d stored) is NOT enforced (13A-04: no universal window); monetary limits not modelled
--   * SLA OFF: reads return PENDING_CONFIG. BR-10 supplier metrics: PENDING_SOURCE.
-- =============================================================================

-- 0 ---------------------------------------------------------------- config, numbering, write guard
ALTER TABLE company_policy_config ADD COLUMN canonical_supplier_master_live boolean;
ALTER TABLE company_policy_config ADD COLUMN supplier_writeoff_authority_role varchar(40)
  CHECK (supplier_writeoff_authority_role IN
    ('PURCHASE','ENGINEER','SALES','STORES_QUALITY','EXTERNAL_COORD','FINANCE','MANAGEMENT','SYSTEM_ADMIN'));

ALTER TABLE company_number_counters DROP CONSTRAINT company_number_counters_number_kind_check;
ALTER TABLE company_number_counters ADD CONSTRAINT company_number_counters_number_kind_check
  CHECK (number_kind IN ('JIN','JOB','MR','QT','PO','GRN','ASC','SE','SQ','SO','SOUT','RMA','RREC','ROUT','SRN','VOUT'));

CREATE OR REPLACE FUNCTION br13_next_number(p_company uuid, p_kind varchar)
RETURNS varchar LANGUAGE plpgsql AS $$
DECLARE v_code varchar(3); v_seq bigint;
BEGIN
  IF p_kind NOT IN ('SRN','VOUT') THEN RAISE EXCEPTION 'BR13: invalid document kind %', p_kind; END IF;
  SELECT entity_code INTO v_code FROM legal_entities WHERE id=p_company AND is_active;
  IF v_code IS NULL THEN RAISE EXCEPTION 'Company missing or inactive'; END IF;
  INSERT INTO company_number_counters(company_id,number_kind,last_value) VALUES (p_company,p_kind,1)
  ON CONFLICT (company_id,number_kind) DO UPDATE SET last_value=company_number_counters.last_value+1, changed_at=now()
  RETURNING last_value INTO v_seq;
  RETURN p_kind||'-'||v_code||'-'||lpad(v_seq::text,6,'0');
END $$;

CREATE OR REPLACE FUNCTION br13_enter() RETURNS void LANGUAGE sql AS $$ SELECT set_config('br13.ctx','on',true); $$;
CREATE OR REPLACE FUNCTION br13_leave() RETURNS void LANGUAGE sql AS $$ SELECT set_config('br13.ctx','',true); $$;
CREATE OR REPLACE FUNCTION br13_guard_direct()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF COALESCE(current_setting('br13.ctx', true), '') <> 'on' THEN
    RAISE EXCEPTION 'BR13: % rows are written only through the BR-13 / BR-06 / BR-08 adapter functions (API)', TG_TABLE_NAME;
  END IF;
  RETURN COALESCE(NEW, OLD);
END $$;

CREATE OR REPLACE FUNCTION br13_configured_role(p_company uuid, p_kind text)
RETURNS text LANGUAGE sql STABLE AS $$
  SELECT CASE p_kind
    WHEN 'RETURN' THEN (SELECT supplier_return_authority_role FROM company_policy_config WHERE company_id=p_company)
    WHEN 'AP' THEN (SELECT supplier_refund_authority_role FROM company_policy_config WHERE company_id=p_company)
    WHEN 'WRITEOFF' THEN (SELECT supplier_writeoff_authority_role FROM company_policy_config WHERE company_id=p_company)
  END;
$$;
CREATE OR REPLACE FUNCTION br13_assert_configured_role(p_company uuid, p_kind text, p_actor uuid, p_label text)
RETURNS text LANGUAGE plpgsql STABLE AS $$
DECLARE v_role text := br13_configured_role(p_company, p_kind);
BEGIN
  IF v_role IS NULL THEN
    RAISE EXCEPTION 'BR13: CLIENT-UNCONFIRMED -- no % role is configured for this company', p_label;
  END IF;
  IF NOT br08_has_role(p_company, p_actor, v_role) THEN
    RAISE EXCEPTION 'BR13: % requires the configured role % (active employee of this company)', p_label, v_role;
  END IF;
  RETURN v_role;
END $$;
CREATE OR REPLACE FUNCTION br13_assert_role(p_company uuid, p_actor uuid, p_role text, p_what text)
RETURNS void LANGUAGE plpgsql STABLE AS $$
BEGIN
  IF NOT br08_has_role(p_company, p_actor, p_role) THEN
    RAISE EXCEPTION 'BR13: only an active % employee of this company can %', p_role, p_what;
  END IF;
END $$;

CREATE OR REPLACE FUNCTION br13_location(p_company uuid, p_role text)
RETURNS uuid LANGUAGE plpgsql STABLE AS $$
DECLARE v uuid;
BEGIN
  SELECT id INTO v FROM fdn_inventory_locations WHERE company_id = p_company AND role = p_role AND is_active
   ORDER BY code LIMIT 1;
  IF v IS NULL THEN RAISE EXCEPTION 'BR13: no active % location configured for this company', p_role; END IF;
  RETURN v;
END $$;

-- 1 ---------------------------------------------------------------- BR-06 supplier-return source (BR-06 owned)
CREATE TABLE br06_supplier_returns (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES legal_entities(id),
  po_id uuid NOT NULL REFERENCES br06_supplier_purchase_orders(id),
  source_grn_id uuid NOT NULL REFERENCES br06_grns(id),
  supplier_id uuid REFERENCES fdn_suppliers(id),
  supplier_name_snapshot varchar(200) NOT NULL,
  status varchar(12) NOT NULL DEFAULT 'REQUESTED'
    CHECK (status IN ('REQUESTED','AUTHORISED','REJECTED','CANCELLED','CLOSED')),
  created_by_id uuid NOT NULL REFERENCES employees(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (company_id, id)
);
CREATE INDEX idx_br06_supplier_returns_po ON br06_supplier_returns(po_id);

CREATE TABLE br06_supplier_return_lines (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES legal_entities(id),
  supplier_return_id uuid NOT NULL REFERENCES br06_supplier_returns(id),
  line_no integer NOT NULL CHECK (line_no > 0),
  source_grn_line_id uuid NOT NULL REFERENCES br06_grn_lines(id),
  po_line_id uuid NOT NULL REFERENCES br06_po_lines(id),
  item_id uuid NOT NULL REFERENCES fdn_item_master(id),
  uom varchar(16) NOT NULL,
  -- MAIN_STORE / QUARANTINE = posted stock (ledger); UNPOSTED = received on a posted GRN line but never stocked
  -- (received - accepted - rejected - held); NOT_RECEIVED = shortage correction (ordered - received), nothing physical
  source_location varchar(12) NOT NULL CHECK (source_location IN ('MAIN_STORE','QUARANTINE','UNPOSTED','NOT_RECEIVED')),
  qty numeric(16,4) NOT NULL CHECK (qty > 0),
  status varchar(12) NOT NULL DEFAULT 'REQUESTED'
    CHECK (status IN ('REQUESTED','AUTHORISED','SHIPPED','REJECTED','CANCELLED')),
  reservation_id uuid REFERENCES fdn_inventory_reservations(id),
  linked_from_return_line_id uuid REFERENCES br06_supplier_return_lines(id),
  UNIQUE (company_id, id),
  UNIQUE (supplier_return_id, line_no),
  UNIQUE (supplier_return_id, source_grn_line_id, source_location)
);
CREATE INDEX idx_br06_return_lines_grn ON br06_supplier_return_lines(source_grn_line_id);

ALTER TABLE br06_grn_lines ADD COLUMN replacement_of_return_line_id uuid REFERENCES br06_supplier_return_lines(id);
CREATE INDEX idx_br06_grn_lines_replacement ON br06_grn_lines(replacement_of_return_line_id)
  WHERE replacement_of_return_line_id IS NOT NULL;

-- Hard limit (BR-06 quantities) for one source GRN line + location, excluding p_except (a return line id).
-- MAIN_STORE   accepted - every live BR-13 MAIN_STORE line of that GRN line
-- QUARANTINE   rejected + held - returned_quantity (legacy + BR-13 shipped) - BR-13 QUARANTINE lines not yet shipped
-- UNPOSTED     received - accepted - rejected - held - live UNPOSTED lines
-- NOT_RECEIVED PO line ordered - received on all non-replacement GRN lines of that PO line - live NOT_RECEIVED lines
-- Posted stock / unposted goods need a POSTED GRN line.
CREATE OR REPLACE FUNCTION br06_return_line_eligible(p_grn_line uuid, p_location text, p_except uuid)
RETURNS numeric LANGUAGE plpgsql STABLE AS $$
DECLARE g br06_grn_lines%ROWTYPE; v_other numeric; v_ordered numeric; v_rcv numeric;
BEGIN
  SELECT * INTO g FROM br06_grn_lines WHERE id = p_grn_line;
  IF NOT FOUND THEN RETURN 0; END IF;
  IF p_location = 'NOT_RECEIVED' THEN
    SELECT quantity INTO v_ordered FROM br06_po_lines WHERE id = g.po_line_id;
    SELECT COALESCE(sum(received_quantity), 0) INTO v_rcv FROM br06_grn_lines
     WHERE po_line_id = g.po_line_id AND replacement_of_return_line_id IS NULL;
    SELECT COALESCE(sum(qty), 0) INTO v_other FROM br06_supplier_return_lines
     WHERE po_line_id = g.po_line_id AND source_location = 'NOT_RECEIVED' AND status NOT IN ('REJECTED','CANCELLED')
       AND id IS DISTINCT FROM p_except;
    RETURN GREATEST(v_ordered - v_rcv - v_other, 0);
  END IF;
  IF g.posted_at IS NULL THEN RETURN 0; END IF;
  IF p_location = 'QUARANTINE' THEN
    -- handed-over quarantine qty is already in returned_quantity: count only what is still to ship
    SELECT COALESCE(sum(qty - br13_line_outward_qty(id, true)), 0) INTO v_other FROM br06_supplier_return_lines
     WHERE source_grn_line_id = p_grn_line AND source_location = 'QUARANTINE' AND status IN ('REQUESTED','AUTHORISED')
       AND id IS DISTINCT FROM p_except;
    RETURN GREATEST(g.rejected_quantity + g.held_quantity - g.returned_quantity - v_other, 0);
  END IF;
  SELECT COALESCE(sum(qty), 0) INTO v_other FROM br06_supplier_return_lines
   WHERE source_grn_line_id = p_grn_line AND source_location = p_location AND status NOT IN ('REJECTED','CANCELLED')
     AND id IS DISTINCT FROM p_except;
  IF p_location = 'MAIN_STORE' THEN RETURN GREATEST(g.accepted_quantity - v_other, 0); END IF;
  IF p_location = 'UNPOSTED' THEN
    RETURN GREATEST(g.received_quantity - g.accepted_quantity - g.rejected_quantity - g.held_quantity - v_other, 0);
  END IF;
  RETURN 0;
END $$;

-- Ledger custody check (13A-05): the stock must still physically be where the return says. MAIN_STORE = allocatable
-- (on hand - every ACTIVE reservation, so issued / consumed / reserved stock is excluded); QUARANTINE = on hand less
-- other authorised-but-unshipped quarantine returns of the item. NULL = sufficient. Only for an unreserved line.
CREATE OR REPLACE FUNCTION br06_return_custody_shortfall(p_line uuid)
RETURNS text LANGUAGE plpgsql STABLE AS $$
DECLARE l br06_supplier_return_lines%ROWTYPE; v_have numeric; v_other numeric;
BEGIN
  SELECT * INTO l FROM br06_supplier_return_lines WHERE id = p_line;
  IF l.source_location = 'MAIN_STORE' AND l.reservation_id IS NULL THEN
    v_have := fdn_allocatable(l.company_id, l.item_id);
    IF v_have < l.qty THEN
      RETURN format('line %s: MAIN_STORE allocatable %s < %s (issued, consumed or reserved stock cannot be returned)',
                    l.line_no, trim_scale(v_have), trim_scale(l.qty));
    END IF;
  ELSIF l.source_location = 'QUARANTINE' THEN
    SELECT COALESCE(sum(b.qty_on_hand), 0) INTO v_have FROM fdn_inventory_balances b
      JOIN fdn_inventory_locations loc ON loc.id = b.location_id
     WHERE b.company_id = l.company_id AND b.item_id = l.item_id AND loc.role = 'QUARANTINE';
    SELECT COALESCE(sum(x.qty - br13_line_outward_qty(x.id, true)), 0) INTO v_other FROM br06_supplier_return_lines x
     WHERE x.company_id = l.company_id AND x.item_id = l.item_id AND x.source_location = 'QUARANTINE'
       AND x.status = 'AUTHORISED' AND x.id <> l.id;
    IF v_have - v_other < l.qty - br13_line_outward_qty(l.id, true) THEN
      RETURN format('line %s: QUARANTINE stock %s (less %s committed to other returns) < %s',
                    l.line_no, trim_scale(v_have), trim_scale(v_other), trim_scale(l.qty));
    END IF;
  END IF;
  RETURN NULL;
END $$;

-- 2 ---------------------------------------------------------------- BR-13 cases (13A)
CREATE TABLE br13_cases (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES legal_entities(id),
  case_number varchar(30) UNIQUE,
  br06_supplier_return_id uuid NOT NULL UNIQUE REFERENCES br06_supplier_returns(id),
  po_id uuid NOT NULL REFERENCES br06_supplier_purchase_orders(id),
  source_grn_id uuid NOT NULL REFERENCES br06_grns(id),
  supplier_id uuid REFERENCES fdn_suppliers(id),
  supplier_name_snapshot varchar(200) NOT NULL,
  linked_from_case_id uuid REFERENCES br13_cases(id),
  problem_description text NOT NULL CHECK (NULLIF(btrim(problem_description),'') IS NOT NULL),
  status varchar(12) NOT NULL DEFAULT 'REGISTERED'
    CHECK (status IN ('REGISTERED','ON_HOLD','AUTHORISED','REJECTED','CANCELLED','CLOSED')),
  hold_reason text,
  registered_by_id uuid NOT NULL REFERENCES employees(id),
  registered_at timestamptz NOT NULL DEFAULT now(),
  decided_by_id uuid REFERENCES employees(id), decided_at timestamptz, decision_reason text, approver_role_code varchar(40),
  closed_by_id uuid REFERENCES employees(id), closed_at timestamptz, closure_reason text, closure_review_evidence_uri text,
  UNIQUE (company_id, id),
  CHECK (status NOT IN ('AUTHORISED','CLOSED') OR (case_number IS NOT NULL AND decided_by_id IS NOT NULL)),
  CHECK (status <> 'ON_HOLD' OR NULLIF(btrim(hold_reason),'') IS NOT NULL),
  CHECK (status <> 'CLOSED' OR (closed_by_id IS NOT NULL AND NULLIF(btrim(closure_reason),'') IS NOT NULL
                                AND NULLIF(btrim(closure_review_evidence_uri),'') IS NOT NULL))
);
CREATE INDEX idx_br13_cases_company ON br13_cases(company_id, status);

CREATE TABLE br13_case_lines (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES legal_entities(id),
  case_id uuid NOT NULL REFERENCES br13_cases(id),
  br06_return_line_id uuid NOT NULL UNIQUE REFERENCES br06_supplier_return_lines(id),
  reason_code varchar(20) NOT NULL CHECK (reason_code IN
    ('WRONG_ITEM','EXCESS','SHORTAGE_CORRECTION','DAMAGED','FAILED_INSPECTION','WARRANTY_DEFECT','OTHER')),
  narrative text NOT NULL CHECK (NULLIF(btrim(narrative),'') IS NOT NULL),
  UNIQUE (company_id, id)
);

CREATE TABLE br13_authorisation_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES legal_entities(id),
  case_id uuid NOT NULL REFERENCES br13_cases(id),
  decision varchar(10) NOT NULL CHECK (decision IN ('APPROVED','REJECTED','HOLD','AUTO_HOLD')),
  reason text NOT NULL CHECK (NULLIF(btrim(reason),'') IS NOT NULL),
  decided_by_id uuid NOT NULL REFERENCES employees(id),
  role_code varchar(40) NOT NULL,
  decided_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE br13_evidence (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES legal_entities(id),
  case_id uuid NOT NULL REFERENCES br13_cases(id),
  case_line_id uuid REFERENCES br13_case_lines(id),
  outward_line_id uuid,
  evidence_kind varchar(24) NOT NULL CHECK (evidence_kind IN
    ('DEFECT_PHOTO','PACKING_PHOTO','SUPPLIER_TERMS','SUPPLIER_INVOICE','TEST_REPORT','CORRESPONDENCE','OTHER')),
  file_uri text NOT NULL CHECK (NULLIF(btrim(file_uri),'') IS NOT NULL),
  file_name varchar(255),
  recorded_by_id uuid NOT NULL REFERENCES employees(id),
  recorded_at timestamptz NOT NULL DEFAULT now(),
  CHECK (evidence_kind <> 'DEFECT_PHOTO' OR case_line_id IS NOT NULL),
  CHECK ((evidence_kind = 'PACKING_PHOTO') = (outward_line_id IS NOT NULL))
);

CREATE TABLE br13_engineer_opinions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES legal_entities(id),
  case_line_id uuid NOT NULL REFERENCES br13_case_lines(id),
  engineer_id uuid NOT NULL REFERENCES employees(id),
  opinion varchar(20) NOT NULL CHECK (opinion IN ('SUPPLIER_DEFECT','NO_FAULT_FOUND','HANDLING_DAMAGE','INCONCLUSIVE')),
  notes text NOT NULL CHECK (NULLIF(btrim(notes),'') IS NOT NULL),
  recorded_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE br13_formal_claims (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES legal_entities(id),
  case_id uuid NOT NULL UNIQUE REFERENCES br13_cases(id),
  supplier_id uuid NOT NULL REFERENCES fdn_suppliers(id),
  claim_reference varchar(120),
  claim_evidence_uri text NOT NULL CHECK (NULLIF(btrim(claim_evidence_uri),'') IS NOT NULL),
  raised_by_id uuid NOT NULL REFERENCES employees(id),
  raised_at timestamptz NOT NULL DEFAULT now()
);

-- 3 ---------------------------------------------------------------- 13B outward, custody, ledger, acknowledgement
CREATE TABLE br13_outwards (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES legal_entities(id),
  case_id uuid NOT NULL REFERENCES br13_cases(id),
  outward_number varchar(30) NOT NULL UNIQUE,
  dispatch_mode varchar(16) NOT NULL CHECK (dispatch_mode IN ('COURIER','SUPPLIER_PICKUP','OWN_TRANSPORT','OTHER')),
  carrier varchar(120),
  tracking_reference varchar(120),
  status varchar(12) NOT NULL DEFAULT 'DRAFT' CHECK (status IN ('DRAFT','HANDED_OVER','CANCELLED')),
  created_by_id uuid NOT NULL REFERENCES employees(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  handed_over_by_id uuid REFERENCES employees(id),
  handed_over_at timestamptz,
  collected_by_name varchar(200),
  handover_evidence_uri text,
  UNIQUE (company_id, id),
  CHECK (status <> 'HANDED_OVER' OR (handed_over_by_id IS NOT NULL AND handed_over_at IS NOT NULL
         AND NULLIF(btrim(collected_by_name),'') IS NOT NULL AND NULLIF(btrim(handover_evidence_uri),'') IS NOT NULL)),
  CHECK (dispatch_mode NOT IN ('COURIER') OR status <> 'HANDED_OVER' OR NULLIF(btrim(tracking_reference),'') IS NOT NULL)
);

CREATE TABLE br13_outward_lines (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES legal_entities(id),
  outward_id uuid NOT NULL REFERENCES br13_outwards(id),
  br06_return_line_id uuid NOT NULL REFERENCES br06_supplier_return_lines(id),
  qty numeric(16,4) NOT NULL CHECK (qty > 0),
  packed_part_number varchar(120),
  packed_serial varchar(200),
  packed_qty numeric(16,4),
  packed_by_id uuid REFERENCES employees(id),
  packed_at timestamptz,
  UNIQUE (company_id, id),
  UNIQUE (outward_id, br06_return_line_id),
  CHECK ((packed_at IS NULL) = (packed_by_id IS NULL)),
  CHECK (packed_at IS NULL OR packed_qty = qty)
);
ALTER TABLE br13_evidence ADD CONSTRAINT br13_evidence_outward_line_fk
  FOREIGN KEY (outward_line_id) REFERENCES br13_outward_lines(id);

-- Ledger request + acknowledgement (journal id) for posted stock leaving to the supplier.
CREATE TABLE br13_inventory_postings (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES legal_entities(id),
  outward_line_id uuid NOT NULL UNIQUE REFERENCES br13_outward_lines(id),
  movement varchar(16) NOT NULL CHECK (movement IN ('VENDOR_OUTWARD')),
  from_location_role varchar(12) NOT NULL CHECK (from_location_role IN ('MAIN_STORE','QUARANTINE')),
  qty numeric(16,4) NOT NULL CHECK (qty > 0),
  idempotency_key varchar(120) NOT NULL,
  state varchar(12) NOT NULL CHECK (state IN ('ACKNOWLEDGED')),
  ledger_journal_id uuid NOT NULL REFERENCES fdn_inventory_journal(id),
  requested_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (company_id, idempotency_key)
);

-- Unposted rejected-GRN goods: a controlled custody release, never a stock movement.
CREATE TABLE br13_custody_releases (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES legal_entities(id),
  outward_line_id uuid NOT NULL UNIQUE REFERENCES br13_outward_lines(id),
  qty numeric(16,4) NOT NULL CHECK (qty > 0),
  released_by_id uuid NOT NULL REFERENCES employees(id),
  released_at timestamptz NOT NULL DEFAULT now(),
  collected_by_name varchar(200) NOT NULL,
  evidence_uri text NOT NULL
);

CREATE TABLE br13_supplier_acknowledgements (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES legal_entities(id),
  outward_line_id uuid NOT NULL REFERENCES br13_outward_lines(id),
  accepted_qty numeric(16,4) NOT NULL DEFAULT 0 CHECK (accepted_qty >= 0),
  rejected_qty numeric(16,4) NOT NULL DEFAULT 0 CHECK (rejected_qty >= 0),
  disputed_qty numeric(16,4) NOT NULL DEFAULT 0 CHECK (disputed_qty >= 0),
  acknowledged_on date NOT NULL,
  supplier_reference varchar(120),
  evidence_uri text NOT NULL CHECK (NULLIF(btrim(evidence_uri),'') IS NOT NULL),
  recorded_by_id uuid NOT NULL REFERENCES employees(id),
  recorded_at timestamptz NOT NULL DEFAULT now(),
  CHECK (accepted_qty + rejected_qty + disputed_qty > 0)
);

CREATE TABLE br13_disputes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES legal_entities(id),
  case_id uuid NOT NULL REFERENCES br13_cases(id),
  outward_line_id uuid REFERENCES br13_outward_lines(id),
  acknowledgement_id uuid REFERENCES br13_supplier_acknowledgements(id),
  qty numeric(16,4) CHECK (qty > 0),
  description text NOT NULL CHECK (NULLIF(btrim(description),'') IS NOT NULL),
  status varchar(10) NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN','RESOLVED')),
  raised_by_id uuid NOT NULL REFERENCES employees(id),
  raised_at timestamptz NOT NULL DEFAULT now(),
  resolved_by_id uuid REFERENCES employees(id), resolved_at timestamptz, resolution text,
  CHECK (status <> 'RESOLVED' OR (resolved_by_id IS NOT NULL AND NULLIF(btrim(resolution),'') IS NOT NULL))
);

-- 4 ---------------------------------------------------------------- 13C remedies, AP, communications
CREATE TABLE br13_remedies (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES legal_entities(id),
  case_line_id uuid NOT NULL REFERENCES br13_case_lines(id),
  remedy_kind varchar(20) NOT NULL CHECK (remedy_kind IN
    ('REPLACEMENT','ALTERNATE_PRODUCT','SUPPLIER_REPAIR','VENDOR_CREDIT','SUPPLIER_REFUND','REJECTION','PARTIAL_SETTLEMENT')),
  qty numeric(16,4) NOT NULL CHECK (qty > 0),
  amount_paise bigint CHECK (amount_paise >= 0),
  reason text NOT NULL CHECK (NULLIF(btrim(reason),'') IS NOT NULL),
  decided_by_id uuid NOT NULL REFERENCES employees(id),
  decided_at timestamptz NOT NULL DEFAULT now(),
  settlement_approved_by_id uuid REFERENCES employees(id),
  settlement_approved_at timestamptz,
  settlement_approver_role varchar(40),
  UNIQUE (company_id, id),
  CONSTRAINT br13_remedies_money_amount CHECK (remedy_kind NOT IN ('VENDOR_CREDIT','SUPPLIER_REFUND')
                                             OR (amount_paise IS NOT NULL AND amount_paise > 0)),
  CHECK (remedy_kind <> 'PARTIAL_SETTLEMENT' OR amount_paise IS NOT NULL),
  CHECK (remedy_kind IN ('VENDOR_CREDIT','SUPPLIER_REFUND','PARTIAL_SETTLEMENT') OR amount_paise IS NULL),
  CHECK (settlement_approved_by_id IS NULL OR remedy_kind = 'PARTIAL_SETTLEMENT')
);

CREATE TABLE br13_communications (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES legal_entities(id),
  case_id uuid NOT NULL REFERENCES br13_cases(id),
  comm_kind varchar(20) NOT NULL CHECK (comm_kind IN
    ('CLAIM_NOTICE','OUTWARD_NOTICE','FOLLOW_UP','SUPPLIER_RESPONSE','SETTLEMENT','CLOSURE','OTHER')),
  channel varchar(10) NOT NULL CHECK (channel IN ('EMAIL','WHATSAPP','PHONE','PORTAL','LETTER','OTHER')),
  summary text NOT NULL CHECK (NULLIF(btrim(summary),'') IS NOT NULL),
  evidence_uri text,
  sent_at timestamptz NOT NULL DEFAULT now(),
  recorded_by_id uuid NOT NULL REFERENCES employees(id)
);

-- BR-08 supplier-AP adapter (separate from customer AR: br08_invoices / receipts / credit notes are never used).
CREATE TABLE br08_supplier_invoice_refs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES legal_entities(id),
  po_id uuid NOT NULL REFERENCES br06_supplier_purchase_orders(id),
  supplier_id uuid REFERENCES fdn_suppliers(id),
  supplier_invoice_number varchar(80) NOT NULL CHECK (NULLIF(btrim(supplier_invoice_number),'') IS NOT NULL),
  invoice_date date NOT NULL,
  currency_code char(3) NOT NULL,
  taxable_paise bigint NOT NULL CHECK (taxable_paise > 0),
  tax_paise bigint NOT NULL CHECK (tax_paise >= 0),
  total_paise bigint NOT NULL,
  paid_paise bigint NOT NULL DEFAULT 0 CHECK (paid_paise >= 0),
  document_uri text NOT NULL CHECK (NULLIF(btrim(document_uri),'') IS NOT NULL),
  registered_by_id uuid NOT NULL REFERENCES employees(id),
  registered_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (company_id, id),
  UNIQUE (company_id, po_id, supplier_invoice_number),
  CHECK (total_paise = taxable_paise + tax_paise),
  CHECK (paid_paise <= total_paise)
);

CREATE TABLE br13_ap_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES legal_entities(id),
  case_id uuid NOT NULL REFERENCES br13_cases(id),
  remedy_id uuid NOT NULL REFERENCES br13_remedies(id),
  request_kind varchar(16) NOT NULL CHECK (request_kind IN ('VENDOR_CREDIT','SUPPLIER_REFUND')),
  supplier_invoice_ref_id uuid NOT NULL REFERENCES br08_supplier_invoice_refs(id),
  supplier_id uuid NOT NULL REFERENCES fdn_suppliers(id),
  amount_paise bigint NOT NULL CHECK (amount_paise > 0),
  currency_code char(3) NOT NULL,
  line_basis_paise bigint NOT NULL,
  idempotency_key varchar(120) NOT NULL,
  status varchar(10) NOT NULL DEFAULT 'REQUESTED' CHECK (status IN ('REQUESTED','POSTED')),
  requested_by_id uuid NOT NULL REFERENCES employees(id),
  requested_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (company_id, id),
  UNIQUE (company_id, idempotency_key)
);

CREATE TABLE br08_supplier_ap_postings (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES legal_entities(id),
  ap_request_id uuid NOT NULL UNIQUE REFERENCES br13_ap_requests(id),
  supplier_invoice_ref_id uuid NOT NULL REFERENCES br08_supplier_invoice_refs(id),
  supplier_id uuid NOT NULL REFERENCES fdn_suppliers(id),
  posting_kind varchar(16) NOT NULL CHECK (posting_kind IN ('VENDOR_CREDIT','SUPPLIER_REFUND')),
  amount_paise bigint NOT NULL CHECK (amount_paise > 0),
  currency_code char(3) NOT NULL,
  external_ap_document_ref varchar(120) NOT NULL CHECK (NULLIF(btrim(external_ap_document_ref),'') IS NOT NULL),
  bank_reference varchar(120),
  posted_on date NOT NULL,
  idempotency_key varchar(120) NOT NULL,
  posted_by_id uuid NOT NULL REFERENCES employees(id),
  role_code varchar(40) NOT NULL,
  posted_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (company_id, idempotency_key),
  CHECK (posting_kind <> 'SUPPLIER_REFUND' OR NULLIF(btrim(bank_reference),'') IS NOT NULL)
);

-- Every posting is re-validated against the request, the invoice and the configured AP officer (DB-enforced).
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
    RAISE EXCEPTION 'BR08: the posting kind / amount must equal the AP request (% %)', r.request_kind, r.amount_paise;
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
        inv.total_paise, v_done, NEW.amount_paise;
    END IF;
  ELSE
    SELECT COALESCE(sum(amount_paise), 0) INTO v_done FROM br08_supplier_ap_postings
     WHERE supplier_invoice_ref_id = inv.id AND posting_kind = 'SUPPLIER_REFUND';
    IF v_done + NEW.amount_paise > inv.paid_paise THEN
      RAISE EXCEPTION 'BR08: supplier refund exceeds what was paid on the supplier invoice (paid %, already refunded %, requested %)',
        inv.paid_paise, v_done, NEW.amount_paise;
    END IF;
  END IF;
  NEW.posted_at := now();
  RETURN NEW;
END $$;
-- named so it sorts AFTER trg_br08_supplier_ap_postings_direct: the write guard always speaks first
CREATE TRIGGER trg_br08_supplier_ap_validate BEFORE INSERT ON br08_supplier_ap_postings
  FOR EACH ROW EXECUTE FUNCTION br08_guard_supplier_ap_posting();

-- 5 ---------------------------------------------------------------- write guards (functions only) + append-only
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['br06_supplier_returns','br06_supplier_return_lines','br13_cases','br13_case_lines',
    'br13_authorisation_events','br13_evidence','br13_engineer_opinions','br13_formal_claims','br13_outwards',
    'br13_outward_lines','br13_inventory_postings','br13_custody_releases','br13_supplier_acknowledgements','br13_disputes',
    'br13_remedies','br13_communications','br13_ap_requests','br08_supplier_invoice_refs','br08_supplier_ap_postings'] LOOP
    EXECUTE format('CREATE TRIGGER trg_%s_direct BEFORE INSERT OR UPDATE OR DELETE ON %I FOR EACH ROW EXECUTE FUNCTION br13_guard_direct()', t, t);
  END LOOP;
  FOREACH t IN ARRAY ARRAY['br13_authorisation_events','br13_engineer_opinions','br13_formal_claims','br13_inventory_postings',
    'br13_custody_releases','br13_supplier_acknowledgements','br13_communications','br08_supplier_ap_postings',
    'br08_supplier_invoice_refs','br13_case_lines','br13_evidence'] LOOP
    EXECUTE format('CREATE TRIGGER trg_%s_append_only BEFORE UPDATE OR DELETE ON %I FOR EACH ROW EXECUTE FUNCTION fdn_block_mutation()', t, t);
  END LOOP;
END $$;

-- A return line's source + quantity never change once registered; status only moves forward.
CREATE OR REPLACE FUNCTION br06_guard_return_line_change()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'BR06: supplier return lines are never deleted (cancel the return)'; END IF;
  IF (NEW.supplier_return_id, NEW.source_grn_line_id, NEW.source_location, NEW.qty, NEW.item_id, NEW.company_id)
     IS DISTINCT FROM (OLD.supplier_return_id, OLD.source_grn_line_id, OLD.source_location, OLD.qty, OLD.item_id, OLD.company_id) THEN
    RAISE EXCEPTION 'BR06: a supplier return line is immutable once registered (no amendment after registration)';
  END IF;
  IF OLD.status IN ('REJECTED','CANCELLED','SHIPPED') AND NEW.status IS DISTINCT FROM OLD.status THEN
    RAISE EXCEPTION 'BR06: a % supplier return line cannot change status', OLD.status;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER trg_br06_return_line_change BEFORE UPDATE OR DELETE ON br06_supplier_return_lines
  FOR EACH ROW EXECUTE FUNCTION br06_guard_return_line_change();

-- 6 ---------------------------------------------------------------- 13A functions
-- Register (PURCHASE) on an existing PO + its original GRN + source GRN lines. p_lines =
-- [{grn_line_id, source_location, qty, reason_code, narrative}]. Hard BR-06 limit refuses; a ledger shortfall puts the
-- case ON_HOLD. The BR-06 return (source identity) and the BR-13 case are created together.
CREATE OR REPLACE FUNCTION br13_register_case(p_company uuid, p_actor uuid, p_po uuid, p_grn uuid, p_problem text, p_lines jsonb)
RETURNS uuid LANGUAGE plpgsql AS $$
DECLARE po br06_supplier_purchase_orders%ROWTYPE; v_grn_po uuid; v_grn_co uuid; e jsonb; g record; v_ret uuid; v_case uuid;
  v_line uuid; v_no int := 0; v_qty numeric; v_loc text; v_reason text; v_avail numeric; v_short text; v_shorts text := '';
  v_linked uuid; v_from_case uuid;
BEGIN
  PERFORM br13_assert_role(p_company, p_actor, 'PURCHASE', 'register a supplier return');
  SELECT * INTO po FROM br06_supplier_purchase_orders WHERE id = p_po AND company_id = p_company;
  IF NOT FOUND THEN RAISE EXCEPTION 'BR13: purchase order not found in this company'; END IF;
  IF po.po_status IN ('DRAFT','CANCELLED') THEN RAISE EXCEPTION 'BR13: purchase order is %', po.po_status; END IF;
  SELECT po_id, company_id INTO v_grn_po, v_grn_co FROM br06_grns WHERE id = p_grn;
  IF v_grn_co IS DISTINCT FROM p_company THEN RAISE EXCEPTION 'BR13: GRN not found in this company'; END IF;
  IF v_grn_po <> p_po THEN RAISE EXCEPTION 'BR13: the GRN belongs to another purchase order / supplier'; END IF;
  IF p_lines IS NULL OR jsonb_typeof(p_lines) <> 'array' OR jsonb_array_length(p_lines) = 0 THEN
    RAISE EXCEPTION 'BR13: a supplier return needs at least one line';
  END IF;
  PERFORM br13_enter();
  INSERT INTO br06_supplier_returns(company_id, po_id, source_grn_id, supplier_id, supplier_name_snapshot, created_by_id)
  VALUES (p_company, p_po, p_grn, po.supplier_id, po.supplier_name_snapshot, p_actor) RETURNING id INTO v_ret;
  INSERT INTO br13_cases(company_id, br06_supplier_return_id, po_id, source_grn_id, supplier_id, supplier_name_snapshot,
     problem_description, registered_by_id)
  VALUES (p_company, v_ret, p_po, p_grn, po.supplier_id, po.supplier_name_snapshot, p_problem, p_actor) RETURNING id INTO v_case;
  FOR e IN SELECT * FROM jsonb_array_elements(p_lines) LOOP
    -- serialise every return on this GRN line
    SELECT gl.*, b.br01_item_id AS item_id INTO g FROM br06_grn_lines gl JOIN br03_item_catalog_bridge b ON b.id = gl.item_bridge_id
     WHERE gl.id = (e->>'grn_line_id')::uuid FOR UPDATE OF gl;
    IF NOT FOUND OR g.grn_id <> p_grn THEN
      RAISE EXCEPTION 'BR13: GRN line % is not on the source GRN', e->>'grn_line_id';
    END IF;
    v_loc := e->>'source_location';
    v_reason := e->>'reason_code';
    v_qty := (e->>'qty')::numeric;
    IF v_qty IS NULL OR v_qty <= 0 THEN RAISE EXCEPTION 'BR13: return quantity must be > 0'; END IF;
    IF (v_loc = 'NOT_RECEIVED') <> (v_reason = 'SHORTAGE_CORRECTION') THEN
      RAISE EXCEPTION 'BR13: a SHORTAGE_CORRECTION line uses source NOT_RECEIVED, and only it does';
    END IF;
    v_avail := br06_return_line_eligible(g.id, v_loc, NULL);
    IF v_qty > v_avail THEN
      RAISE EXCEPTION 'BR13: return quantity % exceeds the eligible % on GRN line (source %: GRN quantities less earlier returns)',
        trim_scale(v_qty), trim_scale(v_avail), v_loc;
    END IF;
    v_no := v_no + 1;
    v_linked := g.replacement_of_return_line_id;
    INSERT INTO br06_supplier_return_lines(company_id, supplier_return_id, line_no, source_grn_line_id, po_line_id, item_id,
       uom, source_location, qty, linked_from_return_line_id)
    VALUES (p_company, v_ret, v_no, g.id, g.po_line_id, g.item_id, g.uom, v_loc, v_qty, v_linked) RETURNING id INTO v_line;
    INSERT INTO br13_case_lines(company_id, case_id, br06_return_line_id, reason_code, narrative)
    VALUES (p_company, v_case, v_line, v_reason, e->>'narrative');
    IF v_linked IS NOT NULL AND v_from_case IS NULL THEN
      SELECT c.id INTO v_from_case FROM br13_case_lines cl JOIN br13_cases c ON c.id = cl.case_id
       WHERE cl.br06_return_line_id = v_linked;
    END IF;
    v_short := br06_return_custody_shortfall(v_line);
    IF v_short IS NOT NULL THEN v_shorts := v_shorts || CASE WHEN v_shorts = '' THEN '' ELSE '; ' END || v_short; END IF;
  END LOOP;
  IF v_from_case IS NOT NULL THEN UPDATE br13_cases SET linked_from_case_id = v_from_case WHERE id = v_case; END IF;
  IF v_shorts <> '' THEN
    UPDATE br13_cases SET status = 'ON_HOLD', hold_reason = 'Insufficient custody: ' || v_shorts WHERE id = v_case;
  END IF;
  PERFORM br13_leave();
  RETURN v_case;
END $$;

-- Authorise / reject / hold (configured supplier-return authority; never the registrant). Approval locks the source GRN
-- lines, re-checks the BR-06 limit and the ledger custody (shortfall -> stays / goes ON_HOLD, no error), needs a defect
-- photo per physical line and an engineer opinion on WARRANTY_DEFECT lines, then reserves MAIN_STORE stock.
CREATE OR REPLACE FUNCTION br13_decide_case(p_company uuid, p_actor uuid, p_case uuid, p_decision text, p_reason text)
RETURNS text LANGUAGE plpgsql AS $$
DECLARE c br13_cases%ROWTYPE; v_role text; ln record; v_avail numeric; v_short text; v_shorts text := ''; v_rid uuid;
BEGIN
  SELECT * INTO c FROM br13_cases WHERE id = p_case AND company_id = p_company FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'BR13: supplier return case not found in this company'; END IF;
  IF p_decision NOT IN ('APPROVED','REJECTED','HOLD') THEN RAISE EXCEPTION 'BR13: invalid decision %', p_decision; END IF;
  IF NULLIF(btrim(p_reason),'') IS NULL THEN RAISE EXCEPTION 'BR13: a decision needs a reason'; END IF;
  v_role := br13_assert_configured_role(p_company, 'RETURN', p_actor, 'supplier return authorisation (supplier_return_authority_role)');
  IF p_actor = c.registered_by_id THEN
    RAISE EXCEPTION 'BR13: the employee who registered the supplier return cannot decide it (maker-checker)';
  END IF;
  IF c.status NOT IN ('REGISTERED','ON_HOLD') OR (p_decision = 'HOLD' AND c.status <> 'REGISTERED') THEN
    RAISE EXCEPTION 'BR13: cannot % a supplier return case that is %', lower(p_decision), c.status;
  END IF;
  PERFORM br13_enter();
  IF p_decision = 'APPROVED' THEN
    FOR ln IN SELECT l.*, cl.reason_code, cl.id AS case_line_id FROM br06_supplier_return_lines l
                JOIN br13_case_lines cl ON cl.br06_return_line_id = l.id
               WHERE cl.case_id = p_case ORDER BY l.source_grn_line_id, l.line_no LOOP
      PERFORM 1 FROM br06_grn_lines WHERE id = ln.source_grn_line_id FOR UPDATE;
      v_avail := br06_return_line_eligible(ln.source_grn_line_id, ln.source_location, ln.id);
      IF ln.qty > v_avail THEN
        RAISE EXCEPTION 'BR13: line % -- return quantity % exceeds the eligible % (earlier returns since registration)',
          ln.line_no, trim_scale(ln.qty), trim_scale(v_avail);
      END IF;
      IF ln.source_location <> 'NOT_RECEIVED' AND NOT EXISTS (
           SELECT 1 FROM br13_evidence ev WHERE ev.case_line_id = ln.case_line_id AND ev.evidence_kind = 'DEFECT_PHOTO') THEN
        RAISE EXCEPTION 'BR13: line % has no defect photo (13A: source reference, problem description and photos are mandatory)', ln.line_no;
      END IF;
      IF ln.reason_code = 'WARRANTY_DEFECT' AND NOT EXISTS (
           SELECT 1 FROM br13_engineer_opinions o WHERE o.case_line_id = ln.case_line_id) THEN
        RAISE EXCEPTION 'BR13: line % (WARRANTY_DEFECT) needs an engineer opinion before authorisation', ln.line_no;
      END IF;
      v_short := br06_return_custody_shortfall(ln.id);
      IF v_short IS NOT NULL THEN v_shorts := v_shorts || CASE WHEN v_shorts = '' THEN '' ELSE '; ' END || v_short; END IF;
    END LOOP;
    IF v_shorts <> '' THEN
      UPDATE br13_cases SET status = 'ON_HOLD', hold_reason = 'Insufficient custody: ' || v_shorts WHERE id = p_case;
      INSERT INTO br13_authorisation_events(company_id, case_id, decision, reason, decided_by_id, role_code)
      VALUES (p_company, p_case, 'AUTO_HOLD', 'Insufficient custody: ' || v_shorts, p_actor, v_role);
      PERFORM br13_leave();
      RETURN 'ON_HOLD';
    END IF;
    FOR ln IN SELECT l.* FROM br06_supplier_return_lines l JOIN br13_case_lines cl ON cl.br06_return_line_id = l.id
               WHERE cl.case_id = p_case AND l.source_location = 'MAIN_STORE' ORDER BY l.line_no LOOP
      v_rid := fdn_reserve(p_company, ln.item_id, ln.qty, 'BR13_SUPPLIER_RETURN_HOLD', ln.id, 'br13-rsv-' || ln.id, p_actor, NULL);
      UPDATE br06_supplier_return_lines SET reservation_id = v_rid WHERE id = ln.id;
    END LOOP;
    UPDATE br06_supplier_return_lines SET status = 'AUTHORISED'
     WHERE id IN (SELECT br06_return_line_id FROM br13_case_lines WHERE case_id = p_case);
    UPDATE br06_supplier_returns SET status = 'AUTHORISED' WHERE id = c.br06_supplier_return_id;
    UPDATE br13_cases SET status = 'AUTHORISED', case_number = br13_next_number(p_company, 'SRN'), hold_reason = NULL,
           decided_by_id = p_actor, decided_at = now(), decision_reason = p_reason, approver_role_code = v_role
     WHERE id = p_case;
  ELSIF p_decision = 'REJECTED' THEN
    UPDATE br06_supplier_return_lines SET status = 'REJECTED'
     WHERE id IN (SELECT br06_return_line_id FROM br13_case_lines WHERE case_id = p_case);
    UPDATE br06_supplier_returns SET status = 'REJECTED' WHERE id = c.br06_supplier_return_id;
    UPDATE br13_cases SET status = 'REJECTED', decided_by_id = p_actor, decided_at = now(), decision_reason = p_reason,
           approver_role_code = v_role WHERE id = p_case;
  ELSE
    UPDATE br13_cases SET status = 'ON_HOLD', hold_reason = p_reason WHERE id = p_case;
  END IF;
  INSERT INTO br13_authorisation_events(company_id, case_id, decision, reason, decided_by_id, role_code)
  VALUES (p_company, p_case, p_decision, p_reason, p_actor, v_role);
  PERFORM br13_leave();
  RETURN (SELECT status FROM br13_cases WHERE id = p_case);
END $$;

CREATE OR REPLACE FUNCTION br13_cancel_case(p_company uuid, p_actor uuid, p_case uuid, p_reason text)
RETURNS void LANGUAGE plpgsql AS $$
DECLARE c br13_cases%ROWTYPE;
BEGIN
  PERFORM br13_assert_role(p_company, p_actor, 'PURCHASE', 'cancel a supplier return');
  SELECT * INTO c FROM br13_cases WHERE id = p_case AND company_id = p_company FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'BR13: supplier return case not found in this company'; END IF;
  IF c.status NOT IN ('REGISTERED','ON_HOLD') THEN
    RAISE EXCEPTION 'BR13: only an undecided supplier return can be cancelled (case is %)', c.status;
  END IF;
  IF NULLIF(btrim(p_reason),'') IS NULL THEN RAISE EXCEPTION 'BR13: cancellation needs a reason'; END IF;
  PERFORM br13_enter();
  UPDATE br06_supplier_return_lines SET status = 'CANCELLED'
   WHERE id IN (SELECT br06_return_line_id FROM br13_case_lines WHERE case_id = p_case);
  UPDATE br06_supplier_returns SET status = 'CANCELLED' WHERE id = c.br06_supplier_return_id;
  UPDATE br13_cases SET status = 'CANCELLED', decision_reason = p_reason, decided_by_id = p_actor, decided_at = now() WHERE id = p_case;
  PERFORM br13_leave();
END $$;

CREATE OR REPLACE FUNCTION br13_add_evidence(p_company uuid, p_actor uuid, p_case uuid, p_case_line uuid, p_outward_line uuid,
  p_kind text, p_uri text, p_name text)
RETURNS uuid LANGUAGE plpgsql AS $$
DECLARE v_status text; v_id uuid; v_out_status text;
BEGIN
  SELECT status INTO v_status FROM br13_cases WHERE id = p_case AND company_id = p_company;
  IF v_status IS NULL THEN RAISE EXCEPTION 'BR13: supplier return case not found in this company'; END IF;
  IF v_status IN ('CLOSED','CANCELLED','REJECTED') THEN RAISE EXCEPTION 'BR13: the supplier return case is %', v_status; END IF;
  IF NOT (br08_has_role(p_company, p_actor, 'PURCHASE') OR br08_has_role(p_company, p_actor, 'ENGINEER')
          OR br08_has_role(p_company, p_actor, 'STORES_QUALITY')) THEN
    RAISE EXCEPTION 'BR13: only Purchase, Stores or an Engineer can add supplier return evidence';
  END IF;
  IF p_case_line IS NOT NULL AND NOT EXISTS (SELECT 1 FROM br13_case_lines WHERE id = p_case_line AND case_id = p_case) THEN
    RAISE EXCEPTION 'BR13: case line is not on this supplier return case';
  END IF;
  IF p_kind = 'PACKING_PHOTO' THEN
    PERFORM br13_assert_role(p_company, p_actor, 'PURCHASE', 'add a packing photo');
    SELECT o.status INTO v_out_status FROM br13_outward_lines ol JOIN br13_outwards o ON o.id = ol.outward_id
     WHERE ol.id = p_outward_line AND o.case_id = p_case;
    IF v_out_status IS NULL THEN RAISE EXCEPTION 'BR13: outward line is not on this supplier return case'; END IF;
    IF v_out_status <> 'DRAFT' THEN RAISE EXCEPTION 'BR13: the outward is already %', v_out_status; END IF;
  ELSIF p_outward_line IS NOT NULL THEN
    RAISE EXCEPTION 'BR13: only a PACKING_PHOTO is linked to an outward line';
  END IF;
  PERFORM br13_enter();
  INSERT INTO br13_evidence(company_id, case_id, case_line_id, outward_line_id, evidence_kind, file_uri, file_name, recorded_by_id)
  VALUES (p_company, p_case, p_case_line, CASE WHEN p_kind = 'PACKING_PHOTO' THEN p_outward_line END, p_kind, p_uri, p_name, p_actor)
  RETURNING id INTO v_id;
  PERFORM br13_leave();
  RETURN v_id;
END $$;

CREATE OR REPLACE FUNCTION br13_record_engineer_opinion(p_company uuid, p_actor uuid, p_case_line uuid, p_opinion text, p_notes text)
RETURNS uuid LANGUAGE plpgsql AS $$
DECLARE v_status text; v_id uuid;
BEGIN
  PERFORM br13_assert_role(p_company, p_actor, 'ENGINEER', 'record an engineer opinion on a supplier return');
  SELECT c.status INTO v_status FROM br13_case_lines cl JOIN br13_cases c ON c.id = cl.case_id
   WHERE cl.id = p_case_line AND cl.company_id = p_company;
  IF v_status IS NULL THEN RAISE EXCEPTION 'BR13: case line not found in this company'; END IF;
  IF v_status NOT IN ('REGISTERED','ON_HOLD','AUTHORISED') THEN RAISE EXCEPTION 'BR13: the supplier return case is %', v_status; END IF;
  PERFORM br13_enter();
  INSERT INTO br13_engineer_opinions(company_id, case_line_id, engineer_id, opinion, notes)
  VALUES (p_company, p_case_line, p_actor, p_opinion, p_notes) RETURNING id INTO v_id;
  PERFORM br13_leave();
  RETURN v_id;
END $$;

-- Formal claim to the supplier: BLOCKED until the canonical Supplier Master is live AND the PO names an ACTIVE supplier.
CREATE OR REPLACE FUNCTION br13_supplier_master_blocker(p_case uuid)
RETURNS text LANGUAGE plpgsql STABLE AS $$
DECLARE c br13_cases%ROWTYPE; v_live boolean; v_status text;
BEGIN
  SELECT * INTO c FROM br13_cases WHERE id = p_case;
  SELECT canonical_supplier_master_live INTO v_live FROM company_policy_config WHERE company_id = c.company_id;
  IF v_live IS NOT TRUE THEN
    RETURN 'CLIENT-UNCONFIRMED -- the canonical Supplier Master is not live (company_policy_config.canonical_supplier_master_live); only a draft on the BR-06 supplier snapshot is allowed';
  END IF;
  IF c.supplier_id IS NULL THEN RETURN 'the purchase order names no Supplier Master record (supplier snapshot only)'; END IF;
  SELECT status INTO v_status FROM fdn_suppliers WHERE id = c.supplier_id;
  IF v_status IS DISTINCT FROM 'ACTIVE' THEN RETURN format('the supplier master record is %s, not ACTIVE', v_status); END IF;
  RETURN NULL;
END $$;

CREATE OR REPLACE FUNCTION br13_raise_formal_claim(p_company uuid, p_actor uuid, p_case uuid, p_reference text, p_evidence text)
RETURNS uuid LANGUAGE plpgsql AS $$
DECLARE c br13_cases%ROWTYPE; v_block text; v_id uuid;
BEGIN
  PERFORM br13_assert_role(p_company, p_actor, 'PURCHASE', 'raise a formal supplier claim');
  SELECT * INTO c FROM br13_cases WHERE id = p_case AND company_id = p_company FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'BR13: supplier return case not found in this company'; END IF;
  IF c.status <> 'AUTHORISED' THEN RAISE EXCEPTION 'BR13: a formal claim needs an AUTHORISED supplier return (case is %)', c.status; END IF;
  v_block := br13_supplier_master_blocker(p_case);
  IF v_block IS NOT NULL THEN RAISE EXCEPTION 'BR13: formal claim blocked: %', v_block; END IF;
  IF EXISTS (SELECT 1 FROM br13_formal_claims WHERE case_id = p_case) THEN RAISE EXCEPTION 'BR13: the formal claim is already raised'; END IF;
  PERFORM br13_enter();
  INSERT INTO br13_formal_claims(company_id, case_id, supplier_id, claim_reference, claim_evidence_uri, raised_by_id)
  VALUES (p_company, p_case, c.supplier_id, p_reference, p_evidence, p_actor) RETURNING id INTO v_id;
  PERFORM br13_leave();
  RETURN v_id;
END $$;

-- 7 ---------------------------------------------------------------- 13B functions
-- Quantity of a return line on live (non-cancelled) outwards.
CREATE OR REPLACE FUNCTION br13_line_outward_qty(p_line uuid, p_only_handed_over boolean)
RETURNS numeric LANGUAGE sql STABLE AS $$
  SELECT COALESCE(sum(ol.qty), 0) FROM br13_outward_lines ol JOIN br13_outwards o ON o.id = ol.outward_id
   WHERE ol.br06_return_line_id = p_line AND o.status <> 'CANCELLED'
     AND (NOT p_only_handed_over OR o.status = 'HANDED_OVER');
$$;

-- Create a supplier outward (PURCHASE) with its own VOUT number. p_lines = [{return_line_id, qty}].
CREATE OR REPLACE FUNCTION br13_create_outward(p_company uuid, p_actor uuid, p_case uuid, p_mode text, p_carrier text,
  p_tracking text, p_lines jsonb)
RETURNS uuid LANGUAGE plpgsql AS $$
DECLARE c br13_cases%ROWTYPE; e jsonb; l br06_supplier_return_lines%ROWTYPE; v_id uuid; v_qty numeric;
BEGIN
  PERFORM br13_assert_role(p_company, p_actor, 'PURCHASE', 'create a supplier outward');
  SELECT * INTO c FROM br13_cases WHERE id = p_case AND company_id = p_company FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'BR13: supplier return case not found in this company'; END IF;
  IF c.status <> 'AUTHORISED' THEN RAISE EXCEPTION 'BR13: goods go out only on an AUTHORISED supplier return (case is %)', c.status; END IF;
  IF p_lines IS NULL OR jsonb_typeof(p_lines) <> 'array' OR jsonb_array_length(p_lines) = 0 THEN
    RAISE EXCEPTION 'BR13: an outward needs at least one line';
  END IF;
  PERFORM br13_enter();
  INSERT INTO br13_outwards(company_id, case_id, outward_number, dispatch_mode, carrier, tracking_reference, created_by_id)
  VALUES (p_company, p_case, br13_next_number(p_company, 'VOUT'), p_mode, p_carrier, p_tracking, p_actor) RETURNING id INTO v_id;
  FOR e IN SELECT * FROM jsonb_array_elements(p_lines) LOOP
    SELECT l2.* INTO l FROM br06_supplier_return_lines l2 JOIN br13_case_lines cl ON cl.br06_return_line_id = l2.id
     WHERE l2.id = (e->>'return_line_id')::uuid AND cl.case_id = p_case FOR UPDATE OF l2;
    IF NOT FOUND THEN RAISE EXCEPTION 'BR13: return line % is not on this supplier return case', e->>'return_line_id'; END IF;
    IF l.source_location = 'NOT_RECEIVED' THEN RAISE EXCEPTION 'BR13: a shortage correction line has nothing to ship'; END IF;
    IF l.status <> 'AUTHORISED' THEN RAISE EXCEPTION 'BR13: return line % is %', l.line_no, l.status; END IF;
    v_qty := (e->>'qty')::numeric;
    IF v_qty IS NULL OR v_qty <= 0 THEN RAISE EXCEPTION 'BR13: outward quantity must be > 0'; END IF;
    IF br13_line_outward_qty(l.id, false) + v_qty > l.qty THEN
      RAISE EXCEPTION 'BR13: outward quantity exceeds the authorised return quantity on line % (% already on outwards, authorised %)',
        l.line_no, trim_scale(br13_line_outward_qty(l.id, false)), trim_scale(l.qty);
    END IF;
    INSERT INTO br13_outward_lines(company_id, outward_id, br06_return_line_id, qty) VALUES (p_company, v_id, l.id, v_qty);
  END LOOP;
  PERFORM br13_leave();
  RETURN v_id;
END $$;

-- Pack gate (PURCHASE): part number must be the item code, quantity must equal the outward line, serial recorded.
CREATE OR REPLACE FUNCTION br13_pack_outward_line(p_company uuid, p_actor uuid, p_outward_line uuid, p_part text, p_serial text, p_qty numeric)
RETURNS void LANGUAGE plpgsql AS $$
DECLARE ol br13_outward_lines%ROWTYPE; v_status text; v_code text;
BEGIN
  PERFORM br13_assert_role(p_company, p_actor, 'PURCHASE', 'pack a supplier outward line');
  SELECT * INTO ol FROM br13_outward_lines WHERE id = p_outward_line AND company_id = p_company FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'BR13: outward line not found in this company'; END IF;
  SELECT status INTO v_status FROM br13_outwards WHERE id = ol.outward_id;
  IF v_status <> 'DRAFT' THEN RAISE EXCEPTION 'BR13: the outward is already %', v_status; END IF;
  SELECT i.item_code INTO v_code FROM br06_supplier_return_lines l JOIN fdn_item_master i ON i.id = l.item_id
   WHERE l.id = ol.br06_return_line_id;
  IF upper(btrim(COALESCE(p_part,''))) <> upper(v_code) THEN
    RAISE EXCEPTION 'BR13: packed part number % does not match the returned item %', p_part, v_code;
  END IF;
  IF p_qty IS DISTINCT FROM ol.qty THEN
    RAISE EXCEPTION 'BR13: packed quantity % does not match the outward line quantity %', p_qty, trim_scale(ol.qty);
  END IF;
  PERFORM br13_enter();
  UPDATE br13_outward_lines SET packed_part_number = btrim(p_part), packed_serial = NULLIF(btrim(p_serial),''), packed_qty = p_qty,
         packed_by_id = p_actor, packed_at = now() WHERE id = p_outward_line;
  PERFORM br13_leave();
END $$;

-- Handover = actual collection (PURCHASE): custody changes only here. Every line must be packed with a photo. Posted
-- stock -> fdn_post_movement SUPPLIER_RETURN (MAIN_STORE / QUARANTINE -> SUPPLIER_RETURN, reference BR13_VENDOR_OUTWARD,
-- idempotent) with the journal id stored; the MAIN_STORE reservation is consumed (and the rest re-reserved).
-- QUARANTINE goods also count as BR-06 returned_quantity. UNPOSTED goods -> custody release only (no stock reversal).
CREATE OR REPLACE FUNCTION br13_handover_outward(p_company uuid, p_actor uuid, p_outward uuid, p_collected_by text,
  p_evidence text, p_tracking text)
RETURNS void LANGUAGE plpgsql AS $$
DECLARE o br13_outwards%ROWTYPE; ol record; v_from uuid; v_to uuid; v_jid uuid; v_left numeric; v_rid uuid; v_key text;
BEGIN
  PERFORM br13_assert_role(p_company, p_actor, 'PURCHASE', 'hand a supplier outward over');
  SELECT * INTO o FROM br13_outwards WHERE id = p_outward AND company_id = p_company FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'BR13: supplier outward not found in this company'; END IF;
  IF o.status <> 'DRAFT' THEN RAISE EXCEPTION 'BR13: the outward is already %', o.status; END IF;
  IF NULLIF(btrim(p_collected_by),'') IS NULL OR NULLIF(btrim(p_evidence),'') IS NULL THEN
    RAISE EXCEPTION 'BR13: handover needs who collected the goods and the custody evidence';
  END IF;
  IF o.dispatch_mode = 'COURIER' AND NULLIF(btrim(COALESCE(p_tracking, o.tracking_reference)),'') IS NULL THEN
    RAISE EXCEPTION 'BR13: a COURIER outward needs a tracking reference';
  END IF;
  FOR ol IN SELECT x.* FROM br13_outward_lines x WHERE x.outward_id = p_outward LOOP
    IF ol.packed_at IS NULL THEN RAISE EXCEPTION 'BR13: outward line is not packed (part / serial / qty check)'; END IF;
    IF NOT EXISTS (SELECT 1 FROM br13_evidence e WHERE e.outward_line_id = ol.id AND e.evidence_kind = 'PACKING_PHOTO') THEN
      RAISE EXCEPTION 'BR13: outward line has no packing photo (13B: one photo per outward line)';
    END IF;
  END LOOP;
  v_to := br13_location(p_company, 'SUPPLIER_RETURN');
  PERFORM br13_enter();
  FOR ol IN SELECT x.*, l.item_id, l.uom, l.source_location, l.reservation_id, l.qty AS line_qty, l.id AS line_id,
                   l.source_grn_line_id
              FROM br13_outward_lines x JOIN br06_supplier_return_lines l ON l.id = x.br06_return_line_id
             WHERE x.outward_id = p_outward ORDER BY x.id LOOP
    IF ol.source_location IN ('MAIN_STORE','QUARANTINE') THEN
      v_from := br13_location(p_company, ol.source_location);
      v_key := 'br13-vo-' || ol.id;
      v_jid := fdn_post_movement(p_company, ol.item_id, ol.uom, ol.qty, v_from, v_to, 'SUPPLIER_RETURN',
                                 'BR13_VENDOR_OUTWARD', ol.id, v_key, p_actor);
      INSERT INTO br13_inventory_postings(company_id, outward_line_id, movement, from_location_role, qty, idempotency_key,
         state, ledger_journal_id)
      VALUES (p_company, ol.id, 'VENDOR_OUTWARD', ol.source_location, ol.qty, v_key, 'ACKNOWLEDGED', v_jid);
      IF ol.source_location = 'MAIN_STORE' THEN
        -- the ledger can't partially decrement a reservation: consume it, re-reserve what is still to ship
        PERFORM fdn_release_reservation(ol.reservation_id, 'CONSUMED');
        v_left := ol.line_qty - br13_line_outward_qty(ol.line_id, true) - ol.qty;
        v_rid := NULL;
        IF v_left > 0 THEN
          v_rid := fdn_reserve(p_company, ol.item_id, v_left, 'BR13_SUPPLIER_RETURN_HOLD', ol.line_id,
                               'br13-rsv-' || ol.line_id || '-' || ol.id, p_actor, NULL);
        END IF;
        UPDATE br06_supplier_return_lines SET reservation_id = v_rid WHERE id = ol.line_id;
      ELSE
        UPDATE br06_grn_lines SET returned_quantity = returned_quantity + ol.qty WHERE id = ol.source_grn_line_id;
      END IF;
    ELSE
      INSERT INTO br13_custody_releases(company_id, outward_line_id, qty, released_by_id, collected_by_name, evidence_uri)
      VALUES (p_company, ol.id, ol.qty, p_actor, p_collected_by, p_evidence);
    END IF;
    IF br13_line_outward_qty(ol.line_id, true) + ol.qty >= ol.line_qty THEN
      UPDATE br06_supplier_return_lines SET status = 'SHIPPED' WHERE id = ol.line_id;
    END IF;
  END LOOP;
  UPDATE br13_outwards SET status = 'HANDED_OVER', handed_over_by_id = p_actor, handed_over_at = now(),
         collected_by_name = p_collected_by, handover_evidence_uri = p_evidence,
         tracking_reference = COALESCE(NULLIF(btrim(p_tracking),''), tracking_reference)
   WHERE id = p_outward;
  PERFORM br13_leave();
END $$;

CREATE OR REPLACE FUNCTION br13_cancel_outward(p_company uuid, p_actor uuid, p_outward uuid, p_reason text)
RETURNS void LANGUAGE plpgsql AS $$
DECLARE v_status text;
BEGIN
  PERFORM br13_assert_role(p_company, p_actor, 'PURCHASE', 'cancel a supplier outward');
  SELECT status INTO v_status FROM br13_outwards WHERE id = p_outward AND company_id = p_company FOR UPDATE;
  IF v_status IS NULL THEN RAISE EXCEPTION 'BR13: supplier outward not found in this company'; END IF;
  IF v_status <> 'DRAFT' THEN RAISE EXCEPTION 'BR13: only a DRAFT outward can be cancelled (custody already moved)'; END IF;
  IF NULLIF(btrim(p_reason),'') IS NULL THEN RAISE EXCEPTION 'BR13: cancellation needs a reason'; END IF;
  PERFORM br13_enter();
  UPDATE br13_outwards SET status = 'CANCELLED' WHERE id = p_outward;
  PERFORM br13_leave();
END $$;

-- Supplier acknowledgement per outward line (PURCHASE), partial allowed. Disputed qty opens a dispute.
CREATE OR REPLACE FUNCTION br13_record_supplier_ack(p_company uuid, p_actor uuid, p_outward_line uuid, p_accepted numeric,
  p_rejected numeric, p_disputed numeric, p_on date, p_reference text, p_evidence text, p_dispute_note text)
RETURNS uuid LANGUAGE plpgsql AS $$
DECLARE ol br13_outward_lines%ROWTYPE; o br13_outwards%ROWTYPE; v_done numeric; v_id uuid;
BEGIN
  PERFORM br13_assert_role(p_company, p_actor, 'PURCHASE', 'record a supplier acknowledgement');
  SELECT * INTO ol FROM br13_outward_lines WHERE id = p_outward_line AND company_id = p_company FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'BR13: outward line not found in this company'; END IF;
  SELECT * INTO o FROM br13_outwards WHERE id = ol.outward_id;
  IF o.status <> 'HANDED_OVER' THEN RAISE EXCEPTION 'BR13: the supplier acknowledges only goods handed over (outward is %)', o.status; END IF;
  IF p_on IS NULL OR p_on > br08_local_today(p_company) OR p_on < (o.handed_over_at AT TIME ZONE br08_company_tz(p_company))::date THEN
    RAISE EXCEPTION 'BR13: acknowledgement date must be between the handover date and today';
  END IF;
  IF COALESCE(p_accepted,0) < 0 OR COALESCE(p_rejected,0) < 0 OR COALESCE(p_disputed,0) < 0
     OR COALESCE(p_accepted,0) + COALESCE(p_rejected,0) + COALESCE(p_disputed,0) = 0 THEN
    RAISE EXCEPTION 'BR13: acknowledge a positive accepted / rejected / disputed quantity';
  END IF;
  SELECT COALESCE(sum(accepted_qty + rejected_qty + disputed_qty), 0) INTO v_done FROM br13_supplier_acknowledgements
   WHERE outward_line_id = p_outward_line;
  IF v_done + COALESCE(p_accepted,0) + COALESCE(p_rejected,0) + COALESCE(p_disputed,0) > ol.qty THEN
    RAISE EXCEPTION 'BR13: acknowledged quantity exceeds what was handed over on this line (% already, shipped %)',
      trim_scale(v_done), trim_scale(ol.qty);
  END IF;
  IF COALESCE(p_disputed,0) > 0 AND NULLIF(btrim(p_dispute_note),'') IS NULL THEN
    RAISE EXCEPTION 'BR13: a disputed quantity needs a dispute note';
  END IF;
  PERFORM br13_enter();
  INSERT INTO br13_supplier_acknowledgements(company_id, outward_line_id, accepted_qty, rejected_qty, disputed_qty,
     acknowledged_on, supplier_reference, evidence_uri, recorded_by_id)
  VALUES (p_company, p_outward_line, COALESCE(p_accepted,0), COALESCE(p_rejected,0), COALESCE(p_disputed,0), p_on,
     p_reference, p_evidence, p_actor) RETURNING id INTO v_id;
  IF COALESCE(p_disputed,0) > 0 THEN
    INSERT INTO br13_disputes(company_id, case_id, outward_line_id, acknowledgement_id, qty, description, raised_by_id)
    VALUES (p_company, o.case_id, p_outward_line, v_id, p_disputed, p_dispute_note, p_actor);
  END IF;
  PERFORM br13_leave();
  RETURN v_id;
END $$;

CREATE OR REPLACE FUNCTION br13_raise_dispute(p_company uuid, p_actor uuid, p_case uuid, p_description text)
RETURNS uuid LANGUAGE plpgsql AS $$
DECLARE v_status text; v_id uuid;
BEGIN
  PERFORM br13_assert_role(p_company, p_actor, 'PURCHASE', 'raise a supplier dispute');
  SELECT status INTO v_status FROM br13_cases WHERE id = p_case AND company_id = p_company;
  IF v_status IS NULL THEN RAISE EXCEPTION 'BR13: supplier return case not found in this company'; END IF;
  IF v_status <> 'AUTHORISED' THEN RAISE EXCEPTION 'BR13: the supplier return case is %', v_status; END IF;
  PERFORM br13_enter();
  INSERT INTO br13_disputes(company_id, case_id, description, raised_by_id) VALUES (p_company, p_case, p_description, p_actor)
  RETURNING id INTO v_id;
  PERFORM br13_leave();
  RETURN v_id;
END $$;

CREATE OR REPLACE FUNCTION br13_resolve_dispute(p_company uuid, p_actor uuid, p_dispute uuid, p_resolution text)
RETURNS uuid LANGUAGE plpgsql AS $$
DECLARE d br13_disputes%ROWTYPE;
BEGIN
  PERFORM br13_assert_role(p_company, p_actor, 'PURCHASE', 'resolve a supplier dispute');
  SELECT * INTO d FROM br13_disputes WHERE id = p_dispute AND company_id = p_company FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'BR13: dispute not found in this company'; END IF;
  IF d.status <> 'OPEN' THEN RAISE EXCEPTION 'BR13: the dispute is already %', d.status; END IF;
  IF NULLIF(btrim(p_resolution),'') IS NULL THEN RAISE EXCEPTION 'BR13: resolving a dispute needs a resolution'; END IF;
  PERFORM br13_enter();
  UPDATE br13_disputes SET status = 'RESOLVED', resolved_by_id = p_actor, resolved_at = now(), resolution = p_resolution
   WHERE id = p_dispute;
  PERFORM br13_leave();
  RETURN d.case_id;
END $$;

-- 8 ---------------------------------------------------------------- 13C functions
-- Remedy (PURCHASE) per case line. Quantity <= what was handed over (or the authorised qty of a shortage line), summed
-- over the line's remedies. PARTIAL_SETTLEMENT needs the configured write-off authority to exist (unset = blocked).
CREATE OR REPLACE FUNCTION br13_record_remedy(p_company uuid, p_actor uuid, p_case_line uuid, p_kind text, p_qty numeric,
  p_amount bigint, p_reason text)
RETURNS uuid LANGUAGE plpgsql AS $$
DECLARE cl record; v_cap numeric; v_done numeric; v_id uuid;
BEGIN
  PERFORM br13_assert_role(p_company, p_actor, 'PURCHASE', 'record a supplier remedy');
  SELECT x.*, c.status AS case_status, l.source_location, l.qty AS line_qty, l.id AS line_id, l.line_no
    INTO cl FROM br13_case_lines x JOIN br13_cases c ON c.id = x.case_id
    JOIN br06_supplier_return_lines l ON l.id = x.br06_return_line_id
   WHERE x.id = p_case_line AND x.company_id = p_company FOR UPDATE OF x;
  IF NOT FOUND THEN RAISE EXCEPTION 'BR13: case line not found in this company'; END IF;
  IF cl.case_status <> 'AUTHORISED' THEN RAISE EXCEPTION 'BR13: the supplier return case is %', cl.case_status; END IF;
  IF p_kind = 'PARTIAL_SETTLEMENT' AND br13_configured_role(p_company, 'WRITEOFF') IS NULL THEN
    RAISE EXCEPTION 'BR13: CLIENT-UNCONFIRMED -- no supplier write-off / settlement authority (supplier_writeoff_authority_role) is configured for this company';
  END IF;
  v_cap := CASE WHEN cl.source_location = 'NOT_RECEIVED' THEN cl.line_qty ELSE br13_line_outward_qty(cl.line_id, true) END;
  SELECT COALESCE(sum(qty), 0) INTO v_done FROM br13_remedies WHERE case_line_id = p_case_line;
  IF p_qty IS NULL OR p_qty <= 0 OR v_done + p_qty > v_cap THEN
    RAISE EXCEPTION 'BR13: remedy quantity % exceeds what is open on line % (% already remedied of % handed over / claimed)',
      p_qty, cl.line_no, trim_scale(v_done), trim_scale(v_cap);
  END IF;
  IF p_kind IN ('VENDOR_CREDIT','SUPPLIER_REFUND') AND COALESCE(p_amount, 0) <= 0 THEN
    RAISE EXCEPTION 'BR13: a % remedy needs amount_paise > 0', p_kind;
  END IF;
  IF p_kind = 'PARTIAL_SETTLEMENT' AND p_amount IS NULL THEN
    RAISE EXCEPTION 'BR13: a PARTIAL_SETTLEMENT needs amount_paise (0 = pure write-off)';
  END IF;
  IF cl.source_location = 'NOT_RECEIVED' AND p_kind IN ('SUPPLIER_REPAIR') THEN
    RAISE EXCEPTION 'BR13: nothing was received on a shortage line to repair';
  END IF;
  PERFORM br13_enter();
  INSERT INTO br13_remedies(company_id, case_line_id, remedy_kind, qty, amount_paise, reason, decided_by_id)
  VALUES (p_company, p_case_line, p_kind, p_qty,
          CASE WHEN p_kind IN ('VENDOR_CREDIT','SUPPLIER_REFUND','PARTIAL_SETTLEMENT') THEN p_amount END, p_reason, p_actor)
  RETURNING id INTO v_id;
  PERFORM br13_leave();
  RETURN v_id;
END $$;

CREATE OR REPLACE FUNCTION br13_approve_settlement(p_company uuid, p_actor uuid, p_remedy uuid)
RETURNS uuid LANGUAGE plpgsql AS $$
DECLARE r br13_remedies%ROWTYPE; v_role text; v_case uuid;
BEGIN
  SELECT * INTO r FROM br13_remedies WHERE id = p_remedy AND company_id = p_company FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'BR13: remedy not found in this company'; END IF;
  IF r.remedy_kind <> 'PARTIAL_SETTLEMENT' THEN RAISE EXCEPTION 'BR13: only a PARTIAL_SETTLEMENT needs settlement approval'; END IF;
  IF r.settlement_approved_by_id IS NOT NULL THEN RAISE EXCEPTION 'BR13: the settlement is already approved'; END IF;
  v_role := br13_assert_configured_role(p_company, 'WRITEOFF', p_actor, 'supplier write-off / settlement (supplier_writeoff_authority_role)');
  IF p_actor = r.decided_by_id THEN RAISE EXCEPTION 'BR13: the employee who recorded the settlement cannot approve it (maker-checker)'; END IF;
  PERFORM br13_enter();
  UPDATE br13_remedies SET settlement_approved_by_id = p_actor, settlement_approved_at = now(), settlement_approver_role = v_role
   WHERE id = p_remedy;
  PERFORM br13_leave();
  SELECT case_id INTO v_case FROM br13_case_lines WHERE id = r.case_line_id;
  RETURN v_case;
END $$;

-- Replacement receipt (BR-06, STORES_QUALITY): a NEW GRN on the ORIGINAL PO line, linked to the return line. It is a
-- normal GRN: photo gate, post (accepted -> MAIN_STORE = QC release) and ledger receipt through POST /grn-lines/:id/*.
-- Received qty <= replacement-type remedy qty on that line less replacements already received.
CREATE OR REPLACE FUNCTION br06_create_replacement_grn(p_company uuid, p_actor uuid, p_return_line uuid, p_qty numeric, p_notes text)
RETURNS uuid LANGUAGE plpgsql AS $$
DECLARE l br06_supplier_return_lines%ROWTYPE; r br06_supplier_returns%ROWTYPE; pl br06_po_lines%ROWTYPE; v_case_status text;
  v_remedied numeric; v_received numeric; v_grn uuid;
BEGIN
  PERFORM br13_assert_role(p_company, p_actor, 'STORES_QUALITY', 'receive a supplier replacement (GRN)');
  SELECT * INTO l FROM br06_supplier_return_lines WHERE id = p_return_line AND company_id = p_company FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'BR06: supplier return line not found in this company'; END IF;
  SELECT * INTO r FROM br06_supplier_returns WHERE id = l.supplier_return_id;
  SELECT c.status INTO v_case_status FROM br13_cases c WHERE c.br06_supplier_return_id = r.id;
  IF v_case_status <> 'AUTHORISED' THEN RAISE EXCEPTION 'BR06: the supplier return case is %', v_case_status; END IF;
  SELECT COALESCE(sum(m.qty), 0) INTO v_remedied FROM br13_remedies m JOIN br13_case_lines cl ON cl.id = m.case_line_id
   WHERE cl.br06_return_line_id = l.id AND m.remedy_kind IN ('REPLACEMENT','ALTERNATE_PRODUCT','SUPPLIER_REPAIR');
  SELECT COALESCE(sum(received_quantity), 0) INTO v_received FROM br06_grn_lines WHERE replacement_of_return_line_id = l.id;
  IF p_qty IS NULL OR p_qty <= 0 OR v_received + p_qty > v_remedied THEN
    RAISE EXCEPTION 'BR06: replacement quantity % exceeds the Purchase-recorded replacement remedy (% remedied, % already received)',
      p_qty, trim_scale(v_remedied), trim_scale(v_received);
  END IF;
  SELECT * INTO pl FROM br06_po_lines WHERE id = l.po_line_id;
  INSERT INTO br06_grns(company_id, po_id, grn_number, received_by_id, notes)
  VALUES (p_company, r.po_id, br06_next_grn_number(p_company), p_actor,
          COALESCE(NULLIF(btrim(p_notes),'') || ' / ', '') || 'Supplier replacement for return line ' || l.id)
  RETURNING id INTO v_grn;
  INSERT INTO br06_grn_lines(grn_id, po_line_id, item_bridge_id, uom, ordered_quantity, received_quantity, replacement_of_return_line_id)
  VALUES (v_grn, pl.id, pl.item_bridge_id, pl.uom, pl.quantity, p_qty, l.id);
  RETURN v_grn;
END $$;

-- Original supplier invoice (configured AP officer). There is no AP / payables module: Finance enters the invoice.
CREATE OR REPLACE FUNCTION br08_register_supplier_invoice(p_company uuid, p_actor uuid, p_po uuid, p_number text, p_date date,
  p_currency text, p_taxable bigint, p_tax bigint, p_paid bigint, p_document text)
RETURNS uuid LANGUAGE plpgsql AS $$
DECLARE po br06_supplier_purchase_orders%ROWTYPE; v_id uuid;
BEGIN
  PERFORM br13_assert_configured_role(p_company, 'AP', p_actor, 'supplier invoice registration (supplier_refund_authority_role)');
  SELECT * INTO po FROM br06_supplier_purchase_orders WHERE id = p_po AND company_id = p_company;
  IF NOT FOUND THEN RAISE EXCEPTION 'BR08: purchase order not found in this company'; END IF;
  IF p_currency <> po.currency_code THEN
    RAISE EXCEPTION 'BR08: supplier invoice currency % does not match the PO currency %', p_currency, po.currency_code;
  END IF;
  IF p_date > br08_local_today(p_company) THEN RAISE EXCEPTION 'BR08: supplier invoice date cannot be in the future'; END IF;
  PERFORM br13_enter();
  INSERT INTO br08_supplier_invoice_refs(company_id, po_id, supplier_id, supplier_invoice_number, invoice_date, currency_code,
     taxable_paise, tax_paise, total_paise, paid_paise, document_uri, registered_by_id)
  VALUES (p_company, p_po, po.supplier_id, btrim(p_number), p_date, p_currency, p_taxable, p_tax, p_taxable + p_tax,
     COALESCE(p_paid, 0), p_document, p_actor) RETURNING id INTO v_id;
  PERFORM br13_leave();
  RETURN v_id;
END $$;

-- AP request (PURCHASE, idempotent on p_idem): validated against the original supplier invoice + PO + line.
-- line basis = round(remedy qty x PO unit price x 100 x invoice total / invoice taxable) (tax at the invoice ratio).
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
  IF p_amount IS NULL OR p_amount <= 0 THEN RAISE EXCEPTION 'BR13: AP amount must be > 0 paise'; END IF;
  SELECT COALESCE(sum(amount_paise), 0) INTO v_req FROM br13_ap_requests WHERE remedy_id = p_remedy;
  IF v_req + p_amount > m.amount_paise THEN
    RAISE EXCEPTION 'BR13: AP amount exceeds the remedy amount (remedy %, already requested %, requested %)', m.amount_paise, v_req, p_amount;
  END IF;
  SELECT l.po_line_id INTO v_po_line FROM br06_supplier_return_lines l JOIN br13_case_lines cl ON cl.br06_return_line_id = l.id
   WHERE cl.id = m.case_line_id;
  SELECT unit_price INTO v_price FROM br06_po_lines WHERE id = v_po_line;
  v_basis := round(m.qty * v_price * 100 * inv.total_paise / inv.taxable_paise);
  IF p_amount > v_basis THEN
    RAISE EXCEPTION 'BR13: AP amount % exceeds the line value % (qty % x PO rate % incl. invoice tax)', p_amount, v_basis,
      trim_scale(m.qty), trim_scale(v_price);
  END IF;
  SELECT COALESCE(sum(amount_paise), 0) INTO v_inv_used FROM br13_ap_requests
   WHERE supplier_invoice_ref_id = inv.id AND request_kind = v_kind;
  IF v_kind = 'VENDOR_CREDIT' AND v_inv_used + p_amount > inv.total_paise THEN
    RAISE EXCEPTION 'BR13: credit exceeds the supplier invoice (total %, already credited / requested %, requested %)',
      inv.total_paise, v_inv_used, p_amount;
  END IF;
  IF v_kind = 'SUPPLIER_REFUND' AND v_inv_used + p_amount > inv.paid_paise THEN
    RAISE EXCEPTION 'BR13: refund exceeds what was paid on the supplier invoice (paid %, already requested %, requested %)',
      inv.paid_paise, v_inv_used, p_amount;
  END IF;
  PERFORM br13_enter();
  INSERT INTO br13_ap_requests(company_id, case_id, remedy_id, request_kind, supplier_invoice_ref_id, supplier_id, amount_paise,
     currency_code, line_basis_paise, idempotency_key, requested_by_id)
  VALUES (p_company, c.id, p_remedy, v_kind, inv.id, c.supplier_id, p_amount, inv.currency_code, v_basis, p_idem, p_actor)
  RETURNING id INTO v_id;
  PERFORM br13_leave();
  RETURN v_id;
END $$;

-- Finance posting (configured AP officer, idempotent on p_idem). Guards: br08_guard_supplier_ap_posting.
CREATE OR REPLACE FUNCTION br08_post_supplier_ap(p_company uuid, p_actor uuid, p_request uuid, p_external text, p_bank text,
  p_posted_on date, p_idem text)
RETURNS uuid LANGUAGE plpgsql AS $$
DECLARE r br13_ap_requests%ROWTYPE; v_existing br08_supplier_ap_postings%ROWTYPE; v_id uuid;
BEGIN
  IF NULLIF(btrim(p_idem),'') IS NULL THEN RAISE EXCEPTION 'BR08: an AP posting needs an Idempotency-Key'; END IF;
  SELECT * INTO v_existing FROM br08_supplier_ap_postings WHERE company_id = p_company AND idempotency_key = p_idem;
  IF FOUND THEN
    IF v_existing.ap_request_id = p_request THEN RETURN v_existing.id; END IF;
    RAISE EXCEPTION 'BR08: Idempotency-Key already used for a different AP posting';
  END IF;
  SELECT * INTO r FROM br13_ap_requests WHERE id = p_request AND company_id = p_company;
  IF NOT FOUND THEN RAISE EXCEPTION 'BR08: AP request not found in this company'; END IF;
  PERFORM br13_enter();
  INSERT INTO br08_supplier_ap_postings(company_id, ap_request_id, supplier_invoice_ref_id, supplier_id, posting_kind, amount_paise,
     currency_code, external_ap_document_ref, bank_reference, posted_on, idempotency_key, posted_by_id, role_code)
  VALUES (p_company, r.id, r.supplier_invoice_ref_id, r.supplier_id, r.request_kind, r.amount_paise, r.currency_code,
     p_external, NULLIF(btrim(p_bank),''), p_posted_on, p_idem, p_actor, 'pending')
  RETURNING id INTO v_id;
  UPDATE br13_ap_requests SET status = 'POSTED' WHERE id = r.id;
  PERFORM br13_leave();
  RETURN v_id;
END $$;

CREATE OR REPLACE FUNCTION br13_record_communication(p_company uuid, p_actor uuid, p_case uuid, p_kind text, p_channel text,
  p_summary text, p_evidence text, p_sent_at timestamptz)
RETURNS uuid LANGUAGE plpgsql AS $$
DECLARE v_status text; v_id uuid;
BEGIN
  PERFORM br13_assert_role(p_company, p_actor, 'PURCHASE', 'record a supplier communication');
  SELECT status INTO v_status FROM br13_cases WHERE id = p_case AND company_id = p_company;
  IF v_status IS NULL THEN RAISE EXCEPTION 'BR13: supplier return case not found in this company'; END IF;
  IF v_status IN ('CLOSED','CANCELLED') THEN RAISE EXCEPTION 'BR13: the supplier return case is %', v_status; END IF;
  IF p_sent_at IS NOT NULL AND p_sent_at > now() + interval '5 minutes' THEN RAISE EXCEPTION 'BR13: sent_at cannot be in the future'; END IF;
  PERFORM br13_enter();
  INSERT INTO br13_communications(company_id, case_id, comm_kind, channel, summary, evidence_uri, sent_at, recorded_by_id)
  VALUES (p_company, p_case, p_kind, p_channel, p_summary, p_evidence, COALESCE(p_sent_at, now()), p_actor) RETURNING id INTO v_id;
  PERFORM br13_leave();
  RETURN v_id;
END $$;

-- 9 ---------------------------------------------------------------- remedy verification + closure
-- Verified against the OWNING rows: replacement = BR-06 replacement GRN lines posted with accepted qty in MAIN_STORE
-- (ledger receipt ref); credit / refund = Finance-posted BR-08 supplier-AP rows; settlement = write-off approval (+ AP).
CREATE OR REPLACE FUNCTION br13_remedy_done(p_remedy uuid)
RETURNS boolean LANGUAGE plpgsql STABLE AS $$
DECLARE m br13_remedies%ROWTYPE; v_line uuid; v_needed numeric; v_got numeric; v_posted bigint;
BEGIN
  SELECT * INTO m FROM br13_remedies WHERE id = p_remedy;
  IF m.remedy_kind = 'REJECTION' THEN RETURN true; END IF;
  IF m.remedy_kind IN ('REPLACEMENT','ALTERNATE_PRODUCT','SUPPLIER_REPAIR') THEN
    SELECT br06_return_line_id INTO v_line FROM br13_case_lines WHERE id = m.case_line_id;
    SELECT COALESCE(sum(qty), 0) INTO v_needed FROM br13_remedies
     WHERE case_line_id = m.case_line_id AND remedy_kind IN ('REPLACEMENT','ALTERNATE_PRODUCT','SUPPLIER_REPAIR');
    SELECT COALESCE(sum(accepted_quantity), 0) INTO v_got FROM br06_grn_lines
     WHERE replacement_of_return_line_id = v_line AND posted_at IS NOT NULL AND main_store_movement_ref IS NOT NULL;
    RETURN v_got >= v_needed;
  END IF;
  SELECT COALESCE(sum(p.amount_paise), 0) INTO v_posted FROM br08_supplier_ap_postings p
    JOIN br13_ap_requests r ON r.id = p.ap_request_id WHERE r.remedy_id = p_remedy;
  IF m.remedy_kind = 'PARTIAL_SETTLEMENT' THEN
    RETURN m.settlement_approved_by_id IS NOT NULL AND v_posted >= m.amount_paise;
  END IF;
  RETURN v_posted >= m.amount_paise;
END $$;

CREATE OR REPLACE FUNCTION br13_closure_blocker(p_case uuid)
RETURNS text LANGUAGE plpgsql STABLE AS $$
DECLARE c br13_cases%ROWTYPE; ln record; v_rem numeric; m record;
BEGIN
  SELECT * INTO c FROM br13_cases WHERE id = p_case;
  IF c.status <> 'AUTHORISED' THEN RETURN format('the case is %s; only an AUTHORISED supplier return closes', c.status); END IF;
  IF NOT EXISTS (SELECT 1 FROM br13_case_lines WHERE case_id = p_case) THEN RETURN 'the case has no lines'; END IF;
  FOR ln IN SELECT l.*, cl.id AS case_line_id FROM br06_supplier_return_lines l JOIN br13_case_lines cl ON cl.br06_return_line_id = l.id
             WHERE cl.case_id = p_case ORDER BY l.line_no LOOP
    IF ln.source_location <> 'NOT_RECEIVED' AND br13_line_outward_qty(ln.id, true) < ln.qty THEN
      RETURN format('stock / custody not settled: line %s has %s of %s handed over to the supplier',
                    ln.line_no, trim_scale(br13_line_outward_qty(ln.id, true)), trim_scale(ln.qty));
    END IF;
    IF EXISTS (SELECT 1 FROM br13_outward_lines ol JOIN br13_outwards o ON o.id = ol.outward_id
                WHERE ol.br06_return_line_id = ln.id AND o.status = 'HANDED_OVER' AND ln.source_location IN ('MAIN_STORE','QUARANTINE')
                  AND NOT EXISTS (SELECT 1 FROM br13_inventory_postings p WHERE p.outward_line_id = ol.id AND p.state = 'ACKNOWLEDGED')) THEN
      RETURN format('stock not settled: line %s has an outward without a ledger acknowledgement', ln.line_no);
    END IF;
    IF EXISTS (SELECT 1 FROM br13_outwards o JOIN br13_outward_lines ol ON ol.outward_id = o.id
                WHERE ol.br06_return_line_id = ln.id AND o.status = 'DRAFT') THEN
      RETURN format('custody not settled: line %s is on a DRAFT outward', ln.line_no);
    END IF;
    SELECT COALESCE(sum(qty), 0) INTO v_rem FROM br13_remedies WHERE case_line_id = ln.case_line_id;
    IF v_rem < ln.qty THEN
      RETURN format('unresolved line %s: %s of %s has a supplier remedy', ln.line_no, trim_scale(v_rem), trim_scale(ln.qty));
    END IF;
    FOR m IN SELECT * FROM br13_remedies WHERE case_line_id = ln.case_line_id ORDER BY decided_at LOOP
      IF NOT br13_remedy_done(m.id) THEN
        RETURN format('line %s: %s remedy not verified (%s)', ln.line_no, m.remedy_kind,
          CASE WHEN m.remedy_kind IN ('VENDOR_CREDIT','SUPPLIER_REFUND') THEN 'needs a Finance-posted supplier AP entry'
               WHEN m.remedy_kind = 'PARTIAL_SETTLEMENT' THEN 'needs write-off approval and the Finance-posted AP entry'
               ELSE 'needs the replacement GRN posted and accepted into MAIN_STORE' END);
      END IF;
    END LOOP;
  END LOOP;
  IF EXISTS (SELECT 1 FROM br13_disputes WHERE case_id = p_case AND status = 'OPEN') THEN
    RETURN 'an open supplier dispute';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM br13_communications WHERE case_id = p_case) THEN
    RETURN 'no supplier communication recorded';
  END IF;
  RETURN NULL;
END $$;

CREATE OR REPLACE FUNCTION br13_close_case(p_company uuid, p_actor uuid, p_case uuid, p_reason text, p_review_evidence text)
RETURNS void LANGUAGE plpgsql AS $$
DECLARE c br13_cases%ROWTYPE; v_block text;
BEGIN
  PERFORM br13_assert_role(p_company, p_actor, 'PURCHASE', 'close a supplier return');
  SELECT * INTO c FROM br13_cases WHERE id = p_case AND company_id = p_company FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'BR13: supplier return case not found in this company'; END IF;
  v_block := br13_closure_blocker(p_case);
  IF v_block IS NOT NULL THEN RAISE EXCEPTION 'BR13: cannot close: %', v_block; END IF;
  IF NULLIF(btrim(p_reason),'') IS NULL THEN RAISE EXCEPTION 'BR13: closure needs a reason'; END IF;
  IF NULLIF(btrim(p_review_evidence),'') IS NULL THEN
    RAISE EXCEPTION 'BR13: cannot close: Purchase reviewer evidence is missing';
  END IF;
  PERFORM br13_enter();
  UPDATE br13_cases SET status = 'CLOSED', closed_by_id = p_actor, closed_at = now(), closure_reason = p_reason,
         closure_review_evidence_uri = p_review_evidence WHERE id = p_case;
  UPDATE br06_supplier_returns SET status = 'CLOSED' WHERE id = c.br06_supplier_return_id;
  PERFORM br13_leave();
END $$;
