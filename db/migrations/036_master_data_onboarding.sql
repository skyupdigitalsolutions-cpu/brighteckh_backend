-- ============================================================================
-- 036 — Master data onboarding (BR-01B / BR-01C): create → pending → approve for
-- customers, suppliers, equipment models; system-issued Item / Assembly Master codes.
-- Additive only (8 Dec 2026). No existing row, constraint or function changes meaning.
--
-- Sources: BR-01B Master Data Fields Approval Workbook Rev00 (IM-001..036, AM-001..027, "Draft for
-- Client Review") and the BR-01ABC Interactive UI Preview (Customer / Supplier Master forms; approval
-- matrix "Draft permissions, not policy decisions"). Decisions D02/D03 (who creates / approves masters)
-- are still PENDING with Brightech, so:
--   * customer approver  = company_policy_config.customer_approval_authority_role  (NEW, UNSEEDED = BLOCKED)
--   * supplier approver  = company_policy_config.supplier_approval_authority_role  (NEW, UNSEEDED = BLOCKED;
--                          the preview only *proposes* Management)
--   * Item / Assembly Master approval stays PURCHASE (unchanged since the 19 Nov 2026 security fix).
--
-- 1. customers: trade name, contact person, WhatsApp, PAN, duplicate-review note, created / decided by.
--    customers_gstin_check (013) already enforces the GSTIN format + state = first two digits.
-- 2. fdn_suppliers: contact + address fields, duplicate-review note, created / decided by.
-- 3. assemblies (the service equipment models a JIN group picks): duplicate note + created / decided by.
-- 4. company_policy_config: the two approver roles.
-- 5. Numbering (house convention, NOT client-specified — flagged in MANDATORY_FIELDS.md / CLAUDE.md §4o):
--    customers CUST-<CODE>-000001 (company counter, like SE/SQ/SO); suppliers SUP-00001 (global table; the
--    format is the BR-01B IM-028 example); equipment models EQM-000001 (global table).
-- 6. fdn_next_master_code(kind, cc, ss, tt): next 12-digit BR-01A code CC+SS+TT+NNNNNN (class must be an
--    ACTIVE dictionary row; serialised per class with an advisory lock so concurrent requests never collide).
-- ============================================================================

-- 1 ---------------------------------------------------------------------------
ALTER TABLE customers
  ADD COLUMN trade_name varchar(200),
  ADD COLUMN contact_person varchar(150),
  ADD COLUMN whatsapp varchar(30),
  ADD COLUMN pan varchar(10) CHECK (pan IS NULL OR pan ~ '^[A-Z]{5}[0-9]{4}[A-Z]$'),
  ADD COLUMN duplicate_review_note text,
  ADD COLUMN created_by_id uuid REFERENCES employees(id),
  ADD COLUMN decided_by_id uuid REFERENCES employees(id),
  ADD COLUMN decided_at timestamptz,
  ADD COLUMN decision_note text,
  ADD COLUMN updated_at timestamptz NOT NULL DEFAULT now();

-- 2 ---------------------------------------------------------------------------
ALTER TABLE fdn_suppliers
  ADD COLUMN contact_person varchar(150),
  ADD COLUMN mobile varchar(30),
  ADD COLUMN whatsapp varchar(30),
  ADD COLUMN email varchar(254),
  ADD COLUMN address text,
  ADD COLUMN state_code char(2) REFERENCES gst_states(state_code),
  ADD COLUMN material_scope varchar(300),
  ADD COLUMN lead_time_days integer CHECK (lead_time_days IS NULL OR lead_time_days >= 0),
  ADD COLUMN duplicate_review_note text,
  ADD COLUMN created_by_id uuid REFERENCES employees(id),
  ADD COLUMN decided_by_id uuid REFERENCES employees(id),
  ADD COLUMN decided_at timestamptz,
  ADD COLUMN decision_note text,
  ADD CONSTRAINT fdn_suppliers_pan_check CHECK (pan IS NULL OR pan ~ '^[A-Z]{5}[0-9]{4}[A-Z]$') NOT VALID;

-- 3 ---------------------------------------------------------------------------
ALTER TABLE assemblies
  ADD COLUMN duplicate_review_note text,
  ADD COLUMN created_by_id uuid REFERENCES employees(id),
  ADD COLUMN decided_by_id uuid REFERENCES employees(id),
  ADD COLUMN decided_at timestamptz,
  ADD COLUMN decision_note text;

