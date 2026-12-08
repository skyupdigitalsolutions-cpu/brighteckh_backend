import { randomUUID } from 'crypto';
import { Client } from 'pg';
import { api, db, Fixtures, fails, setupFixtures } from './helpers';

/**
 * Mandatory fields of the Sales & supply area: BR-11 product sales (enquiry -> quote -> order -> terms / advance ->
 * reservation -> outward -> POD -> change request -> closure) + its BR-06 sales-sourcing / SALES_ORDER PO and BR-08
 * product-invoice adapters.
 *
 * Every case sends an otherwise valid body with ONE mandatory field missing (and, for text, blank "   ") and expects 400
 * with the plain message from the DTO ("<Field> is required." or the conditional rule's own text). Path ids are random
 * uuids: the body is validated before the handler runs, so no enquiry / order / outward needs to exist. Roles match each
 * route's @Roles (the guard runs before validation). Nothing is written.
 */
type Role = 'sales' | 'purchase' | 'finance';
type Case = { role: Role; path: string; body: Record<string, unknown>; field: string; msg: RegExp; text?: boolean };

const id = () => randomUUID();
const TODAY = new Date().toISOString().slice(0, 10);
const NOW = new Date(Date.now() - 60_000).toISOString();
const DOC = '/api/uploads/x';

function missing(role: Role, path: string, body: Record<string, unknown>, fields: Record<string, { msg: RegExp; text?: boolean }>): Case[] {
  return Object.entries(fields).map(([field, v]) => ({ role, path, body, field, ...v }));
}
const without = (b: Record<string, unknown>, k: string) => { const { [k]: _, ...rest } = b; return rest; };
/** "lines.0.qty" style paths; blank = "   " instead of removing it. */
function withoutPath(b: Record<string, unknown>, path: string, blank: boolean): Record<string, unknown> {
  const parts = path.split('.');
  if (parts.length === 1) return blank ? { ...b, [path]: '   ' } : without(b, path);
  const [arr, idx, key] = parts;
  const list = [...(b[arr] as Record<string, unknown>[])];
  list[Number(idx)] = blank ? { ...list[Number(idx)], [key]: '   ' } : without(list[Number(idx)], key);
  return { ...b, [arr]: list };
}

// ---------------------------------------------------------------- bodies (valid apart from the field under test)
const enquiry = {
  customer_id: id(), enquiry_channel: 'EMAIL', enquiry_details: 'Need 4 drive capacitors',
  lines: [{ product_description: 'Drive capacitor 450V', requested_qty: 4, uom: 'NOS' }],
};
const quote = { enquiry_id: id(), validity_until: TODAY };
const revision = { revision_reason: 'Customer asked for a lower price', validity_until: TODAY };
const quoteLine = { item_id: id(), product_condition: 'NEW', qty: 4, unit_price_paise: 125000 };
const order = { quote_revision_id: id(), lines: [{ quote_line_id: id(), accepted_qty: 4 }] };
const auth = { source_kind: 'ORDER_CONFIRMATION', received_at: NOW, evidence_uri: DOC };
const terms = { advance_kind: 'NOT_REQUIRED', accepted_terms_evidence_uri: DOC };
const sourcing = {
  quantity: 2, supplier_name: 'Acme Electronics', supplier_unit_price: 812.5, supplier_offer_evidence_uri: DOC,
  comparison_evidence_uri: DOC, selected_rank: 1,
};
const outward = {
  customer_id: id(), dispatch_mode: 'CUSTOMER_PICKUP', recipient_name: 'Stores', destination_address: 'Peenya, Bengaluru',
  lines: [{ reservation_request_id: id() }],
};
const delivered = { delivery_status: 'DELIVERED', delivered_qty: 2, received_by_name: 'R. Kumar', delivered_at: NOW, pod_uri: DOC };
const failed = { delivery_status: 'FAILED', remarks: 'Customer site closed' };
const change = { change_kind: 'QTY', reason: 'Customer needs 2 fewer' };
const invoice = { sales_order_id: id(), lines: [{ sales_order_line_id: id(), quantity: 2 }] };

