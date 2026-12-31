-- 063 (31 Dec 2026): the external-engineer repair path is a COMPLETE alternative to the internal flow (client feedback; supersedes
-- the B-166 "records only" default of 062).
--
-- External engineers have no login. Purchase does every step on their behalf, attributed to the named external engineer:
--   1. assign the external engineer (POST /jobs/:id/outsourcing with external_engineer_id) -> a send-out + an EXTERNAL assignment
--   2. record the engineer's inspection + parts needed -> a real BR-03 inspection report (accepted at once: Purchase entered it)
--      and a real BR-03 material request (lands straight in processing)
--   3..6. the normal flow: stock check -> RFQ -> supplier offer -> customer quote -> Sales -> customer acceptance -> BR-05
--      authorisation / release -> supplier PO -> GRN (the PO still needs the BR-05 release, i.e. acceptance first)
--   7. issue the parts to the external engineer (BR-07 issue, handed over in the same step)
--   8. record the engineer's repair result = the official BR-07 repair report (+ parts used)
--   9. return unused parts to stock (one step, no second verifier)
--  10. release for dispatch straight away: NO internal test / handoff for an external job -> dispatch -> invoice.
--
-- How (reuse, not a parallel flow):
--   * job_assignments.external_engineer_id: an EXTERNAL assignment row (engineer_id = the Purchase employee who made it, response
--     ACCEPTED). br03_is_current_accepted_engineer() treats ANY active Purchase employee of the company as the acting engineer of a
--     job whose current accepted assignment is external, so every BR-03 / BR-07 guard that asks for "the current accepted engineer"
--     accepts Purchase acting for the external engineer, and nobody else. Internal assignments behave exactly as before.
--   * br07_guard_material_issue / consumption / return: the holder of parts issued on an external assignment is Purchase
--     (any Purchase employee may consume / return them); the return needs no second verifier (br07_material_returns.external_engineer_id).
--   * br02_block_work_on_held_job: parts may be issued to the external engineer while the unit is with them (job OUTSOURCED).
--   * br07_guard_repair_report_version: an external assignment's send-out stands in for the in-house repair session.
--   * br07_dispatch_releases.handoff_id becomes optional; an external release names the repair report version instead and needs the
--     unit back (no send-out SENT / IN_PROGRESS) and no open repair session.
--   * alerts: no engineer alerts go to the Purchase employee on an external assignment; repair recorded + unit back -> "release for
--     dispatch" (DISPATCH_RELEASE_DUE) for Purchase, counted on the Jobs badge.

-- ============================================================================================ external assignment
ALTER TABLE job_assignments ADD COLUMN IF NOT EXISTS external_engineer_id uuid;
ALTER TABLE job_assignments ADD CONSTRAINT job_assignments_external_engineer_fk
  FOREIGN KEY (company_id, external_engineer_id) REFERENCES br02_external_engineers(company_id, id);
ALTER TABLE job_assignments ADD CONSTRAINT job_assignments_external_accepted
  CHECK (external_engineer_id IS NULL OR response = 'ACCEPTED');
CREATE INDEX IF NOT EXISTS idx_job_assignments_external ON job_assignments(external_engineer_id) WHERE external_engineer_id IS NOT NULL;

-- The external engineer of the job's CURRENT accepted assignment (NULL = internal engineer or none).
CREATE OR REPLACE FUNCTION br02_job_external_engineer(p_job uuid)
RETURNS uuid LANGUAGE sql STABLE AS $$
  SELECT a.external_engineer_id FROM job_assignments a
   WHERE a.job_id = p_job AND a.is_current AND a.response = 'ACCEPTED' AND a.external_engineer_id IS NOT NULL
$$;

