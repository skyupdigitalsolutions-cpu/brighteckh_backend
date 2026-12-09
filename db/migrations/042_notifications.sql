-- 042 · Notifications: in-app alerts per employee + an outbox for external messages (email / WhatsApp / SMS)
-- (product owner request, 9 Dec 2026).
--
-- * user_notifications: one row per employee alert (type, title, body, entity, deep link, read flag). Written by
--   ntf_on_audit (an AFTER INSERT trigger on activity_audit_log, so every audited business event can raise alerts)
--   and by ntf_run_reminders (the scheduler). Only the employee it belongs to can read / mark it (API).
-- * notification_outbox: every message meant for a customer / supplier. While company_policy_config.notifications_enabled
--   is false (the default) rows are written as SUPPRESSED, i.e. logged only. When enabled they are QUEUED and the API's
--   dispatcher sends them with the provider credentials from the environment (never stored in the database).
-- * notification_templates: subject / body per event + channel (+ the WhatsApp approved template name). Unapproved or
--   missing template = the message is not sent (status SKIPPED with the reason).
-- * Reminder periods (client brief): PO follow-up 3 days, GRN 5 days, payment 3 days; editable per company.
-- Alerting can never break a business write: the trigger swallows its own errors (WARNING only).

ALTER TABLE company_policy_config
  ADD COLUMN notifications_enabled boolean NOT NULL DEFAULT false,
  ADD COLUMN po_followup_days integer NOT NULL DEFAULT 3 CHECK (po_followup_days BETWEEN 1 AND 90),
  ADD COLUMN grn_followup_days integer NOT NULL DEFAULT 5 CHECK (grn_followup_days BETWEEN 1 AND 90),
  ADD COLUMN payment_reminder_days integer NOT NULL DEFAULT 3 CHECK (payment_reminder_days BETWEEN 1 AND 90),
  -- per-company (branch) sender identities; credentials stay in the environment
  ADD COLUMN notification_email_from text,
  ADD COLUMN notification_email_from_name text,
  ADD COLUMN notification_whatsapp_sender text,
  ADD COLUMN notification_sms_sender_id text;

CREATE TABLE user_notifications (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES legal_entities(id),
  employee_id uuid NOT NULL REFERENCES employees(id),
  notif_type varchar(40) NOT NULL,
  title text NOT NULL CHECK (btrim(title) <> ''),
  body text,
  entity_table varchar(60),
  entity_id uuid,
  link text,
  dedupe_key text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  read_at timestamptz,
  UNIQUE (employee_id, dedupe_key)
);
CREATE INDEX idx_user_notifications_inbox ON user_notifications(employee_id, created_at DESC);
CREATE INDEX idx_user_notifications_unread ON user_notifications(employee_id) WHERE read_at IS NULL;

