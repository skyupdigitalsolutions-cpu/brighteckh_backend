// Next step for customer returns (BR-12 RETURN_CASE), supplier returns (BR-13 SUPPLIER_RETURN) and warranty cases (BR-09
// SUPPORT_CASE). Each reads the SAME detail view the case page shows (Br12Service / Br13Service / Br09Service.getCase), so a step
// here can never disagree with the screen. Every step mirrors the 051 pending rule of the matching handoff alert
// (ntf_task_pending: RETURN_*, SUPPLIER_*, CASE_TO_ACKNOWLEDGE, WARRANTY_ASSESSMENT, CLAIM_TO_DECIDE, ...) and the case's closure
// blocker function (br12_closure_blocker / br13_closure_blocker / br09_closure_blocker). See CLAUDE.md §4z.
import type { PoolClient } from 'pg';
import { plural, respond, stages, task, type ActRole, type BlockerIn, type NextStepResponse, type NextStepTask, type TaskIn } from './next-step.types';

interface Actor { id: string; role: string; companyId: string }
/* eslint-disable @typescript-eslint/no-explicit-any */
type View = Record<string, any>;

const n = (v: unknown) => Number(v ?? 0);
const ACT_ROLES: readonly string[] = ['PURCHASE', 'SALES', 'FINANCE', 'STORES_QUALITY', 'ENGINEER', 'MANAGEMENT', 'SYSTEM_ADMIN'];
const asRole = (r: unknown): ActRole | null => (typeof r === 'string' && ACT_ROLES.includes(r) ? r as ActRole : null);
const nice = (v: string) => v.replace(/_/g, ' ').toLowerCase();
/** Server text from a closure-blocker function, made readable (the UI's serverText cleans the rest). */
const plain = (s: string) => s.replace(/\s+--\s+/g, ': ').replace(/^./, (c) => c.toUpperCase()).replace(/\.?$/, '.');
const AUTHORISERS = '/a/settings/authorisers';

/** Unconfigured authority: the step is blocked until a system admin assigns the role (CLIENT-UNCONFIRMED config gates). */
const unsetAuthority = (what: string) => ({
  reason: `No one is set up to ${what} for this company yet.`,
  fix: `A system admin assigns the role in Settings › Authorisers.`,
  fix_role: 'SYSTEM_ADMIN' as ActRole, fix_key: 'OPEN_AUTHORISERS', fix_label: 'Open authorisers', fix_href: AUTHORISERS,
});

/** Maker-checker: the employee who registered the record never decides it. */
function makerChecker(t: NextStepTask, actor: Actor, makerId: string | null | undefined): NextStepTask {
  if (!makerId || makerId !== actor.id || t.blocker) return t;
  return { ...t, viewer_can_act: false, detail: [t.detail, `You registered it, so another ${t.role_label} employee decides (maker-checker).`].filter(Boolean).join(' ') };
}

// =============================================================================================== BR-12 customer return
const RMA_HREF: Partial<Record<ActRole, (id: string) => string>> = {
  PURCHASE: (id) => `/p/returns/${id}`, SALES: (id) => `/s/returns/${id}`, FINANCE: (id) => `/f/returns/${id}`, ENGINEER: () => '/jobs/returns',
};
const rmaHref = (role: ActRole | null, id: string) => (role && RMA_HREF[role] ? RMA_HREF[role]!(id) : null);