CREATE OR REPLACE FUNCTION br02_guard_external_assignment()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND NEW.external_engineer_id IS DISTINCT FROM OLD.external_engineer_id THEN
    RAISE EXCEPTION 'The engineer of an assignment cannot be changed: assign the job again.';
  END IF;
  IF TG_OP = 'INSERT' AND NEW.external_engineer_id IS NOT NULL THEN
    IF NOT br08_has_role(NEW.company_id, NEW.engineer_id, 'PURCHASE') OR NOT br08_has_role(NEW.company_id, NEW.assigned_by_id, 'PURCHASE') THEN
      RAISE EXCEPTION 'Only Purchase can assign a job to an external engineer.';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM br02_job_outsourcings o WHERE o.job_id = NEW.job_id AND o.company_id = NEW.company_id
                     AND o.external_engineer_id = NEW.external_engineer_id AND o.status IN ('PLANNED', 'SENT', 'IN_PROGRESS')) THEN
      RAISE EXCEPTION 'An external engineer is assigned through a send-out that names them.';
    END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER trg_br02_external_assignment BEFORE INSERT OR UPDATE ON job_assignments
  FOR EACH ROW EXECUTE FUNCTION br02_guard_external_assignment();

-- Purchase acts for the external engineer of an external assignment (any active Purchase employee of the company).
CREATE OR REPLACE FUNCTION br03_is_current_accepted_engineer(p_job_id uuid, p_engineer_id uuid)
RETURNS boolean LANGUAGE sql STABLE AS $$
    SELECT EXISTS (
      SELECT 1 FROM job_assignments a
      WHERE a.job_id=p_job_id AND a.is_current=true AND a.response='ACCEPTED'
        AND (a.engineer_id=p_engineer_id
             OR (a.external_engineer_id IS NOT NULL AND br08_has_role(a.company_id, p_engineer_id, 'PURCHASE')))
    );
$$;

-- ============================================================================================ BR-07 material (009 rules + external)
CREATE OR REPLACE FUNCTION br07_guard_material_issue()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE r br05_material_reservations%ROWTYPE;
        rel br05_job_releases%ROWTYPE;
        fr fdn_inventory_reservations%ROWTYPE;
        v_line_bridge uuid; v_bridge_item uuid; v_from_role text; v_to_role text;
BEGIN
  SELECT * INTO r FROM br05_material_reservations WHERE id=NEW.br05_material_reservation_id FOR UPDATE;
  IF NOT FOUND OR r.company_id<>NEW.company_id OR r.job_id<>NEW.job_id THEN
    RAISE EXCEPTION 'BR07: reservation does not belong to this job/company';
  END IF;
  IF r.reservation_status<>'COMMITTED' THEN
    RAISE EXCEPTION 'BR07: material issue requires a COMMITTED BR-05 reservation (this one is %)', r.reservation_status;
  END IF;
  SELECT * INTO rel FROM br05_job_releases WHERE id=r.job_release_id;
  IF NOT FOUND OR rel.release_status<>'RELEASED' THEN
    RAISE EXCEPTION 'BR07: material issue requires a RELEASED BR-05 job release';
  END IF;
  IF NEW.br05_job_release_id<>r.job_release_id THEN
    RAISE EXCEPTION 'BR07: issue job release does not match the reservation''s job release';
  END IF;

  SELECT * INTO fr FROM fdn_inventory_reservations WHERE id=r.inventory_reservation_ref::uuid FOR UPDATE;
  IF NOT FOUND OR fr.id<>NEW.inventory_reservation_id OR fr.company_id<>NEW.company_id THEN
    RAISE EXCEPTION 'BR07: ledger reservation missing or mismatched for this BR-05 reservation';
  END IF;
  IF fr.status<>'ACTIVE' THEN
    RAISE EXCEPTION 'BR07: ledger reservation is % (must be ACTIVE to issue)', fr.status;
  END IF;
  IF fr.item_id<>NEW.item_id THEN RAISE EXCEPTION 'BR07: ledger reservation item mismatch'; END IF;
  IF NEW.issued_quantity<>r.reserved_quantity OR NEW.issued_quantity<>fr.qty THEN
    RAISE EXCEPTION 'BR07: issue quantity must equal the committed reservation quantity (%)', r.reserved_quantity;
  END IF;

  SELECT item_bridge_id INTO v_line_bridge FROM br05_stock_recheck_lines WHERE id=r.stock_recheck_line_id;
  IF v_line_bridge IS DISTINCT FROM NEW.item_bridge_id THEN RAISE EXCEPTION 'BR07: item bridge mismatch'; END IF;
  SELECT br01_item_id INTO v_bridge_item FROM br03_item_catalog_bridge WHERE id=NEW.item_bridge_id;
  IF v_bridge_item IS DISTINCT FROM NEW.item_id THEN RAISE EXCEPTION 'BR07: item bridge does not map to this item'; END IF;

  IF NOT br03_is_current_accepted_engineer(NEW.job_id, NEW.issued_to_engineer_id) THEN
    RAISE EXCEPTION 'BR07: material can only be issued to the current accepted engineer';
  END IF;
  -- 063: on an external assignment the parts are handed to the external engineer by Purchase (the holder of record)
  IF NOT EXISTS (SELECT 1 FROM job_assignments WHERE id=NEW.assignment_id AND job_id=NEW.job_id AND is_current AND response='ACCEPTED'
                    AND (engineer_id=NEW.issued_to_engineer_id
                         OR (external_engineer_id IS NOT NULL AND br08_has_role(NEW.company_id, NEW.issued_to_engineer_id, 'PURCHASE')))) THEN
    RAISE EXCEPTION 'BR07: assignment is not the current accepted assignment';
  END IF;

  SELECT role INTO v_from_role FROM fdn_inventory_locations WHERE id=NEW.from_location_id;
  SELECT role INTO v_to_role FROM fdn_inventory_locations WHERE id=NEW.to_location_id;
  IF v_from_role<>'MAIN_STORE' OR v_to_role<>'ENGINEER_HELD' THEN
    RAISE EXCEPTION 'BR07: material issue must move MAIN_STORE -> ENGINEER_HELD';
  END IF;
  IF EXISTS (SELECT 1 FROM br07_dispatch_releases WHERE job_id=NEW.job_id) THEN
    RAISE EXCEPTION 'BR07: job already dispatch-released';
  END IF;
  RETURN NEW;
