-- 052 · Send a repair job to an external vendor (outsourcing) when in-house workload is exceeded (product owner, 20 Dec 2026).
--
-- Everything is done by PURCHASE (Management reads); there is NO separate External Coordinator role or panel.
--   1. Purchase marks a job "Send to external vendor": vendor (an ACTIVE supplier flagged as a service subcontractor), reason,
--      expected return date, agreed external cost (paise)  -> br02_job_outsourcings PLANNED.
--   2. Ship-out: br02_outsource_ship issues a job-work delivery challan to the vendor on the SAME BR-08 DC series
--      (br08_next_doc_number 'DC'; consignor / consignee / line snapshots like br08_dispatch_batch) -> SENT, and the job moves to
--      the new status OUTSOURCED (the status it had is kept in previous_job_status).
--   3. SENT -> IN_PROGRESS (vendor started) -> RECEIVED_BACK (br02_outsource_receive): the job goes back to the status it had and
--      re-enters the normal flow: the engineer writes the repair report (no in-house repair session needed after a vendor repair),
--      tests, hands off; dispatch release, dispatch and invoice as usual.
--   4. The vendor invoice (number, date, amount) can be recorded once the unit is shipped. External cost of a job =
--      br02_job_external_cost_paise: vendor invoice amount when recorded, else the agreed cost (shipped send-outs only).
-- Status rules for every writer: only these two functions move a job into / out of OUTSOURCED (tx flag jms.job_outsource);
-- no inspection / repair session, test run or material issue starts on an outsourced job; it cannot be held or cancelled.
-- Alerts: a separate trigger on activity_audit_log (ntf_on_outsource_audit) so ntf_on_audit (051) is untouched; the 051 task
-- rules are extended by wrapping (ntf_task_pending / ntf_task_role renamed to *_051 and called for every other type).

-- ---------------------------------------------------------------- supplier flag
ALTER TABLE fdn_suppliers ADD COLUMN IF NOT EXISTS is_service_subcontractor boolean NOT NULL DEFAULT false;

-- ---------------------------------------------------------------- job status OUTSOURCED
ALTER TABLE service_jobs DROP CONSTRAINT service_jobs_status_check;
ALTER TABLE service_jobs ADD CONSTRAINT service_jobs_status_check CHECK (status IN
  ('JOB_CREATED','AWAITING_ASSIGNMENT','ASSIGNED','ACCEPTED','INSPECTION','ON_HOLD','CANCELLED','CLOSED','OUTSOURCED'));

