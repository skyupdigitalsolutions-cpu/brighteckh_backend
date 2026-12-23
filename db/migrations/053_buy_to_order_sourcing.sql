-- 053 · Client-demo feedback (23 Dec 2026): buy-to-order sourcing for product sales, new parts on an enquiry, the 2-day
-- unquoted reminder, internal / external engineers on assignment, and a Sales "for information" alert on inspection submit.
--
-- A1  New parts on an enquiry: br11_enquiry_lines already allowed a line with no Item Master item (free description). It now
--     also keeps the part number / make Sales typed (provisional). PURCHASE formalises the line later by linking it to an Item
--     Master item (an existing one, or one Purchase creates through the normal Masters API -- only Purchase creates items):
--     br11_enquiry_line_items (append-only, one per line). br11_enquiry_line_item(line) = the line's item, typed or formalised.
-- A2  Unquoted reminder: ntf_run_enquiry_reminders(company) (called by the notification scheduler with ntf_run_reminders):
--     an enquiry still waiting for a quote (the 051 ENQUIRY_TO_QUOTE rule) 2 days (48 h) after it was registered alerts
--     Purchase, refreshed unread once a day until a quote is issued (one alert per enquiry, ntf_upsert_task).
-- B   Supplier enquiry (RFQ) for a customer enquiry, REUSING the BR-04 RFQ tables: br04_rfqs / br04_rfq_lines /
--     br04_rfq_supplier_invites / br04_supplier_offer_* (offers recorded through the existing POST /rfqs/:id/offers, validity
--     through POST /offer-lines/:id/mark-validity). The link to the enquiry replaces the repair job-shortage source:
--     br11_enquiry_rfqs (one RFQ per enquiry) + br11_enquiry_rfq_lines (RFQ line -> enquiry line). A sales RFQ invites only
--     ACTIVE Supplier Master rows (supplier_master_id set, no duplicates). br11_v_sales_rfq_offers ranks every supplier's latest
--     offer per enquiry line by landed unit cost (INR, not marked non-compliant): price_rank 1 = the LOWEST.
--     The customer price of a quote line can be built from an offer + Purchase's margin (percent OR fixed amount per unit):
--     br11_quote_line_costings (Purchase-only cost record, never on the customer quote; the quote line price must equal
--     cost + margin, computed by br11_costed_price). Picking an offer that is not the lowest needs a reason.
-- B5  A supplier PO for a sales order (the sourcing authorisation AND the SALES_ORDER PO header) is refused until the customer
--     has accepted the quotation: the newest customer response on the order's quote revision is ACCEPTED / PART_ACCEPTED.
-- C1  External engineers: br02_external_engineers (Purchase-managed: name, mobile, email, linked vendor = an ACTIVE service
--     subcontractor supplier). Assigning a job to an external engineer = an external-vendor send-out (052) to that engineer's
--     vendor; br02_job_outsourcings.external_engineer_id records who. External engineers have no login: the unit goes out on
--     the job-work challan and the job re-enters the in-house flow when it is received back (052).
-- C2  Inspection report submitted -> every active Sales user gets an informational alert (no action, never a badge), linked
--     to the read-only Sales job page /s/jobs/<job>; the Purchase review alert (051) is unchanged.
-- Alerts use their own trigger (ntf_on_053_audit); ntf_on_audit (051) is untouched. Task rules are extended by wrapping again:
-- ntf_task_pending / ntf_task_role (052) are renamed *_052 and called for every other type.

-- ============================================================================================ A1 provisional parts
ALTER TABLE br11_enquiry_lines ADD COLUMN IF NOT EXISTS part_number varchar(140);
ALTER TABLE br11_enquiry_lines ADD COLUMN IF NOT EXISTS manufacturer varchar(140);

CREATE TABLE br11_enquiry_line_items (
  enquiry_line_id uuid PRIMARY KEY REFERENCES br11_enquiry_lines(id),
  company_id uuid NOT NULL REFERENCES legal_entities(id),
  item_id uuid NOT NULL REFERENCES fdn_item_master(id),
  linked_by_id uuid NOT NULL,
  linked_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (company_id, linked_by_id) REFERENCES employees(company_id, id)
);

