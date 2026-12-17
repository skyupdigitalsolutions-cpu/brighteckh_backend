-- 050 · Invoice reminders match the Finance screens (17 Dec 2026).
-- Problems fixed: the product reminder named only the outward (SOUT-...) while Product invoices lists orders (SO-...), had
-- no customer, linked to the tab root, and was never cleared once invoiced; the repair reminder listed job numbers only.
-- * user_notifications.resolved_at / resolved_reason (additive): a task alert that no longer needs action is marked done
--   (and read) instead of lingering. Only the two invoice tasks use it today.
-- * br11_order_invoice_pending(order): THE rule for "this order can be invoiced now" = an un-cancelled line with
--   br11_line_invoiceable_qty - br11_line_invoiced_qty > 0 on a VERIFIED / PART_DELIVERED / DELIVERED order, with a usable
--   invoice trigger and an active PRODUCT_SALE GST rate. Same arithmetic as the Product invoices queue (READY / BLOCKED rows)
--   and the /f nav badge (which now calls it).
-- * br08_batch_invoice_pending(batch): a DISPATCHED batch with a job not CLOSED / CANCELLED and not on a live invoice (the
--   Repair invoices queue + the /f/repair-invoices badge rule).
-- * One task alert per ORDER ("Product invoice due", "<customer> · order SO-… (outward SOUT-…)", link = that order's invoice
--   preview) and per dispatch BATCH ("Repair invoice to raise", "<customer> · DC <no.> · <jobs>", link = that batch's invoice
--   preview), kept in sync by ntf_sync_order_invoice_due / ntf_sync_batch_invoice_due: created while pending, resolved
--   (link moved to the issued invoice) once invoiced / no longer pending, re-opened if a cancelling credit note makes it
--   pending again. A newer trigger outward on a still-pending order resurfaces the same alert as unread.
-- * Fired from a separate trigger (ntf_on_audit_invoice_due) on the actions that change pending-ness, and swept by
--   ntf_reconcile_invoice_due(company) from the notification scheduler, so nothing drifts from the screens.
-- * ntf_on_audit re-created from 049 WITHOUT its two invoice branches (now owned by the functions above).
-- * Backfill: legacy outward-level "Product invoice may be due" alerts are resolved ("Replaced by the order reminder");
--   legacy repair alerts are converted in place (read state kept); then every company is reconciled.

ALTER TABLE user_notifications ADD COLUMN resolved_at timestamptz, ADD COLUMN resolved_reason text;
CREATE INDEX idx_user_notifications_entity_open ON user_notifications(entity_table, entity_id) WHERE resolved_at IS NULL;

CREATE OR REPLACE FUNCTION br11_order_invoice_pending(p_order uuid)
RETURNS boolean LANGUAGE plpgsql STABLE AS $$
DECLARE o br11_sales_orders%ROWTYPE; v_trigger text;
BEGIN
  SELECT * INTO o FROM br11_sales_orders WHERE id = p_order;
  IF NOT FOUND OR o.status NOT IN ('VERIFIED', 'PART_DELIVERED', 'DELIVERED') THEN RETURN false; END IF;
  SELECT invoice_trigger INTO v_trigger FROM br11_company_policies WHERE company_id = o.company_id;
  IF v_trigger IS NULL OR v_trigger NOT IN ('ADVANCE', 'DISPATCH', 'DELIVERY') THEN RETURN false; END IF;
  IF NOT EXISTS (SELECT 1 FROM br08_gst_rate_config r WHERE r.is_active AND r.quote_line_type = 'PRODUCT_SALE') THEN RETURN false; END IF;
  RETURN EXISTS (SELECT 1 FROM br11_sales_order_lines l
                  WHERE l.sales_order_id = p_order AND l.line_status <> 'CANCELLED'
                    AND br11_line_invoiceable_qty(l.id) - br11_line_invoiced_qty(l.id) > 0);
END $$;

CREATE OR REPLACE FUNCTION br08_batch_invoice_pending(p_batch uuid)
RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT EXISTS (SELECT 1 FROM br08_dispatch_batches b JOIN br08_dispatch_batch_jobs bj ON bj.batch_id = b.id
                   JOIN service_jobs j ON j.id = bj.job_id
                  WHERE b.id = p_batch AND b.batch_status = 'DISPATCHED' AND j.status NOT IN ('CLOSED', 'CANCELLED')
                    AND NOT EXISTS (SELECT 1 FROM br08_invoice_jobs ij WHERE ij.job_id = bj.job_id AND ij.is_live))
$$;