export async function returnCaseNextStep(db: PoolClient, c: View, actor: Actor): Promise<NextStepResponse> {
  const id = c.id as string;
  const t = (x: TaskIn) => task(actor, x);
  const base = { kind: 'RETURN_CASE' as const, id, record_number: c.rma_number ?? null, status: c.status as string };
  const tasks: NextStepTask[] = [];
  const undecided = c.status === 'REGISTERED' || c.status === 'ON_HOLD';
  const rejected = c.status === 'REJECTED';
  const receipts: View[] = c.receipts ?? [];
  const rlines: View[] = receipts.flatMap((r) => r.lines ?? []);
  const disps: View[] = rlines.flatMap((l) => l.dispositions ?? []);
  const comms: View[] = c.communications ?? [];
  const lastDisp = disps.reduce<string | null>((m, d) => (!m || d.decided_at > m ? d.decided_at : m), null);
  const sentAfter = (kinds: string[], at: string | null) => comms.some((m) => kinds.includes(m.kind) && (!at || new Date(m.sent_at) >= new Date(at)));
  const openQty = (c.lines ?? []).reduce((a: number, l: View) => a + (l.status === 'AUTHORISED' ? n(l.open_qty) : 0), 0);
  const unverified = receipts.filter((r) => r.status === 'RECEIVED');
  const toInspect = rlines.filter((l) => l.status === 'QUARANTINED' && !l.inspection);
  const toDispose = rlines.filter((l) => l.status === 'QUARANTINED' && l.inspection
    && (l.dispositions ?? []).reduce((a: number, d: View) => a + n(d.qty), 0) < n(l.received_qty));
  // br12_closure_blocker: a Sales OUTCOME / CLOSURE message after the last disposition (after the decision when nothing came back)
  const outcomeDue = rejected ? !sentAfter(['REJECTION', 'OUTCOME', 'CLOSURE'], c.decided_at)
    : c.status === 'AUTHORISED' && (disps.length > 0 || (openQty === 0 && receipts.length === 0)) && !sentAfter(['OUTCOME', 'CLOSURE'], lastDisp ?? c.decided_at);
  const rmaRole = asRole(c.config?.rma_authority_role);
  const nothingBack = rejected || (!undecided && openQty === 0 && receipts.length === 0); // every line closed short

  const steps = stages([
    { key: 'REGISTER', label: 'Registered', done: true },
    { key: 'DECIDE', label: 'Authorised', done: !undecided, note: rejected ? 'Rejected' : null },
    { key: 'RECEIVE', label: 'Goods received', done: !undecided && openQty === 0, skipped: rejected },
    { key: 'VERIFY', label: 'Verified into quarantine', done: receipts.length > 0 && unverified.length === 0, skipped: nothingBack },
    { key: 'INSPECT', label: 'Inspected', done: rlines.length > 0 && toInspect.length === 0, skipped: nothingBack },
    { key: 'DISPOSE', label: 'Disposition decided', done: disps.length > 0 && toDispose.length === 0 && toInspect.length === 0, skipped: nothingBack },
    { key: 'HANDOFF', label: 'Credit / replacement done', done: disps.length > 0 && disps.every((d) => d.done), skipped: nothingBack },
    { key: 'OUTCOME', label: 'Customer told', done: !undecided && !outcomeDue && (rejected || disps.length > 0 || (openQty === 0 && receipts.length === 0)) },
    { key: 'CLOSE', label: 'Closed', done: c.status === 'CLOSED' },
  ], false, c.status === 'CLOSED' || c.status === 'CANCELLED');

  if (c.status === 'CLOSED') return respond(base, [], steps, { title: 'Return closed', detail: c.closure_reason ?? null });
  if (c.status === 'CANCELLED') return respond(base, [], steps, { title: 'Return request cancelled', detail: c.cancel_reason ?? null });

  if (undecided) {
    tasks.push(makerChecker(t({
      key: 'DECIDE_RETURN', title: c.status === 'ON_HOLD' ? 'Decide the held return request' : 'Authorise or reject the return request',
      detail: `The authoriser checks the return window and the quantities against what was delivered. ${c.status === 'ON_HOLD' && c.hold_reason ? `On hold: ${c.hold_reason}` : ''}`.trim(),
      role: rmaRole ?? 'PURCHASE', label: 'Authorise / reject', href: rmaHref(rmaRole ?? 'PURCHASE', id),
      blocker: rmaRole ? null : unsetAuthority('authorise customer returns'),
    }), actor, c.registered_by_id));
    return respond(base, tasks, steps.map((s) => (s.key === 'DECIDE' && !rmaRole ? { ...s, state: 'blocked' as const } : s)), null);
  }

  if (!rejected) {
    for (const r of unverified) {
      const missing = (r.lines ?? []).filter((l: View) => !(l.evidence ?? []).some((e: View) => e.evidence_kind === 'RECEIPT_PHOTO')).length;
      tasks.push(t({
        key: 'VERIFY_RETURN_RECEIPT', title: `Verify receipt ${r.receipt_number ?? ''}`.trim(),
        detail: 'Verifying posts the goods into quarantine stock.', role: 'PURCHASE', label: 'Verify receipt', href: rmaHref('PURCHASE', id),
        blocker: missing ? { reason: `${plural(missing, 'line')} on this receipt ${missing === 1 ? 'has' : 'have'} no condition photo.`,
          fix: 'Add one photo per returned line, then verify.', fix_role: 'PURCHASE', fix_key: 'ADD_RECEIPT_PHOTO', fix_label: 'Add photos', fix_href: rmaHref('PURCHASE', id) } : null,
      }));
    }
    if (openQty > 0) {
      tasks.push(t({
        key: 'RECEIVE_RETURN', title: receipts.length ? 'Receive the rest of the returned goods' : 'Receive the returned goods',
        detail: `${openQty} authorised unit${openQty === 1 ? '' : 's'} still to come back. If some will not come back, close the remainder short on the line.`,
        role: 'PURCHASE', label: 'Record receipt', href: rmaHref('PURCHASE', id),
      }));
    }
    if (toInspect.length) {
      tasks.push(t({
        key: 'INSPECT_RETURN', title: `Inspect ${plural(toInspect.length, 'returned line')} in quarantine`,
        detail: 'An engineer records the technical inspection before Purchase decides what happens to the goods.',
        role: 'ENGINEER', label: 'Open returns worklist', href: '/jobs/returns',
      }));
    }
    if (toDispose.length) {
      tasks.push(t({
        key: 'DECIDE_DISPOSITION', title: `Decide what happens to ${plural(toDispose.length, 'inspected line')}`,
        detail: 'Restock, replace, credit, refund, repair or send back to the customer.', role: 'PURCHASE', label: 'Decide disposition', href: rmaHref('PURCHASE', id),
      }));
    }
    for (const d of disps.filter((x) => !x.done)) {
      const cr = d.credit_request;
      // br08_guard_customer_refund (031): refund <= credit-note remainder AND money received on the invoice less refunds already posted
      const refundable = d.disposition === 'REFUND' && cr?.br08_credit_note_id ? Number((await db.query(`
        SELECT GREATEST(0, LEAST(cn.total_paise - COALESCE((SELECT sum(r.amount_paise) FROM br08_customer_refunds r WHERE r.credit_note_id = cn.id), 0),
                                 i.amount_paid_paise - COALESCE((SELECT sum(r.amount_paise) FROM br08_customer_refunds r JOIN br08_credit_notes x ON x.id = r.credit_note_id
                                                                  WHERE x.invoice_id = i.id), 0)))::bigint AS n
          FROM br08_credit_notes cn JOIN br08_invoices i ON i.id = cn.invoice_id WHERE cn.id = $1`, [cr.br08_credit_note_id])).rows[0]?.n ?? 0) : 0;
      const o0 = d.disposition === 'REPLACE' ? d.replacement_outward : null;
      // the replacement ships from main stock: fdn_reserve at dispatch refuses when nothing is free
      const replFree = o0 && o0.status === 'DRAFT' ? Number((await db.query(`SELECT fdn_allocatable($1, $2)::numeric AS n`, [o0.company_id, o0.item_id])).rows[0].n) : null;
      if ((d.disposition === 'CREDIT' || d.disposition === 'REFUND') && cr && !cr.br08_credit_note_id) {
        tasks.push(t({ key: 'ISSUE_RETURN_CREDIT_NOTE', title: 'Issue the sales-return credit note', detail: `Against invoice ${cr.invoice_number ?? ''}.`.trim(),
          role: 'FINANCE', label: 'Issue credit note', href: rmaHref('FINANCE', id) }));
      } else if (d.disposition === 'REFUND' && cr && n(cr.refunded_paise) < n(cr.credit_note_total_paise)) {
        tasks.push(t({ key: 'POST_RETURN_REFUND', title: 'Refund the customer', detail: `Credit note ${cr.credit_note_number ?? ''} is issued; post the bank refund.`.trim(),
          role: 'FINANCE', label: 'Post refund', href: rmaHref('FINANCE', id),
          blocker: refundable > 0 ? null : {
            reason: `Nothing can be refunded yet: the customer has not paid invoice ${cr.invoice_number ?? ''}, and a refund can't exceed what was received.`.replace('  ', ' '),
            fix: 'Finance records the customer\'s payment on the invoice first (or settles the credit outside a refund: open decision).', fix_role: 'FINANCE',
            fix_label: 'Open receipts', fix_href: '/f/receipts' } }));
      } else if (d.disposition === 'REPLACE') {
        const o = d.replacement_outward;
        tasks.push(t({
          key: !o ? 'CREATE_REPLACEMENT_OUTWARD' : o.status === 'DRAFT' ? 'DISPATCH_REPLACEMENT' : 'RECORD_REPLACEMENT_DELIVERY',
          title: !o ? 'Send the replacement to the customer' : o.status === 'DRAFT' ? 'Dispatch the replacement' : 'Record delivery of the replacement',
          detail: !o ? 'Create the replacement outward; it ships from main stock at no charge.' : o.status === 'DRAFT' ? 'Needs the packing photo and the custody handover.' : null,
          role: 'PURCHASE', label: !o ? 'Create outward' : o.status === 'DRAFT' ? 'Dispatch' : 'Record delivery', href: rmaHref('PURCHASE', id),
          blocker: replFree != null && replFree < Number(o.qty) ? {
            reason: `The main store has ${replFree} free of the ${Number(o.qty)} needed for the replacement, so dispatch would be refused.`,
            fix: 'Purchase gets the stock in (supplier PO or a restock), then dispatches.', fix_role: 'PURCHASE', fix_label: 'Open stock', fix_href: '/p/stock',
          } : null,
        }));
      } else if (d.disposition === 'REPAIR_INWARD' && d.repair_link && !d.repair_link.service_job_id) {
        tasks.push(t({ key: 'LINK_REPAIR_JOB', title: 'Link the repair job',
          detail: 'Receive the unit as a new inward (JIN + job) for the same customer, then link that job here.',
          role: 'PURCHASE', label: 'Link job', href: rmaHref('PURCHASE', id) }));
      }
    }
  }
  if (outcomeDue) {
    tasks.push(t({
      key: 'SEND_RETURN_OUTCOME', title: rejected ? 'Tell the customer the return was rejected' : 'Tell the customer the outcome',
      detail: 'Record the message sent to the customer (closure needs it).', role: 'SALES', label: 'Record communication', href: rmaHref('SALES', id),
    }));
  }
  if (!tasks.length) {
    const b = c.closure_blocker as string | null;
    tasks.push(t({
      key: 'CLOSE_RETURN', title: 'Close the return case', detail: 'Closing never changes the sales order, invoice or credit notes.',
      role: 'PURCHASE', label: 'Close case', href: rmaHref('PURCHASE', id),
      blocker: b ? { reason: plain(b), fix: 'Finish the open item above, then close.', fix_role: 'PURCHASE' } : null,
    }));
  }
  // side approvals other roles give while the case runs (listed LAST, after close: closure does not wait for them and a blocked one must never hide the main flow;
  // 051 ADVANCE_REPLACEMENT_APPROVAL / CUSTODY_EXCEPTION_APPROVAL)
  const advRole = asRole(c.config?.advance_replacement_role);
  const pendingAdv = (c.advance_replacements ?? []).filter((a: View) => a.status === 'PENDING');
  if (pendingAdv.length) {
    tasks.push(makerChecker(t({
      key: 'DECIDE_ADVANCE_REPLACEMENT', title: 'Decide the advance replacement request',
      detail: 'A replacement was requested before the returned goods arrive.', role: advRole ?? 'SALES', label: 'Decide',
      href: rmaHref(advRole ?? 'SALES', id), blocker: advRole ? null : unsetAuthority('approve advance replacements'),
    }), actor, pendingAdv[0].requested_by_id));
  }
  const custRole = asRole(c.config?.custody_authority_role);
  if ((c.custody_exceptions ?? []).some((x: View) => x.status === 'PENDING')) {
    tasks.push(t({
      key: 'DECIDE_CUSTODY_EXCEPTION', title: 'Decide the cross-company receipt', role: custRole ?? 'PURCHASE', label: 'Decide',
      href: rmaHref(custRole ?? 'PURCHASE', id), blocker: custRole ? null : unsetAuthority('approve receipts into another company'),
    }));
  }

  return respond(base, tasks, steps, null);
}