-- ---------------------------------------------------------------- the send-out record
CREATE TABLE br02_job_outsourcings (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES legal_entities(id),
  job_id uuid NOT NULL,
  vendor_id uuid NOT NULL REFERENCES fdn_suppliers(id),
  vendor_name_snapshot varchar(200) NOT NULL,
  reason text NOT NULL CHECK (NULLIF(btrim(reason), '') IS NOT NULL),
  expected_return_date date NOT NULL,
  agreed_cost_paise bigint NOT NULL CHECK (agreed_cost_paise >= 0),
  status varchar(14) NOT NULL DEFAULT 'PLANNED' CHECK (status IN ('PLANNED','SENT','IN_PROGRESS','RECEIVED_BACK','CANCELLED')),
  previous_job_status varchar(30),
  created_by_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  -- ship-out (job-work delivery challan to the vendor, BR-08 DC series)
  challan_number varchar(60) UNIQUE,
  challan_seq bigint,
  fiscal_year char(7),
  challan_date date,
  consignor_snapshot jsonb,
  consignee_snapshot jsonb,
  lines_snapshot jsonb,
  carrier_name varchar(120),
  carrier_reference varchar(120),
  dispatched_by_id uuid,
  dispatched_at timestamptz,
  -- vendor started
  in_progress_at timestamptz,
  in_progress_by_id uuid,
  progress_note text,
  -- receipt back
  received_at timestamptz,
  received_by_id uuid,
  received_condition text,
  vendor_return_reference varchar(120),
  -- vendor invoice (external cost)
  vendor_invoice_number varchar(60),
  vendor_invoice_date date,
  vendor_invoice_amount_paise bigint CHECK (vendor_invoice_amount_paise >= 0),
  vendor_invoice_recorded_by_id uuid,
  vendor_invoice_recorded_at timestamptz,
  -- cancel (only before ship-out)
  cancelled_at timestamptz,
  cancelled_by_id uuid,
  cancel_reason text,
  UNIQUE (company_id, id),
  FOREIGN KEY (company_id, job_id) REFERENCES service_jobs(company_id, id),
  FOREIGN KEY (company_id, created_by_id) REFERENCES employees(company_id, id),
  FOREIGN KEY (company_id, dispatched_by_id) REFERENCES employees(company_id, id),
  FOREIGN KEY (company_id, in_progress_by_id) REFERENCES employees(company_id, id),
  FOREIGN KEY (company_id, received_by_id) REFERENCES employees(company_id, id),
  FOREIGN KEY (company_id, vendor_invoice_recorded_by_id) REFERENCES employees(company_id, id),
  FOREIGN KEY (company_id, cancelled_by_id) REFERENCES employees(company_id, id),
  UNIQUE (company_id, fiscal_year, challan_seq),
  CHECK ((status IN ('PLANNED','CANCELLED')) = (challan_number IS NULL)),
  CHECK (challan_number IS NULL OR (challan_date IS NOT NULL AND dispatched_by_id IS NOT NULL AND dispatched_at IS NOT NULL
         AND lines_snapshot IS NOT NULL AND NULLIF(btrim(carrier_name), '') IS NOT NULL AND previous_job_status IS NOT NULL)),
  CHECK ((status = 'RECEIVED_BACK') = (received_at IS NOT NULL)),
  CHECK (received_at IS NULL OR (received_by_id IS NOT NULL AND NULLIF(btrim(received_condition), '') IS NOT NULL)),
  CHECK ((status = 'CANCELLED') = (cancelled_at IS NOT NULL)),
  CHECK (cancelled_at IS NULL OR (cancelled_by_id IS NOT NULL AND NULLIF(btrim(cancel_reason), '') IS NOT NULL)),
  CHECK ((vendor_invoice_number IS NULL) = (vendor_invoice_amount_paise IS NULL)),
  CHECK (vendor_invoice_number IS NULL OR (vendor_invoice_date IS NOT NULL AND vendor_invoice_recorded_by_id IS NOT NULL
         AND vendor_invoice_recorded_at IS NOT NULL AND challan_number IS NOT NULL))
);
CREATE INDEX idx_br02_outsourcings_company ON br02_job_outsourcings(company_id, status, created_at DESC);
CREATE INDEX idx_br02_outsourcings_job ON br02_job_outsourcings(job_id, created_at DESC);
-- one live send-out per job
CREATE UNIQUE INDEX uq_br02_outsourcing_live ON br02_job_outsourcings(job_id)
  WHERE status IN ('PLANNED','SENT','IN_PROGRESS');

-- Why a job cannot be sent to an external vendor now (plain text), or NULL. p_except = the send-out being shipped.
CREATE OR REPLACE FUNCTION br02_job_outsource_blocker(p_job uuid, p_except uuid DEFAULT NULL)
RETURNS text LANGUAGE sql STABLE AS $$
  SELECT CASE
    WHEN j.status = 'OUTSOURCED' THEN 'This job is already with an external vendor.'
    WHEN j.status IN ('CLOSED', 'CANCELLED') THEN 'This job is ' || lower(j.status) || '.'
    WHEN j.status = 'ON_HOLD' THEN 'This job is on hold: resume it first.'
    WHEN EXISTS (SELECT 1 FROM br02_job_outsourcings o WHERE o.job_id = j.id AND o.status IN ('PLANNED','SENT','IN_PROGRESS')
                  AND o.id IS DISTINCT FROM p_except)
      THEN 'This job already has an external-vendor send-out in progress.'
    WHEN EXISTS (SELECT 1 FROM br07_dispatch_releases d WHERE d.job_id = j.id)
      THEN 'This job is already released for dispatch to the customer.'
    WHEN EXISTS (SELECT 1 FROM br08_invoice_jobs ij WHERE ij.job_id = j.id AND ij.is_live)
      THEN 'This job is already on a customer invoice.'
    WHEN EXISTS (SELECT 1 FROM br03_inspection_sessions s WHERE s.job_id = j.id AND s.status IN ('ACTIVE', 'PAUSED'))
      OR EXISTS (SELECT 1 FROM br07_repair_sessions s WHERE s.job_id = j.id AND s.status IN ('ACTIVE', 'PAUSED'))
      THEN 'An inspection or repair session is still open: the engineer must stop it first.'
    WHEN EXISTS (SELECT 1 FROM br07_test_runs t WHERE t.job_id = j.id AND t.result IS NULL)
      THEN 'A test run is still open: the engineer must record its result first.'
    ELSE NULL END
    FROM service_jobs j WHERE j.id = p_job
