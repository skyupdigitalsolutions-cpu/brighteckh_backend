import { Client } from 'pg';
import { api, createItem, db, Fixtures, ok, RUN, setupFixtures } from './helpers';

/**
 * Sales raises a product-sales enquiry -> Purchase (who prices it next) is told (migration 049): a "New enquiry to quote" bell
 * alert for every active Purchase user, and the "Quotes to price" sub-tab badge (/p/supply/quotes) + the Sales & Supply pill
 * (/p/supply) count it until Purchase ISSUES the quote. Starting a draft quote keeps it counted; issuing clears it.
 */
describe('New sales enquiry -> Purchase bell alert + "Quotes to price" badge', () => {
  let c: Client;
  let f: Fixtures;
  type Tab = { key: string; pending: number; fresh: number };
  const nav = async (who: string) => ok<{ tabs: Tab[]; groups: Tab[] }>(await api('get', '/notifications/nav-counts', who));
  const tabs = async (who: string) => (await nav(who)).tabs;
  const tab = async (who: string, key: string) => (await tabs(who)).find((t) => t.key === key) ?? { key, pending: 0, fresh: 0 };
  /** The Sales & Supply pill = sum of its sub-tabs (051). */
  const pill = async (who: string, key: string) => (await nav(who)).groups.find((g) => g.key === key) ?? { key, pending: 0, fresh: 0 };

  beforeAll(async () => { c = await db(); f = await setupFixtures(c); });
  afterAll(() => c?.end());

  it('alert + badge on raise; a draft quote keeps it; issuing the quote clears it', async () => {
    const item = await createItem(f.purchase, true, 'enq-alert');
    const before = { enquiries: await tab(f.purchase, '/p/supply/enquiries'), quotes: await tab(f.purchase, '/p/supply/quotes'),
      pill: await pill(f.purchase, '/p/supply') };

    const enq = ok(await api('post', '/sales-enquiries', f.sales, {
      customer_id: f.customerId, enquiry_channel: 'EMAIL', enquiry_details: 'enquiry alert suite',
      source_evidence_uri: `s3://it/enq-al-${RUN}.eml`,
      lines: [{ product_description: 'Contactor', item_id: item, requested_qty: 3, uom: 'NOS', desired_condition: 'NEW' }],
    }));
    const customer = (await c.query(`SELECT customer_name FROM customers WHERE id=$1`, [f.customerId])).rows[0].customer_name;

    // bell: every active Purchase user of the company, never Sales' own colleagues or other roles
    const alert = ok<{ rows: any[] }>(await api('get', '/notifications?page_size=100', f.purchase)).rows
      .find((n) => n.notif_type === 'ENQUIRY_TO_QUOTE' && n.entity_id === enq.id);
    expect(alert).toMatchObject({ title: 'New enquiry to quote', body: `${enq.enquiry_number} · ${customer}`, link: `/p/supply/quotes?enquiry=${enq.id}`, read_at: null });
    for (const who of [f.finance, f.stores]) {
      expect(ok<{ rows: any[] }>(await api('get', '/notifications?page_size=100', who)).rows.some((n) => n.entity_id === enq.id)).toBe(false);
    }

    // badge (053): a new enquiry waits on "Enquiries" (source supplier prices) until a quotation is started; pill + 1, fresh too
    let q = await tab(f.purchase, '/p/supply/enquiries');
    expect(q.pending).toBe(before.enquiries.pending + 1);
    expect(q.fresh).toBe(before.enquiries.fresh + 1);
    expect((await tab(f.purchase, '/p/supply/quotes')).pending).toBe(before.quotes.pending);
    expect((await pill(f.purchase, '/p/supply')).pending).toBe(before.pill.pending + 1);
    // Sales has no such tab
    expect((await tabs(f.sales)).some((t) => t.key.startsWith('/p/'))).toBe(false);

    // opening "Enquiries" clears fresh, not pending
    ok(await api('post', '/notifications/nav-seen', f.purchase, { nav_key: '/p/supply/enquiries' }));
    q = await tab(f.purchase, '/p/supply/enquiries');
    expect(q.fresh).toBe(0);
    expect(q.pending).toBe(before.enquiries.pending + 1);

    // Purchase starts pricing: a DRAFT quote is still waiting, now under "Quotes to price" (never counted twice)
    const validity = new Date(Date.now() + 30 * 864e5).toISOString().slice(0, 10);
    const quote = ok(await api('post', '/sales-quotes', f.purchase, { enquiry_id: enq.id, validity_until: validity,
      payment_terms: '30 days', delivery_terms: 'Ex-works', warranty_terms: '3 months', tax_terms: 'GST extra' }));
    const rev = quote.revisions[0];
    ok(await api('post', `/sales-quote-revisions/${rev.id}/lines`, f.purchase, { item_id: item, product_condition: 'NEW', qty: 3,
      unit_price_paise: 40000, list_unit_price_paise: 40000, manufacturer: 'IT', part_number: 'EA-1' }));
    expect((await tab(f.purchase, '/p/supply/quotes')).pending).toBe(before.quotes.pending + 1);
    expect((await tab(f.purchase, '/p/supply/enquiries')).pending).toBe(before.enquiries.pending);
    expect((await pill(f.purchase, '/p/supply')).pending).toBe(before.pill.pending + 1);

    // issued -> no longer awaiting a price
    ok(await api('post', `/sales-quote-revisions/${rev.id}/issue`, f.purchase));
    expect((await tab(f.purchase, '/p/supply/quotes')).pending).toBe(before.quotes.pending);
    expect((await pill(f.purchase, '/p/supply')).pending).toBe(before.pill.pending);
    // ...and the bell alert is resolved (051), so bell, sub-tab and pill agree
    const after = ok<{ rows: any[] }>(await api('get', '/notifications?page_size=100', f.purchase)).rows
      .find((n) => n.notif_type === 'ENQUIRY_TO_QUOTE' && n.entity_id === enq.id);
    expect(after).toMatchObject({ resolved_reason: 'Handled' });
    expect(after.read_at).not.toBeNull();
  });
});
