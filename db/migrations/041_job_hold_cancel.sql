-- 041 · Job hold / resume / cancel (product owner request, 9 Dec 2026).
--
-- service_jobs.status always allowed ON_HOLD and CANCELLED (001) but nothing set them. The API now does
-- (POST /jobs/:id/hold | resume | cancel, PURCHASE, reason required, job_status_history + activity_audit_log rows).
-- This migration adds the rules the database enforces for every writer:
--   * CANCELLED is terminal: the job's status never changes again.
--   * While ON_HOLD the status may only become CLOSED (a payment / waiver closure still lands), CANCELLED, or the status it
--     was held from via the resume path (transaction-local flag jms.job_resume = 'on', set only by the resume API).
--     So assign / custody / inspection start (which all move the status) are refused on a held job.
--   * No new work starts on a held or cancelled job: repair sessions, test runs and material issues are refused
--     (br02_job_work_blocker, BEFORE INSERT triggers). BR-08 dispatch / invoice already refuse ON_HOLD / CANCELLED jobs.
-- Hold periods are recorded in job_hold_events (001, unused until now): pause_sla = false (whether a hold pauses SLA
-- clocks is OPEN_CLIENT_DECISIONS B-101).

CREATE OR REPLACE FUNCTION br02_guard_job_status()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.status IS NOT DISTINCT FROM OLD.status THEN RETURN NEW; END IF;
  IF OLD.status = 'CANCELLED' THEN
    RAISE EXCEPTION 'This job is cancelled: its status cannot change.';
  END IF;
  IF OLD.status = 'ON_HOLD' AND NEW.status NOT IN ('CLOSED', 'CANCELLED')
     AND current_setting('jms.job_resume', true) IS DISTINCT FROM 'on' THEN
    RAISE EXCEPTION 'This job is on hold: Purchase must resume it before work continues.';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER trg_br02_job_status BEFORE UPDATE OF status ON service_jobs
  FOR EACH ROW EXECUTE FUNCTION br02_guard_job_status();

CREATE OR REPLACE FUNCTION br02_job_work_blocker(p_job uuid)
RETURNS text LANGUAGE sql STABLE AS $$
  SELECT CASE status
    WHEN 'ON_HOLD' THEN 'This job is on hold: Purchase must resume it before work continues.'
    WHEN 'CANCELLED' THEN 'This job is cancelled.'
    ELSE NULL END
    FROM service_jobs WHERE id = p_job
$$;

CREATE OR REPLACE FUNCTION br02_block_work_on_held_job()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE v text;
BEGIN
  v := br02_job_work_blocker(NEW.job_id);
  IF v IS NOT NULL THEN RAISE EXCEPTION '%', v; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER trg_br02_hold_repair_session BEFORE INSERT ON br07_repair_sessions
  FOR EACH ROW EXECUTE FUNCTION br02_block_work_on_held_job();
CREATE TRIGGER trg_br02_hold_test_run BEFORE INSERT ON br07_test_runs
  FOR EACH ROW EXECUTE FUNCTION br02_block_work_on_held_job();
CREATE TRIGGER trg_br02_hold_material_issue BEFORE INSERT ON br07_material_issues
  FOR EACH ROW EXECUTE FUNCTION br02_block_work_on_held_job();
CREATE TRIGGER trg_br02_hold_inspection_session BEFORE INSERT ON br03_inspection_sessions
  FOR EACH ROW EXECUTE FUNCTION br02_block_work_on_held_job();

-- Why a job cannot be cancelled now (plain text), or NULL. Used by POST /jobs/:id/cancel.
CREATE OR REPLACE FUNCTION br02_job_cancel_blocker(p_job uuid)
RETURNS text LANGUAGE sql STABLE AS $$
  SELECT CASE
    WHEN j.status IN ('CLOSED', 'CANCELLED') THEN 'This job is already ' || lower(j.status) || '.'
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