$$;

-- Guard: Purchase only, legal transitions, identity + recorded facts immutable, vendor = active service subcontractor.
CREATE OR REPLACE FUNCTION br02_guard_outsourcing()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE v_actor uuid; v_block text;
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'An external-vendor send-out cannot be deleted: cancel it instead.'; END IF;
  IF TG_OP = 'INSERT' THEN
    IF NOT br08_has_role(NEW.company_id, NEW.created_by_id, 'PURCHASE') THEN
      RAISE EXCEPTION 'Only Purchase can send a job to an external vendor.';
    END IF;
    IF NEW.status <> 'PLANNED' THEN RAISE EXCEPTION 'A send-out starts as planned.'; END IF;
    IF NOT EXISTS (SELECT 1 FROM fdn_suppliers s WHERE s.id = NEW.vendor_id AND s.status = 'ACTIVE' AND s.is_service_subcontractor) THEN
      RAISE EXCEPTION 'The vendor must be an active supplier marked as a service subcontractor.';
    END IF;
    v_block := br02_job_outsource_blocker(NEW.job_id);
    IF v_block IS NOT NULL THEN RAISE EXCEPTION '%', v_block; END IF;
    RETURN NEW;
  END IF;
  IF NEW.company_id <> OLD.company_id OR NEW.job_id <> OLD.job_id OR NEW.vendor_id <> OLD.vendor_id
     OR NEW.vendor_name_snapshot <> OLD.vendor_name_snapshot OR NEW.reason <> OLD.reason
     OR NEW.expected_return_date <> OLD.expected_return_date OR NEW.agreed_cost_paise <> OLD.agreed_cost_paise
     OR NEW.created_by_id <> OLD.created_by_id OR NEW.created_at <> OLD.created_at THEN
    RAISE EXCEPTION 'The vendor, reason, expected return date and agreed cost of a send-out cannot be changed: cancel it and plan a new one.';
  END IF;
  IF OLD.challan_number IS NOT NULL AND (NEW.challan_number IS DISTINCT FROM OLD.challan_number
     OR NEW.challan_date IS DISTINCT FROM OLD.challan_date OR NEW.lines_snapshot IS DISTINCT FROM OLD.lines_snapshot
     OR NEW.consignee_snapshot IS DISTINCT FROM OLD.consignee_snapshot OR NEW.dispatched_at IS DISTINCT FROM OLD.dispatched_at
     OR NEW.previous_job_status IS DISTINCT FROM OLD.previous_job_status) THEN
    RAISE EXCEPTION 'An issued vendor challan cannot be changed.';
  END IF;
  IF OLD.received_at IS NOT NULL AND (NEW.received_at IS DISTINCT FROM OLD.received_at
     OR NEW.received_condition IS DISTINCT FROM OLD.received_condition) THEN
    RAISE EXCEPTION 'A recorded receipt back cannot be changed.';
  END IF;
  IF OLD.vendor_invoice_number IS NOT NULL AND (NEW.vendor_invoice_number IS DISTINCT FROM OLD.vendor_invoice_number
     OR NEW.vendor_invoice_amount_paise IS DISTINCT FROM OLD.vendor_invoice_amount_paise
     OR NEW.vendor_invoice_date IS DISTINCT FROM OLD.vendor_invoice_date) THEN
    RAISE EXCEPTION 'The vendor invoice is already recorded for this send-out.';
  END IF;
  IF NEW.status <> OLD.status AND NOT (
       (OLD.status = 'PLANNED' AND NEW.status IN ('SENT', 'CANCELLED'))
    OR (OLD.status = 'SENT' AND NEW.status IN ('IN_PROGRESS', 'RECEIVED_BACK'))
    OR (OLD.status = 'IN_PROGRESS' AND NEW.status = 'RECEIVED_BACK')) THEN
    RAISE EXCEPTION 'A send-out cannot move from % to %.', lower(replace(OLD.status, '_', ' ')), lower(replace(NEW.status, '_', ' '));
  END IF;
  IF OLD.status = 'CANCELLED' AND NEW IS DISTINCT FROM OLD THEN RAISE EXCEPTION 'This send-out was cancelled.'; END IF;
  -- whoever moved it must be Purchase
  v_actor := CASE
    WHEN NEW.vendor_invoice_recorded_by_id IS DISTINCT FROM OLD.vendor_invoice_recorded_by_id THEN NEW.vendor_invoice_recorded_by_id
    WHEN NEW.status = OLD.status THEN NULL
    WHEN NEW.status = 'SENT' THEN NEW.dispatched_by_id
    WHEN NEW.status = 'IN_PROGRESS' THEN NEW.in_progress_by_id
    WHEN NEW.status = 'RECEIVED_BACK' THEN NEW.received_by_id
    WHEN NEW.status = 'CANCELLED' THEN NEW.cancelled_by_id END;
  IF v_actor IS NOT NULL AND NOT br08_has_role(NEW.company_id, v_actor, 'PURCHASE') THEN
    RAISE EXCEPTION 'Only Purchase can record this step of an external-vendor send-out.';
  END IF;
  IF NEW.vendor_invoice_number IS NOT NULL AND OLD.vendor_invoice_number IS NULL THEN
    IF NEW.status NOT IN ('SENT', 'IN_PROGRESS', 'RECEIVED_BACK') THEN
      RAISE EXCEPTION 'Record the vendor invoice after the job has been shipped to the vendor.';
    END IF;
    IF NEW.vendor_invoice_date > br08_local_today(NEW.company_id) THEN
      RAISE EXCEPTION 'The vendor invoice date cannot be in the future.';
    END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER trg_br02_outsourcing BEFORE INSERT OR UPDATE OR DELETE ON br02_job_outsourcings
  FOR EACH ROW EXECUTE FUNCTION br02_guard_outsourcing();

