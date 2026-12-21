import { Client } from 'pg';
import { api, db, fails, Fixtures, ok, RUN, setupFixtures, uniqueMobile } from './helpers';

/**
 * 052: Purchase sends a repair job to an external vendor (service subcontractor) when in-house workload is exceeded:
 * plan -> ship on a job-work challan (BR-08 DC series, job OUTSOURCED) -> in progress -> received back (job back to its previous
 * status) -> the engineer reports + tests -> dispatch release (normal flow). External cost = vendor invoice amount, else the agreed
 * cost, and it is in the job cost / margin. Alerts + Purchase sub-tab badge + engineer badge; Management reads without money.
 */
type Nav = { tabs: { key: string; parent: string; pending: number; fresh: number }[]; groups: { key: string; pending: number }[] };

describe('052 outsourcing: send a job to an external vendor and back into the normal flow', () => {
  let c: Client;
  let f: Fixtures;
  let customer: string;
  const s: Record<string, any> = {};
  const nav = async (who: string) => ok<Nav>(await api('get', '/notifications/nav-counts', who));
  const leaf = (n: Nav, key: string) => n.tabs.find((t) => t.key === key) ?? { key, parent: '', pending: 0, fresh: 0 };
  const group = (n: Nav, key: string) => n.groups.find((g) => g.key === key) ?? { key, pending: 0 };
  const alert = async (who: string, type: string, entity: string) =>
    ok<{ rows: any[] }>(await api('get', '/notifications?page_size=100', who)).rows.find((n) => n.notif_type === type && n.entity_id === entity);
  const jobStatus = async () => (await c.query(`SELECT status FROM service_jobs WHERE id=$1`, [s.job.id])).rows[0].status;
  const audits = async (action: string) =>
    (await c.query(`SELECT * FROM activity_audit_log WHERE entity_table='br02_job_outsourcings' AND entity_id=$1 AND action=$2`, [s.o.id, action])).rows;

  beforeAll(async () => {
    c = await db();
    f = await setupFixtures(c);
    customer = (await c.query(`SELECT customer_name FROM customers WHERE id=$1`, [f.customerId])).rows[0].customer_name;

    // a job with an engineer who has taken custody
    const jin = ok(await api('post', '/inward-receipts', f.purchase, {
      customer_id: f.customerId, receipt_at: new Date().toISOString(), receipt_channel: 'WALK_IN', customer_dc_number: `DC-OS-${RUN}`,
    }));
    const g = ok(await api('post', `/inward-receipts/${jin.id}/equipment-groups`, f.purchase, { assembly_id: f.assemblyId, quantity_received: 1 }));
    const unit = ok(await api('post', `/equipment-groups/${g.id}/expand`, f.purchase, { location_id: f.custodyLocationId, custodian_id: f.purchase })).units[0].id;
    ok(await api('post', `/equipment-units/${unit}/photos`, f.purchase, { file_uri: `s3://it/os-${unit}.jpg`, file_name: 'unit.jpg' }));
    s.job = ok(await api('post', `/equipment-units/${unit}/verify`, f.purchase)).job;
    ok(await api('post', `/jobs/${s.job.id}/assign`, f.purchase, { engineer_id: f.engineer }));
    ok(await api('post', `/jobs/${s.job.id}/custody-ack`, f.engineer, {}));
    s.before = await jobStatus();

    // two suppliers: a plain one and a service subcontractor (flag set by Purchase, audited)
    const mk = async (tag: string, sub: boolean) => ok(await api('post', '/suppliers', f.purchase, {
      legal_name: `IT Outsource ${tag} ${RUN}`, mobile: uniqueMobile(`os${tag}`), duplicate_review_note: 'IT outsourcing',
      confirm_not_duplicate: true, address: 'Peenya, Bengaluru', is_service_subcontractor: sub,
    }));
    s.plain = await mk('P', false);
    s.vendor = await mk('V', false);
    fails(await api('post', `/suppliers/${s.vendor.id}/service-subcontractor`, f.sales, { is_service_subcontractor: true }), 403);
    expect(ok(await api('post', `/suppliers/${s.vendor.id}/service-subcontractor`, f.purchase, { is_service_subcontractor: true }))
      .is_service_subcontractor).toBe(true);
    expect((await c.query(`SELECT count(*)::int n FROM activity_audit_log WHERE entity_id=$1 AND action='MDM_SUPPLIER_SUBCONTRACTOR_SET'`,
      [s.vendor.id])).rows[0].n).toBe(1);
    const subs = ok(await api('get', `/suppliers?service_subcontractor=true&search=${encodeURIComponent(`IT Outsource`)}&page_size=100`, f.purchase));
    expect(subs.rows.some((r: any) => r.id === s.vendor.id)).toBe(true);
    expect(subs.rows.some((r: any) => r.id === s.plain.id)).toBe(false);

    s.today = (await c.query(`SELECT to_char(br08_local_today($1),'YYYY-MM-DD') AS d`, [f.companyId])).rows[0].d;
    s.due = (await c.query(`SELECT to_char(br08_local_today($1)+10,'YYYY-MM-DD') AS d`, [f.companyId])).rows[0].d;
  });
  afterAll(() => c?.end());

  it('plan: Purchase only, vendor must be a service subcontractor, reason / date / cost required', async () => {
    const body = { vendor_id: s.vendor.id, reason: 'In-house workload exceeded', expected_return_date: s.due, agreed_cost_paise: 450000 };
    fails(await api('post', `/jobs/${s.job.id}/outsourcing`, f.engineer, body), 403);
    fails(await api('post', `/jobs/${s.job.id}/outsourcing`, f.mgmt, body), 403);
    fails(await api('post', `/jobs/${s.job.id}/outsourcing`, f.purchase, { ...body, vendor_id: s.plain.id }), 400, /service subcontractor/);
    fails(await api('post', `/jobs/${s.job.id}/outsourcing`, f.purchase, { ...body, reason: '  ' }), 400, /Reason is required/);
    fails(await api('post', `/jobs/${s.job.id}/outsourcing`, f.purchase, { ...body, expected_return_date: '2020-01-01' }), 400, /past/);

    const before = await nav(f.purchase);
    s.o = ok(await api('post', `/jobs/${s.job.id}/outsourcing`, f.purchase, body));
    expect(s.o).toMatchObject({ status: 'PLANNED', vendor_name: `IT Outsource V ${RUN}`, agreed_cost_paise: '450000', challan_number: null });
    expect(await audits('BR02_OUTSOURCE_PLANNED')).toHaveLength(1);
    // a second live send-out for the same job is refused
    fails(await api('post', `/jobs/${s.job.id}/outsourcing`, f.purchase, body), 400, /already has an external-vendor send-out/);

    // the other Purchase user is alerted (deep link to the job's outsourcing tab); the sub-tab and the Jobs pill count it
    expect(await alert(f.purchase2, 'OUTSOURCE_TO_SHIP', s.o.id)).toMatchObject({
      link: `/p/jobs/${s.job.id}/outsourcing`, body: `${s.job.job_number} · ${customer} · IT Outsource V ${RUN}`, resolved_at: null });
    const n = await nav(f.purchase);
    expect(leaf(n, '/p/outsourced').parent).toBe('/p/outsourced');   // own top-nav pill, next to Dispatch
    expect(leaf(n, '/p/outsourced').pending).toBe(leaf(before, '/p/outsourced').pending + 1);
    expect(group(n, '/p/outsourced').pending).toBe(group(before, '/p/outsourced').pending + 1);
  });

  it('ship: job-work challan to the vendor on the DC series; job OUTSOURCED; work and hold are refused; engineer told', async () => {
    fails(await api('post', `/outsourcings/${s.o.id}/ship`, f.purchase, { carrier_name: '' }), 400, /Carrier name is required/);
    s.o = ok(await api('post', `/outsourcings/${s.o.id}/ship`, f.purchase, { carrier_name: 'Own vehicle', carrier_reference: 'KA01AB1234' }));
    expect(s.o.status).toBe('SENT');
    expect(s.o.challan_number).toMatch(/^\d+\/[A-Z]+\/NA\/\d{4}-\d{2}$/);
    expect(s.o.challan_date).toBe(s.today);
    expect(s.o.consignee_snapshot).toMatchObject({ supplier_id: s.vendor.id, address: 'Peenya, Bengaluru' });
    expect(s.o.lines_snapshot[0]).toMatchObject({ job_number: s.job.job_number, quantity: 1 });
    expect(await jobStatus()).toBe('OUTSOURCED');
    const hist = (await c.query(`SELECT old_status, new_status FROM job_status_history WHERE job_id=$1 ORDER BY changed_at DESC LIMIT 1`, [s.job.id])).rows[0];
    expect(hist).toEqual({ old_status: s.before, new_status: 'OUTSOURCED' });
    expect(await audits('BR02_OUTSOURCE_SENT')).toHaveLength(1);

    // nothing moves the job while it is at the vendor
    fails(await api('post', `/jobs/${s.job.id}/hold`, f.purchase, { reason: 'x' }), 400, /external vendor/);
    fails(await api('post', `/jobs/${s.job.id}/cancel`, f.purchase, { reason: 'x' }), 400, /external vendor/);
    fails(await api('post', `/jobs/${s.job.id}/repair-sessions`, f.engineer, {}), 400, /external vendor/);
    expect((await c.query(`SELECT 1 FROM service_jobs WHERE id=$1`, [s.job.id])).rowCount).toBe(1);
    await expect(c.query(`UPDATE service_jobs SET status='ACCEPTED' WHERE id=$1`, [s.job.id])).rejects.toThrow(/receipt back/);
    fails(await api('post', `/outsourcings/${s.o.id}/cancel`, f.purchase, { reason: 'x' }), 400, /not been shipped/);

    expect(await alert(f.engineer, 'OUTSOURCED_TO_VENDOR', s.job.id)).toMatchObject({ link: `/jobs/${s.job.id}` });
    expect((await alert(f.purchase2, 'OUTSOURCE_TO_SHIP', s.o.id)).resolved_at).not.toBeNull();
    expect(await alert(f.purchase2, 'OUTSOURCE_AT_VENDOR', s.o.id)).toMatchObject({ link: `/p/jobs/${s.job.id}/outsourcing`, resolved_at: null });

    // cost before the vendor invoice = the agreed cost
    expect(ok(await api('get', `/jobs/${s.job.id}/cost`, f.purchase))).toMatchObject({ external_vendor_cost_paise: '450000' });
  });

  it('register: Purchase sees the money, Management reads without it, others are refused', async () => {
    s.o = ok(await api('post', `/outsourcings/${s.o.id}/in-progress`, f.purchase, { note: 'Vendor diagnosed: IGBT module' }));
    expect(s.o.status).toBe('IN_PROGRESS');
    const p = ok(await api('get', `/outsourcings?search=${encodeURIComponent(s.job.job_number)}`, f.purchase));
    expect(p.money_visible).toBe(true);
    expect(p.rows[0]).toMatchObject({ id: s.o.id, status: 'IN_PROGRESS', overdue: false, agreed_cost_paise: '450000', external_cost_paise: '450000' });
    expect(p.counts_by_status.IN_PROGRESS).toBe(1);
    const m = ok(await api('get', `/outsourcings?search=${encodeURIComponent(s.job.job_number)}`, f.mgmt));
    expect(m.money_visible).toBe(false);
    expect(m.rows[0]).toMatchObject({ id: s.o.id, agreed_cost_paise: null, external_cost_paise: null, challan_number: s.o.challan_number });
    expect(ok(await api('get', `/jobs/${s.job.id}/outsourcing`, f.mgmt)).rows[0].id).toBe(s.o.id);
    fails(await api('get', `/jobs/${s.job.id}/cost`, f.mgmt), 403);
    for (const who of [f.sales, f.engineer, f.finance, f.stores]) fails(await api('get', '/outsourcings', who), 403);
    fails(await api('post', `/outsourcings/${s.o.id}/receive`, f.mgmt, { condition: 'x' }), 403);
  });

  it('receive back: job returns to its previous status, engineer badge + alert; the normal flow (report -> test -> release) works', async () => {
    const eBefore = await nav(f.engineer);
    fails(await api('post', `/outsourcings/${s.o.id}/receive`, f.purchase, { condition: ' ' }), 400, /Condition is required/);
    s.o = ok(await api('post', `/outsourcings/${s.o.id}/receive`, f.purchase, { condition: 'Repaired, vendor test report enclosed', vendor_return_reference: 'VDC-77' }));
    expect(s.o.status).toBe('RECEIVED_BACK');
    expect(await jobStatus()).toBe(s.before);
    expect(await audits('BR02_OUTSOURCE_RECEIVED')).toHaveLength(1);
    expect((await alert(f.purchase2, 'OUTSOURCE_AT_VENDOR', s.o.id)).resolved_at).not.toBeNull();

    // engineer: "test it", deep link to the job, counted on My jobs
    expect(await alert(f.engineer, 'OUTSOURCE_RETURNED', s.job.id)).toMatchObject({
      title: 'Job back from the external vendor: test it', link: `/jobs/${s.job.id}`, resolved_at: null });
    expect(leaf(await nav(f.engineer), '/jobs').pending).toBe(leaf(eBefore, '/jobs').pending + 1);
    // Purchase: record the vendor invoice
    expect(await alert(f.purchase, 'OUTSOURCE_COST_TO_RECORD', s.o.id)).toMatchObject({ link: `/p/jobs/${s.job.id}/outsourcing` });

    // normal flow: the repair report needs no in-house repair session after a vendor repair; then test, handoff, release
    ok(await api('post', `/jobs/${s.job.id}/repair-report`, f.engineer, { work_performed: 'Repaired by external vendor; reassembled and checked' }));
    const run = ok(await api('post', `/jobs/${s.job.id}/test-runs`, f.engineer, { test_procedure: 'Load test 1h' }));
    expect((await alert(f.engineer, 'OUTSOURCE_RETURNED', s.job.id)).resolved_at).not.toBeNull();
    expect(leaf(await nav(f.engineer), '/jobs').pending).toBe(leaf(eBefore, '/jobs').pending);
    ok(await api('post', `/test-runs/${run.id}/result`, f.engineer, { result: 'PASS', observations: 'ok' }));
    ok(await api('post', `/jobs/${s.job.id}/technical-handoff`, f.engineer, { note: 'ready' }));
    ok(await api('post', `/jobs/${s.job.id}/dispatch-release`, f.purchase, { note: 'release' }));
    const ready = ok(await api('get', '/dispatch/ready-jobs?page_size=100', f.purchase));
    expect(JSON.stringify(ready)).toContain(s.job.id);
  });

  it('vendor invoice: recorded once; it becomes the external cost in the job cost and the margin', async () => {
    const before = await nav(f.purchase);
    fails(await api('post', `/outsourcings/${s.o.id}/vendor-invoice`, f.purchase, { invoice_number: 'VI-1', invoice_date: '2999-01-01', amount_paise: 1 }), 400, /future/);
    s.o = ok(await api('post', `/outsourcings/${s.o.id}/vendor-invoice`, f.purchase, { invoice_number: `VI-${RUN}`, invoice_date: s.today, amount_paise: 480000 }));
    expect(s.o).toMatchObject({ vendor_invoice_number: `VI-${RUN}`, vendor_invoice_amount_paise: '480000', external_cost_paise: '480000' });
    fails(await api('post', `/outsourcings/${s.o.id}/vendor-invoice`, f.purchase, { invoice_number: 'VI-2', invoice_date: s.today, amount_paise: 1 }), 400, /already recorded/);
    expect(await audits('BR02_OUTSOURCE_VENDOR_INVOICE')).toHaveLength(1);
    expect((await alert(f.purchase, 'OUTSOURCE_COST_TO_RECORD', s.o.id)).resolved_at).not.toBeNull();
    expect(leaf(await nav(f.purchase), '/p/outsourced').pending).toBe(leaf(before, '/p/outsourced').pending - 1);

    const cost = ok(await api('get', `/jobs/${s.job.id}/cost`, f.purchase));
    expect(cost).toMatchObject({ external_vendor_cost_paise: '480000' });
    expect(BigInt(cost.total_cost_paise)).toBe(BigInt(cost.supplier_po_cost_paise) + 480000n);
    expect((await c.query(`SELECT br02_job_external_cost_paise($1)::text AS v`, [s.job.id])).rows[0].v).toBe('480000');
  });

  it('cancel before ship-out: allowed with a reason; the job can be sent out again later', async () => {
    // a second job, planned then cancelled
    const jin = ok(await api('post', '/inward-receipts', f.purchase, {
      customer_id: f.customerId, receipt_at: new Date().toISOString(), receipt_channel: 'WALK_IN', customer_dc_number: `DC-OS2-${RUN}`,
    }));
    const g = ok(await api('post', `/inward-receipts/${jin.id}/equipment-groups`, f.purchase, { assembly_id: f.assemblyId, quantity_received: 1 }));
    const unit = ok(await api('post', `/equipment-groups/${g.id}/expand`, f.purchase, { location_id: f.custodyLocationId, custodian_id: f.purchase })).units[0].id;
    ok(await api('post', `/equipment-units/${unit}/photos`, f.purchase, { file_uri: `s3://it/os2-${unit}.jpg`, file_name: 'unit.jpg' }));
    const job = ok(await api('post', `/equipment-units/${unit}/verify`, f.purchase)).job;
    const body = { vendor_id: s.vendor.id, reason: 'Workload', expected_return_date: s.due, agreed_cost_paise: 1000 };
    const o = ok(await api('post', `/jobs/${job.id}/outsourcing`, f.purchase, body));
    fails(await api('post', `/jobs/${job.id}/cancel`, f.purchase, { reason: 'x' }), 400, /planned/);
    fails(await api('post', `/outsourcings/${o.id}/cancel`, f.purchase, { reason: '' }), 400, /Reason is required/);
    expect(ok(await api('post', `/outsourcings/${o.id}/cancel`, f.purchase, { reason: 'Engineer freed up' })).status).toBe('CANCELLED');
    fails(await api('post', `/outsourcings/${o.id}/ship`, f.purchase, { carrier_name: 'x' }), 400, /already been shipped or cancelled/);
    expect((await alert(f.purchase2, 'OUTSOURCE_TO_SHIP', o.id)).resolved_at).not.toBeNull();
    const st = ok(await api('get', `/jobs/${job.id}/outsourcing`, f.purchase));
    expect(st.outsource_blocker).toBeNull();
    expect(st.authorised).toBe(false);   // no customer authorisation yet: the UI hides "Send to external vendor" (B-130)
  });
});