-- Keep ONE task alert per (employee, entity) for a role: refresh the text / link in place, re-open it if it was resolved,
-- move an open alert of an earlier trigger event to the new key (unread again), add it for new role members.
CREATE OR REPLACE FUNCTION ntf_upsert_task(p_company uuid, p_role text, p_type text, p_title text, p_body text,
                                           p_table text, p_entity uuid, p_link text, p_key text)
RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  UPDATE user_notifications
     SET title = p_title, body = p_body, link = p_link,
         read_at = CASE WHEN resolved_at IS NOT NULL THEN NULL ELSE read_at END,
         created_at = CASE WHEN resolved_at IS NOT NULL THEN now() ELSE created_at END,
         resolved_at = NULL, resolved_reason = NULL
   WHERE company_id = p_company AND dedupe_key = p_key
     AND (resolved_at IS NOT NULL OR title IS DISTINCT FROM p_title OR body IS DISTINCT FROM p_body OR link IS DISTINCT FROM p_link);
  UPDATE user_notifications n
     SET dedupe_key = p_key, title = p_title, body = p_body, link = p_link, created_at = now(), read_at = NULL
   WHERE n.company_id = p_company AND n.entity_table = p_table AND n.entity_id = p_entity AND n.notif_type = p_type
     AND n.resolved_at IS NULL AND n.dedupe_key <> p_key
     AND NOT EXISTS (SELECT 1 FROM user_notifications x WHERE x.employee_id = n.employee_id AND x.dedupe_key = p_key);
  UPDATE user_notifications
     SET resolved_at = now(), resolved_reason = 'Superseded', read_at = COALESCE(read_at, now())
   WHERE company_id = p_company AND entity_table = p_table AND entity_id = p_entity AND notif_type = p_type
     AND resolved_at IS NULL AND dedupe_key <> p_key;
  INSERT INTO user_notifications(company_id, employee_id, notif_type, title, body, entity_table, entity_id, link, dedupe_key)
  SELECT p_company, e.id, p_type, p_title, p_body, p_table, p_entity, p_link, p_key
    FROM employees e WHERE e.company_id = p_company AND e.role_code = p_role AND e.is_active
  ON CONFLICT (employee_id, dedupe_key) DO NOTHING;
END $$;

CREATE OR REPLACE FUNCTION ntf_resolve_task(p_table text, p_entity uuid, p_type text, p_reason text, p_link text)
RETURNS void LANGUAGE sql AS $$
  UPDATE user_notifications
     SET resolved_at = now(), resolved_reason = p_reason, read_at = COALESCE(read_at, now()), link = COALESCE(p_link, link)
   WHERE entity_table = p_table AND entity_id = p_entity AND notif_type = p_type AND resolved_at IS NULL
$$;

CREATE OR REPLACE FUNCTION ntf_sync_order_invoice_due(p_order uuid)
RETURNS void LANGUAGE plpgsql AS $$
DECLARE o record; v_trigger text; v_out record; v_inv uuid;
BEGIN
  SELECT so.id, so.company_id, so.sales_order_number, c.customer_name INTO o
    FROM br11_sales_orders so JOIN customers c ON c.id = so.customer_id WHERE so.id = p_order;
  IF NOT FOUND THEN RETURN; END IF;
  IF br11_order_invoice_pending(p_order) THEN
    SELECT invoice_trigger INTO v_trigger FROM br11_company_policies WHERE company_id = o.company_id;
    -- the outward whose dispatch (DISPATCH) / delivery (DELIVERY) made the order invoiceable: the newest one
    SELECT b.id, b.outward_number INTO v_out
      FROM br11_outward_batches b
      JOIN br11_outward_lines ol ON ol.outward_batch_id = b.id
      JOIN br11_sales_order_lines sl ON sl.id = ol.sales_order_line_id
      LEFT JOIN br11_delivery_evidence de ON de.outward_line_id = ol.id AND de.delivery_status = 'DELIVERED'
     WHERE sl.sales_order_id = p_order AND v_trigger IN ('DISPATCH', 'DELIVERY') AND b.status <> 'CANCELLED'
       AND b.dispatched_at IS NOT NULL AND (v_trigger = 'DISPATCH' OR de.id IS NOT NULL)
     ORDER BY CASE WHEN v_trigger = 'DELIVERY' THEN de.delivered_at ELSE b.dispatched_at END DESC NULLS LAST
     LIMIT 1;
    PERFORM ntf_upsert_task(o.company_id, 'FINANCE', 'INVOICE_TO_RAISE', 'Product invoice due',
      o.customer_name || ' · order ' || o.sales_order_number
        || CASE WHEN v_out.outward_number IS NOT NULL THEN ' (outward ' || v_out.outward_number || ')'
                WHEN v_trigger = 'ADVANCE' THEN ' (advance confirmed)' ELSE '' END,
      'br11_sales_orders', p_order, '/f/invoices/preview/' || p_order,
      'PRODUCT_INVOICE_DUE:' || p_order || ':' || COALESCE(v_out.id::text, v_trigger));
  ELSE
    SELECT i.id INTO v_inv FROM br08_sales_invoice_sources si JOIN br08_invoices i ON i.id = si.invoice_id
     WHERE si.sales_order_id = p_order AND i.invoice_status <> 'CANCELLED' ORDER BY i.issued_at DESC LIMIT 1;
    PERFORM ntf_resolve_task('br11_sales_orders', p_order, 'INVOICE_TO_RAISE',
      CASE WHEN v_inv IS NOT NULL THEN 'Invoiced' ELSE 'No longer pending' END,
      CASE WHEN v_inv IS NOT NULL THEN '/f/invoices/' || v_inv END);
  END IF;
