-- 037 · Supplier onboarding without an approval step (product owner decision, 8 Dec 2026).
--
-- Purchase owns suppliers end to end, so a supplier Purchase creates is ACTIVE at once (no PENDING, no approver).
-- Customer approval (Sales creates -> configured approver approves) is unchanged.
--
-- 1. Drops company_policy_config.supplier_approval_authority_role (added by 036, never seeded; nothing else reads it).
-- 2. Any supplier still PENDING or returned (DRAFT) that was created through the 036 onboarding API (created_by_id set) is
--    made ACTIVE, approved_by / approved_at = its creator / creation time, with one activity_audit_log row each
--    (MDM_SUPPLIER_ACTIVATED_037, actor NULL = system). Legacy rows (no created_by_id) are not touched.
-- Downstream: the only status reader is BR-13 (br13_formal_claim_blocker: supplier must be ACTIVE), which this satisfies.

ALTER TABLE company_policy_config DROP COLUMN IF EXISTS supplier_approval_authority_role;

WITH moved AS (
  UPDATE fdn_suppliers s
     SET status = 'ACTIVE',
         approved_by_id = s.created_by_id,
         approved_at = s.created_at,
         decided_by_id = NULL, decided_at = NULL, decision_note = NULL
   WHERE s.status IN ('PENDING', 'DRAFT') AND s.created_by_id IS NOT NULL
  RETURNING s.*
)
INSERT INTO activity_audit_log (company_id, actor_id, entity_table, entity_id, action, before_state, after_state)
SELECT e.company_id, NULL, 'fdn_suppliers', m.id, 'MDM_SUPPLIER_ACTIVATED_037', NULL, to_jsonb(m)
  FROM moved m
  JOIN employees e ON e.id = m.created_by_id;