CREATE OR REPLACE FUNCTION br11_guard_enquiry_line_item()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE l br11_enquiry_lines%ROWTYPE; v_status text;
BEGIN
  IF TG_OP <> 'INSERT' THEN
    RAISE EXCEPTION 'A formalised enquiry line keeps its Item Master item.';
  END IF;
  IF NOT br08_has_role(NEW.company_id, NEW.linked_by_id, 'PURCHASE') THEN
    RAISE EXCEPTION 'Only Purchase links an enquiry line to the Item Master.';
  END IF;
  SELECT * INTO l FROM br11_enquiry_lines WHERE id = NEW.enquiry_line_id;
  IF NOT FOUND OR l.company_id <> NEW.company_id THEN RAISE EXCEPTION 'Enquiry line not found.'; END IF;
  IF l.item_id IS NOT NULL THEN RAISE EXCEPTION 'This enquiry line already names an Item Master item.'; END IF;
  SELECT status INTO v_status FROM br11_sales_enquiries WHERE id = l.enquiry_id;
  IF v_status = 'CANCELLED' THEN RAISE EXCEPTION 'The enquiry is cancelled.'; END IF;
  NEW.linked_at := now();
  RETURN NEW;
END $$;
CREATE TRIGGER trg_br11_enquiry_line_item BEFORE INSERT OR UPDATE OR DELETE ON br11_enquiry_line_items
  FOR EACH ROW EXECUTE FUNCTION br11_guard_enquiry_line_item();

-- The line's Item Master item: typed by Sales, else linked by Purchase, else NULL (still a provisional part).
CREATE OR REPLACE FUNCTION br11_enquiry_line_item(p_line uuid) RETURNS uuid LANGUAGE sql STABLE AS $$
  SELECT COALESCE(l.item_id, li.item_id) FROM br11_enquiry_lines l
    LEFT JOIN br11_enquiry_line_items li ON li.enquiry_line_id = l.id WHERE l.id = p_line
$$;

-- ============================================================================================ B supplier enquiry (RFQ)
CREATE TABLE br11_enquiry_rfqs (
  rfq_id uuid PRIMARY KEY REFERENCES br04_rfqs(id),
  company_id uuid NOT NULL REFERENCES legal_entities(id),
  enquiry_id uuid NOT NULL UNIQUE,
  created_by_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (company_id, enquiry_id) REFERENCES br11_sales_enquiries(company_id, id),
  FOREIGN KEY (company_id, created_by_id) REFERENCES employees(company_id, id)
);

CREATE TABLE br11_enquiry_rfq_lines (
  rfq_line_id uuid PRIMARY KEY REFERENCES br04_rfq_lines(id),
  rfq_id uuid NOT NULL REFERENCES br11_enquiry_rfqs(rfq_id),
  enquiry_line_id uuid NOT NULL REFERENCES br11_enquiry_lines(id),
  UNIQUE (rfq_id, enquiry_line_id)
);

CREATE OR REPLACE FUNCTION br11_guard_enquiry_rfq()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE v_status text; v_rfq_company uuid;
BEGIN
  IF TG_OP <> 'INSERT' THEN RAISE EXCEPTION 'The link between a supplier enquiry and a customer enquiry cannot be changed.'; END IF;
  IF NOT br08_has_role(NEW.company_id, NEW.created_by_id, 'PURCHASE') THEN
    RAISE EXCEPTION 'Only Purchase sends a supplier enquiry.';
  END IF;
  SELECT status INTO v_status FROM br11_sales_enquiries WHERE id = NEW.enquiry_id AND company_id = NEW.company_id;
  IF v_status IS NULL THEN RAISE EXCEPTION 'Enquiry not found.'; END IF;
  IF v_status = 'CANCELLED' THEN RAISE EXCEPTION 'The enquiry is cancelled.'; END IF;
  SELECT company_id INTO v_rfq_company FROM br04_rfqs WHERE id = NEW.rfq_id;
  IF v_rfq_company IS DISTINCT FROM NEW.company_id THEN RAISE EXCEPTION 'The supplier enquiry belongs to another company.'; END IF;
  IF EXISTS (SELECT 1 FROM br04_rfq_lines l JOIN br04_rfq_line_sources s ON s.rfq_line_id = l.id WHERE l.rfq_id = NEW.rfq_id) THEN
    RAISE EXCEPTION 'This RFQ is for a repair job.';
  END IF;
  NEW.created_at := now();
  RETURN NEW;
