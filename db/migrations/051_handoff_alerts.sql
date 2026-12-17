-- 051 · Every handoff alerts the next role, deep-links to the exact record, and clears itself (17 Dec 2026).
-- * ntf_task_pending(type, entity_table, entity_id, employee) = THE "is this still waiting" rule per alert type (NULL = an
--   informational alert, never auto-resolved). The bell (alerts), the nav badges (nav-counts.service.ts calls it for every
--   count) and the resolver all use it, so a badge never counts what the bell says is done and vice versa.
-- * ntf_task(...) inserts a task alert only while it is pending (role-wide or for one employee).
-- * ntf_resolve_stale(company, employee): open task alerts whose work is done are marked resolved + read. Run by the API
--   before it answers the bell / nav counts, and by the notification scheduler.
-- * ntf_on_audit re-created from 050 with every Service / Sales & Supply / Returns / Warranty handoff (labels = record number
--   + customer / supplier; links = the exact page). The invoice-to-raise task stays in 050's functions.
-- * ntf_on_br05_audit: BR-05 writes its own audit table (br05_audit_events); customer responses alert Purchase from there.
-- Errors are still swallowed (an alert can never break a business write). No table change.

-- ---------------------------------------------------------------- labels
CREATE OR REPLACE FUNCTION ntf_job_label(p_job uuid) RETURNS text LANGUAGE sql STABLE AS $$
  SELECT j.job_number || COALESCE(' · ' || c.customer_name, '')
    FROM service_jobs j LEFT JOIN inward_receipts ir ON ir.id = j.inward_id LEFT JOIN customers c ON c.id = ir.customer_id
   WHERE j.id = p_job
$$;

CREATE OR REPLACE FUNCTION ntf_po_label(p_po uuid) RETURNS text LANGUAGE sql STABLE AS $$
  SELECT p.po_number || ' · ' || p.supplier_name_snapshot || COALESCE(' · ' || j.job_number, '') || COALESCE(' · ' || so.sales_order_number, '')
    FROM br06_supplier_purchase_orders p LEFT JOIN service_jobs j ON j.id = p.job_id
    LEFT JOIN br11_sales_orders so ON so.id = p.sales_order_id WHERE p.id = p_po
$$;

CREATE OR REPLACE FUNCTION ntf_so_label(p_so uuid) RETURNS text LANGUAGE sql STABLE AS $$
  SELECT COALESCE(o.sales_order_number, 'Draft order') || ' · ' || c.customer_name
    FROM br11_sales_orders o JOIN customers c ON c.id = o.customer_id WHERE o.id = p_so
$$;

CREATE OR REPLACE FUNCTION ntf_rma_label(p_case uuid) RETURNS text LANGUAGE sql STABLE AS $$
  SELECT COALESCE(rc.rma_number, 'Return request') || ' · ' || c.customer_name || COALESCE(' · ' || so.sales_order_number, '')
    FROM br12_return_cases rc JOIN customers c ON c.id = rc.customer_id LEFT JOIN br11_sales_orders so ON so.id = rc.sales_order_id
   WHERE rc.id = p_case
$$;

CREATE OR REPLACE FUNCTION ntf_srn_label(p_case uuid) RETURNS text LANGUAGE sql STABLE AS $$
  SELECT COALESCE(sc.case_number, 'Supplier return') || ' · ' || sc.supplier_name_snapshot || COALESCE(' · ' || p.po_number, '')
    FROM br13_cases sc LEFT JOIN br06_supplier_purchase_orders p ON p.id = sc.po_id WHERE sc.id = p_case
$$;

CREATE OR REPLACE FUNCTION ntf_asc_label(p_case uuid) RETURNS text LANGUAGE sql STABLE AS $$
  SELECT s.case_number || ' · ' || c.customer_name FROM br09_support_cases s JOIN customers c ON c.id = s.customer_id WHERE s.id = p_case
$$;

-- Admin's customer list is /a/masters (index tab); 044 pointed at /a/masters/customers, which has no route.
CREATE OR REPLACE FUNCTION ntf_customer_link(p_role text) RETURNS text LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE p_role WHEN 'PURCHASE' THEN '/p/stock/customers' WHEN 'SALES' THEN '/s/customers'
    WHEN 'FINANCE' THEN '/f/masters/customers' WHEN 'MANAGEMENT' THEN '/mg/masters/customers'
    WHEN 'SYSTEM_ADMIN' THEN '/a/masters' ELSE NULL END
$$;
UPDATE user_notifications SET link = '/a/masters' WHERE link = '/a/masters/customers';

-- Where each role opens a case of a given kind (NULL = that role has no such screen).
CREATE OR REPLACE FUNCTION ntf_case_link(p_role text, p_kind text, p_id uuid) RETURNS text LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE p_kind
    WHEN 'RETURN' THEN CASE p_role WHEN 'PURCHASE' THEN '/p/returns/' WHEN 'SALES' THEN '/s/returns/' WHEN 'FINANCE' THEN '/f/returns/' END
    WHEN 'WARRANTY' THEN CASE p_role WHEN 'PURCHASE' THEN '/p/warranty/' WHEN 'SALES' THEN '/s/warranty/' WHEN 'FINANCE' THEN '/f/warranty/' END
    WHEN 'SUPPLIER_RETURN' THEN CASE p_role WHEN 'PURCHASE' THEN '/p/returns/supplier/' WHEN 'FINANCE' THEN '/f/supplier-ap/returns/' END
  END || p_id
$$;

-- The configured BR-09 authority role (CLAIM_DECISION / GOODWILL_APPROVAL / REFUND_REPLACEMENT_REVIEW / REPLACEMENT_APPROVAL).
CREATE OR REPLACE FUNCTION ntf_br09_role(p_company uuid, p_kind text) RETURNS text LANGUAGE sql STABLE AS $$
  SELECT approver_role_code FROM br09_authority_config WHERE company_id = p_company AND decision_kind = p_kind
$$;

-- The person a "tell the customer" task belongs to: the registrant, or anyone of the role once the registrant is inactive.
CREATE OR REPLACE FUNCTION ntf_is_owner(p_owner uuid, p_employee uuid) RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT p_owner = p_employee OR NOT EXISTS (SELECT 1 FROM employees e WHERE e.id = p_owner AND e.is_active)
$$;

