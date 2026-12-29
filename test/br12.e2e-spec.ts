import { randomUUID } from 'crypto';
import { Client } from 'pg';
import {
  api, balances, createItem, db, dbRejects, employeeIn, Fixtures, fails, idem, ok, otherCompany, RUN, setupFixtures, tokenFor,
} from './helpers';

/**
 * BR-12 customer returns / RMA for BR-11 product sales (migration 029) through the live API, with the SOP's mandatory
 * negative tests. Tests run in order and share state `s`.
 *
 * Story: one BR-11 sale of 6 units, POD-delivered and invoiced (PRODUCT_SALES). Then:
 *   RMA A (3 units): authorised -> receipts R1 (2) + R2 (1) -> photo gate -> ledger QUARANTINE -> engineer inspection ->
 *                    RESTOCK 1 (ledger TRANSFER) + CREDIT 1 (BR-08 SALES_RETURN credit note) + REFUND 1 (credit note +
 *                    BR-08 refund) -> outcome communicated -> closed.
 *   RMA B / C (2 each): approved concurrently -> exactly one wins (W); the loser is rejected and closes without receipt.
 *   RMA W (2): advance replacement 1 (exception approved by the configured role) -> BR-11 replacement outward (ledger
 *              reserve + ISSUE, ROUT number) -> the unit arrives -> REPLACE settles it; remainder 1 closed short -> closed.
 * Config the suite needs (RMA authority, return window, freight payer, REPLACEMENT_APPROVAL, BR-11 policy, PRODUCT_SALE GST)
 * is set TEMPORARILY and restored afterwards -- test values, not decisions.
 */
const pastIso = () => new Date(Date.now() - 5000).toISOString();
const PH = [{ file_uri: 's3://it/receipt-condition.jpg', file_name: 'condition.jpg' }];   // mandatory receipt photo (29 Dec 2026)