-- ---------------------------------------------------------------- job status rules (041 + OUTSOURCED)
CREATE OR REPLACE FUNCTION br02_guard_job_status()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.status IS NOT DISTINCT FROM OLD.status THEN RETURN NEW; END IF;
  IF OLD.status = 'CANCELLED' THEN
    RAISE EXCEPTION 'This job is cancelled: its status cannot change.';
  END IF;
  IF OLD.status = 'OUTSOURCED' AND current_setting('jms.job_outsource', true) IS DISTINCT FROM 'on' THEN
    RAISE EXCEPTION 'This job is with an external vendor: Purchase must record its receipt back first.';
  END IF;
  IF NEW.status = 'OUTSOURCED' AND current_setting('jms.job_outsource', true) IS DISTINCT FROM 'on' THEN
    RAISE EXCEPTION 'A job becomes outsourced only when Purchase ships it to the vendor.';
  END IF;
  IF OLD.status = 'ON_HOLD' AND NEW.status NOT IN ('CLOSED', 'CANCELLED')
     AND current_setting('jms.job_resume', true) IS DISTINCT FROM 'on' THEN
    RAISE EXCEPTION 'This job is on hold: Purchase must resume it before work continues.';
  END IF;
  RETURN NEW;
END $$;

CREATE OR REPLACE FUNCTION br02_job_work_blocker(p_job uuid)
RETURNS text LANGUAGE sql STABLE AS $$
  SELECT CASE status
    WHEN 'ON_HOLD' THEN 'This job is on hold: Purchase must resume it before work continues.'
    WHEN 'CANCELLED' THEN 'This job is cancelled.'
    WHEN 'OUTSOURCED' THEN 'This job is with an external vendor: Purchase must record its receipt back before work continues.'
    ELSE NULL END
    FROM service_jobs WHERE id = p_job
$$;

