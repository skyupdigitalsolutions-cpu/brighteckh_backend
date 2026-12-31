// Next step for a repair job (Service / Repair): assign -> custody -> inspection -> review -> material request -> quote -> customer
// response -> authorisation -> parts (recheck / release / reserve / PO / issue) -> repair -> report -> test -> handoff -> dispatch
// release -> dispatch -> invoice -> payment. Read-only. Every rule mirrors a DB guard / service check or the 051 handoff rule that
// drives the nav badges (ntf_task_pending), cited per step; nothing here decides a business rule.
//
// The commercial chain (quote -> authorisation -> parts) and the technical chain (repair -> test) can be open at the same time (the DB
// lets a labour-only repair start before the customer authorises, 038). The upstream step is `primary`, the other open steps are `also`.
import { ForbiddenException, NotFoundException } from '@nestjs/common';
import type { PoolClient } from 'pg';
import { NextStepResponse, NextStepTask, plural, respond, stages, task, type BlockerIn } from './next-step.types';
import { repairInvoiceTerms, repairInvoiceTermsFix } from '../../common/preflight/repair-invoice-terms';

interface Actor { id: string; role: string; companyId: string }

const OUTCOME_LABEL: Record<string, string> = {
  REPAIR_REQUIRED: 'repair required', NO_FAULT_FOUND: 'no fault found', NOT_REPAIRABLE: 'not repairable',
  EXTERNAL_REPAIR_REQUIRED: 'external repair required', FURTHER_INSPECTION_REQUIRED: 'further inspection required',
};

/** br07_repair_start_blocker text -> who fixes it (the engineer themself, or Purchase). */
function repairStartFix(reason: string, jobId: string): BlockerIn {
  if (/confirm the parts/i.test(reason)) {
    return { reason, fix: 'The engineer confirms the parts received on the Repair › Material screen.', fix_role: 'ENGINEER',
      fix_key: 'ACK_PARTS', fix_label: 'Confirm parts', fix_href: `/jobs/${jobId}/repair/material` };
  }
  if (/not issued yet/i.test(reason)) {
    return { reason, fix: 'Purchase issues the reserved parts to the engineer on the job\'s Repair & test tab.', fix_role: 'PURCHASE',
      fix_key: 'ISSUE_PARTS', fix_label: 'Issue parts', fix_href: `/p/jobs/${jobId}/repair-test` };
  }
  if (/open test result/i.test(reason)) {
    return { reason, fix: 'The engineer records the result of the open test cycle first.', fix_role: 'ENGINEER',
      fix_key: 'RECORD_TEST_RESULT', fix_label: 'Record test result', fix_href: `/jobs/${jobId}/repair/test` };
  }
  if (/STOP/.test(reason)) {
    return { reason, fix: 'There is no next step after a STOP decision yet (returning the unit unrepaired is an open decision).', fix_role: null };
  }
  return { reason, fix: 'Purchase checks the job\'s Repair & test tab.', fix_role: 'PURCHASE', fix_href: `/p/jobs/${jobId}/repair-test` };
}