END $$;

-- Is this issue on an external assignment? (then Purchase holds it for the external engineer)
CREATE OR REPLACE FUNCTION br07_issue_is_external(p_issue uuid)
RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT EXISTS (SELECT 1 FROM br07_material_issues i JOIN job_assignments a ON a.id = i.assignment_id
                  WHERE i.id = p_issue AND a.external_engineer_id IS NOT NULL)
$$;

CREATE OR REPLACE FUNCTION br07_guard_consumption()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE i br07_material_issues%ROWTYPE;
BEGIN
  IF TG_OP = 'INSERT' THEN
    SELECT * INTO i FROM br07_material_issues WHERE id=NEW.issue_id FOR UPDATE;
    IF NOT FOUND OR i.company_id<>NEW.company_id OR i.job_id<>NEW.job_id THEN
      RAISE EXCEPTION 'BR07: consumption issue does not belong to this job/company';
    END IF;
    IF i.issue_status<>'ACKNOWLEDGED' THEN
      RAISE EXCEPTION 'BR07: engineer must acknowledge custody of issued material before consuming it';
    END IF;
    IF br07_issue_is_external(i.id) THEN
      IF NOT br03_is_current_accepted_engineer(NEW.job_id, NEW.consumed_by_id) THEN
        RAISE EXCEPTION 'BR07: only Purchase, for the external engineer of this job, can record the parts used';
      END IF;
    ELSIF NEW.consumed_by_id<>i.issued_to_engineer_id
       OR NOT br03_is_current_accepted_engineer(NEW.job_id, NEW.consumed_by_id) THEN
      RAISE EXCEPTION 'BR07: only the current accepted engineer holding this material can consume it';
    END IF;
    IF NEW.repair_session_id IS NOT NULL AND NOT EXISTS (
         SELECT 1 FROM br07_repair_sessions WHERE id=NEW.repair_session_id AND job_id=NEW.job_id) THEN
      RAISE EXCEPTION 'BR07: repair session does not belong to this job';
    END IF;
    IF i.consumed_quantity + i.returned_quantity + i.return_pending_quantity + NEW.quantity > i.issued_quantity THEN
      RAISE EXCEPTION 'BR07: consumption exceeds engineer-held quantity remaining on this issue (% left)',
        i.issued_quantity - i.consumed_quantity - i.returned_quantity - i.return_pending_quantity;
    END IF;
    UPDATE br07_material_issues SET consumed_quantity = consumed_quantity + NEW.quantity WHERE id=i.id;
    RETURN NEW;
  END IF;
  IF NEW.issue_id<>OLD.issue_id OR NEW.quantity<>OLD.quantity OR NEW.consumed_by_id<>OLD.consumed_by_id
     OR NEW.job_id<>OLD.job_id OR NEW.company_id<>OLD.company_id THEN
    RAISE EXCEPTION 'BR07: consumption identity fields are immutable';
  END IF;
  IF OLD.consumption_status='POSTED' AND (NEW.consumption_status<>'POSTED' OR NEW.movement_ref IS DISTINCT FROM OLD.movement_ref) THEN
    RAISE EXCEPTION 'BR07: a posted consumption is immutable';
  END IF;
  RETURN NEW;
