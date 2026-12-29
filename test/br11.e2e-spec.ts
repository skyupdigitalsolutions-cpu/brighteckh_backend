import { randomUUID } from 'crypto';
import { Client } from 'pg';
import {
  uniqueGstin, api, balances, bridge, createItem, db, dbRejects, employeeIn, Fixtures, fails, idem, invoiceReminder, ok, otherCompany, RUN, setupFixtures,
} from './helpers';

/**
 * BR-11 Sales & Supply through the live API, plus its BR-06 SALES_ORDER and
 * BR-08 PRODUCT_SALES extensions. Tests run in order and share state `s`.
 *
 * Stock story (fresh item => 0):
 *   order 6 -> reserve fails (0 stock) -> SALES_ORDER PO 6 via BR-06 -> GRN 6 into MAIN
 *   -> reserve 4 + 2 (real ledger) -> outward 4 (ISSUE out of MAIN) -> POD 4
 *   -> invoice 4 (DELIVERY trigger) -> outward 2 -> POD 2 -> invoice 2 -> paid -> closed.
 * Money: 125000 paise/unit pre-tax; KA customer -> CGST 9% + SGST 9%.
 *
 * CLIENT-UNCONFIRMED config (invoice trigger, payment-before-closure, product GST
 * rate) is assigned TEMPORARILY by this suite and restored afterwards -- these are
 * test values, not decisions.
 */
// "Now" for evidence / POD timestamps, 5 s back: the DB refuses future times (received_at > now()), and a client clock
// running ahead of the DB server (seen: ~0.8 s on the dev machine vs Neon) would otherwise make "now" look future.
const pastIso = () => new Date(Date.now() - 5000).toISOString();
// POD time must lie between the outward's dispatch and the DB's now(): use the server's own dispatch time (+1 ms).
let podIso: (outwardId: string) => Promise<string>;