describe('BR-12 customer returns / RMA (request -> RMA -> receipt -> inspection -> disposition -> resolution -> closure)', () => {
  let c: Client;
  let f: Fixtures;
  const s: Record<string, any> = {};
  const saved: Record<string, any[]> = {};
  const P = () => f.purchase;
  const S = () => f.sales;
  const F = () => f.finance;
  const E = () => f.engineer;
  const PRICE = 125000;
  const caseOf = async (id: string, actor = P()) => ok(await api('get', `/return-cases/${id}`, actor));
  /** GET /next-step/RETURN_CASE/:id (§4z); `keys` = primary + also action keys. */
  const ns = async (id: string, actor = P()) => ok(await api('get', `/next-step/RETURN_CASE/${id}`, actor));
  const keys = (n: any) => [n.primary?.key, ...n.also.map((x: any) => x.key)].filter(Boolean);
  const restore = async (table: string, where: string, params: unknown[], rows: any[] | undefined) => {
    if (!rows) return; // not saved (beforeAll failed first): never delete the real config
    await c.query(`DELETE FROM ${table} WHERE ${where}`, params);
    for (const r of rows) {
      const cols = Object.keys(r);
      await c.query(`INSERT INTO ${table}(${cols.join(',')}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(',')})`, cols.map((k) => r[k]));
    }
  };

  beforeAll(async () => {
    c = await db();
    f = await setupFixtures(c);
    s.item = await createItem(f.purchase, true, 'rma-product');
    s.companyB = await otherCompany(c);
    s.bSales = await employeeIn(c, s.companyB, 'SAL', 'SALES', 'R12');
    s.bPurchase = await employeeIn(c, s.companyB, 'PUR', 'PURCHASE', 'R12');
    s.jobsBefore = (await c.query(`SELECT count(*)::int AS n FROM service_jobs WHERE company_id=$1`, [f.companyId])).rows[0].n;

    saved.br11 = (await c.query(`SELECT * FROM br11_company_policies WHERE company_id=$1`, [f.companyId])).rows;
    saved.gst = (await c.query(`SELECT * FROM br08_gst_rate_config WHERE quote_line_type='PRODUCT_SALE'`)).rows;
    saved.cfg = (await c.query(`SELECT * FROM company_policy_config WHERE company_id=$1`, [f.companyId])).rows;
    saved.br09 = (await c.query(`SELECT * FROM br09_authority_config WHERE company_id=$1`, [f.companyId])).rows;
    await c.query(`DELETE FROM br11_company_policies WHERE company_id=$1`, [f.companyId]);
    await c.query(`INSERT INTO br11_company_policies(company_id,invoice_trigger,requires_full_payment_for_closure,advance_policy,note,updated_by_id)
                   VALUES ($1,'DELIVERY',false,'NONE','IT br12',$2)`, [f.companyId, f.admin]);
    await c.query(`UPDATE br08_gst_rate_config SET is_active=false WHERE quote_line_type='PRODUCT_SALE' AND is_active`);
    await c.query(`INSERT INTO br08_gst_rate_config(quote_line_type,hsn_sac,cgst_rate,sgst_rate,igst_rate) VALUES ('PRODUCT_SALE','8532',9,9,18)`);
    await c.query(`DELETE FROM company_policy_config WHERE company_id=$1`, [f.companyId]);
    await c.query(`INSERT INTO company_policy_config(company_id,customer_return_window_days,return_freight_payer) VALUES ($1,15,'CUSTOMER')`, [f.companyId]);
    await c.query(`DELETE FROM br09_authority_config WHERE company_id=$1 AND decision_kind='REPLACEMENT_APPROVAL'`, [f.companyId]);

    const prof = ok(await api('get', '/br08/entity-profile', F()));
    const patch: Record<string, string> = {};
    if (!prof.gstin) patch.gstin = '29AAACB0000B1Z5';
    if (!prof.registered_address) patch.registered_address = 'IT staging address, Bengaluru';
    if (!prof.bank_name) patch.bank_name = 'IT Staging Bank';
    if (!prof.bank_account_no) patch.bank_account_no = '000111222333';
    if (!prof.bank_ifsc) patch.bank_ifsc = 'HDFC0000001';
    if (Object.keys(patch).length) ok(await api('put', '/br08/entity-profile', f.admin, patch));

    // stock for the sale (and the later replacement)
    ok(await api('post', '/inventory/receipts', P(), {
      company_id: f.companyId, item_id: s.item, uom: 'NOS', qty: 20, to_location_id: f.loc.MAIN_STORE, reference_id: randomUUID(),
    }, { 'Idempotency-Key': idem() }));

    // ---- one BR-11 sale of 6: enquiry -> quote -> SO -> reserve -> outward -> POD -> invoice
    const validity = (await c.query(`SELECT to_char(br08_local_today($1)+30,'YYYY-MM-DD') AS d`, [f.companyId])).rows[0].d;
    const enq = ok(await api('post', '/sales-enquiries', S(), {
      customer_id: f.customerId, enquiry_channel: 'EMAIL', enquiry_details: 'Need 6 x capacitors', source_evidence_uri: `s3://it/r12-enq-${RUN}.eml`,
      lines: [{ product_description: 'Capacitor', item_id: s.item, requested_qty: 6, uom: 'NOS', desired_condition: 'NEW' }],
    }));
    const q = ok(await api('post', '/sales-quotes', P(), {
      enquiry_id: enq.id, validity_until: validity, payment_terms: '30 days', delivery_terms: 'Ex-works', warranty_terms: '3 months',
      tax_terms: 'GST extra',
    }));
    const rev = q.revisions[0];
    const qline = ok(await api('post', `/sales-quote-revisions/${rev.id}/lines`, P(), {
      item_id: s.item, product_condition: 'NEW', qty: 6, unit_price_paise: PRICE, list_unit_price_paise: 140000,
      manufacturer: 'IT Mfr', part_number: 'CAP-R12',
    }));
    ok(await api('post', `/sales-quote-revisions/${rev.id}/issue`, P()));
    ok(await api('post', `/sales-quote-revisions/${rev.id}/dispatch`, S(), { channel: 'EMAIL', recipient: 'buyer@it.example' }));
    ok(await api('post', `/sales-quote-revisions/${rev.id}/responses`, S(), { response_kind: 'ACCEPTED' }));
    s.so = ok(await api('post', '/sales-orders', S(), {
      quote_revision_id: rev.id, customer_order_reference: `PO-R12-${RUN}`, lines: [{ quote_line_id: qline.id, accepted_qty: 6 }] }));
    s.sol = s.so.lines[0].sales_order_line_id;
    const ev = ok(await api('post', `/sales-orders/${s.so.id}/authorisations`, S(), {
      source_kind: 'CUSTOMER_PO', source_reference: `PO-R12-${RUN}`, received_at: pastIso(), evidence_uri: `s3://it/r12-po-${RUN}.pdf` }));
    ok(await api('post', `/sales-orders/${s.so.id}/verify`, P(), { authorisation_event_id: ev.id }));
    const res = ok(await api('post', `/sales-order-lines/${s.sol}/reservations`, P(), { qty: 6 }, { 'Idempotency-Key': idem() }));
    const out = ok(await api('post', '/sales-outwards', P(), {
      customer_id: f.customerId, dispatch_mode: 'COURIER', carrier_name: 'IT Courier', recipient_name: 'IT Stores',
      destination_address: 'IT customer site', lines: [{ reservation_request_id: res.id }] }));
    const ol = out.lines[0].id;
    ok(await api('post', `/sales-outward-lines/${ol}/pick`, P(), { verification_note: 'qty 6 checked',
      packing_photo_uri: `s3://it/r12-pack-${RUN}.jpg`, packing_photo_name: 'p.jpg' }));
    ok(await api('post', `/sales-outwards/${out.id}/dispatch`, P(), { tracking_reference: `AWB-R12-${RUN}` }));
    const dispatchedAt = (await c.query(`SELECT dispatched_at + interval '1 millisecond' AS t FROM br11_outward_batches WHERE id=$1`, [out.id])).rows[0].t;
    ok(await api('post', `/sales-outward-lines/${ol}/delivery`, P(), {
      delivery_status: 'DELIVERED', delivered_qty: 6, received_by_name: 'IT Stores', delivered_at: new Date(dispatchedAt).toISOString(),
      pod_uri: `s3://it/r12-pod-${RUN}.pdf` }));
    s.invoice = ok(await api('post', '/sales-invoices', F(), { sales_order_id: s.so.id }, { 'Idempotency-Key': idem() }));
    s.soBefore = (await c.query(`SELECT status, closed_at FROM br11_sales_orders WHERE id=$1`, [s.so.id])).rows[0];
  }, 240_000);

  afterAll(async () => {
    try {
      await restore('br11_company_policies', 'company_id=$1', [f.companyId], saved.br11);
      if (saved.gst) await c.query(`DELETE FROM br08_gst_rate_config WHERE quote_line_type='PRODUCT_SALE'`);
      for (const r of saved.gst ?? []) {
        const cols = Object.keys(r);
        await c.query(`INSERT INTO br08_gst_rate_config(${cols.join(',')}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(',')})`, cols.map((k) => r[k]));
      }
      await restore('company_policy_config', 'company_id=$1', [f.companyId], saved.cfg);
      await restore('br09_authority_config', 'company_id=$1', [f.companyId], saved.br09);
    } finally { await c?.end(); }
  });

  const line = (qty: number, extra: Record<string, unknown> = {}) => ({ sales_order_line_id: s.sol, qty, reason: 'Bulged can', ...extra });
  const register = (qty: number, actor = S(), body: Record<string, unknown> = {}) => api('post', '/return-cases', actor, {
    customer_id: f.customerId, sales_order_id: s.so.id, case_type: 'DEFECTIVE', source_channel: 'EMAIL',
    complaint_summary: `IT return ${RUN}`, lines: [line(qty)], ...body,
  });

  // ============================================================== 12A
  describe('12A request -> RMA authorisation', () => {
    it('registration: SALES only; wrong customer / wrong company / over-shipped refused; never a Job ID', async () => {
      fails(await register(3, P()), 403);
      const other = (await c.query(
        `INSERT INTO customers(company_id,customer_code,customer_name,status) VALUES ($1,$2,$3,'APPROVED') RETURNING id`,
        [f.companyId, `IT-R12-${RUN}`, `IT other customer ${RUN}`])).rows[0].id;
      fails(await register(3, S(), { customer_id: other }), 400, /customer does not match/);
      fails(await register(7), 400, /exceeds what can still be returned/);
      fails(await register(3, s.bSales), 404, /not found in this company/);
      fails(await register(3, S(), { lines: [line(1), line(1)] }), 400, /duplicate/);
      fails(await register(3, S(), { lines: [{ ...line(1), sales_order_line_id: randomUUID() }] }), 400, /not on the original sales order/);
      s.A = ok(await register(3));
      expect(s.A).toMatchObject({ status: 'REGISTERED', rma_number: null, customer_id: f.customerId, sales_order_id: s.so.id });
      expect(s.A.lines).toHaveLength(1);
      expect(s.A.lines[0]).toMatchObject({ status: 'REQUESTED', delivered_qty: '6', received_qty: '0' });
      expect(s.A.sla).toEqual({ status: 'PENDING_CONFIG', reason: expect.any(String) }); // T20: no false breach
      s.Aline = s.A.lines[0].id;
    });

    it('direct DML is refused; a registered line cannot be revised', async () => {
      expect(await dbRejects(c, `UPDATE br12_return_lines SET requested_qty=1 WHERE id=$1`, [s.Aline])).toMatch(/written only through|immutable/);
      expect(await dbRejects(c, `UPDATE br12_return_cases SET status='AUTHORISED' WHERE id=$1`, [s.A.id])).toMatch(/written only through/);
      expect(await dbRejects(c, `SELECT br12_enter(); UPDATE br12_return_lines SET requested_qty=1 WHERE id='${s.Aline}'`))
        .toMatch(/immutable once registered/);
    });

    it('RMA authority is the CONFIGURED role: unset = blocked; other roles 403; unactivated Purchase refused', async () => {
      // next step says so before anyone tries: blocked, the system admin assigns the authoriser
      const nb = (await ns(s.A.id)).primary;
      expect(nb).toMatchObject({ key: 'DECIDE_RETURN', viewer_can_act: false, blocker: { fix_role: 'SYSTEM_ADMIN', fix_href: '/a/settings/authorisers' } });
      fails(await api('post', `/return-cases/${s.A.id}/decision`, P(), { decision: 'APPROVED', reason: 'ok' }), 400, /CLIENT-UNCONFIRMED/);
      await c.query(`UPDATE company_policy_config SET customer_return_authority_role='PURCHASE' WHERE company_id=$1`, [f.companyId]);
      // client value (30 Nov 2026): Sales registers, PURCHASE approves -- Sales can no longer approve
      fails(await api('post', `/return-cases/${s.A.id}/decision`, S(), { decision: 'APPROVED', reason: 'ok' }), 403, /configured role PURCHASE/);
      // 031 maker-checker holds whatever the configured role is: even with SALES configured, the registrant cannot decide
      await c.query(`UPDATE company_policy_config SET customer_return_authority_role='SALES' WHERE company_id=$1`, [f.companyId]);
      try {
        fails(await api('post', `/return-cases/${s.A.id}/decision`, S(), { decision: 'APPROVED', reason: 'ok' }), 403, /maker-checker/);
        expect(await dbRejects(c, `SELECT br12_decide_case($1,$2,$3,'HOLD','x')`, [f.companyId, f.sales, s.A.id])).toMatch(/maker-checker/);
      } finally {
        await c.query(`UPDATE company_policy_config SET customer_return_authority_role='PURCHASE' WHERE company_id=$1`, [f.companyId]);
      }
      expect((await caseOf(s.A.id)).config.rma_authority_role).toBe('PURCHASE');
      expect((await ns(s.A.id)).primary).toMatchObject({ key: 'DECIDE_RETURN', role: 'PURCHASE', viewer_can_act: true, blocker: null, href: `/p/returns/${s.A.id}` });
      // the registering Sales person sees whose step it is
      expect((await ns(s.A.id, S())).primary).toMatchObject({ key: 'DECIDE_RETURN', viewer_can_act: false });
      fails(await api('post', `/return-cases/${s.A.id}/decision`, F(), { decision: 'APPROVED', reason: 'ok' }), 403);
      // an inactive Purchase employee: the API refuses the account, the DB refuses the role
      const inactive = await employeeIn(c, f.companyId, 'PUR', 'PURCHASE', 'R12X');
      await tokenFor(inactive);
      await c.query(`UPDATE employees SET is_active=false WHERE id=$1`, [inactive]);
      const r = await api('post', `/return-cases/${s.A.id}/decision`, inactive, { decision: 'APPROVED', reason: 'ok' });
      expect([401, 403]).toContain(r.status);
      expect(await dbRejects(c, `SELECT br12_decide_case($1,$2,$3,'APPROVED','x')`, [f.companyId, inactive, s.A.id]))
        .toMatch(/requires the configured role PURCHASE/);
    });

    it('authorise A: RMA-<CODE>-000001 numbering, 15-day window from POD = ELIGIBLE, freight payer snapshot', async () => {
      fails(await api('post', `/return-cases/${s.A.id}/decision`, P(), { decision: 'MAYBE', reason: 'x' }), 400);
      const a = ok(await api('post', `/return-cases/${s.A.id}/decision`, P(), { decision: 'APPROVED', reason: 'within terms' }));
      expect(a).toMatchObject({ status: 'AUTHORISED', policy_outcome: 'ELIGIBLE', return_window_days: 15, freight_payer: 'CUSTOMER',
        approver_role_code: 'PURCHASE' });
      expect(a.rma_number).toMatch(/^RMA-BLR-\d{6}$/);
      expect(a.lines[0]).toMatchObject({ status: 'AUTHORISED', authorised_qty: '3.0000', open_qty: '3' });
      expect(a.authorisation_events).toEqual([expect.objectContaining({ decision: 'APPROVED', role_code: 'PURCHASE' })]);
      fails(await api('post', `/return-cases/${s.A.id}/decision`, P(), { decision: 'REJECTED', reason: 'x' }), 400, /AUTHORISED/);
      expect(await dbRejects(c, `SELECT br12_enter(); UPDATE br12_return_lines SET authorised_qty=1 WHERE id='${s.Aline}'`))
        .toMatch(/immutable|cannot be revised/);
      s.rma = a.rma_number;
      const nr = await ns(s.A.id);
      expect(nr).toMatchObject({ record_number: s.rma, primary: { key: 'RECEIVE_RETURN', role: 'PURCHASE' } });
      expect(nr.steps.find((x: any) => x.key === 'DECIDE').state).toBe('done');
    });

    it('two concurrent approvals over the remaining quantity: serialised on the SO line, exactly one wins', async () => {
      s.B = ok(await register(2));
      s.C = ok(await register(2));
      fails(await register(4), 400, /exceeds what can still be returned/); // 6 delivered - 3 authorised = 3
      const [rb, rc] = await Promise.all([
        api('post', `/return-cases/${s.B.id}/decision`, P(), { decision: 'APPROVED', reason: 'race B' }),
        api('post', `/return-cases/${s.C.id}/decision`, P(), { decision: 'APPROVED', reason: 'race C' }),
      ]);
      const wins = [rb, rc].filter((r) => r.status < 300);
      const losses = [rb, rc].filter((r) => r.status >= 300);
      expect(wins).toHaveLength(1);
      expect(losses).toHaveLength(1);
      expect(JSON.stringify(losses[0].body)).toMatch(/already authorised on another RMA/);
      s.W = wins[0].body;
      s.L = rb.status < 300 ? s.C : s.B;
      expect((await caseOf(s.L.id)).status).toBe('REGISTERED');
      const authorised = (await c.query(
        `SELECT COALESCE(sum(l.authorised_qty),0)::numeric AS n FROM br12_return_lines l WHERE l.sales_order_line_id=$1 AND l.status='AUTHORISED'`,
        [s.sol])).rows[0].n;
      expect(Number(authorised)).toBe(5); // never more than delivered
    });

    it('reject-before-receipt: REJECTED closes only after Sales communicates it, with no receipt / GRN fabricated', async () => {
      ok(await api('post', `/return-cases/${s.L.id}/decision`, P(), { decision: 'REJECTED', reason: 'over the remaining quantity' }));
      fails(await api('post', `/return-cases/${s.L.id}/receipts`, P(), { lines: [{ return_line_id: s.L.lines[0].id, qty: 1, condition: 'GOOD', photos: PH }] }),
        400, /AUTHORISED RMA/);
      fails(await api('post', `/return-cases/${s.L.id}/close`, P(), { reason: 'rejected' }), 400, /not communicated the rejection/);
      expect((await ns(s.L.id, S())).primary).toMatchObject({ key: 'SEND_RETURN_OUTCOME', role: 'SALES', viewer_can_act: true, href: `/s/returns/${s.L.id}` });
      fails(await api('post', `/return-cases/${s.L.id}/communications`, P(), { kind: 'REJECTION', channel: 'EMAIL', recipient: 'buyer@it.example', summary: 'x' }), 403);
      ok(await api('post', `/return-cases/${s.L.id}/communications`, S(), {
        kind: 'REJECTION', channel: 'EMAIL', recipient: 'buyer@it.example', summary: 'Return not accepted: quantity already returned' }));
      fails(await api('post', `/return-cases/${s.L.id}/close`, S(), { reason: 'rejected' }), 403);
      expect((await ns(s.L.id)).primary).toMatchObject({ key: 'CLOSE_RETURN', blocker: null });
      const closed = ok(await api('post', `/return-cases/${s.L.id}/close`, P(), { reason: 'rejected before receipt' }));
      expect(closed).toMatchObject({ status: 'CLOSED', rma_number: null, receipts: [] });
      expect(await ns(s.L.id)).toMatchObject({ done: true, title: 'Return closed', primary: null });
      expect((await c.query(`SELECT count(*)::int AS n FROM br12_return_receipts WHERE return_case_id=$1`, [s.L.id])).rows[0].n).toBe(0);
    });

    it('an undecided request can be cancelled (Sales / Purchase); a decided one cannot', async () => {
      const d = ok(await register(1));
      fails(await api('post', `/return-cases/${d.id}/cancel`, F(), { reason: 'x' }), 403);
      expect(ok(await api('post', `/return-cases/${d.id}/cancel`, S(), { reason: 'customer withdrew' })).status).toBe('CANCELLED');
      fails(await api('post', `/return-cases/${s.A.id}/cancel`, S(), { reason: 'x' }), 400, /undecided/);
    });
  });

  // ============================================================== 12B
  describe('12B receipt -> photo gate -> quarantine ledger -> inspection', () => {
    it('receipt: Purchase only; only THIS RMA\'s lines; no over-receipt; RREC-<CODE>-000001', async () => {
      const body = (lines: any[]) => ({ source_document_uri: `s3://it/dc-${RUN}.pdf`, lines: lines.map((l) => ({ photos: PH, ...l })) });
      // mandatory upfront: a received line needs its condition photo (verification refuses one without, 12B-03)
      fails(await api('post', `/return-cases/${s.A.id}/receipts`, P(), body([{ return_line_id: s.Aline, qty: 1, condition: 'GOOD', photos: [] }])),
        400, /Add at least one condition photo for each received line/);
      fails(await api('post', `/return-cases/${s.A.id}/receipts`, P(), { lines: [{ return_line_id: s.Aline, qty: 1, condition: 'GOOD' }] }), 400, /photo/i);
      fails(await api('post', `/return-cases/${s.A.id}/receipts`, S(), body([{ return_line_id: s.Aline, qty: 1, condition: 'GOOD' }])), 403);
      fails(await api('post', `/return-cases/${s.A.id}/receipts`, P(), body([{ return_line_id: s.W.lines[0].id, qty: 1, condition: 'GOOD' }])),
        400, /belongs to another RMA/);
      fails(await api('post', `/return-cases/${s.A.id}/receipts`, P(), body([{ return_line_id: s.Aline, qty: 4, condition: 'GOOD' }])),
        400, /over-receipt/);
      fails(await api('post', `/return-cases/${s.A.id}/receipts`, s.bPurchase, body([{ return_line_id: s.Aline, qty: 1, condition: 'GOOD' }])), 404);
      const a = ok(await api('post', `/return-cases/${s.A.id}/receipts`, P(), body([{
        return_line_id: s.Aline, qty: 2, condition: 'DAMAGED', serial: 'SN-1', accessories: ['manual'], discrepancy: 'one can dented' }])));
      s.R1 = a.receipts[0];
      expect(s.R1.receipt_number).toMatch(/^RREC-BLR-\d{6}$/);
      expect(s.R1).toMatchObject({ status: 'RECEIVED', receiving_company_id: f.companyId });
      s.R1L = s.R1.lines[0];
      expect(s.R1L).toMatchObject({ status: 'PENDING_VERIFICATION', received_qty: '2.0000', postings: [], dispositions: [] });
      // the photo came with the receipt: verification is not blocked by a missing photo
      expect(s.R1L.evidence).toEqual([expect.objectContaining({ evidence_kind: 'RECEIPT_PHOTO', file_uri: PH[0].file_uri })]);
      expect(keys(await ns(s.A.id))).not.toContain('ADD_RECEIPT_PHOTO');
    });

    it('cross-company receipt needs an APPROVED custody exception; the custody approver is CLIENT-UNCONFIRMED (blocked)', async () => {
      const body = { receiving_company_id: s.companyB, lines: [{ return_line_id: s.Aline, qty: 1, condition: 'GOOD', photos: PH }] };
      fails(await api('post', `/return-cases/${s.A.id}/receipts`, P(), body), 400, /APPROVED custody exception/);
      const x = ok(await api('post', `/return-cases/${s.A.id}/custody-exceptions`, P(), {
        receiving_company_id: s.companyB, custody_evidence_uri: `s3://it/custody-${RUN}.pdf` }));
      const exc = x.custody_exceptions[0];
      expect(exc).toMatchObject({ status: 'PENDING', receiving_company_id: s.companyB });
      expect(x.config.custody_authority_role).toBeNull();
      fails(await api('post', `/return-custody-exceptions/${exc.id}/decision`, P(), { decision: 'APPROVED', reason: 'x' }), 400, /CLIENT-UNCONFIRMED/);
      fails(await api('post', `/return-cases/${s.A.id}/receipts`, P(), { ...body, custody_exception_id: exc.id }), 400, /APPROVED custody exception/);
    });

    it('photo gate: verification blocked without a photo per line; Sales cannot add a receipt photo', async () => {
      // the receipt carried its photo; removing it (allowed before verification) brings the DB gate back
      ok(await api('post', `/return-evidence/${s.R1L.evidence[0].id}/remove`, P()));
      fails(await api('post', `/return-receipts/${s.R1.id}/verify`, P()), 400, /no condition photo/);
      // the photo gate shows up front on the case's next step, with the fix
      const nv = (await ns(s.A.id)).primary;
      expect(nv).toMatchObject({ key: 'VERIFY_RETURN_RECEIPT', viewer_can_act: false, blocker: { fix_role: 'PURCHASE', fix_key: 'ADD_RECEIPT_PHOTO' } });
      expect(nv.blocker.reason).toMatch(/no condition photo/);
      fails(await api('post', `/return-cases/${s.A.id}/evidence`, S(), {
        evidence_kind: 'RECEIPT_PHOTO', file_uri: 's3://it/x.jpg', receipt_line_id: s.R1L.id }), 403);
      const q = (await balances(f.companyId, s.item, P())).quarantine;
      fails(await api('post', `/return-receipt-lines/${s.R1L.id}/dispositions`, P(), { disposition: 'RESTOCK', qty: 1, reason: 'x' }),
        400, /not yet in quarantine/);
      expect((await balances(f.companyId, s.item, P())).quarantine).toBe(q);
      const a = ok(await api('post', `/return-cases/${s.A.id}/evidence`, P(), {
        evidence_kind: 'RECEIPT_PHOTO', file_uri: `s3://it/rr1-${RUN}.jpg`, file_name: 'rr1.jpg', receipt_line_id: s.R1L.id }));
      s.photo1 = a.receipts[0].lines[0].evidence[0];
      ok(await api('post', `/return-cases/${s.A.id}/evidence`, S(), { evidence_kind: 'CUSTOMER_PHOTO', file_uri: `s3://it/cust-${RUN}.jpg` }));
    });

    it('verify: goods go to QUARANTINE through the ledger (idempotent); the line flips only with the journal id', async () => {
      const before = await balances(f.companyId, s.item, P());
      const a = ok(await api('post', `/return-receipts/${s.R1.id}/verify`, P()));
      const rl = a.receipts[0].lines[0];
      expect(a.receipts[0].status).toBe('VERIFIED');
      expect(rl.status).toBe('QUARANTINED');
      expect(rl.postings).toEqual([expect.objectContaining({ movement: 'RETURN_QUARANTINE', state: 'ACKNOWLEDGED', qty: '2.0000' })]);
      const after = await balances(f.companyId, s.item, P());
      expect(after.quarantine - before.quarantine).toBe(2);
      expect(after.main).toBe(before.main); // physical receipt never increases available stock
      const j = (await c.query(`SELECT * FROM fdn_inventory_journal WHERE id=$1`, [rl.postings[0].ledger_journal_id])).rows[0];
      expect(j).toMatchObject({ movement_type: 'RECEIPT', reference_kind: 'BR12_RETURN_RECEIPT', reference_id: rl.id, status: 'POSTED' });
      // T09: re-posting the same request returns the same ledger transaction, nothing doubles
      await c.query('BEGIN');
      try {
        const again = (await c.query(`SELECT fdn_post_movement($1,$2,'NOS',2,NULL,$3,'RECEIPT','BR12_RETURN_RECEIPT',$4,$5,$6) AS id`,
          [f.companyId, s.item, f.loc.QUARANTINE, rl.id, `br12-rq-${rl.id}`, f.purchase])).rows[0].id;
        expect(again).toBe(rl.postings[0].ledger_journal_id);
      } finally { await c.query('ROLLBACK'); }
      expect((await balances(f.companyId, s.item, P())).quarantine).toBe(after.quarantine);
      fails(await api('post', `/return-receipts/${s.R1.id}/verify`, P()), 400, /already VERIFIED/);
    });

    it('the last receipt photo of a verified line can never be removed (another one can)', async () => {
      fails(await api('post', `/return-evidence/${s.photo1.id}/remove`, P()), 400, /last receipt photo/);
      const a = ok(await api('post', `/return-cases/${s.A.id}/evidence`, P(), {
        evidence_kind: 'RECEIPT_PHOTO', file_uri: `s3://it/rr1b-${RUN}.jpg`, receipt_line_id: s.R1L.id }));
      const second = a.receipts[0].lines[0].evidence.find((e: any) => e.id !== s.photo1.id);
      fails(await api('post', `/return-evidence/${second.id}/remove`, S()), 403);
      ok(await api('post', `/return-evidence/${second.id}/remove`, P()));
      fails(await api('post', `/return-evidence/${s.photo1.id}/remove`, P()), 400, /last receipt photo/);
      expect(await dbRejects(c, `SELECT br12_enter(); DELETE FROM br12_return_evidence WHERE id='${s.photo1.id}'`)).toMatch(/last receipt photo/);
      expect(await dbRejects(c, `SELECT br12_enter(); UPDATE br12_return_evidence SET file_uri='x' WHERE id='${s.photo1.id}'`)).toMatch(/immutable/);
    });

    it('inspection: ENGINEER only, quarantined goods only, once; no disposition (incl. restock) before it', async () => {
      fails(await api('post', `/return-receipt-lines/${s.R1L.id}/dispositions`, P(), { disposition: 'RESTOCK', qty: 1, reason: 'x' }),
        400, /technical inspection/);
      fails(await api('post', `/return-receipt-lines/${s.R1L.id}/inspection`, P(), { outcome: 'NO_FAULT', observed_fault: 'none' }), 403);
      // engineer worklist: the quarantined, uninspected line is waiting for an engineer (ENGINEER only)
      fails(await api('get', '/engineer/returns', P()), 403);
      const ni = await ns(s.A.id, E());
      expect(ni.primary.key === 'INSPECT_RETURN' || keys(ni).includes('INSPECT_RETURN')).toBe(true);
      expect([ni.primary, ...ni.also].find((x: any) => x.key === 'INSPECT_RETURN')).toMatchObject({ role: 'ENGINEER', viewer_can_act: true, href: '/jobs/returns' });
      const work = ok(await api('get', `/engineer/returns?kind=BR12_INSPECTION&search=${encodeURIComponent(s.rma)}`, E()));
      expect(work.rows.find((r: any) => r.target_id === s.R1L.id)).toMatchObject({
        kind: 'BR12_INSPECTION', case_id: s.A.id, case_number: s.rma, case_status: 'AUTHORISED', photos: expect.any(Number) });
      expect(work.counts_by_kind).toEqual({ BR12_INSPECTION: expect.any(Number), BR13_OPINION: expect.any(Number) });
      fails(await api('get', '/engineer/returns?kind=OTHER', E()), 400);
      const a = ok(await api('post', `/return-receipt-lines/${s.R1L.id}/inspection`, E(), { outcome: 'RETURNABLE', observed_fault: 'cosmetic dent only' }));
      expect(a.receipts[0].lines[0].inspection).toMatchObject({ outcome: 'RETURNABLE', inspector_id: f.engineer });
      expect(keys(await ns(s.A.id))).toContain('DECIDE_DISPOSITION');
      const after = ok(await api('get', `/engineer/returns?search=${encodeURIComponent(s.rma)}`, E()));
      expect(after.rows.map((r: any) => r.target_id)).not.toContain(s.R1L.id);
      fails(await api('post', `/return-receipt-lines/${s.R1L.id}/inspection`, E(), { outcome: 'UNFIT', observed_fault: 'x' }), 400, /already inspected/);
    });
  });

  // ============================================================== 12C
  describe('12C disposition -> resolution (ledger / BR-08 / BR-11) -> closure', () => {
    it('RESTOCK 1: ledger TRANSFER QUARANTINE -> MAIN_STORE, acknowledged (done)', async () => {
      const before = await balances(f.companyId, s.item, P());
      const a = ok(await api('post', `/return-receipt-lines/${s.R1L.id}/dispositions`, P(), { disposition: 'RESTOCK', qty: 1, reason: 'resaleable' }));
      const d = a.receipts[0].lines[0].dispositions[0];
      expect(d).toMatchObject({ disposition: 'RESTOCK', done: true });
      expect(d.postings[0]).toMatchObject({ movement: 'RESTOCK', state: 'ACKNOWLEDGED' });
      const after = await balances(f.companyId, s.item, P());
      expect([after.main - before.main, before.quarantine - after.quarantine]).toEqual([1, 1]);
      fails(await api('post', `/return-receipt-lines/${s.R1L.id}/dispositions`, P(), { disposition: 'QUARANTINE', qty: 2, reason: 'x' }),
        400, /exceed the received quantity/);
    });

    it('CREDIT 1: needs the live BR-08 invoice; Finance (not Sales) issues a PARTIAL SALES_RETURN credit note; invoice untouched', async () => {
      const a = ok(await api('post', `/return-receipt-lines/${s.R1L.id}/dispositions`, P(), { disposition: 'CREDIT', qty: 1, reason: 'credit the dented unit' }));
      const d = a.receipts[0].lines[0].dispositions.find((x: any) => x.disposition === 'CREDIT');
      expect(d).toMatchObject({ done: false });
      expect(d.credit_request).toMatchObject({ invoice_id: s.invoice.id, br08_credit_note_id: null, qty: '1.0000' });
      s.credit = d.credit_request;
      fails(await api('post', `/return-cases/${s.A.id}/close`, P(), { reason: 'x' }), 400, /not fully received|handoff/);
      fails(await api('post', `/return-credit-requests/${s.credit.id}/issue-credit-note`, S(), {}), 403);
      fails(await api('post', `/return-credit-requests/${s.credit.id}/issue-credit-note`, P(), {}), 403);
      expect(await dbRejects(c, `SELECT br12_fulfil_credit_request($1,$2,$3,NULL)`, [f.companyId, f.sales, s.credit.id])).toMatch(/only Finance/);
      const invBefore = (await c.query(`SELECT invoice_status, amount_paid_paise, total_paise FROM br08_invoices WHERE id=$1`, [s.invoice.id])).rows[0];
      const b = ok(await api('post', `/return-credit-requests/${s.credit.id}/issue-credit-note`, F(), {}));
      const dd = b.receipts[0].lines[0].dispositions.find((x: any) => x.disposition === 'CREDIT');
      expect(dd).toMatchObject({ done: true });
      expect(dd.credit_request.credit_note_number).toMatch(/^CN\/BIAPL\/\d+\/\d{2}-\d{2}$/);
      // 1 x 1250.00 + 9 % + 9 % = 1475.00
      expect(dd.credit_request.credit_note_total_paise).toBe('147500');
      const cn = ok(await api('get', `/credit-notes/${dd.credit_request.br08_credit_note_id}/sales-return`, F()));
      expect(cn).toMatchObject({ reason_code: 'SALES_RETURN', invoice_id: s.invoice.id, total_paise: '147500', credit_note_remaining_paise: '147500' });
      // nothing received on the invoice yet -> nothing refundable now, though the credit note has 1475.00 left (031 cap)
      expect(cn).toMatchObject({ invoice_paid_paise: '0', refundable_paise: '0' });
      expect(cn.lines).toEqual([expect.objectContaining({ quantity: '1.0000', taxable_paise: '125000', cgst_paise: '11250', sgst_paise: '11250' })]);
      const invAfter = (await c.query(`SELECT invoice_status, amount_paid_paise, total_paise FROM br08_invoices WHERE id=$1`, [s.invoice.id])).rows[0];
      expect(invAfter).toEqual(invBefore); // a sales-return credit note never cancels / re-states the invoice
      fails(await api('post', `/return-credit-requests/${s.credit.id}/issue-credit-note`, F(), {}), 400, /already issued/);
      expect(await dbRejects(c, `UPDATE br08_credit_notes SET total_paise=0 WHERE id=$1`, [cn.id])).toMatch(/append_only/);
      expect(await dbRejects(c,
        `INSERT INTO br08_credit_notes(company_id,invoice_id,customer_id,credit_note_number,credit_note_seq,fiscal_year,credit_note_date,
           reason_code,reason,sub_total_paise,cgst_paise,sgst_paise,igst_paise,total_paise,issued_by_id)
         VALUES ($1,$2,$3,'x',0,'0000-00',CURRENT_DATE,'SALES_RETURN','direct',1,0,0,0,1,$4)`,
        [f.companyId, s.invoice.id, f.customerId, f.finance])).toMatch(/issued only from a customer-return \(RMA\) credit request/);
    });

    it('closure with a partially received line is refused; R2 receives the last unit', async () => {
      fails(await api('post', `/return-cases/${s.A.id}/close`, P(), { reason: 'x' }), 400, /not fully received/);
      const a = ok(await api('post', `/return-cases/${s.A.id}/receipts`, P(), { lines: [{ return_line_id: s.Aline, qty: 1, condition: 'GOOD', photos: PH }] }));
      s.R2 = a.receipts[1];
      s.R2L = s.R2.lines[0];
      ok(await api('post', `/return-cases/${s.A.id}/evidence`, P(), { evidence_kind: 'RECEIPT_PHOTO', file_uri: `s3://it/rr2-${RUN}.jpg`, receipt_line_id: s.R2L.id }));
      ok(await api('post', `/return-receipts/${s.R2.id}/verify`, P()));
      ok(await api('post', `/return-receipt-lines/${s.R2L.id}/inspection`, E(), { outcome: 'UNFIT', observed_fault: 'leaking electrolyte' }));
      fails(await api('post', `/return-receipt-lines/${s.R2L.id}/dispositions`, P(), { disposition: 'RESTOCK', qty: 1, reason: 'x' }),
        400, /NO_FAULT or RETURNABLE/);
    });

    it('REFUND 1: a refund needs the issued SALES_RETURN credit note; capped, customer-matched, idempotent; Finance only', async () => {
      const a = ok(await api('post', `/return-receipt-lines/${s.R2L.id}/dispositions`, P(), { disposition: 'REFUND', qty: 1, reason: 'refund the unfit unit' }));
      const req = a.receipts[1].lines[0].dispositions[0].credit_request;
      // no credit note yet -> nothing to refund against
      fails(await api('post', `/credit-notes/${randomUUID()}/refunds`, F(), {
        customer_id: f.customerId, amount_paise: 100, payment_mode: 'NEFT', payment_reference: 'UTR-X', refunded_on: s.today ?? '2026-01-01',
      }, { 'Idempotency-Key': idem() }), 404);
      const b = ok(await api('post', `/return-credit-requests/${req.id}/issue-credit-note`, F(), { reason: `Refund ${s.rma}` }));
      const cnId = b.receipts[1].lines[0].dispositions[0].credit_request.br08_credit_note_id;
      const today = (await c.query(`SELECT to_char(br08_local_today($1),'YYYY-MM-DD') AS d`, [f.companyId])).rows[0].d;
      const body = (amount: number, extra: Record<string, unknown> = {}) => ({
        customer_id: f.customerId, amount_paise: amount, payment_mode: 'NEFT', payment_reference: `UTR-${RUN}`, refunded_on: today, ...extra });
      fails(await api('post', `/credit-notes/${cnId}/refunds`, F(), body(147500)), 400, /Idempotency-Key/);
      fails(await api('post', `/credit-notes/${cnId}/refunds`, P(), body(147500), { 'Idempotency-Key': idem() }), 403);
      fails(await api('post', `/credit-notes/${cnId}/refunds`, F(), body(147501), { 'Idempotency-Key': idem() }), 400, /exceed the issued credit note/);
      const other = (await c.query(`SELECT id FROM customers WHERE company_id=$1 AND customer_code=$2`, [f.companyId, `IT-R12-${RUN}`])).rows[0].id;
      fails(await api('post', `/credit-notes/${cnId}/refunds`, F(), body(1000, { customer_id: other }), { 'Idempotency-Key': idem() }),
        400, /does not match the credit note customer/);
      // 031: the invoice is still UNPAID -> nothing was received, nothing can be refunded (even though the credit note exists)
      expect((await c.query(`SELECT amount_paid_paise::text AS p FROM br08_invoices WHERE id=$1`, [s.invoice.id])).rows[0].p).toBe('0');
      fails(await api('post', `/credit-notes/${cnId}/refunds`, F(), body(147500), { 'Idempotency-Key': idem() }),
        400, /refund exceeds the amount received from the customer/);
      fails(await api('post', `/credit-notes/${cnId}/refunds`, F(), body(1), { 'Idempotency-Key': idem() }),
        400, /refund exceeds the amount received from the customer/);
      // the customer pays Rs 1000.00 against the invoice (BR-08 receipt + allocation)
      const pay = (amount: number, ref: string) => api('post', '/payments', F(), {
        customer_id: f.customerId, amount_paise: amount, received_on: today, payment_mode: 'NEFT', payment_reference: `UTR-R12-${ref}-${RUN}`,
        allocations: [{ invoice_id: s.invoice.id, amount_paise: amount }],
      });
      ok(await pay(100000, 'A'));
      fails(await api('post', `/credit-notes/${cnId}/refunds`, F(), body(100001), { 'Idempotency-Key': idem() }),
        400, /refund exceeds the amount received from the customer \(paid ₹1,000\.00 on invoice/);
      const key = idem();
      const r1 = ok(await api('post', `/credit-notes/${cnId}/refunds`, F(), body(100000), { 'Idempotency-Key': key }));
      // credit note still has 475.00 left, but everything received (1000.00) is refunded -> refundable now 0
      expect(r1).toMatchObject({ refunded_paise: '100000', credit_note_remaining_paise: '47500', invoice_paid_paise: '100000',
        invoice_refunded_paise: '100000', refundable_paise: '0' });
      expect(r1.refunds).toHaveLength(1);
      const r2 = ok(await api('post', `/credit-notes/${cnId}/refunds`, F(), body(100000), { 'Idempotency-Key': key }));
      expect(r2.refunds).toHaveLength(1); // same key + same refund = same posting, no second row
      fails(await api('post', `/credit-notes/${cnId}/refunds`, F(), body(100), { 'Idempotency-Key': key }), 409);
      // everything received is already refunded -> the next paisa is refused, though the credit note still has 47500 left
      fails(await api('post', `/credit-notes/${cnId}/refunds`, F(), body(1), { 'Idempotency-Key': idem() }),
        400, /refund exceeds the amount received from the customer/);
      expect((await caseOf(s.A.id)).receipts[1].lines[0].dispositions[0]).toMatchObject({ disposition: 'REFUND', done: false });
      // a second payment makes the rest refundable; the credit-note cap still applies on top
      ok(await pay(100000, 'B'));
      expect(ok(await api('get', `/credit-notes/${cnId}/sales-return`, F()))).toMatchObject({ refundable_paise: '47500' }); // min(475.00, 2000.00 - 1000.00)
      fails(await api('post', `/credit-notes/${cnId}/refunds`, F(), body(47501), { 'Idempotency-Key': idem() }), 400, /exceed the issued credit note/);
      const r3 = ok(await api('post', `/credit-notes/${cnId}/refunds`, F(), body(47500), { 'Idempotency-Key': idem() }));
      expect(r3).toMatchObject({ refunded_paise: '147500', refundable_paise: '0' });
      const d = (await caseOf(s.A.id)).receipts[1].lines[0].dispositions[0];
      expect(d).toMatchObject({ disposition: 'REFUND', done: true });
      expect(d.credit_request.refunded_paise).toBe('147500');
    });

    it('closure needs the outcome communicated after the last disposition; it never changes the sales order or invoice', async () => {
      fails(await api('post', `/return-cases/${s.A.id}/close`, P(), { reason: 'done' }), 400, /not communicated the outcome/);
      expect(keys(await ns(s.A.id))).toContain('SEND_RETURN_OUTCOME');
      ok(await api('post', `/return-cases/${s.A.id}/communications`, S(), {
        kind: 'OUTCOME', channel: 'EMAIL', recipient: 'buyer@it.example', summary: '1 restocked, 1 credited, 1 refunded' }));
      expect((await caseOf(s.A.id)).closure_blocker).toBeNull();
      expect((await ns(s.A.id)).primary).toMatchObject({ key: 'CLOSE_RETURN', blocker: null });
      fails(await api('post', `/return-cases/${s.A.id}/close`, S(), { reason: 'done' }), 403);
      const closed = ok(await api('post', `/return-cases/${s.A.id}/close`, P(), { reason: 'all lines resolved' }));
      expect(closed).toMatchObject({ status: 'CLOSED', closed_by_id: f.purchase });
      const so = (await c.query(`SELECT status, closed_at FROM br11_sales_orders WHERE id=$1`, [s.so.id])).rows[0];
      expect(so).toEqual(s.soBefore);
      expect((await c.query(`SELECT invoice_status FROM br08_invoices WHERE id=$1`, [s.invoice.id])).rows[0].invoice_status).not.toBe('CANCELLED');
      fails(await api('post', `/return-cases/${s.A.id}/communications`, S(), { kind: 'OTHER', channel: 'EMAIL', recipient: 'x', summary: 'x' }), 400, /CLOSED/);
    });

    it('advance replacement: blocked by default; requested, then approved by the CONFIGURED role (not the requester)', async () => {
      const wl = s.W.lines[0].id;
      const body = { qty: 1, explanation: 'line down at customer', customer_consent_uri: `s3://it/consent-${RUN}.pdf`, commercial_risk_reference: `DEP-${RUN}` };
      fails(await api('post', `/return-lines/${wl}/advance-replacements`, E(), body), 403);
      fails(await api('post', `/return-lines/${wl}/advance-replacements`, S(), { ...body, qty: 3 }), 400, /within the authorised/);
      const a = ok(await api('post', `/return-lines/${wl}/advance-replacements`, S(), body));
      const x = a.advance_replacements[0];
      expect(x).toMatchObject({ status: 'PENDING', replacement_request: null });
      fails(await api('post', `/return-advance-replacements/${x.id}/decision`, P(), { decision: 'APPROVED', reason: 'x' }), 400, /CLIENT-UNCONFIRMED/);
      await c.query(`INSERT INTO br09_authority_config(company_id,decision_kind,approver_role_code,note) VALUES ($1,'REPLACEMENT_APPROVAL','PURCHASE','IT br12')`, [f.companyId]);
      fails(await api('post', `/return-advance-replacements/${x.id}/decision`, S(), { decision: 'APPROVED', reason: 'x' }), 403, /configured role PURCHASE/);
      // T10: nothing can ship against a PENDING exception (BR-11 adapter guard)
      expect(await dbRejects(c, `SELECT br12_enter();
        INSERT INTO br12_replacement_requests(company_id,return_line_id,advance_exception_id,qty,requested_by_id)
          VALUES ('${f.companyId}','${wl}','${x.id}',1,'${f.purchase}');
        SELECT br11_create_replacement_outward('${f.companyId}','${f.purchase}',
          (SELECT id FROM br12_replacement_requests WHERE advance_exception_id='${x.id}'),'CUSTOMER_PICKUP',NULL,'IT','site',NULL)`))
        .toMatch(/APPROVED advance-replacement exception/);
      const b = ok(await api('post', `/return-advance-replacements/${x.id}/decision`, P(), { decision: 'APPROVED', reason: 'deposit received' }));
      s.adv = b.advance_replacements[0];
      expect(s.adv).toMatchObject({ status: 'APPROVED', approver_role_code: 'PURCHASE' });
      expect(s.adv.replacement_request).toMatchObject({ qty: '1.0000', advance_exception_id: x.id });
    });

    it('BR-11 replacement outward: own ROUT number, custody + packing evidence, confirmed stock via the ledger, never the SO line', async () => {
      const reqId = s.adv.replacement_request.id;
      const create = { replacement_request_id: reqId, dispatch_mode: 'COURIER', carrier_name: 'IT Courier', recipient_name: 'IT Stores', destination_address: 'IT site' };
      fails(await api('post', '/replacement-outwards', S(), create), 403);
      fails(await api('post', '/replacement-outwards', s.bPurchase, create), 404); // wrong company
      const o = ok(await api('post', '/replacement-outwards', P(), create));
      expect(o).toMatchObject({ status: 'DRAFT', outward_number: null, customer_id: f.customerId, item_id: s.item, qty: '1.0000', rma_number: s.W.rma_number });
      s.out = o;
      // T11: wrong customer can never be written
      const other = (await c.query(`SELECT id FROM customers WHERE company_id=$1 AND customer_code=$2`, [f.companyId, `IT-R12-${RUN}`])).rows[0].id;
      expect(await dbRejects(c, `SELECT br12_enter(); UPDATE br11_replacement_outwards SET customer_id='${other}' WHERE id='${o.id}'`))
        .toMatch(/immutable|must match/);
      fails(await api('post', `/replacement-outwards/${o.id}/dispatch`, P(), { packing_photo_uri: 's3://it/p.jpg', custody_handover_evidence_uri: ' ' }),
        400, /custody handover evidence/i);
      // no confirmed stock -> the ledger refuses (whole MAIN stock drained inside a rolled-back transaction)
      expect(await dbRejects(c, `
        SELECT fdn_post_movement('${f.companyId}','${s.item}','NOS',
          (SELECT fdn_allocatable('${f.companyId}','${s.item}')),'${f.loc.MAIN_STORE}',NULL,'ISSUE','IT_DRAIN','${o.id}','it-drain-${RUN}','${f.purchase}');
        SELECT br11_dispatch_replacement_outward('${f.companyId}','${f.purchase}','${o.id}','s3://p.jpg','s3://c.pdf',NULL)`))
        .toMatch(/INSUFFICIENT_STOCK/);
      const shippedBefore = (await c.query(`SELECT br11_line_shipped_qty($1) AS q, br11_line_invoiceable_qty($1) AS i`, [s.sol])).rows[0];
      const mainBefore = (await balances(f.companyId, s.item, P())).main;
      const d = ok(await api('post', `/replacement-outwards/${o.id}/dispatch`, P(), {
        packing_photo_uri: `s3://it/rp-${RUN}.jpg`, custody_handover_evidence_uri: `s3://it/rc-${RUN}.pdf`, tracking_reference: `AWB-RPL-${RUN}` }));
      expect(d).toMatchObject({ status: 'DISPATCHED' });
      expect(d.outward_number).toMatch(/^ROUT-BLR-\d{6}$/);
      const j = (await c.query(`SELECT * FROM fdn_inventory_journal WHERE id=$1`, [d.ledger_issue_journal_id])).rows[0];
      expect(j).toMatchObject({ movement_type: 'ISSUE', reference_kind: 'BR11_REPLACEMENT_ISSUE', to_location_id: null });
      expect((await c.query(`SELECT status FROM fdn_inventory_reservations WHERE id=$1`, [d.ledger_reservation_id])).rows[0].status).toBe('CONSUMED');
      expect((await balances(f.companyId, s.item, P())).main).toBe(mainBefore - 1);
      const shippedAfter = (await c.query(`SELECT br11_line_shipped_qty($1) AS q, br11_line_invoiceable_qty($1) AS i`, [s.sol])).rows[0];
      expect(shippedAfter).toEqual(shippedBefore); // no double billing: the original line is untouched
      fails(await api('post', `/replacement-outwards/${o.id}/dispatch`, P(), { packing_photo_uri: 'x', custody_handover_evidence_uri: 'y' }), 400, /already DISPATCHED/);
      const t = (await c.query(`SELECT dispatched_at + interval '1 millisecond' AS t FROM br11_replacement_outwards WHERE id=$1`, [o.id])).rows[0].t;
      const del = ok(await api('post', `/replacement-outwards/${o.id}/delivery`, P(), {
        delivered_at: new Date(t).toISOString(), received_by_name: 'IT Stores', pod_uri: `s3://it/rpod-${RUN}.pdf` }));
      expect(del.status).toBe('DELIVERED');
      const ro = ok(await api('get', `/replacement-outwards/${o.id}`, S()));
      expect(ro).toMatchObject({ id: o.id, status: 'DELIVERED', customer_name: `IT Customer ${RUN}`, rma_number: s.W.rma_number });
      expect([403, 404]).toContain((await api('get', `/replacement-outwards/${o.id}`, s.bPurchase)).status);
    });

    it('the defective unit arrives later: REPLACE settles the advance request; the unsent remainder is closed short; W closes', async () => {
      const wl = s.W.lines[0].id;
      const a = ok(await api('post', `/return-cases/${s.W.id}/receipts`, P(), { lines: [{ return_line_id: wl, qty: 1, condition: 'DAMAGED', photos: PH }] }));
      const r = a.receipts[0];
      ok(await api('post', `/return-cases/${s.W.id}/evidence`, P(), { evidence_kind: 'RECEIPT_PHOTO', file_uri: `s3://it/rw-${RUN}.jpg`, receipt_line_id: r.lines[0].id }));
      ok(await api('post', `/return-receipts/${r.id}/verify`, P()));
      ok(await api('post', `/return-receipt-lines/${r.lines[0].id}/inspection`, E(), { outcome: 'UNFIT', observed_fault: 'dead short' }));
      fails(await api('post', `/return-receipt-lines/${r.lines[0].id}/dispositions`, P(), {
        disposition: 'REPLACE', qty: 1, reason: 'x', replacement_request_id: randomUUID() }), 400, /not for this return line/);
      const b = ok(await api('post', `/return-receipt-lines/${r.lines[0].id}/dispositions`, P(), {
        disposition: 'REPLACE', qty: 1, reason: 'replaced in advance', replacement_request_id: s.adv.replacement_request.id }));
      expect(b.receipts[0].lines[0].dispositions[0]).toMatchObject({ disposition: 'REPLACE', done: true });
      fails(await api('post', `/return-cases/${s.W.id}/close`, P(), { reason: 'x' }), 400, /not fully received or closed short/);
      fails(await api('post', `/return-lines/${wl}/close-remainder`, P(), { reason: '' }), 400);
      const cs = ok(await api('post', `/return-lines/${wl}/close-remainder`, P(), { reason: 'customer keeps the second unit' }));
      expect(cs.lines[0]).toMatchObject({ closed_short_qty: '1.0000', open_qty: '0' });
      ok(await api('post', `/return-cases/${s.W.id}/communications`, S(), { kind: 'OUTCOME', channel: 'PHONE', recipient: 'buyer', summary: 'replaced' }));
      expect(ok(await api('post', `/return-cases/${s.W.id}/close`, P(), { reason: 'replaced' })).status).toBe('CLOSED');
    });

    it('repair inward links only a NEW BR-02 job of the same customer; BR-12 never created a Job ID', async () => {
      expect(await dbRejects(c, `SELECT br12_link_repair_job($1,$2,$3,$4)`, [f.companyId, f.purchase, randomUUID(), randomUUID()]))
        .toMatch(/repair link not found/);
      const jobsAfter = (await c.query(`SELECT count(*)::int AS n FROM service_jobs WHERE company_id=$1`, [f.companyId])).rows[0].n;
      expect(jobsAfter).toBe(s.jobsBefore); // T21
    });

    it('REPAIR_INWARD end to end: inspection REPAIR_REQUIRED -> pending link -> the NEW BR-02 job is linked (coverage audit)', async () => {
      // a fresh RMA of 1 (6 delivered; A 3 + W 2 - 1 closed short = 4 authorised)
      const R = ok(await register(1));
      ok(await api('post', `/return-cases/${R.id}/decision`, P(), { decision: 'APPROVED', reason: 'unit failed in service' }));
      const rcv = ok(await api('post', `/return-cases/${R.id}/receipts`, P(), { lines: [{ return_line_id: R.lines[0].id, qty: 1, condition: 'GOOD', photos: PH }] }));
      const rl = rcv.receipts[0].lines[0];
      ok(await api('post', `/return-cases/${R.id}/evidence`, P(), { evidence_kind: 'RECEIPT_PHOTO', file_uri: `s3://it/rr-${RUN}.jpg`, receipt_line_id: rl.id }));
      ok(await api('post', `/return-receipts/${rcv.receipts[0].id}/verify`, P()));
      ok(await api('post', `/return-receipt-lines/${rl.id}/inspection`, E(), { outcome: 'REPAIR_REQUIRED', observed_fault: 'relay coil open' }));
      const d = ok(await api('post', `/return-receipt-lines/${rl.id}/dispositions`, P(), { disposition: 'REPAIR_INWARD', qty: 1, reason: 'repair under BR-02' }));
      const disp = d.receipts[0].lines[0].dispositions[0];
      expect(disp).toMatchObject({ disposition: 'REPAIR_INWARD', done: false, repair_link: { service_job_id: null } });
      const linkId = disp.repair_link.id;

      // the NEW job comes from the normal BR-02 inward -> verify (BR-12 never creates one)
      const jin = ok(await api('post', '/inward-receipts', P(), {
        customer_id: f.customerId, receipt_at: pastIso(), receipt_channel: 'WALK_IN', customer_dc_number: `RMA-DC-${RUN}` }));
      const g = ok(await api('post', `/inward-receipts/${jin.id}/equipment-groups`, P(), { assembly_id: f.assemblyId, quantity_received: 1 }));
      const unit = ok(await api('post', `/equipment-groups/${g.id}/expand`, P(), { location_id: f.custodyLocationId, custodian_id: f.purchase })).units[0];
      ok(await api('post', `/equipment-units/${unit.id}/photos`, P(), { file_uri: `s3://it/ru-${RUN}.jpg`, file_name: 'unit.jpg' }));
      const job = ok(await api('post', `/equipment-units/${unit.id}/verify`, P())).job;

      fails(await api('post', `/return-repair-links/${linkId}/link`, S(), { service_job_id: job.id }), 403);
      fails(await api('post', `/return-repair-links/${linkId}/link`, P(), { service_job_id: randomUUID() }), 404, /job not found/);
      const linked = ok(await api('post', `/return-repair-links/${linkId}/link`, P(), { service_job_id: job.id }));
      const after = linked.receipts[0].lines[0].dispositions[0];
      expect(after).toMatchObject({ done: true, repair_link: { service_job_id: job.id, linked_by_id: P() } });
      fails(await api('post', `/return-repair-links/${linkId}/link`, P(), { service_job_id: job.id }), 400);
      // exactly one new Job ID, and it was made by BR-02
      const n = (await c.query(`SELECT count(*)::int AS n FROM service_jobs WHERE company_id=$1`, [f.companyId])).rows[0].n;
      expect(n).toBe(s.jobsBefore + 1);
    });

    it('reads: list + detail are company-scoped; desk roles only', async () => {
      const soNo = (await c.query(`SELECT sales_order_number FROM br11_sales_orders WHERE id=$1`, [s.so.id])).rows[0].sales_order_number;
      const list = ok(await api('get', `/return-cases?search=${encodeURIComponent(soNo)}`, P()));
      expect(list.rows.map((r: any) => r.id)).toEqual(expect.arrayContaining([s.A.id, s.W.id, s.L.id]));
      expect(list.rows.find((r: any) => r.id === s.A.id)).toMatchObject({ status: 'CLOSED', rma_number: s.rma, closure_blocker: null });
      // employee names (additive): registrant on the list row; every actor id of the detail resolved to a full name
      const nameOf = async (id: string) => (await c.query(`SELECT full_name FROM employees WHERE id=$1`, [id])).rows[0].full_name;
      expect(list.rows.find((r: any) => r.id === s.A.id).registered_by_name).toBe(await nameOf(f.sales));
      const d = ok(await api('get', `/return-cases/${s.A.id}`, f.finance));
      expect(d).toMatchObject({ registered_by_name: await nameOf(f.sales), closed_by_name: await nameOf(d.closed_by_id),
        decided_by_name: await nameOf(d.decided_by_id) });
      expect(d.employee_names).toMatchObject({ [f.engineer]: await nameOf(f.engineer), [f.sales]: await nameOf(f.sales) });
      for (const id of [d.receipts[0].received_by_id, d.receipts[0].verified_by_id]) expect(d.employee_names[id]).toBe(await nameOf(id));
      fails(await api('get', `/return-cases/${s.A.id}`, f.stores), 403);
      fails(await api('get', `/return-cases/${s.A.id}`, s.bPurchase), 404);
      fails(await api('get', '/return-cases?status=OPEN', P()), 400);
    });
  });
});
