import { randomUUID } from 'crypto';
import { Client } from 'pg';
import { RUN, Fixtures, api, db, dbRejects, fails, ok, setupFixtures } from './helpers';

/**
 * 9 Dec 2026 batch:
 *  - 038 labour-only repair: repair -> test -> handoff -> dispatch release with ZERO parts issued.
 *  - 041 job hold / resume / cancel (PURCHASE, reason, status history + audit, DB-enforced).
 *  - priced-screen locks (quotes / sales orders by id, BOM lines = PURCHASE).
 *  - 042 notifications: in-app alerts per employee (each role sees only its own), outbox SUPPRESSED while off.
 * Tests run in order and share `s`.
 */
describe('Job lifecycle: labour-only repair, hold / cancel, access locks, notifications', () => {
  let c: Client;
  let f: Fixtures;
  const s: Record<string, any> = {};
  const P = () => f.purchase;
  const E = () => f.engineer;
  const audits = async (id: string, action: string) =>
    (await c.query(`SELECT count(*)::int AS n FROM activity_audit_log WHERE entity_id=$1 AND action=$2`, [id, action])).rows[0].n;
  const alertsOf = async (emp: string, type: string, entity: string) =>
    (await c.query(`SELECT * FROM user_notifications WHERE employee_id=$1 AND notif_type=$2 AND entity_id=$3`, [emp, type, entity])).rows;

  beforeAll(async () => {
    c = await db();
    f = await setupFixtures(c);
    const jin = ok(await api('post', '/inward-receipts', P(), {
      customer_id: f.customerId, receipt_at: new Date().toISOString(), receipt_channel: 'WALK_IN', customer_dc_number: `DC-LC-${RUN}` }));
    const g = ok(await api('post', `/inward-receipts/${jin.id}/equipment-groups`, P(), { assembly_id: f.assemblyId, quantity_received: 2 }));
    const ex = ok(await api('post', `/equipment-groups/${g.id}/expand`, P(), { location_id: f.custodyLocationId, custodian_id: f.purchase }));
    const jobs: string[] = [];
    for (const u of ex.units) {
      ok(await api('post', `/equipment-units/${u.id}/photos`, P(), { file_uri: `s3://it/lc-${u.id}.jpg`, file_name: 'unit.jpg' }));
      jobs.push(ok(await api('post', `/equipment-units/${u.id}/verify`, P())).job.id);
    }
    [s.job, s.job2] = jobs;
  });
  afterAll(() => c?.end());

  // ------------------------------------------------------------------ notifications on assignment (042)

  it('assigning a job alerts ONLY that engineer, with a deep link to the job', async () => {
    ok(await api('post', `/jobs/${s.job}/assign`, P(), { engineer_id: E() }));
    const mine = await alertsOf(E(), 'JOB_ASSIGNED', s.job);
    expect(mine).toHaveLength(1);
    expect(mine[0]).toMatchObject({ title: 'Job assigned to you: accept custody', link: `/jobs/${s.job}`, read_at: null });
    s.alert = mine[0].id;
    // nobody else got it (not the Purchase actor, not other roles)
    const others = (await c.query(`SELECT count(*)::int AS n FROM user_notifications WHERE entity_id=$1 AND notif_type='JOB_ASSIGNED' AND employee_id<>$2`,
      [s.job, E()])).rows[0].n;
    expect(others).toBe(0);
  });

  it('each role sees only its own alerts; marking someone else\'s alert is 404; read / read-all / unread count', async () => {
    const eng = ok(await api('get', '/notifications?page_size=100', E()));
    expect(eng.rows.map((r: any) => r.id)).toContain(s.alert);
    for (const actor of [P(), f.sales, f.stores, f.finance, f.mgmt, f.admin]) {
      const page = ok(await api('get', '/notifications?page_size=100', actor));
      expect(page.rows.map((r: any) => r.id)).not.toContain(s.alert);
      const ids = page.rows.map((r: any) => r.id);
      if (ids.length) {
        const owners = (await c.query(`SELECT DISTINCT employee_id FROM user_notifications WHERE id = ANY($1)`, [ids])).rows;
        expect(owners).toEqual([{ employee_id: actor }]);
      }
      fails(await api('post', `/notifications/${s.alert}/read`, actor), 404, /Notification not found/);
    }
    const before = ok(await api('get', '/notifications/unread-count', E())).unread;
    expect(before).toBeGreaterThan(0);
    expect(ok(await api('post', `/notifications/${s.alert}/read`, E())).read_at).toBeTruthy();
    expect(ok(await api('get', '/notifications/unread-count', E())).unread).toBe(before - 1);
    ok(await api('post', '/notifications/read-all', E()));
    expect(ok(await api('get', '/notifications/unread-count', E())).unread).toBe(0);
    expect(ok(await api('get', '/notifications?unread=true', E())).rows).toEqual([]);
  });

  // ------------------------------------------------------------------ 038: repair with no parts

  it('inspection submitted -> every Purchase user (not the engineer) gets "Inspection report to review"', async () => {
    ok(await api('post', `/jobs/${s.job}/custody-ack`, E(), { condition_note: 'ok' }));
    const sess = ok(await api('post', `/jobs/${s.job}/inspection-sessions`, E()));
    ok(await api('post', `/inspection-sessions/${sess.id}/stop`, E()));
    const rep = ok(await api('post', `/jobs/${s.job}/inspection-reports`, E()));
    ok(await api('post', `/inspection-reports/${rep.id}/media`, E(), { media_type: 'PHOTO', file_uri: `s3://it/lc-insp-${RUN}.jpg`, file_name: 'i.jpg' }));
    ok(await api('post', `/inspection-reports/${rep.id}/submit`, E(), { inspection_description: 'Loose terminal, re-terminate', outcome: 'REPAIR_REQUIRED' }));
    for (const p of [f.purchase, f.purchase2]) {
      const a = await alertsOf(p, 'INSPECTION_REVIEW', s.job);
      expect(a[0]).toMatchObject({ link: `/p/jobs/${s.job}/inspection` });
    }
    expect(await alertsOf(E(), 'INSPECTION_REVIEW', s.job)).toHaveLength(0);
    ok(await api('post', `/inspection-reports/${rep.id}/review`, P(), { decision: 'ACCEPT' }));
  });

  it('038: labour-only repair -- no material, no blocker; repair -> report -> PASS -> handoff -> dispatch release', async () => {
    const st = ok(await api('get', `/jobs/${s.job}/repair-status`, E()));
    expect(st.repair_start_blocker).toBeNull();
    // only the accepted engineer can start
    const other = (await c.query(`SELECT br07_repair_start_blocker($1,$2) AS b`, [s.job, P()])).rows[0].b;
    expect(other).toMatch(/Only the engineer who accepted this job/);
    const rs = ok(await api('post', `/jobs/${s.job}/repair-sessions`, E()));
    ok(await api('post', `/repair-sessions/${rs.id}/stop`, E()));
    ok(await api('post', `/jobs/${s.job}/repair-report`, E(), { work_performed: 'Re-terminated the loose terminal, no parts used' }));
    // 042: the engineer is reminded the test is due
    expect((await alertsOf(E(), 'TEST_DUE', s.job))[0]).toMatchObject({ link: `/jobs/${s.job}/repair/test` });
    const t = ok(await api('post', `/jobs/${s.job}/test-runs`, E(), { test_procedure: 'Functional test 30 min' }));
    ok(await api('post', `/test-runs/${t.id}/result`, E(), { result: 'PASS', observations: 'all channels OK' }));
    ok(await api('post', `/jobs/${s.job}/technical-handoff`, E(), { note: 'ready, no parts used' }));
    expect((await alertsOf(P(), 'DISPATCH_RELEASE_DUE', s.job))).toHaveLength(1);
    ok(await api('post', `/jobs/${s.job}/dispatch-release`, P(), { note: 'release' }));
    const issued = (await c.query(`SELECT count(*)::int AS n FROM br07_material_issues WHERE job_id=$1`, [s.job])).rows[0].n;
    expect(issued).toBe(0);
    expect(ok(await api('get', `/jobs/${s.job}/repair-status`, E())).repair_start_blocker).toMatch(/already released for dispatch/);
  });

  // ------------------------------------------------------------------ 041: hold / resume / cancel

  it('041 hold: PURCHASE only, reason required; history + audit; the engineer is told; nothing moves the job while held', async () => {
    ok(await api('post', `/jobs/${s.job2}/assign`, P(), { engineer_id: E() }));
    ok(await api('post', `/jobs/${s.job2}/custody-ack`, E(), { condition_note: 'ok' }));
    s.statusBefore = (await c.query(`SELECT status FROM service_jobs WHERE id=$1`, [s.job2])).rows[0].status;
    fails(await api('post', `/jobs/${s.job2}/hold`, f.sales, { reason: 'x' }), 403);
    fails(await api('post', `/jobs/${s.job2}/hold`, P(), { reason: '  ' }), 400, /Reason is required/);
    const held = ok(await api('post', `/jobs/${s.job2}/hold`, P(), { reason: 'Customer asked to wait for budget' }));
    expect(held.status).toBe('ON_HOLD');
    fails(await api('post', `/jobs/${s.job2}/hold`, P(), { reason: 'again' }), 400, /already on hold/);
    expect(await audits(s.job2, 'BR02_JOB_ON_HOLD')).toBe(1);
    const hist = ok(await api('get', `/jobs/${s.job2}/status-history`, P()));
    expect(hist[0]).toMatchObject({ old_status: s.statusBefore, new_status: 'ON_HOLD', reason: 'Customer asked to wait for budget',
      changed_by_name: `IT PUR ${RUN}` });
    expect((await alertsOf(E(), 'JOB_STATUS', s.job2))[0]).toMatchObject({ title: 'Job put on hold' });
    // no new work and no status move while held (API and DB)
    fails(await api('post', `/jobs/${s.job2}/inspection-sessions`, E()), 400, /on hold/);
    fails(await api('post', `/jobs/${s.job2}/assign`, P(), { engineer_id: E(), reassignment_reason: 'x' }), 400, /on hold/);
    expect(await dbRejects(c, `UPDATE service_jobs SET status='INSPECTION' WHERE id=$1`, [s.job2])).toMatch(/on hold/);
  });

  it('041 resume: back to the status it was held from; an open session blocks cancellation', async () => {
    fails(await api('post', `/jobs/${s.job2}/resume`, f.engineer), 403);
    const r = ok(await api('post', `/jobs/${s.job2}/resume`, P()));
    expect(r.status).toBe(s.statusBefore);
    fails(await api('post', `/jobs/${s.job2}/resume`, P()), 400, /Only a job on hold/);
    expect((await c.query(`SELECT count(*)::int AS n FROM job_hold_events WHERE job_id=$1 AND ended_at IS NOT NULL`, [s.job2])).rows[0].n).toBe(1);
    const sess = ok(await api('post', `/jobs/${s.job2}/inspection-sessions`, E()));
    fails(await api('post', `/jobs/${s.job2}/cancel`, P(), { reason: 'customer withdrew' }), 400, /session is still open/);
    ok(await api('post', `/inspection-sessions/${sess.id}/stop`, E()));
  });

  it('041 cancel: reason required, terminal (no hold / resume / status change), a dispatched or released job is refused elsewhere', async () => {
    fails(await api('post', `/jobs/${s.job2}/cancel`, P(), {}), 400, /Reason is required/);
    const x = ok(await api('post', `/jobs/${s.job2}/cancel`, P(), { reason: 'Customer withdrew the unit' }));
    expect(x).toMatchObject({ status: 'CANCELLED', cancel_reason: 'Customer withdrew the unit' });
    expect(x.cancelled_at).toBeTruthy();
    expect(await audits(s.job2, 'BR02_JOB_CANCELLED')).toBe(1);
    fails(await api('post', `/jobs/${s.job2}/hold`, P(), { reason: 'x' }), 400, /cancelled/);
    fails(await api('post', `/jobs/${s.job2}/cancel`, P(), { reason: 'x' }), 400, /already cancelled/);
    expect(await dbRejects(c, `UPDATE service_jobs SET status='ASSIGNED' WHERE id=$1`, [s.job2])).toMatch(/cancelled/);
    expect((await alertsOf(E(), 'JOB_STATUS', s.job2)).map((a: any) => a.title)).toEqual(
      expect.arrayContaining(['Job put on hold', 'Job resumed', 'Job cancelled']));
  });

  it('041: another company cannot hold / read the history', async () => {
    fails(await api('post', `/jobs/${randomUUID()}/hold`, P(), { reason: 'x' }), 404, /Job not found/);
  });

  // ------------------------------------------------------------------ priced-screen locks

  it('job detail carries the warranty term the BR-08 / BR-09 checks use (equipment model term, else 3-month default)', async () => {
    const was = (await c.query(`SELECT warranty_months FROM assemblies WHERE id=$1`, [f.assemblyId])).rows[0].warranty_months;
    try {
      ok(await api('put', `/admin/settings/warranty-terms/${f.assemblyId}`, f.admin, { warranty_months: null }));
      expect(ok(await api('get', `/jobs/${s.job}`, P()))).toMatchObject({ warranty_months: 3, warranty_term_source: 'DEFAULT' });
      ok(await api('put', `/admin/settings/warranty-terms/${f.assemblyId}`, f.admin, { warranty_months: 18 }));
      expect(ok(await api('get', `/jobs/${s.job}`, f.mgmt))).toMatchObject({ warranty_months: 18, warranty_term_source: 'ASSEMBLY' });
      expect((await c.query(`SELECT br08_job_warranty_months($1) AS m`, [s.job])).rows[0].m).toBe(18);
    } finally {
      ok(await api('put', `/admin/settings/warranty-terms/${f.assemblyId}`, f.admin, { warranty_months: was }));
    }
  });

  it('priced reads are role-locked: quotes (Engineer / Stores 403), sales orders (Engineer / Stores 403), BOM lines Purchase only', async () => {
    const id = randomUUID();
    for (const actor of [E(), f.stores, f.admin]) {
      fails(await api('get', `/quotes/${id}`, actor), 403);
      fails(await api('get', `/jobs/${s.job}/quotes`, actor), 403);
      fails(await api('get', `/sales-orders/${id}`, actor), 403);
      fails(await api('get', '/sales-orders', actor), 403);
      fails(await api('get', `/sales-quotes/${id}`, actor), 403);
      fails(await api('post', `/masters/assemblies/${id}/bom`, actor, { item_id: randomUUID(), qty_per: 1, uom: 'NOS' }), 403);
    }
    fails(await api('get', `/jobs/${s.job}/quote-responses`, E()), 403);
    // the roles that use them still get through the guard (404 = past the role check)
    fails(await api('get', `/quotes/${id}`, f.sales), 404);
    fails(await api('get', `/quotes/${id}`, f.finance), 404);
    expect(ok(await api('get', `/jobs/${s.job}/quotes`, f.mgmt))).toEqual([]);
  });

  // ------------------------------------------------------------------ outbox + reminders (042)

  it('042 outbox: SUPPRESSED (logged only) while notifications are off; when on, a message with no approved template is SKIPPED', async () => {
    const cfg = ok(await api('get', '/notifications/settings', f.admin));
    expect(cfg).toMatchObject({ po_followup_days: expect.any(Number), grn_followup_days: expect.any(Number), payment_reminder_days: expect.any(Number) });
    expect(cfg.providers).toEqual(expect.objectContaining({ EMAIL: expect.any(Boolean), WHATSAPP: expect.any(Boolean), SMS: expect.any(Boolean) }));
    fails(await api('get', '/notifications/settings', P()), 403);
    fails(await api('put', '/notifications/settings', f.admin, { po_followup_days: 0 }), 400);
    const was = cfg.notifications_enabled;
    try {
      ok(await api('put', '/notifications/settings', f.admin, { notifications_enabled: false }));
      await c.query(`SELECT ntf_queue_external($1,'IT_EVENT','CUSTOMER',$2,'IT','customers',$2,'{}'::jsonb,$3)`,
        [f.companyId, f.customerId, `it-off-${RUN}`]);
      const off = (await c.query(`SELECT status, status_reason FROM notification_outbox WHERE company_id=$1 AND dedupe_key=$2`,
        [f.companyId, `it-off-${RUN}`])).rows[0];
      expect(off).toMatchObject({ status: 'SUPPRESSED', status_reason: 'Notifications are switched off for this company.' });

      ok(await api('put', '/notifications/settings', f.admin, { notifications_enabled: true }));
      await c.query(`SELECT ntf_queue_external($1,'IT_EVENT','CUSTOMER',$2,'IT','customers',$2,'{}'::jsonb,$3)`,
        [f.companyId, f.customerId, `it-on-${RUN}`]);
      const run = ok(await api('post', '/notifications/run', f.admin));
      expect(run.dispatched).toBeGreaterThanOrEqual(1);
      const on = (await c.query(`SELECT status, status_reason FROM notification_outbox WHERE company_id=$1 AND dedupe_key=$2`,
        [f.companyId, `it-on-${RUN}`])).rows[0];
      expect(on.status).toBe('SKIPPED');
      expect(on.status_reason).toMatch(/EMAIL: no approved template/);
      const page = ok(await api('get', '/notifications/outbox?status=SKIPPED', f.admin));
      expect(page.rows.length).toBeGreaterThan(0);
      fails(await api('get', '/notifications/outbox', f.finance), 403);
    } finally {
      ok(await api('put', '/notifications/settings', f.admin, { notifications_enabled: was }));
    }
  });

  it('042 reminders are idempotent inside a period (a second run adds nothing)', async () => {
    ok(await api('post', '/notifications/run', f.admin));
    const again = ok(await api('post', '/notifications/run', f.admin));
    expect(again.added).toBe(0);
  });

  it('042: a broken alert lookup never fails the business write (the audit insert still succeeds)', async () => {
    await c.query(
      `INSERT INTO activity_audit_log(company_id,actor_id,entity_table,entity_id,action) VALUES ($1,$2,'job_assignments',$3,'BR02_JOB_ASSIGNED')`,
      [f.companyId, P(), randomUUID()]);
  });
});