describe('BR-11 Sales & Supply (enquiry -> quote -> SO -> reserve -> outward -> POD -> BR-08 invoice -> closure)', () => {
  let c: Client;
  let f: Fixtures;
  const s: Record<string, any> = {};
  let savedPolicy: any[] | null = null; // null until beforeAll has SAVED the rows: a restore with nothing saved would wipe the company's real config (6 Dec 2026)
  let savedGst: any[] | null = null;
  let jobsBefore = 0;
  const P = () => f.purchase;
  /** GET /sales-supply/<list>?<qs> as `actor` (default Purchase). */
  const desk = async (list: string, qs: string, actor = f.purchase) => ok(await api('get', `/sales-supply/${list}?${qs}`, actor));
  const deskRow = async (list: string, search: string, actor = f.purchase) => {
    const page = await desk(list, `search=${encodeURIComponent(search)}`, actor);
    expect(page.total).toBe(1);
    return page.rows[0];
  };
  const S = () => f.sales;
  const F = () => f.finance;
  const PRICE = 125000;
  /** GET /next-step/:kind/:id (§4z) as `actor`; `keys` = primary + also action keys in order. */
  const ns = async (kind: string, id: string, actor = f.purchase) => ok(await api('get', `/next-step/${kind}/${id}`, actor));
  const keys = (n: any) => [n.primary?.key, ...n.also.map((t: any) => t.key)].filter(Boolean);

  beforeAll(async () => {
    c = await db();
    podIso = async (id) => new Date((await c.query(
      `SELECT dispatched_at + interval '1 millisecond' AS t FROM br11_outward_batches WHERE id=$1`, [id])).rows[0].t).toISOString();
    f = await setupFixtures(c);
    s.item = await createItem(f.purchase, true, 'sale-product');
    // a sellable item carries its HSN (Finance sets it); '8532' = the test GST rate's own HSN, so invoice lines read the same either way
    ok(await api('patch', `/masters/items/${s.item}`, f.finance, { hsn_tax: '8532' }));
    s.draftItem = await createItem(f.purchase, false, 'sale-unapproved');
    s.bridge = await bridge(c, s.item, 'APPROVED');
    s.pendingCustomer = (await c.query(
      `INSERT INTO customers(company_id,customer_code,customer_name,status,gstin,state_code,billing_address)
       VALUES ($1,$2,$3,'PENDING_APPROVAL',$4,'29','IT pending address') RETURNING id`,
      [f.companyId, `IT-CUST-${RUN}P`, `IT Customer ${RUN}P`, uniqueGstin('29', 'br11-pending')])).rows[0].id;
    s.companyB = await otherCompany(c);
    s.bPurchase = await employeeIn(c, s.companyB, 'PUR', 'PURCHASE', 'B');

    savedPolicy = (await c.query(`SELECT * FROM br11_company_policies WHERE company_id=$1`, [f.companyId])).rows;
    await c.query(`DELETE FROM br11_company_policies WHERE company_id=$1`, [f.companyId]);
    savedGst = (await c.query(`SELECT * FROM br08_gst_rate_config WHERE quote_line_type='PRODUCT_SALE'`)).rows;
    await c.query(`DELETE FROM br08_gst_rate_config WHERE quote_line_type='PRODUCT_SALE'`);
    jobsBefore = (await c.query(`SELECT count(*)::int AS n FROM service_jobs WHERE company_id=$1`, [f.companyId])).rows[0].n;

    // invoicing profile: fill ONLY missing fields (never overwrite a configured profile) -- same as the BR-08 suite
    const prof = ok(await api('get', '/br08/entity-profile', F()));
    const patch: Record<string, string> = {};
    if (!prof.gstin) patch.gstin = '29AAACB0000B1Z5';
    if (!prof.registered_address) patch.registered_address = 'IT staging address, Bengaluru';
    if (!prof.bank_name) patch.bank_name = 'IT Staging Bank';
    if (!prof.bank_account_no) patch.bank_account_no = '000111222333';
    if (!prof.bank_ifsc) patch.bank_ifsc = 'HDFC0000001';
    if (Object.keys(patch).length) ok(await api('put', '/br08/entity-profile', f.admin, patch));
    s.today = (await c.query(`SELECT to_char(br08_local_today($1),'YYYY-MM-DD') AS d`, [f.companyId])).rows[0].d;
    s.validity = (await c.query(`SELECT to_char(br08_local_today($1)+30,'YYYY-MM-DD') AS d`, [f.companyId])).rows[0].d;
  });

  afterAll(async () => {
    try {
      if (savedPolicy) await c.query(`DELETE FROM br11_company_policies WHERE company_id=$1`, [f.companyId]);
      for (const r of savedPolicy ?? []) {
        await c.query(
          `INSERT INTO br11_company_policies(company_id,invoice_trigger,requires_full_payment_for_closure,note,updated_by_id,updated_at,
             advance_policy)
           VALUES ($1,$2,$3,$4,$5,$6,$7)`,
          [r.company_id, r.invoice_trigger, r.requires_full_payment_for_closure, r.note, r.updated_by_id, r.updated_at,
            r.advance_policy ?? null]);
      }
      if (savedGst) await c.query(`DELETE FROM br08_gst_rate_config WHERE quote_line_type='PRODUCT_SALE'`);
      for (const r of savedGst ?? []) {
        await c.query(
          `INSERT INTO br08_gst_rate_config(id,quote_line_type,hsn_sac,cgst_rate,sgst_rate,igst_rate,is_active,created_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
          [r.id, r.quote_line_type, r.hsn_sac, r.cgst_rate, r.sgst_rate, r.igst_rate, r.is_active, r.created_at]);
      }
    } finally { await c?.end(); }
  });

  const enquiryBody = (customerId: string) => ({
    customer_id: customerId, enquiry_channel: 'EMAIL', enquiry_details: 'Need 6 x drive capacitors',
    source_evidence_uri: `s3://it/enq-${RUN}.eml`,
    lines: [{ product_description: 'Electrolytic capacitor', item_id: s.item, requested_qty: 6, uom: 'NOS', desired_condition: 'NEW' }],
  });
  const quoteTerms = { validity_until: '', payment_terms: 'Advance Rs 500, balance 30 days', delivery_terms: 'Ex-works BLR',
    warranty_terms: '3 months', tax_terms: 'GST extra as applicable' };
  const line = (item: string) => ({ item_id: item, product_condition: 'NEW', qty: 6, unit_price_paise: PRICE,
    list_unit_price_paise: 140000, manufacturer: 'IT Mfr', part_number: 'CAP-470' });

  // ============================================================== 11A enquiry + quote

  describe('11A enquiry -> quotation', () => {
    it('only SALES registers an enquiry; DB-numbered SE-<CODE>-000001', async () => {
      fails(await api('post', '/sales-enquiries', P(), enquiryBody(f.customerId)), 403);
      fails(await api('post', '/sales-enquiries', S(), { ...enquiryBody(f.customerId), enquiry_number: 'SE-FAKE-1' }), 400);
      s.enq = ok(await api('post', '/sales-enquiries', S(), enquiryBody(f.customerId)));
      expect(s.enq.enquiry_number).toMatch(/^SE-BLR-\d{6}$/);
      expect(s.enq.status).toBe('RECEIVED');
      expect(s.enq.lines).toHaveLength(1);
      // Sales & Supply desk: enriched enquiry row, customer name for every desk role (Finance included).
      const row = await deskRow('enquiries', s.enq.enquiry_number, F());
      expect(row).toMatchObject({ id: s.enq.id, status: 'RECEIVED', customer_id: f.customerId, line_count: 1, quote_count: 0, latest_quote_id: null });
      expect(row.customer_name).toBe(`IT Customer ${RUN}`);
      expect(row).toHaveProperty('sales_owner_name');
      // next step: Purchase asks suppliers / prices it; Sales sees whose step it is, cannot act
      const nE = await ns('SALES_ENQUIRY', s.enq.id, S());
      expect(nE).toMatchObject({ kind: 'SALES_ENQUIRY', record_number: s.enq.enquiry_number, done: false });
      expect(nE.primary).toMatchObject({ key: 'SEND_RFQ', role: 'PURCHASE', role_label: 'Purchase', viewer_can_act: false, blocker: null });
      expect((await ns('SALES_ENQUIRY', s.enq.id)).primary).toMatchObject({ key: 'SEND_RFQ', viewer_can_act: true, href: `/p/supply/enquiries/${s.enq.id}` });
      fails(await api('get', `/next-step/SALES_ENQUIRY/${s.enq.id}`, f.stores), 403);
      fails(await api('get', `/next-step/SALES_ENQUIRY/${s.enq.id}`, s.bPurchase), 403);
      fails(await api('get', `/next-step/NOPE/${s.enq.id}`, P()), 400);
      fails(await api('get', `/next-step/SALES_ENQUIRY/not-a-uuid`, P()), 400);
      fails(await api('get', `/next-step/SALES_ENQUIRY/${randomUUID()}`, P()), 404);
    });

    it('only PURCHASE prices a quote (SALES 403); quote numbered SQ-<CODE>-000001, separate from the BR-04 QT series', async () => {
      quoteTerms.validity_until = s.validity;
      fails(await api('post', '/sales-quotes', S(), { enquiry_id: s.enq.id, ...quoteTerms }), 403);
      // mandatory upfront: a validity date in the past is refused when typed (issue would refuse the quote later)
      fails(await api('post', '/sales-quotes', P(), { enquiry_id: s.enq.id, ...quoteTerms, validity_until: '2020-01-01' }), 400, /Valid until can't be in the past/);
      s.quote = ok(await api('post', '/sales-quotes', P(), { enquiry_id: s.enq.id, ...quoteTerms }));
      expect(s.quote.quote_number).toMatch(/^SQ-BLR-\d{6}$/);
      s.rev0 = s.quote.revisions[0];
      expect(s.rev0).toMatchObject({ revision_no: 0, revision_status: 'DRAFT' });
      const enq = ok(await api('get', `/sales-enquiries/${s.enq.id}`, S()));
      expect(enq.status).toBe('QUOTED');
      fails(await api('post', `/sales-quote-revisions/${s.rev0.id}/lines`, S(), line(s.item)), 403);
      const q = await deskRow('quotes', s.quote.quote_number);
      expect(q).toMatchObject({
        quote_id: s.quote.id, stage: 'TO_PRICE', revision_no: 0, revision_status: 'DRAFT', revisions_count: 1, line_count: 0,
        total_paise: '0', enquiry_number: s.enq.enquiry_number, last_sent_at: null, latest_response_kind: null, sales_order_count: 0,
      });
      expect(await deskRow('enquiries', s.enq.enquiry_number)).toMatchObject({ status: 'QUOTED', quote_count: 1, latest_quote_id: s.quote.id });
      expect((await ns('SALES_ENQUIRY', s.enq.id)).primary).toMatchObject({ key: 'ISSUE_QUOTE', role: 'PURCHASE', href: `/p/supply/quotes/${s.quote.id}` });
      const nQ = await ns('SALES_QUOTE', s.quote.id, S());
      expect(nQ.primary).toMatchObject({ key: 'ISSUE_QUOTE', role: 'PURCHASE', viewer_can_act: false });
      expect(nQ.steps.map((x: any) => [x.key, x.state])).toEqual([['PRICE', 'current'], ['ISSUE', 'pending'], ['SEND', 'pending'], ['RESPONSE', 'pending'], ['ORDER', 'pending']]);
    });

    it('A02: an unapproved Item Master item blocks quotation issue', async () => {
      ok(await api('post', `/sales-quote-revisions/${s.rev0.id}/lines`, P(), line(s.draftItem)));
      fails(await api('post', `/sales-quote-revisions/${s.rev0.id}/issue`, P()), 400, /APPROVED\/ACTIVE in the Item Master/);
      ok(await api('post', `/sales-quote-revisions/${s.rev0.id}/cancel`, P()));
    });

    it('A01: a PENDING customer can be quoted in draft but the issue is blocked (11A-03)', async () => {
      const enq = ok(await api('post', '/sales-enquiries', S(), enquiryBody(s.pendingCustomer)));
      const q = ok(await api('post', '/sales-quotes', P(), { enquiry_id: enq.id, ...quoteTerms }));
      ok(await api('post', `/sales-quote-revisions/${q.revisions[0].id}/lines`, P(), line(s.item)));
      fails(await api('post', `/sales-quote-revisions/${q.revisions[0].id}/issue`, P()), 400, /customer is APPROVED/);
    });

    it('revision 1 needs a reason; issued revision + its lines are immutable (API and DB)', async () => {
      fails(await api('post', `/sales-quotes/${s.quote.id}/revisions`, P(), { ...quoteTerms }), 400);
      const q = ok(await api('post', `/sales-quotes/${s.quote.id}/revisions`, P(), { ...quoteTerms, revision_reason: 'replace unapproved item' }));
      s.rev1 = q.revisions.find((r: any) => r.revision_no === 1);
      s.qline = ok(await api('post', `/sales-quote-revisions/${s.rev1.id}/lines`, P(), line(s.item)));
      expect(s.qline.line_total_paise).toBe(String(6 * PRICE));
      const issued = ok(await api('post', `/sales-quote-revisions/${s.rev1.id}/issue`, P()));
      expect(issued.revisions.find((r: any) => r.revision_no === 1).revision_status).toBe('ISSUED');
      // 11A-06: availability is display-only and comes from the ledger (fresh item = 0)
      expect(Number(issued.revisions.find((r: any) => r.revision_no === 1).lines[0].ledger_allocatable_qty)).toBe(0);

      fails(await api('post', `/sales-quote-revisions/${s.rev1.id}/lines`, P(), line(s.item)), 400, /immutable/);
      expect(await dbRejects(c, `UPDATE br11_quote_lines SET unit_price_paise=1 WHERE id=$1`, [s.qline.id])).toMatch(/immutable/);
      expect(await dbRejects(c, `UPDATE br11_quote_revisions SET validity_until=validity_until+1 WHERE id=$1`, [s.rev1.id])).toMatch(/immutable/);
    });

    it('SALES sends the issued quote and records the response (Purchase cannot)', async () => {
      // Desk stage follows the LATEST revision: rev 1 issued, not yet sent -> ISSUED, with rev 1's total.
      expect(await deskRow('quotes', s.quote.quote_number, S())).toMatchObject({
        stage: 'ISSUED', revision_no: 1, revision_status: 'ISSUED', revisions_count: 2, line_count: 1, total_paise: String(6 * PRICE),
      });
      fails(await api('post', `/sales-quote-revisions/${s.rev1.id}/dispatch`, P(), { channel: 'EMAIL', recipient: 'buyer@it.example' }), 403);
      expect((await ns('SALES_QUOTE', s.quote.id, S())).primary).toMatchObject({ key: 'SEND_QUOTE', role: 'SALES', viewer_can_act: true, href: `/s/product-quotes/${s.quote.id}` });
      // missing HSN is raised on the QUOTE already (long before invoicing): a parallel Finance task + the Finance badge / dashboard
      // leaf + the HSN screen's "needed" view; the quote line carries the flag. Nothing else about the step changes.
      expect(keys(await ns('SALES_QUOTE', s.quote.id, S()))).not.toContain('SET_ITEM_HSN');
      await c.query(`UPDATE fdn_item_master SET hsn_tax = NULL WHERE id = $1`, [s.item]);
      try {
        const code = (await c.query(`SELECT trim(item_code) AS c FROM fdn_item_master WHERE id=$1`, [s.item])).rows[0].c;
        const nH = await ns('SALES_QUOTE', s.quote.id, F());
        expect(nH.primary).toMatchObject({ key: 'SEND_QUOTE', blocker: null });
        expect(nH.also.find((x: any) => x.key === 'SET_ITEM_HSN')).toMatchObject({
          role: 'FINANCE', viewer_can_act: true, href: `/f/masters?search=${encodeURIComponent(code)}`, title: 'Add the HSN code for 1 item before invoicing' });
        expect(nH.also.find((x: any) => x.key === 'SET_ITEM_HSN').detail).toContain(code);
        const hsn = ok(await api('get', `/masters/items-hsn?needed_for_sales=true&search=${encodeURIComponent(code)}`, F()));
        expect(hsn.rows).toHaveLength(1);
        expect(hsn.rows[0]).toMatchObject({ id: s.item, hsn_needed: true, hsn_valid: false });
        expect(hsn.rows[0].open_sales).toBeGreaterThanOrEqual(1);
        expect(hsn.open_sales_missing_hsn).toBeGreaterThanOrEqual(1);
        const leaf = ok(await api('get', '/notifications/nav-counts', F())).tabs.find((t: any) => t.key === '/f/masters');
        expect(leaf).toMatchObject({ parent: '/f/masters', label: 'Items on open sales missing an HSN code' });
        expect(leaf.pending).toBeGreaterThanOrEqual(1);
        const quote = ok(await api('get', `/sales-quotes/${s.quote.id}`, P()));
        expect(quote.revisions.at(-1).lines[0].item_hsn_missing).toBe(true);
        const items = ok(await api('get', `/stock/items?search=${encodeURIComponent(code)}`, P()));
        expect(items.rows.find((r: any) => r.id === s.item)).toMatchObject({ hsn_tax: null, hsn_valid: false });
      } finally {
        ok(await api('patch', `/masters/items/${s.item}`, f.finance, { hsn_tax: '8532' }));
      }
      expect(keys(await ns('SALES_QUOTE', s.quote.id, F()))).not.toContain('SET_ITEM_HSN');
      expect(ok(await api('get', `/sales-quotes/${s.quote.id}`, P())).revisions.at(-1).lines[0].item_hsn_missing).toBe(false);
      ok(await api('post', `/sales-quote-revisions/${s.rev1.id}/dispatch`, S(), { channel: 'EMAIL', recipient: 'buyer@it.example' }));
      expect(await deskRow('quotes', s.quote.quote_number)).toMatchObject({ stage: 'WITH_CUSTOMER', last_sent_channel: 'EMAIL' });
      expect((await ns('SALES_QUOTE', s.quote.id, S())).primary).toMatchObject({ key: 'RECORD_RESPONSE', role: 'SALES' });
      ok(await api('post', `/sales-quote-revisions/${s.rev1.id}/responses`, S(), { response_kind: 'ACCEPTED' }));
      const accepted = await desk('quotes', `stage=ACCEPTED&search=${encodeURIComponent(s.quote.quote_number)}`);
      expect(accepted.rows.map((r: any) => r.quote_id)).toEqual([s.quote.id]);
      expect(accepted.rows[0]).toMatchObject({ latest_response_kind: 'ACCEPTED' });
      expect((await desk('quotes', `stage=TO_PRICE&search=${encodeURIComponent(s.quote.quote_number)}`)).total).toBe(0);
      expect((await ns('SALES_QUOTE', s.quote.id, S())).primary).toMatchObject({ key: 'CREATE_ORDER', role: 'SALES', viewer_can_act: true });
      // the enquiry is finished and points at the issued quote
      const nE = await ns('SALES_ENQUIRY', s.enq.id, S());
      expect(nE).toMatchObject({ done: true, primary: null, continues_at: { kind: 'SALES_QUOTE', id: s.quote.id, label: s.quote.quote_number } });
      expect(nE.continues_at.href_by_role.SALES).toBe(`/s/product-quotes/${s.quote.id}`);
    });

    it('Sales & Supply desk: desk roles only, company-scoped, filters validated, no supplier cost anywhere', async () => {
      for (const list of ['enquiries', 'quotes', 'orders', 'outwards']) {
        fails(await api('get', `/sales-supply/${list}`, f.stores), 403);
        fails(await api('get', `/sales-supply/${list}`, f.engineer), 403);
        const other = ok(await api('get', `/sales-supply/${list}?page_size=100&search=${encodeURIComponent(RUN)}`, s.bPurchase));
        expect(other.total).toBe(0);
      }
      fails(await api('get', '/sales-supply/quotes?stage=SENT', P()), 400);
      fails(await api('get', '/sales-supply/orders?status=OPEN', P()), 400);
      fails(await api('get', '/sales-supply/orders?page_size=101', P()), 400);
      const body = JSON.stringify(await desk('quotes', `search=${encodeURIComponent(s.quote.quote_number)}`));
      expect(body).not.toMatch(/quoted_unit_price|supplier|cost/);
    });

    it('A04: another company cannot read the quote', async () => {
      fails(await api('get', `/sales-quotes/${s.quote.id}`, s.bPurchase), 403);
    });
  });

  // ============================================================== 11B order

  describe('11B Sales Order -> verification -> payment terms', () => {
    it('SO lines = accepted quote lines only; qty <= quoted; price cannot be sent', async () => {
      fails(await api('post', '/sales-orders', S(), { quote_revision_id: s.rev1.id, lines: [{ quote_line_id: s.qline.id, accepted_qty: 7 }] }),
        400, /exceeds the quoted quantity/);
      fails(await api('post', '/sales-orders', S(), {
        quote_revision_id: s.rev1.id, lines: [{ quote_line_id: s.qline.id, accepted_qty: 6, unit_price_paise: 1 }] }), 400);
      fails(await api('post', '/sales-orders', S(), { quote_revision_id: s.rev0.id, lines: [{ quote_line_id: s.qline.id, accepted_qty: 6 }] }),
        400, /ISSUED quote revision/);
      s.so = ok(await api('post', '/sales-orders', S(), {
        quote_revision_id: s.rev1.id, customer_order_reference: `PO-${RUN}`, lines: [{ quote_line_id: s.qline.id, accepted_qty: 6 }] }));
      expect(s.so).toMatchObject({ status: 'DRAFT', sales_order_number: null });
      expect(s.so.lines[0]).toMatchObject({ unit_price_paise: String(PRICE) });
      s.sol = s.so.lines[0].sales_order_line_id;
      const nO = await ns('SALES_ORDER', s.so.id, S());
      expect(nO.primary).toMatchObject({ key: 'ATTACH_AUTHORISATION', role: 'SALES', viewer_can_act: true, blocker: null });
      expect(nO.steps[0]).toMatchObject({ key: 'AUTHORISATION', state: 'current' });
      // the quote is done: the flow continues on the order
      expect(await ns('SALES_QUOTE', s.quote.id, S())).toMatchObject({ done: true, continues_at: { kind: 'SALES_ORDER', id: s.so.id } });
    });

    it('verification: PURCHASE only, needs verified customer evidence; assigns SO-<CODE>-000001', async () => {
      fails(await api('post', `/sales-orders/${s.so.id}/authorisations`, S(), {
        source_kind: 'EMAIL_AUTHORISATION', received_at: pastIso(), evidence_uri: 's3://it/po.eml' }), 400, /email sender is required/i);
      const ev = ok(await api('post', `/sales-orders/${s.so.id}/authorisations`, S(), {
        source_kind: 'CUSTOMER_PO', source_reference: `PO-${RUN}`, received_at: pastIso(), evidence_uri: `s3://it/po-${RUN}.pdf` }));
      fails(await api('post', `/sales-orders/${s.so.id}/verify`, S(), { authorisation_event_id: ev.id }), 403);
      const nV = await ns('SALES_ORDER', s.so.id, S());
      expect(nV.primary).toMatchObject({ key: 'VERIFY_ORDER', role: 'PURCHASE', viewer_can_act: false });
      expect(nV.primary.detail).toMatch(/record the payment terms/);
      // mandatory upfront: no advance policy loaded here, so verifying without the order's payment terms is refused (and
      // nothing changes); the terms ride on the verification so RECORD_PAYMENT_TERMS can never surface later
      fails(await api('post', `/sales-orders/${s.so.id}/verify`, P(), { authorisation_event_id: ev.id }), 400, /Payment terms are required to verify this order/);
      fails(await api('post', `/sales-orders/${s.so.id}/verify`, P(), { authorisation_event_id: ev.id,
        payment_terms: { advance_kind: 'FIXED_AMOUNT', accepted_terms_evidence_uri: 's3://it/terms.pdf' } }), 400, /Advance amount is required/);
      expect(ok(await api('get', `/sales-orders/${s.so.id}`, P())).status).toBe('DRAFT');
      const v = ok(await api('post', `/sales-orders/${s.so.id}/verify`, P(), { authorisation_event_id: ev.id,
        payment_terms: { advance_kind: 'FIXED_AMOUNT', required_amount_paise: 50000, accepted_terms_evidence_uri: 's3://it/terms.pdf' } }));
      expect(v.payment_terms).toMatchObject({ advance_kind: 'FIXED_AMOUNT', required_amount_paise: '50000' });
      expect(v.status).toBe('VERIFIED');
      expect(v.sales_order_number).toMatch(/^SO-BLR-\d{6}$/);
      expect(await dbRejects(c, `UPDATE br11_sales_order_lines SET accepted_qty=1 WHERE id=$1`, [s.sol])).toMatch(/immutable/);
      expect(await dbRejects(c, `UPDATE br11_sales_orders SET status='DELIVERED' WHERE id=$1`, [s.so.id])).toMatch(/not allowed directly/);
    });

    it('11B-02: no blanket advance -- THIS order\'s terms were recorded at verification; a required advance needs Finance', async () => {
      // the terms came with the verification, so the "Record payment terms" blocker never appears
      const nT = await ns('SALES_ORDER', s.so.id);
      expect(keys(nT)).not.toContain('RECORD_PAYMENT_TERMS');
      expect(nT.steps.find((x: any) => x.key === 'TERMS').state).toBe('done');
      fails(await api('post', `/sales-orders/${s.so.id}/payment-terms`, S(), {
        advance_kind: 'FIXED_AMOUNT', required_amount_paise: 50000, accepted_terms_evidence_uri: 's3://it/terms.pdf' }), 403);
      fails(await api('post', `/sales-order-lines/${s.sol}/reservations`, P(), { qty: 2 }, { 'Idempotency-Key': idem() }),
        400, /require an advance/);
      // pre-flight: no customer payment covers the advance yet, so confirming would be refused -> blocked with the fix (Finance)
      const nA = await ns('SALES_ORDER', s.so.id, F());
      expect(nA.primary).toMatchObject({ key: 'CONFIRM_ADVANCE', role: 'FINANCE', viewer_can_act: false, href: `/f/advances?order=${s.so.id}` });
      expect(nA.primary.detail).toMatch(/₹500\.00/);
      expect(nA.primary.blocker).toMatchObject({ fix_role: 'FINANCE', fix_href: '/f/receipts' });
      expect(nA.primary.blocker.reason).toMatch(/No payment from the customer covers the advance of ₹500\.00/);

      // Finance advances queue: the order's recorded terms need an advance Finance hasn't confirmed yet.
      const pending = await desk('orders', `advance_pending=true&search=${encodeURIComponent(`PO-${RUN}`)}`, F());
      expect(pending.rows.map((r: any) => r.id)).toEqual([s.so.id]);
      expect(pending.rows[0]).toMatchObject({
        advance_kind: 'FIXED_AMOUNT', advance_required_amount_paise: '50000', advance_required_percent: null, advance_cleared: false,
        advance_confirmed_at: null,
      });
      expect(pending.rows[0].payment_terms_recorded_at).toBeTruthy();
      expect(pending.rows[0].payment_terms_recorded_by_name).toBeTruthy();
      expect((await desk('orders', `advance_pending=false&search=${encodeURIComponent(`PO-${RUN}`)}`, F())).total).toBe(0);
      fails(await api('get', '/sales-supply/orders?advance_pending=maybe', F()), 400);

      s.advanceReceipt = ok(await api('post', '/payments', F(), {
        customer_id: f.customerId, amount_paise: 50000, received_on: s.today, payment_mode: 'NEFT', payment_reference: `ADV-${RUN}` }));
      // Receipt list (the advance picker): full coverage available before any confirmation; Finance / Management only.
      fails(await api('get', `/payments?customer_id=${f.customerId}`, P()), 403);
      fails(await api('get', `/payments?customer_id=${f.customerId}`, S()), 403);
      expect((await ns('SALES_ORDER', s.so.id, F())).primary).toMatchObject({ key: 'CONFIRM_ADVANCE', viewer_can_act: true, blocker: null });
      const before = ok(await api('get', `/payments?customer_id=${f.customerId}&search=${encodeURIComponent(`ADV-${RUN}`)}`, F()));
      expect(before.rows).toHaveLength(1);
      expect(before.rows[0]).toMatchObject({
        id: s.advanceReceipt.id, amount_paise: '50000', unallocated_paise: '50000', advance_backed_paise: '0',
        available_for_advance_paise: '50000', customer_name: `IT Customer ${RUN}`,
      });
      fails(await api('post', `/sales-orders/${s.so.id}/payment-terms/confirm-advance`, P(), {
        br08_receipt_id: s.advanceReceipt.id, finance_confirmation_reference: 'bank stmt' }), 403);
      const t = ok(await api('post', `/sales-orders/${s.so.id}/payment-terms/confirm-advance`, F(), {
        br08_receipt_id: s.advanceReceipt.id, finance_confirmation_reference: `bank stmt ${RUN}` }));
      expect(t.finance_confirmed_at).toBeTruthy();
      const after = ok(await api('get', `/payments?customer_id=${f.customerId}&search=${encodeURIComponent(`ADV-${RUN}`)}`, F()));
      expect(after.rows[0]).toMatchObject({ advance_backed_paise: '50000', available_for_advance_paise: '0', unallocated_paise: '50000' });
      expect((await desk('orders', `advance_pending=true&search=${encodeURIComponent(`PO-${RUN}`)}`, F())).total).toBe(0);
      const o = await deskRow('orders', `PO-${RUN}`, F());
      expect(o).toMatchObject({
        id: s.so.id, status: 'VERIFIED', quote_id: s.quote.id, quote_number: s.quote.quote_number, quote_revision_no: 1,
        customer_order_reference: `PO-${RUN}`, order_total_paise: String(6 * PRICE), lines_total: 1, lines_reserved: 0,
        lines_shipped: 0, lines_delivered: 0, lines_invoiced: 0, pending_authorisations: 0, payment_terms_recorded: true,
        advance_kind: 'FIXED_AMOUNT', advance_cleared: true, open_change_requests: 0, outward_count: 0,
      });
      expect(o.sales_order_number).toMatch(/^SO-BLR-\d{6}$/);
      s.soNumber = o.sales_order_number;
      expect((await deskRow('quotes', s.quote.quote_number)).sales_order_count).toBe(1);
      // advance confirmed, no stock: buy it (the customer accepted, so no blocker)
      expect((await ns('SALES_ORDER', s.so.id)).primary).toMatchObject({ key: 'SOURCE_LINE', role: 'PURCHASE', blocker: null });
    });
  });

  // ============================================================== 11B stock + BR-06 SALES_ORDER

  describe('11B stock: real ledger reservation + BR-06 SALES_ORDER supplier PO', () => {
    it('no stock yet: the ledger rejects the reservation and the request is recorded FAILED', async () => {
      fails(await api('post', `/sales-order-lines/${s.sol}/reservations`, P(), { qty: 2 }, { 'Idempotency-Key': idem() }),
        409, /Not enough free stock/);
      const so = ok(await api('get', `/sales-orders/${s.so.id}`, S()));
      expect(so.reservations.map((r: any) => r.state)).toEqual(['FAILED']);
    });

    it('B07: a non-L1 supplier needs MD approval evidence; sourcing qty is capped by the order line; Purchase only', async () => {
      const body = { quantity: 6, supplier_name: `IT Supplier ${RUN}`, supplier_unit_price: 800, supplier_offer_evidence_uri: 's3://it/offer.pdf',
        comparison_evidence_uri: 's3://it/cmp.xlsx', selected_rank: 1 };
      fails(await api('post', `/sales-order-lines/${s.sol}/sourcing-authorisations`, S(), body), 403);
      fails(await api('post', `/sales-order-lines/${s.sol}/sourcing-authorisations`, P(), { ...body, selected_rank: 2 }), 400, /MD approver is required/);
      fails(await api('post', `/sales-order-lines/${s.sol}/sourcing-authorisations`, P(), { ...body, quantity: 7 }), 400, /exceeds the accepted/);
      s.sourcing = ok(await api('post', `/sales-order-lines/${s.sol}/sourcing-authorisations`, P(), body));
      fails(await api('get', `/sales-orders/${s.so.id}/sourcing-authorisations`, S()), 403); // supplier cost: never to Sales
      expect((await ns('SALES_ORDER', s.so.id)).primary).toMatchObject({ key: 'RAISE_PO', role: 'PURCHASE' });
    });

    it('B06: SALES_ORDER PO on the same PO series, no repair Job ID; purpose/source CHECKs hold (B08 regression)', async () => {
      s.po = ok(await api('post', `/sales-orders/${s.so.id}/purchase-orders`, P(), { sourcing_authorisation_ids: [s.sourcing.id] }));
      expect(s.po).toMatchObject({ purchase_purpose: 'SALES_ORDER', job_id: null, source_br05_job_release_id: null,
        supplier_invite_id: null, sales_order_id: s.so.id });
      expect(s.po.po_number).toMatch(/^PO-BLR-\d{6}$/);
      expect(s.po.lines[0]).toMatchObject({ source_br04_offer_line_id: null, sales_sourcing_authorisation_id: s.sourcing.id });
      // CUSTOMER_JOB rows still need their job/release/invite; SALES_ORDER rows must not carry them
      expect(await dbRejects(c,
        `INSERT INTO br06_supplier_purchase_orders(company_id,po_number,supplier_name_snapshot,created_by_id,purchase_purpose)
         VALUES ($1,'IT-X','x',$2,'CUSTOMER_JOB')`, [f.companyId, f.purchase])).toMatch(/br06_po_purpose_source_check/);
      expect(await dbRejects(c,
        `INSERT INTO br06_po_lines(po_id,line_no,item_bridge_id,quantity,uom,unit_price) VALUES ($1,9,$2,1,'NOS',1)`,
        [s.po.id, s.bridge])).toMatch(/br06_po_line_source_check|sourcing authorisation/);
      fails(await api('post', `/sales-orders/${s.so.id}/purchase-orders`, P(), { sourcing_authorisation_ids: [s.sourcing.id] }), 400,
        /already on draft supplier PO/);
      expect((await ns('SALES_ORDER', s.so.id)).primary).toMatchObject({ key: 'RELEASE_PO', href: `/p/orders/${s.po.id}` });
    });

    it('B09: supplier goods become saleable only after the BR-06 GRN posts to the ledger', async () => {
      ok(await api('post', `/purchase-orders/${s.po.id}/release`, P()));
      ok(await api('post', `/purchase-orders/${s.po.id}/acknowledge`, P(), { supplier_reference: `ACK-${RUN}` }));
      expect((await ns('SALES_ORDER', s.so.id)).primary).toMatchObject({ key: 'RECEIVE_PO', role: 'STORES_QUALITY', href: `/st/receive/${s.po.id}` });
      // shipment (ACKNOWLEDGED -> SHIPPED) so the Purchase PO register's shipment fields are exercised; GRN accepts SHIPPED
      ok(await api('post', `/purchase-orders/${s.po.id}/shipment`, P(), {
        carrier: 'IT Carrier', awb_or_lr_number: `AWB-${RUN}`, expected_arrival_date: '2030-01-15',
      }));
      const grn = ok(await api('post', `/purchase-orders/${s.po.id}/grns`, f.stores, { lines: [{ po_line_id: s.po.lines[0].id, received_quantity: 6 }] }));
      expect((await balances(f.companyId, s.item, P())).allocatable).toBe(0);
      ok(await api('post', `/grn-lines/${grn.lines[0].id}/media`, f.stores, { file_uri: `s3://it/grn-${RUN}.jpg`, file_name: 'grn.jpg' }));
      ok(await api('post', `/grn-lines/${grn.lines[0].id}/post`, f.stores, { accepted_quantity: 6, rejected_quantity: 0, held_quantity: 0 }));
      expect(await balances(f.companyId, s.item, P())).toMatchObject({ main: 6, allocatable: 6 });
      expect((await ns('SALES_ORDER', s.so.id)).primary).toMatchObject({ key: 'RESERVE_STOCK', role: 'PURCHASE' });
    });

    it('Purchase PO register: the SALES_ORDER PO shows its SO number, SO customer, shipment and RECEIVED; no sourcing data', async () => {
      const page = ok(await api('get', `/purchase-orders?search=${encodeURIComponent(`AWB-${RUN}`)}`, P()));
      expect(page.rows.map((r: any) => r.id)).toEqual([s.po.id]);
      const row = page.rows[0];
      expect(row).toMatchObject({
        po_status: 'RECEIVED', purchase_purpose: 'SALES_ORDER', job_id: null, job_number: null, sales_order_id: s.so.id,
        lines_count: 1, lines_outstanding: 0, grns_count: 1, expected_date: '2030-01-15',
      });
      expect(row.sales_order_number).toMatch(/^SO-BLR-\d{6}$/);
      expect(row.customer_name).toBeTruthy();
      expect(row.latest_shipment).toMatchObject({ carrier: 'IT Carrier', awb_or_lr_number: `AWB-${RUN}`, expected_arrival_date: '2030-01-15' });
      expect(ok(await api('get', `/purchase-orders?purpose=SALES_ORDER&sales_order_id=${s.so.id}`, P())).rows.map((r: any) => r.id)).toEqual([s.po.id]);
      expect(ok(await api('get', `/purchase-orders?purpose=CUSTOMER_JOB&sales_order_id=${s.so.id}`, P())).total).toBe(0);
      expect(JSON.stringify(page)).not.toMatch(/sourcing_authorisation|evidence_uri|selected_rank|supplier_unit_price|unit_price_paise/);

      const po = ok(await api('get', `/purchase-orders/${s.po.id}`, P()));
      expect(po).toMatchObject({ sales_order_number: row.sales_order_number, job_number: null, customer_name: row.customer_name });
      expect(po.shipments).toHaveLength(1);
      expect(po.shipments[0]).toMatchObject({ carrier: 'IT Carrier', awb_or_lr_number: `AWB-${RUN}`, recorded_by_id: f.purchase });
      expect(po.lines[0]).toMatchObject({ product_condition: null, offered_make: null, offered_part_number: null });
      expect(po.lines[0].item_code).toBeTruthy();
      expect(po.grns[0]).toMatchObject({ lines_posted: 1 });
      expect(Number(po.grns[0].accepted_quantity)).toBe(6);
    });

    it('B04: reserve 4 through fdn_reserve; the same Idempotency-Key returns the same request (no double reservation)', async () => {
      const key = idem();
      s.resA = ok(await api('post', `/sales-order-lines/${s.sol}/reservations`, P(), { qty: 4 }, { 'Idempotency-Key': key }));
      expect(s.resA.state).toBe('CONFIRMED');
      const again = ok(await api('post', `/sales-order-lines/${s.sol}/reservations`, P(), { qty: 4 }, { 'Idempotency-Key': key }));
      expect(again.id).toBe(s.resA.id);
      expect((await balances(f.companyId, s.item, P())).allocatable).toBe(2);
      expect(keys(await ns('SALES_ORDER', s.so.id))).toEqual(['RESERVE_STOCK', 'CREATE_OUTWARD']);
      const led = (await c.query(`SELECT * FROM fdn_inventory_reservations WHERE id=$1`, [s.resA.ledger_reservation_id])).rows[0];
      expect(led).toMatchObject({ status: 'ACTIVE', reference_kind: 'BR11_SALES_RESERVATION', reference_id: s.resA.id });
      expect(Number(led.qty)).toBe(4);
    });

    it('CONFIRMED cannot be self-attested: the DB checks the real ledger reservation', async () => {
      const msg = await dbRejects(c, `DO $$ DECLARE v uuid; BEGIN
          INSERT INTO br11_inventory_reservation_requests(company_id,sales_order_line_id,requested_qty,client_idempotency_key,requested_by_id)
          VALUES ('${f.companyId}','${s.sol}',1,'forge-${RUN}','${f.purchase}') RETURNING id INTO v;
          UPDATE br11_inventory_reservation_requests SET state='CONFIRMED', ledger_reservation_id='${s.resA.ledger_reservation_id}' WHERE id=v;
        END $$`);
      expect(msg).toMatch(/matching ACTIVE reservation in the inventory ledger/);
    });

    it('cumulative reservations cannot exceed the accepted qty; another company is denied', async () => {
      fails(await api('post', `/sales-order-lines/${s.sol}/reservations`, P(), { qty: 3 }, { 'Idempotency-Key': idem() }),
        400, /exceed the accepted quantity/);
      fails(await api('post', `/sales-order-lines/${s.sol}/reservations`, s.bPurchase, { qty: 1 }, { 'Idempotency-Key': idem() }), 403);
      fails(await api('get', `/sales-orders/${s.so.id}`, s.bPurchase), 403);
      s.resB = ok(await api('post', `/sales-order-lines/${s.sol}/reservations`, P(), { qty: 2 }, { 'Idempotency-Key': idem() }));
      const nR = await ns('SALES_ORDER', s.so.id);
      expect(nR.primary).toMatchObject({ key: 'CREATE_OUTWARD', href: `/p/supply/outwards?create=${s.so.id}` });
      expect(nR.steps.find((x: any) => x.key === 'STOCK').state).toBe('done');
      expect((await balances(f.companyId, s.item, P())).allocatable).toBe(0);
    });
  });

  // ============================================================== 11C outward + POD

  describe('11C outward -> proof of delivery', () => {
    const outwardBody = (resv: string) => ({
      customer_id: f.customerId, dispatch_mode: 'COURIER', carrier_name: 'IT Courier', recipient_name: 'Stores, IT Customer',
      destination_address: 'IT customer site, Peenya', lines: [{ reservation_request_id: resv }],
    });

    it('C01: the pick needs a packing PHOTO (mandatory upfront), so dispatch never meets a missing photo; nothing leaves the ledger', async () => {
      s.out1 = ok(await api('post', '/sales-outwards', P(), outwardBody(s.resA.id)));
      s.oline1 = s.out1.lines[0].id;
      expect(Number(s.out1.lines[0].outward_qty)).toBe(4);
      // 29 Dec 2026: the line says whether the item is serial-tracked, so the pick form asks for serials only when the guard needs them
      expect(ok(await api('get', `/sales-outwards/${s.out1.id}`, P())).lines[0].serial_tracking).toBe(false);
      // dispatch before the pick is refused (nothing posted)
      fails(await api('post', `/sales-outwards/${s.out1.id}/dispatch`, P(), {}), 400, /PHOTO|pick-verified/);
      fails(await api('post', `/sales-outward-lines/${s.oline1}/pick`, P(), { verification_note: 'part no + qty 4 checked' }),
        400, /Packing photo is required to confirm the pick/);
      expect(ok(await api('get', `/sales-outwards/${s.out1.id}`, P())).lines[0].status).toBe('DRAFT');
      ok(await api('post', `/sales-outward-lines/${s.oline1}/pick`, P(), { verification_note: 'part no + qty 4 checked',
        packing_photo_uri: `s3://it/pick-${RUN}.jpg`, packing_photo_name: 'pick.jpg' }));
      expect((await balances(f.companyId, s.item, P())).main).toBe(6);
      const draft = (await desk('outwards', `status=DRAFT&search=${encodeURIComponent(s.soNumber)}`)).rows.find((r: any) => r.id === s.out1.id);
      expect(draft).toMatchObject({
        status: 'DRAFT', outward_number: null, carrier_name: 'IT Courier', lines_total: 1, lines_picked: 1,
        lines_with_packing_evidence: 1, lines_delivered: 0, sales_orders: [{ sales_order_id: s.so.id, sales_order_number: s.soNumber }],
      });
      expect((await ns('SALES_ORDER', s.so.id)).primary).toMatchObject({ key: 'DISPATCH_OUTWARD', href: `/p/supply/outwards/${s.out1.id}` });
    });

    it('C03: dispatch posts a ledger ISSUE out of MAIN, consumes the reservation (no double count), numbers SOUT-<CODE>-000001', async () => {
      fails(await api('post', `/sales-outward-lines/${s.oline1}/packing-evidence`, S(),
        { evidence_kind: 'PHOTO', file_uri: 's3://it/pack.jpg', file_name: 'pack.jpg' }), 403);
      ok(await api('post', `/sales-outward-lines/${s.oline1}/packing-evidence`, P(),
        { evidence_kind: 'PHOTO', file_uri: `s3://it/pack-${RUN}.jpg`, file_name: 'pack.jpg' }));
      const d = ok(await api('post', `/sales-outwards/${s.out1.id}/dispatch`, P(), { tracking_reference: `AWB-${RUN}` }));
      expect(d.status).toBe('DISPATCHED');
      expect(d.outward_number).toMatch(/^SOUT-BLR-\d{6}$/);
      expect(await balances(f.companyId, s.item, P())).toMatchObject({ main: 2, allocatable: 0 });
      const j = (await c.query(`SELECT * FROM fdn_inventory_journal WHERE id=$1`, [d.lines[0].inventory_issue_ref])).rows[0];
      expect(j).toMatchObject({ movement_type: 'ISSUE', reference_kind: 'BR11_SALE_ISSUE', reference_id: s.oline1, to_location_id: null });
      const led = (await c.query(`SELECT status FROM fdn_inventory_reservations WHERE id=$1`, [s.resA.ledger_reservation_id])).rows[0];
      expect(led.status).toBe('CONSUMED');
      expect(await deskRow('outwards', d.outward_number, S())).toMatchObject({
        id: s.out1.id, status: 'DISPATCHED', tracking_reference: `AWB-${RUN}`, lines_with_packing_evidence: 1, customer_name: `IT Customer ${RUN}`,
      });
      expect(await deskRow('orders', s.soNumber)).toMatchObject({ lines_reserved: 1, lines_shipped: 0, outward_count: 1 });
      // resB still reserved -> create the 2nd outward first; the dispatched one needs its POD
      const nD = await ns('SALES_ORDER', s.so.id);
      expect(keys(nD).slice(0, 2)).toEqual(['CREATE_OUTWARD', 'RECORD_POD']);
      expect(nD.also[0]).toMatchObject({ href: `/p/supply/outwards/${s.out1.id}` });
      expect(nD.also[0].title).toContain(d.outward_number);
      // Stock desk journal: the sale issue resolves to its SOUT number and sales order; it leaves the company (no destination).
      const sj = ok(await api('get', `/stock/journal?reference_id=${s.oline1}`, P()));
      expect(sj.rows).toEqual([expect.objectContaining({
        id: d.lines[0].inventory_issue_ref, movement_type: 'ISSUE', reference_kind: 'BR11_SALE_ISSUE', reference_document: 'SALES_OUTWARD',
        reference_label: d.outward_number, outward_id: s.out1.id, sales_order_id: s.so.id, sales_order_number: s.soNumber,
        from_location_role: 'MAIN_STORE', to_location_role: null, job_id: null, grn_id: null, actor_name: `IT PUR ${RUN}`,
      })]);
      expect(ok(await api('get', `/stock/journal?search=${d.outward_number}`, P())).total).toBe(1);
      fails(await api('get', `/stock/journal?reference_id=${s.oline1}`, S()), 403);
    });

    it('C02: a reservation ships once; a dispatched batch is immutable', async () => {
      fails(await api('post', '/sales-outwards', P(), outwardBody(s.resA.id)), 400, /CONFIRMED reservation/);
      expect(await dbRejects(c, `UPDATE br11_outward_batches SET status='CANCELLED' WHERE id=$1`, [s.out1.id])).toMatch(/immutable/);
    });

    it('C04: POD is line-specific, <= shipped; order becomes PART_DELIVERED (derived, not set)', async () => {
      const pod = { delivery_status: 'DELIVERED', received_by_name: 'IT Stores', delivered_at: await podIso(s.out1.id), pod_uri: `s3://it/pod1-${RUN}.pdf` };
      fails(await api('post', `/sales-outward-lines/${s.oline1}/delivery`, P(), { ...pod, delivered_qty: 5 }), 400, /more than the [\d.]+ still undelivered/);
      fails(await api('post', `/sales-outward-lines/${s.oline1}/delivery`, P(), { delivery_status: 'DELIVERED', delivered_qty: 4 }), 400);
      // 039: short delivery -- 3 of the 4 shipped arrive first; the balance follows on a later POD of the same line
      ok(await api('post', `/sales-outward-lines/${s.oline1}/delivery`, P(), { ...pod, delivered_qty: 3 }));
      let so = ok(await api('get', `/sales-orders/${s.so.id}`, S()));
      expect(so.status).toBe('PART_DELIVERED');
      expect(Number(so.lines[0].delivered_qty)).toBe(3);
      expect(Number(so.lines[0].outstanding_delivery_qty)).toBe(3);
      expect((await c.query(`SELECT status FROM br11_outward_lines WHERE id=$1`, [s.oline1])).rows[0].status).toBe('DISPATCHED');
      // 042: the order's Sales owner is told it was short-delivered (deep link to the order)
      const alert = (await c.query(`SELECT link FROM user_notifications WHERE employee_id=$1 AND notif_type='ORDER_SHORT_DELIVERED' AND entity_id=$2`,
        [S(), s.so.id])).rows;
      expect(alert[0]?.link).toBe(`/s/orders/${s.so.id}`);
      fails(await api('post', `/sales-outward-lines/${s.oline1}/delivery`, P(), { ...pod, delivered_qty: 2 }), 400, /more than the [\d.]+ still undelivered/);
      ok(await api('post', `/sales-outward-lines/${s.oline1}/delivery`, P(), { ...pod, delivered_qty: 1, pod_uri: `s3://it/pod1b-${RUN}.pdf` }));
      fails(await api('post', `/sales-outward-lines/${s.oline1}/delivery`, P(), { ...pod, delivered_qty: 1 }), 400, /already recorded as delivered/);
      so = ok(await api('get', `/sales-orders/${s.so.id}`, S()));
      expect(so.status).toBe('PART_DELIVERED');
      expect(so.lines[0]).toMatchObject({ line_status: 'PART_DELIVERED' });
      expect(Number(so.lines[0].delivered_qty)).toBe(4);
      expect(Number(so.lines[0].outstanding_delivery_qty)).toBe(2);
      expect((await c.query(`SELECT status FROM br11_outward_lines WHERE id=$1`, [s.oline1])).rows[0].status).toBe('DELIVERED');
    });
  });

  // ============================================================== BR-08 PRODUCT_SALES

  describe('BR-08 PRODUCT_SALES invoice (same series, no repair Job ID)', () => {
    it('C08: invoicing is BLOCKED while the trigger (11C-07) and product GST rate (P-12) are unconfigured; config is SYSTEM_ADMIN only', async () => {
      fails(await api('post', '/sales-invoices/preview', F(), { sales_order_id: s.so.id }), 400, /CLIENT-UNCONFIRMED.*invoice trigger/);
      // Invoice queue mirrors the same gate: every row BLOCKED, with the server's reason; Finance / Management only.
      for (const actor of [P(), S()]) fails(await api('get', '/sales-supply/invoice-queue', actor), 403);
      const q0 = await desk('invoice-queue', `search=${encodeURIComponent(s.soNumber)}`, F());
      expect(q0.config).toMatchObject({ invoice_trigger: null, blocked: true });
      expect(q0.rows).toHaveLength(1);
      expect(q0.rows[0]).toMatchObject({ sales_order_id: s.so.id, readiness: 'BLOCKED', invoiceable_taxable_paise: '0' });
      expect(q0.rows[0].blocked_reason).toMatch(/11C-07/);
      // the order's invoice step is BLOCKED with the plain reason and the admin fix (never a generic error)
      const inv = (await ns('SALES_ORDER', s.so.id, F())).also.find((t: any) => t.key === 'RAISE_INVOICE');
      expect(inv.blocker).toMatchObject({ fix_role: 'SYSTEM_ADMIN', fix_href: '/a/sales-policy', viewer_can_fix: false });
      expect(inv.blocker.reason).toMatch(/no invoice trigger/);
      expect(inv.viewer_can_act).toBe(false);
      fails(await api('put', '/sales-config/policy', P(), { invoice_trigger: 'DELIVERY' }), 403);
      // test-only assignment (restored in afterAll) -- NOT a decision about the trigger
      ok(await api('put', '/sales-config/policy', f.admin, { invoice_trigger: 'DELIVERY', note: `integrity ${RUN}` }));
      fails(await api('post', '/sales-invoices/preview', F(), { sales_order_id: s.so.id }), 400, /PRODUCT_SALE GST rate/);
      const q1 = await desk('invoice-queue', `search=${encodeURIComponent(s.soNumber)}`, F());
      expect(q1.config).toMatchObject({ invoice_trigger: 'DELIVERY', product_gst_rate_configured: false, blocked: true });
      expect(q1.rows[0].blocked_reason).toMatch(/P-12/);
      await c.query(`INSERT INTO br08_gst_rate_config(quote_line_type,hsn_sac,cgst_rate,sgst_rate,igst_rate) VALUES ('PRODUCT_SALE','8532',9,9,18)`);
      const cfg = ok(await api('get', '/sales-config', S()));
      expect(cfg.blocked).toEqual({ product_invoicing: false, order_closure: true });
    });

    it('invoiceable = POD-delivered under DELIVERY; GST server-derived; Finance only', async () => {
      const pv = ok(await api('post', '/sales-invoices/preview', F(), { sales_order_id: s.so.id }));
      // The queue agrees with the preview: 4 delivered of 6 -> READY for 4 x PRICE, triggered by the SOUT's POD.
      const ready = await desk('invoice-queue', `readiness=READY&search=${encodeURIComponent(s.soNumber)}`, F());
      expect(ready.config).toMatchObject({ invoice_trigger: 'DELIVERY', product_gst_rate_configured: true, blocked: false });
      expect(ready.rows).toHaveLength(1);
      expect(ready.rows[0]).toMatchObject({
        sales_order_id: s.so.id, readiness: 'READY', blocked_reason: null, tax_regime: pv.tax_regime,
        invoiceable_taxable_paise: String(4 * PRICE), uninvoiced_taxable_paise: String(6 * PRICE), lines_total: 1,
        lines_invoiceable: 1, invoices_count: 0, trigger_event_kind: 'DELIVERED',
      });
      expect(ready.rows[0].trigger_event_ref).toMatch(/^SOUT-BLR-\d{6}$/);
      expect(Number(ready.rows[0].invoiceable_taxable_paise)).toBe(Number(pv.sub_total_paise));
      expect(pv).toMatchObject({ invoice_type: 'PRODUCT_SALES', tax_regime: 'INTRA_STATE', sub_total_paise: 4 * PRICE,
        cgst_paise: 45000, sgst_paise: 45000, igst_paise: 0, total_paise: 590000, jobs: [] });
      expect(pv.lines[0]).toMatchObject({ hsn_sac: '8532', quantity: 4 });
      fails(await api('post', '/sales-invoices/preview', F(), { sales_order_id: s.so.id, lines: [{ sales_order_line_id: s.sol, quantity: 5 }] }),
        400, /exceeds the invoiceable quantity/);
      fails(await api('post', '/sales-invoices', P(), { sales_order_id: s.so.id }, { 'Idempotency-Key': idem() }), 403);
    });

    it('next step: a READY order asks Finance to raise the invoice (preview link), not blocked', async () => {
      const t = (await ns('SALES_ORDER', s.so.id, F())).also.find((x: any) => x.key === 'RAISE_INVOICE');
      expect(t).toMatchObject({ role: 'FINANCE', viewer_can_act: true, blocker: null, href: `/f/invoices/preview/${s.so.id}` });
    });

    it('050 reminder: a READY order gets ONE Finance alert naming the customer + order (+ outward) that opens its invoice preview', async () => {
      // the trigger / GST rate were set by SQL above (no audit event), so the scheduler sweep is what notices the order
      ok(await api('post', '/notifications/run', f.admin, {}));
      const q = await desk('invoice-queue', `search=${encodeURIComponent(s.soNumber)}`, F());
      expect(q.rows[0].readiness).toBe('READY');
      s.customerName = (await c.query(`SELECT customer_name FROM customers WHERE id=$1`, [f.customerId])).rows[0].customer_name;
      const n = await invoiceReminder(F(), s.so.id);
      expect(n).toMatchObject({
        title: 'Product invoice due', entity_table: 'br11_sales_orders', link: `/f/invoices/preview/${s.so.id}`,
        body: `${s.customerName} · order ${s.soNumber} (outward ${q.rows[0].trigger_event_ref})`,
        read_at: null, resolved_at: null,
      });
      // the outward itself never gets its own alert any more (that was the SOUT-only "may be due" reminder)
      const outwardAlerts = await c.query(`SELECT 1 FROM user_notifications WHERE entity_table='br11_outward_batches'
        AND entity_id IN (SELECT ol.outward_batch_id FROM br11_outward_lines ol WHERE ol.sales_order_line_id=$1) AND resolved_at IS NULL`, [s.sol]);
      expect(outwardAlerts.rowCount).toBe(0);
      // the /f badge counts it from the same rule
      const nav = ok(await api('get', '/notifications/nav-counts', F()));
      expect(nav.tabs.find((t: any) => t.key === '/f').pending).toBeGreaterThanOrEqual(1);
      // sweeping again does not duplicate it
      ok(await api('post', '/notifications/run', f.admin, {}));
      expect((await c.query(`SELECT count(*)::int n FROM user_notifications WHERE employee_id=$1 AND entity_id=$2 AND notif_type='INVOICE_TO_RAISE'`, [F(), s.so.id])).rows[0].n).toBe(1);
    });

    it('queue never says READY for an order the preview refuses: an item with no HSN (and no rate HSN) is BLOCKED with the reason', async () => {
      const item = (await c.query(`SELECT l.item_id, i.item_code, i.hsn_tax FROM br11_sales_order_lines l
                                     JOIN fdn_item_master i ON i.id = l.item_id WHERE l.id = $1`, [s.sol])).rows[0];
      await c.query(`UPDATE fdn_item_master SET hsn_tax = NULL WHERE id = $1`, [item.item_id]);
      await c.query(`UPDATE br08_gst_rate_config SET hsn_sac = NULL WHERE is_active AND quote_line_type = 'PRODUCT_SALE'`);
      try {
        fails(await api('post', '/sales-invoices/preview', F(), { sales_order_id: s.so.id }), 400, /no valid HSN/);
        const q = await desk('invoice-queue', `search=${encodeURIComponent(s.soNumber)}`, F());
        expect(q.rows[0]).toMatchObject({ readiness: 'BLOCKED' });
        expect(q.rows[0].blocked_reason).toContain(`item ${item.item_code.trim()} (line 1) has no HSN code`);
        // the order's Next step says the same on the invoice step itself (br11_order_invoice_pending alone would call it ready),
        // names the item and sends the fix to Finance's HSN screen; the order line carries the flag
        const nI = await ns('SALES_ORDER', s.so.id, F());
        const inv = [nI.primary, ...nI.also].find((x: any) => x.key === 'RAISE_INVOICE');
        expect(inv.blocker).toMatchObject({ fix_role: 'FINANCE', fix_key: 'SET_ITEM_HSN',
          fix_href: `/f/masters?search=${encodeURIComponent(item.item_code.trim())}` });
        expect(inv.blocker.reason).toBe(`Item ${item.item_code.trim()} (line 1) has no HSN code, and a product invoice cannot be issued for an item without one.`);
        expect(keys(nI)).not.toContain('SET_ITEM_HSN');   // the blocker already says it: no duplicate task
        expect(ok(await api('get', `/sales-orders/${s.so.id}`, F())).lines[0].item_hsn_missing).toBe(true);
      } finally {
        await c.query(`UPDATE br08_gst_rate_config SET hsn_sac = '8532' WHERE is_active AND quote_line_type = 'PRODUCT_SALE'`);
        await c.query(`UPDATE fdn_item_master SET hsn_tax = $2 WHERE id = $1`, [item.item_id, item.hsn_tax]);
      }
      expect((await desk('invoice-queue', `search=${encodeURIComponent(s.soNumber)}`, F())).rows[0].readiness).toBe('READY');
      const after = await ns('SALES_ORDER', s.so.id, F());
      expect([after.primary, ...after.also].find((x: any) => x.key === 'RAISE_INVOICE').blocker).toBeNull();
      expect(ok(await api('get', `/sales-orders/${s.so.id}`, F())).lines[0].item_hsn_missing).toBe(false);
    });

    it('cash bill (028): a no-GSTIN customer gets a non-GST product bill (CB series, amount only); the queue says CASH_BILL', async () => {
      const cust = (await c.query(
        `SELECT o.customer_id, c.gstin FROM br11_sales_orders o JOIN customers c ON c.id = o.customer_id WHERE o.id = $1`, [s.so.id])).rows[0];
      await c.query(`UPDATE customers SET gstin=NULL WHERE id=$1`, [cust.customer_id]);
      try {
        fails(await api('post', '/sales-invoices/preview', F(), { sales_order_id: s.so.id, bill_kind: 'TAX_INVOICE' }), 400, /no GSTIN.*cash bill/);
        const pv = ok(await api('post', '/sales-invoices/preview', F(), { sales_order_id: s.so.id }));
        expect(pv).toMatchObject({
          bill_kind: 'CASH_BILL', invoice_type: 'PRODUCT_SALES', tax_regime: null, sub_total_paise: 4 * PRICE,
          cgst_paise: 0, sgst_paise: 0, igst_paise: 0, total_paise: 4 * PRICE,
        });
        expect(pv.lines[0]).toMatchObject({ hsn_sac: '8532', quantity: 4 });
        expect([pv.lines[0].cgst_rate, pv.lines[0].sgst_rate, pv.lines[0].igst_rate].map(Number)).toEqual([0, 0, 0]);
        const q = await desk('invoice-queue', `search=${encodeURIComponent(s.soNumber)}`, F());
        expect(q.rows[0]).toMatchObject({ bill_kind: 'CASH_BILL', readiness: 'READY', blocked_reason: null, tax_regime: null });
        // issue default stays TAX_INVOICE -> refused; the cash bill itself is issued in a rolled-back transaction (no number kept)
        fails(await api('post', '/sales-invoices', F(), { sales_order_id: s.so.id }, { 'Idempotency-Key': idem() }), 400, /no GSTIN/);
        await c.query('BEGIN');
        try {
          const id = (await c.query(`SELECT br08_issue_sales_invoice($1,$2,$3,NULL,NULL,$4,'CASH_BILL') AS id`,
            [f.companyId, f.finance, s.so.id, `it-cb-${RUN}`])).rows[0].id;
          const inv = (await c.query(`SELECT invoice_number, bill_kind, invoice_type, customer_gstin, tax_regime, total_paise::text,
                                             sub_total_paise::text, (cgst_paise + sgst_paise + igst_paise)::text AS tax
                                        FROM br08_invoices WHERE id=$1`, [id])).rows[0];
          expect(inv).toMatchObject({ bill_kind: 'CASH_BILL', invoice_type: 'PRODUCT_SALES', customer_gstin: null, tax_regime: null,
            total_paise: String(4 * PRICE), sub_total_paise: String(4 * PRICE), tax: '0' });
          expect(inv.invoice_number).toMatch(/^CB\/BIAPL\/\d+\/\d{2}-\d{2}$/);
        } finally {
          await c.query('ROLLBACK');
        }
      } finally {
        await c.query(`UPDATE customers SET gstin=$2 WHERE id=$1`, [cust.customer_id, cust.gstin]);
      }
      fails(await api('post', '/sales-invoices/preview', F(), { sales_order_id: s.so.id, bill_kind: 'CASH_BILL' }), 400, /has a GSTIN/);
      expect((await desk('invoice-queue', `search=${encodeURIComponent(s.soNumber)}`, F())).rows[0].bill_kind).toBe('TAX_INVOICE');
    });

    it('C05/C06/C07: issued on the BR-08 INV series as PRODUCT_SALES with no Job rows; same key returns the same invoice', async () => {
      const key = idem();
      s.inv1 = ok(await api('post', '/sales-invoices', F(), { sales_order_id: s.so.id }, { 'Idempotency-Key': key }));
      expect(s.inv1).toMatchObject({ invoice_type: 'PRODUCT_SALES', invoice_status: 'ISSUED', total_paise: '590000', jobs: [], lines: [] });
      expect(s.inv1.invoice_number).toMatch(/^BIAPL\/\d+\/\d{2}-\d{2}$/);
      expect(s.inv1.sales_lines).toHaveLength(1);
      expect(s.inv1.sales_source).toMatchObject({ sales_order_id: s.so.id, invoice_trigger_snapshot: 'DELIVERY' });
      const again = ok(await api('post', '/sales-invoices', F(), { sales_order_id: s.so.id }, { 'Idempotency-Key': key }));
      expect(again.id).toBe(s.inv1.id);
      fails(await api('post', '/sales-invoices', F(), { sales_order_id: s.so.id }, { 'Idempotency-Key': idem() }), 400, /nothing to invoice/);
      // Remaining 2 not delivered yet -> WAITING with the un-invoiced value; counts reflect it.
      const waiting = await desk('invoice-queue', `search=${encodeURIComponent(s.soNumber)}`, F());
      expect(waiting.rows[0]).toMatchObject({
        readiness: 'WAITING', invoiceable_taxable_paise: '0', uninvoiced_taxable_paise: String(2 * PRICE), invoices_count: 1,
      });
      expect(waiting.counts_by_readiness).toEqual({ READY: 0, WAITING: 1, BLOCKED: 0 });
      const pay = (await ns('SALES_ORDER', s.so.id, F())).also.find((x: any) => x.key === 'RECORD_PAYMENT');
      expect(pay).toMatchObject({ role: 'FINANCE', viewer_can_act: true, href: `/f/invoices/${s.inv1.id}` });
      expect(pay.title).toContain(s.inv1.invoice_number);
      // 050: invoicing it resolves the reminder (read, 'Invoiced') and its link now opens the issued invoice
      expect(await invoiceReminder(F(), s.so.id)).toMatchObject({ resolved_reason: 'Invoiced', link: `/f/invoices/${s.inv1.id}` });
      expect((await invoiceReminder(F(), s.so.id)).read_at).not.toBeNull();
      expect((await invoiceReminder(F(), s.so.id)).resolved_at).not.toBeNull();
      // the INV counter is BR-08's: the latest number for this FY is this invoice
      const ctr = (await c.query(`SELECT last_value FROM br08_fy_counters WHERE company_id=$1 AND doc_kind='INV' AND fiscal_year=$2`,
        [f.companyId, s.inv1.fiscal_year])).rows[0];
      expect(String(ctr.last_value)).toBe(String(s.inv1.invoice_seq));
      // no fabricated repair Job ID can ever be attached, and the invoice is sealed
      expect(await dbRejects(c, `INSERT INTO br08_invoice_lines(invoice_id,line_no,job_id,source_quote_line_id,line_type,description,hsn_sac,
          quantity,uom,unit_price,taxable_paise,cgst_rate,sgst_rate,igst_rate,cgst_paise,sgst_paise,igst_paise,line_total_paise)
          SELECT $1,9,id,(SELECT id FROM br04_customer_quote_lines LIMIT 1),'X','x','998732',1,'NOS',1,1,0,0,0,0,0,0,1 FROM service_jobs LIMIT 1`,
        [s.inv1.id])).toMatch(/PRODUCT_SALES invoice carries no repair Job ID|immutable|null value/);
      expect(await dbRejects(c, `UPDATE br08_invoice_sales_lines SET quantity=1 WHERE invoice_id=$1`, [s.inv1.id])).toMatch(/append|immutable|not allowed|mutation/i);
    });
  });

  // ============================================================== change requests

  describe('11B-10 change requests (Purchase decides)', () => {
    it('cancellation after shipment is refused (no sales-return path); Sales cannot decide', async () => {
      const cr = ok(await api('post', `/sales-orders/${s.so.id}/change-requests`, S(), {
        sales_order_line_id: s.sol, change_kind: 'CANCELLATION', reason: 'customer asks to cancel' }));
      fails(await api('post', `/sales-change-requests/${cr.id}/decide`, S(), { decision: 'APPROVED' }), 403);
      fails(await api('post', `/sales-change-requests/${cr.id}/decide`, P(), { decision: 'APPROVED' }), 400, /outward stock/);
      ok(await api('post', `/sales-change-requests/${cr.id}/decide`, P(), { decision: 'REJECTED', decision_note: 'already shipped' }));
    });

    it('an approved CANCELLATION of an untouched verified order cancels it (DB-derived)', async () => {
      const so2 = ok(await api('post', '/sales-orders', S(), { quote_revision_id: s.rev1.id, lines: [{ quote_line_id: s.qline.id, accepted_qty: 1 }] }));
      const ev = ok(await api('post', `/sales-orders/${so2.id}/authorisations`, S(), {
        source_kind: 'ORDER_CONFIRMATION', received_at: pastIso(), evidence_uri: `s3://it/oc-${RUN}.pdf` }));
      ok(await api('post', `/sales-orders/${so2.id}/verify`, P(), { authorisation_event_id: ev.id,
        payment_terms: { advance_kind: 'NOT_REQUIRED', accepted_terms_evidence_uri: `s3://it/t2-${RUN}.pdf` } }));
      const cr = ok(await api('post', `/sales-orders/${so2.id}/change-requests`, S(), { change_kind: 'CANCELLATION', reason: 'duplicate order' }));
      const d = ok(await api('post', `/sales-change-requests/${cr.id}/decide`, P(), { decision: 'APPROVED' }));
      expect(d.order.status).toBe('CANCELLED');
      expect(d.order.lines[0].line_status).toBe('CANCELLED');
    });
  });

  // ============================================================== second shipment + closure

  describe('11C-09 closure review', () => {
    it('second shipment of the remaining 2 -> DELIVERED; second invoice for the remainder', async () => {
      const out2 = ok(await api('post', '/sales-outwards', P(), {
        customer_id: f.customerId, dispatch_mode: 'CUSTOMER_PICKUP', recipient_name: 'IT driver', destination_address: 'collected at BLR',
        lines: [{ reservation_request_id: s.resB.id }] }));
      const l2 = out2.lines[0].id;
      ok(await api('post', `/sales-outward-lines/${l2}/packing-evidence`, P(), { evidence_kind: 'PHOTO', file_uri: `s3://it/p2-${RUN}.jpg`, file_name: 'p2.jpg' }));
      ok(await api('post', `/sales-outward-lines/${l2}/pick`, P(), { verification_note: 'qty 2 checked' }));
      ok(await api('post', `/sales-outwards/${out2.id}/dispatch`, P(), {}));
      ok(await api('post', `/sales-outward-lines/${l2}/delivery`, P(), {
        delivery_status: 'DELIVERED', delivered_qty: 2, received_by_name: 'IT driver', delivered_at: await podIso(out2.id), pod_uri: `s3://it/pod2-${RUN}.pdf` }));
      const so = ok(await api('get', `/sales-orders/${s.so.id}`, S()));
      expect(so.status).toBe('DELIVERED');
      expect(await balances(f.companyId, s.item, P())).toMatchObject({ main: 0, allocatable: 0 });
      // 050: the second POD makes the order invoiceable again -> the same alert re-opens, unread, naming the new outward
      expect(await invoiceReminder(F(), s.so.id)).toMatchObject({
        resolved_at: null, read_at: null, link: `/f/invoices/preview/${s.so.id}`,
        body: `${s.customerName} · order ${s.soNumber} (outward ${(await c.query(`SELECT outward_number FROM br11_outward_batches WHERE id=$1`, [out2.id])).rows[0].outward_number})`,
      });
      s.inv2 = ok(await api('post', '/sales-invoices', F(), { sales_order_id: s.so.id }, { 'Idempotency-Key': idem() }));
      expect(s.inv2.total_paise).toBe('295000');
      expect(Number(s.inv2.invoice_seq)).toBe(Number(s.inv1.invoice_seq) + 1);
      expect(await invoiceReminder(F(), s.so.id)).toMatchObject({ resolved_reason: 'Invoiced', link: `/f/invoices/${s.inv2.id}` });
    });

    it('closure is BLOCKED until payment-before-closure (11C-09) is configured; Purchase only', async () => {
      fails(await api('post', `/sales-orders/${s.so.id}/close`, S(), { closure_reason: 'done' }), 403);
      fails(await api('post', `/sales-orders/${s.so.id}/close`, P(), { closure_reason: 'done' }), 400, /CLIENT-UNCONFIRMED.*full payment/);
      const cl = (await ns('SALES_ORDER', s.so.id)).also.find((x: any) => x.key === 'CLOSE_ORDER');
      expect(cl.blocker).toMatchObject({ fix_role: 'SYSTEM_ADMIN', fix_href: '/a/sales-policy' });
      // test-only assignment (restored in afterAll)
      ok(await api('put', '/sales-config/policy', f.admin, { requires_full_payment_for_closure: true }));
      fails(await api('post', `/sales-orders/${s.so.id}/close`, P(), { closure_reason: 'done' }), 400, /not PAID in BR-08/);
      const cl2 = (await ns('SALES_ORDER', s.so.id)).also.find((x: any) => x.key === 'CLOSE_ORDER');
      expect(cl2.blocker).toMatchObject({ fix_role: 'FINANCE', fix_key: 'RECORD_PAYMENT', viewer_can_fix: false });
    });

    it('C10: once BR-08 receipts settle both invoices, Purchase closes; flags are DB-computed; closed is terminal', async () => {
      ok(await api('post', `/payments/${s.advanceReceipt.id}/allocations`, F(), { invoice_id: s.inv1.id, amount_paise: 50000 }));
      ok(await api('post', '/payments', F(), { customer_id: f.customerId, amount_paise: 540000, received_on: s.today, payment_mode: 'NEFT',
        allocations: [{ invoice_id: s.inv1.id, amount_paise: 540000 }] }));
      ok(await api('post', '/payments', F(), { customer_id: f.customerId, amount_paise: 295000, received_on: s.today, payment_mode: 'NEFT',
        allocations: [{ invoice_id: s.inv2.id, amount_paise: 295000 }] }));
      expect((await ns('SALES_ORDER', s.so.id)).primary).toMatchObject({ key: 'CLOSE_ORDER', viewer_can_act: true, blocker: null, href: `/p/supply/orders/${s.so.id}/close` });
      const closed = ok(await api('post', `/sales-orders/${s.so.id}/close`, P(), { closure_reason: `delivered, billed and paid ${RUN}` }));
      expect(closed.status).toBe('CLOSED');
      const nC = await ns('SALES_ORDER', s.so.id, S());
      expect(nC).toMatchObject({ done: true, title: 'Order closed', primary: null });
      expect(nC.steps.every((x: any) => x.state === 'done' || x.state === 'skipped')).toBe(true);
      expect(closed.closure_review).toMatchObject({ delivery_verified: true, billing_verified: true, payment_required: true, payment_verified: true });
      expect(closed.closure_review.finance_evidence).toHaveLength(2);
      expect(await deskRow('orders', s.soNumber, F())).toMatchObject({
        status: 'CLOSED', lines_reserved: 1, lines_shipped: 1, lines_delivered: 1, lines_invoiced: 1, outward_count: 2,
      });
      const counts = (await desk('orders', `search=${encodeURIComponent(s.soNumber)}`)).counts_by_status;
      expect(counts).toEqual({ DRAFT: 0, VERIFIED: 0, PART_DELIVERED: 0, DELIVERED: 0, CANCELLED: 0, CLOSED: 1 });
      expect(await dbRejects(c, `UPDATE br11_sales_orders SET status='DELIVERED' WHERE id=$1`, [s.so.id])).toMatch(/CLOSED Sales Order cannot change/);
    });
  });

  // ============================================================== source-of-truth

  describe('source-of-truth: no duplicate ledger / counter / billing, no fabricated Job IDs', () => {
    it('BR-11 created no stock/invoice/receipt/counter tables of its own and no service_jobs rows', async () => {
      const own = (await c.query(
        `SELECT table_name FROM information_schema.tables WHERE table_schema='public'
           AND table_name ~ '^br11_.*(counter|ledger|journal|balance|invoice|receipt|allocation)'`)).rows;
      expect(own).toEqual([]);
      const kinds = (await c.query(
        `SELECT number_kind FROM company_number_counters WHERE company_id=$1 AND number_kind IN ('SE','SQ','SO','SOUT') ORDER BY 1`,
        [f.companyId])).rows.map((r) => r.number_kind);
      expect(kinds).toEqual(['SE', 'SO', 'SOUT', 'SQ']);
      const jobsAfter = (await c.query(`SELECT count(*)::int AS n FROM service_jobs WHERE company_id=$1`, [f.companyId])).rows[0].n;
      expect(jobsAfter).toBe(jobsBefore);
      const movements = (await c.query(
        `SELECT reference_kind, sum(qty)::int AS q FROM fdn_inventory_journal WHERE company_id=$1 AND item_id=$2 GROUP BY 1 ORDER BY 1`,
        [f.companyId, s.item])).rows;
      expect(movements).toEqual([{ reference_kind: 'BR06_GRN_LINE', q: 6 }, { reference_kind: 'BR11_SALE_ISSUE', q: 6 }]);
    });
  });
  // ============================================================== secondary paths (coverage audit 1 Dec 2026)
  // Runs AFTER source-of-truth: it receives one extra unit of stock, which that test's ledger totals must not see.

  describe('secondary paths: enquiry / draft-order cancel, sourcing cancel, reservation release, outward cancel, tracking', () => {
    it('Sales cancels an enquiry (reason required, Purchase 403); the enquiry list shows it CANCELLED', async () => {
      const e = ok(await api('post', '/sales-enquiries', S(), enquiryBody(f.customerId)));
      fails(await api('post', `/sales-enquiries/${e.id}/cancel`, P(), { reason: 'x' }), 403);
      fails(await api('post', `/sales-enquiries/${e.id}/cancel`, S(), {}), 400);
      const c2 = ok(await api('post', `/sales-enquiries/${e.id}/cancel`, S(), { reason: 'customer withdrew' }));
      expect(c2).toMatchObject({ status: 'CANCELLED', cancel_reason: 'customer withdrew', cancelled_by_id: S() });
      const list = ok(await api('get', '/sales-enquiries', S()));
      expect(list.find((r: any) => r.id === e.id)).toMatchObject({ status: 'CANCELLED' });
      fails(await api('post', `/sales-enquiries/${e.id}/cancel`, S(), { reason: 'again' }), 400);
    });

    it('a DRAFT order is cancelled directly (Sales); the raw order list shows it; a verified order cannot be', async () => {
      const draft = ok(await api('post', '/sales-orders', S(), { quote_revision_id: s.rev1.id, lines: [{ quote_line_id: s.qline.id, accepted_qty: 1 }] }));
      fails(await api('post', `/sales-orders/${draft.id}/cancel`, F()), 403);
      const c2 = ok(await api('post', `/sales-orders/${draft.id}/cancel`, S()));
      expect(c2.status).toBe('CANCELLED');
      expect(ok(await api('get', '/sales-orders', S())).find((r: any) => r.id === draft.id)).toMatchObject({ status: 'CANCELLED' });
      fails(await api('post', `/sales-orders/${s.so.id}/cancel`, S()), 400);
    });

    it('sourcing cancel, reservation release and DRAFT outward cancel give the stock back; a dispatched outward takes tracking events', async () => {
      // a fresh verified order of 1 with its own terms and one unit of fresh stock
      const so3 = ok(await api('post', '/sales-orders', S(), { quote_revision_id: s.rev1.id, lines: [{ quote_line_id: s.qline.id, accepted_qty: 1 }] }));
      const ev = ok(await api('post', `/sales-orders/${so3.id}/authorisations`, S(), {
        source_kind: 'ORDER_CONFIRMATION', received_at: pastIso(), evidence_uri: `s3://it/oc3-${RUN}.pdf` }));
      ok(await api('post', `/sales-orders/${so3.id}/verify`, P(), { authorisation_event_id: ev.id,
        payment_terms: { advance_kind: 'NOT_REQUIRED', accepted_terms_evidence_uri: `s3://it/t3-${RUN}.pdf` } }));
      // terms recorded once: a second set is refused (verification already carried them)
      fails(await api('post', `/sales-orders/${so3.id}/payment-terms`, P(), { advance_kind: 'NOT_REQUIRED', accepted_terms_evidence_uri: `s3://it/t3b-${RUN}.pdf` }), 409);
      const line3 = ok(await api('get', `/sales-orders/${so3.id}`, P())).lines[0].sales_order_line_id;

      // sourcing authorisation: Purchase cancels it (Sales 403); a cancelled one cannot be cancelled again
      const auth3 = ok(await api('post', `/sales-order-lines/${line3}/sourcing-authorisations`, P(), {
        quantity: 1, supplier_name: `IT Supplier ${RUN}`, supplier_unit_price: 800, supplier_offer_evidence_uri: 's3://it/offer.pdf',
        comparison_evidence_uri: 's3://it/cmp.xlsx', selected_rank: 1 }));
      fails(await api('post', `/sales-sourcing-authorisations/${auth3.id}/cancel`, S()), 403);
      expect(ok(await api('post', `/sales-sourcing-authorisations/${auth3.id}/cancel`, P())).authorisation_status).toBe('CANCELLED');
      fails(await api('post', `/sales-sourcing-authorisations/${auth3.id}/cancel`, P()), 400);

      ok(await api('post', '/inventory/receipts', P(), {
        company_id: f.companyId, item_id: s.item, uom: 'NOS', qty: 1, to_location_id: f.loc.MAIN_STORE, reference_id: randomUUID(),
      }, { 'Idempotency-Key': idem() }));
      const before = await balances(f.companyId, s.item, P());

      // reservation -> release: allocatable comes back (Purchase only)
      const r1 = ok(await api('post', `/sales-order-lines/${line3}/reservations`, P(), { qty: 1 }, { 'Idempotency-Key': idem() }));
      expect(r1.state).toBe('CONFIRMED');
      expect((await balances(f.companyId, s.item, P())).allocatable).toBe(before.allocatable - 1);
      fails(await api('post', `/sales-reservations/${r1.id}/release`, S()), 403);
      expect(ok(await api('post', `/sales-reservations/${r1.id}/release`, P())).state).toBe('RELEASED');
      expect((await balances(f.companyId, s.item, P())).allocatable).toBe(before.allocatable);

      // DRAFT outward -> cancel: nothing left the ledger, the reservation can then be released
      const r2 = ok(await api('post', `/sales-order-lines/${line3}/reservations`, P(), { qty: 1 }, { 'Idempotency-Key': idem() }));
      const out = ok(await api('post', '/sales-outwards', P(), {
        customer_id: f.customerId, dispatch_mode: 'COURIER', carrier_name: 'IT Courier', recipient_name: 'IT Stores',
        destination_address: 'IT customer site', lines: [{ reservation_request_id: r2.id }] }));
      fails(await api('post', `/sales-outwards/${out.id}/cancel`, S()), 403);
      const cancelled = ok(await api('post', `/sales-outwards/${out.id}/cancel`, P()));
      expect(cancelled.status).toBe('CANCELLED');
      expect(cancelled.cancelled_at).toBeTruthy();
      expect(ok(await api('get', `/sales-outwards/${out.id}`, S())).status).toBe('CANCELLED');
      fails(await api('post', `/sales-outwards/${s.out1.id}/cancel`, P()), 400); // dispatched: ledger already moved
      expect((await balances(f.companyId, s.item, P())).main).toBe(before.main);
      expect(ok(await api('post', `/sales-reservations/${r2.id}/release`, P())).state).toBe('RELEASED');

      // tracking events on the dispatched outward (Purchase only; occurred_at required)
      fails(await api('post', `/sales-outwards/${s.out1.id}/tracking-events`, S(), { status_note: 'x', occurred_at: pastIso() }), 403);
      fails(await api('post', `/sales-outwards/${s.out1.id}/tracking-events`, P(), { status_note: 'x' }), 400);
      ok(await api('post', `/sales-outwards/${s.out1.id}/tracking-events`, P(), {
        status_note: `In transit hub ${RUN}`, provider_event_ref: `EVT-${RUN}`, occurred_at: pastIso() }));
      const o1 = ok(await api('get', `/sales-outwards/${s.out1.id}`, F()));
      expect(JSON.stringify(o1.tracking_events)).toContain(`In transit hub ${RUN}`);
      fails(await api('get', `/sales-outwards/${s.out1.id}`, s.bPurchase), 403); // BR-11 owned(): other company = 403

      // 039: Purchase short-closes the undelivered line (reason required; Sales 403); nothing more can be reserved or shipped for it
      fails(await api('post', `/sales-order-lines/${line3}/short-close`, S(), { reason: 'customer accepts less' }), 403);
      fails(await api('post', `/sales-order-lines/${line3}/short-close`, P(), { reason: '  ' }), 400, /Reason is required/);
      const sc = ok(await api('post', `/sales-order-lines/${line3}/short-close`, P(), { reason: 'customer accepts less' }));
      const l3 = sc.lines.find((l: any) => l.sales_order_line_id === line3);
      expect(Number(l3.short_closed_qty)).toBe(1);
      expect(Number(l3.outstanding_delivery_qty)).toBe(0);
      expect((await c.query(`SELECT count(*)::int AS n FROM activity_audit_log WHERE entity_id=$1 AND action='BR11_LINE_SHORT_CLOSED'`, [line3])).rows[0].n).toBe(1);
      fails(await api('post', `/sales-order-lines/${line3}/short-close`, P(), { reason: 'again' }), 400);
      // the order's only line is short-closed, so the order is fully delivered (effective qty 0) and takes no more stock
      expect(sc.status).toBe('DELIVERED');
      fails(await api('post', `/sales-order-lines/${line3}/reservations`, P(), { qty: 1 }, { 'Idempotency-Key': idem() }), 400, /short-closed|order is DELIVERED/);
      expect(await dbRejects(c, `DELETE FROM br11_line_short_closures WHERE sales_order_line_id=$1`, [line3])).toBeTruthy();
    });
  });

});
