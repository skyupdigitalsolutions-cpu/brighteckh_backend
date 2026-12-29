import { Client } from 'pg';
import { api, db, Fixtures, fails, ok, RUN, setupFixtures } from './helpers';

/**
 * Nav tab count badges (client feedback P4, 14 Dec 2026, migration 047).
 * GET /notifications/nav-counts: each role gets ONLY its own tabs; `pending` = work waiting now (live), `fresh` = what
 * started waiting after the caller last opened the tab. POST /notifications/nav-seen clears `fresh`; handling the item
 * drops `pending`. Staging is shared, so assertions use deltas on this run's own records.
 */
describe('Nav tab badges (047)', () => {
  let c: Client;
  let f: Fixtures;
  const tab = (r: { tabs: { key: string; pending: number; fresh: number }[] }, key: string) => {
    const t = r.tabs.find((x) => x.key === key);
    if (!t) throw new Error(`no tab ${key} in ${JSON.stringify(r.tabs.map((x) => x.key))}`);
    return t;
  };
  const counts = async (who: string) => ok(await api('get', '/notifications/nav-counts', who));

  beforeAll(async () => { c = await db(); f = await setupFixtures(c); });
  afterAll(() => c?.end());

  it('each role sees only its own tabs', async () => {
    const keys = async (who: string) => (await counts(who)).tabs.map((t: { key: string }) => t.key).sort();
    expect(await keys(f.purchase)).toEqual(['/p/dispatch', '/p/inward', '/p/jobs', '/p/orders', '/p/outsourced', '/p/quotes', '/p/requests', '/p/returns',
      '/p/returns/supplier', '/p/sourcing', '/p/stock/customers', '/p/supply/enquiries', '/p/supply/orders', '/p/supply/quotes', '/p/warranty']);
    expect(await keys(f.sales)).toEqual(['/s/customers', '/s/product-quotes', '/s/returns', '/s/to-send', '/s/warranty']);
    expect(await keys(f.stores)).toEqual(['/st/grns', '/st/receive']);
    expect(await keys(f.finance)).toEqual(['/f', '/f/advances', '/f/masters', '/f/masters/customers', '/f/receipts', '/f/repair-invoices', '/f/returns',
      '/f/supplier-ap', '/f/supplier-ap/returns', '/f/warranty', '/f/warranty/credit-requests']);
    expect(await keys(f.engineer)).toEqual(['/jobs', '/jobs/returns', '/jobs/warranty']);
    expect(await keys(f.mgmt)).toEqual(['/mg/approvals', '/mg/masters/customers']);
    // the bell and the tabs read the same per-user data
    const r = await counts(f.purchase);
    expect(r.unread).toBe(ok(await api('get', '/notifications/unread-count', f.purchase)).unread);
  });

  it('a tab can be marked seen only by a role that has it', async () => {
    fails(await api('post', '/notifications/nav-seen', f.engineer, { nav_key: '/p/inward' }), 400, /no count for your role/);
    fails(await api('post', '/notifications/nav-seen', f.sales, { nav_key: '/jobs' }), 400, /no count for your role/);
  });

  it('arrives -> counts up; opening the tab clears the badge; handling it drops the pending count', async () => {
    // Purchase opens Inward: badge cleared
    ok(await api('post', '/notifications/nav-seen', f.purchase, { nav_key: '/p/inward' }));
    const before = tab(await counts(f.purchase), '/p/inward');
    expect(before.fresh).toBe(0);

    // a new unit arrives (PENDING verification)
    const jin = ok(await api('post', '/inward-receipts', f.purchase, {
      customer_id: f.customerId, receipt_at: new Date().toISOString(), receipt_channel: 'WALK_IN', customer_dc_number: `DC-NC-${RUN}`,
    }));
    const g = ok(await api('post', `/inward-receipts/${jin.id}/equipment-groups`, f.purchase, { assembly_id: f.assemblyId, quantity_received: 1 }));
    const unit = ok(await api('post', `/equipment-groups/${g.id}/expand`, f.purchase, { location_id: f.custodyLocationId, custodian_id: f.purchase })).units[0];
    const arrived = tab(await counts(f.purchase), '/p/inward');
    expect(arrived.pending).toBeGreaterThanOrEqual(before.pending + 1);
    expect(arrived.fresh).toBeGreaterThanOrEqual(1);
    // ...only on Purchase: another role's counts are untouched by it
    expect((await counts(f.sales)).tabs.some((t: { key: string }) => t.key === '/p/inward')).toBe(false);

    // opening the tab clears the badge, pending stays
    ok(await api('post', '/notifications/nav-seen', f.purchase, { nav_key: '/p/inward' }));
    const seen = tab(await counts(f.purchase), '/p/inward');
    expect(seen.fresh).toBe(0);
    expect(seen.pending).toBe(arrived.pending);

    // verifying the unit = handled: pending drops; it becomes an unassigned job on Purchase's Jobs tab
    ok(await api('post', `/equipment-units/${unit.id}/photos`, f.purchase, { file_uri: `s3://it/nc-${RUN}.jpg`, file_name: 'nc.jpg' }));
    const jobsBefore = tab(await counts(f.purchase), '/p/jobs');
    const job = ok(await api('post', `/equipment-units/${unit.id}/verify`, f.purchase)).job;
    const done = await counts(f.purchase);
    expect(tab(done, '/p/inward').pending).toBe(seen.pending - 1);
    expect(tab(done, '/p/jobs').pending).toBe(jobsBefore.pending + 1);

    // assigning it: off Purchase's Jobs count, onto the engineer's "My jobs" badge (theirs only)
    ok(await api('post', '/notifications/nav-seen', f.engineer, { nav_key: '/jobs' }));
    expect(tab(await counts(f.engineer), '/jobs').fresh).toBe(0);
    ok(await api('post', `/jobs/${job.id}/assign`, f.purchase, { engineer_id: f.engineer }));
    expect(tab(await counts(f.purchase), '/p/jobs').pending).toBe(jobsBefore.pending);
    const eng = tab(await counts(f.engineer), '/jobs');
    expect(eng.fresh).toBe(1);
    expect(eng.pending).toBe(1);
    // the engineer accepts custody: handled
    ok(await api('post', `/jobs/${job.id}/custody-ack`, f.engineer, {}));
    expect(tab(await counts(f.engineer), '/jobs')).toMatchObject({ pending: 0, fresh: 0 });
  });
});