-- 4 ---------------------------------------------------------------------------
ALTER TABLE company_policy_config
  ADD COLUMN customer_approval_authority_role varchar(40) CHECK (customer_approval_authority_role IN
    ('PURCHASE','ENGINEER','SALES','STORES_QUALITY','EXTERNAL_COORD','FINANCE','MANAGEMENT','SYSTEM_ADMIN')),
  ADD COLUMN supplier_approval_authority_role varchar(40) CHECK (supplier_approval_authority_role IN
    ('PURCHASE','ENGINEER','SALES','STORES_QUALITY','EXTERNAL_COORD','FINANCE','MANAGEMENT','SYSTEM_ADMIN'));

-- 5 ---------------------------------------------------------------------------
ALTER TABLE company_number_counters DROP CONSTRAINT company_number_counters_number_kind_check;
ALTER TABLE company_number_counters ADD CONSTRAINT company_number_counters_number_kind_check
  CHECK (number_kind IN ('JIN','JOB','MR','QT','PO','GRN','ASC','SE','SQ','SO','SOUT','RMA','RREC','ROUT','SRN','VOUT','CUST'));

CREATE OR REPLACE FUNCTION mdm_next_customer_code(p_company uuid)
RETURNS varchar LANGUAGE plpgsql AS $$
DECLARE v_code varchar(3); v_seq bigint;
BEGIN
  SELECT entity_code INTO v_code FROM legal_entities WHERE id=p_company AND is_active;
  IF v_code IS NULL THEN RAISE EXCEPTION 'Company missing or inactive'; END IF;
  LOOP
    INSERT INTO company_number_counters(company_id,number_kind,last_value) VALUES (p_company,'CUST',1)
    ON CONFLICT (company_id,number_kind) DO UPDATE SET last_value=company_number_counters.last_value+1, changed_at=now()
    RETURNING last_value INTO v_seq;
    -- skip a number a legacy / seeded row already uses (customer_code is unique per company)
    EXIT WHEN NOT EXISTS (SELECT 1 FROM customers WHERE company_id=p_company
                           AND customer_code = 'CUST-'||v_code||'-'||lpad(v_seq::text,6,'0'));
  END LOOP;
  RETURN 'CUST-'||v_code||'-'||lpad(v_seq::text,6,'0');
END $$;

-- Global tables (no company): next number = highest existing + 1, serialised by an advisory lock.
CREATE OR REPLACE FUNCTION mdm_next_global_code(p_kind text)
RETURNS varchar LANGUAGE plpgsql AS $$
DECLARE v_n bigint;
BEGIN
  IF p_kind = 'SUP' THEN
    PERFORM pg_advisory_xact_lock(hashtext('mdm_code:SUP'));
    SELECT COALESCE(max(substring(supplier_code FROM 5)::bigint),0)+1 INTO v_n
      FROM fdn_suppliers WHERE supplier_code ~ '^SUP-[0-9]{5,}$';
    RETURN 'SUP-'||lpad(v_n::text,5,'0');
  ELSIF p_kind = 'EQM' THEN
    PERFORM pg_advisory_xact_lock(hashtext('mdm_code:EQM'));
    SELECT COALESCE(max(substring(assembly_code FROM 5)::bigint),0)+1 INTO v_n
      FROM assemblies WHERE assembly_code ~ '^EQM-[0-9]{6,}$';
    RETURN 'EQM-'||lpad(v_n::text,6,'0');
  END IF;
  RAISE EXCEPTION 'Unknown master code kind %', p_kind;
END $$;

-- 6 ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION fdn_next_master_code(p_kind varchar, p_cc char, p_ss char, p_tt char)
RETURNS char(12) LANGUAGE plpgsql AS $$
DECLARE v_prefix text := p_cc||p_ss||p_tt; v_n bigint;
BEGIN
  IF p_kind NOT IN ('ITEM','ASSEMBLY') THEN RAISE EXCEPTION 'Unknown master kind %', p_kind; END IF;
  IF NOT EXISTS (SELECT 1 FROM fdn_code_dictionary
                  WHERE kind=p_kind AND cc=p_cc AND ss=p_ss AND tt=p_tt AND is_active) THEN
    RAISE EXCEPTION 'Category % / % / % is not an active % class in the code dictionary', p_cc, p_ss, p_tt, lower(p_kind)
      USING ERRCODE = 'foreign_key_violation';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtext('fdn_code:'||p_kind||':'||v_prefix));
  IF p_kind = 'ITEM' THEN
    SELECT COALESCE(max(right(item_code,6)::bigint),0)+1 INTO v_n FROM fdn_item_master WHERE left(item_code,6)=v_prefix;
  ELSE
    SELECT COALESCE(max(right(assembly_code,6)::bigint),0)+1 INTO v_n FROM fdn_assembly_master WHERE left(assembly_code,6)=v_prefix;
  END IF;
  IF v_n > 999999 THEN RAISE EXCEPTION 'Class % has no codes left', v_prefix; END IF;
  RETURN v_prefix||lpad(v_n::text,6,'0');
END $$;