export async function jobNextStep(c: PoolClient, id: string, actor: Actor): Promise<NextStepResponse> {
  const j = (await c.query(`
    SELECT j.id, j.company_id, j.job_number, j.status, ir.customer_id, cu.customer_name, cu.status AS customer_status, cu.gstin AS customer_gstin, cu.state_code AS customer_state,
           asm.status AS assembly_status, asm.assembly_name,
           ca.id AS asg_id, ca.engineer_id, ca.response, en.full_name AS engineer_name, en.is_active AS engineer_active,
           ca.external_engineer_id AS ext_id, xe.full_name AS ext_name,
           (ca.external_engineer_id IS NOT NULL AND EXISTS (SELECT 1 FROM br03_inspection_report_versions v JOIN br03_inspection_reports rr ON rr.id = v.report_id
              JOIN job_assignments va ON va.id = v.assignment_id
             WHERE rr.job_id = j.id AND v.version_status = 'ACCEPTED' AND va.external_engineer_id = ca.external_engineer_id)) AS ext_inspected,
           CASE WHEN ca.external_engineer_id IS NOT NULL THEN br07_external_release_blocker(j.id) END AS ext_release_blocker,
           EXISTS (SELECT 1 FROM br03_custody_acknowledgements k WHERE k.assignment_id = ca.id) AS custody,
           EXISTS (SELECT 1 FROM br03_inspection_sessions s WHERE s.job_id = j.id AND s.assignment_id = ca.id) AS insp_session,
           r.status AS report_status, r.latest_outcome,
           (SELECT COALESCE(h.hold_note, h.hold_reason) FROM job_hold_events h WHERE h.job_id = j.id ORDER BY h.started_at DESC LIMIT 1) AS hold_reason,
           (SELECT o.id FROM br02_job_outsourcings o WHERE o.job_id = j.id AND o.status IN ('PLANNED', 'SENT', 'IN_PROGRESS') LIMIT 1) AS live_out_id,
           (SELECT o.status FROM br02_job_outsourcings o WHERE o.job_id = j.id AND o.status IN ('PLANNED', 'SENT', 'IN_PROGRESS') LIMIT 1) AS live_out_status,
           (SELECT o.vendor_name_snapshot FROM br02_job_outsourcings o WHERE o.job_id = j.id AND o.status IN ('PLANNED', 'SENT', 'IN_PROGRESS') LIMIT 1) AS live_out_vendor,
           EXISTS (SELECT 1 FROM br02_job_outsourcings o WHERE o.job_id = j.id AND o.status = 'RECEIVED_BACK') AS out_received,
           (le.doc_prefix IS NULL OR le.gstin IS NULL OR le.state_code IS NULL OR le.registered_address IS NULL
             OR le.bank_name IS NULL OR le.bank_account_no IS NULL OR le.bank_ifsc IS NULL) AS profile_incomplete,
           cfg.customer_approval_authority_role AS customer_approver
      FROM service_jobs j
      JOIN inward_receipts ir ON ir.id = j.inward_id
      JOIN customers cu ON cu.id = ir.customer_id
      JOIN legal_entities le ON le.id = j.company_id
      LEFT JOIN company_policy_config cfg ON cfg.company_id = j.company_id
      LEFT JOIN inward_equipment_units u ON u.id = j.unit_id
      LEFT JOIN inward_equipment_groups g ON g.id = u.group_id
      LEFT JOIN assemblies asm ON asm.id = g.assembly_id
      LEFT JOIN job_assignments ca ON ca.job_id = j.id AND ca.is_current
      LEFT JOIN employees en ON en.id = ca.engineer_id
      LEFT JOIN br02_external_engineers xe ON xe.id = ca.external_engineer_id AND ca.response = 'ACCEPTED'
      LEFT JOIN br03_inspection_reports r ON r.job_id = j.id
     WHERE j.id = $1`, [id])).rows[0];
  if (!j) throw new NotFoundException('Job not found.');
  if (j.company_id !== actor.companyId) throw new ForbiddenException('This job belongs to another company.');

  // every read in ONE round trip (each sub-select returns a JSON array); $1 = job, $2 = company, $3 = customer
  const R = (await c.query(`SELECT
      (SELECT COALESCE(json_agg(x), '[]'::json) FROM (SELECT m.id, m.request_number, m.status, m.submitted_at,
              (SELECT count(*)::int FROM br03_material_request_lines l WHERE l.request_id = m.id) AS lines,
              (SELECT count(*)::int FROM br03_material_change_requests cr WHERE cr.material_request_id = m.id AND cr.review_status = 'PENDING') AS pending_cr
         FROM br03_material_requests m WHERE m.job_id = $1 AND m.status <> 'WITHDRAWN' ORDER BY m.created_at DESC LIMIT 1) x) AS "mrs",
      (SELECT COALESCE(json_agg(x), '[]'::json) FROM (SELECT q.id, q.quote_number, lr.id AS rev_id, lr.revision_no, lr.quote_status, lr.valid_until < current_date AS expired,
              to_char(lr.valid_until, 'DD Mon YYYY') AS valid_until,
              h.assigned_sales_id, se.full_name AS sales_name, (se.is_active AND se.role_code = 'SALES' AND se.company_id = q.company_id) AS sales_active,
              (SELECT e.response_type FROM br05_customer_response_events e JOIN br05_quote_revision_refs f ON f.id = e.quote_revision_id
                WHERE f.source_br04_quote_id = lr.id ORDER BY e.responded_at DESC LIMIT 1) AS response
         FROM br04_customer_quotes q
         JOIN LATERAL (SELECT * FROM br04_customer_quote_revisions r WHERE r.quote_id = q.id ORDER BY r.revision_no DESC LIMIT 1) lr ON true
         LEFT JOIN br04_quote_sales_handoffs h ON h.quote_revision_id = lr.id
         LEFT JOIN employees se ON se.id = h.assigned_sales_id
        WHERE q.job_id = $1 ORDER BY q.created_at DESC LIMIT 1) x) AS "quotes",
      (SELECT COALESCE(json_agg(x), '[]'::json) FROM (SELECT id, authorisation_status, order_job_allocation_id FROM br05_job_authorisations WHERE job_id = $1 AND is_current) x) AS "auth",
      (SELECT COALESCE(json_agg(x), '[]'::json) FROM (SELECT a.id, a.allocation_status, o.order_status, a.accepted_quote_revision_id,
              ar.quote_status AS alloc_rev_status, ar.valid_until < current_date AS alloc_rev_expired, to_char(ar.valid_until, 'DD Mon YYYY') AS alloc_rev_valid_until,
              ar.revision_no AS alloc_rev_no
         FROM br05_order_job_allocations a JOIN br05_customer_orders o ON o.id = a.order_id
         JOIN br05_quote_revision_refs arf ON arf.id = a.accepted_quote_revision_id
         JOIN br04_customer_quote_revisions ar ON ar.id = arf.source_br04_quote_id
        WHERE a.job_id = $1 AND a.allocation_status NOT IN ('CANCELLED', 'SUSPENDED') ORDER BY a.created_at DESC LIMIT 1) x) AS "alloc",
      (SELECT COALESCE(json_agg(x), '[]'::json) FROM (SELECT o.order_status, count(*)::int AS n FROM br05_customer_orders o
         WHERE o.company_id = $2 AND o.customer_id = $3 AND o.order_status IN ('RECEIVED', 'VERIFIED') GROUP BY 1) x) AS "orders",
      (SELECT COALESCE(json_agg(x), '[]'::json) FROM (SELECT s.id, s.job_authorisation_id FROM br05_stock_rechecks s WHERE s.job_id = $1 AND s.is_current) x) AS "recheck",
      (SELECT COALESCE(json_agg(x), '[]'::json) FROM (SELECT id, job_authorisation_id, stock_recheck_id FROM br05_job_releases WHERE job_id = $1 AND release_status = 'RELEASED') x) AS "releases",
      (SELECT COALESCE(json_agg(x), '[]'::json) FROM (SELECT l.id, l.required_quantity::numeric AS required, b.br01_item_id AS item_id,
              l.available_store_quantity::numeric AS snapshot,
              COALESCE((SELECT sum(r.reserved_quantity) FROM br05_material_reservations r WHERE r.stock_recheck_line_id = l.id
                          AND r.reservation_status IN ('PROPOSED', 'COMMITTED')), 0)::numeric AS held,
              CASE WHEN b.br01_item_id IS NULL THEN 0 ELSE fdn_allocatable(s.company_id, b.br01_item_id)::numeric END AS allocatable,
              (EXISTS (SELECT 1 FROM br05_material_reservations r WHERE r.stock_recheck_line_id = l.id AND r.reservation_status = 'COMMITTED')
               OR COALESCE((SELECT sum(i.issued_quantity) FROM br07_material_issues i WHERE i.job_id = s.job_id AND i.item_bridge_id = l.item_bridge_id), 0)
                  >= l.required_quantity) AS reserved
         FROM br05_stock_recheck_lines l JOIN br05_stock_rechecks s ON s.id = l.stock_recheck_id
         LEFT JOIN br03_item_catalog_bridge b ON b.id = l.item_bridge_id
        WHERE s.job_id = $1 AND s.is_current ORDER BY l.id) x) AS "reservations",
      (SELECT COALESCE(json_agg(x), '[]'::json) FROM (SELECT (SELECT count(*)::int FROM br05_material_reservations r WHERE r.job_id = $1 AND r.reservation_status = 'COMMITTED'
                 AND NOT EXISTS (SELECT 1 FROM br07_material_issues i WHERE i.br05_material_reservation_id = r.id)) AS to_issue,
              (SELECT count(*)::int FROM br05_material_reservations r
                 LEFT JOIN fdn_inventory_reservations fr ON fr.id::text = r.inventory_reservation_ref
                WHERE r.job_id = $1 AND r.reservation_status = 'COMMITTED'
                  AND NOT EXISTS (SELECT 1 FROM br07_material_issues i WHERE i.br05_material_reservation_id = r.id)
                  AND (fr.status IS DISTINCT FROM 'ACTIVE'
                       OR COALESCE((SELECT sum(b.qty_on_hand) FROM fdn_inventory_balances b JOIN fdn_inventory_locations loc ON loc.id = b.location_id
                                     WHERE b.company_id = fr.company_id AND b.item_id = fr.item_id AND loc.role = 'MAIN_STORE'), 0) < fr.qty)) AS issue_broken,
              (SELECT count(*)::int FROM br07_material_issues i WHERE i.job_id = $1 AND i.posted_at IS NOT NULL AND i.acknowledged_at IS NULL) AS to_ack,
              (SELECT count(*)::int FROM br07_material_issues i WHERE i.job_id = $1) AS issued,
              (SELECT count(*)::int FROM br07_material_issues i WHERE i.job_id = $1 AND i.issue_status <> 'PENDING_POST'
                 AND i.issued_quantity - i.consumed_quantity - i.returned_quantity - i.return_pending_quantity > 0) AS held) x) AS "issues",
      (SELECT COALESCE(json_agg(x), '[]'::json) FROM (SELECT count(*)::int AS n FROM br07_material_returns m WHERE m.job_id = $1 AND m.return_status = 'REQUESTED') x) AS "returns",
      (SELECT COALESCE(json_agg(x), '[]'::json) FROM (SELECT p.id, p.po_number, p.po_status,
              (SELECT g.id FROM br06_grns g WHERE g.po_id = p.id
                 AND EXISTS (SELECT 1 FROM br06_grn_lines l WHERE l.grn_id = g.id AND l.posted_at IS NULL) LIMIT 1) AS open_grn
         FROM br06_supplier_purchase_orders p WHERE p.job_id = $1 AND p.po_status <> 'CANCELLED' ORDER BY p.created_at) x) AS "pos",
      (SELECT COALESCE(json_agg(x), '[]'::json) FROM (SELECT status FROM br07_repair_sessions WHERE job_id = $1 ORDER BY started_at DESC) x) AS "sessions",
      (SELECT COALESCE(json_agg(x), '[]'::json) FROM (SELECT status, current_version_no FROM br07_repair_reports WHERE job_id = $1) x) AS "repairReport",
      (SELECT COALESCE(json_agg(x), '[]'::json) FROM (SELECT id, cycle_no, result,
              EXISTS (SELECT 1 FROM br07_test_failure_reviews v WHERE v.reviewed_test_run_id = t.id) AS reviewed
         FROM br07_test_runs t WHERE t.job_id = $1 ORDER BY cycle_no DESC) x) AS "tests",
      (SELECT COALESCE(json_agg(x), '[]'::json) FROM (SELECT id FROM br07_technical_handoffs WHERE job_id = $1 LIMIT 1) x) AS "handoff",
      (SELECT COALESCE(json_agg(x), '[]'::json) FROM (SELECT 1 FROM br07_test_failure_reviews WHERE job_id = $1 AND decision = 'STOP' LIMIT 1) x) AS "stopRow",
      (SELECT COALESCE(json_agg(x), '[]'::json) FROM (SELECT id FROM br07_dispatch_releases WHERE job_id = $1 LIMIT 1) x) AS "dispatchRel",
      (SELECT COALESCE(json_agg(x), '[]'::json) FROM (SELECT b.id, b.batch_status FROM br08_dispatch_batch_jobs bj JOIN br08_dispatch_batches b ON b.id = bj.batch_id
        WHERE bj.job_id = $1 ORDER BY (b.batch_status = 'DISPATCHED') DESC, b.created_at DESC LIMIT 1) x) AS "batch",
      (SELECT COALESCE(json_agg(x), '[]'::json) FROM (SELECT i.id, i.invoice_number, i.invoice_status, i.total_paise - i.amount_paid_paise AS balance
         FROM br08_invoice_jobs ij JOIN br08_invoices i ON i.id = ij.invoice_id WHERE ij.job_id = $1 AND ij.is_live LIMIT 1) x) AS "invoice",
      (SELECT COALESCE(json_agg(x), '[]'::json) FROM (SELECT 1 FROM br08_job_waivers WHERE job_id = $1 LIMIT 1) x) AS "waiver",
      (SELECT COALESCE(json_agg(x), '[]'::json) FROM (SELECT EXISTS (SELECT 1 FROM br04_stock_checks s WHERE s.job_id = $1 AND s.is_current) AS checked,
              (SELECT count(*)::int FROM br04_shortage_sources s WHERE s.job_id = $1 AND s.shortage_status = 'OPEN') AS open_shortages,
              (SELECT count(DISTINCT ol.id)::int FROM br04_supplier_offer_lines ol
                 JOIN br04_rfq_line_sources ls ON ls.rfq_line_id = ol.rfq_line_id
                 JOIN br04_shortage_sources ss ON ss.id = ls.shortage_source_id
                WHERE ss.job_id = $1 AND ol.technical_status = 'COMPLIANT'
                  AND NOT EXISTS (SELECT 1 FROM br06_po_lines pl JOIN br06_supplier_purchase_orders p ON p.id = pl.po_id
                                   WHERE pl.source_br04_offer_line_id = ol.id AND p.po_status <> 'CANCELLED')) AS orderable_offers,
              (SELECT f.id FROM br04_rfqs f
                 WHERE f.rfq_status IN ('DRAFT', 'SENT')
                   AND EXISTS (SELECT 1 FROM br04_rfq_lines l JOIN br04_rfq_line_sources ls ON ls.rfq_line_id = l.id
                                 JOIN br04_shortage_sources s ON s.id = ls.shortage_source_id WHERE l.rfq_id = f.id AND s.job_id = $1)
                   AND NOT EXISTS (SELECT 1 FROM br04_supplier_offer_headers h WHERE h.rfq_id = f.id)
                 ORDER BY f.created_at DESC LIMIT 1) AS rfq_waiting,
              (SELECT f.rfq_number FROM br04_rfqs f WHERE f.rfq_status = 'DRAFT'
                   AND EXISTS (SELECT 1 FROM br04_rfq_lines l JOIN br04_rfq_line_sources ls ON ls.rfq_line_id = l.id
                                 JOIN br04_shortage_sources s ON s.id = ls.shortage_source_id WHERE l.rfq_id = f.id AND s.job_id = $1)
                   AND NOT EXISTS (SELECT 1 FROM br04_rfq_supplier_invites i WHERE i.rfq_id = f.id)
                 ORDER BY f.created_at DESC LIMIT 1) AS rfq_unsent_number) x) AS "sourcing"`, [id, j.company_id, j.customer_id])).rows[0] as Record<string, any[]>;
  const { mrs, quotes, auth, alloc, orders, recheck, releases, reservations, issues, returns, pos, sessions, repairReport, tests, handoff, stopRow, dispatchRel, batch, invoice, waiver, sourcing } = R;

  // repair-invoice quote checks of br08_build_invoice, known from the allocation onwards (common/preflight/repair-invoice-terms.ts)
  const terms = await repairInvoiceTerms(c, id, { all: true });
  const viewer = { role: actor.role, id: actor.id };
  const base = { kind: 'JOB' as const, id, record_number: j.job_number, status: j.status };
  const P = (tab: string) => `/p/jobs/${id}/${tab}`;
  const E = (path = '') => `/jobs/${id}${path}`;
  const tasks: NextStepTask[] = [];
  const add = (t: Parameters<typeof task>[1]) => tasks.push(task(viewer, t));

  const mr = mrs[0];
  const quote = quotes[0];
  const authorised = auth[0]?.authorisation_status === 'AUTHORISED';
  const needsParts = !!mr && mr.lines > 0 && mr.status !== 'DRAFT';
  const repairDone = sessions.some((s: any) => s.status === 'COMPLETED') || j.out_received;
  const openSession = sessions.find((s: any) => s.status === 'ACTIVE' || s.status === 'PAUSED');
  const reportSubmitted = repairReport[0]?.status === 'SUBMITTED' || (repairReport[0]?.current_version_no ?? 0) > 0;
  const lastTest = tests[0];
  const fails = tests.filter((t: any) => t.result === 'FAIL').length;
  const passed = lastTest?.result === 'PASS';
  const stopped = !!stopRow[0];
  const dispatched = batch[0]?.batch_status === 'DISPATCHED';
  const waived = !!waiver[0];
  const inv = invoice[0];
  const accepted = quote && ['ACCEPTED', 'PARTIAL_ACCEPTANCE'].includes(quote.response ?? '');
  const inspectionAccepted = j.report_status === 'ACCEPTED';
  const engineerId: string | null = j.response === 'ACCEPTED' || j.response === 'PENDING' ? j.engineer_id : null;
  // 063: an EXTERNAL engineer (no login): Purchase records every step for them; no custody, review, test or handoff
  const ext = !!j.ext_id;
  const xname: string = j.ext_name ?? 'the external engineer';
  const eng = ext ? `${xname} (external engineer)` : j.engineer_name ?? 'the engineer';
  // the authorised allocation's invoice outcome (authorised amount = its allocated_pre_tax, copied by authoriseJob)
  const authTerms = authorised ? terms.find((t) => t.allocation_id === auth[0].order_job_allocation_id) ?? null : null;
  const invoiceRefused = !!authTerms?.invoice_blocker && !waived && !invoice[0];
  const termsBlock = (t: { invoice_blocker: string | null; blocker_kind: Parameters<typeof repairInvoiceTermsFix>[0] }): BlockerIn => ({
    reason: t.invoice_blocker!, fix: repairInvoiceTermsFix(t.blocker_kind), fix_role: 'PURCHASE', fix_key: 'REVISE_QUOTE',
    fix_label: 'Revise quote', fix_href: P('quote'),
  });

  const steps = stages([
    { key: 'ASSIGN', label: ext ? 'External engineer assigned' : 'Engineer assigned', done: !!j.asg_id && j.response !== 'DECLINED',
      note: ext ? xname : null },
    { key: 'CUSTODY', label: 'Custody accepted', done: !ext && !!j.custody, skipped: ext },
    { key: 'INSPECTION', label: ext ? 'Inspection (external)' : 'Inspection report',
      done: ext ? !!j.ext_inspected : ['SUBMITTED', 'ACCEPTED'].includes(j.report_status ?? '') },
    { key: 'REVIEW', label: 'Report reviewed', done: ext ? !!j.ext_inspected : inspectionAccepted, note: j.latest_outcome ? OUTCOME_LABEL[j.latest_outcome] ?? null : null },
    { key: 'QUOTE', label: 'Quote sent', done: !!quote && ['SENT', 'ACCEPTED'].includes(quote.quote_status), skipped: waived && !quote },
    { key: 'AUTHORISATION', label: 'Customer authorisation', done: authorised, skipped: waived && !authorised },
    { key: 'PARTS', label: 'Parts issued', done: needsParts && issues[0].issued > 0 && issues[0].to_issue === 0, skipped: !needsParts },
    { key: 'REPAIR', label: ext ? 'Repair result (external)' : 'Repair & report', done: reportSubmitted },
    { key: 'TEST', label: 'Tested & handed off', done: !!handoff[0], skipped: ext && !handoff[0], note: ext ? 'Not needed for an external engineer\'s job' : null },
    { key: 'RELEASE', label: 'Released for dispatch', done: !!dispatchRel[0] },
    { key: 'DISPATCH', label: 'Dispatched', done: dispatched },
    { key: 'INVOICE', label: 'Invoiced', done: !!inv, skipped: waived, blocked: invoiceRefused,
      note: invoiceRefused ? (authTerms!.blocker_kind === 'PARTIAL_ACCEPTANCE' ? 'Will be refused: partly authorised quote' : 'Will be refused: quote needs revising') : null },
    { key: 'PAYMENT', label: 'Paid', done: j.status === 'CLOSED' || inv?.invoice_status === 'PAID', skipped: waived },
  ], j.status === 'ON_HOLD' || stopped, j.status === 'CLOSED' || j.status === 'CANCELLED');

  if (j.status === 'CANCELLED') return respond(base, [], steps, { title: 'Job cancelled', detail: null });
  if (j.status === 'CLOSED') {
    return respond(base, [], steps, { title: 'Job closed', detail: waived ? 'Closed with no charge (waiver).' : 'Invoice paid; the job closed.' });
  }
  if (j.status === 'ON_HOLD') {
    add({ key: 'RESUME_JOB', title: 'Job is on hold', detail: j.hold_reason ? `Reason: ${j.hold_reason}. Resume it to continue.` : 'Resume it to continue.',
      role: 'PURCHASE', label: 'Resume job', href: P('overview') });
    return respond(base, tasks, steps, null);
  }

  // ---------------------------------------------------------------- external vendor (052): the unit is away
  if (j.live_out_id && !ext) {
    if (j.live_out_status === 'PLANNED') {
      add({ key: 'SHIP_TO_VENDOR', title: `Send the unit to ${j.live_out_vendor}`, detail: 'Print the job-work challan and record the dispatch.',
        role: 'PURCHASE', label: 'Ship to vendor', href: `/p/outsourced?id=${j.live_out_id}` });
    } else {
      add({ key: 'RECEIVE_FROM_VENDOR', title: `With ${j.live_out_vendor}: receive the unit back`, detail: 'Record the return when the vendor sends the unit back.',
        role: 'PURCHASE', label: 'Receive back', href: `/p/outsourced?id=${j.live_out_id}` });
      // shipped: the job is OUTSOURCED and br02_job_work_blocker refuses every in-house step until it comes back
      return respond(base, tasks, steps, null);
    }
  }

  // ---------------------------------------------------------------- assignment / custody / inspection (051 JOB_TO_ASSIGN ... INSPECTION_RETURNED)
  if (!j.asg_id || j.response === 'DECLINED' || j.response === 'REASSIGNED') {
    // 052/053: JOB_TO_ASSIGN is not pending while the unit is with an external vendor / engineer
    if (!j.live_out_id) {
      add({ key: 'ASSIGN_ENGINEER', title: j.response === 'DECLINED' ? 'Engineer declined: assign another engineer' : 'Assign an engineer',
        role: 'PURCHASE', label: j.response === 'DECLINED' ? 'Reassign engineer' : 'Assign engineer', href: P('overview') });
    }
    return respond(base, tasks, steps, null);
  }
  if (j.response === 'PENDING') {
    add({ key: 'ACK_CUSTODY', title: `${eng}: confirm you have the unit`, detail: 'Acknowledge custody to start the inspection.',
      role: 'ENGINEER', label: 'Acknowledge custody', href: E(), only_employee_id: engineerId });
    return respond(base, tasks, steps, null);
  }
  // 063: the unit goes to the external engineer (they repair offsite); shown alongside their steps until it is shipped
  const shipToExternal = () => {
    if (ext && j.live_out_status === 'PLANNED' && !dispatchRel[0]) {
      add({ key: 'SHIP_TO_VENDOR', title: `Send the unit to ${xname}`, detail: 'Print the job-work challan and record the dispatch: the external engineer repairs offsite.',
        role: 'PURCHASE', label: 'Ship to engineer', href: `/p/outsourced?id=${j.live_out_id}` });
    }
  };
  if (ext && !j.ext_inspected) {
    if (j.report_status === 'SUBMITTED') {
      add({ key: 'REVIEW_INSPECTION', title: 'Review the previous engineer\'s inspection report', detail: 'It was submitted before the job went to the external engineer.',
        role: 'PURCHASE', label: 'Review report', href: P('inspection') });
    } else {
      add({ key: 'RECORD_EXTERNAL_INSPECTION', title: `Record ${xname}'s inspection`,
        detail: 'Enter what they found, the outcome, a photo and the parts they say are needed. It counts as the job\'s inspection.',
        role: 'PURCHASE', label: 'Record inspection', href: P('repair-test') });
    }
    shipToExternal();
    return respond(base, tasks, steps, null);
  }
  if (!j.report_status || j.report_status === 'DRAFT') {
    if (!j.insp_session) {
      add({ key: 'START_INSPECTION', title: 'Inspect the unit', detail: `${eng} starts the inspection timer, then writes the inspection report.`,
        role: 'ENGINEER', label: 'Start inspection', href: E('/inspect'), only_employee_id: engineerId });
    } else {
      add({ key: 'SUBMIT_INSPECTION', title: 'Submit the inspection report', detail: `${eng} records the findings, photos and outcome.`,
        role: 'ENGINEER', label: 'Write report', href: E('/report'), only_employee_id: engineerId });
    }
    return respond(base, tasks, steps, null);
  }
  if (j.report_status === 'SUBMITTED') {
    add({ key: 'REVIEW_INSPECTION', title: 'Review the inspection report', detail: j.latest_outcome ? `Outcome: ${OUTCOME_LABEL[j.latest_outcome] ?? j.latest_outcome}.` : null,
      role: 'PURCHASE', label: 'Review report', href: P('inspection') });
    return respond(base, tasks, steps, null);
  }
  if (j.report_status === 'RETURNED' || j.report_status === 'AMENDMENT_REQUIRED') {
    add({ key: 'REVISE_INSPECTION', title: 'Revise the inspection report', detail: 'Purchase returned it; see their comment on the report.',
      role: 'ENGINEER', label: 'Revise report', href: E('/report'), only_employee_id: engineerId });
    return respond(base, tasks, steps, null);
  }

  // ---------------------------------------------------------------- inspection ACCEPTED: commercial chain
  const commercial: Parameters<typeof task>[1][] = [];
  const quoteLabel = quote ? `${quote.quote_number} revision ${quote.revision_no}` : '';
  const engineerMustRequest = !ext && j.latest_outcome === 'REPAIR_REQUIRED' && (!mr || mr.status === 'DRAFT') && sessions.length === 0;
  if (ext && j.latest_outcome === 'REPAIR_REQUIRED' && !mr && !reportSubmitted) {
    // 063: the external engineer tells Purchase the parts; Purchase enters them (a material request that drives sourcing)
    commercial.push({ key: 'ADD_EXTERNAL_PARTS', title: `Add the parts ${xname} needs`,
      detail: 'They become a material request Purchase sources (stock check, RFQ). Skip it if the repair needs no parts.',
      role: 'PURCHASE', label: 'Add parts needed', href: P('repair-test') });
  }
  if (engineerMustRequest) {
    // 051 INSPECTION_ACCEPTED: the engineer's next step is the material request (or starting a labour-only repair)
    commercial.push({ key: 'SUBMIT_MR', title: 'Request the parts needed', detail: `${eng} sends the material request to Purchase (or starts the repair if no parts are needed).`,
      role: 'ENGINEER', label: 'Request parts', href: E('/material'), only_employee_id: engineerId });
  }
  // 051 MATERIAL_CHANGE_REQUEST / MATERIAL_REQUEST: Purchase picks up the request; the quote chain below goes on if a quote already exists
  const mrWaiting = !engineerMustRequest && !!mr && (mr.pending_cr > 0 || mr.status === 'SUBMITTED' || mr.status === 'CHANGE_REQUESTED');
  if (mrWaiting && mr.pending_cr > 0) {
    commercial.push({ key: 'DECIDE_MR_CHANGE', title: `Decide the change request on ${mr.request_number}`, role: 'PURCHASE', label: 'Review change',
      href: `/p/requests?mr=${mr.id}&job=${id}` });
  } else if (mrWaiting) {
    commercial.push({ key: 'PROCESS_MR', title: `Start processing ${mr.request_number}`, detail: `${plural(mr.lines, 'part')} requested by ${eng}.`,
      role: 'PURCHASE', label: 'Open request', href: `/p/requests?mr=${mr.id}&job=${id}` });
  }
  if (engineerMustRequest || (mrWaiting && !quote)) {
    // nothing to quote until the engineer's request is in and Purchase has it
  } else if (!quote && !waived) {
    const src = sourcing[0];
    if (needsParts && !src.checked) {
      commercial.push({ key: 'CHECK_STOCK', title: 'Check stock for the requested parts', role: 'PURCHASE', label: 'Check stock', href: P('sourcing') });
    } else if (needsParts && src.open_shortages > 0) {
      commercial.push({ key: 'CREATE_RFQ', title: 'Ask suppliers for the missing parts', detail: `${plural(src.open_shortages, 'part')} short in stock.`,
        role: 'PURCHASE', label: 'Create RFQ', href: P('sourcing') });
    } else if (needsParts && src.rfq_waiting && src.rfq_unsent_number) {
      // 058: an RFQ nobody has been asked on yet -> "Send to supplier" (Supplier Master pick, request logged to the outbox)
      commercial.push({ key: 'SEND_RFQ', title: 'Send the RFQ to suppliers', detail: `${src.rfq_unsent_number} is a draft: pick suppliers from the Supplier Master.`,
        role: 'PURCHASE', label: 'Send to supplier', href: `/p/rfqs/${src.rfq_waiting}?tab=suppliers&action=invite` });
    } else if (needsParts && src.rfq_waiting) {
      commercial.push({ key: 'RECORD_SUPPLIER_QUOTES', title: 'Record the supplier quotes', detail: 'The RFQ is waiting for supplier offers.',
        role: 'PURCHASE', label: 'Open RFQ', href: `/p/rfqs/${src.rfq_waiting}` });
    } else {
      commercial.push({ key: 'CREATE_QUOTE', title: 'Prepare the customer quote', detail: j.latest_outcome ? `Inspection outcome: ${OUTCOME_LABEL[j.latest_outcome] ?? j.latest_outcome}.` : null,
        role: 'PURCHASE', label: 'New quote', href: P('quote') });
    }
  } else if (quote && !authorised) {
    if (quote.quote_status === 'DRAFT') {
      commercial.push({ key: 'RELEASE_QUOTE', title: `Release ${quoteLabel} to Sales`, detail: 'Pick the Sales person who sends it to the customer.',
        role: 'PURCHASE', label: 'Release to Sales', href: P('quote') });
    } else if (quote.quote_status === 'RELEASED_TO_SALES') {
      if (quote.sales_active === false) {
        // 048 safety net: the assignee left; any Sales user can take the quote over
        commercial.push({ key: 'TAKE_OVER_QUOTE', title: `Take over ${quoteLabel}`, detail: `${quote.sales_name ?? 'The assigned Sales person'} is no longer active.`,
          role: 'SALES', label: 'Take over', href: `/s/quotes/${quote.id}` });
      } else {
        commercial.push({ key: 'SEND_QUOTE', title: `Send ${quoteLabel} to the customer`, detail: quote.sales_name ? `Released to ${quote.sales_name}.` : null,
          role: 'SALES', label: 'Send quote', href: `/s/quotes/${quote.id}`, only_employee_id: quote.assigned_sales_id });
      }
    } else if (quote.quote_status === 'SENT' && !accepted) {
      const r = quote.response as string | null;
      const expired = !!quote.expired;
      if (r === 'REJECTED' || r === 'EXPIRED' || expired) {
        commercial.push({ key: 'REVISE_QUOTE', title: r === 'REJECTED' ? 'Customer rejected the quote' : `Quote expired${quote.valid_until ? ` on ${quote.valid_until}` : ''}`,
          detail: 'Issue a revised quote if the customer wants to go ahead.', role: 'PURCHASE', label: 'Revise quote', href: P('quote') });
      } else if (r === 'COUNTER_OFFER' || r === 'TECHNICAL_QUERY') {
        commercial.push({ key: 'REVISE_QUOTE', title: r === 'COUNTER_OFFER' ? 'Customer counter-offer: revise the quote' : 'Customer question on the quote',
          role: 'PURCHASE', label: 'Open quote', href: P('quote') });
        commercial.push({ key: 'RECORD_RESPONSE', title: 'Record the customer\'s answer', role: 'SALES', label: 'Record response',
          href: `/s/quotes/${quote.id}`, only_employee_id: quote.assigned_sales_id });
      } else {
        commercial.push({ key: 'RECORD_RESPONSE', title: 'Record the customer\'s response', detail: `${quoteLabel} was sent; record accept / reject / query.`,
          role: 'SALES', label: 'Record response', href: `/s/quotes/${quote.id}`, only_employee_id: quote.assigned_sales_id });
      }
    }
    if (accepted) {
      // BR-05 authoriseJob order: customer authority (order) VERIFIED -> allocation VERIFIED -> authorise (quote not expired)
      const a = alloc[0];
      const verifiedOrders = orders.find((o: any) => o.order_status === 'VERIFIED')?.n ?? 0;
      const receivedOrders = orders.find((o: any) => o.order_status === 'RECEIVED')?.n ?? 0;
      if (!a) {
        if (verifiedOrders > 0) {
          commercial.push({ key: 'ALLOCATE_ORDER', title: 'Allocate the customer order to this job', detail: `The customer accepted ${quoteLabel}.`,
            role: 'PURCHASE', label: 'Allocate order', href: P('authorisation') });
        } else if (receivedOrders > 0) {
          commercial.push({ key: 'VERIFY_AUTHORITY', title: 'Verify the customer\'s PO / job order', role: 'PURCHASE', label: 'Verify authority', href: P('authorisation') });
        } else {
          commercial.push({ key: 'RECORD_AUTHORITY', title: 'Record the customer\'s PO, job order or email', detail: `The customer accepted ${quoteLabel}; their written authority is needed before the job is authorised.`,
            role: 'PURCHASE', label: 'Record authority', href: P('authorisation') });
        }
      } else if (a.order_status !== 'VERIFIED') {
        commercial.push({ key: 'VERIFY_AUTHORITY', title: 'Verify the customer\'s PO / job order', role: 'PURCHASE', label: 'Verify authority', href: P('authorisation') });
      } else if (a.allocation_status === 'PROPOSED') {
        const at = terms.find((t) => t.allocation_id === a.id);
        commercial.push({ key: 'VERIFY_ALLOCATION', title: 'Verify the order allocation', role: 'PURCHASE', label: 'Verify allocation', href: P('authorisation'),
          warning: at?.invoice_blocker ? termsBlock(at) : null });
      } else {
        const at = terms.find((t) => t.allocation_id === a.id);
        commercial.push({ key: 'AUTHORISE_JOB', title: 'Authorise the job', detail: `Customer order verified against ${quoteLabel}.`, role: 'PURCHASE', label: 'Authorise',
          href: P('authorisation'), warning: at?.invoice_blocker ? termsBlock(at) : null,
          blocker: !['SENT', 'ACCEPTED'].includes(a.alloc_rev_status) ? {
            reason: `The order is allocated against ${quote.quote_number} revision ${a.alloc_rev_no}, which is ${String(a.alloc_rev_status).toLowerCase().replace(/_/g, ' ')}; only a quote sent to the customer can authorise the job.`,
            fix: 'Purchase allocates the customer order to the latest sent revision (record a new customer order if this one is already allocated).',
            fix_role: 'PURCHASE', fix_key: 'ALLOCATE_ORDER', fix_label: 'Open authorisation', fix_href: P('authorisation') }
          : a.alloc_rev_expired ? {
            reason: `${quote.quote_number} revision ${a.alloc_rev_no} expired on ${a.alloc_rev_valid_until}; an expired quote cannot authorise the job.`,
            fix: 'Purchase issues a revised quote and the customer accepts it.', fix_role: 'PURCHASE', fix_key: 'REVISE_QUOTE', fix_label: 'Revise quote', fix_href: P('quote') }
          : quote.expired ? { reason: `The quote expired on ${quote.valid_until}; an expired quote cannot authorise the job.`,
            fix: 'Purchase issues a revised quote and the customer accepts it.', fix_role: 'PURCHASE', fix_key: 'REVISE_QUOTE', fix_label: 'Revise quote', fix_href: P('quote') } : null });
      }
    }
  }

  // ---------------------------------------------------------------- parts after authorisation (BR-05 recheck -> release -> reserve / BR-06 PO -> BR-07 issue)
  if (authorised && needsParts) {
    const curAuth = auth[0].id;
    const rc = recheck.find((r: any) => r.job_authorisation_id === curAuth);
    const rel = releases.find((r: any) => r.job_authorisation_id === curAuth);
    if (!rc) {
      commercial.push({ key: 'RECHECK_STOCK', title: 'Recheck stock for the authorised parts', role: 'PURCHASE', label: 'Recheck stock', href: P('authorisation') });
    } else if (!rel) {
      commercial.push({ key: 'RELEASE_JOB', title: 'Release the job for material', role: 'PURCHASE', label: 'Release job', href: P('authorisation') });
    } else {
      const open = reservations.filter((l: any) => !l.reserved);
      if (open.length) {
        const po = pos.find((p: any) => p.po_status === 'DRAFT') ?? pos.find((p: any) => p.po_status === 'RELEASED')
          ?? pos.find((p: any) => p.open_grn) ?? pos.find((p: any) => ['ACKNOWLEDGED', 'SHIPPED'].includes(p.po_status));
        const coverable = open.filter((l: any) => Number(l.allocatable) >= Number(l.required));
        if (coverable.length) {
          // br05_guard_material_reservation: the line must belong to the RELEASE's recheck, and reserved (proposed + committed) can't pass
          // least(snapshot available, required) -- stock that arrived after the recheck is invisible to it
          const staleRelease = rel.stock_recheck_id !== rc.id;
          const snapShort = coverable.filter((l: any) => Math.min(Number(l.snapshot), Number(l.required)) - Number(l.held) <= 0);
          const reauth: BlockerIn | null = staleRelease || snapShort.length ? {
            reason: staleRelease
              ? 'Stock was rechecked after the job was released, and a reservation must use the recheck the release was made from.'
              : `Stock for ${plural(snapShort.length, 'part')} arrived after the stock recheck; a reservation is capped at what the recheck saw.`,
            fix: 'Purchase authorises the job again, rechecks stock and releases the job, then reserves the parts.',
            fix_role: 'PURCHASE', fix_key: 'AUTHORISE_JOB', fix_label: 'Open authorisation', fix_href: P('authorisation'),
          } : null;
          commercial.push({ key: 'RESERVE_PARTS', title: `Reserve ${plural(coverable.length, 'part')} from stock`, detail: 'Stock is available now.',
            role: 'PURCHASE', label: 'Reserve parts', href: P('authorisation'), blocker: reauth });
        }
        if (po?.po_status === 'DRAFT') {
          commercial.push({ key: 'RELEASE_PO', title: `Release ${po.po_number} to the supplier`, role: 'PURCHASE', label: 'Release PO', href: P('purchase-order') });
        } else if (po?.po_status === 'RELEASED') {
          commercial.push({ key: 'RECORD_PO_ACK', title: `Record the supplier's acknowledgement of ${po.po_number}`, role: 'PURCHASE', label: 'Open PO', href: `/p/orders/${po.id}` });
        } else if (po?.open_grn) {
          commercial.push({ key: 'POST_GRN', title: `Check and post the goods received on ${po.po_number}`, role: 'STORES_QUALITY', label: 'Open GRN', href: `/st/grns/${po.open_grn}` });
        } else if (po) {
          commercial.push({ key: 'RECEIVE_PO', title: `Receive the goods on ${po.po_number}`, role: 'STORES_QUALITY', label: 'Receive', href: `/st/receive/${po.id}` });
        } else if (coverable.length < open.length) {
          // createPo orders from compliant BR-04 supplier offer lines only: none -> ask suppliers first
          commercial.push({ key: 'RAISE_PO', title: 'Raise a supplier PO for the parts not in stock', detail: `${plural(open.length - coverable.length, 'part')} short.`,
            role: 'PURCHASE', label: 'Raise PO', href: P('purchase-order'),
            blocker: sourcing[0].orderable_offers > 0 ? null : {
              reason: 'There is no valid supplier offer to order from: a PO is raised from a supplier quote that Purchase marked valid.',
              fix: 'Purchase asks suppliers for the missing parts (RFQ on the Sourcing tab), records their quotes and marks one valid.',
              fix_role: 'PURCHASE', fix_key: 'CREATE_RFQ', fix_label: 'Open sourcing', fix_href: P('sourcing') } });
        }
      }
    }
  }
  commercial.forEach(add);

  // ---------------------------------------------------------------- technical chain (BR-07)
  if (issues[0].to_issue > 0) {
    // BR-07 issue needs the ledger reservation still ACTIVE and the stock on hand in the main store
    add({ key: 'ISSUE_PARTS', title: `Issue ${plural(issues[0].to_issue, 'reserved part')} to ${eng}`, role: 'PURCHASE', label: 'Issue parts', href: P('repair-test'),
      blocker: issues[0].issue_broken > 0 ? {
        reason: `${plural(issues[0].issue_broken, 'reserved part')} can't be issued: the stock is no longer held for this job in the main store (the reservation was released or the stock adjusted).`,
        fix: 'Purchase authorises the job again, rechecks stock and releases it, then reserves or orders the parts.',
        fix_role: 'PURCHASE', fix_key: 'AUTHORISE_JOB', fix_label: 'Open authorisation', fix_href: P('authorisation') } : null });
  }
  if (issues[0].to_ack > 0 && !ext) {
    add({ key: 'ACK_PARTS', title: 'Confirm the parts you received', detail: `${plural(issues[0].to_ack, 'issue')} waiting for ${eng}.`, role: 'ENGINEER',
      label: 'Confirm parts', href: E('/repair/material'), only_employee_id: engineerId });
  }
  if (returns[0].n > 0 && !ext) {
    add({ key: 'VERIFY_PART_RETURN', title: `Verify ${plural(returns[0].n, 'part return')} from ${eng}`, role: 'PURCHASE', label: 'Verify return', href: P('repair-test') });
  }
  const partsPending = needsParts && (issues[0].issued === 0 || issues[0].to_issue > 0);
  const lastFailUnreviewed = lastTest?.result === 'FAIL' && fails >= 2 && !lastTest.reviewed;
  if (ext) {
    // 063: Purchase records the external engineer's repair result (= the job's repair report); no in-house test / handoff
    if (!reportSubmitted) {
      if (!partsPending) {
        add({ key: 'RECORD_EXTERNAL_REPAIR', title: `Record ${xname}'s repair result`,
          detail: needsParts ? 'Enter the work done and the parts they used.' : 'Enter the work done (no parts were requested).',
          role: 'PURCHASE', label: 'Record repair result', href: P('repair-test') });
      }
    } else if (j.live_out_id && j.live_out_status !== 'PLANNED') {
      add({ key: 'RECEIVE_FROM_VENDOR', title: `Receive the unit back from ${xname}`, detail: 'The repair is recorded: record the return of the unit.',
        role: 'PURCHASE', label: 'Receive back', href: `/p/outsourced?id=${j.live_out_id}` });
    }
    shipToExternal();
    if (reportSubmitted && issues[0].held > 0) {
      add({ key: 'RETURN_EXTERNAL_PARTS', title: `Return the parts ${xname} did not use`, detail: `${plural(issues[0].held, 'issued part')} still with them.`,
        role: 'PURCHASE', label: 'Return to stock', href: P('repair-test') });
    }
  } else if (!j.live_out_id && !engineerMustRequest) {
    if (stopped) {
      add({ key: 'START_REPAIR', title: 'Work on this job was stopped', role: 'ENGINEER', label: 'Open job', href: E(),
        blocker: repairStartFix('Purchase decided to STOP work on this job.', id) });
    } else if (openSession && repairDone) {
      add({ key: 'FINISH_REPAIR', title: 'Finish the repair', detail: `Repair timer is ${openSession.status === 'PAUSED' ? 'paused' : 'running'}; stop it before testing or handing off.`,
        role: 'ENGINEER', label: 'Open repair timer', href: E('/repair/timer'), only_employee_id: engineerId });
    } else if (!repairDone) {
      if (openSession) {
        add({ key: 'FINISH_REPAIR', title: 'Finish the repair', detail: `Repair timer is ${openSession.status === 'PAUSED' ? 'paused' : 'running'}; stop it when the work is done.`,
          role: 'ENGINEER', label: 'Open repair timer', href: E('/repair/timer'), only_employee_id: engineerId });
      } else if (!partsPending) {
        const blocker = (await c.query(`SELECT br07_repair_start_blocker($1, $2) AS b`, [id, j.engineer_id])).rows[0].b as string | null;
        add({ key: 'START_REPAIR', title: 'Repair the unit', detail: needsParts ? 'Parts are with the engineer.' : (authorised ? null : 'No parts requested (labour only).'),
          role: 'ENGINEER', label: 'Start repair', href: E('/repair/timer'), only_employee_id: engineerId,
          blocker: blocker ? repairStartFix(blocker, id) : null });
      }
    } else if (!reportSubmitted) {
      add({ key: 'SUBMIT_REPAIR_REPORT', title: 'Write the repair report', detail: 'Work done, root cause and parts replaced.', role: 'ENGINEER',
        label: 'Write report', href: E('/repair/report'), only_employee_id: engineerId });
    } else if (lastTest && lastTest.result == null) {
      add({ key: 'RECORD_TEST_RESULT', title: `Record the result of test cycle ${lastTest.cycle_no}`, role: 'ENGINEER', label: 'Record result',
        href: E('/repair/test'), only_employee_id: engineerId });
    } else if (lastFailUnreviewed) {
      // 051 TEST_REVIEW: two or more failed cycles -> Purchase reviews before the next cycle (BR-07 open decision 2)
      add({ key: 'REVIEW_TEST_FAILURE', title: `Decide after ${plural(fails, 'failed test')}`, detail: 'Continue lets testing go on; Stop ends repair for this unit.',
        role: 'PURCHASE', label: 'Review failures', href: P('repair-test') });
    } else if (!passed) {
      add({ key: 'START_TEST', title: lastTest ? `Test failed: repair and run test cycle ${lastTest.cycle_no + 1}` : 'Test the repaired unit',
        role: 'ENGINEER', label: lastTest ? 'Next test cycle' : 'Start test', href: E('/repair/test'), only_employee_id: engineerId });
    } else if (!handoff[0]) {
      add({ key: 'HANDOFF', title: 'Hand the tested unit back to Purchase', detail: `Test cycle ${lastTest.cycle_no} passed.`, role: 'ENGINEER',
        label: 'Hand off', href: E('/repair/handoff'), only_employee_id: engineerId });
    }
  }

  // ---------------------------------------------------------------- dispatch / invoice / payment (051 DISPATCH_RELEASE_DUE ... PAYMENT_TO_COLLECT)
  const extReleasable = ext && reportSubmitted && !j.ext_release_blocker && j.live_out_status !== 'PLANNED';
  if ((handoff[0] || extReleasable) && !dispatchRel[0]) {
    add({ key: 'RELEASE_FOR_DISPATCH', title: 'Release the unit for dispatch',
      detail: ext ? `${xname}'s repair is recorded and the unit is back: no in-house test is needed.` : 'The engineer handed off the tested unit.', role: 'PURCHASE',
      label: 'Release for dispatch', href: P('repair-test') });
  } else if (dispatchRel[0] && !dispatched) {
    if (batch[0]) {
      add({ key: 'DISPATCH_BATCH', title: 'Dispatch the batch with this unit', detail: 'Issue the delivery challan and record the dispatch.', role: 'PURCHASE',
        label: 'Open batch', href: `/p/dispatch/${batch[0].id}` });
    } else {
      add({ key: 'ADD_TO_DISPATCH', title: 'Dispatch the unit to the customer', detail: `Add it to a dispatch batch for ${j.customer_name}.`, role: 'PURCHASE',
        label: 'Open dispatch', href: '/p/dispatch' });
    }
  } else if (dispatched && !inv && !waived) {
    // br08_build_invoice: company profile complete; customer + assembly APPROVED (D6); a current AUTHORISED authorisation
    let blocker: BlockerIn | null = null;
    if (j.profile_incomplete) {
      blocker = { reason: 'The company invoicing profile is incomplete (prefix, GSTIN, state, address or bank details).',
        fix: 'A system admin completes the company profile in Settings › Company & tax.', fix_role: 'SYSTEM_ADMIN', fix_label: 'Open company & tax', fix_href: '/a/settings/company' };
    } else if (!authorised) {
      blocker = { reason: 'The job has no customer authorisation, and a repair invoice is built from the authorised quote.',
        fix: 'Purchase records the customer\'s authority and authorises the job (or Sales closes it with no charge).', fix_role: 'PURCHASE',
        fix_key: 'AUTHORISE_JOB', fix_label: 'Open authorisation', fix_href: P('authorisation') };
    } else if (j.assembly_status && j.assembly_status !== 'APPROVED') {
      blocker = { reason: `The equipment model ${j.assembly_name ?? ''} is not approved yet; an invoice needs an approved equipment model.`.replace('  ', ' '),
        fix: 'Purchase approves the equipment model in Stock › Equipment models.', fix_role: 'PURCHASE', fix_label: 'Open equipment models', fix_href: '/p/stock/equipment' };
    } else if (authTerms?.invoice_blocker) {
      blocker = termsBlock(authTerms);
    } else if (j.customer_gstin && !j.customer_state) {
      blocker = { reason: `${j.customer_name} has a GSTIN but no state, and a tax invoice needs the customer's state (place of supply).`,
        fix: 'Sales adds the customer\'s state on the customer record.', fix_role: 'SALES', fix_label: 'Open customers', fix_href: '/s/customers' };
    } else if (j.customer_status !== 'APPROVED') {
      const r = (j.customer_approver ?? 'PURCHASE') as 'PURCHASE';
      blocker = { reason: `${j.customer_name} is not approved yet; an invoice needs an approved customer.`,
        fix: 'The customer approver approves the customer.', fix_role: r, fix_label: 'Open customers',
        fix_href: r === 'PURCHASE' ? `/p/stock/customers?id=${j.customer_id}` : null };
    }
    add({ key: 'RAISE_INVOICE', title: 'Raise the repair invoice', detail: `Dispatched to ${j.customer_name}.`, role: 'FINANCE', label: 'Preview invoice',
      href: `/f/repair-invoices/new/${batch[0].id}`, blocker });
  } else if (inv && inv.invoice_status !== 'PAID' && inv.invoice_status !== 'CANCELLED') {
    add({ key: 'RECORD_PAYMENT', title: `Collect payment for ${inv.invoice_number}`, role: 'FINANCE', label: 'Record payment', href: `/f/repair-invoices/${inv.id}` });
  }

  // authorised against a quote the invoice will refuse (partly accepted / quote-level charges): say so now, not at the invoice
  if (invoiceRefused && !(dispatched && !inv)) {
    add({ key: 'RESOLVE_INVOICE_TERMS', title: authTerms!.blocker_kind === 'PARTIAL_ACCEPTANCE'
        ? 'Invoice will be refused: the job is authorised for part of the quote' : 'Invoice will be refused: the quote needs revising',
      role: 'PURCHASE', label: 'Revise quote', href: P('quote'), blocker: termsBlock(authTerms!) });
  }

  // a NO_FAULT_FOUND / NOT_REPAIRABLE unit can be closed with no charge by Sales (BR-08 waiver, not on a live invoice)
  if (inspectionAccepted && ['NO_FAULT_FOUND', 'NOT_REPAIRABLE'].includes(j.latest_outcome ?? '') && !inv && !waived && quote) {
    add({ key: 'WAIVE_JOB', title: 'Or close it with no charge', detail: 'Sales can waive the charge on a job that is not invoiced.', role: 'SALES',
      label: 'Close with no charge', href: `/s/quotes/${quote.id}` });
  }
  if (!ext && inspectionAccepted && j.latest_outcome === 'EXTERNAL_REPAIR_REQUIRED' && !j.live_out_id && !j.out_received && !repairDone) {
    add({ key: 'SEND_TO_VENDOR', title: 'Send the unit to an external vendor', detail: 'The engineer recommends an external repair.', role: 'PURCHASE',
      label: 'Send to vendor', href: P('repair-test') });
  }

  // nothing left for anyone: the job is waiting on the system (e.g. invoice PAID closes it) -- say so plainly
  return respond(base, tasks, steps, null);
}
