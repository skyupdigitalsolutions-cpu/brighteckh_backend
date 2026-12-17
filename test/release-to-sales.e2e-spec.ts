import { Client } from 'pg';
import { api, createItem, db, employeeIn, Fixtures, fails, ok, RUN, setupFixtures } from './helpers';

/**
 * Release to Sales reaches the assigned Sales person everywhere (client feedback, 14 Dec 2026).
 *  - Repair quote: Purchase releases to ONE Sales person (required) -> that person's "To send" list + dashboard
 *    (both GET /sales/quotes), the bell (user_notifications QUOTE_TO_SEND, migration 042/045) and the "To send" nav badge
 *    (GET /notifications/nav-counts) all show it. Nobody else's do.
 *  - Safety net: a quote whose Sales person is no longer an active Sales user shows for EVERY Sales user (never disappears);
 *    one of them takes it over (POST /quotes/:id/take-over), after which send works for them.
 *  - Product quote: issuing it alerts the enquiry's Sales owner (migration 048).
 */
describe('Release to Sales: assigned person sees it in To send, dashboard, bell and badge', () => {
  let c: Client;
  let f: Fixtures;
  let salesB: string; // second Sales user, later deactivated
  let salesC: string; // third Sales user, stays active
  const s: Record<string, any> = {};
  const LINES = [{ line_type: 'REPAIR_SERVICE', line_description: 'Drive repair', quantity: 1, uom: 'NOS', net_unit_price_pre_tax: 12000 }];

  type Tab = { key: string; pending: number; fresh: number };
  const toSendTab = async (who: string) => {
    const r = ok<{ unread: number; tabs: Tab[] }>(await api('get', '/notifications/nav-counts', who));
    return { ...(r.tabs.find((t) => t.key === '/s/to-send') ?? { pending: 0, fresh: 0 }), unread: r.unread };
  };
  const toSend = async (who: string) => ok<{ rows: any[]; counts_by_stage: Record<string, number> }>(
    await api('get', '/sales/quotes?stage=TO_SEND&page_size=100', who));
  const bell = async (who: string) => ok<{ rows: any[] }>(await api('get', '/notifications?page_size=100', who)).rows;

  beforeAll(async () => {
    c = await db();
    f = await setupFixtures(c);
    salesB = await employeeIn(c, f.companyId, 'SAL', 'SALES', 'RB');
    salesC = await employeeIn(c, f.companyId, 'SAL', 'SALES', 'RC');
    // three jobs -> three draft repair quotes
    const jin = ok(await api('post', '/inward-receipts', f.purchase, {
      customer_id: f.customerId, receipt_at: new Date().toISOString(), receipt_channel: 'WALK_IN', customer_dc_number: `DC-RS-${RUN}`,
    }));
    const g = ok(await api('post', `/inward-receipts/${jin.id}/equipment-groups`, f.purchase, { assembly_id: f.assemblyId, quantity_received: 3 }));
    const ex = ok(await api('post', `/equipment-groups/${g.id}/expand`, f.purchase, { location_id: f.custodyLocationId, custodian_id: f.purchase }));
    s.q = [];
    for (const u of ex.units) {
      ok(await api('post', `/equipment-units/${u.id}/photos`, f.purchase, { file_uri: `s3://it/rs-${u.id}.jpg`, file_name: 'u.jpg' }));
      const job = ok(await api('post', `/equipment-units/${u.id}/verify`, f.purchase)).job;
      s.q.push(ok(await api('post', `/jobs/${job.id}/quotes`, f.purchase, { quote_type: 'ITEM', lines: LINES, tax_total: 2160, valid_until: '2027-06-30' })));
    }
  });
  afterAll(async () => {
    await c?.query(`UPDATE employees SET is_active=true WHERE id=$1`, [salesB]).catch(() => undefined);
    await c?.end();
  });

  it('release needs an active Sales person of this company', async () => {
    fails(await api('post', `/quotes/${s.q[0].id}/release-to-sales`, f.purchase, {}), 400);
    fails(await api('post', `/quotes/${s.q[0].id}/release-to-sales`, f.purchase, { assigned_sales_id: f.engineer }), 400, /active SALES employee/);
  });

  it('released quote -> the assigned Sales user sees it in To send + dashboard counts, gets a bell alert, badge goes up', async () => {
    const before = { tab: await toSendTab(f.sales), list: await toSend(f.sales), tabC: await toSendTab(salesC) };
    ok(await api('post', `/quotes/${s.q[0].id}/release-to-sales`, f.purchase, { assigned_sales_id: f.sales }));

    const list = await toSend(f.sales);
    const row = list.rows.find((r) => r.quote_id === s.q[0].id);
    expect(row).toMatchObject({ sales_stage: 'TO_SEND', assigned_sales_id: f.sales, assignee_active: true });
    expect(row.assigned_sales_name).toBeTruthy();
    // the dashboard reads the same endpoint: its "To send" count is counts_by_stage.TO_SEND
    expect(list.counts_by_stage.TO_SEND).toBe(before.list.counts_by_stage.TO_SEND + 1);

    const alert = (await bell(f.sales)).find((n) => n.notif_type === 'QUOTE_TO_SEND' && n.entity_id === s.q[0].id);
    expect(alert).toMatchObject({ title: 'Repair quote ready to send', link: `/s/quotes/${s.q[0].id}`, read_at: null });

    const tab = await toSendTab(f.sales);
    expect(tab.pending).toBe(before.tab.pending + 1);
    expect(tab.fresh).toBe(before.tab.fresh + 1);
    expect(tab.unread).toBeGreaterThanOrEqual(before.tab.unread + 1);

    // another active Sales user sees none of it
    expect((await toSend(salesC)).rows.some((r) => r.quote_id === s.q[0].id)).toBe(false);
    expect((await toSendTab(salesC)).pending).toBe(before.tabC.pending);
    expect((await bell(salesC)).some((n) => n.entity_id === s.q[0].id)).toBe(false);

    // opening the tab clears the badge's "fresh"; sending drops "pending"
    ok(await api('post', '/notifications/nav-seen', f.sales, { nav_key: '/s/to-send' }));
    expect((await toSendTab(f.sales)).fresh).toBe(0);
    ok(await api('post', `/quotes/${s.q[0].id}/send`, f.sales));
    expect((await toSendTab(f.sales)).pending).toBe(tab.pending - 1);
  });

  it('safety net: an assignee who is no longer active -> every Sales user sees the quote and one takes it over', async () => {
    ok(await api('post', `/quotes/${s.q[1].id}/release-to-sales`, f.purchase, { assigned_sales_id: salesB }));
    expect((await toSend(f.sales)).rows.some((r) => r.quote_id === s.q[1].id)).toBe(false);
    const tabBefore = await toSendTab(f.sales);
    fails(await api('post', `/quotes/${s.q[1].id}/take-over`, f.sales), 403, /still active/);

    await c.query(`UPDATE employees SET is_active=false WHERE id=$1`, [salesB]);
    for (const who of [f.sales, salesC]) {
      const row = (await toSend(who)).rows.find((r) => r.quote_id === s.q[1].id);
      expect(row).toMatchObject({ assigned_sales_id: salesB, assignee_active: false });
    }
    expect((await toSendTab(f.sales)).pending).toBe(tabBefore.pending + 1);
    fails(await api('post', `/quotes/${s.q[1].id}/send`, f.sales), 403);
    fails(await api('post', `/quotes/${s.q[1].id}/take-over`, f.purchase), 403);

    ok(await api('post', `/quotes/${s.q[1].id}/take-over`, f.sales));
    const audit = (await c.query(
      `SELECT actor_id, before_state, after_state FROM activity_audit_log WHERE action='BR04_QUOTE_SALES_TAKEN_OVER'
        AND after_state->>'quote_revision_id' = $1`, [s.q[1].revision.id])).rows;
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ actor_id: f.sales, before_state: { assigned_sales_id: salesB }, after_state: { assigned_sales_id: f.sales } });
    // now it is f.sales's: gone from salesC's list, a second take-over is refused, send works
    expect((await toSend(salesC)).rows.some((r) => r.quote_id === s.q[1].id)).toBe(false);
    fails(await api('post', `/quotes/${s.q[1].id}/take-over`, salesC), 403, /still active/);
    fails(await api('post', `/quotes/${s.q[1].id}/take-over`, f.sales), 400, /already yours/);
    ok(await api('post', `/quotes/${s.q[1].id}/send`, f.sales));
  });

  it('a draft (never released) quote cannot be taken over', async () => {
    fails(await api('post', `/quotes/${s.q[2].id}/take-over`, f.sales), 400, /released to Sales/);
  });

  it('product quote issued by Purchase -> bell alert for the enquiry\'s Sales owner only', async () => {
    const item = await createItem(f.purchase, true, 'rel-sales');
    const enq = ok(await api('post', '/sales-enquiries', f.sales, {
      customer_id: f.customerId, enquiry_channel: 'EMAIL', enquiry_details: 'release-to-sales suite',
      source_evidence_uri: `s3://it/enq-rs-${RUN}.eml`,
      lines: [{ product_description: 'Relay', item_id: item, requested_qty: 1, uom: 'NOS', desired_condition: 'NEW' }],
    }));
    const validity = new Date(Date.now() + 30 * 864e5).toISOString().slice(0, 10);
    const quote = ok(await api('post', '/sales-quotes', f.purchase, { enquiry_id: enq.id, validity_until: validity,
      payment_terms: '30 days', delivery_terms: 'Ex-works', warranty_terms: '3 months', tax_terms: 'GST extra' }));
    const rev = quote.revisions[0];
    ok(await api('post', `/sales-quote-revisions/${rev.id}/lines`, f.purchase, { item_id: item, product_condition: 'NEW', qty: 1,
      unit_price_paise: 50000, list_unit_price_paise: 50000, manufacturer: 'IT', part_number: 'RS-1' }));
    ok(await api('post', `/sales-quote-revisions/${rev.id}/issue`, f.purchase));

    const alert = (await bell(f.sales)).find((n) => n.notif_type === 'QUOTE_TO_SEND' && n.entity_id === quote.id);
    expect(alert).toMatchObject({ title: 'Product quote ready to send', link: `/s/product-quotes/${quote.id}` });
    expect((await bell(salesC)).some((n) => n.entity_id === quote.id)).toBe(false);
  });
});