END $$;

-- An external return is recorded and verified by Purchase in one step (no second verifier); the column says so.
ALTER TABLE br07_material_returns ADD COLUMN IF NOT EXISTS external_engineer_id uuid;
ALTER TABLE br07_material_returns DROP CONSTRAINT br07_material_returns_check2;
ALTER TABLE br07_material_returns ADD CONSTRAINT br07_material_returns_check2
  CHECK (verified_by_id IS NULL OR verified_by_id <> requested_by_id OR external_engineer_id IS NOT NULL);

CREATE OR REPLACE FUNCTION br07_guard_return()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE i br07_material_issues%ROWTYPE; v_ext uuid;
BEGIN
  SELECT * INTO i FROM br07_material_issues WHERE id=NEW.issue_id FOR UPDATE;
  IF TG_OP = 'INSERT' THEN
    IF NOT FOUND OR i.company_id<>NEW.company_id OR i.job_id<>NEW.job_id THEN
      RAISE EXCEPTION 'BR07: return issue does not belong to this job/company';
    END IF;
    IF i.issue_status<>'ACKNOWLEDGED' THEN
      RAISE EXCEPTION 'BR07: engineer must acknowledge custody of issued material before returning it';
    END IF;
    SELECT a.external_engineer_id INTO v_ext FROM job_assignments a WHERE a.id = i.assignment_id;
    IF v_ext IS NOT NULL THEN
      IF NOT br03_is_current_accepted_engineer(NEW.job_id, NEW.requested_by_id) THEN
        RAISE EXCEPTION 'BR07: only Purchase, for the external engineer of this job, can return these parts';
      END IF;
      NEW.external_engineer_id := v_ext;
    ELSE
      IF NEW.requested_by_id<>i.issued_to_engineer_id THEN
        RAISE EXCEPTION 'BR07: only the engineer holding this material can request its return';
      END IF;
      NEW.external_engineer_id := NULL;
    END IF;
    IF NEW.return_status<>'REQUESTED' THEN RAISE EXCEPTION 'BR07: a return starts as REQUESTED'; END IF;
    IF i.consumed_quantity + i.returned_quantity + i.return_pending_quantity + NEW.quantity > i.issued_quantity THEN
      RAISE EXCEPTION 'BR07: return exceeds engineer-held quantity remaining on this issue (% left)',
        i.issued_quantity - i.consumed_quantity - i.returned_quantity - i.return_pending_quantity;
    END IF;
    UPDATE br07_material_issues SET return_pending_quantity = return_pending_quantity + NEW.quantity WHERE id=i.id;
    RETURN NEW;
  END IF;

  IF NEW.issue_id<>OLD.issue_id OR NEW.quantity<>OLD.quantity OR NEW.requested_by_id<>OLD.requested_by_id
     OR NEW.job_id<>OLD.job_id OR NEW.company_id<>OLD.company_id
     OR NEW.external_engineer_id IS DISTINCT FROM OLD.external_engineer_id THEN
    RAISE EXCEPTION 'BR07: return identity fields are immutable';
  END IF;
  IF NEW.return_status<>OLD.return_status THEN
    IF OLD.return_status<>'REQUESTED' THEN
      RAISE EXCEPTION 'BR07: return already %', OLD.return_status;
    END IF;
    IF NOT br07_is_purchase(NEW.company_id, NEW.verified_by_id) THEN
      RAISE EXCEPTION 'BR07: only Purchase can verify or reject an unused-material return';
    END IF;
    IF NEW.return_status='VERIFIED' THEN
      UPDATE br07_material_issues
         SET return_pending_quantity = return_pending_quantity - NEW.quantity,
             returned_quantity = returned_quantity + NEW.quantity
       WHERE id=i.id;
    ELSE
      UPDATE br07_material_issues SET return_pending_quantity = return_pending_quantity - NEW.quantity WHERE id=i.id;
    END IF;
  END IF;
  IF OLD.movement_ref IS NOT NULL AND NEW.movement_ref IS DISTINCT FROM OLD.movement_ref THEN
    RAISE EXCEPTION 'BR07: return movement reference is immutable once posted';
  END IF;
  RETURN NEW;
