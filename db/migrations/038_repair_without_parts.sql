-- 038 · Labour-only / no-fault-found repairs (product owner request, 9 Dec 2026).
--
-- Before: br07_guard_repair_session (009) refused a repair session unless the engineer had ACKNOWLEDGED issued material,
-- so a job that needs no parts could never record repair -> test -> handoff -> dispatch release (only the Sales waiver
-- could close it).
--
-- After: a repair may start with ZERO parts. Material still gates the start when the job HAS material in flight:
--   * material issued to this engineer for this job and not yet acknowledged  -> acknowledge it first;
--   * a COMMITTED BR-05 reservation for this job that has not been issued yet -> Purchase must issue it first.
-- (OPEN_CLIENT_DECISIONS B-98: whether an engineer may start diagnosis while reserved parts are still in the store.)
--
-- br07_repair_start_blocker(job, engineer) returns the reason (plain text) or NULL; the trigger and the
-- GET /jobs/:id/repair-status read use the same function so the UI never offers a start the DB refuses.
-- Every other gate is unchanged (current accepted engineer, open test run, STOP review, dispatch release).

CREATE OR REPLACE FUNCTION br07_repair_start_blocker(p_job uuid, p_engineer uuid)
RETURNS text LANGUAGE sql STABLE AS $$
  SELECT CASE
    WHEN NOT br03_is_current_accepted_engineer(p_job, p_engineer)
      THEN 'Only the engineer who accepted this job can start the repair.'
    WHEN EXISTS (SELECT 1 FROM br07_dispatch_releases WHERE job_id = p_job)
      THEN 'This job is already released for dispatch.'
    WHEN br07_testing_stopped(p_job)
      THEN 'Purchase decided to STOP work on this job.'
    WHEN EXISTS (SELECT 1 FROM br07_test_runs WHERE job_id = p_job AND result IS NULL)
      THEN 'Record the open test result before starting another repair session.'
    WHEN EXISTS (SELECT 1 FROM br07_material_issues WHERE job_id = p_job
                   AND issued_to_engineer_id = p_engineer AND issue_status IN ('PENDING_POST', 'ISSUED'))
      THEN 'Confirm the parts issued to you before starting the repair.'
    WHEN EXISTS (SELECT 1 FROM br05_material_reservations r
                  WHERE r.job_id = p_job AND r.reservation_status = 'COMMITTED'
                    AND NOT EXISTS (SELECT 1 FROM br07_material_issues i WHERE i.br05_material_reservation_id = r.id))
      THEN 'Parts are reserved for this job but not issued yet: ask Purchase to issue them first.'
    ELSE NULL
  END
$$;

CREATE OR REPLACE FUNCTION br07_guard_repair_session()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE v_block text;
BEGIN
  v_block := br07_repair_start_blocker(NEW.job_id, NEW.engineer_id);
  IF v_block IS NOT NULL THEN
    RAISE EXCEPTION '%', v_block;
  END IF;
  RETURN NEW;
END $$;
