-- 049 · Purchase is told about a new product-sales enquiry (14 Dec 2026).
-- Re-creates ntf_on_audit from 048 with ONE change: BR11_ENQUIRY_REGISTERED also alerts the PURCHASE role
-- ("New enquiry to quote", "<SE number> · <customer>", link /p/supply/quotes). The Sales owner alert is unchanged.
-- Errors are still caught by the function's EXCEPTION block, so an alert can never break the enquiry write. No table change.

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
