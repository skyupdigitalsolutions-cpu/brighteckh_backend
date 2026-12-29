import { randomUUID } from 'crypto';
import { Client } from 'pg';
import { api, db, Fixtures, fails, setupFixtures } from './helpers';

/**
 * Mandatory fields of the Returns area: BR-12 customer returns / RMA (+ the BR-11 replacement-outward and BR-08 customer
 * refund adapters) and BR-13 supplier returns (+ BR-06 replacement GRN, BR-08 supplier-AP adapter).
 *
 * Every case sends an otherwise valid body with ONE mandatory field missing (and, for text, blank "   ") and expects 400
 * with the plain message from the DTO ("<Field> is required." or the conditional rule's own text). Path ids are random
 * uuids: the body is validated before the handler runs, so no case / outward / remedy needs to exist. Roles match each
 * route's @Roles (the guard runs before validation). Nothing is written.
 */
type Role = 'sales' | 'purchase' | 'engineer' | 'finance' | 'stores';
type Case = { role: Role; path: string; body: Record<string, unknown>; field: string; msg: RegExp; text?: boolean };

const id = () => randomUUID();
const TODAY = new Date().toISOString().slice(0, 10);
const ROUT = () => `/replacement-outwards/${id()}`;

/** For each listed field: one case with it removed, and (text fields) one with it blank. */
function missing(role: Role, path: string, body: Record<string, unknown>, fields: Record<string, { msg: RegExp; text?: boolean }>): Case[] {
  return Object.entries(fields).map(([field, v]) => ({ role, path, body, field, ...v }));
}
const without = (b: Record<string, unknown>, k: string) => { const { [k]: _, ...rest } = b; return rest; };
/** Nested: "lines.0.reason" style. */
function withoutPath(b: Record<string, unknown>, path: string, blank: boolean): Record<string, unknown> {
  const parts = path.split('.');
  if (parts.length === 1) return blank ? { ...b, [path]: '   ' } : without(b, path);
  const [arr, idx, key] = parts;
  const list = [...(b[arr] as Record<string, unknown>[])];
  list[Number(idx)] = blank ? { ...list[Number(idx)], [key]: '   ' } : without(list[Number(idx)], key);
  return { ...b, [arr]: list };
}

// ---------------------------------------------------------------- BR-12 bodies
const register = {
  customer_id: id(), sales_order_id: id(), case_type: 'DEFECTIVE', source_channel: 'EMAIL', complaint_summary: 'Bulged can',
  lines: [{ sales_order_line_id: id(), qty: 1, reason: 'Bulged can on arrival' }],
};
const receipt = { lines: [{ return_line_id: id(), qty: 1, condition: 'DAMAGED', photos: [{ file_uri: '/api/uploads/x', file_name: 'can.jpg' }] }] };
const disposition = { disposition: 'RESTOCK', qty: 1, reason: 'No fault found' };
const advance = { qty: 1, explanation: 'Line down', customer_consent_uri: '/api/uploads/x', commercial_risk_reference: 'PO 123' };
const outward = { replacement_request_id: id(), dispatch_mode: 'CUSTOMER_PICKUP', recipient_name: 'Stores', destination_address: 'Peenya' };
const refund = { customer_id: id(), amount_paise: 1000, payment_mode: 'NEFT', payment_reference: 'UTR1', refunded_on: TODAY };