CREATE OR REPLACE FUNCTION br02_job_cancel_blocker(p_job uuid)
RETURNS text LANGUAGE sql STABLE AS $$
  SELECT CASE
    WHEN j.status IN ('CLOSED', 'CANCELLED') THEN 'This job is already ' || lower(j.status) || '.'
    WHEN j.status = 'OUTSOURCED' THEN 'This job is with an external vendor: record its receipt back first.'
    WHEN EXISTS (SELECT 1 FROM br02_job_outsourcings o WHERE o.job_id = j.id AND o.status = 'PLANNED')
      THEN 'A send-out to an external vendor is planned for this job: cancel it first.'
    WHEN EXISTS (SELECT 1 FROM br08_invoice_jobs ij WHERE ij.job_id = j.id AND ij.is_live)
      THEN 'This job is on a live invoice: Finance must cancel the invoice (credit note) first.'
    WHEN EXISTS (SELECT 1 FROM br08_dispatch_batch_jobs bj JOIN br08_dispatch_batches b ON b.id = bj.batch_id
                  WHERE bj.job_id = j.id AND b.batch_status = 'DISPATCHED')
      THEN 'This job has already been dispatched to the customer.'
    WHEN EXISTS (SELECT 1 FROM br07_material_issues i WHERE i.job_id = j.id
                  AND i.issued_quantity - i.consumed_quantity - i.returned_quantity > 0)
      THEN 'Parts issued to the engineer are still unreturned: return or consume them first.'
    WHEN EXISTS (SELECT 1 FROM br05_material_reservations r WHERE r.job_id = j.id AND r.reservation_status = 'COMMITTED'
                  AND NOT EXISTS (SELECT 1 FROM br07_material_issues i WHERE i.br05_material_reservation_id = r.id))
      THEN 'Stock is reserved for this job: the reservation must be released first.'
    WHEN EXISTS (SELECT 1 FROM br06_supplier_purchase_orders po WHERE po.job_id = j.id
                  AND po.po_status IN ('DRAFT', 'RELEASED', 'ACKNOWLEDGED', 'SHIPPED'))
      THEN 'A supplier purchase order for this job is still open.'
    WHEN EXISTS (SELECT 1 FROM br03_inspection_sessions s WHERE s.job_id = j.id AND s.status IN ('ACTIVE', 'PAUSED'))
      OR EXISTS (SELECT 1 FROM br07_repair_sessions s WHERE s.job_id = j.id AND s.status IN ('ACTIVE', 'PAUSED'))
      THEN 'An inspection or repair session is still open: the engineer must stop it first.'
    ELSE NULL END
    FROM service_jobs j WHERE j.id = p_job
$$;

-- Repair report after a vendor repair: the received-back send-out replaces the in-house repair session (009 rule otherwise).
CREATE OR REPLACE FUNCTION br07_guard_repair_report_version()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE rep br07_repair_reports%ROWTYPE;
BEGIN
  SELECT * INTO rep FROM br07_repair_reports WHERE id=NEW.report_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'BR07: missing repair report'; END IF;
  IF NOT br03_is_current_accepted_engineer(rep.job_id, NEW.engineer_id) THEN
    RAISE EXCEPTION 'BR07: current accepted engineer required';
  END IF;
  IF NEW.version_no <> rep.current_version_no + 1 THEN
    RAISE EXCEPTION 'BR07: repair report version must be %', rep.current_version_no + 1;
  END IF;
  IF EXISTS (SELECT 1 FROM br07_repair_sessions WHERE job_id=rep.job_id AND status IN ('ACTIVE','PAUSED')) THEN
    RAISE EXCEPTION 'BR07: stop the open repair session before submitting the repair report';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM br07_repair_sessions WHERE job_id=rep.job_id AND engineer_id=NEW.engineer_id
                    AND status='COMPLETED')
     AND NOT EXISTS (SELECT 1 FROM br02_job_outsourcings o WHERE o.job_id=rep.job_id AND o.status='RECEIVED_BACK') THEN
    RAISE EXCEPTION 'BR07: a completed repair session by this engineer (or a repair by an external vendor, received back) is required before a repair report';
  END IF;
  IF EXISTS (SELECT 1 FROM br07_test_runs WHERE job_id=rep.job_id AND result IS NULL) THEN
    RAISE EXCEPTION 'BR07: record the open test run result before submitting a new repair report version';
  END IF;
  IF EXISTS (SELECT 1 FROM br07_dispatch_releases WHERE job_id=rep.job_id) THEN
    RAISE EXCEPTION 'BR07: job already dispatch-released';
  END IF;
  RETURN NEW;
END $$;