END $$;

CREATE OR REPLACE FUNCTION ntf_sync_batch_invoice_due(p_batch uuid)
RETURNS void LANGUAGE plpgsql AS $$
DECLARE b record; v_jobs text; v_inv uuid;
BEGIN
  SELECT db.id, db.company_id, c.customer_name, dc.challan_number INTO b
    FROM br08_dispatch_batches db JOIN customers c ON c.id = db.customer_id
    LEFT JOIN br08_delivery_challans dc ON dc.batch_id = db.id WHERE db.id = p_batch;
  IF NOT FOUND THEN RETURN; END IF;
  IF br08_batch_invoice_pending(p_batch) THEN
    SELECT string_agg(j.job_number, ', ' ORDER BY j.job_number) INTO v_jobs
      FROM br08_dispatch_batch_jobs bj JOIN service_jobs j ON j.id = bj.job_id
     WHERE bj.batch_id = p_batch AND j.status NOT IN ('CLOSED', 'CANCELLED')
       AND NOT EXISTS (SELECT 1 FROM br08_invoice_jobs ij WHERE ij.job_id = bj.job_id AND ij.is_live);
    PERFORM ntf_upsert_task(b.company_id, 'FINANCE', 'INVOICE_TO_RAISE', 'Repair invoice to raise',
      b.customer_name || COALESCE(' · DC ' || b.challan_number, '') || ' · ' || v_jobs,
      'br08_dispatch_batches', p_batch, '/f/repair-invoices/new/' || p_batch, 'REPAIR_INVOICE_DUE:' || p_batch);
  ELSE
    SELECT ij.invoice_id INTO v_inv FROM br08_invoice_jobs ij
     WHERE ij.dispatch_batch_id = p_batch AND ij.is_live LIMIT 1;
    PERFORM ntf_resolve_task('br08_dispatch_batches', p_batch, 'INVOICE_TO_RAISE',
      CASE WHEN v_inv IS NOT NULL THEN 'Invoiced' ELSE 'No longer pending' END,
      CASE WHEN v_inv IS NOT NULL THEN '/f/repair-invoices/' || v_inv END);
  END IF;
END $$;