// =============================================================================================== BR-13 supplier return
const SRN_HREF: Partial<Record<ActRole, (id: string) => string>> = {
  PURCHASE: (id) => `/p/returns/supplier/${id}`, FINANCE: (id) => `/f/supplier-ap/returns/${id}`, ENGINEER: () => '/jobs/returns',
};
const srnHref = (role: ActRole | null, id: string) => (role && SRN_HREF[role] ? SRN_HREF[role]!(id) : null);

export async function supplierReturnNextStep(db: PoolClient, c: View, actor: Actor): Promise<NextStepResponse> {
  const id = c.id as string;
  const t = (x: TaskIn) => task(actor, x);
  const base = { kind: 'SUPPLIER_RETURN' as const, id, record_number: c.case_number ?? null, status: c.status as string };
  const tasks: NextStepTask[] = [];
  const lines: View[] = c.lines ?? [];
  const physical = lines.filter((l) => l.source_location !== 'NOT_RECEIVED');
  const outwards: View[] = c.outwards ?? [];
  const remedies: View[] = lines.flatMap((l) => (l.remedies ?? []).map((m: View) => ({ ...m, line: l })));
  const undecided = c.status === 'REGISTERED' || c.status === 'ON_HOLD';
  const shipped = physical.every((l) => n(l.handed_over_qty) >= n(l.qty));
  const remedyDue = lines.filter((l) => n(l.remedied_qty) < (l.source_location === 'NOT_RECEIVED' ? n(l.qty) : n(l.handed_over_qty)));
  const ackDue = outwards.filter((o) => o.status === 'HANDED_OVER').flatMap((o) => o.lines ?? [])
    .filter((ol: View) => (ol.acknowledgements ?? []).reduce((a: number, x: View) => a + n(x.accepted_qty) + n(x.rejected_qty) + n(x.disputed_qty), 0) < n(ol.qty));
  const openDisputes = (c.disputes ?? []).filter((d: View) => d.status === 'OPEN');
  const comms: View[] = c.communications ?? [];

  const steps = stages([
    { key: 'REGISTER', label: 'Registered', done: true },
    { key: 'DECIDE', label: 'Authorised', done: !undecided, note: c.status === 'REJECTED' ? 'Rejected' : null },
    { key: 'SHIP', label: 'Handed to supplier', done: !undecided && shipped, skipped: physical.length === 0 },
    { key: 'ACK', label: 'Supplier acknowledged', done: !undecided && shipped && ackDue.length === 0, skipped: physical.length === 0 },
    { key: 'REMEDY', label: 'Remedy agreed', done: !undecided && remedyDue.length === 0 && remedies.length > 0 },
    { key: 'SETTLE', label: 'Credit / replacement received', done: remedies.length > 0 && remedies.every((m) => m.done) },
    { key: 'CLOSE', label: 'Closed', done: c.status === 'CLOSED' },
  ], false, ['CLOSED', 'CANCELLED', 'REJECTED'].includes(c.status));

  if (c.status === 'CLOSED') return respond(base, [], steps, { title: 'Supplier return closed', detail: c.closure_reason ?? null });
  if (c.status === 'CANCELLED') return respond(base, [], steps, { title: 'Supplier return cancelled', detail: null });
  if (c.status === 'REJECTED') return respond(base, [], steps, { title: 'Supplier return rejected', detail: c.decision_reason ?? null });

  const retRole = asRole(c.config?.return_authority_role);
  const opinionDue = lines.filter((l) => l.reason_code === 'WARRANTY_DEFECT' && !(l.engineer_opinions ?? []).length);
  if (undecided) {
    const noPhoto = physical.filter((l) => !(l.evidence ?? []).some((e: View) => e.evidence_kind === 'DEFECT_PHOTO'));
    let blocker: BlockerIn | null = retRole ? null : unsetAuthority('authorise supplier returns');
    if (!blocker && noPhoto.length) {
      blocker = { reason: `${plural(noPhoto.length, 'line')} ${noPhoto.length === 1 ? 'has' : 'have'} no defect photo.`, fix: 'Add a defect photo to every line that goes back to the supplier.',
        fix_role: 'PURCHASE', fix_key: 'ADD_DEFECT_PHOTO', fix_label: 'Add photos', fix_href: srnHref('PURCHASE', id) };
    } else if (!blocker && opinionDue.length) {
      blocker = { reason: `${plural(opinionDue.length, 'warranty-defect line')} still ${opinionDue.length === 1 ? 'needs' : 'need'} an engineer's opinion.`,
        fix: 'An engineer records the opinion from the returns worklist.', fix_role: 'ENGINEER', fix_key: 'RECORD_ENGINEER_OPINION', fix_label: 'Open returns worklist', fix_href: '/jobs/returns' };
    }
    tasks.push(makerChecker(t({
      key: 'DECIDE_SUPPLIER_RETURN', title: c.status === 'ON_HOLD' ? 'Decide the held supplier return' : 'Authorise the supplier return',
      detail: c.status === 'ON_HOLD' && c.hold_reason ? `On hold: ${c.hold_reason}` : 'Authorising reserves the stock that goes back and assigns the return number.',
      role: retRole ?? 'PURCHASE', label: 'Authorise / reject', href: srnHref(retRole ?? 'PURCHASE', id), blocker,
    }), actor, c.registered_by_id));
    if (opinionDue.length && blocker?.fix_role !== 'ENGINEER') {
      tasks.push(t({ key: 'RECORD_ENGINEER_OPINION', title: 'Record the engineer opinion', role: 'ENGINEER', label: 'Open returns worklist', href: '/jobs/returns' }));
    }
    return respond(base, tasks, steps, null);
  }

  // AUTHORISED
  const draft = outwards.find((o) => o.status === 'DRAFT');
  // handover refuses an unpacked line or one with no PACKING_PHOTO (br13 handover, 032)
  const unpacked = draft ? (await db.query(`
    SELECT count(*) FILTER (WHERE ol.packed_at IS NULL)::int AS unpacked,
           count(*) FILTER (WHERE NOT EXISTS (SELECT 1 FROM br13_evidence e WHERE e.outward_line_id = ol.id AND e.evidence_kind = 'PACKING_PHOTO'))::int AS no_photo
      FROM br13_outward_lines ol WHERE ol.outward_id = $1`, [draft.id])).rows[0] : null;
  if (!shipped) {
    tasks.push(t(draft ? {
      key: 'HAND_OVER_OUTWARD', title: `Hand over ${draft.outward_number ?? 'the outward'} to the supplier`,
      detail: unpacked && (unpacked.unpacked || unpacked.no_photo)
        ? `Before handover: ${[unpacked.unpacked ? `${plural(unpacked.unpacked, 'line')} to pack-check` : '', unpacked.no_photo ? `${plural(unpacked.no_photo, 'line')} without a packing photo` : ''].filter(Boolean).join(', ')}.`
        : 'Every line is packed and photographed; handover posts the stock out.',
      role: 'PURCHASE', label: 'Hand over', href: srnHref('PURCHASE', id),
    } : {
      key: 'CREATE_SUPPLIER_OUTWARD', title: 'Send the goods back to the supplier', detail: 'Create the vendor outward for the lines still here.',
      role: 'PURCHASE', label: 'Create outward', href: srnHref('PURCHASE', id),
    }));
  }
  if (ackDue.length) {
    tasks.push(t({ key: 'RECORD_SUPPLIER_ACK', title: 'Record the supplier acknowledgement', detail: 'How much the supplier accepted, rejected or disputes.',
      role: 'PURCHASE', label: 'Record acknowledgement', href: srnHref('PURCHASE', id) }));
  }
  if (openDisputes.length) {
    tasks.push(t({ key: 'RESOLVE_SUPPLIER_DISPUTE', title: `Resolve ${plural(openDisputes.length, 'supplier dispute')}`, role: 'PURCHASE', label: 'Resolve', href: srnHref('PURCHASE', id) }));
  }
  if (remedyDue.length) {
    tasks.push(t({ key: 'RECORD_SUPPLIER_REMEDY', title: 'Record what the supplier will do', detail: 'Replacement, repair, credit, refund or rejection, per line.',
      role: 'PURCHASE', label: 'Record remedy', href: srnHref('PURCHASE', id) }));
  }
  const apRole = asRole(c.config?.ap_authority_role);
  const woRole = asRole(c.config?.writeoff_authority_role);
  const money = remedies.filter((m) => m.amount_paise != null && n(m.amount_paise) > 0 && !m.done);
  if (money.length) {
    const inv = (await db.query(`SELECT 1 FROM br08_supplier_invoice_refs WHERE po_id = $1 LIMIT 1`, [c.po_id])).rowCount;
    if (!inv) {
      tasks.push(t({ key: 'REGISTER_SUPPLIER_INVOICE', title: `Register the supplier's original invoice for ${c.po_number ?? 'the PO'}`,
        detail: 'Credits and refunds are capped against it.', role: apRole ?? 'FINANCE', label: 'Register invoice', href: srnHref(apRole ?? 'FINANCE', id),
        blocker: apRole ? null : unsetAuthority('post supplier credits and refunds') }));
    }
    const unapproved = money.filter((m) => m.remedy_kind === 'PARTIAL_SETTLEMENT' && !m.settlement_approved_at);
    if (unapproved.length) {
      tasks.push(t({ key: 'APPROVE_SETTLEMENT', title: 'Approve the partial settlement (write-off)', role: woRole ?? 'MANAGEMENT', label: 'Approve',
        href: srnHref(woRole ?? 'PURCHASE', id), blocker: woRole ? null : unsetAuthority('approve supplier write-offs') }));
    }
    const toRequest = money.filter((m) => (m.remedy_kind !== 'PARTIAL_SETTLEMENT' || m.settlement_approved_at)
      && (m.ap_requests ?? []).reduce((a: number, q: View) => a + n(q.amount_paise), 0) < n(m.amount_paise));
    if (inv && toRequest.length) {
      const claimBlock = !c.formal_claim ? (c.formal_claim_blocker as string | null) : null;
      tasks.push(t(c.formal_claim ? {
        key: 'REQUEST_SUPPLIER_AP', title: 'Ask Finance to post the supplier credit / refund', role: 'PURCHASE', label: 'Request AP entry', href: srnHref('PURCHASE', id),
      } : {
        key: 'RAISE_FORMAL_CLAIM', title: 'Raise the formal claim on the supplier', detail: 'A credit or refund request needs the formal claim first.',
        role: 'PURCHASE', label: 'Raise claim', href: srnHref('PURCHASE', id),
        blocker: claimBlock ? { reason: plain(claimBlock), fix: 'A system admin switches the Supplier Master live (Settings › Policies) and the PO must name an active supplier.',
          fix_role: 'SYSTEM_ADMIN', fix_key: 'OPEN_POLICIES', fix_label: 'Open policies', fix_href: '/a/settings/policies' } : null,
      }));
    }
  }
  const apPending = (c.ap_requests ?? []).filter((q: View) => q.status === 'REQUESTED');
  for (const q of apPending) {
    tasks.push(t({ key: 'POST_SUPPLIER_AP', title: `Post the supplier ${nice(q.request_kind)}`, role: apRole ?? 'FINANCE', label: 'Post AP entry',
      href: `/f/supplier-ap?request=${q.id}`, blocker: apRole ? null : unsetAuthority('post supplier credits and refunds') }));
  }
  const goodsDue = remedies.filter((m) => ['REPLACEMENT', 'ALTERNATE_PRODUCT', 'SUPPLIER_REPAIR'].includes(m.remedy_kind) && !m.done);
  if (goodsDue.length) {
    tasks.push(t({ key: 'RECEIVE_SUPPLIER_REPLACEMENT', title: 'Receive the replacement from the supplier',
      detail: 'Stores records a replacement GRN on the original PO line and posts it into main stock. (No screen for this yet: see open decision B-145.)',
      role: 'STORES_QUALITY', label: 'Receive replacement', href: null }));
  }
  if (!comms.length) {
    tasks.push(t({ key: 'RECORD_SUPPLIER_COMM', title: 'Record the communication with the supplier', detail: 'Closure needs at least one.',
      role: 'PURCHASE', label: 'Record communication', href: srnHref('PURCHASE', id) }));
  }
  if (!tasks.length) {
    const b = c.closure_blocker as string | null;
    tasks.push(t({ key: 'CLOSE_SUPPLIER_RETURN', title: 'Close the supplier return', role: 'PURCHASE', label: 'Close case', href: srnHref('PURCHASE', id),
      blocker: b ? { reason: plain(b), fix: 'Finish the open item, then close.', fix_role: 'PURCHASE' } : null }));
  }
  return respond(base, tasks, steps, null);
}