-- ---------------------------------------------------------------- ship-out + receipt back (the only OUTSOURCED movers)
-- Ship: issue the job-work challan to the vendor (BR-08 DC series), mark SENT, job -> OUTSOURCED. Returns the send-out id.
CREATE OR REPLACE FUNCTION br02_outsource_ship(p_id uuid, p_actor uuid, p_carrier_name varchar, p_carrier_reference varchar)
RETURNS uuid LANGUAGE plpgsql AS $$
DECLARE o br02_job_outsourcings%ROWTYPE; j service_jobs%ROWTYPE; v_block text; n record;
BEGIN
  SELECT * INTO o FROM br02_job_outsourcings WHERE id = p_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Send-out not found.'; END IF;
  IF o.status <> 'PLANNED' THEN RAISE EXCEPTION 'This send-out has already been shipped or cancelled.'; END IF;
  SELECT * INTO j FROM service_jobs WHERE id = o.job_id FOR UPDATE;
  v_block := br02_job_outsource_blocker(o.job_id, o.id);
  IF v_block IS NOT NULL THEN RAISE EXCEPTION '%', v_block; END IF;
  IF NOT EXISTS (SELECT 1 FROM fdn_suppliers s WHERE s.id = o.vendor_id AND s.status = 'ACTIVE' AND s.is_service_subcontractor) THEN
    RAISE EXCEPTION 'The vendor is no longer an active service subcontractor.';
  END IF;
  SELECT * INTO n FROM br08_next_doc_number(o.company_id, 'DC', br08_local_today(o.company_id));

  UPDATE br02_job_outsourcings x SET
    status = 'SENT', previous_job_status = j.status,
    challan_number = n.doc_number, challan_seq = n.seq, fiscal_year = n.fiscal_year,
    challan_date = br08_local_today(o.company_id),
    carrier_name = btrim(p_carrier_name), carrier_reference = NULLIF(btrim(p_carrier_reference), ''),
    dispatched_by_id = p_actor, dispatched_at = now(),
    consignor_snapshot = (SELECT jsonb_build_object('legal_name', COALESCE(le.legal_name, le.name), 'gstin', le.gstin,
                            'state_code', le.state_code, 'state_name', gs.state_name, 'address', le.registered_address)
                            FROM legal_entities le LEFT JOIN gst_states gs ON gs.state_code = le.state_code WHERE le.id = o.company_id),
    consignee_snapshot = (SELECT jsonb_build_object('supplier_id', s.id, 'supplier_code', s.supplier_code,
                            'name', COALESCE(s.legal_name, o.vendor_name_snapshot), 'gstin', s.gstin, 'state_code', s.state_code,
                            'address', s.address, 'contact_person', s.contact_person, 'mobile', s.mobile)
                            FROM fdn_suppliers s WHERE s.id = o.vendor_id),
    lines_snapshot = (SELECT jsonb_build_array(jsonb_build_object(
                         'line_no', 1, 'job_id', sj.id, 'job_number', sj.job_number,
                         'assembly_code', a.assembly_code, 'assembly_name', a.assembly_name,
                         'serial_number', u.serial_number, 'quantity', 1, 'uom', 'NOS',
                         'nature', 'Customer-owned equipment sent for job work (repair) and return'))
                         FROM service_jobs sj
                         JOIN inward_equipment_units u ON u.id = sj.unit_id
                         JOIN inward_equipment_groups g ON g.id = u.group_id
                         JOIN assemblies a ON a.id = g.assembly_id
                        WHERE sj.id = o.job_id)
   WHERE x.id = p_id;

  PERFORM set_config('jms.job_outsource', 'on', true);
  UPDATE service_jobs SET status = 'OUTSOURCED' WHERE id = o.job_id;
  PERFORM set_config('jms.job_outsource', 'off', true);
  INSERT INTO job_status_history(job_id, old_status, new_status, changed_by_id, reason)
  VALUES (o.job_id, j.status, 'OUTSOURCED', p_actor, 'Sent to external vendor ' || o.vendor_name_snapshot || ' on challan ' || n.doc_number);
  RETURN p_id;
END $$;