END $$;
CREATE TRIGGER trg_br11_enquiry_rfq BEFORE INSERT OR UPDATE OR DELETE ON br11_enquiry_rfqs
  FOR EACH ROW EXECUTE FUNCTION br11_guard_enquiry_rfq();

CREATE OR REPLACE FUNCTION br11_guard_enquiry_rfq_line()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE er br11_enquiry_rfqs%ROWTYPE; rl br04_rfq_lines%ROWTYPE; v_item uuid; v_line_enquiry uuid; v_bridge_item uuid;
BEGIN
  IF TG_OP <> 'INSERT' THEN RAISE EXCEPTION 'A supplier enquiry line cannot be changed.'; END IF;
  SELECT * INTO er FROM br11_enquiry_rfqs WHERE rfq_id = NEW.rfq_id;
  SELECT * INTO rl FROM br04_rfq_lines WHERE id = NEW.rfq_line_id;
  IF rl.rfq_id IS DISTINCT FROM NEW.rfq_id THEN RAISE EXCEPTION 'The RFQ line is on another RFQ.'; END IF;
  SELECT enquiry_id INTO v_line_enquiry FROM br11_enquiry_lines WHERE id = NEW.enquiry_line_id;
  IF v_line_enquiry IS DISTINCT FROM er.enquiry_id THEN RAISE EXCEPTION 'The enquiry line is on another enquiry.'; END IF;
  v_item := br11_enquiry_line_item(NEW.enquiry_line_id);
  IF v_item IS NULL THEN
    RAISE EXCEPTION 'This enquiry line is a new part: link it to an Item Master item before asking suppliers.';
  END IF;
  SELECT item_id INTO v_bridge_item FROM br03_item_catalog_bridge WHERE id = rl.item_bridge_id;
  IF v_bridge_item IS DISTINCT FROM v_item THEN RAISE EXCEPTION 'The RFQ line item differs from the enquiry line item.'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER trg_br11_enquiry_rfq_line BEFORE INSERT OR UPDATE OR DELETE ON br11_enquiry_rfq_lines
  FOR EACH ROW EXECUTE FUNCTION br11_guard_enquiry_rfq_line();

-- A sales RFQ invites only ACTIVE Supplier Master rows, each once. (Repair RFQ invites are unchanged: name snapshot only.)
CREATE OR REPLACE FUNCTION br11_guard_sales_rfq_invite()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM br11_enquiry_rfqs WHERE rfq_id = NEW.rfq_id) THEN RETURN NEW; END IF;
  IF TG_OP = 'UPDATE' THEN
    IF NEW.supplier_master_id IS DISTINCT FROM OLD.supplier_master_id THEN
      RAISE EXCEPTION 'The supplier of an invitation cannot be changed.';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.supplier_master_id IS NULL
     OR NOT EXISTS (SELECT 1 FROM fdn_suppliers s WHERE s.id = NEW.supplier_master_id AND s.status = 'ACTIVE') THEN
    RAISE EXCEPTION 'Pick an active supplier from the Supplier Master.';
  END IF;
  IF EXISTS (SELECT 1 FROM br04_rfq_supplier_invites i WHERE i.rfq_id = NEW.rfq_id AND i.supplier_master_id = NEW.supplier_master_id) THEN
    RAISE EXCEPTION 'This supplier is already on the supplier enquiry.';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER trg_br11_sales_rfq_invite BEFORE INSERT OR UPDATE ON br04_rfq_supplier_invites
  FOR EACH ROW EXECUTE FUNCTION br11_guard_sales_rfq_invite();