-- The role that does the work of a task alert type (configured approver roles are read from the company's config).
-- The nav badges count a task for the caller only when this is the caller's role.
CREATE OR REPLACE FUNCTION ntf_task_role(p_company uuid, p_type text, p_entity uuid) RETURNS text LANGUAGE sql STABLE AS $$
  SELECT CASE
    WHEN p_type IN ('JOB_TO_ASSIGN', 'INSPECTION_REVIEW', 'MATERIAL_REQUEST', 'MATERIAL_CHANGE_REQUEST', 'QUOTE_ACCEPTED', 'QUOTE_QUERY',
                    'PO_TO_RELEASE', 'PARTS_TO_ISSUE', 'PARTS_RETURN_TO_VERIFY', 'TEST_REVIEW', 'DISPATCH_RELEASE_DUE', 'READY_TO_DISPATCH',
                    'ENQUIRY_TO_QUOTE', 'ORDER_TO_VERIFY', 'ORDER_TO_FULFIL', 'ORDER_CHANGE_REQUEST', 'SUPPORT_CASE',
                    'RETURN_TO_RECEIVE', 'RETURN_DISPOSITION', 'SUPPLIER_RETURN_TO_SHIP', 'SUPPLIER_ACK_TO_RECORD',
                    'SUPPLIER_REMEDY_TO_RECORD', 'SUPPLIER_AP_TO_REQUEST', 'SUPPLIER_DISPUTE', 'SUPPLIER_RETURN_TO_CLOSE') THEN 'PURCHASE'
    WHEN p_type IN ('GOODS_TO_RECEIVE', 'QC_PENDING') THEN 'STORES_QUALITY'
    WHEN p_type IN ('PAYMENT_TO_COLLECT', 'ADVANCE_TO_CONFIRM', 'RETURN_CREDIT', 'RETURN_REFUND', 'CREDIT_NOTE_PENDING') THEN 'FINANCE'
    WHEN p_type IN ('JOB_ASSIGNED', 'INSPECTION_RETURNED', 'INSPECTION_ACCEPTED', 'PARTS_ISSUED', 'RETURN_TO_INSPECT', 'SUPPLIER_OPINION',
                    'WARRANTY_ASSESSMENT') THEN 'ENGINEER'
    WHEN p_type IN ('QUOTE_TO_SEND', 'RETURN_OUTCOME_TO_SEND', 'CASE_TO_ACKNOWLEDGE', 'RESOLUTION_TO_SEND') THEN 'SALES'
    WHEN p_type = 'CUSTOMER_APPROVAL' THEN (SELECT customer_approval_authority_role FROM company_policy_config WHERE company_id = p_company)
    WHEN p_type = 'RETURN_APPROVAL' THEN (SELECT customer_return_authority_role FROM company_policy_config WHERE company_id = p_company)
    WHEN p_type = 'CUSTODY_EXCEPTION_APPROVAL' THEN (SELECT cross_company_custody_authority_role FROM company_policy_config WHERE company_id = p_company)
    WHEN p_type = 'SUPPLIER_RETURN_APPROVAL' THEN (SELECT supplier_return_authority_role FROM company_policy_config WHERE company_id = p_company)
    WHEN p_type IN ('SUPPLIER_INVOICE_TO_REGISTER', 'SUPPLIER_AP_TO_POST') THEN (SELECT supplier_refund_authority_role FROM company_policy_config WHERE company_id = p_company)
    WHEN p_type = 'SUPPLIER_SETTLEMENT_APPROVAL' THEN (SELECT supplier_writeoff_authority_role FROM company_policy_config WHERE company_id = p_company)
    WHEN p_type = 'ADVANCE_REPLACEMENT_APPROVAL' THEN ntf_br09_role(p_company, 'REPLACEMENT_APPROVAL')
    WHEN p_type = 'CLAIM_TO_DECIDE' THEN ntf_br09_role(p_company, 'CLAIM_DECISION')
    WHEN p_type = 'GOODWILL_APPROVAL' THEN ntf_br09_role(p_company, 'GOODWILL_APPROVAL')
    WHEN p_type = 'REFUND_REPLACEMENT_REVIEW' THEN
      CASE WHEN (SELECT d.resolution FROM br09_claim_decisions d WHERE d.case_id = p_entity AND d.is_current) = 'REPLACEMENT'
           THEN COALESCE(ntf_br09_role(p_company, 'REPLACEMENT_APPROVAL'), ntf_br09_role(p_company, 'REFUND_REPLACEMENT_REVIEW'))
           ELSE ntf_br09_role(p_company, 'REFUND_REPLACEMENT_REVIEW') END
  END
$$;

-- ---------------------------------------------------------------- the pending rules
CREATE OR REPLACE FUNCTION ntf_task_pending(p_type text, p_table text, p_entity uuid, p_employee uuid)
RETURNS boolean LANGUAGE plpgsql STABLE AS $$
DECLARE v boolean; v_rev uuid; v_run uuid;
BEGIN
  CASE p_type
  -- ======================= Service / repair
  WHEN 'JOB_TO_ASSIGN' THEN
    v := EXISTS (SELECT 1 FROM service_jobs j WHERE j.id = p_entity AND j.status NOT IN ('CLOSED', 'CANCELLED', 'ON_HOLD')
                   AND NOT EXISTS (SELECT 1 FROM job_assignments a WHERE a.job_id = j.id AND a.is_current));
  WHEN 'JOB_ASSIGNED' THEN
    v := EXISTS (SELECT 1 FROM job_assignments a JOIN service_jobs j ON j.id = a.job_id
                  WHERE a.job_id = p_entity AND a.is_current AND a.engineer_id = p_employee AND a.response = 'PENDING'
                    AND j.status NOT IN ('CLOSED', 'CANCELLED'));
  WHEN 'INSPECTION_REVIEW' THEN
    v := EXISTS (SELECT 1 FROM br03_inspection_reports r WHERE r.job_id = p_entity AND r.status = 'SUBMITTED');
  WHEN 'INSPECTION_RETURNED' THEN
    v := EXISTS (SELECT 1 FROM br03_inspection_reports r JOIN service_jobs j ON j.id = r.job_id
                  JOIN job_assignments a ON a.job_id = r.job_id AND a.is_current AND a.engineer_id = r.engineer_id
                  WHERE r.job_id = p_entity AND r.engineer_id = p_employee AND r.status IN ('RETURNED', 'AMENDMENT_REQUIRED')
                    AND j.status NOT IN ('CLOSED', 'CANCELLED'));
  WHEN 'INSPECTION_ACCEPTED' THEN
    -- accepted as REPAIR_REQUIRED: the engineer's next step is the material request (or starting a labour-only repair)
    v := EXISTS (SELECT 1 FROM br03_inspection_reports r JOIN service_jobs j ON j.id = r.job_id
                  JOIN job_assignments a ON a.job_id = r.job_id AND a.is_current AND a.engineer_id = r.engineer_id
                  WHERE r.job_id = p_entity AND r.engineer_id = p_employee AND r.status = 'ACCEPTED'
                    AND r.latest_outcome = 'REPAIR_REQUIRED' AND j.status NOT IN ('CLOSED', 'CANCELLED', 'ON_HOLD')
                    AND NOT EXISTS (SELECT 1 FROM br03_material_requests m WHERE m.job_id = r.job_id AND m.status <> 'DRAFT')
                    AND NOT EXISTS (SELECT 1 FROM br07_repair_sessions s WHERE s.job_id = r.job_id));
  WHEN 'MATERIAL_REQUEST' THEN
    v := EXISTS (SELECT 1 FROM br03_material_requests m WHERE m.id = p_entity AND m.status IN ('SUBMITTED', 'CHANGE_REQUESTED'));
  WHEN 'MATERIAL_CHANGE_REQUEST' THEN
    v := EXISTS (SELECT 1 FROM br03_material_change_requests c WHERE c.material_request_id = p_entity AND c.review_status = 'PENDING');
  WHEN 'QUOTE_TO_SEND' THEN
    IF p_table = 'br04_customer_quotes' THEN
      v := (SELECT r.quote_status FROM br04_customer_quote_revisions r WHERE r.quote_id = p_entity
             ORDER BY r.revision_no DESC LIMIT 1) = 'RELEASED_TO_SALES';
    ELSE
      v := EXISTS (SELECT 1 FROM br11_quote_revisions r WHERE r.quote_id = p_entity AND r.revision_status = 'ISSUED'
                     AND r.revision_no = (SELECT max(r2.revision_no) FROM br11_quote_revisions r2 WHERE r2.quote_id = p_entity)
                     AND NOT EXISTS (SELECT 1 FROM br11_quote_dispatch_events d WHERE d.revision_id = r.id));
    END IF;
  WHEN 'QUOTE_ACCEPTED' THEN
    v := EXISTS (SELECT 1 FROM service_jobs j WHERE j.id = p_entity AND j.status NOT IN ('CLOSED', 'CANCELLED'))
     AND EXISTS (SELECT 1 FROM br05_customer_response_events e JOIN br05_quote_revision_refs f ON f.id = e.quote_revision_id
                  WHERE f.job_id = p_entity AND e.response_type IN ('ACCEPTED', 'PARTIAL_ACCEPTANCE'))
     AND NOT EXISTS (SELECT 1 FROM br05_job_authorisations a WHERE a.job_id = p_entity AND a.is_current
                       AND a.authorisation_status = 'AUTHORISED');
  WHEN 'QUOTE_QUERY' THEN
    SELECT r.id INTO v_rev FROM br04_customer_quote_revisions r WHERE r.quote_id = p_entity ORDER BY r.revision_no DESC LIMIT 1;
    v := (SELECT e.response_type FROM br05_customer_response_events e JOIN br05_quote_revision_refs f ON f.id = e.quote_revision_id
           WHERE f.source_br04_quote_id = v_rev ORDER BY e.responded_at DESC LIMIT 1) IN ('COUNTER_OFFER', 'TECHNICAL_QUERY');
  WHEN 'PO_TO_RELEASE' THEN
    v := EXISTS (SELECT 1 FROM br06_supplier_purchase_orders p WHERE p.id = p_entity AND p.po_status = 'DRAFT');
  WHEN 'PO_FOLLOWUP' THEN
    v := EXISTS (SELECT 1 FROM br06_supplier_purchase_orders p WHERE p.id = p_entity AND p.po_status = 'RELEASED');
  WHEN 'GOODS_TO_RECEIVE', 'GRN_PENDING' THEN
    v := EXISTS (SELECT 1 FROM br06_supplier_purchase_orders p WHERE p.id = p_entity AND p.po_status IN ('ACKNOWLEDGED', 'SHIPPED')
                   AND NOT EXISTS (SELECT 1 FROM br06_grns g WHERE g.po_id = p.id
                                     AND EXISTS (SELECT 1 FROM br06_grn_lines l WHERE l.grn_id = g.id AND l.posted_at IS NULL)));
  WHEN 'QC_PENDING' THEN
    v := EXISTS (SELECT 1 FROM br06_grn_lines l WHERE l.grn_id = p_entity AND l.posted_at IS NULL);
  WHEN 'PARTS_TO_ISSUE' THEN
    v := EXISTS (SELECT 1 FROM service_jobs j WHERE j.id = p_entity AND j.status NOT IN ('CLOSED', 'CANCELLED', 'ON_HOLD'))
     AND EXISTS (SELECT 1 FROM br05_material_reservations r WHERE r.job_id = p_entity AND r.reservation_status = 'COMMITTED'
                   AND NOT EXISTS (SELECT 1 FROM br07_material_issues i WHERE i.br05_material_reservation_id = r.id));
  WHEN 'PARTS_ISSUED' THEN
    v := EXISTS (SELECT 1 FROM br07_material_issues i WHERE i.job_id = p_entity AND i.issued_to_engineer_id = p_employee
                   AND i.posted_at IS NOT NULL AND i.acknowledged_at IS NULL);
  WHEN 'PARTS_RETURN_TO_VERIFY' THEN
    v := EXISTS (SELECT 1 FROM br07_material_returns m WHERE m.job_id = p_entity AND m.return_status = 'REQUESTED');
  WHEN 'TEST_REVIEW' THEN
    -- two or more failed cycles: every later FAIL needs a Purchase review before the next cycle (BR-07 open decision 2)
    SELECT t.id INTO v_run FROM br07_test_runs t WHERE t.job_id = p_entity AND t.result IS NOT NULL ORDER BY t.cycle_no DESC LIMIT 1;
    v := EXISTS (SELECT 1 FROM br07_test_runs t WHERE t.id = v_run AND t.result = 'FAIL')
     AND (SELECT count(*) FROM br07_test_runs t WHERE t.job_id = p_entity AND t.result = 'FAIL') >= 2
     AND NOT EXISTS (SELECT 1 FROM br07_test_failure_reviews v2 WHERE v2.reviewed_test_run_id = v_run)
     AND EXISTS (SELECT 1 FROM service_jobs j WHERE j.id = p_entity AND j.status NOT IN ('CLOSED', 'CANCELLED'));
  WHEN 'DISPATCH_RELEASE_DUE' THEN
    v := EXISTS (SELECT 1 FROM br07_technical_handoffs h JOIN service_jobs j ON j.id = h.job_id
                  WHERE h.job_id = p_entity AND j.status NOT IN ('CLOSED', 'CANCELLED'))
     AND NOT EXISTS (SELECT 1 FROM br07_dispatch_releases d WHERE d.job_id = p_entity);
  WHEN 'READY_TO_DISPATCH' THEN
    v := EXISTS (SELECT 1 FROM br07_dispatch_releases d JOIN service_jobs j ON j.id = d.job_id
                  WHERE d.job_id = p_entity AND j.status NOT IN ('CLOSED', 'CANCELLED'))
     AND NOT EXISTS (SELECT 1 FROM br08_dispatch_batch_jobs bj JOIN br08_dispatch_batches b ON b.id = bj.batch_id
                      WHERE bj.job_id = p_entity AND b.batch_status = 'DISPATCHED');
  WHEN 'PAYMENT_TO_COLLECT', 'PAYMENT_DUE', 'PAYMENT_OVERDUE' THEN
    v := EXISTS (SELECT 1 FROM br08_invoices i WHERE i.id = p_entity AND i.invoice_status IN ('ISSUED', 'PARTIALLY_PAID'));
  WHEN 'CUSTOMER_APPROVAL' THEN
    v := EXISTS (SELECT 1 FROM customers c WHERE c.id = p_entity AND c.status = 'PENDING_APPROVAL'
                   AND c.created_by_id IS DISTINCT FROM p_employee);  -- never your own (maker-checker)
  -- ======================= Sales & supply
  WHEN 'ENQUIRY_TO_QUOTE' THEN
    v := EXISTS (SELECT 1 FROM br11_sales_enquiries e WHERE e.id = p_entity AND e.status <> 'CANCELLED'
      AND NOT EXISTS (SELECT 1 FROM br11_sale_quotations q JOIN br11_quote_revisions r ON r.quote_id = q.id
                       WHERE q.enquiry_id = e.id AND r.revision_status = 'ISSUED')
      AND (NOT EXISTS (SELECT 1 FROM br11_sale_quotations q WHERE q.enquiry_id = e.id)
           OR EXISTS (SELECT 1 FROM br11_sale_quotations q WHERE q.enquiry_id = e.id
                        AND (SELECT r.revision_status FROM br11_quote_revisions r WHERE r.quote_id = q.id
                              ORDER BY r.revision_no DESC LIMIT 1) = 'DRAFT')));
  WHEN 'ORDER_TO_VERIFY' THEN
    v := EXISTS (SELECT 1 FROM br11_sales_orders o WHERE o.id = p_entity AND o.status = 'DRAFT'
                   AND EXISTS (SELECT 1 FROM br11_order_authorisation_events a WHERE a.sales_order_id = o.id AND a.verified_status = 'PENDING'));
  WHEN 'ADVANCE_TO_CONFIRM' THEN
    v := EXISTS (SELECT 1 FROM br11_order_payment_conditions pc JOIN br11_sales_orders o ON o.id = pc.sales_order_id
                  WHERE pc.sales_order_id = p_entity AND pc.advance_kind <> 'NOT_REQUIRED' AND pc.finance_confirmed_at IS NULL
                    AND o.status NOT IN ('CANCELLED', 'CLOSED'));
  WHEN 'ORDER_TO_FULFIL' THEN
    -- verified order, advance (if any) cleared, and a live line not yet reserved / shipped / short-closed in full
    v := EXISTS (SELECT 1 FROM br11_sales_orders o WHERE o.id = p_entity AND o.status IN ('VERIFIED', 'PART_DELIVERED'))
     AND NOT EXISTS (SELECT 1 FROM br11_order_payment_conditions pc WHERE pc.sales_order_id = p_entity
                       AND pc.advance_kind <> 'NOT_REQUIRED' AND pc.finance_confirmed_at IS NULL)
     AND EXISTS (SELECT 1 FROM br11_v_sales_order_lines l WHERE l.sales_order_id = p_entity AND l.line_status <> 'CANCELLED'
                   AND COALESCE(l.reserved_qty, 0) + COALESCE(l.shipped_qty, 0) + COALESCE(l.short_closed_qty, 0) < l.accepted_qty);
  WHEN 'ORDER_CHANGE_REQUEST' THEN
    v := EXISTS (SELECT 1 FROM br11_sales_change_requests r WHERE r.sales_order_id = p_entity AND r.decision = 'PENDING');
  -- ======================= Customer returns (BR-12)
  WHEN 'RETURN_APPROVAL' THEN
    v := EXISTS (SELECT 1 FROM br12_return_cases c WHERE c.id = p_entity AND c.status = 'REGISTERED'
                   AND c.registered_by_id IS DISTINCT FROM p_employee);
  WHEN 'RETURN_TO_RECEIVE' THEN
    v := EXISTS (SELECT 1 FROM br12_return_cases c WHERE c.id = p_entity AND c.status = 'AUTHORISED')
     AND (EXISTS (SELECT 1 FROM br12_return_receipts r WHERE r.return_case_id = p_entity AND r.status = 'RECEIVED')
          OR EXISTS (SELECT 1 FROM br12_return_lines l WHERE l.return_case_id = p_entity AND l.status = 'AUTHORISED'
                       AND COALESCE(l.authorised_qty, 0) - COALESCE(l.closed_short_qty, 0)
                           - COALESCE((SELECT sum(rl.received_qty) FROM br12_receipt_lines rl WHERE rl.return_line_id = l.id), 0) > 0));
  WHEN 'RETURN_TO_INSPECT' THEN
    v := EXISTS (SELECT 1 FROM br12_receipt_lines rl JOIN br12_return_receipts r ON r.id = rl.receipt_id
                   JOIN br12_return_cases c ON c.id = r.return_case_id
                  WHERE rl.id = p_entity AND rl.status = 'QUARANTINED' AND c.status = 'AUTHORISED'
                    AND NOT EXISTS (SELECT 1 FROM br12_technical_inspections ti WHERE ti.receipt_line_id = rl.id));
  WHEN 'RETURN_DISPOSITION' THEN
    v := EXISTS (SELECT 1 FROM br12_receipt_lines rl JOIN br12_return_receipts r ON r.id = rl.receipt_id
                   JOIN br12_return_cases c ON c.id = r.return_case_id
                  WHERE c.id = p_entity AND c.status = 'AUTHORISED' AND rl.status = 'QUARANTINED'
                    AND EXISTS (SELECT 1 FROM br12_technical_inspections ti WHERE ti.receipt_line_id = rl.id)
                    AND COALESCE((SELECT sum(d.qty) FROM br12_dispositions d WHERE d.receipt_line_id = rl.id), 0) < rl.received_qty);
  WHEN 'RETURN_OUTCOME_TO_SEND' THEN
    v := EXISTS (SELECT 1 FROM br12_return_cases c WHERE c.id = p_entity AND ntf_is_owner(c.registered_by_id, p_employee) AND (
           (c.status = 'REJECTED' AND NOT EXISTS (SELECT 1 FROM br12_communications m WHERE m.return_case_id = c.id
              AND m.kind IN ('REJECTION', 'OUTCOME', 'CLOSURE') AND m.sent_at >= c.decided_at))
        OR (c.status = 'AUTHORISED' AND EXISTS (SELECT 1 FROM br12_dispositions d JOIN br12_receipt_lines rl ON rl.id = d.receipt_line_id
                                                  JOIN br12_return_receipts r ON r.id = rl.receipt_id WHERE r.return_case_id = c.id)
            AND NOT EXISTS (SELECT 1 FROM br12_communications m WHERE m.return_case_id = c.id AND m.kind IN ('OUTCOME', 'CLOSURE')
              AND m.sent_at >= (SELECT max(d.decided_at) FROM br12_dispositions d JOIN br12_receipt_lines rl ON rl.id = d.receipt_line_id
                                  JOIN br12_return_receipts r ON r.id = rl.receipt_id WHERE r.return_case_id = c.id)))));
  WHEN 'RETURN_CREDIT' THEN
    v := EXISTS (SELECT 1 FROM br12_credit_requests q JOIN br12_dispositions d ON d.id = q.disposition_id
                   JOIN br12_receipt_lines rl ON rl.id = d.receipt_line_id JOIN br12_return_receipts r ON r.id = rl.receipt_id
                  WHERE r.return_case_id = p_entity AND q.issued_at IS NULL);
  WHEN 'RETURN_REFUND' THEN
    v := EXISTS (SELECT 1 FROM br12_credit_requests q JOIN br12_dispositions d ON d.id = q.disposition_id
                   JOIN br12_receipt_lines rl ON rl.id = d.receipt_line_id JOIN br12_return_receipts r ON r.id = rl.receipt_id
                   JOIN br08_credit_notes cn ON cn.id = q.br08_credit_note_id
                  WHERE r.return_case_id = p_entity AND d.disposition = 'REFUND'
                    AND COALESCE((SELECT sum(f.amount_paise) FROM br08_customer_refunds f WHERE f.credit_note_id = cn.id), 0) < cn.total_paise);
  WHEN 'ADVANCE_REPLACEMENT_APPROVAL' THEN
    v := EXISTS (SELECT 1 FROM br12_advance_replacement_exceptions x JOIN br12_return_lines l ON l.id = x.return_line_id
                  WHERE l.return_case_id = p_entity AND x.status = 'PENDING');
  WHEN 'CUSTODY_EXCEPTION_APPROVAL' THEN
    v := EXISTS (SELECT 1 FROM br12_custody_exceptions x WHERE x.return_case_id = p_entity AND x.status = 'PENDING');
  -- ======================= Supplier returns (BR-13)
  WHEN 'SUPPLIER_RETURN_APPROVAL' THEN
    v := EXISTS (SELECT 1 FROM br13_cases c WHERE c.id = p_entity AND c.status = 'REGISTERED'
                   AND c.registered_by_id IS DISTINCT FROM p_employee);
  WHEN 'SUPPLIER_RETURN_TO_SHIP' THEN
    v := EXISTS (SELECT 1 FROM br13_cases c JOIN br13_case_lines cl ON cl.case_id = c.id
                   JOIN br06_supplier_return_lines rl ON rl.id = cl.br06_return_line_id
                  WHERE c.id = p_entity AND c.status = 'AUTHORISED' AND rl.source_location <> 'NOT_RECEIVED'
                    AND br13_line_outward_qty(rl.id, true) < rl.qty);
  WHEN 'SUPPLIER_ACK_TO_RECORD' THEN
    v := EXISTS (SELECT 1 FROM br13_outwards o JOIN br13_outward_lines ol ON ol.outward_id = o.id JOIN br13_cases c ON c.id = o.case_id
                  WHERE o.case_id = p_entity AND o.status = 'HANDED_OVER' AND c.status = 'AUTHORISED'
                    AND COALESCE((SELECT sum(a.accepted_qty + a.rejected_qty + a.disputed_qty) FROM br13_supplier_acknowledgements a
                                   WHERE a.outward_line_id = ol.id), 0) < ol.qty);
  WHEN 'SUPPLIER_REMEDY_TO_RECORD' THEN
    v := EXISTS (SELECT 1 FROM br13_cases c JOIN br13_case_lines cl ON cl.case_id = c.id
                   JOIN br06_supplier_return_lines rl ON rl.id = cl.br06_return_line_id
                  WHERE c.id = p_entity AND c.status = 'AUTHORISED'
                    AND COALESCE((SELECT sum(m.qty) FROM br13_remedies m WHERE m.case_line_id = cl.id), 0)
                        < CASE WHEN rl.source_location = 'NOT_RECEIVED' THEN rl.qty ELSE br13_line_outward_qty(rl.id, true) END);
  WHEN 'SUPPLIER_INVOICE_TO_REGISTER' THEN
    v := EXISTS (SELECT 1 FROM br13_cases c JOIN br13_case_lines cl ON cl.case_id = c.id JOIN br13_remedies m ON m.case_line_id = cl.id
                  WHERE c.id = p_entity AND c.status NOT IN ('CLOSED', 'CANCELLED') AND m.amount_paise IS NOT NULL
                    AND NOT EXISTS (SELECT 1 FROM br08_supplier_invoice_refs i WHERE i.po_id = c.po_id));
  WHEN 'SUPPLIER_AP_TO_REQUEST' THEN
    v := EXISTS (SELECT 1 FROM br13_cases c JOIN br13_case_lines cl ON cl.case_id = c.id JOIN br13_remedies m ON m.case_line_id = cl.id
                  WHERE c.id = p_entity AND c.status NOT IN ('CLOSED', 'CANCELLED') AND m.amount_paise IS NOT NULL
                    AND (m.remedy_kind <> 'PARTIAL_SETTLEMENT' OR m.settlement_approved_at IS NOT NULL)
                    AND EXISTS (SELECT 1 FROM br08_supplier_invoice_refs i WHERE i.po_id = c.po_id)
                    AND COALESCE((SELECT sum(q.amount_paise) FROM br13_ap_requests q WHERE q.remedy_id = m.id), 0) < m.amount_paise);
  WHEN 'SUPPLIER_AP_TO_POST' THEN
    v := EXISTS (SELECT 1 FROM br13_ap_requests q WHERE q.case_id = p_entity AND q.status = 'REQUESTED');
  WHEN 'SUPPLIER_SETTLEMENT_APPROVAL' THEN
    v := EXISTS (SELECT 1 FROM br13_case_lines cl JOIN br13_remedies m ON m.case_line_id = cl.id
                  WHERE cl.case_id = p_entity AND m.remedy_kind = 'PARTIAL_SETTLEMENT' AND m.settlement_approved_at IS NULL);
  WHEN 'SUPPLIER_DISPUTE' THEN
    v := EXISTS (SELECT 1 FROM br13_disputes d WHERE d.case_id = p_entity AND d.status = 'OPEN');
  WHEN 'SUPPLIER_RETURN_TO_CLOSE' THEN
    v := EXISTS (SELECT 1 FROM br13_cases c WHERE c.id = p_entity AND c.status = 'AUTHORISED') AND br13_closure_blocker(p_entity) IS NULL;
  WHEN 'SUPPLIER_OPINION' THEN
    v := EXISTS (SELECT 1 FROM br13_case_lines cl JOIN br13_cases c ON c.id = cl.case_id
                  WHERE cl.id = p_entity AND cl.reason_code = 'WARRANTY_DEFECT' AND c.status IN ('REGISTERED', 'ON_HOLD', 'AUTHORISED')
                    AND NOT EXISTS (SELECT 1 FROM br13_engineer_opinions o WHERE o.case_line_id = cl.id));
  -- ======================= Warranty / after-sales (BR-09)
  WHEN 'SUPPORT_CASE' THEN
    v := EXISTS (SELECT 1 FROM br09_support_cases s WHERE s.id = p_entity AND s.case_status = 'REGISTERED');
  WHEN 'CASE_TO_ACKNOWLEDGE' THEN
    v := EXISTS (SELECT 1 FROM br09_support_cases s WHERE s.id = p_entity AND s.case_status NOT IN ('CLOSED', 'CANCELLED')
                   AND ntf_is_owner(s.registered_by_id, p_employee)
                   AND NOT EXISTS (SELECT 1 FROM br09_customer_communications m WHERE m.case_id = s.id AND m.comm_type = 'ACKNOWLEDGEMENT'));
  WHEN 'WARRANTY_ASSESSMENT' THEN
    v := EXISTS (SELECT 1 FROM br09_case_repeat_jobs rj JOIN br09_support_cases s ON s.id = rj.case_id
                  WHERE rj.id = p_entity AND s.case_status IN ('REGISTERED', 'UNDER_REVIEW')
                    AND EXISTS (SELECT 1 FROM job_assignments a WHERE a.job_id = rj.repeat_job_id AND a.is_current AND a.engineer_id = p_employee)
                    AND NOT EXISTS (SELECT 1 FROM br09_technical_assessments t WHERE t.case_id = rj.case_id AND t.repeat_job_id = rj.repeat_job_id));
  WHEN 'CLAIM_TO_DECIDE' THEN
    v := EXISTS (SELECT 1 FROM br09_support_cases s WHERE s.id = p_entity AND s.case_status = 'UNDER_REVIEW'
                   AND EXISTS (SELECT 1 FROM br09_technical_assessments t WHERE t.case_id = s.id)
                   AND NOT EXISTS (SELECT 1 FROM br09_claim_decisions d WHERE d.case_id = s.id AND d.is_current));
  WHEN 'GOODWILL_APPROVAL' THEN
    v := EXISTS (SELECT 1 FROM br09_claim_decisions d JOIN br09_support_cases s ON s.id = d.case_id
                  WHERE d.case_id = p_entity AND d.is_current AND d.resolution = 'GOODWILL' AND s.case_status NOT IN ('CLOSED', 'CANCELLED')
                    AND NOT EXISTS (SELECT 1 FROM br09_goodwill_approvals g WHERE g.decision_id = d.id));
  WHEN 'REFUND_REPLACEMENT_REVIEW' THEN
    v := EXISTS (SELECT 1 FROM br09_claim_decisions d JOIN br09_support_cases s ON s.id = d.case_id
                  WHERE d.case_id = p_entity AND d.is_current AND d.resolution IN ('REPLACEMENT', 'REFUND_REVIEW')
                    AND s.case_status NOT IN ('CLOSED', 'CANCELLED')
                    AND NOT EXISTS (SELECT 1 FROM br09_refund_replacement_reviews r WHERE r.decision_id = d.id));
  WHEN 'RESOLUTION_TO_SEND' THEN
    v := EXISTS (SELECT 1 FROM br09_claim_decisions d JOIN br09_support_cases s ON s.id = d.case_id
                  WHERE d.case_id = p_entity AND d.is_current AND s.case_status = 'DECIDED' AND ntf_is_owner(s.registered_by_id, p_employee)
                    AND NOT EXISTS (SELECT 1 FROM br09_customer_communications m WHERE m.case_id = s.id
                                      AND m.comm_type = 'RESOLUTION' AND m.sent_at >= d.decided_at));
  WHEN 'CREDIT_NOTE_PENDING' THEN
    v := EXISTS (SELECT 1 FROM br09_credit_note_requests r WHERE r.case_id = p_entity AND r.request_status = 'REQUESTED');
  ELSE
    RETURN NULL;  -- informational alert: never auto-resolved
  END CASE;
  RETURN COALESCE(v, false);
END $$;

-- A task alert, created only while its work is pending: for every active member of p_role (except p_actor), or for one
-- employee (p_employee; p_actor NULL = also when they triggered it, e.g. Sales must acknowledge the case they registered).
CREATE OR REPLACE FUNCTION ntf_task(p_company uuid, p_role text, p_employee uuid, p_actor uuid, p_type text, p_title text,
                                    p_body text, p_table text, p_entity uuid, p_link text, p_key text)
RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  IF p_entity IS NULL OR (p_role IS NULL AND p_employee IS NULL) THEN RETURN; END IF;
  IF p_role IS NOT NULL THEN
    INSERT INTO user_notifications(company_id, employee_id, notif_type, title, body, entity_table, entity_id, link, dedupe_key)
    SELECT p_company, e.id, p_type, p_title, p_body, p_table, p_entity, p_link, p_key
      FROM employees e
     WHERE e.company_id = p_company AND e.role_code = p_role AND e.is_active AND e.id IS DISTINCT FROM p_actor
       AND COALESCE(ntf_task_pending(p_type, p_table, p_entity, e.id), true)
    ON CONFLICT (employee_id, dedupe_key) DO NOTHING;
  ELSE
    INSERT INTO user_notifications(company_id, employee_id, notif_type, title, body, entity_table, entity_id, link, dedupe_key)
    SELECT p_company, e.id, p_type, p_title, p_body, p_table, p_entity, p_link, p_key
      FROM employees e
     WHERE e.id = p_employee AND e.company_id = p_company AND e.is_active AND e.id IS DISTINCT FROM p_actor
       AND COALESCE(ntf_task_pending(p_type, p_table, p_entity, e.id), true)
    ON CONFLICT (employee_id, dedupe_key) DO NOTHING;
  END IF;
END $$;

-- Resolve open task alerts whose work is done (company-wide, or one employee's). Returns how many were resolved.
CREATE OR REPLACE FUNCTION ntf_resolve_stale(p_company uuid, p_employee uuid DEFAULT NULL)
RETURNS integer LANGUAGE plpgsql AS $$
DECLARE n integer;
BEGIN
  UPDATE user_notifications n
     SET resolved_at = now(), resolved_reason = 'Handled', read_at = COALESCE(n.read_at, now())
   WHERE n.company_id = p_company AND (p_employee IS NULL OR n.employee_id = p_employee) AND n.resolved_at IS NULL
     AND n.notif_type <> 'INVOICE_TO_RAISE'  -- 050 keeps that one (it also re-opens)
     AND ntf_task_pending(n.notif_type, n.entity_table, n.entity_id, n.employee_id) = false;
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN n;
END $$;

-- NEVER alias a table `r` inside ntf_on_audit: it collides with the record variable r (045).

-- ---------------------------------------------------------------- event -> alerts
CREATE OR REPLACE FUNCTION ntf_on_audit()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  co uuid := NEW.company_id; act uuid := NEW.actor_id; eid uuid := NEW.entity_id; k text := NEW.action || ':' || NEW.entity_id;
  v_role text; v_job uuid; v_emp uuid; v_txt text; v_id uuid; v_name text; v_kind text; r record;
BEGIN
  CASE
  -- ======================= master data
  WHEN NEW.action IN ('MDM_CUSTOMER_CREATED', 'MDM_CUSTOMER_RESUBMITTED') THEN
    SELECT customer_approval_authority_role INTO v_role FROM company_policy_config WHERE company_id = co;
    SELECT customer_name || COALESCE(' · ' || customer_code, '') INTO v_txt FROM customers WHERE id = eid;
    PERFORM ntf_task(co, v_role, NULL, act, 'CUSTOMER_APPROVAL', 'Customer awaiting approval', v_txt,
                     'customers', eid, ntf_customer_link(v_role), k || ':' || NEW.id);
  WHEN NEW.action IN ('MDM_CUSTOMER_APPROVED', 'MDM_CUSTOMER_REJECTED') THEN
    SELECT customer_name, created_by_id INTO v_txt, v_emp FROM customers WHERE id = eid;
    PERFORM ntf_alert(co, v_emp, act, 'CUSTOMER_DECIDED',
      CASE NEW.action WHEN 'MDM_CUSTOMER_APPROVED' THEN 'Customer approved' ELSE 'Customer rejected: fix and resubmit' END, v_txt,
      'customers', eid, ntf_customer_link((SELECT role_code FROM employees WHERE id = v_emp)), k || ':' || NEW.id);
  -- ======================= service / repair
  WHEN NEW.action = 'BR02_JOB_CREATED' THEN
    PERFORM ntf_task(co, 'PURCHASE', NULL, act, 'JOB_TO_ASSIGN', 'Job to assign to an engineer', ntf_job_label(eid),
                     'service_jobs', eid, '/p/jobs/' || eid || '/overview', k);
  WHEN NEW.action IN ('BR02_JOB_ASSIGNED', 'BR02_JOB_REASSIGNED') THEN
    SELECT a.engineer_id, a.job_id INTO v_emp, v_job FROM job_assignments a WHERE a.id = eid;
    PERFORM ntf_task(co, NULL, v_emp, act, 'JOB_ASSIGNED', 'Job assigned to you: accept custody', ntf_job_label(v_job),
                     'service_jobs', v_job, '/jobs/' || v_job, k);
    -- a warranty repeat job: its technical assessment is due from this engineer
    FOR r IN SELECT rj.id, rj.case_id FROM br09_case_repeat_jobs rj WHERE rj.repeat_job_id = v_job LOOP
      PERFORM ntf_task(co, NULL, v_emp, act, 'WARRANTY_ASSESSMENT', 'Warranty assessment due',
        ntf_asc_label(r.case_id) || ' · ' || (SELECT job_number FROM service_jobs WHERE id = v_job),
        'br09_case_repeat_jobs', r.id, '/jobs/warranty/' || r.case_id || '/' || v_job, 'WARRANTY_ASSESSMENT:' || r.id || ':' || v_emp);
    END LOOP;
  WHEN NEW.action IN ('BR02_JOB_ON_HOLD', 'BR02_JOB_RESUMED', 'BR02_JOB_CANCELLED') THEN
    SELECT a.engineer_id INTO v_emp FROM job_assignments a WHERE a.job_id = eid AND a.is_current;
    PERFORM ntf_alert(co, v_emp, act, 'JOB_STATUS',
      CASE NEW.action WHEN 'BR02_JOB_ON_HOLD' THEN 'Job put on hold' WHEN 'BR02_JOB_RESUMED' THEN 'Job resumed' ELSE 'Job cancelled' END,
      ntf_job_label(eid) || COALESCE(': ' || (NEW.after_state->>'reason'), ''), 'service_jobs', eid, '/jobs/' || eid, k || ':' || NEW.id);
  WHEN NEW.action = 'BR03_INSPECTION_VERSION_SUBMITTED' THEN
    SELECT ir.job_id INTO v_job FROM br03_inspection_report_versions v JOIN br03_inspection_reports ir ON ir.id = v.report_id WHERE v.id = eid;
    PERFORM ntf_task(co, 'PURCHASE', NULL, act, 'INSPECTION_REVIEW', 'Inspection report to review', ntf_job_label(v_job),
                     'service_jobs', v_job, '/p/jobs/' || v_job || '/inspection', k);
  WHEN NEW.action IN ('BR03_INSPECTION_ACCEPTED', 'BR03_INSPECTION_RETURNED') THEN
    SELECT ir.job_id, ir.engineer_id INTO v_job, v_emp FROM br03_inspection_report_versions v
      JOIN br03_inspection_reports ir ON ir.id = v.report_id WHERE v.id = eid;
    IF NEW.action = 'BR03_INSPECTION_RETURNED' THEN
      PERFORM ntf_task(co, NULL, v_emp, act, 'INSPECTION_RETURNED', 'Inspection report returned: revise and resubmit',
                       ntf_job_label(v_job), 'service_jobs', v_job, '/jobs/' || v_job || '/report', k);
    ELSE
      PERFORM ntf_task(co, NULL, v_emp, act, 'INSPECTION_ACCEPTED', 'Inspection report accepted: request the parts',
                       ntf_job_label(v_job), 'service_jobs', v_job, '/jobs/' || v_job || '/material', k);
    END IF;
  WHEN NEW.action = 'BR03_MATERIAL_REQUEST_SUBMITTED' THEN
    SELECT m.request_number, m.job_id INTO v_txt, v_job FROM br03_material_requests m WHERE m.id = eid;
    PERFORM ntf_task(co, 'PURCHASE', NULL, act, 'MATERIAL_REQUEST', 'Material request to process',
                     v_txt || ' · ' || ntf_job_label(v_job), 'br03_material_requests', eid,
                     '/p/requests?mr=' || eid || '&job=' || v_job, k || ':' || NEW.id);
  WHEN NEW.action = 'BR03_CHANGE_REQUEST_CREATED' THEN
    SELECT m.id, m.request_number, m.job_id INTO v_id, v_txt, v_job FROM br03_material_change_requests c
      JOIN br03_material_requests m ON m.id = c.material_request_id WHERE c.id = eid;
    PERFORM ntf_task(co, 'PURCHASE', NULL, act, 'MATERIAL_CHANGE_REQUEST', 'Material change request to review',
                     v_txt || ' · ' || ntf_job_label(v_job), 'br03_material_requests', v_id,
                     '/p/requests?mr=' || v_id || '&job=' || v_job, k);
  WHEN NEW.action = 'BR03_CHANGE_REQUEST_REVIEWED' THEN
    SELECT c.requested_by_id, m.job_id, c.review_status, m.request_number INTO v_emp, v_job, v_kind, v_txt
      FROM br03_material_change_requests c JOIN br03_material_requests m ON m.id = c.material_request_id WHERE c.id = eid;
    PERFORM ntf_alert(co, v_emp, act, 'MATERIAL_CHANGE_DECIDED',
      CASE v_kind WHEN 'ACCEPTED' THEN 'Material change request accepted' ELSE 'Material change request rejected' END,
      v_txt || ' · ' || ntf_job_label(v_job), 'service_jobs', v_job, '/jobs/' || v_job || '/material', k);
  WHEN NEW.action = 'BR04_QUOTE_RELEASED_TO_SALES' THEN
    SELECT h.assigned_sales_id, q.id, q.quote_number, q.job_id INTO v_emp, v_id, v_txt, v_job
      FROM br04_quote_sales_handoffs h JOIN br04_customer_quote_revisions rv ON rv.id = h.quote_revision_id
      JOIN br04_customer_quotes q ON q.id = rv.quote_id WHERE h.quote_revision_id = eid;
    PERFORM ntf_task(co, NULL, v_emp, act, 'QUOTE_TO_SEND', 'Repair quote ready to send', v_txt || ' · ' || ntf_job_label(v_job),
                     'br04_customer_quotes', v_id, '/s/quotes/' || v_id, k);
  WHEN NEW.action = 'BR04_QUOTE_SENT' THEN
    SELECT q.id, q.quote_number, c.id, c.customer_name INTO v_id, v_txt, v_emp, v_name
      FROM br04_customer_quote_revisions rv JOIN br04_customer_quotes q ON q.id = rv.quote_id
      JOIN service_jobs j ON j.id = q.job_id JOIN inward_receipts ir ON ir.id = j.inward_id
      JOIN customers c ON c.id = ir.customer_id WHERE rv.id = eid;
    PERFORM ntf_queue_external(co, 'QUOTE_SENT', 'CUSTOMER', v_emp, v_name, 'br04_customer_quotes', v_id,
                               jsonb_build_object('document_number', v_txt), k);
  WHEN NEW.action IN ('BR06_PO_CREATED', 'BR06_SALES_ORDER_PO_CREATED') THEN
    PERFORM ntf_task(co, 'PURCHASE', NULL, act, 'PO_TO_RELEASE', 'Purchase order to release', ntf_po_label(eid),
                     'br06_supplier_purchase_orders', eid, '/p/orders/' || eid, k);
  WHEN NEW.action = 'BR06_PO_RELEASED' THEN
    -- Stores is told once the supplier ACKNOWLEDGES (before that there is nothing to receive); external notice only here
    SELECT po_number, supplier_id, supplier_name_snapshot INTO v_txt, v_id, v_name FROM br06_supplier_purchase_orders WHERE id = eid;
    PERFORM ntf_queue_external(co, 'PO_RELEASED', 'SUPPLIER', v_id, v_name, 'br06_supplier_purchase_orders', eid,
                               jsonb_build_object('document_number', v_txt), k);
  WHEN NEW.action IN ('BR06_PO_ACKNOWLEDGED', 'BR06_PO_SHIPPED') THEN
    PERFORM ntf_task(co, 'STORES_QUALITY', NULL, act, 'GOODS_TO_RECEIVE',
      CASE NEW.action WHEN 'BR06_PO_SHIPPED' THEN 'Shipment on the way: receive it' ELSE 'PO acknowledged: goods to receive' END,
      ntf_po_label(eid), 'br06_supplier_purchase_orders', eid, '/st/receive/' || eid, k);
  WHEN NEW.action = 'BR06_GRN_CREATED' THEN
    SELECT g.grn_number || ' · ' || ntf_po_label(g.po_id) INTO v_txt FROM br06_grns g WHERE g.id = eid;
    PERFORM ntf_task(co, 'STORES_QUALITY', NULL, act, 'QC_PENDING', 'GRN to inspect and post', v_txt, 'br06_grns', eid,
                     '/st/grns/' || eid, k);
  WHEN NEW.action = 'BR06_GRN_LINE_DISPOSED' THEN
    -- goods posted into stock: Purchase issues them to the job's engineer, or reserves them for the sales order
    SELECT p.job_id, p.sales_order_id, g.id INTO v_job, v_id, v_emp FROM br06_grn_lines l JOIN br06_grns g ON g.id = l.grn_id
      JOIN br06_supplier_purchase_orders p ON p.id = g.po_id WHERE l.id = eid;
    IF v_job IS NOT NULL THEN
      PERFORM ntf_task(co, 'PURCHASE', NULL, act, 'PARTS_TO_ISSUE', 'Parts received: issue them to the engineer',
                       ntf_job_label(v_job), 'service_jobs', v_job, '/p/jobs/' || v_job || '/repair-test', 'PARTS_TO_ISSUE:' || v_emp);
    ELSIF v_id IS NOT NULL THEN
      PERFORM ntf_task(co, 'PURCHASE', NULL, act, 'ORDER_TO_FULFIL', 'Stock received: reserve it for the order',
                       ntf_so_label(v_id), 'br11_sales_orders', v_id, '/p/supply/orders/' || v_id, 'ORDER_TO_FULFIL:GRN:' || v_emp);
    END IF;
  WHEN NEW.action = 'BR07_MATERIAL_ISSUED' THEN
    SELECT i.issued_to_engineer_id, i.job_id INTO v_emp, v_job FROM br07_material_issues i WHERE i.id = eid;
    PERFORM ntf_task(co, NULL, v_emp, act, 'PARTS_ISSUED', 'Parts issued: confirm you received them', ntf_job_label(v_job),
                     'service_jobs', v_job, '/jobs/' || v_job || '/repair/material', k);
  WHEN NEW.action = 'BR07_RETURN_REQUESTED' THEN
    SELECT m.job_id INTO v_job FROM br07_material_returns m WHERE m.id = eid;
    PERFORM ntf_task(co, 'PURCHASE', NULL, act, 'PARTS_RETURN_TO_VERIFY', 'Unused parts returned: verify them', ntf_job_label(v_job),
                     'service_jobs', v_job, '/p/jobs/' || v_job || '/repair-test', k);
  WHEN NEW.action = 'BR07_REPAIR_REPORT_SUBMITTED' THEN
    SELECT rr.job_id, rr.engineer_id INTO v_job, v_emp FROM br07_repair_report_versions v
      JOIN br07_repair_reports rr ON rr.id = v.report_id WHERE v.id = eid;
    -- the engineer submitted it; the alert is the test reminder for that engineer (shown even though they are the actor)
    PERFORM ntf_alert(co, v_emp, NULL, 'TEST_DUE', 'Test due', ntf_job_label(v_job), 'service_jobs', v_job, '/jobs/' || v_job || '/repair/test', k);
  WHEN NEW.action = 'BR07_TEST_FAILED' THEN
    SELECT t.job_id INTO v_job FROM br07_test_runs t WHERE t.id = eid;
    PERFORM ntf_task(co, 'PURCHASE', NULL, act, 'TEST_REVIEW', 'Repeated test failure: review before the next cycle',
                     ntf_job_label(v_job), 'service_jobs', v_job, '/p/jobs/' || v_job || '/repair-test', k);
  WHEN NEW.action = 'BR07_TECHNICAL_HANDOFF' THEN
    SELECT h.job_id INTO v_job FROM br07_technical_handoffs h WHERE h.id = eid;
    PERFORM ntf_task(co, 'PURCHASE', NULL, act, 'DISPATCH_RELEASE_DUE', 'Repair handed off: release for dispatch', ntf_job_label(v_job),
                     'service_jobs', v_job, '/p/jobs/' || v_job || '/repair-test', k);
  WHEN NEW.action = 'BR07_DISPATCH_RELEASED' THEN
    SELECT d.job_id INTO v_job FROM br07_dispatch_releases d WHERE d.id = eid;
    PERFORM ntf_task(co, 'PURCHASE', NULL, act, 'READY_TO_DISPATCH', 'Ready to dispatch', ntf_job_label(v_job), 'service_jobs', v_job,
                     '/p/dispatch', k);
  -- BR08_DISPATCHED_DC_ISSUED / BR11_OUTWARD_DISPATCHED: the 'invoice to raise' task is kept by ntf_on_audit_invoice_due (050)
  WHEN NEW.action IN ('BR08_INVOICE_ISSUED', 'BR08_PRODUCT_SALES_INVOICE_ISSUED') THEN
    FOR r IN SELECT * FROM br08_invoices WHERE id = eid LOOP
      PERFORM ntf_queue_external(co, 'INVOICE_RAISED', 'CUSTOMER', r.customer_id, r.customer_name, 'br08_invoices', eid,
        jsonb_build_object('document_number', r.invoice_number, 'amount', fmt_money_paise(r.total_paise),
                           'due_date', to_char(r.due_date, 'DD Mon YYYY')), k);
      PERFORM ntf_task(co, 'FINANCE', NULL, act, 'PAYMENT_TO_COLLECT', 'Invoice raised: collect the payment',
        r.invoice_number || ' · ' || r.customer_name || ' · ' || fmt_money_paise(r.total_paise) || ' due ' || to_char(r.due_date, 'DD Mon YYYY'),
        'br08_invoices', eid, CASE WHEN r.invoice_type = 'PRODUCT_SALES' THEN '/f/invoices/' ELSE '/f/repair-invoices/' END || eid, k);
    END LOOP;
  -- ======================= sales & supply
  WHEN NEW.action = 'BR11_ENQUIRY_REGISTERED' THEN
    SELECT e.sales_owner_id, e.enquiry_number || COALESCE(' · ' || c.customer_name, '') INTO v_emp, v_txt
      FROM br11_sales_enquiries e LEFT JOIN customers c ON c.id = e.customer_id WHERE e.id = eid;
    PERFORM ntf_alert(co, v_emp, act, 'ENQUIRY_ASSIGNED', 'Enquiry assigned to you', v_txt, 'br11_sales_enquiries', eid,
                      '/s/enquiries/' || eid, k);
    PERFORM ntf_task(co, 'PURCHASE', NULL, act, 'ENQUIRY_TO_QUOTE', 'New enquiry to quote', v_txt, 'br11_sales_enquiries', eid,
                     '/p/supply/quotes?enquiry=' || eid, k || ':PURCHASE');
  WHEN NEW.action = 'BR11_QUOTE_ISSUED' THEN
    SELECT e.sales_owner_id, q.id, q.quote_number || COALESCE(' · ' || c.customer_name, '') INTO v_emp, v_id, v_txt
      FROM br11_quote_revisions rv JOIN br11_sale_quotations q ON q.id = rv.quote_id
      JOIN br11_sales_enquiries e ON e.id = q.enquiry_id LEFT JOIN customers c ON c.id = e.customer_id WHERE rv.id = eid;
    PERFORM ntf_task(co, NULL, v_emp, act, 'QUOTE_TO_SEND', 'Product quote ready to send', v_txt, 'br11_sale_quotations', v_id,
                     '/s/product-quotes/' || v_id, k);
  WHEN NEW.action = 'BR11_ORDER_AUTHORISATION_RECORDED' THEN
    SELECT a.sales_order_id INTO v_id FROM br11_order_authorisation_events a WHERE a.id = eid;
    PERFORM ntf_task(co, 'PURCHASE', NULL, act, 'ORDER_TO_VERIFY', 'Sales order to verify', ntf_so_label(v_id), 'br11_sales_orders', v_id,
                     '/p/supply/orders/' || v_id, k);
  WHEN NEW.action = 'BR11_ORDER_VERIFIED' THEN
    SELECT created_by_id INTO v_emp FROM br11_sales_orders WHERE id = eid;
    PERFORM ntf_alert(co, v_emp, act, 'ORDER_VERIFIED', 'Sales order verified', ntf_so_label(eid), 'br11_sales_orders', eid,
                      '/s/orders/' || eid, k);
    PERFORM ntf_task(co, 'PURCHASE', NULL, act, 'ORDER_TO_FULFIL', 'Order verified: reserve or source the goods', ntf_so_label(eid),
                     'br11_sales_orders', eid, '/p/supply/orders/' || eid, k);
  WHEN NEW.action = 'BR11_PAYMENT_TERMS_RECORDED' THEN
    SELECT pc.sales_order_id INTO v_id FROM br11_order_payment_conditions pc WHERE pc.id = eid;
    PERFORM ntf_task(co, 'FINANCE', NULL, act, 'ADVANCE_TO_CONFIRM', 'Advance to confirm against a receipt', ntf_so_label(v_id),
                     'br11_sales_orders', v_id, '/f/advances?order=' || v_id, k);
  WHEN NEW.action = 'BR11_ADVANCE_CONFIRMED' THEN
    SELECT pc.sales_order_id INTO v_id FROM br11_order_payment_conditions pc WHERE pc.id = eid;
    PERFORM ntf_task(co, 'PURCHASE', NULL, act, 'ORDER_TO_FULFIL', 'Advance received: reserve or source the goods', ntf_so_label(v_id),
                     'br11_sales_orders', v_id, '/p/supply/orders/' || v_id, k);
  WHEN NEW.action = 'BR11_CHANGE_REQUESTED' THEN
    SELECT cr.sales_order_id, cr.change_kind INTO v_id, v_kind FROM br11_sales_change_requests cr WHERE cr.id = eid;
    PERFORM ntf_task(co, 'PURCHASE', NULL, act, 'ORDER_CHANGE_REQUEST', 'Order change request to decide',
                     ntf_so_label(v_id) || ' · ' || initcap(replace(v_kind, '_', ' ')), 'br11_sales_orders', v_id, '/p/supply/orders/' || v_id, k);
  WHEN NEW.action = 'BR11_DELIVERY_RECORDED' THEN
    SELECT o.id, o.created_by_id, o.status INTO v_id, v_emp, v_role
      FROM br11_delivery_evidence d JOIN br11_outward_lines ol ON ol.id = d.outward_line_id
      JOIN br11_sales_order_lines sl ON sl.id = ol.sales_order_line_id JOIN br11_sales_orders o ON o.id = sl.sales_order_id
     WHERE d.id = eid;
    IF v_role = 'PART_DELIVERED' THEN
      PERFORM ntf_alert(co, v_emp, act, 'ORDER_SHORT_DELIVERED', 'Order short-delivered', ntf_so_label(v_id) || ': balance still to deliver',
                        'br11_sales_orders', v_id, '/s/orders/' || v_id, k);
    END IF;
  -- ======================= warranty (BR-09)
  WHEN NEW.action = 'BR09_CASE_REGISTERED' THEN
    SELECT registered_by_id INTO v_emp FROM br09_support_cases WHERE id = eid;
    PERFORM ntf_task(co, 'PURCHASE', NULL, act, 'SUPPORT_CASE', 'Warranty case to review', ntf_asc_label(eid), 'br09_support_cases', eid,
                     '/p/warranty/' || eid, k);
    PERFORM ntf_task(co, NULL, v_emp, NULL, 'CASE_TO_ACKNOWLEDGE', 'Acknowledge the warranty case to the customer', ntf_asc_label(eid),
                     'br09_support_cases', eid, '/s/warranty/' || eid, k || ':ACK');
  WHEN NEW.action = 'BR09_REPEAT_JOB_LINKED' THEN
    FOR r IN SELECT rj.id, rj.repeat_job_id, a.engineer_id FROM br09_case_repeat_jobs rj
               JOIN job_assignments a ON a.job_id = rj.repeat_job_id AND a.is_current WHERE rj.case_id = eid LOOP
      PERFORM ntf_task(co, NULL, r.engineer_id, act, 'WARRANTY_ASSESSMENT', 'Warranty assessment due',
        ntf_asc_label(eid) || ' · ' || (SELECT job_number FROM service_jobs WHERE id = r.repeat_job_id),
        'br09_case_repeat_jobs', r.id, '/jobs/warranty/' || eid || '/' || r.repeat_job_id, 'WARRANTY_ASSESSMENT:' || r.id || ':' || r.engineer_id);
    END LOOP;
  WHEN NEW.action = 'BR09_TECHNICAL_ASSESSMENT' THEN
    v_role := ntf_br09_role(co, 'CLAIM_DECISION');
    PERFORM ntf_task(co, v_role, NULL, act, 'CLAIM_TO_DECIDE', 'Assessment done: decide the warranty claim', ntf_asc_label(eid),
                     'br09_support_cases', eid, ntf_case_link(v_role, 'WARRANTY', eid), k || ':' || NEW.id);
  WHEN NEW.action = 'BR09_CLAIM_DECIDED' THEN
    SELECT d.resolution, s.registered_by_id INTO v_kind, v_emp FROM br09_claim_decisions d JOIN br09_support_cases s ON s.id = d.case_id
     WHERE d.case_id = eid AND d.is_current;
    IF v_kind = 'GOODWILL' THEN
      v_role := ntf_br09_role(co, 'GOODWILL_APPROVAL');
      PERFORM ntf_task(co, v_role, NULL, act, 'GOODWILL_APPROVAL', 'Goodwill to approve', ntf_asc_label(eid), 'br09_support_cases', eid,
                       ntf_case_link(v_role, 'WARRANTY', eid), k || ':' || NEW.id || ':GW');
    ELSIF v_kind IN ('REPLACEMENT', 'REFUND_REVIEW') THEN
      v_role := ntf_task_role(co, 'REFUND_REPLACEMENT_REVIEW', eid);
      PERFORM ntf_task(co, v_role, NULL, act, 'REFUND_REPLACEMENT_REVIEW',
        CASE v_kind WHEN 'REPLACEMENT' THEN 'Replacement to review' ELSE 'Refund to review' END, ntf_asc_label(eid),
        'br09_support_cases', eid, ntf_case_link(v_role, 'WARRANTY', eid), k || ':' || NEW.id || ':RR');
    END IF;
    PERFORM ntf_task(co, NULL, v_emp, act, 'RESOLUTION_TO_SEND', 'Claim decided: send the resolution to the customer',
                     ntf_asc_label(eid) || ' · ' || initcap(replace(v_kind, '_', ' ')), 'br09_support_cases', eid, '/s/warranty/' || eid,
                     k || ':' || NEW.id || ':RES');
  WHEN NEW.action = 'BR09_REFUND_REPLACEMENT_REVIEW' THEN
    FOR r IN SELECT q.id FROM br09_credit_note_requests q WHERE q.case_id = eid AND q.request_status = 'REQUESTED' LOOP
      PERFORM ntf_task(co, 'FINANCE', NULL, act, 'CREDIT_NOTE_PENDING', 'Warranty credit note to issue', ntf_asc_label(eid),
                       'br09_support_cases', eid, '/f/warranty/credit-requests', 'CN_REQUEST:' || r.id);
    END LOOP;
  WHEN NEW.action IN ('BR09_CASE_ON_HOLD', 'BR09_CASE_RESUMED') THEN
    SELECT registered_by_id INTO v_emp FROM br09_support_cases WHERE id = eid;
    PERFORM ntf_alert(co, v_emp, act, 'CASE_STATUS',
      CASE NEW.action WHEN 'BR09_CASE_ON_HOLD' THEN 'Warranty case put on hold' ELSE 'Warranty case resumed' END,
      ntf_asc_label(eid), 'br09_support_cases', eid, '/s/warranty/' || eid, k || ':' || NEW.id);
  WHEN NEW.action IN ('BR09_CREDIT_NOTE_FULFILLED', 'BR09_CREDIT_NOTE_DECLINED') THEN
    SELECT case_id INTO v_id FROM br09_credit_note_requests WHERE id = eid;
    PERFORM ntf_alert_role(co, 'PURCHASE', act, 'CASE_STATUS',
      CASE NEW.action WHEN 'BR09_CREDIT_NOTE_FULFILLED' THEN 'Warranty credit note issued' ELSE 'Warranty credit note declined' END,
      ntf_asc_label(v_id), 'br09_support_cases', v_id, '/p/warranty/' || v_id, k);
  -- ======================= customer returns (BR-12)
  WHEN NEW.action = 'BR12_RETURN_REGISTERED' THEN
    SELECT customer_return_authority_role INTO v_role FROM company_policy_config WHERE company_id = co;
    PERFORM ntf_task(co, v_role, NULL, act, 'RETURN_APPROVAL', 'Customer return awaiting decision', ntf_rma_label(eid),
                     'br12_return_cases', eid, ntf_case_link(v_role, 'RETURN', eid), k);
  WHEN NEW.action IN ('BR12_RMA_APPROVED', 'BR12_RMA_REJECTED', 'BR12_RMA_HOLD') THEN
    SELECT registered_by_id INTO v_emp FROM br12_return_cases WHERE id = eid;
    IF NEW.action = 'BR12_RMA_APPROVED' THEN
      PERFORM ntf_task(co, 'PURCHASE', NULL, act, 'RETURN_TO_RECEIVE', 'Customer return authorised: receive the goods', ntf_rma_label(eid),
                       'br12_return_cases', eid, '/p/returns/' || eid, k);
      PERFORM ntf_alert(co, v_emp, act, 'RETURN_DECIDED', 'Customer return authorised', ntf_rma_label(eid), 'br12_return_cases', eid,
                        '/s/returns/' || eid, k || ':SALES');
    ELSIF NEW.action = 'BR12_RMA_REJECTED' THEN
      PERFORM ntf_task(co, NULL, v_emp, act, 'RETURN_OUTCOME_TO_SEND', 'Customer return rejected: tell the customer', ntf_rma_label(eid),
                       'br12_return_cases', eid, '/s/returns/' || eid, k);
    ELSE
      PERFORM ntf_alert(co, v_emp, act, 'RETURN_DECIDED', 'Customer return put on hold', ntf_rma_label(eid), 'br12_return_cases', eid,
                        '/s/returns/' || eid, k || ':' || NEW.id);
    END IF;
  WHEN NEW.action = 'BR12_CUSTODY_EXCEPTION_REQUESTED' THEN
    SELECT cross_company_custody_authority_role INTO v_role FROM company_policy_config WHERE company_id = co;
    PERFORM ntf_task(co, v_role, NULL, act, 'CUSTODY_EXCEPTION_APPROVAL', 'Cross-company receipt to approve', ntf_rma_label(eid),
                     'br12_return_cases', eid, ntf_case_link(v_role, 'RETURN', eid), k || ':' || NEW.id);
  WHEN NEW.action = 'BR12_RETURN_RECEIPT_VERIFIED' THEN
    FOR r IN SELECT rl.id, it.item_code FROM br12_receipt_lines rl JOIN br12_return_receipts rr ON rr.id = rl.receipt_id
               JOIN br12_return_lines l ON l.id = rl.return_line_id LEFT JOIN fdn_item_master it ON it.id = l.item_id
              WHERE rr.return_case_id = eid AND rl.status = 'QUARANTINED' LOOP
      PERFORM ntf_task(co, 'ENGINEER', NULL, act, 'RETURN_TO_INSPECT', 'Returned goods to quality-check',
                       ntf_rma_label(eid) || COALESCE(' · ' || btrim(r.item_code), ''), 'br12_receipt_lines', r.id,
                       '/jobs/returns/inspect/' || eid || '/' || r.id, 'RETURN_TO_INSPECT:' || r.id);
    END LOOP;
  WHEN NEW.action = 'BR12_INSPECTION_RECORDED' THEN
    PERFORM ntf_task(co, 'PURCHASE', NULL, act, 'RETURN_DISPOSITION', 'Return inspected: decide the disposition', ntf_rma_label(eid),
                     'br12_return_cases', eid, '/p/returns/' || eid, k || ':' || NEW.id);
  WHEN NEW.action LIKE 'BR12\_DISPOSITION\_%' THEN
    SELECT registered_by_id INTO v_emp FROM br12_return_cases WHERE id = eid;
    IF NEW.action IN ('BR12_DISPOSITION_CREDIT', 'BR12_DISPOSITION_REFUND') THEN
      PERFORM ntf_task(co, 'FINANCE', NULL, act, 'RETURN_CREDIT', 'Return credit note to issue', ntf_rma_label(eid),
                       'br12_return_cases', eid, '/f/returns/' || eid, k || ':' || NEW.id);
    END IF;
    PERFORM ntf_task(co, NULL, v_emp, act, 'RETURN_OUTCOME_TO_SEND', 'Return outcome decided: tell the customer', ntf_rma_label(eid),
                     'br12_return_cases', eid, '/s/returns/' || eid, k || ':' || NEW.id || ':SALES');
  WHEN NEW.action = 'BR12_CREDIT_NOTE_ISSUED' THEN
    PERFORM ntf_task(co, 'FINANCE', NULL, NULL, 'RETURN_REFUND', 'Return credit note issued: post the refund', ntf_rma_label(eid),
                     'br12_return_cases', eid, '/f/returns/' || eid, k || ':' || NEW.id);
  WHEN NEW.action = 'BR12_ADVANCE_REPLACEMENT_REQUESTED' THEN
    v_role := ntf_br09_role(co, 'REPLACEMENT_APPROVAL');
    PERFORM ntf_task(co, v_role, NULL, act, 'ADVANCE_REPLACEMENT_APPROVAL', 'Advance replacement to approve', ntf_rma_label(eid),
                     'br12_return_cases', eid, ntf_case_link(v_role, 'RETURN', eid), k || ':' || NEW.id);
  -- ======================= supplier returns (BR-13)
  WHEN NEW.action = 'BR13_SUPPLIER_RETURN_REGISTERED' THEN
    SELECT supplier_return_authority_role INTO v_role FROM company_policy_config WHERE company_id = co;
    PERFORM ntf_task(co, v_role, NULL, act, 'SUPPLIER_RETURN_APPROVAL', 'Supplier return awaiting decision', ntf_srn_label(eid),
                     'br13_cases', eid, ntf_case_link(v_role, 'SUPPLIER_RETURN', eid), k);
    FOR r IN SELECT cl.id FROM br13_case_lines cl WHERE cl.case_id = eid AND cl.reason_code = 'WARRANTY_DEFECT' LOOP
      PERFORM ntf_task(co, 'ENGINEER', NULL, act, 'SUPPLIER_OPINION', 'Supplier return: engineer opinion needed', ntf_srn_label(eid),
                       'br13_case_lines', r.id, '/jobs/returns/opinion/' || eid || '/' || r.id, 'SUPPLIER_OPINION:' || r.id);
    END LOOP;
  WHEN NEW.action IN ('BR13_SUPPLIER_RETURN_APPROVED', 'BR13_SUPPLIER_RETURN_REJECTED', 'BR13_SUPPLIER_RETURN_HOLD') THEN
    SELECT registered_by_id INTO v_emp FROM br13_cases WHERE id = eid;
    IF NEW.action = 'BR13_SUPPLIER_RETURN_APPROVED' THEN
      PERFORM ntf_task(co, 'PURCHASE', NULL, NULL, 'SUPPLIER_RETURN_TO_SHIP', 'Supplier return authorised: pack and hand over', ntf_srn_label(eid),
                       'br13_cases', eid, '/p/returns/supplier/' || eid, k);
      PERFORM ntf_task(co, 'PURCHASE', NULL, NULL, 'SUPPLIER_REMEDY_TO_RECORD', 'Supplier return authorised: record the remedy', ntf_srn_label(eid),
                       'br13_cases', eid, '/p/returns/supplier/' || eid, k || ':REMEDY');
    ELSE
      PERFORM ntf_alert(co, v_emp, act, 'SUPPLIER_RETURN_DECIDED',
        CASE NEW.action WHEN 'BR13_SUPPLIER_RETURN_REJECTED' THEN 'Supplier return rejected' ELSE 'Supplier return on hold' END,
        ntf_srn_label(eid), 'br13_cases', eid, '/p/returns/supplier/' || eid, k || ':' || NEW.id);
    END IF;
  WHEN NEW.action = 'BR13_OUTWARD_HANDED_OVER' THEN
    PERFORM ntf_task(co, 'PURCHASE', NULL, NULL, 'SUPPLIER_ACK_TO_RECORD', 'Goods handed to the supplier: record their acknowledgement',
                     ntf_srn_label(eid), 'br13_cases', eid, '/p/returns/supplier/' || eid, k || ':' || NEW.id);
  WHEN NEW.action = 'BR13_SUPPLIER_ACKNOWLEDGEMENT' THEN
    PERFORM ntf_task(co, 'PURCHASE', NULL, NULL, 'SUPPLIER_REMEDY_TO_RECORD', 'Supplier acknowledged: record the remedy',
                     ntf_srn_label(eid), 'br13_cases', eid, '/p/returns/supplier/' || eid, k || ':' || NEW.id);
  WHEN NEW.action = 'BR13_DISPUTE_RAISED' THEN
    PERFORM ntf_task(co, 'PURCHASE', NULL, NULL, 'SUPPLIER_DISPUTE', 'Supplier dispute to resolve', ntf_srn_label(eid),
                     'br13_cases', eid, '/p/returns/supplier/' || eid, k || ':' || NEW.id);
  WHEN NEW.action LIKE 'BR13\_REMEDY\_%' OR NEW.action = 'BR13_SETTLEMENT_APPROVED' THEN
    SELECT supplier_refund_authority_role INTO v_role FROM company_policy_config WHERE company_id = co;
    PERFORM ntf_task(co, v_role, NULL, act, 'SUPPLIER_INVOICE_TO_REGISTER', 'Register the supplier invoice for a return credit',
                     ntf_srn_label(eid), 'br13_cases', eid, ntf_case_link(v_role, 'SUPPLIER_RETURN', eid), k || ':' || NEW.id);
    PERFORM ntf_task(co, 'PURCHASE', NULL, NULL, 'SUPPLIER_AP_TO_REQUEST', 'Raise the AP request for the supplier credit / refund',
                     ntf_srn_label(eid), 'br13_cases', eid, '/p/returns/supplier/' || eid, k || ':' || NEW.id || ':AP');
    IF NEW.action = 'BR13_REMEDY_PARTIAL_SETTLEMENT' THEN
      SELECT supplier_writeoff_authority_role INTO v_role FROM company_policy_config WHERE company_id = co;
      PERFORM ntf_task(co, v_role, NULL, act, 'SUPPLIER_SETTLEMENT_APPROVAL', 'Partial settlement to approve', ntf_srn_label(eid),
                       'br13_cases', eid, ntf_case_link(v_role, 'SUPPLIER_RETURN', eid), k || ':' || NEW.id || ':SET');
    END IF;
    PERFORM ntf_task(co, 'PURCHASE', NULL, NULL, 'SUPPLIER_RETURN_TO_CLOSE', 'Supplier return complete: close it', ntf_srn_label(eid),
                     'br13_cases', eid, '/p/returns/supplier/' || eid, 'SUPPLIER_RETURN_TO_CLOSE:' || eid);
  WHEN NEW.action = 'BR08_SUPPLIER_INVOICE_REGISTERED' THEN
    FOR r IN SELECT c.id FROM br08_supplier_invoice_refs i JOIN br13_cases c ON c.po_id = i.po_id WHERE i.id = eid LOOP
      PERFORM ntf_task(co, 'PURCHASE', NULL, NULL, 'SUPPLIER_AP_TO_REQUEST', 'Supplier invoice registered: raise the AP request',
                       ntf_srn_label(r.id), 'br13_cases', r.id, '/p/returns/supplier/' || r.id, k || ':' || r.id);
    END LOOP;
  WHEN NEW.action = 'BR13_AP_REQUESTED' THEN
    SELECT supplier_refund_authority_role INTO v_role FROM company_policy_config WHERE company_id = co;
    SELECT q.id INTO v_id FROM br13_ap_requests q WHERE q.case_id = eid AND q.status = 'REQUESTED' ORDER BY q.requested_at DESC LIMIT 1;
    PERFORM ntf_task(co, v_role, NULL, act, 'SUPPLIER_AP_TO_POST', 'Supplier AP request to post', ntf_srn_label(eid),
                     'br13_cases', eid, CASE v_role WHEN 'FINANCE' THEN '/f/supplier-ap?request=' || v_id END, k || ':' || NEW.id);
  WHEN NEW.action = 'BR08_SUPPLIER_AP_POSTED' THEN
    SELECT q.case_id INTO v_id FROM br08_supplier_ap_postings p JOIN br13_ap_requests q ON q.id = p.ap_request_id WHERE p.id = eid;
    PERFORM ntf_task(co, 'PURCHASE', NULL, NULL, 'SUPPLIER_RETURN_TO_CLOSE', 'Supplier AP posted: close the supplier return',
                     ntf_srn_label(v_id), 'br13_cases', v_id, '/p/returns/supplier/' || v_id, 'SUPPLIER_RETURN_TO_CLOSE:' || v_id);
  WHEN NEW.action = 'BR10_GRANT_CREATED' THEN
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

-- BR-05 audits into its own table: a customer's response to a repair quote goes to Purchase.
CREATE OR REPLACE FUNCTION ntf_on_br05_audit()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE v_type text; v_quote uuid;
BEGIN
  IF NEW.event_code = 'BR05_QUOTE_RESPONSE_RECORDED' AND NEW.job_id IS NOT NULL THEN
    SELECT e.response_type, rv.quote_id INTO v_type, v_quote FROM br05_customer_response_events e
      JOIN br05_quote_revision_refs f ON f.id = e.quote_revision_id
      JOIN br04_customer_quote_revisions rv ON rv.id = f.source_br04_quote_id WHERE e.id = NEW.entity_id;
    IF v_type IN ('ACCEPTED', 'PARTIAL_ACCEPTANCE') THEN
      PERFORM ntf_task(NEW.company_id, 'PURCHASE', NULL, NEW.actor_id, 'QUOTE_ACCEPTED',
        CASE v_type WHEN 'ACCEPTED' THEN 'Customer accepted the quote: authorise the job' ELSE 'Customer partly accepted the quote: authorise the job' END,
        (SELECT quote_number FROM br04_customer_quotes WHERE id = v_quote) || ' · ' || ntf_job_label(NEW.job_id),
        'service_jobs', NEW.job_id, '/p/jobs/' || NEW.job_id || '/authorisation', 'QUOTE_ACCEPTED:' || NEW.entity_id);
    ELSIF v_type IN ('COUNTER_OFFER', 'TECHNICAL_QUERY') THEN
      PERFORM ntf_task(NEW.company_id, 'PURCHASE', NULL, NEW.actor_id, 'QUOTE_QUERY',
        CASE v_type WHEN 'COUNTER_OFFER' THEN 'Customer counter-offer on a quote' ELSE 'Customer question on a quote' END,
        (SELECT quote_number FROM br04_customer_quotes WHERE id = v_quote) || ' · ' || ntf_job_label(NEW.job_id),
        'br04_customer_quotes', v_quote, '/p/quotes/' || v_quote, 'QUOTE_QUERY:' || NEW.entity_id);
    END IF;
  END IF;
  RETURN NULL;
EXCEPTION WHEN OTHERS THEN
  RAISE WARNING 'notification for % % skipped: %', NEW.event_code, NEW.entity_id, SQLERRM;
  RETURN NULL;
END $$;

CREATE TRIGGER trg_ntf_on_br05_audit AFTER INSERT ON br05_audit_events FOR EACH ROW EXECUTE FUNCTION ntf_on_br05_audit();

-- Alerts already in the bell whose work is done are resolved now.
SELECT ntf_resolve_stale(id) FROM legal_entities;
