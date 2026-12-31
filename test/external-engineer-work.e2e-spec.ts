import request from 'supertest';
import { Client } from 'pg';
import { api, BASE, db, fails, Fixtures, ok, RUN, setupFixtures, tokenFor, uniqueMobile } from './helpers';

/**
 * Client feedback 31 Dec 2026.
 *  (1) The customer quote presents what the customer asked for: GET /jobs/:id/customer-request + quote.customer_request come
 *      from the inward unit (reported fault, equipment, serial), never from the engineer's material request.
 *  (2) Service SAC is fixed at 998732 (061): Admin cannot set another code for a service rate row; product HSN stays per item.
 *  (3) External engineers have no login (062): Purchase records their inspection, material needs, repair result and photos on
 *      the send-out, attributed to the named external engineer; Management sees completed work by internal vs external engineer.
 */
describe('client feedback: customer-scope quote, fixed service SAC, external engineer work', () => {
  let c: Client;
  let f: Fixtures;
  const s: Record<string, any> = {};
  const png = () => Buffer.concat([
    Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64'),
    Buffer.from(`-xw-${RUN}`)]);

  beforeAll(async () => {
    c = await db();
    f = await setupFixtures(c);
    const jin = ok(await api('post', '/inward-receipts', f.purchase, {
      customer_id: f.customerId, receipt_at: new Date().toISOString(), receipt_channel: 'WALK_IN', customer_dc_number: `DC-XW-${RUN}`,
    }));
    const g = ok(await api('post', `/inward-receipts/${jin.id}/equipment-groups`, f.purchase, { assembly_id: f.assemblyId, quantity_received: 1 }));
    s.unit = ok(await api('post', `/equipment-groups/${g.id}/expand`, f.purchase, { location_id: f.custodyLocationId, custodian_id: f.purchase })).units[0].id;
    ok(await api('patch', `/equipment-units/${s.unit}`, f.purchase, { serial_number: `SN-XW-${RUN}`, reported_fault: 'No output on phase W' }));
    ok(await api('post', `/equipment-units/${s.unit}/photos`, f.purchase, { file_uri: `s3://it/xw-${s.unit}.jpg`, file_name: 'unit.jpg' }));
    s.job = ok(await api('post', `/equipment-units/${s.unit}/verify`, f.purchase)).job;
    s.assembly = (await c.query(`SELECT assembly_name FROM assemblies WHERE id=$1`, [f.assemblyId])).rows[0].assembly_name;

    s.vendor = ok(await api('post', '/suppliers', f.purchase, {
      legal_name: `IT XW Vendor ${RUN}`, mobile: uniqueMobile('xwv'), confirm_not_duplicate: true, address: 'Peenya, Bengaluru',
      is_service_subcontractor: true,
    }));
    s.xeng = ok(await api('post', '/external-engineers', f.purchase, {
      full_name: `Ravi External ${RUN}`, mobile: uniqueMobile('xwe'), vendor_id: s.vendor.id, skills: 'VFD repair',
    }));
    s.due = (await c.query(`SELECT to_char(br08_local_today($1)+7,'YYYY-MM-DD') AS d`, [f.companyId])).rows[0].d;
  });
  afterAll(() => c?.end());

  it('(1) customer request: reported fault + equipment + serial, the default quote line; no material request data', async () => {
    fails(await api('get', `/jobs/${s.job.id}/customer-request`, f.engineer), 403);
    const r = ok(await api('get', `/jobs/${s.job.id}/customer-request`, f.purchase));
    expect(r).toMatchObject({
      job_id: s.job.id, reported_fault: 'No output on phase W', serial_number: `SN-XW-${RUN}`, customer_dc_number: `DC-XW-${RUN}`,
      assembly_name: s.assembly,
      suggested_line_description: `Repair of ${s.assembly} (S/N SN-XW-${RUN}) — reported fault: No output on phase W`,
    });
    expect(Object.keys(r).some((k) => /material|request_number|item_/.test(k))).toBe(false);
    // Sales reads the same ask
    expect(ok(await api('get', `/jobs/${s.job.id}/customer-request`, f.sales)).reported_fault).toBe('No output on phase W');

    // a quote built from it carries customer_request on its detail read
    const valid = (await c.query(`SELECT to_char(br08_local_today($1)+30,'YYYY-MM-DD') AS d`, [f.companyId])).rows[0].d;
    const q = ok(await api('post', `/jobs/${s.job.id}/quotes`, f.purchase, {
      quote_type: 'ITEM', valid_until: valid, lines: [{ line_type: 'REPAIR_SERVICE', line_description: r.suggested_line_description, quantity: 1, uom: 'NOS',
        net_unit_price_pre_tax: 4500 }],
    }));
    const quoteId = q.quote?.id ?? q.id;
    const detail = ok(await api('get', `/quotes/${quoteId}`, f.sales));
    expect(detail.customer_request).toMatchObject({ reported_fault: 'No output on phase W', job_id: s.job.id });
    expect(detail.revisions[0].lines[0]).toMatchObject({ line_type: 'REPAIR_SERVICE', line_description: r.suggested_line_description });
  });

  it('(2) service SAC is fixed at 998732: Admin cannot set another code on a service row; the product row keeps its HSN option', async () => {
    const before = (await c.query(`SELECT * FROM br08_gst_rate_config WHERE is_active ORDER BY quote_line_type NULLS FIRST`)).rows;
    const dflt = before.find((r) => r.quote_line_type == null);
    try {
      fails(await api('put', '/admin/settings/gst-rates', f.admin, { quote_line_type: null, hsn_sac: '995411', igst_rate: 18 }), 400,
        /Service SAC is fixed at 998732/);
      fails(await api('put', '/admin/settings/gst-rates', f.admin, { quote_line_type: 'FREIGHT', hsn_sac: '996511', igst_rate: 18 }), 400,
        /fixed at 998732/);
      // rate only (no code) = fine, and the stored code is 998732
      const rows = ok(await api('put', '/admin/settings/gst-rates', f.admin, { quote_line_type: null, igst_rate: Number(dflt.igst_rate) }));
      expect(rows.find((r: any) => r.quote_line_type == null).hsn_sac).toBe('998732');
      // the DB refuses a non-998732 service row even without the API
      await expect(c.query(`INSERT INTO br08_gst_rate_config(quote_line_type,hsn_sac,cgst_rate,sgst_rate,igst_rate,is_active)
                            VALUES ('OTHER','995411',9,9,18,false)`)).rejects.toThrow(/br08_gst_rate_service_sac_fixed/);
      // the build function stamps 998732 on every repair line whatever the row holds
      const def = (await c.query(`SELECT pg_get_functiondef('br08_build_invoice(uuid,uuid[],integer,text)'::regprocedure) AS d`)).rows[0].d;
      expect(def).toContain(`'hsn_sac', '998732'`);
    } finally {
      // restore the rate rows exactly (history kept by the API; re-activate the original default)
      await c.query(`UPDATE br08_gst_rate_config SET is_active=false WHERE is_active AND quote_line_type IS NULL`);
      await c.query(`UPDATE br08_gst_rate_config SET is_active=true WHERE id=$1`, [dflt.id]);
    }
  });

  it('(3) Purchase records the external engineer\'s work on the send-out; guards; photos show on the job', async () => {
    s.o = ok(await api('post', `/jobs/${s.job.id}/outsourcing`, f.purchase, {
      external_engineer_id: s.xeng.id, reason: 'Specialist VFD repair', expected_return_date: s.due, agreed_cost_paise: 250000,
    }));
    expect(s.o.external_engineer_name).toBe(`Ravi External ${RUN}`);
    const url = `/outsourcings/${s.o.id}/work-entries`;

    // no login for external engineers: only Purchase records; Management reads; others refused
    const insp = { entry_kind: 'INSPECTION', description: 'IGBT module shorted on phase W', inspection_outcome: 'REPAIR_REQUIRED' };
    fails(await api('post', url, f.engineer, insp), 403);
    fails(await api('post', url, f.mgmt, insp), 403);
    fails(await api('post', url, f.purchase, { entry_kind: 'INSPECTION', description: 'x' }), 400, /Inspection outcome is required/);
    fails(await api('post', url, f.purchase, { entry_kind: 'MATERIAL_NEED', description: 'IGBT module', uom: 'NOS' }), 400, /Quantity is required/);
    fails(await api('post', url, f.purchase, { entry_kind: 'REPAIR_RESULT', description: '  ' }), 400, /Details are required/);
    fails(await api('post', url, f.purchase, { entry_kind: 'PHOTO', file_uri: '/api/uploads/00000000-0000-4000-8000-000000000000', file_name: 'a.png' }),
      400, /Upload the photo first/);

    ok(await api('post', url, f.purchase, insp));
    ok(await api('post', url, f.purchase, { entry_kind: 'MATERIAL_NEED', description: 'IGBT module 1200 V 75 A', quantity: 1, uom: 'NOS' }));
    ok(await api('post', url, f.purchase, {
      entry_kind: 'REPAIR_RESULT', description: 'Replaced IGBT module, tested at no load', root_cause: 'Overvoltage', parts_replaced_summary: 'IGBT x1',
    }));
    const up = ok(await request(BASE).post('/uploads').set('Authorization', `Bearer ${await tokenFor(f.purchase)}`)
      .attach('file', png(), { filename: 'xw.png', contentType: 'image/png' }));
    const list = ok(await api('post', url, f.purchase, { entry_kind: 'PHOTO', file_uri: up.file_uri, file_name: 'xw.png' }));
    expect(list).toMatchObject({ external_engineer_id: s.xeng.id, can_record: true });
    expect(list.entries.map((e: any) => e.entry_kind)).toEqual(['INSPECTION', 'MATERIAL_NEED', 'REPAIR_RESULT', 'PHOTO']);
    for (const e of list.entries) {
      expect(e).toMatchObject({ external_engineer_id: s.xeng.id, external_engineer_name: `Ravi External ${RUN}`, recorded_by_id: f.purchase });
    }
    expect(list.entries[1]).toMatchObject({ quantity: '1', uom: 'NOS' });

    // Management reads (cannot record)
    const mg = ok(await api('get', url, f.mgmt));
    expect(mg.entries).toHaveLength(4);
    expect(mg.can_record).toBe(false);
    // audit per entry, job_id in after_state
    expect((await c.query(`SELECT count(*)::int n FROM activity_audit_log WHERE action='BR02_EXTERNAL_WORK_RECORDED' AND after_state->>'job_id'=$1`,
      [s.job.id])).rows[0].n).toBe(4);
    // append-only + attribution fixed by the DB
    await expect(c.query(`UPDATE br02_external_work_entries SET description='x' WHERE id=$1`, [list.entries[0].id])).rejects.toThrow(/cannot be changed/);
    await expect(c.query(
      `INSERT INTO br02_external_work_entries(company_id,outsourcing_id,job_id,external_engineer_id,entry_kind,description,recorded_by_id)
       VALUES ($1,$2,$3,$4,'REPAIR_RESULT','x',$5)`, [f.companyId, s.o.id, s.job.id, s.xeng.id, f.engineer])).rejects.toThrow(/Only Purchase/);

    // the photo shows on the job's photo read (stage EXTERNAL, attributed to the external engineer)
    const photos = ok(await api('get', `/jobs/${s.job.id}/photos`, f.sales));
    expect(photos.find((p: any) => p.stage === 'EXTERNAL')).toMatchObject({
      file_uri: up.file_uri, external_engineer_name: `Ravi External ${RUN}`, uploaded_by_id: f.purchase, viewable: true,
    });
  });

  it('(3) Management: received back from the external engineer = EXTERNAL completed work, per engineer, date range', async () => {
    ok(await api('post', `/outsourcings/${s.o.id}/ship`, f.purchase, { carrier_name: 'Own vehicle' }));
    ok(await api('post', `/outsourcings/${s.o.id}/receive`, f.purchase, { condition: 'Repaired, sealed' }));
    const today = (await c.query(`SELECT to_char(br08_local_today($1),'YYYY-MM-DD') AS d`, [f.companyId])).rows[0].d;

    fails(await api('get', '/management/engineer-work', f.purchase), 403);
    fails(await api('get', '/management/engineer-work?from=2026-12-31&to=2026-12-01', f.mgmt), 400, /From must be on or before To/);
    const w = ok(await api('get', `/management/engineer-work?from=${today}&to=${today}`, f.mgmt));
    expect(w).toMatchObject({ from: today, to: today });
    expect(w.jobs.find((j: any) => j.job_id === s.job.id)).toMatchObject({ kind: 'EXTERNAL', engineer_id: s.xeng.id, engineer_name: `Ravi External ${RUN}` });
    const row = w.rows.find((r: any) => r.kind === 'EXTERNAL' && r.engineer_id === s.xeng.id);
    expect(row).toMatchObject({ completed_jobs: 1, vendor_name: `IT XW Vendor ${RUN}`, engineer_code: s.xeng.engineer_code });
    expect(w.totals.all).toBe(w.totals.internal + w.totals.external);
    // internal engineers are listed too (active ones with 0 included), internal first
    expect(w.rows.some((r: any) => r.kind === 'INTERNAL' && r.engineer_id === f.engineer)).toBe(true);
    expect(w.rows.findIndex((r: any) => r.kind === 'EXTERNAL')).toBeGreaterThan(w.rows.findIndex((r: any) => r.kind === 'INTERNAL'));
    // outside the range: not counted
    const old = ok(await api('get', '/management/engineer-work?from=2026-01-01&to=2026-01-31', f.mgmt));
    expect(old.jobs.some((j: any) => j.job_id === s.job.id)).toBe(false);

    // after the receive-back Purchase can still add (e.g. a late photo); a cancelled send-out cannot take entries (guard)
    expect(ok(await api('get', `/outsourcings/${s.o.id}/work-entries`, f.purchase)).can_record).toBe(true);
  });
});