-- Every supplier's LATEST offer line (newest RECEIVED offer header per invitation, its newest version) for each enquiry line
-- of a sales RFQ, with the landed unit cost in paise. eligible = INR and not marked non-compliant; price_rank among eligible
-- offers of the same enquiry line by landed unit cost, then delivery days (1 = the lowest).
CREATE OR REPLACE VIEW br11_v_sales_rfq_offers AS
WITH latest AS (
  SELECT DISTINCT ON (h.supplier_invite_id) h.id AS offer_header_id, h.rfq_id, h.supplier_invite_id, h.currency_code,
         h.supplier_quote_number, h.validity_until, h.attachment_uri, h.created_at AS offered_at, v.id AS version_id
    FROM br04_supplier_offer_headers h
    JOIN br11_enquiry_rfqs er ON er.rfq_id = h.rfq_id
    JOIN LATERAL (SELECT ov.id FROM br04_supplier_offer_versions ov WHERE ov.offer_header_id = h.id
                   ORDER BY ov.version_no DESC LIMIT 1) v ON true
   WHERE h.status = 'RECEIVED'
   ORDER BY h.supplier_invite_id, h.created_at DESC, h.id DESC
), lines AS (
  SELECT er.company_id, er.enquiry_id, erl.enquiry_line_id, ol.id AS offer_line_id, ol.rfq_line_id, lt.rfq_id,
         lt.offer_header_id, lt.supplier_invite_id, i.supplier_master_id AS supplier_id, i.supplier_name_snapshot AS supplier_name,
         lt.currency_code, lt.supplier_quote_number, lt.validity_until, lt.attachment_uri, lt.offered_at,
         ol.offered_make, ol.offered_part_number, ol.product_condition, ol.offered_quantity, ol.quoted_unit_price,
         ol.quoted_discount, ol.freight_packing_nonrecoverable, ol.nonrecoverable_tax, ol.delivery_days, ol.technical_status,
         ol.comparable_landed_cost,
         round(ol.comparable_landed_cost / COALESCE(ol.comparable_quantity, ol.offered_quantity) * 100)::bigint AS unit_cost_paise,
         (lt.currency_code = 'INR' AND ol.technical_status <> 'NONCOMPLIANT') AS eligible
    FROM latest lt
    JOIN br11_enquiry_rfqs er ON er.rfq_id = lt.rfq_id
    JOIN br04_rfq_supplier_invites i ON i.id = lt.supplier_invite_id
    JOIN br04_supplier_offer_lines ol ON ol.offer_version_id = lt.version_id
    JOIN br11_enquiry_rfq_lines erl ON erl.rfq_line_id = ol.rfq_line_id
)
SELECT l.*,
       CASE WHEN l.eligible THEN rank() OVER (PARTITION BY l.enquiry_line_id, l.eligible
                                              ORDER BY l.unit_cost_paise, l.delivery_days NULLS LAST) END::int AS price_rank
  FROM lines l;

-- ---------------------------------------------------------------- B3 margin on top of the supplier price
-- Customer unit price (paise) = supplier landed unit cost + margin: a percent of the cost (half-up to the paisa) or a fixed
-- amount per unit.
CREATE OR REPLACE FUNCTION br11_costed_price(p_cost bigint, p_kind text, p_percent numeric, p_amount bigint)
RETURNS bigint LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE p_kind WHEN 'PERCENT' THEN p_cost + round(p_cost * p_percent / 100)::bigint
                     WHEN 'AMOUNT' THEN p_cost + p_amount END
$$;

CREATE TABLE br11_quote_line_costings (
  quote_line_id uuid PRIMARY KEY REFERENCES br11_quote_lines(id) ON DELETE CASCADE,
  company_id uuid NOT NULL REFERENCES legal_entities(id),
  enquiry_line_id uuid NOT NULL REFERENCES br11_enquiry_lines(id),
  offer_line_id uuid NOT NULL REFERENCES br04_supplier_offer_lines(id),
  supplier_id uuid REFERENCES fdn_suppliers(id),
  supplier_name_snapshot varchar(200) NOT NULL,
  supplier_unit_cost_paise bigint NOT NULL CHECK (supplier_unit_cost_paise >= 0),
  lowest_unit_cost_paise bigint NOT NULL CHECK (lowest_unit_cost_paise >= 0),
  is_lowest boolean NOT NULL,
  not_lowest_reason text,
  margin_kind varchar(8) NOT NULL CHECK (margin_kind IN ('PERCENT', 'AMOUNT')),
  margin_percent numeric(7,3) CHECK (margin_percent >= 0 AND margin_percent <= 1000),
  margin_amount_paise bigint CHECK (margin_amount_paise >= 0),
  unit_price_paise bigint NOT NULL CHECK (unit_price_paise >= 0),
  created_by_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (company_id, created_by_id) REFERENCES employees(company_id, id),
  CHECK ((margin_kind = 'PERCENT') = (margin_percent IS NOT NULL)),
  CHECK ((margin_kind = 'AMOUNT') = (margin_amount_paise IS NOT NULL)),
  CHECK (is_lowest OR NULLIF(btrim(not_lowest_reason), '') IS NOT NULL)
);

