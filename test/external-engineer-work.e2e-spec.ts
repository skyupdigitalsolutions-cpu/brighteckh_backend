import request from 'supertest';
import { Client } from 'pg';
import { api, balances, BASE, db, createItem, fails, Fixtures, masterSupplier, ok, RUN, setupFixtures, tokenFor, uniqueMobile } from './helpers';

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

  it('(3) Purchase adds photos of the external engineer\'s work (063: inspection / parts / repair go through the official actions)', async () => {
    s.o = ok(await api('post', `/jobs/${s.job.id}/outsourcing`, f.purchase, {
      external_engineer_id: s.xeng.id, reason: 'Specialist VFD repair', expected_return_date: s.due, agreed_cost_paise: 250000,
    }));
    expect(s.o.external_engineer_name).toBe(`Ravi External ${RUN}`);
    const url = `/outsourcings/${s.o.id}/work-entries`;

    // no login for external engineers: only Purchase records; Management reads; others refused
    const photoProbe = { entry_kind: 'PHOTO', file_uri: '/api/uploads/00000000-0000-4000-8000-000000000000', file_name: 'a.png' };
    fails(await api('post', url, f.engineer, photoProbe), 403);
    fails(await api('post', url, f.mgmt, photoProbe), 403);
    fails(await api('post', url, f.purchase, { entry_kind: 'PHOTO', file_uri: 'https://x/y.png', file_name: 'a.png' }), 400, /Upload the photo first/);
    // 063: notes of the official kinds are refused with a pointer to the action that advances the job
    fails(await api('post', url, f.purchase, { entry_kind: 'INSPECTION', description: 'IGBT shorted', inspection_outcome: 'REPAIR_REQUIRED' }), 400,
      /Record inspection & parts/);
    fails(await api('post', url, f.purchase, { entry_kind: 'MATERIAL_NEED', description: 'IGBT module', quantity: 1, uom: 'NOS' }), 400, /Add parts needed/);
    fails(await api('post', url, f.purchase, { entry_kind: 'REPAIR_RESULT', description: 'Replaced IGBT' }), 400, /Record repair result/);

    const up = ok(await request(BASE).post('/uploads').set('Authorization', `Bearer ${await tokenFor(f.purchase)}`)
      .attach('file', png(), { filename: 'xw.png', contentType: 'image/png' }));
    const list = ok(await api('post', url, f.purchase, { entry_kind: 'PHOTO', file_uri: up.file_uri, file_name: 'xw.png' }));
    expect(list).toMatchObject({ external_engineer_id: s.xeng.id, can_record: true });
    expect(list.entries.map((e: any) => e.entry_kind)).toEqual(['PHOTO']);
    expect(list.entries[0]).toMatchObject({ external_engineer_id: s.xeng.id, external_engineer_name: `Ravi External ${RUN}`, recorded_by_id: f.purchase });
    expect(list.official).toMatchObject({ is_current_engineer: true, inspection: null, can_record_inspection: true,
      can_record_repair: false, repair_blocker: "Record the external engineer's inspection first." });

    const mg = ok(await api('get', url, f.mgmt));
    expect(mg.entries).toHaveLength(1);
    expect(mg.can_record).toBe(false);
    expect(mg.official.inspection_blocker).toMatch(/Only Purchase/);
    expect((await c.query(`SELECT count(*)::int n FROM activity_audit_log WHERE action='BR02_EXTERNAL_WORK_RECORDED' AND after_state->>'job_id'=$1`,
      [s.job.id])).rows[0].n).toBe(1);
    await expect(c.query(`UPDATE br02_external_work_entries SET file_name='x' WHERE id=$1`, [list.entries[0].id])).rejects.toThrow(/cannot be changed/);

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

  // ================================================================ 063: the external engineer's path is a complete alternative
  describe('(4) external engineer path (063): assign -> inspection + parts -> sourcing -> quote -> acceptance -> PO / GRN -> issue -> repair -> return -> dispatch', () => {
    const x: Record<string, any> = {};
    const ns = async (who = f.purchase) => ok(await api('get', `/next-step/JOB/${x.job}`, who));
    const keys = (n: any) => [n.primary, ...n.also].filter(Boolean).map((t: any) => t.key);
    const step = (n: any, k: string) => n.steps.find((st: any) => st.key === k);

    beforeAll(async () => {
      const jin = ok(await api('post', '/inward-receipts', f.purchase, {
        customer_id: f.customerId, receipt_at: new Date().toISOString(), receipt_channel: 'WALK_IN', customer_dc_number: `DC-XP-${RUN}`,
      }));
      const g = ok(await api('post', `/inward-receipts/${jin.id}/equipment-groups`, f.purchase, { assembly_id: f.assemblyId, quantity_received: 1 }));
      const unit = ok(await api('post', `/equipment-groups/${g.id}/expand`, f.purchase, { location_id: f.custodyLocationId, custodian_id: f.purchase })).units[0].id;
      ok(await api('patch', `/equipment-units/${unit}`, f.purchase, { serial_number: `SN-XP-${RUN}`, reported_fault: 'Trips on start' }));
      ok(await api('post', `/equipment-units/${unit}/photos`, f.purchase, { file_uri: `s3://it/xp-${unit}.jpg`, file_name: 'unit.jpg' }));
      x.job = ok(await api('post', `/equipment-units/${unit}/verify`, f.purchase)).job.id;
      // an internal engineer was assigned first: the external assignment takes over
      ok(await api('post', `/jobs/${x.job}/assign`, f.purchase, { engineer_id: f.engineer }));
      x.item = await createItem(f.purchase, true, 'XP IGBT');
      x.up = async (name: string) => ok(await request(BASE).post('/uploads').set('Authorization', `Bearer ${await tokenFor(f.purchase)}`)
        .attach('file', png(), { filename: name, contentType: 'image/png' }));
    });

    it('assign: the external engineer becomes the job\'s engineer (no parts, no custody step); Next step = record their inspection', async () => {
      x.o = ok(await api('post', `/jobs/${x.job}/outsourcing`, f.purchase, {
        external_engineer_id: s.xeng.id, reason: 'Workload exceeded', expected_return_date: s.due, agreed_cost_paise: 150000,
      }));
      const a = (await c.query(`SELECT * FROM job_assignments WHERE job_id=$1 ORDER BY assigned_at`, [x.job])).rows;
      expect(a).toHaveLength(2);
      expect(a[0]).toMatchObject({ is_current: false, engineer_id: f.engineer });
      expect(a[1]).toMatchObject({ is_current: true, external_engineer_id: s.xeng.id, engineer_id: f.purchase, response: 'ACCEPTED' });
      expect(ok(await api('get', `/jobs/${x.job}`, f.purchase)).current_assignment).toMatchObject({ external_engineer_name: `Ravi External ${RUN}` });
      expect((await c.query(`SELECT count(*)::int n FROM activity_audit_log WHERE action='BR02_JOB_ASSIGNED_EXTERNAL' AND after_state->>'job_id'=$1`,
        [x.job])).rows[0].n).toBe(1);
      const n = await ns();
      expect(n.primary).toMatchObject({ key: 'RECORD_EXTERNAL_INSPECTION', role: 'PURCHASE', href: `/p/jobs/${x.job}/repair-test` });
      expect(keys(n)).toContain('SHIP_TO_VENDOR');
      expect(step(n, 'CUSTODY').state).toBe('skipped');
      // the internal engineer has nothing to do on it any more
      expect(keys(await ns(f.engineer)).some((k: string) => ['ACK_CUSTODY', 'START_INSPECTION'].includes(k))).toBe(false);
      fails(await api('post', `/jobs/${x.job}/custody-ack`, f.engineer, {}), 400);
    });

    it('inspection + parts entered by Purchase = the job\'s inspection (accepted) + a material request in processing', async () => {
      const url = `/outsourcings/${x.o.id}/external-inspection`;
      const body = { inspection_description: 'IGBT module shorted', outcome: 'REPAIR_REQUIRED', photos: [] as any[],
        parts: { lines: [{ item_id: x.item, quantity: 2 }] } };
      fails(await api('post', url, f.engineer, body), 403);
      fails(await api('post', url, f.purchase, body), 400, /at least one inspection photo/i);
      const up = await x.up('insp.png');
      body.photos = [{ file_uri: up.file_uri, file_name: 'insp.png' }];
      fails(await api('post', url, f.purchase, { ...body, parts: { lines: [{ item_id: await createItem(f.purchase, false, 'XP draft'), quantity: 1 }] } }),
        400, /not approved in the Item Master/);
      const w = ok(await api('post', url, f.purchase, body));
      expect(w.official.inspection).toMatchObject({ outcome: 'REPAIR_REQUIRED', inspection_description: 'IGBT module shorted' });
      expect(w.official.material_requests).toHaveLength(1);
      expect(w.official.material_requests[0]).toMatchObject({ status: 'PROCESSING', lines: [expect.objectContaining({ quantity: '2' })] });
      x.mr = w.official.material_requests[0].id;
      const rep = (await c.query(`SELECT status, latest_outcome FROM br03_inspection_reports WHERE job_id=$1`, [x.job])).rows[0];
      expect(rep).toMatchObject({ status: 'ACCEPTED', latest_outcome: 'REPAIR_REQUIRED' });
      // Sales is told, as for an engineer's report; no "review report" task for Purchase
      expect((await c.query(`SELECT count(*)::int n FROM user_notifications WHERE employee_id=$1 AND link LIKE $2`,
        [f.sales, `/s/jobs/${x.job}%`])).rows[0].n).toBeGreaterThan(0);
      const n = await ns();
      expect(n.primary).toMatchObject({ key: 'CHECK_STOCK' });
      expect(step(n, 'INSPECTION').state).toBe('done');
      expect(step(n, 'REVIEW').state).toBe('done');
      expect(step(n, 'TEST').state).toBe('skipped');
      // MR inbox + job progress name the external engineer
      const inbox = ok(await api('get', `/purchase/material-requests?job_id=${x.job}`, f.purchase));
      expect(inbox.rows[0].responsible_engineer_name).toBe(`Ravi External ${RUN} (external)`);
      const prog = ok(await api('get', `/jobs/${x.job}/progress`, f.purchase));
      expect(prog.stages.find((st: any) => st.key === 'CUSTODY').status).toBe('done');
    });

    it('sourcing: stock check -> RFQ to a Supplier Master supplier -> offer; no PO before the customer accepts', async () => {
      const chk = ok(await api('post', `/jobs/${x.job}/stock-checks`, f.purchase, { material_request_id: x.mr }));
      expect(Number(chk.lines[0].shortage_quantity)).toBe(2);
      const sh = ok(await api('get', `/jobs/${x.job}/shortages`, f.purchase));
      const rfq = ok(await api('post', `/jobs/${x.job}/rfqs`, f.purchase, { lines: [{ shortage_source_id: sh[0].id, technical_specification: 'IGBT 1200V' }] }));
      const sup = await masterSupplier(f.purchase, 'XP');
      const sent = ok(await api('post', `/rfqs/${rfq.id}/supplier-invites`, f.purchase, { supplier_ids: [sup.id], channel: 'EMAIL' }));
      ok(await api('post', `/rfqs/${rfq.id}/offers`, f.purchase, {
        supplier_invite_id: sent.invites[0].id, lines: [{ rfq_line_id: rfq.lines[0].id, offered_quantity: 2, quoted_unit_price: 900 }],
      }));
      x.offerLine = ok(await api('get', `/rfqs/${rfq.id}`, f.purchase)).offers[0].lines[0].id;
      ok(await api('post', `/offer-lines/${x.offerLine}/mark-validity`, f.purchase, { valid: true }));
      expect((await ns()).primary).toMatchObject({ key: 'CREATE_QUOTE' });
      fails(await api('post', `/jobs/${x.job}/purchase-orders`, f.purchase, { offer_line_ids: [x.offerLine] }), 400);
    });

    it('customer quote shows what the customer asked for; Sales sends; the customer accepts; the job is authorised', async () => {
      const req = ok(await api('get', `/jobs/${x.job}/customer-request`, f.purchase));
      const valid = (await c.query(`SELECT to_char(br08_local_today($1)+30,'YYYY-MM-DD') AS d`, [f.companyId])).rows[0].d;
      const q = ok(await api('post', `/jobs/${x.job}/quotes`, f.purchase, {
        quote_type: 'ITEM', valid_until: valid, reference_offer_line_id: x.offerLine, procurement_offer_line_id: x.offerLine,
        lines: [{ line_type: 'REPAIR_SERVICE', line_description: req.suggested_line_description, quantity: 1, uom: 'NOS', net_unit_price_pre_tax: 6000 }],
      }));
      expect(q.lines.map((l: any) => l.line_type)).toEqual(['REPAIR_SERVICE']);
      ok(await api('post', `/quotes/${q.id}/release-to-sales`, f.purchase, { assigned_sales_id: f.sales }));
      ok(await api('post', `/quotes/${q.id}/send`, f.sales));
      const resp = ok(await api('post', `/jobs/${x.job}/quote-responses`, f.sales, {
        br04_quote_revision_id: q.revision.id, response_type: 'ACCEPTED', response_channel: 'EMAIL',
      }));
      const o = ok(await api('post', `/jobs/${x.job}/customer-authority`, f.purchase, {
        authority_type: 'EMAIL_AUTHORISATION', customer_email_sender: 'buyer@example.com', customer_email_received_at: new Date().toISOString(),
      }));
      ok(await api('post', `/customer-authority/${o.id}/verify`, f.purchase, {}));
      const alloc = ok(await api('post', `/jobs/${x.job}/order-allocations`, f.purchase, {
        order_id: o.id, quote_revision_ref_id: resp.quote_revision_ref_id, allocated_pre_tax: 6000,
      }));
      ok(await api('post', `/order-allocations/${alloc.id}/verify`, f.purchase));
      x.alloc = alloc.id;
      ok(await api('post', `/jobs/${x.job}/authorisations`, f.purchase, { order_job_allocation_id: x.alloc }));
      ok(await api('post', `/jobs/${x.job}/stock-rechecks`, f.purchase, { material_request_id: x.mr }));
      ok(await api('post', `/jobs/${x.job}/release`, f.purchase, { release_notes: 'external path' }));
      expect(keys(await ns())).toContain('RAISE_PO');
    });

    it('only after acceptance: supplier PO -> GRN -> stock; parts reserved for the job', async () => {
      const po = ok(await api('post', `/jobs/${x.job}/purchase-orders`, f.purchase, { offer_line_ids: [x.offerLine] }));
      ok(await api('post', `/purchase-orders/${po.id}/release`, f.purchase));
      ok(await api('post', `/purchase-orders/${po.id}/acknowledge`, f.purchase, { supplier_reference: `XP-${RUN}` }));
      const grn = ok(await api('post', `/purchase-orders/${po.id}/grns`, f.stores, { lines: [{ po_line_id: po.lines[0].id, received_quantity: 2 }] }));
      ok(await api('post', `/grn-lines/${grn.lines[0].id}/media`, f.stores, { file_uri: `s3://it/xp-grn-${RUN}.jpg`, file_name: 'grn.jpg' }));
      ok(await api('post', `/grn-lines/${grn.lines[0].id}/post`, f.stores, { accepted_quantity: 2, rejected_quantity: 0, held_quantity: 0 }));
      expect((await balances(f.companyId, x.item, f.purchase)).main).toBe(2);
      // B-160: stock after the release -> authorise again -> recheck -> release -> reserve
      ok(await api('post', `/jobs/${x.job}/authorisations`, f.purchase, { order_job_allocation_id: x.alloc }));
      const rc = ok(await api('post', `/jobs/${x.job}/stock-rechecks`, f.purchase, { material_request_id: x.mr })).lines[0];
      ok(await api('post', `/jobs/${x.job}/release`, f.purchase, { release_notes: 'post-GRN' }));
      x.reservation = ok(await api('post', `/jobs/${x.job}/reservations`, f.purchase, { stock_recheck_line_id: rc.id, reserved_quantity: 2 })).id;
      const n = await ns();
      expect(n.primary).toMatchObject({ key: 'ISSUE_PARTS' });
      expect(n.primary.title).toContain(`Ravi External ${RUN}`);
      // the repair result waits for the parts to be handed over
      fails(await api('post', `/outsourcings/${x.o.id}/external-repair`, f.purchase, { work_performed: 'x' }), 400, /Issue the reserved part/);
    });

    it('ship to the engineer, issue the parts to them (handed over at once, while the unit is away)', async () => {
      ok(await api('post', `/outsourcings/${x.o.id}/ship`, f.purchase, { carrier_name: 'Own vehicle' }));
      expect(ok(await api('get', `/jobs/${x.job}`, f.purchase)).status).toBe('OUTSOURCED');
      const iss = ok(await api('post', `/jobs/${x.job}/material-issues`, f.purchase, { br05_material_reservation_id: x.reservation }));
      expect(iss).toMatchObject({ issue_status: 'ACKNOWLEDGED', issued_to_engineer_id: f.purchase });
      expect(iss.acknowledgement_note).toContain(`Ravi External ${RUN}`);
      x.issue = iss.id;
      expect(await balances(f.companyId, x.item, f.purchase)).toMatchObject({ main: 0, held: 2 });
      const n = await ns();
      expect(n.primary).toMatchObject({ key: 'RECORD_EXTERNAL_REPAIR' });
      expect(keys(n)).not.toContain('ACK_PARTS');
    });

    it('repair result entered by Purchase = the job\'s repair report; parts used posted; release refused while the unit is away', async () => {
      const w = ok(await api('post', `/outsourcings/${x.o.id}/external-repair`, f.purchase, {
        work_performed: 'Replaced one IGBT module, load-tested', root_cause: 'Overvoltage', parts_used: [{ issue_id: x.issue, quantity: 1 }],
      }));
      expect(w.official.repair).toMatchObject({ work_performed: 'Replaced one IGBT module, load-tested' });
      expect(w.official.issues[0]).toMatchObject({ used: '1', held: '1' });
      expect(await balances(f.companyId, x.item, f.purchase)).toMatchObject({ held: 1, consumed: 1 });
      // no in-house test SLA opened, no test task for anyone
      expect((await c.query(`SELECT count(*)::int n FROM sla_instances WHERE job_id=$1`, [x.job])).rows[0].n).toBe(0);
      const n = await ns();
      expect(keys(n)).toEqual(expect.arrayContaining(['RECEIVE_FROM_VENDOR', 'RETURN_EXTERNAL_PARTS']));
      expect(keys(n).some((k: string) => ['START_TEST', 'HANDOFF', 'RELEASE_FOR_DISPATCH'].includes(k))).toBe(false);
      fails(await api('post', `/outsourcings/${x.o.id}/release-for-dispatch`, f.purchase, {}), 400, /still with the external engineer/);
    });

    it('unused part back to stock (one step); unit received back; released for dispatch with no test / handoff; dispatched', async () => {
      fails(await api('post', `/outsourcings/${x.o.id}/issues/${x.issue}/return`, f.purchase, { quantity: 5 }), 400);
      ok(await api('post', `/outsourcings/${x.o.id}/issues/${x.issue}/return`, f.purchase, { quantity: 1, return_reason: 'Not needed' }));
      expect(await balances(f.companyId, x.item, f.purchase)).toMatchObject({ main: 1, held: 0 });
      ok(await api('post', `/outsourcings/${x.o.id}/receive`, f.purchase, { condition: 'Repaired' }));
      let n = await ns();
      expect(n.primary).toMatchObject({ key: 'RELEASE_FOR_DISPATCH' });
      expect(n.primary.detail).toMatch(/no in-house test/);
      fails(await api('post', `/jobs/${x.job}/technical-handoff`, f.engineer, {}), 403);
      const w = ok(await api('post', `/outsourcings/${x.o.id}/release-for-dispatch`, f.purchase, { note: 'external' }));
      expect(w.official.dispatch_released_at).toBeTruthy();
      const rel = (await c.query(`SELECT handoff_id, repair_report_version_id FROM br07_dispatch_releases WHERE job_id=$1`, [x.job])).rows[0];
      expect(rel.handoff_id).toBeNull();
      expect(rel.repair_report_version_id).toBe(w.official.repair.id);
      n = await ns();
      expect(n.primary).toMatchObject({ key: 'ADD_TO_DISPATCH' });
      const b = ok(await api('post', '/dispatch-batches', f.purchase, {
        customer_id: f.customerId, carrier_name: 'IT Carrier', destination_address: 'IT customer site', job_ids: [x.job],
      }));
      ok(await api('post', `/dispatch-batches/${b.id}/dispatch`, f.purchase, { carrier_reference: `AWB-XP-${RUN}` }));
      expect((await ns()).primary).toMatchObject({ key: 'RAISE_INVOICE' });
      const prog = ok(await api('get', `/jobs/${x.job}/progress`, f.purchase));
      expect(prog.stages.find((st: any) => st.key === 'REPAIR_TEST').status).toBe('done');
    });

    it('Management: counted once as EXTERNAL work by the engineer whose repair result was recorded', async () => {
      const today = (await c.query(`SELECT to_char(br08_local_today($1),'YYYY-MM-DD') AS d`, [f.companyId])).rows[0].d;
      const w = ok(await api('get', `/management/engineer-work?from=${today}&to=${today}`, f.mgmt));
      expect(w.jobs.filter((j: any) => j.job_id === x.job)).toEqual([expect.objectContaining({ kind: 'EXTERNAL', engineer_id: s.xeng.id })]);
    });

    it('guards: cancelling a planned external send-out ends the assignment; the DB refuses a non-Purchase external assignment', async () => {
      const jin = ok(await api('post', '/inward-receipts', f.purchase, { customer_id: f.customerId, receipt_at: new Date().toISOString(), receipt_channel: 'WALK_IN', customer_dc_number: `DC-XG-${RUN}` }));
      const g = ok(await api('post', `/inward-receipts/${jin.id}/equipment-groups`, f.purchase, { assembly_id: f.assemblyId, quantity_received: 1 }));
      const unit = ok(await api('post', `/equipment-groups/${g.id}/expand`, f.purchase, { location_id: f.custodyLocationId, custodian_id: f.purchase })).units[0].id;
      ok(await api('post', `/equipment-units/${unit}/photos`, f.purchase, { file_uri: `s3://it/xg-${unit}.jpg`, file_name: 'unit.jpg' }));
      const job = ok(await api('post', `/equipment-units/${unit}/verify`, f.purchase)).job.id;
      const o = ok(await api('post', `/jobs/${job}/outsourcing`, f.purchase, {
        external_engineer_id: s.xeng.id, reason: 'Workload', expected_return_date: s.due, agreed_cost_paise: 1000,
      }));
      await expect(c.query(`INSERT INTO job_assignments(company_id,job_id,assigned_by_id,engineer_id,response,external_engineer_id)
                            VALUES ($1,$2,$3,$3,'ACCEPTED',$4)`, [f.companyId, job, f.engineer, s.xeng.id])).rejects.toThrow(/Only Purchase/);
      ok(await api('post', `/outsourcings/${o.id}/cancel`, f.purchase, { reason: 'Changed plan' }));
      expect((await c.query(`SELECT count(*)::int n FROM job_assignments WHERE job_id=$1 AND is_current`, [job])).rows[0].n).toBe(0);
      expect(ok(await api('get', `/next-step/JOB/${job}`, f.purchase)).primary).toMatchObject({ key: 'ASSIGN_ENGINEER' });
    });
  });
});
