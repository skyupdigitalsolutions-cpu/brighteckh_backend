-- 059 · Equipment models created by Purchase are approved at creation (product owner decision, 30 Dec 2026; B-161).
--
-- Only Purchase creates equipment models (the `assemblies` a JIN group picks: Stock › Equipment models and "+ New equipment model"
-- inline on the inward), and Purchase was also the approver, so the separate approval step added nothing. Since 059 the API saves a
-- Purchase-created model as APPROVED at once (decided_by = creator, decision_note says it was automatic); the duplicate check at
-- creation is unchanged.
--
-- Kept on purpose: the `status` column, the approve / reject endpoints (for any PENDING model) and every APPROVED gate (BR-08 D6
-- invoice guard: equipment model must be APPROVED). A model created by any other role in future still starts PENDING_APPROVAL.
--
-- This migration flips the models still PENDING_APPROVAL whose creator is a PURCHASE employee (created_by_id set through the 036
-- onboarding API) to APPROVED, with one activity_audit_log row each (MDM_EQUIPMENT_MODEL_APPROVED_059, actor NULL = system).
-- Legacy / seeded rows (no creator) and models created by other roles are not touched. Same pattern as 037 (suppliers).

WITH moved AS (
  UPDATE assemblies a
     SET status = 'APPROVED',
         decided_by_id = a.created_by_id,
         decided_at = now(),
         decision_note = 'Approved automatically: created by Purchase (059, B-161).'
    FROM employees e
   WHERE e.id = a.created_by_id
     AND e.role_code = 'PURCHASE'
     AND a.status = 'PENDING_APPROVAL'
  RETURNING a.*, e.company_id AS creator_company_id
)
INSERT INTO activity_audit_log (company_id, actor_id, entity_table, entity_id, action, before_state, after_state)
SELECT m.creator_company_id, NULL, 'assemblies', m.id, 'MDM_EQUIPMENT_MODEL_APPROVED_059',
       jsonb_build_object('status', 'PENDING_APPROVAL'), to_jsonb(m) - 'creator_company_id'
  FROM moved m;
