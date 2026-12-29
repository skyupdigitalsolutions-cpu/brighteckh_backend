-- 060 · Enquiry reminder returns the number of alerts it ADDED (fix of 053).
--
-- ntf_run_enquiry_reminders (053) counted every still-unquoted enquiry it looked at, so POST /notifications/run reported
-- "added: 14" on every call even though ntf_upsert_task had already created those alerts (dedupe key per enquiry per day,
-- ON CONFLICT DO NOTHING). The alerts themselves were never duplicated; only the reported count was wrong, which broke the
-- "a second run in the same period adds nothing" contract that ntf_run_reminders (042) keeps.
-- Same body as 053; n now = new user_notifications rows for that dedupe key. No table change.

CREATE OR REPLACE FUNCTION ntf_run_enquiry_reminders(p_company uuid)
RETURNS integer LANGUAGE plpgsql AS $$
DECLARE e record; n integer := 0; v_days integer; v_key text; v_before integer;
BEGIN
  FOR e IN SELECT x.id, x.enquiry_number, x.created_at, c.customer_name
             FROM br11_sales_enquiries x JOIN customers c ON c.id = x.customer_id
            WHERE x.company_id = p_company AND x.status <> 'CANCELLED' AND x.created_at <= now() - interval '2 days'
              AND ntf_task_pending_052('ENQUIRY_TO_QUOTE', 'br11_sales_enquiries', x.id, NULL) LOOP
    v_days := floor(extract(epoch FROM now() - e.created_at) / 86400)::int;
    v_key := 'ENQUIRY_UNQUOTED:' || e.id || ':' || v_days;
    SELECT count(*) INTO v_before FROM user_notifications WHERE company_id = p_company AND dedupe_key = v_key;
    PERFORM ntf_upsert_task(p_company, 'PURCHASE', 'ENQUIRY_UNQUOTED', 'Enquiry not quoted for ' || v_days || ' days',
      e.enquiry_number || ' · ' || e.customer_name || ' · get supplier prices and issue the quote',
      'br11_sales_enquiries', e.id, '/p/supply/enquiries/' || e.id, v_key);
    n := n + (SELECT count(*) FROM user_notifications WHERE company_id = p_company AND dedupe_key = v_key) - v_before;
  END LOOP;
  RETURN n;
END $$;