CREATE OR REPLACE FUNCTION br11_guard_quote_line_costing()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE ql br11_quote_lines%ROWTYPE; v_status text; v_enquiry uuid; o br11_v_sales_rfq_offers%ROWTYPE; v_low bigint;
        v_line uuid := CASE WHEN TG_OP = 'DELETE' THEN OLD.quote_line_id ELSE NEW.quote_line_id END;
BEGIN
  SELECT r.revision_status INTO v_status FROM br11_quote_lines l JOIN br11_quote_revisions r ON r.id = l.revision_id WHERE l.id = v_line;
  IF TG_OP = 'DELETE' THEN
    -- only together with its quote line while the revision is a draft (ON DELETE CASCADE)
    IF v_status IS NOT NULL AND v_status <> 'DRAFT' THEN RAISE EXCEPTION 'The cost record of an issued quote line is kept.'; END IF;
    RETURN OLD;
  END IF;
  IF TG_OP = 'UPDATE' THEN RAISE EXCEPTION 'The cost record of a quote line cannot be changed: remove the line and add it again.'; END IF;
  IF NOT br08_has_role(NEW.company_id, NEW.created_by_id, 'PURCHASE') THEN
    RAISE EXCEPTION 'Only Purchase prices a quote line from supplier quotes.';
  END IF;
  SELECT * INTO ql FROM br11_quote_lines WHERE id = NEW.quote_line_id;
  IF ql.company_id IS DISTINCT FROM NEW.company_id THEN RAISE EXCEPTION 'Quote line not found.'; END IF;
  IF v_status <> 'DRAFT' THEN RAISE EXCEPTION 'Only a draft quote revision can be priced.'; END IF;
  SELECT q.enquiry_id INTO v_enquiry FROM br11_quote_revisions r JOIN br11_sale_quotations q ON q.id = r.quote_id WHERE r.id = ql.revision_id;
  SELECT * INTO o FROM br11_v_sales_rfq_offers WHERE offer_line_id = NEW.offer_line_id AND enquiry_line_id = NEW.enquiry_line_id;
  IF NOT FOUND OR o.enquiry_id IS DISTINCT FROM v_enquiry THEN
    RAISE EXCEPTION 'Pick a current supplier quote for this enquiry line.';
  END IF;
  IF NOT o.eligible THEN
    RAISE EXCEPTION 'This supplier quote can''t be used: it is marked non-compliant or is not in INR.';
  END IF;
  IF br11_enquiry_line_item(NEW.enquiry_line_id) IS DISTINCT FROM ql.item_id THEN
    RAISE EXCEPTION 'The quote line item differs from the enquiry line item.';
  END IF;
  SELECT min(unit_cost_paise) INTO v_low FROM br11_v_sales_rfq_offers WHERE enquiry_line_id = NEW.enquiry_line_id AND eligible;
  NEW.supplier_id := o.supplier_id;
  NEW.supplier_name_snapshot := o.supplier_name;
  NEW.supplier_unit_cost_paise := o.unit_cost_paise;
  NEW.lowest_unit_cost_paise := v_low;
  NEW.is_lowest := o.unit_cost_paise <= v_low;
  IF NEW.is_lowest THEN NEW.not_lowest_reason := NULL; END IF;
  IF NOT NEW.is_lowest AND NULLIF(btrim(NEW.not_lowest_reason), '') IS NULL THEN
    RAISE EXCEPTION 'This is not the lowest supplier quote (lowest % per unit): give the reason for picking it.', fmt_money_paise(v_low);
  END IF;
  NEW.unit_price_paise := br11_costed_price(o.unit_cost_paise, NEW.margin_kind, NEW.margin_percent, NEW.margin_amount_paise);
  IF ql.unit_price_paise <> NEW.unit_price_paise THEN
    RAISE EXCEPTION 'The quote line price (%) must be the supplier price plus the margin (%).',
      fmt_money_paise(ql.unit_price_paise), fmt_money_paise(NEW.unit_price_paise);
  END IF;
  NEW.created_at := now();
  RETURN NEW;