const CASES: Case[] = [
  // 11A enquiry / quote (Sales registers + sends, Purchase prices)
  ...missing('sales', '/sales-enquiries', enquiry, {
    customer_id: { msg: /Customer is required/ },
    enquiry_channel: { msg: /Enquiry channel is required/ },
    enquiry_details: { msg: /Enquiry details is required/, text: true },
    lines: { msg: /Lines is required/ },
    'lines.0.product_description': { msg: /Line 1: Product description is required/, text: true },
    'lines.0.requested_qty': { msg: /Line 1: Requested qty is required/ },
    'lines.0.uom': { msg: /Line 1: UOM is required/, text: true },
  }),
  ...missing('sales', `/sales-enquiries/${id()}/cancel`, { reason: 'Customer bought elsewhere' }, { reason: { msg: /Reason is required/, text: true } }),
  ...missing('purchase', '/sales-quotes', quote, {
    enquiry_id: { msg: /Enquiry is required/ },
    validity_until: { msg: /Validity until is required/, text: true },
  }),
  ...missing('purchase', `/sales-quotes/${id()}/revisions`, revision, {
    revision_reason: { msg: /Revision reason is required/, text: true },
    validity_until: { msg: /Validity until is required/, text: true },
  }),
  ...missing('purchase', `/sales-quote-revisions/${id()}/lines`, quoteLine, {
    item_id: { msg: /Item is required/ },
    product_condition: { msg: /Product condition is required/ },
    qty: { msg: /Qty is required/ },
    unit_price_paise: { msg: /Unit price is required/ },
  }),
  ...missing('sales', `/sales-quote-revisions/${id()}/dispatch`, { channel: 'EMAIL', recipient: 'buyer@customer.example' }, {
    channel: { msg: /Channel is required/ },
    recipient: { msg: /Recipient is required/, text: true },
  }),
  ...missing('sales', `/sales-quote-revisions/${id()}/responses`, { response_kind: 'ACCEPTED' }, {
    response_kind: { msg: /Response kind is required/ },
  }),
  // 11B order, authorisation, terms, advance, reservation, sourcing
  ...missing('sales', '/sales-orders', order, {
    quote_revision_id: { msg: /Quote revision is required/ },
    lines: { msg: /Lines is required/ },
    'lines.0.quote_line_id': { msg: /Line 1: Quote line is required/ },
    'lines.0.accepted_qty': { msg: /Line 1: Accepted qty is required/ },
  }),
  ...missing('sales', `/sales-orders/${id()}/authorisations`, auth, {
    source_kind: { msg: /Source kind is required/ },
    received_at: { msg: /Received at is required/ },
    evidence_uri: { msg: /Evidence document is required/, text: true },
  }),
  ...missing('sales', `/sales-orders/${id()}/authorisations`, { ...auth, source_kind: 'CUSTOMER_PO', source_reference: 'PO-4471' }, {
    source_reference: { msg: /Customer PO number is required for a customer PO/, text: true },
  }),
  ...missing('sales', `/sales-orders/${id()}/authorisations`, { ...auth, source_kind: 'EMAIL_AUTHORISATION', customer_email_sender: 'buyer@c.example' }, {
    customer_email_sender: { msg: /Customer email sender is required for an email authorisation/, text: true },
  }),
  ...missing('purchase', `/sales-orders/${id()}/verify`, { authorisation_event_id: id() }, {
    authorisation_event_id: { msg: /Authorisation event is required/ },
  }),
  ...missing('purchase', `/sales-orders/${id()}/payment-terms`, terms, {
    advance_kind: { msg: /Advance kind is required/ },
    accepted_terms_evidence_uri: { msg: /Accepted terms evidence/, text: true },
  }),
  ...missing('purchase', `/sales-orders/${id()}/payment-terms`, { ...terms, advance_kind: 'FIXED_AMOUNT', required_amount_paise: 2500000 }, {
    required_amount_paise: { msg: /Advance amount is required for these terms/ },
  }),
  ...missing('purchase', `/sales-orders/${id()}/payment-terms`, { ...terms, advance_kind: 'PERCENTAGE', required_amount_paise: 2500000, required_percent: 30 }, {
    required_amount_paise: { msg: /Advance amount is required for these terms/ },
    required_percent: { msg: /Advance percent is required for percentage terms/ },
  }),
  ...missing('finance', `/sales-orders/${id()}/payment-terms/confirm-advance`, { br08_receipt_id: id(), finance_confirmation_reference: 'UTR 123' }, {
    br08_receipt_id: { msg: /receipt is required/i },
    finance_confirmation_reference: { msg: /Finance confirmation reference is required/, text: true },
  }),
  ...missing('purchase', `/sales-order-lines/${id()}/reservations`, { qty: 2 }, { qty: { msg: /Qty is required/ } }),
  ...missing('purchase', `/sales-order-lines/${id()}/sourcing-authorisations`, sourcing, {
    quantity: { msg: /Quantity is required/ },
    supplier_name: { msg: /Supplier name is required/, text: true },
    supplier_unit_price: { msg: /Supplier unit price is required/ },
    supplier_offer_evidence_uri: { msg: /Supplier offer evidence/, text: true },
    comparison_evidence_uri: { msg: /Comparison evidence/, text: true },
    selected_rank: { msg: /Selected rank is required/ },
  }),
  ...missing('purchase', `/sales-order-lines/${id()}/sourcing-authorisations`,
    { ...sourcing, selected_rank: 2, md_approved_by_id: id(), md_approved_at: NOW, md_approval_evidence_uri: DOC }, {
      md_approved_by_id: { msg: /MD approver is required when the selected supplier is not L1/ },
      md_approved_at: { msg: /MD approval date is required when the selected supplier is not L1/, text: true },
      md_approval_evidence_uri: { msg: /MD approval evidence is required when the selected supplier is not L1/, text: true },
    }),
  ...missing('purchase', `/sales-orders/${id()}/purchase-orders`, { sourcing_authorisation_ids: [id()] }, {
    sourcing_authorisation_ids: { msg: /Sourcing authorisations is required/ },
  }),
  // 11C outward, pick, packing, tracking, POD
  ...missing('purchase', '/sales-outwards', outward, {
    customer_id: { msg: /Customer is required/ },
    dispatch_mode: { msg: /Dispatch mode is required/ },
    recipient_name: { msg: /Recipient name is required/, text: true },
    destination_address: { msg: /Destination address is required/, text: true },
    lines: { msg: /Lines is required/ },
    'lines.0.reservation_request_id': { msg: /Line 1: Reservation request is required/ },
  }),
  ...missing('purchase', '/sales-outwards', { ...outward, dispatch_mode: 'COURIER', carrier_name: 'Blue Dart' }, {
    carrier_name: { msg: /Carrier name is required for a courier dispatch/, text: true },
  }),
  ...missing('purchase', '/sales-outwards', { ...outward, dispatch_mode: 'OTHER', dispatch_mode_note: 'Hand carried by engineer' }, {
    dispatch_mode_note: { msg: /Dispatch mode note is required when the mode is Other/, text: true },
  }),
  ...missing('purchase', `/sales-outward-lines/${id()}/packing-evidence`, { evidence_kind: 'PHOTO', file_uri: DOC, file_name: 'box.jpg' }, {
    evidence_kind: { msg: /Evidence kind is required/ },
    file_uri: { msg: /File/, text: true },
    file_name: { msg: /File name is required/, text: true },
  }),
  ...missing('purchase', `/sales-outward-lines/${id()}/pick`, { verification_note: 'Item, part and qty checked' }, {
    verification_note: { msg: /Verification note is required/, text: true },
  }),
  ...missing('purchase', `/sales-outwards/${id()}/tracking-events`, { status_note: 'In transit · Hosur hub', occurred_at: NOW }, {
    status_note: { msg: /Status note is required/, text: true },
    occurred_at: { msg: /Occurred at is required/ },
  }),
  ...missing('purchase', `/sales-outward-lines/${id()}/delivery`, delivered, {
    delivery_status: { msg: /Delivery status is required/ },
    delivered_qty: { msg: /Delivered quantity is required for a delivered POD/ },
    received_by_name: { msg: /Received by is required for a delivered POD/, text: true },
    delivered_at: { msg: /Delivery date is required for a delivered POD/ },
    pod_uri: { msg: /POD document is required for a delivered POD/, text: true },
  }),
  ...missing('purchase', `/sales-outward-lines/${id()}/delivery`, failed, {
    remarks: { msg: /Remarks are required for a failed \/ damaged delivery/, text: true },
  }),
  ...missing('purchase', `/sales-outward-lines/${id()}/delivery`, { ...failed, delivery_status: 'DAMAGED' }, {
    remarks: { msg: /Remarks are required for a failed \/ damaged delivery/, text: true },
  }),
  // change requests + closure
  ...missing('sales', `/sales-orders/${id()}/change-requests`, change, {
    change_kind: { msg: /Change kind is required/ },
    reason: { msg: /Reason is required/, text: true },
  }),
  ...missing('purchase', `/sales-change-requests/${id()}/decide`, { decision: 'APPROVED' }, { decision: { msg: /Decision is required/ } }),
  ...missing('purchase', `/sales-orders/${id()}/close`, { closure_reason: 'Delivered, invoiced and paid' }, {
    closure_reason: { msg: /Closure reason is required/, text: true },
  }),
  // BR-08 product invoice (lines optional; when sent, each needs its line + quantity)
  ...missing('finance', '/sales-invoices/preview', invoice, {
    sales_order_id: { msg: /Sales order is required/ },
    'lines.0.sales_order_line_id': { msg: /Line 1: Sales order line is required/ },
    'lines.0.quantity': { msg: /Line 1: Quantity is required/ },
  }),
  ...missing('finance', '/sales-invoices', invoice, { sales_order_id: { msg: /Sales order is required/ } }),
];

