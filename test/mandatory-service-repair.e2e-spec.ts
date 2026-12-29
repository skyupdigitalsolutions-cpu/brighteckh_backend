import { randomUUID } from 'crypto';
import { Client } from 'pg';
import { Fixtures, api, db, fails, setupFixtures } from './helpers';

/**
 * Mandatory fields — Service: sourcing, quote, authorisation, PO, GRN, repair & test, dispatch / POD / invoice
 * (BR-04 .. BR-08, repair side). Every request here is refused by DTO validation (Nest validates the body before the
 * handler runs), so random uuids stand in for path ids and nothing is written. Roles are real (the RolesGuard runs
 * before validation), so each call uses the role the route requires.
 */
describe('Mandatory fields: service sourcing, quote, PO, GRN, repair, dispatch, invoice', () => {
  let c: Client;
  let f: Fixtures;
  const rid = () => randomUUID();

  beforeAll(async () => {
    c = await db();
    f = await setupFixtures(c);
  });
  afterAll(async () => { await c.end(); });

  /** Each listed field: omitted -> 400 `re`; text fields (3rd entry true) also sent as "   " -> 400 `re`. */
  async function eachMissing(
    path: string, actor: string, base: Record<string, unknown>, fields: Array<[string, RegExp, boolean?]>,
  ) {
    for (const [field, re, text] of fields) {
      const without = { ...base };
      delete without[field];
      fails(await api('post', path, actor, without), 400, re);
      if (text) fails(await api('post', path, actor, { ...base, [field]: '   ' }), 400, re);
    }
  }
  /** Same, for one field of the first line of `lines`. */
  async function eachLineMissing(
    path: string, actor: string, base: Record<string, unknown>, line: Record<string, unknown>,
    fields: Array<[string, RegExp, boolean?]>, key = 'lines',
  ) {
    for (const [field, re, text] of fields) {
      const without = { ...line };
      delete without[field];
      fails(await api('post', path, actor, { ...base, [key]: [without] }), 400, re);
      if (text) fails(await api('post', path, actor, { ...base, [key]: [{ ...line, [field]: '   ' }] }), 400, re);
    }
  }

  // ---------------------------------------------------------------- BR-04 sourcing + customer quote

  describe('BR-04 sourcing + quote', () => {
    it('stock check: material request', async () => {
      await eachMissing(`/jobs/${rid()}/stock-checks`, f.purchase, { material_request_id: rid() }, [
        ['material_request_id', /Material request is required/],
      ]);
    });

    it('RFQ: at least one line; per line shortage source + technical specification', async () => {
      const path = `/jobs/${rid()}/rfqs`;
      fails(await api('post', path, f.purchase, {}), 400, /Lines is required/);
      fails(await api('post', path, f.purchase, { lines: [] }), 400, /Add at least one RFQ line/);
      await eachLineMissing(path, f.purchase, {}, { shortage_source_id: rid(), technical_specification: 'Spec' }, [
        ['shortage_source_id', /Line 1: Shortage source is required/],
        ['technical_specification', /Line 1: Technical specification is required/, true],
      ]);
    });

    it('RFQ: preference reason when a preferred make / part is given (DB CHECK)', async () => {
      const path = `/jobs/${rid()}/rfqs`;
      const line = { shortage_source_id: rid(), technical_specification: 'Spec', manufacturer_preference: 'Siemens' };
      fails(await api('post', path, f.purchase, { lines: [line] }), 400, /Preference reason is required when a preferred make/);
      fails(await api('post', path, f.purchase, { lines: [{ ...line, preference_reason: '  ' }] }), 400, /Preference reason is required/);
    });

    it('send to supplier: at least one Supplier Master supplier (058: no typed supplier name)', async () => {
      await eachMissing(`/rfqs/${rid()}/supplier-invites`, f.purchase, { supplier_ids: [randomUUID()] }, [
        ['supplier_ids', /Suppliers is required/],
      ]);
      fails(await api('post', `/rfqs/${rid()}/supplier-invites`, f.purchase, { supplier_ids: [] }), 400, /Choose at least one supplier from the Supplier Master/);
      fails(await api('post', `/rfqs/${rid()}/supplier-invites`, f.purchase, { supplier_ids: [randomUUID()], channel: 'SMS' }), 400, /channel/i);
    });

    it('record offer: supplier invite + at least one line; per line RFQ line, quantity, unit price', async () => {
      const path = `/rfqs/${rid()}/offers`;
      const line = { rfq_line_id: rid(), offered_quantity: 1, quoted_unit_price: 100 };
      await eachMissing(path, f.purchase, { supplier_invite_id: rid(), lines: [line] }, [
        ['supplier_invite_id', /Supplier invite is required/],
        ['lines', /Lines is required/],
      ]);
      fails(await api('post', path, f.purchase, { supplier_invite_id: rid(), lines: [] }), 400, /Add at least one offer line/);
      await eachLineMissing(path, f.purchase, { supplier_invite_id: rid() }, line, [
        ['rfq_line_id', /Line 1: RFQ line is required/i],
        ['offered_quantity', /Line 1: Offered quantity is required/],
        ['quoted_unit_price', /Line 1: Quoted unit price is required/],
      ]);
    });

    it('mark offer validity: the valid / invalid decision', async () => {
      fails(await api('post', `/offer-lines/${rid()}/mark-validity`, f.purchase, {}), 400, /Valid is required/);
    });

    const qline = { line_type: 'MATERIAL', line_description: 'Relay', quantity: 1, uom: 'NOS', net_unit_price_pre_tax: 500 };

    it('create quote: quote type + at least one line; per line type, description, quantity, unit, price', async () => {
      const path = `/jobs/${rid()}/quotes`;
      await eachMissing(path, f.purchase, { quote_type: 'ITEM', lines: [qline] }, [
        ['quote_type', /Quote type is required/],
        ['lines', /Lines is required/],
      ]);
      fails(await api('post', path, f.purchase, { quote_type: 'ITEM', lines: [] }), 400, /Add at least one quote line/);
      await eachLineMissing(path, f.purchase, { quote_type: 'ITEM' }, qline, [
        ['line_type', /Line 1: Line type is required/],
        ['line_description', /Line 1: Line description is required/, true],
        ['quantity', /Line 1: Quantity is required/],
        ['uom', /Line 1: UOM is required/, true],
        ['net_unit_price_pre_tax', /Line 1: Net unit price pre tax is required/],
      ]);
    });

    it('quote: inspection fee agreement reference when an inspection fee is charged (DB CHECK)', async () => {
      const body = { quote_type: 'ITEM', lines: [qline], inspection_fee_pre_tax: 250 };
      fails(await api('post', `/jobs/${rid()}/quotes`, f.purchase, body), 400, /Inspection fee agreement reference is required/);
      fails(await api('post', `/jobs/${rid()}/quotes`, f.purchase, { ...body, inspection_fee_agreement_ref: ' ' }), 400, /Inspection fee agreement reference is required/);
      fails(await api('post', `/quotes/${rid()}/revise`, f.purchase, { revision_reason: 'r', lines: [qline], inspection_fee_pre_tax: 250 }), 400, /Inspection fee agreement reference is required/);
    });

    it('revise quote: revision reason + lines; higher-discount reason when an approver is named', async () => {
      const path = `/quotes/${rid()}/revise`;
      await eachMissing(path, f.purchase, { revision_reason: 'Customer asked for a lower price', lines: [qline] }, [
        ['revision_reason', /Revision reason is required/, true],
        ['lines', /Lines is required/],
      ]);
      fails(await api('post', path, f.purchase, { revision_reason: 'r', lines: [] }), 400, /Add at least one quote line/);
      fails(await api('post', path, f.purchase, { revision_reason: 'r', lines: [qline], higher_discount_approved_by_id: rid() }), 400, /Higher discount reason is required/);
    });

    it('release to Sales: the Sales person', async () => {
      fails(await api('post', `/quotes/${rid()}/release-to-sales`, f.purchase, {}), 400, /Assigned sales is required/);
    });
  });

  // ---------------------------------------------------------------- BR-05 response, authority, allocation, release

  describe('BR-05 customer response + authority', () => {
    it('customer response: quote revision + response type', async () => {
      await eachMissing(`/jobs/${rid()}/quote-responses`, f.sales, { br04_quote_revision_id: rid(), response_type: 'ACCEPTED' }, [
        ['br04_quote_revision_id', /Br04 quote revision is required/],
        ['response_type', /Response type is required/],
      ]);
    });

    it('customer authority: type; PO / Job Order need the reference (DB CHECK)', async () => {
      const path = `/jobs/${rid()}/customer-authority`;
      fails(await api('post', path, f.purchase, { customer_order_ref: 'PO-1' }), 400, /Authority type is required/);
      for (const authority_type of ['CUSTOMER_PO', 'JOB_ORDER']) {
        fails(await api('post', path, f.purchase, { authority_type }), 400, /Customer order reference is required/);
        fails(await api('post', path, f.purchase, { authority_type, customer_order_ref: '   ' }), 400, /Customer order reference is required/);
      }
    });

    it('customer authority: email needs sender + received at (DB CHECK)', async () => {
      const path = `/jobs/${rid()}/customer-authority`;
      const base = { authority_type: 'EMAIL_AUTHORISATION', customer_email_sender: 'buyer@example.com', customer_email_received_at: new Date().toISOString() };
      await eachMissing(path, f.purchase, base, [
        ['customer_email_sender', /Customer email sender is required/, true],
        ['customer_email_received_at', /Customer email received at is required/, true],
      ]);
    });

    it('order allocation: order, quote revision ref, amount', async () => {
      await eachMissing(`/jobs/${rid()}/order-allocations`, f.purchase, { order_id: rid(), quote_revision_ref_id: rid(), allocated_pre_tax: 100 }, [
        ['order_id', /Order is required/],
        ['quote_revision_ref_id', /Quote revision ref is required/],
        ['allocated_pre_tax', /Allocated pre tax is required/],
      ]);
    });

    it('authorise job, stock recheck, reservation', async () => {
      fails(await api('post', `/jobs/${rid()}/authorisations`, f.purchase, {}), 400, /Order job allocation is required/);
      fails(await api('post', `/jobs/${rid()}/stock-rechecks`, f.purchase, {}), 400, /Material request is required/);
      await eachMissing(`/jobs/${rid()}/reservations`, f.purchase, { stock_recheck_line_id: rid(), reserved_quantity: 1 }, [
        ['stock_recheck_line_id', /Stock recheck line is required/],
        ['reserved_quantity', /Reserved quantity is required/],
      ]);
    });
  });

  // ---------------------------------------------------------------- BR-06 supplier PO + GRN

  describe('BR-06 supplier PO + GRN', () => {
    it('create PO: at least one offer line', async () => {
      const path = `/jobs/${rid()}/purchase-orders`;
      fails(await api('post', path, f.purchase, {}), 400, /Offer lines is required/);
      fails(await api('post', path, f.purchase, { offer_line_ids: [] }), 400, /Choose at least one supplier offer line/);
    });

    it('create GRN: at least one line; per line PO line + received quantity', async () => {
      const path = `/purchase-orders/${rid()}/grns`;
      fails(await api('post', path, f.stores, {}), 400, /Lines is required/);
      fails(await api('post', path, f.stores, { lines: [] }), 400, /Enter the received quantity on at least one line/);
      await eachLineMissing(path, f.stores, {}, { po_line_id: rid(), received_quantity: 2 }, [
        ['po_line_id', /Line 1: PO line is required/],
        ['received_quantity', /Line 1: Received quantity is required/],
      ]);
      fails(await api('post', path, f.stores, { lines: [{ po_line_id: rid(), received_quantity: 0 }] }), 400, /received_quantity/);
    });

    it('GRN line photo: file + file name', async () => {
      await eachMissing(`/grn-lines/${rid()}/media`, f.stores, { file_uri: '/api/uploads/x', file_name: 'grn.jpg' }, [
        ['file_uri', /File document is required/, true],
        ['file_name', /File name is required/, true],
      ]);
    });

    it('post GRN line: accepted / rejected / held each given, and the decision recorded (> 0)', async () => {
      const path = `/grn-lines/${rid()}/post`;
      await eachMissing(path, f.stores, { accepted_quantity: 1, rejected_quantity: 0, held_quantity: 0 }, [
        ['accepted_quantity', /Accepted quantity is required/],
        ['rejected_quantity', /Rejected quantity is required/],
        ['held_quantity', /Held quantity is required/],
      ]);
      fails(await api('post', path, f.stores, { accepted_quantity: 0, rejected_quantity: 0, held_quantity: 0 }), 400, /Record the decision/);
    });
  });

  // ---------------------------------------------------------------- BR-07 material, repair, test, review

  describe('BR-07 repair & test', () => {
    it('material issue / consumption / return / return verification', async () => {
      fails(await api('post', `/jobs/${rid()}/material-issues`, f.purchase, {}), 400, /Br05 material reservation is required/);
      fails(await api('post', `/material-issues/${rid()}/consumptions`, f.engineer, {}), 400, /Quantity is required/);
      fails(await api('post', `/material-issues/${rid()}/returns`, f.engineer, {}), 400, /Quantity is required/);
      fails(await api('post', `/material-returns/${rid()}/verify`, f.purchase, {}), 400, /Decision is required/);
    });

    it('repair pause: reason', async () => {
      await eachMissing(`/repair-sessions/${rid()}/pause`, f.engineer, { pause_reason: 'Waiting for part' }, [
        ['pause_reason', /Pause reason is required/, true],
      ]);
    });

    it('repair report: work performed', async () => {
      await eachMissing(`/jobs/${rid()}/repair-report`, f.engineer, { work_performed: 'Replaced relay' }, [
        ['work_performed', /Work performed is required/, true],
      ]);
    });

    it('test cycle: procedure; test result: PASS / FAIL', async () => {
      await eachMissing(`/jobs/${rid()}/test-runs`, f.engineer, { test_procedure: 'Full-load run 30 min' }, [
        ['test_procedure', /Test procedure is required/, true],
      ]);
      fails(await api('post', `/test-runs/${rid()}/result`, f.engineer, {}), 400, /Result is required/);
    });

    it('failure review: decision + comment', async () => {
      await eachMissing(`/jobs/${rid()}/test-failure-reviews`, f.purchase, { decision: 'CONTINUE', comment: 'Retest with new board' }, [
        ['decision', /Decision is required/],
        ['comment', /Comment is required/, true],
      ]);
    });
  });

  // ---------------------------------------------------------------- BR-08 dispatch, POD, invoice, payment, CN, waiver

  describe('BR-08 dispatch / POD / invoice / payment', () => {
    it('dispatch batch: customer, carrier, destination, jobs', async () => {
      await eachMissing('/dispatch-batches', f.purchase, {
        customer_id: f.customerId, carrier_name: 'Blue Dart', destination_address: 'Peenya, Bengaluru', job_ids: [rid()],
      }, [
        ['customer_id', /Customer is required/],
        ['carrier_name', /Carrier name is required/, true],
        ['destination_address', /Destination address is required/, true],
        ['job_ids', /Jobs is required/],
      ]);
    });

    it('proof of delivery: received by + received at', async () => {
      await eachMissing(`/dispatch-batches/${rid()}/proof-of-delivery`, f.purchase, {
        received_by_name: 'Stores, Acme', received_at: new Date().toISOString(),
      }, [
        ['received_by_name', /Received by name is required/, true],
        ['received_at', /Received at is required/, true],
      ]);
    });

    it('repair invoice (+ preview): jobs', async () => {
      fails(await api('post', '/invoices/preview', f.finance, {}), 400, /Jobs is required/);
      fails(await api('post', '/invoices', f.finance, {}), 400, /Jobs is required/);
    });

    it('payment receipt: customer, amount, received on, mode; allocation: invoice + amount', async () => {
      await eachMissing('/payments', f.finance, {
        customer_id: f.customerId, amount_paise: 100, received_on: '2026-12-01', payment_mode: 'NEFT',
      }, [
        ['customer_id', /Customer is required/],
        ['amount_paise', /Amount is required/],
        ['received_on', /Received on is required/],
        ['payment_mode', /Payment mode is required/, true],
      ]);
      await eachMissing(`/payments/${rid()}/allocations`, f.finance, { invoice_id: rid(), amount_paise: 100 }, [
        ['invoice_id', /Invoice is required/],
        ['amount_paise', /Amount is required/],
      ]);
    });

    it('credit note: reason code + reason; failed job for WARRANTY_FAILURE (DB CHECK)', async () => {
      const path = `/invoices/${rid()}/credit-note`;
      await eachMissing(path, f.finance, { reason_code: 'INVOICE_CORRECTION', reason: 'Wrong GSTIN' }, [
        ['reason_code', /Reason code is required/],
        ['reason', /Reason is required/, true],
      ]);
      fails(await api('post', path, f.finance, { reason_code: 'WARRANTY_FAILURE', reason: 'Failed in 2 weeks' }), 400, /Failed job is required/);
    });

    it('waiver: reason', async () => {
      await eachMissing(`/jobs/${rid()}/waiver`, f.sales, { reason: 'Goodwill, no charge' }, [
        ['reason', /Reason is required/, true],
      ]);
    });
  });
});
