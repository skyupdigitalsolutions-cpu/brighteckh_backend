import { Client } from 'pg';
import { api, createItem, db, fails, Fixtures, ok, RUN, setupFixtures } from './helpers';

/**
 * Carry-forward (14 Dec 2026): a role continuing work on a record gets every known detail from the parent record and the
 * customer master, LIVE (a corrected master value shows at once), without re-entering it.
 *  - enquiry -> quote: GET /sales-quotes/:id returns the customer card + the enquiry's lines (item, qty, condition, notes, priced flag)
 *  - quote -> order:   POST /sales-orders takes only quote line ids + accepted qty; customer, item, description, price come from the
 *                      quote; GET /sales-orders/:id returns the live customer card (outward ship-to is pre-filled from it)
 */
describe('Carry-forward: enquiry -> quote -> order, customer details live from the master', () => {
  let c: Client;
  let f: Fixtures;
  let saved: Record<string, unknown>;
  const CARD = 'customer_name, trade_name, contact_person, mobile, whatsapp, primary_email, billing_address, gstin, state_code, customer_code, status';

  beforeAll(async () => {
    c = await db(); f = await setupFixtures(c);
    saved = (await c.query(`SELECT ${CARD} FROM customers WHERE id=$1`, [f.customerId])).rows[0];
  });
  afterAll(async () => {
    // restore the shared fixture customer exactly
    await c.query(`UPDATE customers SET contact_person=$2, billing_address=$3 WHERE id=$1`,
      [f.customerId, saved.contact_person, saved.billing_address]);
    await c.end();
  });

  it('quote shows the customer + enquiry lines; order carries them; master edits show live', async () => {
    const itemA = await createItem(f.purchase, true, 'cf-a');
    const itemB = await createItem(f.purchase, true, 'cf-b');
    const enq = ok(await api('post', '/sales-enquiries', f.sales, {
      customer_id: f.customerId, enquiry_channel: 'EMAIL', enquiry_details: `carry-forward ${RUN}`,
      source_evidence_uri: `s3://it/cf-${RUN}.eml`,
      lines: [
        { product_description: 'Contactor 3P 40A', item_id: itemA, requested_qty: 4, uom: 'NOS', desired_condition: 'NEW', notes: '230 V coil' },
        { product_description: 'Overload relay', item_id: itemB, requested_qty: 2, uom: 'NOS', desired_condition: 'REFURBISHED' },
      ],
    }));

    const validity = new Date(Date.now() + 30 * 864e5).toISOString().slice(0, 10);
    const created = ok(await api('post', '/sales-quotes', f.purchase, { enquiry_id: enq.id, validity_until: validity,
      payment_terms: '30 days', delivery_terms: 'Ex-works', warranty_terms: '3 months', tax_terms: 'GST extra' }));

    // ---- enquiry -> quote: Purchase opens the quote and sees everything already known
    let quote = ok(await api('get', `/sales-quotes/${created.id}`, f.purchase));
    const master = (await c.query(`SELECT ${CARD} FROM customers WHERE id=$1`, [f.customerId])).rows[0];
    expect(quote.customer).toMatchObject({
      id: f.customerId, customer_code: master.customer_code, customer_name: master.customer_name, trade_name: master.trade_name,
      contact_person: master.contact_person, mobile: master.mobile, whatsapp: master.whatsapp, email: master.primary_email,
      billing_address: master.billing_address, gstin: master.gstin, state_code: master.state_code, status: master.status,
    });
    expect(quote.enquiry).toMatchObject({ id: enq.id, enquiry_number: enq.enquiry_number, enquiry_details: `carry-forward ${RUN}` });
    expect(quote.enquiry.lines.map((l: any) => ({ item_id: l.item_id, qty: Number(l.requested_qty), uom: l.uom, cond: l.desired_condition,
      notes: l.notes, desc: l.product_description, priced: l.priced }))).toEqual([
      { item_id: itemA, qty: 4, uom: 'NOS', cond: 'NEW', notes: '230 V coil', desc: 'Contactor 3P 40A', priced: false },
      { item_id: itemB, qty: 2, uom: 'NOS', cond: 'REFURBISHED', notes: null, desc: 'Overload relay', priced: false },
    ]);
    expect(quote.enquiry.lines[0]).toMatchObject({ item_code: expect.any(String), item_name: expect.any(String) });

    // pricing = the enquiry line's values + a price; the line flips to priced
    const rev = quote.revisions[0];
    for (const [l, price] of [[quote.enquiry.lines[0], 41000], [quote.enquiry.lines[1], 22000]] as const) {
      ok(await api('post', `/sales-quote-revisions/${rev.id}/lines`, f.purchase, {
        item_id: l.item_id, product_condition: l.desired_condition, qty: Number(l.requested_qty), unit_price_paise: price }));
    }
    quote = ok(await api('get', `/sales-quotes/${created.id}`, f.purchase));
    expect(quote.enquiry.lines.every((l: any) => l.priced)).toBe(true);

    // live, not a snapshot: a master correction shows on the next read
    const newContact = `CF Contact ${RUN}`;
    await c.query(`UPDATE customers SET contact_person=$2 WHERE id=$1`, [f.customerId, newContact]);
    expect(ok(await api('get', `/sales-quotes/${created.id}`, f.purchase)).customer.contact_person).toBe(newContact);
    ok(await api('post', `/sales-quote-revisions/${rev.id}/issue`, f.purchase));

    // ---- quote -> order: Sales sends only line ids + accepted qty; nothing else is re-entered
    const qlines = ok(await api('get', `/sales-quotes/${created.id}`, f.sales)).revisions[0].lines;
    fails(await api('post', '/sales-orders', f.sales, { quote_revision_id: rev.id, customer_id: f.customerId,
      lines: [{ quote_line_id: qlines[0].id, accepted_qty: 4 }] }), 400); // the customer is never sent: it comes from the quote
    const so = ok(await api('post', '/sales-orders', f.sales, {
      quote_revision_id: rev.id, lines: qlines.map((l: any) => ({ quote_line_id: l.id, accepted_qty: Number(l.qty) })) }));
    expect(so.customer_id).toBe(f.customerId);
    const order = ok(await api('get', `/sales-orders/${so.id}`, f.purchase));
    expect(order.customer).toMatchObject({ id: f.customerId, customer_name: master.customer_name, contact_person: newContact,
      mobile: master.mobile, gstin: master.gstin, billing_address: master.billing_address });
    expect(order.lines.map((l: any) => ({ item_id: l.item_id, qty: Number(l.accepted_qty), price: Number(l.unit_price_paise) }))
      .sort((a: any, b: any) => a.price - b.price)).toEqual([
      { item_id: itemB, qty: 2, price: 22000 },
      { item_id: itemA, qty: 4, price: 41000 },
    ]);

    // outward ship-to source: the order's live billing address follows a master correction too
    const addr = `Plot ${RUN}, Peenya Industrial Area, Bengaluru`;
    await c.query(`UPDATE customers SET billing_address=$2 WHERE id=$1`, [f.customerId, addr]);
    expect(ok(await api('get', `/sales-orders/${so.id}`, f.sales)).customer.billing_address).toBe(addr);
  });
});
