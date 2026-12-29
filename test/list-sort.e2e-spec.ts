import { Client } from 'pg';
import { Fixtures, RUN, api, db, fails, ok, setupFixtures } from './helpers';

/**
 * List sort (30 Dec 2026): `sort` is applied in SQL BEFORE LIMIT / OFFSET, so the order holds ACROSS pages; default = newest
 * first (last activity); priority sorts only where the rows have a priority (CRITICAL > URGENT > NORMAL, then newest, then id);
 * a priority sort on a list without priority is a 400. Representative paginated lists: GET /inward-receipts (priority) and
 * GET /jobs (last activity incl. audit rows; priority column, all NORMAL here -> the tie-break decides), plus GET /rfqs for the
 * no-priority refusal. Scoped by this run's fixture customer (search), walked 2 rows per page.
 */
describe('List sort: server-side, across pages', () => {
  let c: Client;
  let f: Fixtures;
  const PRIOS = ['NORMAL', 'CRITICAL', 'URGENT', 'NORMAL', 'CRITICAL'] as const;
  const receipts: { id: string; priority: string }[] = []; // creation order = activity order (oldest first)
  const jobs: string[] = [];

  beforeAll(async () => {
    c = await db();
    f = await setupFixtures(c);
    for (const [i, priority] of PRIOS.entries()) {
      const jin = ok(await api('post', '/inward-receipts', f.purchase, {
        customer_id: f.customerId, receipt_at: new Date().toISOString(), receipt_channel: 'WALK_IN', customer_dc_number: `DC-SORT-${RUN}-${i}`,
        priority, ...(priority === 'NORMAL' ? {} : { priority_reason: 'list sort test' }),
      }));
      receipts.push({ id: jin.id, priority });
      const g = ok(await api('post', `/inward-receipts/${jin.id}/equipment-groups`, f.purchase, { assembly_id: f.assemblyId, quantity_received: 1 }));
      const ex = ok(await api('post', `/equipment-groups/${g.id}/expand`, f.purchase, { location_id: f.custodyLocationId, custodian_id: f.purchase }));
      const unit = ex.units[0].id;
      ok(await api('post', `/equipment-units/${unit}/photos`, f.purchase, { file_uri: `s3://it/sort-${unit}.jpg`, file_name: 'unit.jpg' }));
      jobs.push(ok(await api('post', `/equipment-units/${unit}/verify`, f.purchase)).job.id);
    }
  }, 180_000);
  afterAll(async () => { await c.end(); });

  /** every page of size 2 for `path` (search = this run's customer), ids in page order; asserts paging bookkeeping */
  const walk = async (path: string, sort?: string): Promise<string[]> => {
    const ids: string[] = [];
    for (let page = 1; page <= 10; page++) {
      const r = ok(await api('get', `${path}?search=${encodeURIComponent(`IT Customer ${RUN}`)}&page_size=2&page=${page}${sort ? `&sort=${sort}` : ''}`, f.purchase));
      expect(r.total).toBe(5);
      ids.push(...r.rows.map((x: { id: string }) => x.id));
      if (r.rows.length < 2) break;
    }
    expect(ids).toHaveLength(5);
    expect(new Set(ids).size).toBe(5); // no row repeated or skipped at a page boundary
    return ids;
  };

  const RANK: Record<string, number> = { CRITICAL: 3, URGENT: 2, NORMAL: 1 };

  it('inward receipts: default = newest first; newest / oldest / priority hold across page boundaries', async () => {
    const newest = [...receipts].reverse().map((r) => r.id);
    expect(await walk('/inward-receipts')).toEqual(newest); // default
    expect(await walk('/inward-receipts', 'updated_desc')).toEqual(newest);
    expect(await walk('/inward-receipts', 'updated_asc')).toEqual(receipts.map((r) => r.id));
    // priority high -> low, newest first inside a priority
    const byPrioDesc = [...receipts].reverse().sort((a, b) => RANK[b.priority] - RANK[a.priority]).map((r) => r.id);
    expect(await walk('/inward-receipts', 'priority_desc')).toEqual(byPrioDesc);
    const byPrioAsc = [...receipts].reverse().sort((a, b) => RANK[a.priority] - RANK[b.priority]).map((r) => r.id);
    expect(await walk('/inward-receipts', 'priority_asc')).toEqual(byPrioAsc);
  });

  it('jobs: default newest first by last activity; activity on an older job moves it to the top', async () => {
    expect(await walk('/jobs')).toEqual([...jobs].reverse());
    expect(await walk('/jobs', 'updated_asc')).toEqual(jobs);
    // all NORMAL: a priority sort falls back to newest, then id (deterministic)
    expect(await walk('/jobs', 'priority_desc')).toEqual([...jobs].reverse());
    // assigning the OLDEST job is activity: it becomes the newest
    ok(await api('post', `/jobs/${jobs[0]}/assign`, f.purchase, { engineer_id: f.engineer }));
    const after = await walk('/jobs');
    expect(after[0]).toBe(jobs[0]);
    expect(after.slice(1)).toEqual([...jobs.slice(1)].reverse());
    const row = ok(await api('get', `/jobs?search=${encodeURIComponent(`IT Customer ${RUN}`)}&page_size=1`, f.purchase)).rows[0];
    expect(row.id).toBe(jobs[0]);
    expect(row.last_activity_at).toBeTruthy();
    expect(Object.keys(row).some((k) => k.startsWith('__sort'))).toBe(false); // helper columns never leak
  });

  it('a priority sort on a list without priority is refused; an unknown sort is refused', async () => {
    fails(await api('get', '/rfqs?sort=priority_desc', f.purchase), 400, /no priority/);
    fails(await api('get', '/jobs?sort=name_asc', f.purchase), 400, /Sort must be one of/);
    ok(await api('get', '/rfqs?sort=updated_asc', f.purchase));
  });
});