const BR12: Case[] = [
  ...missing('sales', '/return-cases', register, {
    customer_id: { msg: /Customer is required/ },
    sales_order_id: { msg: /Sales order is required/ },
    case_type: { msg: /Case type is required/ },
    source_channel: { msg: /Source channel is required/ },
    complaint_summary: { msg: /Complaint summary is required/, text: true },
    'lines.0.sales_order_line_id': { msg: /Line 1: Sales order line is required/ },
    'lines.0.qty': { msg: /Line 1: Qty is required/ },
    'lines.0.reason': { msg: /Line 1: Reason is required/, text: true },
  }),
  ...missing('purchase', `/return-cases/${id()}/decision`, { decision: 'APPROVED', reason: 'ok' }, {
    decision: { msg: /Decision is required/ }, reason: { msg: /Reason is required/, text: true },
  }),
  ...missing('sales', `/return-cases/${id()}/cancel`, { reason: 'duplicate' }, { reason: { msg: /Reason is required/, text: true } }),
  ...missing('purchase', `/return-cases/${id()}/evidence`, { evidence_kind: 'CUSTOMER_PHOTO', file_uri: '/api/uploads/x' }, {
    evidence_kind: { msg: /Evidence kind is required/ }, file_uri: { msg: /File document is required/, text: true },
  }),
  ...missing('purchase', `/return-cases/${id()}/evidence`, { evidence_kind: 'RECEIPT_PHOTO', file_uri: '/api/uploads/x', receipt_line_id: id() }, {
    receipt_line_id: { msg: /Receipt line is required for a receipt photo/ },
  }),
  ...missing('sales', `/return-cases/${id()}/communications`, { kind: 'OUTCOME', channel: 'EMAIL', recipient: 'a@b.c', summary: 'Credit issued' }, {
    kind: { msg: /Kind is required/ }, channel: { msg: /Channel is required/ },
    recipient: { msg: /Recipient is required/, text: true }, summary: { msg: /Summary is required/, text: true },
  }),
  ...missing('purchase', `/return-cases/${id()}/custody-exceptions`, { receiving_company_id: id(), custody_evidence_uri: '/api/uploads/x' }, {
    receiving_company_id: { msg: /Receiving company is required/ }, custody_evidence_uri: { msg: /Custody evidence document is required/, text: true },
  }),
  ...missing('purchase', `/return-cases/${id()}/receipts`, receipt, {
    'lines.0.return_line_id': { msg: /Line 1: Return line is required/ },
    'lines.0.qty': { msg: /Line 1: Qty is required/ },
    'lines.0.condition': { msg: /Line 1: Condition is required/ },
    'lines.0.photos': { msg: /Line 1: Photos is required|condition photo/ },   // mandatory upfront (29 Dec 2026): verify needs it
  }),
  ...missing('purchase', `/return-cases/${id()}/receipts`, { lines: [{ ...receipt.lines[0], photos: [] }] }, {
    'lines.0.photos': { msg: /Line 1: Photos is required|condition photo for each received line/ },   // mandatory upfront (29 Dec 2026)
  }),
  ...missing('engineer', `/return-receipt-lines/${id()}/inspection`, { outcome: 'NO_FAULT', observed_fault: 'none' }, {
    outcome: { msg: /Outcome is required/ }, observed_fault: { msg: /Observed fault is required/, text: true },
  }),
  ...missing('purchase', `/return-lines/${id()}/close-remainder`, { reason: 'not coming' }, { reason: { msg: /Reason is required/, text: true } }),
  ...missing('purchase', `/return-receipt-lines/${id()}/dispositions`, disposition, {
    disposition: { msg: /Disposition is required/ }, qty: { msg: /Qty is required/ }, reason: { msg: /Reason is required/, text: true },
  }),
  ...missing('purchase', `/return-receipt-lines/${id()}/dispositions`, { ...disposition, disposition: 'REJECT', return_to_customer_ref: 'DC 1' }, {
    return_to_customer_ref: { msg: /Return-to-customer reference is required/, text: true },
  }),
  ...missing('sales', `/return-lines/${id()}/advance-replacements`, advance, {
    qty: { msg: /Qty is required/ }, explanation: { msg: /Explanation is required/, text: true },
    customer_consent_uri: { msg: /Customer consent document is required/, text: true },
    commercial_risk_reference: { msg: /Commercial risk reference is required/, text: true },
  }),
  ...missing('sales', `/return-advance-replacements/${id()}/decision`, { decision: 'APPROVED', reason: 'ok' }, {
    decision: { msg: /Decision is required/ }, reason: { msg: /Reason is required/, text: true },
  }),
  ...missing('purchase', `/return-repair-links/${id()}/link`, { service_job_id: id() }, { service_job_id: { msg: /Service job is required/ } }),
  ...missing('purchase', `/return-cases/${id()}/close`, { reason: 'done' }, { reason: { msg: /Reason is required/, text: true } }),
  ...missing('purchase', '/replacement-outwards', outward, {
    replacement_request_id: { msg: /Replacement request is required/ }, dispatch_mode: { msg: /Dispatch mode is required/ },
    recipient_name: { msg: /Recipient name is required/, text: true }, destination_address: { msg: /Destination address is required/, text: true },
  }),
  ...missing('purchase', '/replacement-outwards', { ...outward, dispatch_mode: 'COURIER', carrier_name: 'DTDC' }, {
    carrier_name: { msg: /Carrier name is required for a courier dispatch/, text: true },
  }),
  ...missing('purchase', `${ROUT()}/dispatch`, { packing_photo_uri: '/api/uploads/x', custody_handover_evidence_uri: '/api/uploads/y' }, {
    packing_photo_uri: { msg: /Packing photo document is required/, text: true },
    custody_handover_evidence_uri: { msg: /Custody handover evidence document is required/, text: true },
  }),
  ...missing('purchase', `${ROUT()}/delivery`, { delivered_at: new Date().toISOString(), received_by_name: 'Ravi', pod_uri: '/api/uploads/x' }, {
    delivered_at: { msg: /Delivered at is required/ }, received_by_name: { msg: /Received by name is required/, text: true },
    pod_uri: { msg: /POD document is required/, text: true },
  }),
  ...missing('finance', `/credit-notes/${id()}/refunds`, refund, {
    customer_id: { msg: /Customer is required/ }, amount_paise: { msg: /Amount is required/ },
    payment_mode: { msg: /Payment mode is required/, text: true }, payment_reference: { msg: /Payment reference is required/, text: true },
    refunded_on: { msg: /Refunded on is required/ },
  }),
];