END $$;
CREATE TRIGGER trg_br11_quote_line_costing BEFORE INSERT OR UPDATE OR DELETE ON br11_quote_line_costings
  FOR EACH ROW EXECUTE FUNCTION br11_guard_quote_line_costing();

-- ---------------------------------------------------------------- B5 supplier PO only after the customer accepted
CREATE OR REPLACE FUNCTION br11_order_customer_accepted(p_order uuid) RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT COALESCE((SELECT cr.response_kind IN ('ACCEPTED', 'PART_ACCEPTED')
                     FROM br11_sales_orders so JOIN br11_customer_quote_responses cr ON cr.revision_id = so.quote_revision_id
                    WHERE so.id = p_order ORDER BY cr.received_at DESC, cr.id DESC LIMIT 1), false)
$$;

CREATE OR REPLACE FUNCTION br11_assert_customer_accepted(p_order uuid) RETURNS void LANGUAGE plpgsql AS $$
DECLARE v_quote text;
BEGIN
  IF br11_order_customer_accepted(p_order) THEN RETURN; END IF;
  SELECT q.quote_number || ' rev ' || r.revision_no INTO v_quote
    FROM br11_sales_orders so JOIN br11_quote_revisions r ON r.id = so.quote_revision_id JOIN br11_sale_quotations q ON q.id = r.quote_id
   WHERE so.id = p_order;
  RAISE EXCEPTION 'Raise the supplier PO only after the customer accepts the quotation: Sales must record the customer''s acceptance on %.',
    COALESCE(v_quote, 'the quotation');
END $$;

CREATE OR REPLACE FUNCTION br11_guard_sourcing_accepted() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM br11_assert_customer_accepted((SELECT sales_order_id FROM br11_sales_order_lines WHERE id = NEW.sales_order_line_id));
  RETURN NEW;
END $$;
CREATE TRIGGER trg_br11_sourcing_accepted BEFORE INSERT ON br06_sales_sourcing_authorisations
  FOR EACH ROW EXECUTE FUNCTION br11_guard_sourcing_accepted();

CREATE OR REPLACE FUNCTION br11_guard_sales_po_accepted() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.purchase_purpose = 'SALES_ORDER' THEN PERFORM br11_assert_customer_accepted(NEW.sales_order_id); END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER trg_br11_sales_po_accepted BEFORE INSERT ON br06_supplier_purchase_orders
  FOR EACH ROW EXECUTE FUNCTION br11_guard_sales_po_accepted();

-- ============================================================================================ C1 external engineers
ALTER TABLE company_number_counters DROP CONSTRAINT company_number_counters_number_kind_check;
ALTER TABLE company_number_counters ADD CONSTRAINT company_number_counters_number_kind_check
  CHECK (number_kind IN ('JIN','JOB','MR','QT','PO','GRN','ASC','SE','SQ','SO','SOUT','RMA','RREC','ROUT','SRN','VOUT','CUST','XENG'));

CREATE TABLE br02_external_engineers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES legal_entities(id),
  engineer_code varchar(30) NOT NULL,
  full_name varchar(160) NOT NULL CHECK (NULLIF(btrim(full_name), '') IS NOT NULL),
  mobile varchar(20) NOT NULL CHECK (NULLIF(btrim(mobile), '') IS NOT NULL),
  email varchar(254),
  vendor_id uuid NOT NULL REFERENCES fdn_suppliers(id),
  skills text,
  is_active boolean NOT NULL DEFAULT true,
  created_by_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_by_id uuid,
  updated_at timestamptz,
  UNIQUE (company_id, id),
  UNIQUE (company_id, engineer_code),
  FOREIGN KEY (company_id, created_by_id) REFERENCES employees(company_id, id),
  FOREIGN KEY (company_id, updated_by_id) REFERENCES employees(company_id, id)
);
-- one external engineer per mobile number in a company (last 10 digits, like the customer phone rule)
CREATE UNIQUE INDEX uq_br02_external_engineer_mobile ON br02_external_engineers(company_id, mdm_phone_key(mobile));