-- Receipt back: RECEIVED_BACK, job -> the status it had before the ship-out (it re-enters the normal flow).
CREATE OR REPLACE FUNCTION br02_outsource_receive(p_id uuid, p_actor uuid, p_condition text, p_vendor_reference varchar)
RETURNS uuid LANGUAGE plpgsql AS $$
DECLARE o br02_job_outsourcings%ROWTYPE;
BEGIN
  SELECT * INTO o FROM br02_job_outsourcings WHERE id = p_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Send-out not found.'; END IF;
  IF o.status NOT IN ('SENT', 'IN_PROGRESS') THEN
    RAISE EXCEPTION 'Only a job that is at the vendor can be received back (this send-out is %).', lower(replace(o.status, '_', ' '));
  END IF;
  PERFORM 1 FROM service_jobs WHERE id = o.job_id FOR UPDATE;
  UPDATE br02_job_outsourcings SET status = 'RECEIVED_BACK', received_at = now(), received_by_id = p_actor,
         received_condition = btrim(p_condition), vendor_return_reference = NULLIF(btrim(p_vendor_reference), '')
   WHERE id = p_id;
  PERFORM set_config('jms.job_outsource', 'on', true);
  UPDATE service_jobs SET status = o.previous_job_status WHERE id = o.job_id;
  PERFORM set_config('jms.job_outsource', 'off', true);
  INSERT INTO job_status_history(job_id, old_status, new_status, changed_by_id, reason)
  VALUES (o.job_id, 'OUTSOURCED', o.previous_job_status, p_actor, 'Received back from external vendor ' || o.vendor_name_snapshot);
  RETURN p_id;
END $$;

-- External cost of a job (paise): per shipped send-out, the vendor invoice amount when recorded, else the agreed cost.
CREATE OR REPLACE FUNCTION br02_job_external_cost_paise(p_job uuid)
RETURNS bigint LANGUAGE sql STABLE AS $$
  SELECT COALESCE(sum(COALESCE(o.vendor_invoice_amount_paise, o.agreed_cost_paise)), 0)::bigint
    FROM br02_job_outsourcings o WHERE o.job_id = p_job AND o.status IN ('SENT', 'IN_PROGRESS', 'RECEIVED_BACK')
$$;

-- ---------------------------------------------------------------- task rules (wrap 051)
ALTER FUNCTION ntf_task_role(uuid, text, uuid) RENAME TO ntf_task_role_051;
ALTER FUNCTION ntf_task_pending(text, text, uuid, uuid) RENAME TO ntf_task_pending_051;

-- 052 types first, every other type -> the 051 rule.
CREATE OR REPLACE FUNCTION ntf_task_role(p_company uuid, p_type text, p_entity uuid) RETURNS text LANGUAGE sql STABLE AS $$
  SELECT CASE
    WHEN p_type IN ('OUTSOURCE_TO_SHIP', 'OUTSOURCE_AT_VENDOR', 'OUTSOURCE_COST_TO_RECORD') THEN 'PURCHASE'
    WHEN p_type = 'OUTSOURCE_RETURNED' THEN 'ENGINEER'
    ELSE ntf_task_role_051(p_company, p_type, p_entity) END
$$;

CREATE OR REPLACE FUNCTION ntf_task_pending(p_type text, p_table text, p_entity uuid, p_employee uuid)
RETURNS boolean LANGUAGE plpgsql STABLE AS $$
BEGIN
  CASE p_type
  WHEN 'OUTSOURCE_TO_SHIP' THEN
    RETURN EXISTS (SELECT 1 FROM br02_job_outsourcings o WHERE o.id = p_entity AND o.status = 'PLANNED');
  WHEN 'OUTSOURCE_AT_VENDOR' THEN
    RETURN EXISTS (SELECT 1 FROM br02_job_outsourcings o WHERE o.id = p_entity AND o.status IN ('SENT', 'IN_PROGRESS'));
  WHEN 'OUTSOURCE_COST_TO_RECORD' THEN
    RETURN EXISTS (SELECT 1 FROM br02_job_outsourcings o WHERE o.id = p_entity AND o.status = 'RECEIVED_BACK'
                     AND o.vendor_invoice_number IS NULL);
  WHEN 'OUTSOURCE_RETURNED' THEN
    -- entity = the job: back from the vendor, this engineer is its current accepted engineer, and no test run since
    RETURN EXISTS (SELECT 1 FROM br02_job_outsourcings o JOIN service_jobs j ON j.id = o.job_id
                    WHERE o.job_id = p_entity AND o.status = 'RECEIVED_BACK'
                      AND o.received_at = (SELECT max(o2.received_at) FROM br02_job_outsourcings o2 WHERE o2.job_id = o.job_id)
                      AND j.status NOT IN ('CLOSED', 'CANCELLED', 'ON_HOLD', 'OUTSOURCED')
                      AND br03_is_current_accepted_engineer(o.job_id, p_employee)
                      AND NOT EXISTS (SELECT 1 FROM br07_test_runs t WHERE t.job_id = o.job_id AND t.started_at >= o.received_at)
                      AND NOT EXISTS (SELECT 1 FROM br07_dispatch_releases d WHERE d.job_id = o.job_id));
  WHEN 'JOB_TO_ASSIGN' THEN
    -- nobody can be assigned while the unit is at the vendor (the receipt back raises a fresh "assign" alert)
    IF EXISTS (SELECT 1 FROM service_jobs j WHERE j.id = p_entity AND j.status = 'OUTSOURCED') THEN RETURN false; END IF;
    RETURN ntf_task_pending_051(p_type, p_table, p_entity, p_employee);
  ELSE
    RETURN ntf_task_pending_051(p_type, p_table, p_entity, p_employee);
  END CASE;
