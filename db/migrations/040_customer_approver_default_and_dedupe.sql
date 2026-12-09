-- 040 · Customer approver default + customer de-duplication (product owner request, 9 Dec 2026).
--
-- 1. Customer approver works out of the box: company_policy_config.customer_approval_authority_role defaults to PURCHASE.
--    Every company whose value is unset (or that has no config row yet) gets PURCHASE now, with one activity_audit_log row
--    per company (MDM_CUSTOMER_APPROVER_DEFAULT_040, actor NULL = system). A System Admin can still change it in
--    Settings > Authorisers (PUT /admin/settings/companies/:id/authorisers); clearing it (null) is still allowed and
--    blocks approval again.
--
-- 2. No duplicate customers within a company (customers are per legal entity; there is no branch column, so "branch"
--    scoping = company scoping -- OPEN_CLIENT_DECISIONS B-100). A customer may not share with another customer of the same
--    company:
--      * its GSTIN (case-insensitive), or
--      * a phone number: mobile or WhatsApp, compared as digits only, last 10 digits (mdm_phone_key; < 7 digits ignored),
--        across both fields (a mobile equal to another customer's WhatsApp is a duplicate too).
--    Enforced by a BEFORE INSERT / UPDATE trigger (serialised per company with the same advisory lock the API takes), not a
--    UNIQUE index: staging already holds legacy duplicate test-fixture rows (hundreds share one GSTIN) that must not be
--    deleted, so existing rows are grandfathered. An UPDATE that does not change GSTIN / phones never re-checks them.
--    The API refuses first with a 409 that names the existing customer (use it instead); this trigger is the safety net
--    for any other writer.

ALTER TABLE company_policy_config ALTER COLUMN customer_approval_authority_role SET DEFAULT 'PURCHASE';

WITH changed AS (
  INSERT INTO company_policy_config AS p (company_id, customer_approval_authority_role, note)
  SELECT e.id, 'PURCHASE', 'Customer approver defaulted to PURCHASE (migration 040)'
    FROM legal_entities e
  ON CONFLICT (company_id) DO UPDATE
     SET customer_approval_authority_role = 'PURCHASE', updated_at = now()
   WHERE p.customer_approval_authority_role IS NULL
  RETURNING p.company_id, p.customer_approval_authority_role
)
INSERT INTO activity_audit_log (company_id, actor_id, entity_table, entity_id, action, before_state, after_state)
SELECT company_id, NULL, 'company_policy_config', company_id, 'MDM_CUSTOMER_APPROVER_DEFAULT_040',
       jsonb_build_object('customer_approval_authority_role', NULL),
       jsonb_build_object('customer_approval_authority_role', customer_approval_authority_role)
  FROM changed;

CREATE OR REPLACE FUNCTION mdm_phone_key(p text)
RETURNS text LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE WHEN length(d) >= 7 THEN right(d, 10) ELSE NULL END
    FROM (SELECT regexp_replace(COALESCE(p, ''), '[^0-9]', '', 'g') AS d) x
$$;

CREATE OR REPLACE FUNCTION mdm_guard_customer_unique()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE v_keys text[]; d record;
BEGIN
  IF TG_OP = 'UPDATE'
     AND upper(COALESCE(NEW.gstin, '')) = upper(COALESCE(OLD.gstin, ''))
     AND mdm_phone_key(NEW.mobile) IS NOT DISTINCT FROM mdm_phone_key(OLD.mobile)
     AND mdm_phone_key(NEW.whatsapp) IS NOT DISTINCT FROM mdm_phone_key(OLD.whatsapp)
     AND NEW.company_id = OLD.company_id THEN
    RETURN NEW;
  END IF;
  PERFORM pg_advisory_xact_lock(hashtext('mdm_customer:' || NEW.company_id::text));

  IF NULLIF(btrim(NEW.gstin), '') IS NOT NULL THEN
    SELECT customer_code, customer_name INTO d FROM customers
     WHERE company_id = NEW.company_id AND id <> NEW.id AND upper(gstin) = upper(btrim(NEW.gstin))
     ORDER BY created_at LIMIT 1;
    IF FOUND THEN
      RAISE EXCEPTION 'This GSTIN is already registered to customer % (%). Use that customer instead of creating a duplicate.',
        d.customer_code, d.customer_name;
    END IF;
  END IF;

  v_keys := array_remove(ARRAY[mdm_phone_key(NEW.mobile), mdm_phone_key(NEW.whatsapp)], NULL);
  IF cardinality(v_keys) > 0 THEN
    SELECT customer_code, customer_name INTO d FROM customers
     WHERE company_id = NEW.company_id AND id <> NEW.id
       AND (mdm_phone_key(mobile) = ANY(v_keys) OR mdm_phone_key(whatsapp) = ANY(v_keys))
     ORDER BY created_at LIMIT 1;
    IF FOUND THEN
      RAISE EXCEPTION 'This phone number is already registered to customer % (%). Use that customer instead of creating a duplicate.',
        d.customer_code, d.customer_name;
    END IF;
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER trg_mdm_customer_unique BEFORE INSERT OR UPDATE ON customers
  FOR EACH ROW EXECUTE FUNCTION mdm_guard_customer_unique();

-- Lookups by phone key / GSTIN stay fast as the table grows.
CREATE INDEX IF NOT EXISTS customers_phone_key_idx ON customers (company_id, mdm_phone_key(mobile));
CREATE INDEX IF NOT EXISTS customers_whatsapp_key_idx ON customers (company_id, mdm_phone_key(whatsapp));
CREATE INDEX IF NOT EXISTS customers_gstin_upper_idx ON customers (company_id, upper(gstin));