CREATE OR REPLACE FUNCTION br02_guard_external_engineer()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE v_code varchar(3); v_seq bigint;
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'An external engineer cannot be deleted: mark them inactive.'; END IF;
  IF NOT br08_has_role(NEW.company_id, CASE WHEN TG_OP = 'INSERT' THEN NEW.created_by_id ELSE NEW.updated_by_id END, 'PURCHASE') THEN
    RAISE EXCEPTION 'Only Purchase manages external engineers.';
  END IF;
  IF TG_OP = 'INSERT' OR NEW.vendor_id IS DISTINCT FROM OLD.vendor_id THEN
    IF NOT EXISTS (SELECT 1 FROM fdn_suppliers s WHERE s.id = NEW.vendor_id AND s.status = 'ACTIVE' AND s.is_service_subcontractor) THEN
      RAISE EXCEPTION 'The linked vendor must be an active supplier marked as a service subcontractor.';
    END IF;
  END IF;
  IF TG_OP = 'INSERT' THEN
    SELECT entity_code INTO v_code FROM legal_entities WHERE id = NEW.company_id AND is_active;
    IF v_code IS NULL THEN RAISE EXCEPTION 'Company missing or inactive'; END IF;
    INSERT INTO company_number_counters(company_id, number_kind, last_value) VALUES (NEW.company_id, 'XENG', 1)
    ON CONFLICT (company_id, number_kind) DO UPDATE SET last_value = company_number_counters.last_value + 1, changed_at = now()
    RETURNING last_value INTO v_seq;
    NEW.engineer_code := 'XENG-' || v_code || '-' || lpad(v_seq::text, 4, '0');
    NEW.created_at := now();
    NEW.updated_by_id := NULL; NEW.updated_at := NULL;
    RETURN NEW;
  END IF;
  IF NEW.company_id <> OLD.company_id OR NEW.engineer_code <> OLD.engineer_code OR NEW.created_by_id <> OLD.created_by_id
     OR NEW.created_at <> OLD.created_at THEN
    RAISE EXCEPTION 'The code and creator of an external engineer cannot be changed.';
  END IF;
  NEW.updated_at := now();
  RETURN NEW;
END $$;
CREATE TRIGGER trg_br02_external_engineer BEFORE INSERT OR UPDATE OR DELETE ON br02_external_engineers
  FOR EACH ROW EXECUTE FUNCTION br02_guard_external_engineer();

ALTER TABLE br02_job_outsourcings ADD COLUMN IF NOT EXISTS external_engineer_id uuid;
ALTER TABLE br02_job_outsourcings ADD CONSTRAINT br02_outsourcing_external_engineer_fk
  FOREIGN KEY (company_id, external_engineer_id) REFERENCES br02_external_engineers(company_id, id);

-- An external engineer's send-out goes to THEIR vendor; the engineer is fixed once recorded.
CREATE OR REPLACE FUNCTION br02_guard_outsourcing_engineer()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE x br02_external_engineers%ROWTYPE;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF NEW.external_engineer_id IS DISTINCT FROM OLD.external_engineer_id THEN
      RAISE EXCEPTION 'The external engineer of a send-out cannot be changed: cancel it and plan a new one.';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.external_engineer_id IS NULL THEN RETURN NEW; END IF;
  SELECT * INTO x FROM br02_external_engineers WHERE id = NEW.external_engineer_id AND company_id = NEW.company_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'External engineer not found.'; END IF;
  IF NOT x.is_active THEN RAISE EXCEPTION 'This external engineer is inactive.'; END IF;
  IF x.vendor_id <> NEW.vendor_id THEN RAISE EXCEPTION 'The send-out must go to the external engineer''s own vendor.'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER trg_br02_outsourcing_engineer BEFORE INSERT OR UPDATE ON br02_job_outsourcings
  FOR EACH ROW EXECUTE FUNCTION br02_guard_outsourcing_engineer();

-- ============================================================================================ task rules (wrap 052)
ALTER FUNCTION ntf_task_role(uuid, text, uuid) RENAME TO ntf_task_role_052;
ALTER FUNCTION ntf_task_pending(text, text, uuid, uuid) RENAME TO ntf_task_pending_052;

CREATE OR REPLACE FUNCTION ntf_task_role(p_company uuid, p_type text, p_entity uuid) RETURNS text LANGUAGE sql STABLE AS $$
  SELECT CASE
    WHEN p_type = 'ENQUIRY_UNQUOTED' THEN 'PURCHASE'
    ELSE ntf_task_role_052(p_company, p_type, p_entity) END
$$;