describe('Mandatory fields: sales & supply (BR-11 + BR-06 sales sourcing + BR-08 product invoice)', () => {
  let c: Client;
  let f: Fixtures;
  const who = (r: Role) => ({ sales: f.sales, purchase: f.purchase, finance: f.finance })[r];

  beforeAll(async () => { c = await db(); f = await setupFixtures(c); });
  afterAll(async () => { await c?.end(); });

  const run = async (k: Case) => {
    fails(await api('post', k.path, who(k.role), withoutPath(k.body, k.field, false)), 400, k.msg);
    if (k.text) fails(await api('post', k.path, who(k.role), withoutPath(k.body, k.field, true)), 400, k.msg);
  };

  it.each(CASES.map((k) => [`${k.path.replace(/[0-9a-f-]{36}/g, ':id')} ${k.field}`, k] as const))('%s', async (_n, k) => run(k));

  it('DB pairing rules: no advance amount for NOT REQUIRED, no % outside PERCENTAGE, POD qty above 0 / exactly 0 for FAILED', async () => {
    fails(await api('post', `/sales-orders/${id()}/payment-terms`, f.purchase, { ...terms, required_amount_paise: 100 }),
      400, /Advance amount must be left empty when no advance is required/);
    fails(await api('post', `/sales-orders/${id()}/payment-terms`, f.purchase, { ...terms, advance_kind: 'FIXED_AMOUNT', required_amount_paise: 100, required_percent: 10 }),
      400, /Advance percent is only entered for percentage terms/);
    fails(await api('post', `/sales-outward-lines/${id()}/delivery`, f.purchase, { ...delivered, delivered_qty: 0 }),
      400, /Delivered quantity must be more than zero/);
    fails(await api('post', `/sales-outward-lines/${id()}/delivery`, f.purchase, { ...failed, delivered_qty: 2 }),
      400, /Delivered quantity must be 0 for a failed \/ damaged delivery/);
  });

  // Conditional fields stay optional when their condition is off (no over-restriction).
  it('optional when not applicable: PO number (order confirmation), carrier (pickup), amount (no advance), MD fields (L1), POD fields (FAILED), remarks (DELIVERED), customer order reference', async () => {
    const notMsg = async (role: Role, path: string, body: Record<string, unknown>, re: RegExp) => {
      const res = await api('post', path, who(role), body);
      expect(JSON.stringify(res.body?.message ?? res.body)).not.toMatch(re);
    };
    await notMsg('sales', `/sales-orders/${id()}/authorisations`, auth, /Customer PO number|email sender/);
    await notMsg('purchase', '/sales-outwards', outward, /Carrier name|Dispatch mode note/);
    await notMsg('purchase', `/sales-orders/${id()}/payment-terms`, terms, /Advance amount|Advance percent/);
    await notMsg('purchase', `/sales-order-lines/${id()}/sourcing-authorisations`, sourcing, /MD approv/);
    await notMsg('purchase', `/sales-outward-lines/${id()}/delivery`, failed, /Received by|Delivery date|POD document|Delivered quantity/);
    await notMsg('purchase', `/sales-outward-lines/${id()}/delivery`, delivered, /Remarks/);
    await notMsg('sales', '/sales-orders', order, /Customer order reference/);
  });
});
