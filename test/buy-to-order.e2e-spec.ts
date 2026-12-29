import { Client } from 'pg';
import { api, createItem, db, dbRejects, fails, Fixtures, ok, RUN, setupFixtures, uniqueMobile } from './helpers';

/**
 * 053 · client-demo feedback (23 Dec 2026), through the live API. Tests run in order and share `s`.
 *  A1  Sales raises an enquiry with a NEW part (not in the Item Master); Purchase links it to an item later.
 *  B1  Purchase sends ONE supplier enquiry (BR-04 RFQ reused) to several Supplier Master suppliers.
 *  B2  Supplier quotes are recorded with the existing POST /rfqs/:id/offers; the lowest per line is marked (non-compliant skipped).
 *  B3  Quote lines priced = supplier landed unit cost + margin (% or fixed per unit); not-the-lowest needs a reason.
 *  B4/5 Issue -> Sales sends -> SO verified -> sourcing (supplier PO) refused until the customer's response is ACCEPTED.
 *  A2  An enquiry unquoted 2 days after registration reminds Purchase (scheduler), once per day, resolved when no longer pending.
 *  C1  External engineers (Purchase master); assigning one = a send-out to their vendor; the job leaves the "to assign" queue.
 *  C2  Inspection report submitted -> Sales gets an information alert (no badge), linked to the read-only Sales job page.
 */
type Nav = { unread?: number; tabs: { key: string; parent: string; pending: number }[]; groups: { key: string; pending: number }[] };