CREATE TABLE notification_templates (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid REFERENCES legal_entities(id),           -- NULL = default for every company
  event_code varchar(40) NOT NULL,
  channel varchar(10) NOT NULL CHECK (channel IN ('EMAIL', 'WHATSAPP', 'SMS')),
  subject text,
  body text NOT NULL CHECK (btrim(body) <> ''),
  provider_template_name text,                              -- WhatsApp: the Meta-approved template name
  approved boolean NOT NULL DEFAULT false,
  updated_by_id uuid REFERENCES employees(id),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX uq_notification_templates ON notification_templates(
  COALESCE(company_id, '00000000-0000-0000-0000-000000000000'::uuid), event_code, channel);

CREATE TABLE notification_outbox (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES legal_entities(id),
  event_code varchar(40) NOT NULL,
  recipient_kind varchar(10) NOT NULL CHECK (recipient_kind IN ('CUSTOMER', 'SUPPLIER', 'EMPLOYEE')),
  recipient_id uuid,
  recipient_name text,
  entity_table varchar(60),
  entity_id uuid,
  payload jsonb NOT NULL DEFAULT '{}'::jsonb,
  status varchar(12) NOT NULL CHECK (status IN ('SUPPRESSED', 'QUEUED', 'SENT', 'FAILED', 'SKIPPED')),
  status_reason text,
  channel varchar(10) CHECK (channel IN ('EMAIL', 'WHATSAPP', 'SMS')),
  recipient_address text,
  attempts integer NOT NULL DEFAULT 0,
  provider_message_id text,
  dedupe_key text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  processed_at timestamptz,
  UNIQUE (company_id, dedupe_key)
);
CREATE INDEX idx_notification_outbox_queue ON notification_outbox(status, created_at) WHERE status = 'QUEUED';

-- Default templates (English, NOT approved: Brightech must approve the wording; WhatsApp also needs Meta-approved names).
INSERT INTO notification_templates(company_id, event_code, channel, subject, body) VALUES
 (NULL, 'QUOTE_SENT', 'EMAIL', 'Quotation {{document_number}} from {{company_name}}',
  'Dear {{recipient_name}},\n\nPlease find our quotation {{document_number}}. Reply to this email or call us with your decision.\n\n{{company_name}}'),
 (NULL, 'QUOTE_SENT', 'WHATSAPP', NULL, 'Quotation {{document_number}} from {{company_name}} has been sent to you.'),
 (NULL, 'PO_RELEASED', 'EMAIL', 'Purchase order {{document_number}} from {{company_name}}',
  'Dear {{recipient_name}},\n\nPlease find purchase order {{document_number}}. Kindly acknowledge it with your expected delivery date.\n\n{{company_name}}'),
 (NULL, 'PO_FOLLOWUP', 'EMAIL', 'Reminder: please acknowledge PO {{document_number}}',
  'Dear {{recipient_name}},\n\nPurchase order {{document_number}} is still not acknowledged. Please confirm the expected delivery date.\n\n{{company_name}}'),
 (NULL, 'INVOICE_RAISED', 'EMAIL', 'Invoice {{document_number}} from {{company_name}}',
  'Dear {{recipient_name}},\n\nInvoice {{document_number}} for {{amount}} is due on {{due_date}}.\n\n{{company_name}}'),
 (NULL, 'INVOICE_RAISED', 'WHATSAPP', NULL, 'Invoice {{document_number}} for {{amount}} is due on {{due_date}}. {{company_name}}'),
 (NULL, 'PAYMENT_REMINDER', 'EMAIL', 'Payment reminder: invoice {{document_number}}',
  'Dear {{recipient_name}},\n\nInvoice {{document_number}} has {{amount}} outstanding, due on {{due_date}}. Please arrange payment.\n\n{{company_name}}'),
 (NULL, 'PAYMENT_REMINDER', 'WHATSAPP', NULL, 'Reminder: invoice {{document_number}} has {{amount}} outstanding (due {{due_date}}). {{company_name}}'),
 (NULL, 'PAYMENT_REMINDER', 'SMS', NULL, '{{company_name}}: invoice {{document_number}} has {{amount}} due since {{due_date}}.');

-- ---------------------------------------------------------------- helpers

-- In-app alert for one employee (never to the actor who caused it). Idempotent on (employee, dedupe key).
CREATE OR REPLACE FUNCTION ntf_alert(p_company uuid, p_employee uuid, p_actor uuid, p_type text, p_title text, p_body text,
                                     p_entity_table text, p_entity uuid, p_link text, p_dedupe text)
RETURNS void LANGUAGE sql AS $$
  INSERT INTO user_notifications(company_id, employee_id, notif_type, title, body, entity_table, entity_id, link, dedupe_key)
  SELECT p_company, e.id, p_type, p_title, p_body, p_entity_table, p_entity, p_link, p_dedupe
    FROM employees e
   WHERE e.id = p_employee AND e.company_id = p_company AND e.is_active AND p_employee IS DISTINCT FROM p_actor
  ON CONFLICT (employee_id, dedupe_key) DO NOTHING
$$;

-- In-app alert for every active employee of a role in the company (except the actor).
CREATE OR REPLACE FUNCTION ntf_alert_role(p_company uuid, p_role text, p_actor uuid, p_type text, p_title text, p_body text,
                                          p_entity_table text, p_entity uuid, p_link text, p_dedupe text)
RETURNS void LANGUAGE sql AS $$
  INSERT INTO user_notifications(company_id, employee_id, notif_type, title, body, entity_table, entity_id, link, dedupe_key)
  SELECT p_company, e.id, p_type, p_title, p_body, p_entity_table, p_entity, p_link, p_dedupe
    FROM employees e
   WHERE e.company_id = p_company AND e.role_code = p_role AND e.is_active AND e.id IS DISTINCT FROM p_actor
  ON CONFLICT (employee_id, dedupe_key) DO NOTHING
$$;

-- Where each role opens the customer master (approval queue).
CREATE OR REPLACE FUNCTION ntf_customer_link(p_role text) RETURNS text LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE p_role WHEN 'PURCHASE' THEN '/p/stock/customers' WHEN 'SALES' THEN '/s/customers'
    WHEN 'FINANCE' THEN '/f/masters/customers' WHEN 'MANAGEMENT' THEN '/mg/masters/customers'
    WHEN 'SYSTEM_ADMIN' THEN '/a/masters/customers' ELSE NULL END
$$;

-- External message: logged as SUPPRESSED while notifications are off, else QUEUED for the dispatcher.
CREATE OR REPLACE FUNCTION ntf_queue_external(p_company uuid, p_event text, p_kind text, p_recipient uuid, p_name text,
                                              p_entity_table text, p_entity uuid, p_payload jsonb, p_dedupe text)
RETURNS void LANGUAGE plpgsql AS $$
DECLARE v_on boolean;
BEGIN
  SELECT notifications_enabled INTO v_on FROM company_policy_config WHERE company_id = p_company;
  INSERT INTO notification_outbox(company_id, event_code, recipient_kind, recipient_id, recipient_name, entity_table, entity_id,
                                  payload, status, status_reason, dedupe_key)
  VALUES (p_company, p_event, p_kind, p_recipient, p_name, p_entity_table, p_entity, COALESCE(p_payload, '{}'::jsonb),
          CASE WHEN COALESCE(v_on, false) THEN 'QUEUED' ELSE 'SUPPRESSED' END,
          CASE WHEN COALESCE(v_on, false) THEN NULL ELSE 'Notifications are switched off for this company.' END,
          p_dedupe)
  ON CONFLICT (company_id, dedupe_key) DO NOTHING;
END $$;

-- ---------------------------------------------------------------- event -> alerts

CREATE OR REPLACE FUNCTION ntf_on_audit()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  co uuid := NEW.company_id; act uuid := NEW.actor_id; eid uuid := NEW.entity_id; k text := NEW.action || ':' || NEW.entity_id;
  v_role text; v_job uuid; v_emp uuid; v_txt text; v_id uuid; v_name text; r record;
BEGIN
  CASE NEW.action
  WHEN 'MDM_CUSTOMER_CREATED', 'MDM_CUSTOMER_RESUBMITTED' THEN
    SELECT customer_approval_authority_role INTO v_role FROM company_policy_config WHERE company_id = co;
    SELECT customer_name INTO v_txt FROM customers WHERE id = eid;
    IF v_role IS NOT NULL THEN
      PERFORM ntf_alert_role(co, v_role, act, 'CUSTOMER_APPROVAL', 'Customer awaiting approval', v_txt,
                             'customers', eid, ntf_customer_link(v_role), k || ':' || NEW.id);
    END IF;
  WHEN 'MDM_CUSTOMER_APPROVED', 'MDM_CUSTOMER_REJECTED' THEN
    SELECT customer_name, created_by_id INTO v_txt, v_emp FROM customers WHERE id = eid;
    PERFORM ntf_alert(co, v_emp, act, 'CUSTOMER_DECIDED',
      CASE NEW.action WHEN 'MDM_CUSTOMER_APPROVED' THEN 'Customer approved' ELSE 'Customer rejected' END, v_txt,
      'customers', eid, ntf_customer_link((SELECT role_code FROM employees WHERE id = v_emp)), k || ':' || NEW.id);
  WHEN 'BR02_JOB_ASSIGNED', 'BR02_JOB_REASSIGNED' THEN
    SELECT a.engineer_id, a.job_id, j.job_number INTO v_emp, v_job, v_txt
      FROM job_assignments a JOIN service_jobs j ON j.id = a.job_id WHERE a.id = eid;
    PERFORM ntf_alert(co, v_emp, act, 'JOB_ASSIGNED', 'Job assigned to you', v_txt, 'service_jobs', v_job, '/jobs/' || v_job, k);
  WHEN 'BR02_JOB_ON_HOLD', 'BR02_JOB_RESUMED', 'BR02_JOB_CANCELLED' THEN
    SELECT a.engineer_id, j.job_number INTO v_emp, v_txt
      FROM service_jobs j LEFT JOIN job_assignments a ON a.job_id = j.id AND a.is_current WHERE j.id = eid;
    PERFORM ntf_alert(co, v_emp, act, 'JOB_STATUS',
      CASE NEW.action WHEN 'BR02_JOB_ON_HOLD' THEN 'Job put on hold' WHEN 'BR02_JOB_RESUMED' THEN 'Job resumed' ELSE 'Job cancelled' END,
      v_txt || COALESCE(': ' || (NEW.after_state->>'reason'), ''), 'service_jobs', eid, '/jobs/' || eid, k || ':' || NEW.id);
  WHEN 'BR03_INSPECTION_VERSION_SUBMITTED' THEN
    SELECT r.job_id, j.job_number INTO v_job, v_txt FROM br03_inspection_report_versions v
      JOIN br03_inspection_reports r ON r.id = v.report_id JOIN service_jobs j ON j.id = r.job_id WHERE v.id = eid;
    PERFORM ntf_alert_role(co, 'PURCHASE', act, 'INSPECTION_REVIEW', 'Inspection report to review', v_txt,
                           'service_jobs', v_job, '/p/jobs/' || v_job || '/inspection', k);
  WHEN 'BR03_MATERIAL_REQUEST_SUBMITTED' THEN
    SELECT m.request_number || ' · ' || j.job_number INTO v_txt FROM br03_material_requests m JOIN service_jobs j ON j.id = m.job_id WHERE m.id = eid;
    PERFORM ntf_alert_role(co, 'PURCHASE', act, 'MATERIAL_REQUEST', 'Material request to process', v_txt,
                           'br03_material_requests', eid, '/p/requests', k || ':' || NEW.id);
  WHEN 'BR04_QUOTE_RELEASED_TO_SALES' THEN
    SELECT h.assigned_sales_id, q.id, q.quote_number INTO v_emp, v_id, v_txt
      FROM br04_quote_sales_handoffs h JOIN br04_customer_quote_revisions rv ON rv.id = h.quote_revision_id
      JOIN br04_customer_quotes q ON q.id = rv.quote_id WHERE h.quote_revision_id = eid;
    PERFORM ntf_alert(co, v_emp, act, 'QUOTE_TO_SEND', 'Quote ready to send', v_txt, 'br04_customer_quotes', v_id, '/s/quotes/' || v_id, k);
  WHEN 'BR04_QUOTE_SENT' THEN
    SELECT q.id, q.quote_number, c.id, c.customer_name INTO v_id, v_txt, v_emp, v_name
      FROM br04_customer_quote_revisions rv JOIN br04_customer_quotes q ON q.id = rv.quote_id
      JOIN service_jobs j ON j.id = q.job_id JOIN inward_receipts ir ON ir.id = j.inward_id
      JOIN customers c ON c.id = ir.customer_id WHERE rv.id = eid;
    PERFORM ntf_queue_external(co, 'QUOTE_SENT', 'CUSTOMER', v_emp, v_name, 'br04_customer_quotes', v_id,
                               jsonb_build_object('document_number', v_txt), k);
  WHEN 'BR11_ENQUIRY_REGISTERED' THEN
    SELECT sales_owner_id, enquiry_number INTO v_emp, v_txt FROM br11_sales_enquiries WHERE id = eid;
    PERFORM ntf_alert(co, v_emp, act, 'ENQUIRY_ASSIGNED', 'Enquiry assigned to you', v_txt, 'br11_sales_enquiries', eid,
                      '/s/enquiries/' || eid, k);
  WHEN 'BR06_PO_CREATED', 'BR06_SALES_ORDER_PO_CREATED' THEN
    SELECT po_number INTO v_txt FROM br06_supplier_purchase_orders WHERE id = eid;
    PERFORM ntf_alert_role(co, 'PURCHASE', act, 'PO_TO_RELEASE', 'Purchase order to release', v_txt,
                           'br06_supplier_purchase_orders', eid, '/p/orders/' || eid, k);
  WHEN 'BR06_PO_RELEASED' THEN
    SELECT po_number, supplier_id, supplier_name_snapshot INTO v_txt, v_id, v_name FROM br06_supplier_purchase_orders WHERE id = eid;
    PERFORM ntf_alert_role(co, 'STORES_QUALITY', act, 'GOODS_TO_RECEIVE', 'Goods to receive', v_txt || ' (released to the supplier)',
                           'br06_supplier_purchase_orders', eid, '/st/receive', k);
    PERFORM ntf_queue_external(co, 'PO_RELEASED', 'SUPPLIER', v_id, v_name, 'br06_supplier_purchase_orders', eid, jsonb_build_object('document_number', v_txt), k);
  WHEN 'BR06_PO_SHIPPED' THEN
    SELECT po_number INTO v_txt FROM br06_supplier_purchase_orders WHERE id = eid;
    PERFORM ntf_alert_role(co, 'STORES_QUALITY', act, 'GOODS_TO_RECEIVE', 'Shipment on the way', v_txt,
                           'br06_supplier_purchase_orders', eid, '/st/receive/' || eid, k);
  WHEN 'BR06_GRN_CREATED' THEN
    SELECT grn_number INTO v_txt FROM br06_grns WHERE id = eid;
    PERFORM ntf_alert_role(co, 'STORES_QUALITY', act, 'QC_PENDING', 'QC pending: post the GRN', v_txt, 'br06_grns', eid,
                           '/st/grns/' || eid, k);
  WHEN 'BR07_MATERIAL_ISSUED' THEN
    SELECT i.issued_to_engineer_id, i.job_id, j.job_number INTO v_emp, v_job, v_txt
      FROM br07_material_issues i JOIN service_jobs j ON j.id = i.job_id WHERE i.id = eid;
    PERFORM ntf_alert(co, v_emp, act, 'PARTS_ISSUED', 'Parts issued: confirm you received them', v_txt, 'service_jobs', v_job,
                      '/jobs/' || v_job || '/repair/material', k);
  WHEN 'BR07_REPAIR_REPORT_SUBMITTED' THEN
    SELECT rr.job_id, rr.engineer_id, j.job_number INTO v_job, v_emp, v_txt FROM br07_repair_report_versions v
      JOIN br07_repair_reports rr ON rr.id = v.report_id JOIN service_jobs j ON j.id = rr.job_id WHERE v.id = eid;
    -- the engineer submitted it; the alert is the test reminder for that engineer (shown even though they are the actor)
    PERFORM ntf_alert(co, v_emp, NULL, 'TEST_DUE', 'Test due', v_txt, 'service_jobs', v_job, '/jobs/' || v_job || '/repair/test', k);
  WHEN 'BR07_TECHNICAL_HANDOFF' THEN
    SELECT h.job_id, j.job_number INTO v_job, v_txt FROM br07_technical_handoffs h JOIN service_jobs j ON j.id = h.job_id WHERE h.id = eid;
    PERFORM ntf_alert_role(co, 'PURCHASE', act, 'DISPATCH_RELEASE_DUE', 'Dispatch release due', v_txt, 'service_jobs', v_job,
                           '/p/jobs/' || v_job || '/repair-test', k);
  WHEN 'BR07_DISPATCH_RELEASED' THEN
    SELECT d.job_id, j.job_number INTO v_job, v_txt FROM br07_dispatch_releases d JOIN service_jobs j ON j.id = d.job_id WHERE d.id = eid;
    PERFORM ntf_alert_role(co, 'PURCHASE', act, 'READY_TO_DISPATCH', 'Ready to dispatch', v_txt, 'service_jobs', v_job,
                           '/p/dispatch', k);
  WHEN 'BR08_DISPATCHED_DC_ISSUED' THEN
    PERFORM ntf_alert_role(co, 'FINANCE', act, 'INVOICE_TO_RAISE', 'Repair invoice to raise',
      (SELECT string_agg(j.job_number, ', ' ORDER BY j.job_number) FROM br08_dispatch_batch_jobs bj
         JOIN service_jobs j ON j.id = bj.job_id WHERE bj.batch_id = eid),
      'br08_dispatch_batches', eid, '/f/repair-invoices', k);
  WHEN 'BR08_INVOICE_ISSUED', 'BR08_PRODUCT_SALES_INVOICE_ISSUED' THEN
    FOR r IN SELECT * FROM br08_invoices WHERE id = eid LOOP
      PERFORM ntf_queue_external(co, 'INVOICE_RAISED', 'CUSTOMER', r.customer_id, r.customer_name, 'br08_invoices', eid,
        jsonb_build_object('document_number', r.invoice_number, 'amount', fmt_money_paise(r.total_paise),
                           'due_date', to_char(r.due_date, 'DD Mon YYYY')), k);
    END LOOP;
  WHEN 'BR11_OUTWARD_DISPATCHED' THEN
    SELECT outward_number INTO v_txt FROM br11_outward_batches WHERE id = eid;
    PERFORM ntf_alert_role(co, 'FINANCE', act, 'INVOICE_TO_RAISE', 'Product invoice may be due', v_txt,
                           'br11_outward_batches', eid, '/f', k);
  WHEN 'BR11_DELIVERY_RECORDED' THEN
    SELECT o.id, o.sales_order_number, o.created_by_id, o.status INTO v_id, v_txt, v_emp, v_role
      FROM br11_delivery_evidence d JOIN br11_outward_lines ol ON ol.id = d.outward_line_id
      JOIN br11_sales_order_lines sl ON sl.id = ol.sales_order_line_id JOIN br11_sales_orders o ON o.id = sl.sales_order_id
     WHERE d.id = eid;
    IF v_role = 'PART_DELIVERED' THEN
      PERFORM ntf_alert(co, v_emp, act, 'ORDER_SHORT_DELIVERED', 'Order short-delivered', v_txt || ': balance still to deliver',
                        'br11_sales_orders', v_id, '/s/orders/' || v_id, k);
    END IF;
  WHEN 'BR09_CASE_REGISTERED' THEN
    SELECT case_number INTO v_txt FROM br09_support_cases WHERE id = eid;
    PERFORM ntf_alert_role(co, 'PURCHASE', act, 'SUPPORT_CASE', 'Support case to review', v_txt, 'br09_support_cases', eid,
                           '/p/support/' || eid, k);
  WHEN 'BR09_REFUND_REPLACEMENT_REVIEW' THEN
    FOR r IN SELECT q.id, c.case_number FROM br09_credit_note_requests q JOIN br09_support_cases c ON c.id = q.case_id
              WHERE q.case_id = eid AND q.request_status = 'REQUESTED' LOOP
      PERFORM ntf_alert_role(co, 'FINANCE', act, 'CREDIT_NOTE_PENDING', 'Credit note request pending', r.case_number,
                             'br09_support_cases', eid, '/f/support-credit-notes', 'CN_REQUEST:' || r.id);
    END LOOP;
  WHEN 'BR12_RETURN_REGISTERED' THEN
    SELECT customer_return_authority_role INTO v_role FROM company_policy_config WHERE company_id = co;
    IF v_role IS NOT NULL THEN
      PERFORM ntf_alert_role(co, v_role, act, 'RETURN_APPROVAL', 'Customer return awaiting decision', NULL, 'br12_return_cases', eid,
        CASE v_role WHEN 'PURCHASE' THEN '/p/returns/' || eid WHEN 'SALES' THEN '/s/returns/' || eid
                    WHEN 'FINANCE' THEN '/f/returns/' || eid ELSE NULL END, k);
    END IF;
  WHEN 'BR13_SUPPLIER_RETURN_REGISTERED' THEN
    SELECT supplier_return_authority_role INTO v_role FROM company_policy_config WHERE company_id = co;
    IF v_role IS NOT NULL THEN
      PERFORM ntf_alert_role(co, v_role, act, 'SUPPLIER_RETURN_APPROVAL', 'Supplier return awaiting decision', NULL, 'br13_cases', eid,
        CASE v_role WHEN 'PURCHASE' THEN '/p/returns/supplier/' || eid ELSE NULL END, k);
    END IF;
  WHEN 'BR10_GRANT_CREATED' THEN
    -- report access that needs a FINANCIAL / CROSS_COMPANY approval goes to the configured authoriser role
    FOR r IN SELECT a.approver_role_code FROM br10_report_grants g
               JOIN br10_authority_config a ON a.company_id = COALESCE(g.target_company_id, g.company_id)
                AND a.authority_kind IN (SELECT unnest(g.required_approvals) || '_GRANT')
              WHERE g.id = eid AND a.approver_role_code IS NOT NULL LOOP
      PERFORM ntf_alert_role(co, r.approver_role_code, act, 'APPROVAL_REQUIRED', 'Report access awaiting your approval', NULL,
                             'br10_report_grants', eid, CASE r.approver_role_code WHEN 'MANAGEMENT' THEN '/mg/approvals' ELSE NULL END, k);
    END LOOP;
  ELSE NULL;
  END CASE;
  RETURN NULL;
EXCEPTION WHEN OTHERS THEN
  RAISE WARNING 'notification for % % skipped: %', NEW.action, NEW.entity_id, SQLERRM;
  RETURN NULL;
END $$;
CREATE TRIGGER trg_ntf_on_audit AFTER INSERT ON activity_audit_log FOR EACH ROW EXECUTE FUNCTION ntf_on_audit();

-- ---------------------------------------------------------------- reminders (scheduler)

-- Raises the periodic reminders for one company; returns how many alerts / outbox rows it added. Safe to run often:
-- every reminder has a dedupe key per period, so a run inside the same period adds nothing.
CREATE OR REPLACE FUNCTION ntf_run_reminders(p_company uuid)
RETURNS integer LANGUAGE plpgsql AS $$
DECLARE
  cfg record; r record; n integer := 0; before_n bigint; before_o bigint; today date;
  tz text := COALESCE((SELECT timezone FROM working_calendars WHERE company_id = p_company AND is_active LIMIT 1), 'Asia/Kolkata');
BEGIN
  SELECT * INTO cfg FROM company_policy_config WHERE company_id = p_company;
  IF NOT FOUND THEN RETURN 0; END IF;
  today := (now() AT TIME ZONE tz)::date;
  SELECT count(*) INTO before_n FROM user_notifications WHERE company_id = p_company;
  SELECT count(*) INTO before_o FROM notification_outbox WHERE company_id = p_company;

  -- PO released but not acknowledged by the supplier after po_followup_days (repeat every period)
  FOR r IN SELECT po.id, po.po_number, po.supplier_id, po.supplier_name_snapshot,
                  ((today - (po.released_at AT TIME ZONE tz)::date) / cfg.po_followup_days) AS period
             FROM br06_supplier_purchase_orders po
            WHERE po.company_id = p_company AND po.po_status = 'RELEASED'
              AND (po.released_at AT TIME ZONE tz)::date + cfg.po_followup_days <= today LOOP
    PERFORM ntf_alert_role(p_company, 'PURCHASE', NULL, 'PO_FOLLOWUP', 'PO not acknowledged by the supplier',
      r.po_number || ' · ' || r.supplier_name_snapshot, 'br06_supplier_purchase_orders', r.id, '/p/orders/' || r.id,
      'PO_FOLLOWUP:' || r.id || ':' || r.period);
    PERFORM ntf_queue_external(p_company, 'PO_FOLLOWUP', 'SUPPLIER', r.supplier_id, r.supplier_name_snapshot,
      'br06_supplier_purchase_orders', r.id, jsonb_build_object('document_number', r.po_number), 'PO_FOLLOWUP:' || r.id || ':' || r.period);
  END LOOP;

  -- Supplier GRN pending: PO acknowledged / shipped grn_followup_days ago and nothing received yet
  FOR r IN SELECT po.id, po.po_number, po.supplier_name_snapshot,
                  ((today - (a.acknowledged_at AT TIME ZONE tz)::date) / cfg.grn_followup_days) AS period
             FROM br06_supplier_purchase_orders po
             JOIN LATERAL (SELECT acknowledged_at FROM br06_po_acknowledgements WHERE po_id = po.id
                            ORDER BY acknowledged_at DESC LIMIT 1) a ON true
            WHERE po.company_id = p_company AND po.po_status IN ('ACKNOWLEDGED', 'SHIPPED')
              AND (a.acknowledged_at AT TIME ZONE tz)::date + cfg.grn_followup_days <= today
              AND NOT EXISTS (SELECT 1 FROM br06_grns g WHERE g.po_id = po.id) LOOP
    PERFORM ntf_alert_role(p_company, 'PURCHASE', NULL, 'GRN_PENDING', 'Supplier delivery pending (no GRN yet)',
      r.po_number || ' · ' || r.supplier_name_snapshot, 'br06_supplier_purchase_orders', r.id, '/p/orders/' || r.id,
      'GRN_PENDING:' || r.id || ':' || r.period);
    PERFORM ntf_alert_role(p_company, 'STORES_QUALITY', NULL, 'GRN_PENDING', 'Goods expected: no GRN yet',
      r.po_number || ' · ' || r.supplier_name_snapshot, 'br06_supplier_purchase_orders', r.id, '/st/receive/' || r.id,
      'GRN_PENDING:' || r.id || ':' || r.period);
  END LOOP;

  -- GRN received but not posted (QC) after grn_followup_days
  FOR r IN SELECT g.id, g.grn_number FROM br06_grns g
            WHERE g.company_id = p_company AND (g.received_at AT TIME ZONE tz)::date + cfg.grn_followup_days <= today
              AND EXISTS (SELECT 1 FROM br06_grn_lines l WHERE l.grn_id = g.id AND l.posted_at IS NULL) LOOP
    PERFORM ntf_alert_role(p_company, 'STORES_QUALITY', NULL, 'QC_PENDING', 'GRN still not posted', r.grn_number,
      'br06_grns', r.id, '/st/grns/' || r.id, 'QC_OVERDUE:' || r.id);
  END LOOP;

  -- Payment: due within payment_reminder_days (Finance heads-up), and overdue by payment_reminder_days (+ customer reminder)
  FOR r IN SELECT i.*, i.total_paise - i.amount_paid_paise AS balance FROM br08_invoices i
            WHERE i.company_id = p_company AND i.invoice_status IN ('ISSUED', 'PARTIALLY_PAID')
              AND i.total_paise > i.amount_paid_paise LOOP
    IF r.due_date >= today AND r.due_date <= today + cfg.payment_reminder_days THEN
      PERFORM ntf_alert_role(p_company, 'FINANCE', NULL, 'PAYMENT_DUE', 'Payment due soon',
        r.invoice_number || ' · ' || r.customer_name || ' · ' || fmt_money_paise(r.balance) || ' due ' || to_char(r.due_date, 'DD Mon'),
        'br08_invoices', r.id, '/f/repair-invoices/' || r.id, 'PAYMENT_DUE:' || r.id);
    ELSIF r.due_date + cfg.payment_reminder_days <= today THEN
      PERFORM ntf_alert_role(p_company, 'FINANCE', NULL, 'PAYMENT_OVERDUE', 'Payment overdue',
        r.invoice_number || ' · ' || r.customer_name || ' · ' || fmt_money_paise(r.balance) || ' since ' || to_char(r.due_date, 'DD Mon'),
        'br08_invoices', r.id, '/f/repair-invoices/' || r.id,
        'PAYMENT_OVERDUE:' || r.id || ':' || ((today - r.due_date) / cfg.payment_reminder_days));
      PERFORM ntf_queue_external(p_company, 'PAYMENT_REMINDER', 'CUSTOMER', r.customer_id, r.customer_name, 'br08_invoices', r.id,
        jsonb_build_object('document_number', r.invoice_number, 'amount', fmt_money_paise(r.balance),
                           'due_date', to_char(r.due_date, 'DD Mon YYYY')),
        'PAYMENT_REMINDER:' || r.id || ':' || ((today - r.due_date) / cfg.payment_reminder_days));
    END IF;
  END LOOP;

  SELECT (SELECT count(*) FROM user_notifications WHERE company_id = p_company) - before_n
       + (SELECT count(*) FROM notification_outbox WHERE company_id = p_company) - before_o INTO n;
  RETURN n;
END $$;