END $$;

-- ---------------------------------------------------------------- alerts (own trigger; errors swallowed like ntf_on_audit)
CREATE OR REPLACE FUNCTION ntf_on_outsource_audit()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE o br02_job_outsourcings%ROWTYPE; v_emp uuid; v_body text; v_link text; k text := NEW.action || ':' || NEW.entity_id;
BEGIN
  IF NEW.entity_table <> 'br02_job_outsourcings' THEN RETURN NULL; END IF;
  SELECT * INTO o FROM br02_job_outsourcings WHERE id = NEW.entity_id;
  IF NOT FOUND THEN RETURN NULL; END IF;
  v_body := ntf_job_label(o.job_id) || ' · ' || o.vendor_name_snapshot;
  v_link := '/p/jobs/' || o.job_id || '/outsourcing';
  SELECT a.engineer_id INTO v_emp FROM job_assignments a WHERE a.job_id = o.job_id AND a.is_current AND a.response = 'ACCEPTED';
  CASE NEW.action
  WHEN 'BR02_OUTSOURCE_PLANNED' THEN
    PERFORM ntf_task(o.company_id, 'PURCHASE', NULL, NEW.actor_id, 'OUTSOURCE_TO_SHIP', 'Job to ship to an external vendor',
                     v_body, 'br02_job_outsourcings', o.id, v_link, k);
  WHEN 'BR02_OUTSOURCE_SENT' THEN
    PERFORM ntf_task(o.company_id, 'PURCHASE', NULL, NEW.actor_id, 'OUTSOURCE_AT_VENDOR', 'Job at an external vendor: receive it back',
                     v_body || ' · challan ' || o.challan_number || ' · due back ' || to_char(o.expected_return_date, 'DD Mon YYYY'),
                     'br02_job_outsourcings', o.id, v_link, k);
    PERFORM ntf_alert(o.company_id, v_emp, NEW.actor_id, 'OUTSOURCED_TO_VENDOR', 'Job sent to an external vendor: pause work on it',
                      v_body, 'service_jobs', o.job_id, '/jobs/' || o.job_id, k || ':ENG');
  WHEN 'BR02_OUTSOURCE_RECEIVED' THEN
    IF v_emp IS NOT NULL THEN
      PERFORM ntf_task(o.company_id, NULL, v_emp, NEW.actor_id, 'OUTSOURCE_RETURNED', 'Job back from the external vendor: test it',
                       v_body, 'service_jobs', o.job_id, '/jobs/' || o.job_id, k || ':ENG');
    ELSE
      PERFORM ntf_task(o.company_id, 'PURCHASE', NULL, NEW.actor_id, 'JOB_TO_ASSIGN', 'Job back from the external vendor: assign an engineer to test it',
                       v_body, 'service_jobs', o.job_id, '/p/jobs/' || o.job_id || '/overview', k || ':ASSIGN');
    END IF;
    PERFORM ntf_task(o.company_id, 'PURCHASE', NULL, NULL, 'OUTSOURCE_COST_TO_RECORD', 'Job back from the external vendor: record the vendor invoice',
                     v_body, 'br02_job_outsourcings', o.id, v_link, k || ':COST');
  ELSE NULL;
  END CASE;
  RETURN NULL;
EXCEPTION WHEN OTHERS THEN
  RAISE WARNING 'ntf_on_outsource_audit: % (%)', SQLERRM, NEW.action;
  RETURN NULL;
END $$;
CREATE TRIGGER trg_ntf_on_outsource_audit AFTER INSERT ON activity_audit_log
  FOR EACH ROW WHEN (NEW.action LIKE 'BR02_OUTSOURCE_%') EXECUTE FUNCTION ntf_on_outsource_audit();