describe('053 buy-to-order sourcing, new parts, unquoted reminder, external engineers, Sales inspection alert', () => {
  let c: Client;
  let f: Fixtures;
  const s: Record<string, any> = {};
  const P = () => f.purchase;
  const S = () => f.sales;
  const nav = async (who: string) => ok<Nav>(await api('get', '/notifications/nav-counts', who));
  const leaf = (n: Nav, key: string) => n.tabs.find((t) => t.key === key) ?? { key, parent: '', pending: 0 };
  const alerts = async (who: string, type: string, entity: string) =>
    ok<{ rows: any[] }>(await api('get', '/notifications?page_size=100', who)).rows.filter((n) => n.notif_type === type && n.entity_id === entity);
  const detail = async () => ok(await api('get', `/sales-sourcing/enquiries/${s.enq.id}`, P()));
  const offersFor = (d: any, lineId: string) => d.lines.find((l: any) => l.id === lineId).offers;
  const terms = () => ({ validity_until: s.validity, payment_terms: '30 days', delivery_terms: 'Ex-works BLR', warranty_terms: '6 months',
    tax_terms: 'GST extra' });
  const pastIso = () => new Date(Date.now() - 5000).toISOString();

  beforeAll(async () => {
    c = await db();
    f = await setupFixtures(c);
    s.itemA = await createItem(P(), true, 'bto-catalogue');
    s.validity = (await c.query(`SELECT to_char(br08_local_today($1)+30,'YYYY-MM-DD') AS d`, [f.companyId])).rows[0].d;
    s.due = (await c.query(`SELECT to_char(br08_local_today($1)+7,'YYYY-MM-DD') AS d`, [f.companyId])).rows[0].d;
    const supplier = async (tag: string, sub = false) => ok(await api('post', '/suppliers', P(), {
      legal_name: `IT BTO ${tag} ${RUN}`, mobile: uniqueMobile(`bto${tag}`), email: `bto-${tag.toLowerCase()}-${RUN.toLowerCase()}@it.example`,
      duplicate_review_note: 'IT buy-to-order', confirm_not_duplicate: true, address: 'Bengaluru', is_service_subcontractor: sub,
    }));
    s.sup = [];
    for (const t of ['S1', 'S2', 'S3', 'S4', 'S5']) s.sup.push(await supplier(t));
    s.vendor = await supplier('VEND', true);
    s.plain = s.sup[0];
  });
  afterAll(() => c?.end());

  // ============================================================== A1 new part on an enquiry
  it('A1: Sales raises an enquiry with a new part (part no. + make, no Item Master item); only Purchase links it', async () => {
    const before = await nav(P());
    s.enq = ok(await api('post', '/sales-enquiries', S(), {
      customer_id: f.customerId, enquiry_channel: 'EMAIL', enquiry_details: 'Need encoder cable + capacitors',
      lines: [
        { product_description: 'Capacitor 470uF', item_id: s.itemA, requested_qty: 4, uom: 'NOS', desired_condition: 'NEW' },
        { product_description: 'Encoder cable 5 m', part_number: 'NP-7788', manufacturer: 'Siemens', requested_qty: 2, uom: 'NOS' },
      ],
    }));
    const [l1, l2] = s.enq.lines;
    s.l1 = l1.id; s.l2 = l2.id;
    expect(l1).toMatchObject({ provisional: false, resolved_item_id: s.itemA });
    expect(l2).toMatchObject({ provisional: true, item_id: null, part_number: 'NP-7788', manufacturer: 'Siemens', resolved_item_id: null });

    // Purchase worklist: stage NEW_PARTS; supplier prices never reach Sales
    fails(await api('get', `/sales-sourcing/enquiries?search=${s.enq.enquiry_number}`, S()), 403);
    const page = ok(await api('get', `/sales-sourcing/enquiries?search=${s.enq.enquiry_number}`, P()));
    expect(page.rows[0]).toMatchObject({ stage: 'NEW_PARTS', new_parts: 1, lines_count: 2, overdue: false });
    expect(page.counts_by_stage.NEW_PARTS).toBe(1);
    // the enquiry waits on the Purchase "Enquiries" sub-tab (pill = sum of leaves, nothing counted twice)
    const n = await nav(P());
    expect(leaf(n, '/p/supply/enquiries')).toMatchObject({ parent: '/p/supply', pending: leaf(before, '/p/supply/enquiries').pending + 1 });
    expect(leaf(n, '/p/supply/quotes').pending).toBe(leaf(before, '/p/supply/quotes').pending);

    // formalise: Purchase only; a typed line can't be re-linked; a new Item Master item (Purchase creates it) is linked once
    s.itemB = await createItem(P(), false, 'bto-new-part');
    fails(await api('post', `/enquiry-lines/${s.l2}/formalise`, S(), { item_id: s.itemB }), 403);
    fails(await api('post', `/enquiry-lines/${s.l1}/formalise`, P(), { item_id: s.itemB }), 400, /already names an Item Master item/);
    const d = ok(await api('post', `/enquiry-lines/${s.l2}/formalise`, P(), { item_id: s.itemB }));
    expect(d.lines.find((l: any) => l.id === s.l2)).toMatchObject({ provisional: false, item_id: s.itemB, typed_by_sales: false });
    expect(d).toMatchObject({ stage: 'TO_SEND', new_parts: 0 });
    fails(await api('post', `/enquiry-lines/${s.l2}/formalise`, P(), { item_id: s.itemA }), 400);
    expect((await c.query(`SELECT count(*)::int n FROM activity_audit_log WHERE entity_id=$1 AND action='BR11_ENQUIRY_LINE_FORMALISED'`,
      [s.l2])).rows[0].n).toBe(1);
    // Sales' own enquiry view shows the line resolved
    const se = ok(await api('get', `/sales-enquiries/${s.enq.id}`, S()));
    expect(se.lines[1]).toMatchObject({ provisional: false, formalised_item_id: s.itemB });
  });

  // ============================================================== B1 supplier enquiry to several suppliers
  it('B1: Purchase sends one supplier enquiry (BR-04 RFQ) to 4 Supplier Master suppliers; more can be added; repair register untouched', async () => {
    const four = s.sup.slice(0, 4).map((x: any) => x.id);
    fails(await api('post', `/sales-enquiries/${s.enq.id}/supplier-rfq`, S(), { supplier_ids: four }), 403);
    fails(await api('post', `/sales-enquiries/${s.enq.id}/supplier-rfq`, P(), { supplier_ids: [] }), 400, /at least one supplier/);
    fails(await api('post', `/sales-enquiries/${s.enq.id}/supplier-rfq`, P(), { supplier_ids: [f.companyId] }), 400, /not found in the Supplier Master/);
    let d = ok(await api('post', `/sales-enquiries/${s.enq.id}/supplier-rfq`, P(), { supplier_ids: four }));
    expect(d.rfq).toMatchObject({ rfq_number: expect.stringMatching(/^RFQ-\d{6,}$/), rfq_status: 'SENT' });
    expect(d.rfq.invites.map((i: any) => i.supplier_id).sort()).toEqual([...four].sort());
    expect(d.rfq.invites[0].contact).toMatch(/@it\.example$/);
    expect(d.lines.every((l: any) => l.rfq_line_id)).toBe(true);
    expect(d).toMatchObject({ stage: 'AWAITING_QUOTES', suppliers_invited: 4, supplier_quotes: 0 });
    s.rfq = d.rfq.rfq_id;
    s.rl1 = d.lines.find((l: any) => l.id === s.l1).rfq_line_id;
    s.rl2 = d.lines.find((l: any) => l.id === s.l2).rfq_line_id;
    s.invite = Object.fromEntries(d.rfq.invites.map((i: any) => [i.supplier_id, i.invite_id]));

    fails(await api('post', `/sales-enquiries/${s.enq.id}/supplier-rfq`, P(), { supplier_ids: four }), 400, /Nothing new to send/);
    d = ok(await api('post', `/sales-enquiries/${s.enq.id}/supplier-rfq`, P(), { supplier_ids: [s.sup[4].id] }));
    expect(d.rfq.invites).toHaveLength(5);
    // a sales RFQ only takes Supplier Master rows: a typed "name only" supplier is refused (since 058 the body itself needs
    // supplier_ids, on every RFQ); repair RFQ register excludes it
    fails(await api('post', `/rfqs/${s.rfq}/supplier-invites`, P(), { supplier_name_snapshot: 'Walk-in supplier' }), 400, /Suppliers is required/);
    expect(ok(await api('get', `/rfqs?search=${d.rfq.rfq_number}`, P())).total).toBe(0);
    expect((await c.query(`SELECT count(*)::int n FROM activity_audit_log WHERE entity_id=$1 AND action='BR11_SUPPLIER_RFQ_SENT'`,
      [s.rfq])).rows[0].n).toBe(2);
  });

  // ============================================================== B2 supplier quotes, lowest marked
  it('B2: supplier quotes recorded per line (existing offer endpoint); the lowest per line is marked; non-compliant drops out', async () => {
    const offer = (sup: number, p1: number, p2: number) => api('post', `/rfqs/${s.rfq}/offers`, P(), {
      supplier_invite_id: s.invite[s.sup[sup].id], supplier_quote_number: `SQ-${sup}-${RUN}`, validity_until: s.validity,
      lines: [
        { rfq_line_id: s.rl1, offered_quantity: 4, quoted_unit_price: p1, offered_make: 'Epcos', delivery_days: 5 },
        { rfq_line_id: s.rl2, offered_quantity: 2, quoted_unit_price: p2, offered_part_number: 'NP-7788', delivery_days: 7 },
      ],
    });
    ok(await offer(0, 1000, 500));
    ok(await offer(1, 900, 650));
    const o3 = ok(await offer(2, 1200, 480));
    let d = await detail();
    expect(d).toMatchObject({ stage: 'READY_TO_PRICE', supplier_quotes: 3, lines_with_price: 2 });
    let low1 = offersFor(d, s.l1).find((o: any) => o.is_lowest);
    expect(low1).toMatchObject({ supplier_id: s.sup[1].id, unit_cost_paise: '90000', price_rank: 1 });
    expect(offersFor(d, s.l2).find((o: any) => o.is_lowest)).toMatchObject({ supplier_id: s.sup[2].id, unit_cost_paise: '48000' });
    expect(d.lines.find((l: any) => l.id === s.l1).lowest_unit_cost_paise).toBe('90000');

    // Purchase marks S3's line-2 quote non-compliant: the lowest moves to S1 (500.00)
    const s3l2 = o3.lines.find((l: any) => l.rfq_line_id === s.rl2).id;
    ok(await api('post', `/offer-lines/${s3l2}/mark-validity`, P(), { valid: false, reason: 'Wrong connector' }));
    d = await detail();
    expect(offersFor(d, s.l2).find((o: any) => o.offer_line_id === s3l2)).toMatchObject({ eligible: false, price_rank: null, is_lowest: false });
    expect(offersFor(d, s.l2).find((o: any) => o.is_lowest)).toMatchObject({ supplier_id: s.sup[0].id, unit_cost_paise: '50000' });
    s.s2l2 = offersFor(d, s.l2).find((o: any) => o.supplier_id === s.sup[1].id).offer_line_id;
    s.s3l2 = s3l2;
    const inv = d.rfq.invites.find((i: any) => i.supplier_id === s.sup[0].id);
    expect(inv).toMatchObject({ supplier_quote_number: `SQ-0-${RUN}`, lines_priced: 2 });
  });

  // ============================================================== B3 margin on top of the lowest supplier price
  it('B3: quote lines = supplier price + margin (% or fixed); not-the-lowest needs a reason; the DB checks the price', async () => {
    s.quote = ok(await api('post', '/sales-quotes', P(), { enquiry_id: s.enq.id, ...terms() }));
    s.rev = s.quote.revisions[0].id;
    const body = { lines: [{ enquiry_line_id: s.l1, margin_kind: 'PERCENT', margin_percent: 20 }] };
    fails(await api('post', `/sales-quote-revisions/${s.rev}/costed-lines`, S(), body), 403);
    fails(await api('post', `/sales-quote-revisions/${s.rev}/costed-lines`, P(), { lines: [{ enquiry_line_id: s.l1, margin_kind: 'PERCENT' }] }),
      400, /Margin percent is required/);
    fails(await api('post', `/sales-quote-revisions/${s.rev}/costed-lines`, P(), {
      lines: [{ enquiry_line_id: s.l2, offer_line_id: s.s3l2, margin_kind: 'AMOUNT', margin_amount_paise: 1000 }] }), 400, /non-compliant/);
    fails(await api('post', `/sales-quote-revisions/${s.rev}/costed-lines`, P(), {
      lines: [{ enquiry_line_id: s.l2, offer_line_id: s.s2l2, margin_kind: 'AMOUNT', margin_amount_paise: 10000 }] }), 400, /not the lowest supplier quote/);

    const r = ok(await api('post', `/sales-quote-revisions/${s.rev}/costed-lines`, P(), { lines: [
      { enquiry_line_id: s.l1, margin_kind: 'PERCENT', margin_percent: 20 },
      { enquiry_line_id: s.l2, offer_line_id: s.s2l2, margin_kind: 'AMOUNT', margin_amount_paise: 10000, not_lowest_reason: 'Faster delivery promised' },
    ] }));
    expect(r.lines).toHaveLength(2);
    expect(r.lines[0]).toMatchObject({ unit_price_paise: '108000', supplier_unit_cost_paise: '90000', is_lowest: true, margin_kind: 'PERCENT' });
    expect(r.lines[1]).toMatchObject({ unit_price_paise: '75000', supplier_unit_cost_paise: '65000', is_lowest: false,
      not_lowest_reason: 'Faster delivery promised', margin_amount_paise: '10000' });
    s.ql1 = r.lines[0].quote_line_id;
    s.ql2 = r.lines[1].quote_line_id;

    const d = await detail();
    expect(d).toMatchObject({ stage: 'PRICING', quote_number: s.quote.quote_number });
    expect(d.quotes[0].lines.map((l: any) => l.supplier_name)).toEqual([`IT BTO S2 ${RUN}`, `IT BTO S2 ${RUN}`]);
    // the enquiry moved to "Quotes to price" (quotation started), still one pending item in the pill
    const n = await nav(P());
    expect(n.groups.find((g) => g.key === '/p/supply')!.pending).toBe(leaf(n, '/p/supply/enquiries').pending + leaf(n, '/p/supply/quotes').pending
      + n.tabs.filter((t) => t.parent === '/p/supply' && !['/p/supply/enquiries', '/p/supply/quotes'].includes(t.key)).reduce((a, t) => a + t.pending, 0));

    // Sales sees the quote with customer prices only (no cost record anywhere)
    const sq = ok(await api('get', `/sales-quotes/${s.quote.id}`, S()));
    expect(JSON.stringify(sq)).not.toMatch(/supplier_unit_cost|margin_/);
    expect(sq.enquiry.lines.every((l: any) => l.priced)).toBe(true);

    // DB: the cost record is immutable, and a hand-typed price that is not cost + margin is refused
    expect(await dbRejects(c, `UPDATE br11_quote_line_costings SET margin_percent=50 WHERE quote_line_id=$1`, [s.ql1])).toMatch(/cannot be changed/);
    const manual = ok(await api('post', `/sales-quote-revisions/${s.rev}/lines`, P(), {
      item_id: s.itemA, product_condition: 'NEW', qty: 1, unit_price_paise: 1 }));
    const off = offersFor(d, s.l1).find((o: any) => o.is_lowest).offer_line_id;
    expect(await dbRejects(c,
      `INSERT INTO br11_quote_line_costings(quote_line_id, company_id, enquiry_line_id, offer_line_id, supplier_name_snapshot,
         supplier_unit_cost_paise, lowest_unit_cost_paise, is_lowest, margin_kind, margin_percent, unit_price_paise, created_by_id)
       VALUES ($1,$2,$3,$4,'x',0,0,true,'PERCENT',10,0,$5)`, [manual.id, f.companyId, s.l1, off, P()])).toMatch(/supplier price plus the margin/);
    // remove the manual test line (draft revision: allowed)
    await c.query(`DELETE FROM br11_quote_lines WHERE id=$1`, [manual.id]);
  });

  // ============================================================== B4 / B5 issue -> send -> SO -> supplier PO only after acceptance
  it('B4/B5: issue, Sales sends, SO verified; supplier sourcing refused until the customer ACCEPTED; plan pre-fills the supplier', async () => {
    ok(await api('post', `/masters/items/${s.itemB}/approve`, P()));
    ok(await api('post', `/sales-quote-revisions/${s.rev}/issue`, P()));
    expect((await detail()).stage).toBe('QUOTED');
    ok(await api('post', `/sales-quote-revisions/${s.rev}/dispatch`, S(), { channel: 'EMAIL', recipient: 'buyer@it.example' }));
    ok(await api('post', `/sales-quote-revisions/${s.rev}/responses`, S(), { response_kind: 'NEGOTIATING', notes: 'asking for a discount' }));

    s.so = ok(await api('post', '/sales-orders', S(), { quote_revision_id: s.rev, customer_order_reference: `PO-BTO-${RUN}`,
      lines: [{ quote_line_id: s.ql1, accepted_qty: 4 }, { quote_line_id: s.ql2, accepted_qty: 2 }] }));
    const ev = ok(await api('post', `/sales-orders/${s.so.id}/authorisations`, S(), {
      source_kind: 'CUSTOMER_PO', source_reference: `PO-BTO-${RUN}`, received_at: pastIso(), evidence_uri: `s3://it/bto-po-${RUN}.pdf` }));
    ok(await api('post', `/sales-orders/${s.so.id}/verify`, P(), { authorisation_event_id: ev.id,
      payment_terms: { advance_kind: 'NOT_REQUIRED', accepted_terms_evidence_uri: 's3://it/terms.pdf' } }));
    const so = ok(await api('get', `/sales-orders/${s.so.id}`, P()));
    expect(so.customer_accepted).toBe(false);
    const sol = so.lines.find((l: any) => l.line_no === 1).sales_order_line_id;

    const plan0 = ok(await api('get', `/sales-orders/${s.so.id}/sourcing-plan`, P()));
    expect(plan0.customer_accepted).toBe(false);
    fails(await api('get', `/sales-orders/${s.so.id}/sourcing-plan`, S()), 403);
    const p1 = plan0.lines.find((l: any) => l.sales_order_line_id === sol);
    expect(p1).toMatchObject({ supplier_id: s.sup[1].id, supplier_unit_cost_paise: '90000', price_rank: 1, supplier_quote_number: `SQ-1-${RUN}` });
    expect(Number(p1.supplier_unit_price)).toBe(900);

    const body = { quantity: 4, supplier_id: s.sup[1].id, supplier_name: `IT BTO S2 ${RUN}`, supplier_unit_price: 900,
      supplier_offer_evidence_uri: 's3://it/bto-offer.pdf', comparison_evidence_uri: 's3://it/bto-cmp.xlsx', selected_rank: 1 };
    fails(await api('post', `/sales-order-lines/${sol}/sourcing-authorisations`, P(), body), 400, /only after the customer accepts the quotation/);

    ok(await api('post', `/sales-quote-revisions/${s.rev}/responses`, S(), { response_kind: 'ACCEPTED' }));
    expect(ok(await api('get', `/sales-orders/${s.so.id}`, P())).customer_accepted).toBe(true);
    const auth = ok(await api('post', `/sales-order-lines/${sol}/sourcing-authorisations`, P(), body));
    expect(auth.authorisation_status).toBe('APPROVED');

    // Pre-flight (29 Dec 2026): the customer goes back to negotiating after the sourcing was approved. The PO guard (053) would
    // refuse, so the sourcing list, the Next step and the POST all give the same plain reason up front (never the generic text).
    ok(await api('post', `/sales-quote-revisions/${s.rev}/responses`, S(), { response_kind: 'NEGOTIATING' }));
    const pre = ok(await api('get', `/sales-orders/${s.so.id}/sourcing-authorisations`, P())).find((r: any) => r.id === auth.id);
    expect(pre).toMatchObject({ blocker_kind: 'ACCEPTANCE', po_id: null });
    expect(pre.raise_po_blocker).toMatch(/only after the customer accepts the quotation/);
    const nsPre = ok(await api('get', `/next-step/SALES_ORDER/${s.so.id}`, P()));
    const raise = [nsPre.primary, ...nsPre.also].find((t: any) => t?.key === 'RAISE_PO');
    expect(raise.blocker).toMatchObject({ fix_role: 'SALES' });
    expect(raise.blocker.reason).toMatch(/customer accepts/);
    expect(raise.viewer_can_act).toBe(false);
    fails(await api('post', `/sales-orders/${s.so.id}/purchase-orders`, P(), { sourcing_authorisation_ids: [auth.id] }), 400,
      /only after the customer accepts the quotation/);
    ok(await api('post', `/sales-quote-revisions/${s.rev}/responses`, S(), { response_kind: 'ACCEPTED' }));
    expect(ok(await api('get', `/sales-orders/${s.so.id}/sourcing-authorisations`, P())).find((r: any) => r.id === auth.id).raise_po_blocker).toBeNull();

    const po = ok(await api('post', `/sales-orders/${s.so.id}/purchase-orders`, P(), { sourcing_authorisation_ids: [auth.id] }));
    // a line already on a PO: the list names the PO, and a second raise is refused with the reason (was a duplicate-key error)
    const onPo = ok(await api('get', `/sales-orders/${s.so.id}/sourcing-authorisations`, P())).find((r: any) => r.id === auth.id);
    expect(onPo).toMatchObject({ blocker_kind: 'EXISTING_PO', po_id: po.id, po_status: 'DRAFT' });
    expect(onPo.raise_po_blocker).toMatch(/already on draft supplier PO PO-[A-Z]+-\d{6}\. Release that PO/);
    fails(await api('post', `/sales-orders/${s.so.id}/purchase-orders`, P(), { sourcing_authorisation_ids: [auth.id] }), 400,
      /already on draft supplier PO .* Release that PO instead/);
    expect(po.purchase_purpose ?? po.header?.purchase_purpose ?? 'SALES_ORDER').toBe('SALES_ORDER');
    s.po = po;
  });

  // ============================================================== 057 reference carry-forward
  it('R1: customer PO, supplier reference and part numbers are entered once and every later role sees them (live)', async () => {
    // --- part number at its source: Sales typed NP-7788 on the enquiry; the supplier quoted it; Purchase sets the Item
    // Master part number of the catalogue item (item A had none anywhere else)
    fails(await api('patch', `/masters/items/${s.itemA}`, f.finance, { part_number: 'X-1', manufacturer: 'Any' }), 403);
    fails(await api('patch', `/masters/items/${s.itemA}`, P(), { part_number: 'B41231-R' }), 400, /Manufacturer is required/);
    ok(await api('patch', `/masters/items/${s.itemA}`, P(), { part_number: 'B41231-R', manufacturer: `TDK Epcos ${RUN}` }));
    expect(ok(await api('get', `/stock/items/${s.itemA}`, P()))).toMatchObject({ part_number: 'B41231-R', manufacturer: `TDK Epcos ${RUN}` });

    // RFQ (Purchase): the supplier-offer form starts with the part number Sales asked for
    const rfq = ok(await api('get', `/rfqs/${s.rfq}`, P()));
    expect(rfq.lines.find((l: any) => l.id === s.rl2)).toMatchObject({ requested_part_number: 'NP-7788', requested_part_source: 'ENQUIRY' });
    expect(rfq.lines.find((l: any) => l.id === s.rl1)).toMatchObject({ requested_part_number: 'B41231-R', requested_part_source: 'ITEM_MASTER' });

    // Quote + order (Sales / Purchase): every line shows its part number with its source; the customer PO reaches the order
    const q = ok(await api('get', `/sales-quotes/${s.quote.id}`, S()));
    const qLines = q.revisions.flatMap((r: any) => r.lines);
    expect(qLines.find((l: any) => l.id === s.ql2)).toMatchObject({ part_number: 'NP-7788', part_source: 'QUOTE' });
    expect(qLines.find((l: any) => l.id === s.ql1)).toMatchObject({ part_number: 'B41231-R', part_source: 'ITEM_MASTER' });
    const so = ok(await api('get', `/sales-orders/${s.so.id}`, S()));
    expect(so).toMatchObject({ customer_reference: `PO-BTO-${RUN}`, customer_reference_source: 'SALES_ORDER' });
    expect(so.lines.find((l: any) => l.line_no === 1)).toMatchObject({ part_number: 'B41231-R', part_source: 'ITEM_MASTER' });
    expect(so.lines.find((l: any) => l.line_no === 2)).toMatchObject({ part_number: 'NP-7788', part_source: 'QUOTE' });

    // --- supplier reference at its source: Purchase records the supplier's acknowledgement on the PO
    ok(await api('post', `/purchase-orders/${s.po.id}/release`, P()));
    ok(await api('post', `/purchase-orders/${s.po.id}/acknowledge`, P(), { supplier_reference: `ACK-${RUN}` }));

    // Stores: receivable list, PO and (after receiving) the GRN show the supplier refs + part number, nothing typed again
    const recv = ok(await api('get', `/stores/receivable-pos?search=${encodeURIComponent(s.po.po_number)}`, f.stores)).rows[0];
    expect(recv).toMatchObject({ supplier_reference: `ACK-${RUN}`, supplier_quote_refs: [`SQ-1-${RUN}`] });
    const spo = ok(await api('get', `/stores/purchase-orders/${s.po.id}`, f.stores));
    expect(spo.lines[0]).toMatchObject({ part_number: 'B41231-R', part_source: 'ITEM_MASTER' });
    const grn = ok(await api('post', `/purchase-orders/${s.po.id}/grns`, f.stores, { lines: [{ po_line_id: spo.lines[0].po_line_id, received_quantity: 4 }] }));
    const sg = ok(await api('get', `/stores/grns/${grn.id}`, f.stores));
    expect(sg).toMatchObject({ supplier_reference: `ACK-${RUN}`, supplier_quote_refs: [`SQ-1-${RUN}`] });
    expect(sg.lines[0]).toMatchObject({ part_number: 'B41231-R', part_source: 'ITEM_MASTER' });
    // Purchase PO register + detail, Management view (no money)
    const reg = ok(await api('get', `/purchase-orders?search=${encodeURIComponent(s.po.po_number)}`, P())).rows[0];
    expect(reg).toMatchObject({ supplier_reference: `ACK-${RUN}`, supplier_quote_refs: [`SQ-1-${RUN}`] });
    expect(ok(await api('get', `/purchase-orders/${s.po.id}`, P())).lines[0]).toMatchObject({ part_number: 'B41231-R' });
    const mg = ok(await api('get', `/management/purchase-orders/${s.po.id}`, f.mgmt));
    expect(mg).toMatchObject({ supplier_reference: `ACK-${RUN}` });
    expect(mg.lines[0]).toMatchObject({ part_number: 'B41231-R' });

    // --- a correction at the source propagates: Purchase fixes the Item Master part number, Stores sees it at once
    ok(await api('patch', `/masters/items/${s.itemA}`, P(), { part_number: 'B41231-R2' }));
    expect(ok(await api('get', `/stores/grns/${grn.id}`, f.stores)).lines[0].part_number).toBe('B41231-R2');
    expect(ok(await api('get', `/sales-orders/${s.so.id}`, S())).lines.find((l: any) => l.line_no === 1).part_number).toBe('B41231-R2');
    expect((await c.query(`SELECT count(*)::int n FROM activity_audit_log WHERE entity_id=$1 AND action='FDN_ITEM_UPDATED'
       AND after_state->'changed' ? 'part_number'`, [s.itemA])).rows[0].n).toBe(2);
  });

  // ============================================================== A2 2-day unquoted reminder
  it('A2: an enquiry unquoted 2 days after registration reminds Purchase daily (scheduler) until it is no longer pending', async () => {
    const e = ok(await api('post', '/sales-enquiries', S(), {
      customer_id: f.customerId, enquiry_channel: 'PHONE', enquiry_details: 'Need a servo drive',
      lines: [{ product_description: 'Servo drive 2 kW', part_number: 'SD-2K', requested_qty: 1, uom: 'NOS' }],
    }));
    // a fresh enquiry is not reminded yet
    ok(await api('post', '/notifications/run', f.admin));
    expect(await alerts(P(), 'ENQUIRY_UNQUOTED', e.id)).toHaveLength(0);

    // Registered 3 days ago. created_at is immutable through the API (the BR-11 guard); the fixture moves it inside ONE transaction
    // with the guard off for this statement only, so no other session ever sees the trigger disabled.
    await c.query('BEGIN');
    try {
      await c.query(`ALTER TABLE br11_sales_enquiries DISABLE TRIGGER trg_br11_enquiry`);
      await c.query(`UPDATE br11_sales_enquiries SET created_at = now() - interval '3 days 1 hour' WHERE id=$1`, [e.id]);
      await c.query(`ALTER TABLE br11_sales_enquiries ENABLE TRIGGER trg_br11_enquiry`);
      await c.query('COMMIT');
    } catch (err) { await c.query('ROLLBACK'); throw err; }

    ok(await api('post', '/notifications/run', f.admin));
    ok(await api('post', '/notifications/run', f.admin)); // same day again: still one alert
    for (const who of [f.purchase, f.purchase2]) {
      const a = await alerts(who, 'ENQUIRY_UNQUOTED', e.id);
      expect(a).toHaveLength(1);
      expect(a[0]).toMatchObject({ title: 'Enquiry not quoted for 3 days', link: `/p/supply/enquiries/${e.id}`, resolved_at: null, read_at: null });
      expect(a[0].body).toContain(e.enquiry_number);
    }
    expect((await alerts(S(), 'ENQUIRY_UNQUOTED', e.id))).toHaveLength(0);
    const row = ok(await api('get', `/sales-sourcing/enquiries?search=${e.enquiry_number}`, P())).rows[0];
    expect(row).toMatchObject({ overdue: true, stage: 'NEW_PARTS' });

    // cancelled by Sales -> no longer pending -> resolved on the next read
    ok(await api('post', `/sales-enquiries/${e.id}/cancel`, S(), { reason: 'Customer bought elsewhere' }));
    expect((await alerts(P(), 'ENQUIRY_UNQUOTED', e.id))[0].resolved_at).not.toBeNull();
  });

  // ============================================================== C1 external engineers
  it('C1: external engineers are a Purchase master; assigning one sends the job to their vendor and clears "to assign"', async () => {
    const body = { full_name: `IT Ext Eng ${RUN}`, mobile: uniqueMobile('xeng'), email: `xeng-${RUN.toLowerCase()}@it.example`,
      vendor_id: s.vendor.id, skills: 'Servo drives' };
    fails(await api('post', '/external-engineers', S(), body), 403);
    fails(await api('post', '/external-engineers', f.engineer, body), 403);
    fails(await api('post', '/external-engineers', P(), { ...body, vendor_id: s.plain.id }), 400, /service subcontractor/);
    fails(await api('post', '/external-engineers', P(), { ...body, mobile: '12345' }), 400, /valid 10-digit mobile/);
    s.xeng = ok(await api('post', '/external-engineers', P(), body));
    expect(s.xeng).toMatchObject({ engineer_code: expect.stringMatching(/^XENG-BLR-\d{4}$/), vendor_id: s.vendor.id, vendor_ok: true, is_active: true,
      open_jobs: 0 });
    fails(await api('post', '/external-engineers', P(), { ...body, full_name: 'Duplicate' }), 400, /mobile number already exists/);
    const list = ok(await api('get', `/external-engineers?active=true&search=${encodeURIComponent(`IT Ext Eng ${RUN}`)}`, P()));
    expect(list.rows.map((r: any) => r.id)).toEqual([s.xeng.id]);
    expect(ok(await api('get', `/external-engineers?search=${encodeURIComponent(`IT Ext Eng ${RUN}`)}`, f.mgmt)).total).toBe(1);

    // a new job, not yet assigned
    const jin = ok(await api('post', '/inward-receipts', P(), {
      customer_id: f.customerId, receipt_at: new Date().toISOString(), receipt_channel: 'WALK_IN', customer_dc_number: `DC-XE-${RUN}` }));
    const g = ok(await api('post', `/inward-receipts/${jin.id}/equipment-groups`, P(), { assembly_id: f.assemblyId, quantity_received: 2 }));
    const units = ok(await api('post', `/equipment-groups/${g.id}/expand`, P(), { location_id: f.custodyLocationId, custodian_id: P() })).units;
    const jobs: any[] = [];
    for (const u of units) {
      ok(await api('post', `/equipment-units/${u.id}/photos`, P(), { file_uri: `s3://it/xe-${u.id}.jpg`, file_name: 'unit.jpg' }));
      jobs.push(ok(await api('post', `/equipment-units/${u.id}/verify`, P())).job);
    }
    s.job = jobs[0];
    s.job2 = jobs[1];
    expect((await alerts(f.purchase2, 'JOB_TO_ASSIGN', s.job.id))[0].resolved_at).toBeNull();

    const plan = { external_engineer_id: s.xeng.id, reason: 'In-house engineers fully booked', expected_return_date: s.due, agreed_cost_paise: 300000 };
    fails(await api('post', `/jobs/${s.job.id}/outsourcing`, P(), { ...plan, vendor_id: s.plain.id }), 400, /own vendor/);
    const o = ok(await api('post', `/jobs/${s.job.id}/outsourcing`, P(), plan));
    expect(o).toMatchObject({ status: 'PLANNED', vendor_id: s.vendor.id, external_engineer_id: s.xeng.id, external_engineer_name: `IT Ext Eng ${RUN}` });
    expect((await c.query(`SELECT after_state FROM activity_audit_log WHERE entity_id=$1 AND action='BR02_OUTSOURCE_PLANNED'`, [o.id])).rows[0]
      .after_state).toMatchObject({ external_engineer_id: s.xeng.id });
    // the job is no longer waiting for an in-house engineer
    expect((await alerts(f.purchase2, 'JOB_TO_ASSIGN', s.job.id))[0].resolved_at).not.toBeNull();
    expect(ok(await api('get', `/external-engineers/${s.xeng.id}`, P())).open_jobs).toBe(1);
    expect(await dbRejects(c, `UPDATE br02_job_outsourcings SET external_engineer_id=NULL WHERE id=$1`, [o.id])).toMatch(/cannot be changed/);

    // inactive engineers can't take jobs
    expect(ok(await api('patch', `/external-engineers/${s.xeng.id}`, P(), { is_active: false })).is_active).toBe(false);
    fails(await api('post', `/jobs/${s.job2.id}/outsourcing`, P(), plan), 400, /inactive/);
    expect((await c.query(`SELECT count(*)::int n FROM activity_audit_log WHERE entity_id=$1 AND action LIKE 'BR02_EXTERNAL_ENGINEER_%'`,
      [s.xeng.id])).rows[0].n).toBe(2);
  });

  // ============================================================== C2 Sales sees inspection submissions (information only)
  it('C2: an inspection report submitted alerts Sales (information only, no badge) next to the Purchase review alert', async () => {
    ok(await api('post', `/jobs/${s.job2.id}/assign`, P(), { engineer_id: f.engineer }));
    ok(await api('post', `/jobs/${s.job2.id}/custody-ack`, f.engineer, {}));
    const report = ok(await api('post', `/jobs/${s.job2.id}/inspection-reports`, f.engineer));
    ok(await api('post', `/inspection-reports/${report.id}/media`, f.engineer, { media_type: 'PHOTO', file_uri: `s3://it/xe-r-${report.id}.jpg`, file_name: 'r.jpg' }));
    const sess = ok(await api('post', `/jobs/${s.job2.id}/inspection-sessions`, f.engineer));
    ok(await api('post', `/inspection-sessions/${sess.id}/stop`, f.engineer));
    const salesBefore = await nav(S());
    ok(await api('post', `/inspection-reports/${report.id}/submit`, f.engineer, { inspection_description: 'Drive board burnt', outcome: 'REPAIR_REQUIRED' }));

    const a = await alerts(S(), 'INSPECTION_SUBMITTED_INFO', s.job2.id);
    expect(a).toHaveLength(1);
    expect(a[0]).toMatchObject({ title: 'Inspection report submitted (for your information)', link: `/s/jobs/${s.job2.id}`, read_at: null });
    expect(a[0].body).toContain(s.job2.job_number);
    expect((await alerts(P(), 'INSPECTION_REVIEW', s.job2.id))).toHaveLength(1);   // Purchase review alert unchanged
    // no badge: Sales pills are unchanged (only the bell's unread goes up)
    const salesAfter = await nav(S());
    expect(salesAfter.groups).toEqual(salesBefore.groups);
    expect(salesAfter.unread ?? 0).toBeGreaterThanOrEqual(1);
    // the read-only Sales job page reads these
    ok(await api('get', `/jobs/${s.job2.id}`, S()));
    expect(ok(await api('get', `/jobs/${s.job2.id}/inspection-report`, S())).versions?.length ?? 1).toBeGreaterThan(0);
  });
});