CREATE OR REPLACE FUNCTION ntf_task_pending(p_type text, p_table text, p_entity uuid, p_employee uuid)
RETURNS boolean LANGUAGE plpgsql STABLE AS $$
BEGIN
  CASE p_type
  WHEN 'ENQUIRY_UNQUOTED' THEN
    -- the 2-day reminder lasts exactly as long as the enquiry waits for a quote
    RETURN ntf_task_pending_052('ENQUIRY_TO_QUOTE', p_table, p_entity, p_employee);
  WHEN 'JOB_TO_ASSIGN' THEN
    -- a job planned out to an external engineer / vendor is not waiting for an in-house engineer
    IF EXISTS (SELECT 1 FROM br02_job_outsourcings o WHERE o.job_id = p_entity AND o.status IN ('PLANNED', 'SENT', 'IN_PROGRESS')) THEN
      RETURN false;
    END IF;
    RETURN ntf_task_pending_052(p_type, p_table, p_entity, p_employee);
  ELSE
    RETURN ntf_task_pending_052(p_type, p_table, p_entity, p_employee);
  END CASE;
END $$;

-- ============================================================================================ A2 2-day unquoted reminder
-- Called by the notification scheduler for each company. One alert per enquiry (ntf_upsert_task): raised 48 h after the
-- enquiry was registered, moved to a new key (unread again, "waiting N days") every further 24 h, resolved by
-- ntf_resolve_stale once a quote revision is issued (or the enquiry is cancelled).
CREATE OR REPLACE FUNCTION ntf_run_enquiry_reminders(p_company uuid)
RETURNS integer LANGUAGE plpgsql AS $$
DECLARE e record; n integer := 0; v_days integer;
BEGIN
  FOR e IN SELECT x.id, x.enquiry_number, x.created_at, c.customer_name
             FROM br11_sales_enquiries x JOIN customers c ON c.id = x.customer_id
            WHERE x.company_id = p_company AND x.status <> 'CANCELLED' AND x.created_at <= now() - interval '2 days'
              AND ntf_task_pending_052('ENQUIRY_TO_QUOTE', 'br11_sales_enquiries', x.id, NULL) LOOP
    v_days := floor(extract(epoch FROM now() - e.created_at) / 86400)::int;
    PERFORM ntf_upsert_task(p_company, 'PURCHASE', 'ENQUIRY_UNQUOTED', 'Enquiry not quoted for ' || v_days || ' days',
      e.enquiry_number || ' · ' || e.customer_name || ' · get supplier prices and issue the quote',
      'br11_sales_enquiries', e.id, '/p/supply/enquiries/' || e.id, 'ENQUIRY_UNQUOTED:' || e.id || ':' || v_days);
    n := n + 1;
  END LOOP;
  RETURN n;
END $$;

-- ============================================================================================ alerts (own trigger)
CREATE OR REPLACE FUNCTION ntf_on_053_audit()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE v_job uuid; v_eng text;
BEGIN
  CASE NEW.action
  WHEN 'BR03_INSPECTION_VERSION_SUBMITTED' THEN
    -- C2: Sales sees that the inspection is in (monitoring only: no action, no badge)
    SELECT ir.job_id INTO v_job FROM br03_inspection_report_versions v JOIN br03_inspection_reports ir ON ir.id = v.report_id
     WHERE v.id = NEW.entity_id;
    SELECT full_name INTO v_eng FROM employees WHERE id = NEW.actor_id;
    PERFORM ntf_alert_role(NEW.company_id, 'SALES', NEW.actor_id, 'INSPECTION_SUBMITTED_INFO',
      'Inspection report submitted (for your information)',
      ntf_job_label(v_job) || COALESCE(' · by ' || v_eng, ''), 'service_jobs', v_job, '/s/jobs/' || v_job,
      NEW.action || ':' || NEW.entity_id || ':SALES');
  ELSE NULL;
  END CASE;
  RETURN NULL;
EXCEPTION WHEN OTHERS THEN
  RAISE WARNING 'ntf_on_053_audit: % (%)', SQLERRM, NEW.action;
  RETURN NULL;
END $$;
CREATE TRIGGER trg_ntf_on_053_audit AFTER INSERT ON activity_audit_log
  FOR EACH ROW WHEN (NEW.action IN ('BR03_INSPECTION_VERSION_SUBMITTED')) EXECUTE FUNCTION ntf_on_053_audit();