// ---------------------------------------------------------------- BR-13 bodies
const srRegister = {
  po_id: id(), grn_id: id(), problem_description: 'Wrong part',
  lines: [{ grn_line_id: id(), source_location: 'MAIN_STORE', qty: 1, reason_code: 'WRONG_ITEM', narrative: 'Ordered 6ES7',
    defect_photos: [{ file_uri: '/api/uploads/x', file_name: 'defect.jpg' }] }],
};
const remedy = { remedy_kind: 'REPLACEMENT', qty: 1, reason: 'Supplier will replace' };
const invoice = {
  po_id: id(), supplier_invoice_number: 'SI-1', invoice_date: TODAY, currency_code: 'INR', taxable_paise: 100000, tax_paise: 18000,
  document_uri: '/api/uploads/x',
};
const ack = { accepted_qty: 1, acknowledged_on: TODAY, evidence_uri: '/api/uploads/x' };

const BR13: Case[] = [
  ...missing('purchase', '/supplier-returns', srRegister, {
    po_id: { msg: /PO is required/ }, grn_id: { msg: /GRN is required/ },
    problem_description: { msg: /Problem description is required/, text: true },
    'lines.0.grn_line_id': { msg: /Line 1: GRN line is required/ },
    'lines.0.source_location': { msg: /Line 1: Source location is required/ },
    'lines.0.qty': { msg: /Line 1: Qty is required/ },
    'lines.0.reason_code': { msg: /Line 1: Reason code is required/ },
    'lines.0.narrative': { msg: /Line 1: Narrative is required/, text: true },
    'lines.0.defect_photos': { msg: /Line 1: Defect photos is required|defect photo/ },   // mandatory upfront (29 Dec 2026)
  }),
  ...missing('purchase', `/supplier-returns/${id()}/decision`, { decision: 'APPROVED', reason: 'ok' }, {
    decision: { msg: /Decision is required/ }, reason: { msg: /Reason is required/, text: true },
  }),
  ...missing('purchase', `/supplier-returns/${id()}/cancel`, { reason: 'dup' }, { reason: { msg: /Reason is required/, text: true } }),
  ...missing('purchase', `/supplier-returns/${id()}/evidence`, { evidence_kind: 'CORRESPONDENCE', file_uri: '/api/uploads/x' }, {
    evidence_kind: { msg: /Evidence kind is required/ }, file_uri: { msg: /File document is required/, text: true },
  }),
  ...missing('purchase', `/supplier-returns/${id()}/evidence`, { evidence_kind: 'DEFECT_PHOTO', file_uri: '/api/uploads/x', case_line_id: id() }, {
    case_line_id: { msg: /Case line is required for a defect photo/ },
  }),
  ...missing('purchase', `/supplier-returns/${id()}/evidence`, { evidence_kind: 'PACKING_PHOTO', file_uri: '/api/uploads/x', outward_line_id: id() }, {
    outward_line_id: { msg: /Outward line is required for a packing photo/ },
  }),
  ...missing('engineer', `/supplier-return-lines/${id()}/engineer-opinion`, { opinion: 'SUPPLIER_DEFECT', notes: 'Fails at 40C' }, {
    opinion: { msg: /Opinion is required/ }, notes: { msg: /Notes is required/, text: true },
  }),
  ...missing('purchase', `/supplier-returns/${id()}/formal-claim`, { claim_evidence_uri: '/api/uploads/x' }, {
    claim_evidence_uri: { msg: /Claim evidence document is required/, text: true },
  }),
  ...missing('purchase', `/supplier-returns/${id()}/outwards`, { dispatch_mode: 'SUPPLIER_PICKUP', lines: [{ return_line_id: id(), qty: 1 }] }, {
    dispatch_mode: { msg: /Dispatch mode is required/ },
    'lines.0.return_line_id': { msg: /Line 1: Return line is required/ }, 'lines.0.qty': { msg: /Line 1: Qty is required/ },
  }),
  ...missing('purchase', `/supplier-outward-lines/${id()}/pack`, { part_number: 'IT-1', qty: 1 }, {
    part_number: { msg: /Part number is required/, text: true }, qty: { msg: /Qty is required/ },
  }),
  ...missing('purchase', `/supplier-outwards/${id()}/handover`, { collected_by_name: 'Rider', handover_evidence_uri: '/api/uploads/x' }, {
    collected_by_name: { msg: /Collected by name is required/, text: true },
    handover_evidence_uri: { msg: /Handover evidence document is required/, text: true },
  }),
  ...missing('purchase', `/supplier-outwards/${id()}/cancel`, { reason: 'no pickup' }, { reason: { msg: /Reason is required/, text: true } }),
  ...missing('purchase', `/supplier-outward-lines/${id()}/acknowledgements`, ack, {
    acknowledged_on: { msg: /Acknowledged on is required/ }, evidence_uri: { msg: /Evidence document is required/, text: true },
  }),
  ...missing('purchase', `/supplier-outward-lines/${id()}/acknowledgements`, { ...ack, disputed_qty: 1, dispute_note: 'short by 1' }, {
    dispute_note: { msg: /Dispute note is required when a quantity is disputed/, text: true },
  }),
  ...missing('purchase', `/supplier-returns/${id()}/disputes`, { description: 'short' }, { description: { msg: /Description is required/, text: true } }),
  ...missing('purchase', `/supplier-return-disputes/${id()}/resolve`, { resolution: 'agreed' }, { resolution: { msg: /Resolution is required/, text: true } }),
  ...missing('purchase', `/supplier-return-lines/${id()}/remedies`, remedy, {
    remedy_kind: { msg: /Remedy kind is required/ }, qty: { msg: /Qty is required/ }, reason: { msg: /Reason is required/, text: true },
  }),
  ...missing('purchase', `/supplier-return-lines/${id()}/remedies`, { ...remedy, remedy_kind: 'VENDOR_CREDIT', amount_paise: 5000 }, {
    amount_paise: { msg: /Amount is required/ },
  }),
  ...missing('purchase', `/supplier-return-lines/${id()}/remedies`, { ...remedy, remedy_kind: 'PARTIAL_SETTLEMENT', amount_paise: 0 }, {
    amount_paise: { msg: /Amount is required/ },
  }),
  ...missing('purchase', `/supplier-return-remedies/${id()}/ap-requests`, { supplier_invoice_ref_id: id(), amount_paise: 1000 }, {
    supplier_invoice_ref_id: { msg: /Supplier invoice ref is required/ }, amount_paise: { msg: /Amount is required/ },
  }),
  ...missing('purchase', `/supplier-returns/${id()}/communications`, { comm_kind: 'CLAIM_NOTICE', channel: 'EMAIL', summary: 'Claim sent' }, {
    comm_kind: { msg: /Comm kind is required/ }, channel: { msg: /Channel is required/ }, summary: { msg: /Summary is required/, text: true },
  }),
  ...missing('purchase', `/supplier-returns/${id()}/close`, { reason: 'done', review_evidence_uri: '/api/uploads/x' }, {
    reason: { msg: /Reason is required/, text: true }, review_evidence_uri: { msg: /Review evidence document is required/, text: true },
  }),
  ...missing('stores', `/supplier-return-source-lines/${id()}/replacement-grn`, { qty: 1 }, { qty: { msg: /Qty is required/ } }),
  ...missing('finance', '/supplier-invoices', invoice, {
    po_id: { msg: /PO is required/ }, supplier_invoice_number: { msg: /Supplier invoice number is required/, text: true },
    invoice_date: { msg: /Invoice date is required/ }, currency_code: { msg: /Currency code is required/ },
    taxable_paise: { msg: /Taxable is required/ }, tax_paise: { msg: /"Tax is required/ },
    document_uri: { msg: /Supplier invoice document is required/, text: true },
  }),
  ...missing('finance', `/supplier-ap-requests/${id()}/post`, { external_ap_document_ref: 'VCN-1', posted_on: TODAY }, {
    external_ap_document_ref: { msg: /External AP document ref is required/, text: true }, posted_on: { msg: /Posted on is required/ },
  }),
];

describe('Mandatory fields: returns (BR-12 customer + BR-13 supplier, with Finance steps)', () => {
  let c: Client;
  let f: Fixtures;
  const who = (r: Role) => ({ sales: f.sales, purchase: f.purchase, engineer: f.engineer, finance: f.finance, stores: f.stores })[r];

  beforeAll(async () => { c = await db(); f = await setupFixtures(c); });
  afterAll(async () => { await c?.end(); });

  const run = async (k: Case) => {
    fails(await api('post', k.path, who(k.role), withoutPath(k.body, k.field, false)), 400, k.msg);
    if (k.text) fails(await api('post', k.path, who(k.role), withoutPath(k.body, k.field, true)), 400, k.msg);
  };

  it.each(BR12.map((k) => [`${k.path.replace(/[0-9a-f-]{36}/g, ':id')} ${k.field}`, k] as const))('BR-12 %s', async (_n, k) => run(k));
  it.each(BR13.map((k) => [`${k.path.replace(/[0-9a-f-]{36}/g, ':id')} ${k.field}`, k] as const))('BR-13 %s', async (_n, k) => run(k));

  // Conditional fields stay optional when their condition is off (no over-restriction).
  it('optional when not applicable: carrier (non-courier), REJECT ref (other dispositions), receipt line (other evidence), dispute note (no dispute), amount (REPLACEMENT)', async () => {
    const notMsg = async (role: Role, path: string, body: Record<string, unknown>, re: RegExp) => {
      const res = await api('post', path, who(role), body);
      expect(JSON.stringify(res.body?.message ?? res.body)).not.toMatch(re);
    };
    await notMsg('purchase', '/replacement-outwards', outward, /Carrier name/);
    await notMsg('purchase', `/return-receipt-lines/${id()}/dispositions`, disposition, /Return-to-customer reference/);
    await notMsg('purchase', `/return-cases/${id()}/evidence`, { evidence_kind: 'CUSTOMER_PHOTO', file_uri: '/api/uploads/x' }, /Receipt line/);
    await notMsg('purchase', `/supplier-outward-lines/${id()}/acknowledgements`, ack, /Dispute note/);
    await notMsg('purchase', `/supplier-return-lines/${id()}/remedies`, remedy, /Amount/);
    await notMsg('purchase', `/supplier-returns/${id()}/evidence`, { evidence_kind: 'CORRESPONDENCE', file_uri: '/api/uploads/x' }, /Case line|Outward line/);
  });

  it('a vendor credit / supplier refund remedy needs an amount above zero', async () => {
    fails(await api('post', `/supplier-return-lines/${id()}/remedies`, f.purchase, { ...remedy, remedy_kind: 'SUPPLIER_REFUND', amount_paise: 0 }),
      400, /Amount must be more than zero for a vendor credit or supplier refund/);
  });
});