-- Event side: every action that can change whether an order / batch is pending.
CREATE OR REPLACE FUNCTION ntf_on_audit_invoice_due()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE eid uuid := NEW.entity_id; v uuid;
BEGIN
  CASE NEW.action
  WHEN 'BR11_OUTWARD_DISPATCHED' THEN
    FOR v IN SELECT DISTINCT sl.sales_order_id FROM br11_outward_lines ol
               JOIN br11_sales_order_lines sl ON sl.id = ol.sales_order_line_id WHERE ol.outward_batch_id = eid LOOP
      PERFORM ntf_sync_order_invoice_due(v);
    END LOOP;
  WHEN 'BR11_DELIVERY_RECORDED' THEN
    PERFORM ntf_sync_order_invoice_due((SELECT sl.sales_order_id FROM br11_delivery_evidence d
      JOIN br11_outward_lines ol ON ol.id = d.outward_line_id JOIN br11_sales_order_lines sl ON sl.id = ol.sales_order_line_id
     WHERE d.id = eid));
  WHEN 'BR11_ADVANCE_CONFIRMED' THEN
    PERFORM ntf_sync_order_invoice_due((SELECT sales_order_id FROM br11_order_payment_conditions WHERE id = eid));
  WHEN 'BR11_LINE_SHORT_CLOSED' THEN
    PERFORM ntf_sync_order_invoice_due((SELECT sales_order_id FROM br11_sales_order_lines WHERE id = eid));
  WHEN 'BR11_ORDER_CLOSED' THEN
    PERFORM ntf_sync_order_invoice_due(eid);
  WHEN 'BR08_DISPATCHED_DC_ISSUED' THEN
    PERFORM ntf_sync_batch_invoice_due(eid);
  WHEN 'BR08_PRODUCT_SALES_INVOICE_ISSUED', 'BR08_INVOICE_ISSUED', 'BR08_CREDIT_NOTE_INVOICE_CANCELLED' THEN
    FOR v IN SELECT sales_order_id FROM br08_sales_invoice_sources WHERE invoice_id = eid LOOP
      PERFORM ntf_sync_order_invoice_due(v);
    END LOOP;
    FOR v IN SELECT DISTINCT dispatch_batch_id FROM br08_invoice_jobs WHERE invoice_id = eid LOOP
      PERFORM ntf_sync_batch_invoice_due(v);
    END LOOP;
  WHEN 'BR08_JOB_WAIVED_NO_CHARGE', 'BR02_JOB_CANCELLED' THEN
    FOR v IN SELECT batch_id FROM br08_dispatch_batch_jobs WHERE job_id = eid LOOP
      PERFORM ntf_sync_batch_invoice_due(v);
    END LOOP;
  ELSE NULL;
  END CASE;
  RETURN NULL;
EXCEPTION WHEN OTHERS THEN
  RAISE WARNING 'invoice reminder for % % skipped: %', NEW.action, NEW.entity_id, SQLERRM;
  RETURN NULL;
END $$;

CREATE TRIGGER trg_ntf_on_audit_invoice_due AFTER INSERT ON activity_audit_log FOR EACH ROW
  WHEN (NEW.action IN ('BR11_OUTWARD_DISPATCHED', 'BR11_DELIVERY_RECORDED', 'BR11_ADVANCE_CONFIRMED', 'BR11_LINE_SHORT_CLOSED',
                       'BR11_ORDER_CLOSED', 'BR08_DISPATCHED_DC_ISSUED', 'BR08_PRODUCT_SALES_INVOICE_ISSUED', 'BR08_INVOICE_ISSUED',
                       'BR08_CREDIT_NOTE_INVOICE_CANCELLED', 'BR08_JOB_WAIVED_NO_CHARGE', 'BR02_JOB_CANCELLED'))
  EXECUTE FUNCTION ntf_on_audit_invoice_due();

-- Sweep side (scheduler + this migration): every order / batch that is pending or still has an open task alert.
CREATE OR REPLACE FUNCTION ntf_reconcile_invoice_due(p_company uuid)
RETURNS integer LANGUAGE plpgsql AS $$
DECLARE v uuid; n integer := 0;
BEGIN
  FOR v IN SELECT o.id FROM br11_sales_orders o
            WHERE o.company_id = p_company AND o.status IN ('VERIFIED', 'PART_DELIVERED', 'DELIVERED')
           UNION
           SELECT entity_id FROM user_notifications
            WHERE company_id = p_company AND entity_table = 'br11_sales_orders' AND notif_type = 'INVOICE_TO_RAISE'
              AND resolved_at IS NULL LOOP
    PERFORM ntf_sync_order_invoice_due(v); n := n + 1;
  END LOOP;
  FOR v IN SELECT b.id FROM br08_dispatch_batches b WHERE b.company_id = p_company AND b.batch_status = 'DISPATCHED'
              AND br08_batch_invoice_pending(b.id)
           UNION
           SELECT entity_id FROM user_notifications
            WHERE company_id = p_company AND entity_table = 'br08_dispatch_batches' AND notif_type = 'INVOICE_TO_RAISE'
              AND resolved_at IS NULL LOOP
    PERFORM ntf_sync_batch_invoice_due(v); n := n + 1;
  END LOOP;
  RETURN n;