END $$;

-- 041 hold / outsource block, except: parts may be issued to the EXTERNAL engineer while the unit is with them.
CREATE OR REPLACE FUNCTION br02_block_work_on_held_job()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE v text;
BEGIN
  v := br02_job_work_blocker(NEW.job_id);
  IF v IS NOT NULL AND TG_TABLE_NAME = 'br07_material_issues'
     AND EXISTS (SELECT 1 FROM service_jobs j WHERE j.id = NEW.job_id AND j.status = 'OUTSOURCED')
     AND br02_job_external_engineer(NEW.job_id) IS NOT NULL THEN
    v := NULL;
  END IF;
  IF v IS NOT NULL THEN RAISE EXCEPTION '%', v; END IF;
  RETURN NEW;
END $$;

-- ============================================================================================ repair report (052 rules + external)
CREATE OR REPLACE FUNCTION br07_guard_repair_report_version()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE rep br07_repair_reports%ROWTYPE; v_ext uuid;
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
  v_ext := br02_job_external_engineer(rep.job_id);
  IF v_ext IS NOT NULL THEN
    -- 063: the external engineer's repair (their send-out) replaces the in-house repair session
    IF NOT EXISTS (SELECT 1 FROM br02_job_outsourcings o WHERE o.job_id = rep.job_id AND o.external_engineer_id = v_ext
                     AND o.status <> 'CANCELLED') THEN
      RAISE EXCEPTION 'The external engineer''s send-out for this job is missing.';
    END IF;
  ELSIF NOT EXISTS (SELECT 1 FROM br07_repair_sessions WHERE job_id=rep.job_id AND engineer_id=NEW.engineer_id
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

-- ============================================================================================ dispatch release without test / handoff
ALTER TABLE br07_dispatch_releases ALTER COLUMN handoff_id DROP NOT NULL;
ALTER TABLE br07_dispatch_releases ADD COLUMN IF NOT EXISTS repair_report_version_id uuid REFERENCES br07_repair_report_versions(id);
ALTER TABLE br07_dispatch_releases ADD CONSTRAINT br07_dispatch_release_basis
  CHECK (handoff_id IS NOT NULL OR repair_report_version_id IS NOT NULL);

-- Why an EXTERNAL job cannot be released for dispatch now (plain text), or NULL. Shared by the guard, the API and the Next-step card.
CREATE OR REPLACE FUNCTION br07_external_release_blocker(p_job uuid)
RETURNS text LANGUAGE sql STABLE AS $$
  SELECT CASE
    WHEN br02_job_external_engineer(p_job) IS NULL THEN 'This job is not with an external engineer: it needs the engineer''s test and handoff.'
    WHEN EXISTS (SELECT 1 FROM br07_dispatch_releases d WHERE d.job_id = p_job) THEN 'This job is already released for dispatch.'
    WHEN NOT EXISTS (SELECT 1 FROM br07_repair_reports rr JOIN br07_repair_report_versions v ON v.report_id = rr.id
                      JOIN job_assignments a ON a.id = v.assignment_id
                     WHERE rr.job_id = p_job AND a.external_engineer_id IS NOT NULL AND a.is_current)
      THEN 'Record the external engineer''s repair result first.'
    WHEN EXISTS (SELECT 1 FROM br02_job_outsourcings o WHERE o.job_id = p_job AND o.status IN ('SENT', 'IN_PROGRESS'))
      OR EXISTS (SELECT 1 FROM service_jobs j WHERE j.id = p_job AND j.status = 'OUTSOURCED')
      THEN 'The unit is still with the external engineer: record its receipt back first.'
    WHEN EXISTS (SELECT 1 FROM service_jobs j WHERE j.id = p_job AND j.status IN ('ON_HOLD', 'CANCELLED', 'CLOSED'))
      THEN (SELECT 'This job is ' || lower(replace(j.status, '_', ' ')) || '.' FROM service_jobs j WHERE j.id = p_job)
    WHEN EXISTS (SELECT 1 FROM br07_repair_sessions s WHERE s.job_id = p_job AND s.status IN ('ACTIVE', 'PAUSED'))
      THEN 'A repair session is still open.'
    ELSE NULL END
$$;

CREATE OR REPLACE FUNCTION br07_guard_dispatch_release()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE h br07_technical_handoffs%ROWTYPE; v_block text; v_latest uuid;
BEGIN
  IF NOT br07_is_purchase(NEW.company_id, NEW.released_by_id) THEN
    RAISE EXCEPTION 'BR07: only Purchase can authorise dispatch release';
  END IF;
  IF NEW.handoff_id IS NOT NULL THEN
    SELECT * INTO h FROM br07_technical_handoffs WHERE id=NEW.handoff_id;
    IF NOT FOUND OR h.job_id<>NEW.job_id OR h.company_id<>NEW.company_id THEN
      RAISE EXCEPTION 'BR07: handoff does not belong to this job/company';
    END IF;
    PERFORM br07_assert_pass_is_current(NEW.job_id, h.test_run_id);
    RETURN NEW;
  END IF;
  -- 063: external engineer job: the recorded repair result (latest version) is the basis, no test / handoff
  v_block := br07_external_release_blocker(NEW.job_id);
  IF v_block IS NOT NULL THEN RAISE EXCEPTION '%', v_block; END IF;
  SELECT v.id INTO v_latest FROM br07_repair_reports rr JOIN br07_repair_report_versions v ON v.report_id = rr.id
   WHERE rr.job_id = NEW.job_id ORDER BY v.version_no DESC LIMIT 1;
  IF NEW.repair_report_version_id IS DISTINCT FROM v_latest THEN
    RAISE EXCEPTION 'The release must name the latest repair result of this job.';
  END IF;
  RETURN NEW;
END $$;

-- ============================================================================================ alerts
-- 052 send-out alerts, except: on an external assignment nothing goes to the Purchase employee as "the engineer"; back from the
-- external engineer with the repair recorded -> release for dispatch.
CREATE OR REPLACE FUNCTION ntf_on_outsource_audit()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE o br02_job_outsourcings%ROWTYPE; v_emp uuid; v_body text; v_link text; k text := NEW.action || ':' || NEW.entity_id;
        v_ext boolean;
BEGIN
  IF NEW.entity_table <> 'br02_job_outsourcings' THEN RETURN NULL; END IF;
  SELECT * INTO o FROM br02_job_outsourcings WHERE id = NEW.entity_id;
  IF NOT FOUND THEN RETURN NULL; END IF;
  v_body := ntf_job_label(o.job_id) || ' · ' || o.vendor_name_snapshot;
  v_link := '/p/jobs/' || o.job_id || '/outsourcing';
  v_ext := br02_job_external_engineer(o.job_id) IS NOT NULL;
  SELECT a.engineer_id INTO v_emp FROM job_assignments a WHERE a.job_id = o.job_id AND a.is_current AND a.response = 'ACCEPTED';
  CASE NEW.action
  WHEN 'BR02_OUTSOURCE_PLANNED' THEN
    PERFORM ntf_task(o.company_id, 'PURCHASE', NULL, NEW.actor_id, 'OUTSOURCE_TO_SHIP', 'Job to ship to an external vendor',
                     v_body, 'br02_job_outsourcings', o.id, v_link, k);
  WHEN 'BR02_OUTSOURCE_SENT' THEN
    PERFORM ntf_task(o.company_id, 'PURCHASE', NULL, NEW.actor_id, 'OUTSOURCE_AT_VENDOR', 'Job at an external vendor: receive it back',
                     v_body || ' · challan ' || o.challan_number || ' · due back ' || to_char(o.expected_return_date, 'DD Mon YYYY'),
                     'br02_job_outsourcings', o.id, v_link, k);
    IF NOT v_ext THEN
      PERFORM ntf_alert(o.company_id, v_emp, NEW.actor_id, 'OUTSOURCED_TO_VENDOR', 'Job sent to an external vendor: pause work on it',
                        v_body, 'service_jobs', o.job_id, '/jobs/' || o.job_id, k || ':ENG');
    END IF;
  WHEN 'BR02_OUTSOURCE_RECEIVED' THEN
    IF v_ext THEN
      PERFORM ntf_task(o.company_id, 'PURCHASE', NULL, NEW.actor_id, 'DISPATCH_RELEASE_DUE',
                       'Back from the external engineer: release for dispatch', ntf_job_label(o.job_id),
                       'service_jobs', o.job_id, '/p/jobs/' || o.job_id || '/repair-test', k || ':REL');
    ELSIF v_emp IS NOT NULL THEN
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

-- External records Purchase enters: Sales is told the inspection is in (as for an engineer's report, 053 C2); a repair result with
-- the unit already back -> release for dispatch.
CREATE OR REPLACE FUNCTION ntf_on_063_audit()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE v_job uuid; v_eng text;
BEGIN
  v_job := NULLIF(NEW.after_state->>'job_id', '')::uuid;
  v_eng := NEW.after_state->>'external_engineer_name';
  CASE NEW.action
  WHEN 'BR03_EXTERNAL_INSPECTION_RECORDED' THEN
    PERFORM ntf_alert_role(NEW.company_id, 'SALES', NEW.actor_id, 'INSPECTION_SUBMITTED_INFO',
      'Inspection report recorded (for your information)',
      ntf_job_label(v_job) || COALESCE(' · by ' || v_eng || ' (external)', ''), 'service_jobs', v_job, '/s/jobs/' || v_job,
      NEW.action || ':' || NEW.entity_id || ':SALES');
  WHEN 'BR07_EXTERNAL_REPAIR_RECORDED' THEN
    PERFORM ntf_task(NEW.company_id, 'PURCHASE', NULL, NEW.actor_id, 'DISPATCH_RELEASE_DUE',
                     'External repair recorded: release for dispatch', ntf_job_label(v_job),
                     'service_jobs', v_job, '/p/jobs/' || v_job || '/repair-test', NEW.action || ':' || NEW.entity_id);
  ELSE NULL;
  END CASE;
  RETURN NULL;
EXCEPTION WHEN OTHERS THEN
  RAISE WARNING 'ntf_on_063_audit: % (%)', SQLERRM, NEW.action;
  RETURN NULL;
END $$;
CREATE TRIGGER trg_ntf_on_063_audit AFTER INSERT ON activity_audit_log
  FOR EACH ROW WHEN (NEW.action IN ('BR03_EXTERNAL_INSPECTION_RECORDED', 'BR07_EXTERNAL_REPAIR_RECORDED'))
  EXECUTE FUNCTION ntf_on_063_audit();

-- Task rules (pattern of 052 / 053): DISPATCH_RELEASE_DUE also covers an external job ready for release; OUTSOURCE_RETURNED
-- ("test it") never applies to an external job.
ALTER FUNCTION ntf_task_pending(text, text, uuid, uuid) RENAME TO ntf_task_pending_053;

CREATE OR REPLACE FUNCTION ntf_task_pending(p_type text, p_table text, p_entity uuid, p_employee uuid)
RETURNS boolean LANGUAGE plpgsql STABLE AS $$
BEGIN
  CASE p_type
  WHEN 'DISPATCH_RELEASE_DUE' THEN
    IF br02_job_external_engineer(p_entity) IS NOT NULL THEN
      RETURN br07_external_release_blocker(p_entity) IS NULL;
    END IF;
    RETURN ntf_task_pending_053(p_type, p_table, p_entity, p_employee);
  WHEN 'OUTSOURCE_RETURNED' THEN
    IF br02_job_external_engineer(p_entity) IS NOT NULL THEN RETURN false; END IF;
    RETURN ntf_task_pending_053(p_type, p_table, p_entity, p_employee);
  ELSE
    RETURN ntf_task_pending_053(p_type, p_table, p_entity, p_employee);
  END CASE;
END $$;