// =============================================================================================== BR-09 warranty case
const CASE_HREF: Partial<Record<ActRole, (id: string) => string>> = {
  PURCHASE: (id) => `/p/warranty/${id}`, SALES: (id) => `/s/warranty/${id}`, FINANCE: (id) => `/f/warranty/${id}`,
};
const caseHref = (role: ActRole | null, id: string) => (role && CASE_HREF[role] ? CASE_HREF[role]!(id) : null);

export async function supportCaseNextStep(db: PoolClient, c: View, actor: Actor): Promise<NextStepResponse> {
  const id = c.id as string;
  const t = (x: TaskIn) => task(actor, x);
  const base = { kind: 'SUPPORT_CASE' as const, id, record_number: c.case_number ?? null, status: c.case_status as string };
  const tasks: NextStepTask[] = [];
  const auth = Object.fromEntries((await db.query(`SELECT decision_kind, approver_role_code FROM br09_authority_config WHERE company_id = $1`,
    [actor.companyId])).rows.map((r: { decision_kind: string; approver_role_code: string | null }) => [r.decision_kind, asRole(r.approver_role_code)]));
  const comms: View[] = c.communications ?? [];
  const decision: View | undefined = (c.decisions ?? []).find((d: View) => d.is_current);
  const repeats: View[] = c.repeat_jobs ?? [];
  const assessedJobs = new Set((c.technical_assessments ?? []).map((a: View) => a.repeat_job_id));
  const acked = comms.some((m) => m.comm_type === 'ACKNOWLEDGEMENT');
  const resolutionSent = decision ? comms.some((m) => m.comm_type === 'RESOLUTION' && new Date(m.sent_at) >= new Date(decision.decided_at)) : false;
  const repairOutcome = decision && ['WARRANTY_REPAIR', 'PAID_REPAIR', 'GOODWILL'].includes(decision.resolution);
  // a repeat job is "back with the customer" once it is in a DISPATCHED batch (same rule as br09_closure_blocker)
  const dispatched = new Set(repeats.length ? (await db.query(
    `SELECT bj.job_id FROM br08_dispatch_batch_jobs bj JOIN br08_dispatch_batches b ON b.id = bj.batch_id
      WHERE b.batch_status = 'DISPATCHED' AND bj.job_id = ANY($1::uuid[])`, [repeats.map((r) => r.repeat_job_id)])).rows.map((r: { job_id: string }) => r.job_id) : []);
  const notBack = repeats.filter((r) => !dispatched.has(r.repeat_job_id));
  const closedish = ['CLOSED', 'CANCELLED'].includes(c.case_status);

  const steps = stages([
    { key: 'REGISTER', label: 'Registered', done: true },
    { key: 'MATCH', label: 'Original job matched', done: !!c.original_job_id },
    { key: 'REVIEW', label: 'Under review', done: c.case_status !== 'REGISTERED' },
    { key: 'ASSESS', label: 'Returned unit assessed', done: repeats.length > 0 && repeats.every((r) => assessedJobs.has(r.repeat_job_id)), skipped: !repeats.length && !!decision },
    { key: 'DECIDE', label: 'Claim decided', done: !!decision },
    { key: 'RESOLVE', label: 'Resolution sent', done: resolutionSent },
    { key: 'RETURN', label: 'Unit back with customer', done: repeats.length > 0 && notBack.length === 0, skipped: !repairOutcome },
    { key: 'CLOSE', label: 'Closed', done: c.case_status === 'CLOSED' },
  ], false, closedish);

  if (c.case_status === 'CLOSED') return respond(base, [], steps, { title: 'Warranty case closed', detail: c.closure_reason ?? null });
  if (c.case_status === 'CANCELLED') return respond(base, [], steps, { title: 'Warranty case cancelled', detail: c.cancel_reason ?? null });
  if (c.case_status === 'ON_HOLD') {
    tasks.push(t({ key: 'RESUME_CASE', title: 'Resume the case', detail: c.hold_reason ? `On hold: ${c.hold_reason}` : null, role: 'PURCHASE', label: 'Resume', href: caseHref('PURCHASE', id) }));
    return respond(base, tasks, steps, null);
  }
  // 051 CASE_TO_ACKNOWLEDGE runs alongside Purchase's review
  const ack = !acked ? t({ key: 'ACKNOWLEDGE_CASE', title: 'Acknowledge the complaint to the customer', role: 'SALES', label: 'Record acknowledgement', href: caseHref('SALES', id) }) : null;

  if (!c.original_job_id) {
    tasks.push(t({ key: 'MATCH_ORIGINAL_JOB', title: 'Match the original repair job', detail: 'Matching picks up the original invoice, delivery date and warranty status.',
      role: 'PURCHASE', label: 'Match job', href: caseHref('PURCHASE', id) }));
  } else if (c.case_status === 'REGISTERED') {
    tasks.push(t({ key: 'START_REVIEW', title: 'Start the review', role: 'PURCHASE', label: 'Start review', href: caseHref('PURCHASE', id) }));
  } else if (!decision || c.case_status === 'UNDER_REVIEW') {
    const claimRole = auth.CLAIM_DECISION ?? null;
    const toAssess = repeats.filter((r) => !assessedJobs.has(r.repeat_job_id));
    if (!repeats.length) {
      tasks.push(t({ key: 'LINK_REPEAT_JOB', title: 'Link the returned unit',
        detail: 'When the unit comes back: receive it as a new inward (JIN + job), then link that job here. Without a returned unit only "rejected" or "information only" can be decided.',
        role: 'PURCHASE', label: 'Link returned unit', href: caseHref('PURCHASE', id) }));
    }
    for (const r of toAssess) {
      const eng = (await db.query(`SELECT a.engineer_id, e.full_name FROM job_assignments a JOIN employees e ON e.id = a.engineer_id
                                     WHERE a.job_id = $1 AND a.is_current AND a.response <> 'DECLINED'`, [r.repeat_job_id])).rows[0];
      tasks.push(task(actor, {
        key: 'ASSESS_RETURNED_UNIT', title: `Assess the returned unit (${r.job_number})`, detail: eng ? `${eng.full_name} records the technical assessment.` : null,
        role: 'ENGINEER', label: 'Open assessment', href: `/jobs/warranty/${id}/${r.repeat_job_id}`, only_employee_id: eng?.engineer_id ?? null,
        blocker: eng ? null : { reason: `No engineer is assigned to ${r.job_number}.`, fix: 'Purchase assigns an engineer to the returned unit\'s job.',
          fix_role: 'PURCHASE', fix_key: 'ASSIGN_ENGINEER', fix_label: 'Open the job', fix_href: `/p/jobs/${r.repeat_job_id}/overview` },
      }));
    }
    if (!toAssess.length && (repeats.length || !decision)) {
      tasks.push(t({ key: 'DECIDE_CLAIM', title: 'Decide the claim', detail: decision ? 'The earlier decision was not approved: record a new one.' : null,
        role: claimRole ?? 'PURCHASE', label: 'Decide claim', href: caseHref(claimRole ?? 'PURCHASE', id),
        blocker: claimRole ? null : unsetAuthority('decide warranty claims') }));
    }
  } else {
    // DECIDED: approvals, Finance credit note, resolution message, repair + dispatch back (br09_closure_blocker order)
    const gw = (c.goodwill_approvals ?? []).find((g: View) => g.decision_id === decision.id);
    const rr = (c.refund_replacement_reviews ?? []).find((r: View) => r.decision_id === decision.id);
    if (decision.resolution === 'GOODWILL' && !gw) {
      const role = auth.GOODWILL_APPROVAL ?? null;
      tasks.push(t({ key: 'APPROVE_GOODWILL', title: 'Approve the goodwill decision', role: role ?? 'MANAGEMENT', label: 'Approve / reject',
        href: caseHref(role ?? 'PURCHASE', id), blocker: role ? null : unsetAuthority('approve goodwill') }));
    } else if (['REPLACEMENT', 'REFUND_REVIEW'].includes(decision.resolution) && !rr) {
      const role = (decision.resolution === 'REPLACEMENT' ? auth.REPLACEMENT_APPROVAL : null) ?? auth.REFUND_REPLACEMENT_REVIEW ?? null;
      tasks.push(t({ key: 'REVIEW_REFUND_REPLACEMENT', title: `Review the ${decision.resolution === 'REPLACEMENT' ? 'replacement' : 'refund'}`,
        role: role ?? 'FINANCE', label: 'Approve / reject', href: caseHref(role ?? 'PURCHASE', id),
        blocker: role ? null : unsetAuthority(`approve ${decision.resolution === 'REPLACEMENT' ? 'replacements' : 'refunds'}`) }));
    }
    const cn = (c.credit_note_requests ?? []).find((r: View) => r.request_status === 'REQUESTED');
    if (cn) tasks.push(t({ key: 'FULFIL_CREDIT_NOTE', title: 'Issue the warranty credit note', role: 'FINANCE', label: 'Open credit requests', href: '/f/warranty/credit-requests' }));
    if (!resolutionSent) {
      tasks.push(t({ key: 'SEND_RESOLUTION', title: 'Tell the customer the resolution', detail: `Decision: ${nice(decision.resolution)}.`,
        role: 'SALES', label: 'Record resolution', href: caseHref('SALES', id) }));
    }
    if (repairOutcome) {
      for (const r of notBack) {
        tasks.push(t({ key: 'REPAIR_RETURNED_UNIT', title: `Repair and dispatch ${r.job_number} back`, detail: 'The returned unit follows the normal repair flow; open the job for its next step.',
          role: 'PURCHASE', label: 'Open the job', href: `/p/jobs/${r.repeat_job_id}/overview` }));
      }
    }
    if (!tasks.length) {
      const b = c.closure_blocker as string | null;
      tasks.push(t({ key: 'CLOSE_CASE', title: 'Close the warranty case', role: 'PURCHASE', label: 'Close case', href: caseHref('PURCHASE', id),
        blocker: b ? { reason: plain(b), fix: 'Finish the open item, then close.', fix_role: 'PURCHASE' } : null }));
    }
  }
  if (ack) tasks.push(ack);
  // a repair outcome continues on the returned unit's job (its own Next step)
  const firstJob = notBack[0];
  const cont = repairOutcome && firstJob ? {
    kind: 'JOB' as const, id: firstJob.repeat_job_id, label: firstJob.job_number,
    href_by_role: { PURCHASE: `/p/jobs/${firstJob.repeat_job_id}/overview`, MANAGEMENT: `/mg/jobs/${firstJob.repeat_job_id}`, SALES: `/s/jobs/${firstJob.repeat_job_id}`, ENGINEER: `/jobs/${firstJob.repeat_job_id}` },
  } : null;
  return respond(base, tasks, steps, null, cont);
}