END $$;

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
    SELECT ir.job_id, j.job_number INTO v_job, v_txt FROM br03_inspection_report_versions v
      JOIN br03_inspection_reports ir ON ir.id = v.report_id JOIN service_jobs j ON j.id = ir.job_id WHERE v.id = eid;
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
    SELECT e.sales_owner_id, e.enquiry_number, c.customer_name INTO v_emp, v_txt, v_name
      FROM br11_sales_enquiries e LEFT JOIN customers c ON c.id = e.customer_id WHERE e.id = eid;
    PERFORM ntf_alert(co, v_emp, act, 'ENQUIRY_ASSIGNED', 'Enquiry assigned to you', v_txt, 'br11_sales_enquiries', eid,
                      '/s/enquiries/' || eid, k);
    -- 049: Purchase prices the quotation next -> every active Purchase user (the raiser is never Purchase).
    PERFORM ntf_alert_role(co, 'PURCHASE', act, 'ENQUIRY_TO_QUOTE', 'New enquiry to quote',
                           v_txt || COALESCE(' · ' || v_name, ''), 'br11_sales_enquiries', eid, '/p/supply/quotes', k || ':PURCHASE');
  WHEN 'BR11_QUOTE_ISSUED' THEN
    -- 048: a product quote issued by Purchase goes to the Sales owner of its enquiry (the person who took the enquiry).
    SELECT e.sales_owner_id, q.id, q.quote_number INTO v_emp, v_id, v_txt
      FROM br11_quote_revisions rv JOIN br11_sale_quotations q ON q.id = rv.quote_id
      JOIN br11_sales_enquiries e ON e.id = q.enquiry_id WHERE rv.id = eid;
    PERFORM ntf_alert(co, v_emp, act, 'QUOTE_TO_SEND', 'Product quote ready to send', v_txt, 'br11_sale_quotations', v_id,
                      '/s/product-quotes/' || v_id, k);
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
  -- BR08_DISPATCHED_DC_ISSUED: the repair 'invoice to raise' task is kept by ntf_on_audit_invoice_due (050)
  WHEN 'BR08_INVOICE_ISSUED', 'BR08_PRODUCT_SALES_INVOICE_ISSUED' THEN
    FOR r IN SELECT * FROM br08_invoices WHERE id = eid LOOP
      PERFORM ntf_queue_external(co, 'INVOICE_RAISED', 'CUSTOMER', r.customer_id, r.customer_name, 'br08_invoices', eid,
        jsonb_build_object('document_number', r.invoice_number, 'amount', fmt_money_paise(r.total_paise),
                           'due_date', to_char(r.due_date, 'DD Mon YYYY')), k);
    END LOOP;
  -- BR11_OUTWARD_DISPATCHED: the product 'invoice due' task is kept by ntf_on_audit_invoice_due (050)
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
                           '/p/warranty/' || eid, k);
  WHEN 'BR09_REFUND_REPLACEMENT_REVIEW' THEN
    FOR r IN SELECT q.id, c.case_number FROM br09_credit_note_requests q JOIN br09_support_cases c ON c.id = q.case_id
              WHERE q.case_id = eid AND q.request_status = 'REQUESTED' LOOP
      PERFORM ntf_alert_role(co, 'FINANCE', act, 'CREDIT_NOTE_PENDING', 'Credit note request pending', r.case_number,
                             'br09_support_cases', eid, '/f/warranty/credit-requests', 'CN_REQUEST:' || r.id);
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

-- ---------------------------------------------------------------- backfill
UPDATE user_notifications SET dedupe_key = 'REPAIR_INVOICE_DUE:' || entity_id
 WHERE entity_table = 'br08_dispatch_batches' AND notif_type = 'INVOICE_TO_RAISE' AND dedupe_key NOT LIKE 'REPAIR_INVOICE_DUE:%';

CREATE TEMP TABLE ntf050_legacy ON COMMIT DROP AS
  SELECT n.employee_id, sl.sales_order_id, bool_or(n.read_at IS NOT NULL) AS was_read
    FROM user_notifications n
    JOIN br11_outward_lines ol ON ol.outward_batch_id = n.entity_id
    JOIN br11_sales_order_lines sl ON sl.id = ol.sales_order_line_id
   WHERE n.entity_table = 'br11_outward_batches' AND n.notif_type = 'INVOICE_TO_RAISE'
   GROUP BY n.employee_id, sl.sales_order_id;

UPDATE user_notifications
   SET resolved_at = now(), resolved_reason = 'Replaced by the order reminder', read_at = COALESCE(read_at, now())
 WHERE entity_table = 'br11_outward_batches' AND notif_type = 'INVOICE_TO_RAISE' AND resolved_at IS NULL;

SELECT ntf_reconcile_invoice_due(id) FROM legal_entities;

-- an order reminder created by the backfill stays read if the employee had already read the outward reminder it replaces
UPDATE user_notifications n SET read_at = now()
  FROM ntf050_legacy l
 WHERE n.employee_id = l.employee_id AND n.entity_table = 'br11_sales_orders' AND n.entity_id = l.sales_order_id
   AND n.notif_type = 'INVOICE_TO_RAISE' AND n.read_at IS NULL AND l.was_read;
