import { Client } from 'pg';
import request from 'supertest';
import { api, BASE, db, employeeIn, Fixtures, fails, ok, otherCompany, RUN, setupFixtures, tokenFor } from './helpers';

/**
 * Photo round trip across panels (12 Dec 2026, migration 046).
 * A photo uploaded on one login must be listed by the record's read API and its bytes must be viewable by another login
 * of the same company (the Purchase desk / Management reopening what the engineer photographed), never by another
 * company. Bytes are stored in Postgres (file_upload_blobs), so they survive an API redeploy (no host disk needed).
 */
describe('Photos: upload -> attach -> reopen as another login (046)', () => {
  let c: Client;
  let f: Fixtures;
  let foreignPurchase: string;
  let otherEngineer: string;
  const s: Record<string, any> = {};

  // 1x1 PNGs (different bytes so each upload has its own checksum)
  const png = (n: number) => {
    const b = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
    return Buffer.concat([b, Buffer.from(`-${RUN}-${n}`)]); // trailing bytes after IEND: still a PNG signature
  };
  const upload = async (actorId: string, buf: Buffer, filename: string) =>
    ok(await request(BASE).post('/uploads').set('Authorization', `Bearer ${await tokenFor(actorId)}`)
      .attach('file', buf, { filename, contentType: 'image/png' }));
  const bytesAs = async (actorId: string, fileUri: string) => {
    const r = await request(BASE).get(fileUri.replace(/^\/api/, '')).set('Authorization', `Bearer ${await tokenFor(actorId)}`)
      .buffer(true).parse((res, cb) => { const b: Buffer[] = []; res.on('data', (d: Buffer) => b.push(d)); res.on('end', () => cb(null, Buffer.concat(b))); });
    return r;
  };

  beforeAll(async () => {
    c = await db();
    f = await setupFixtures(c);
    foreignPurchase = await employeeIn(c, await otherCompany(c), 'PUR', 'PURCHASE', 'PH');
    otherEngineer = await employeeIn(c, f.companyId, 'ENG', 'ENGINEER', 'PH');
    const jin = ok(await api('post', '/inward-receipts', f.purchase, {
      customer_id: f.customerId, receipt_at: new Date().toISOString(), receipt_channel: 'WALK_IN',
      customer_dc_number: `DC-PH-${RUN}`, priority: 'NORMAL',
    }));
    const g = ok(await api('post', `/inward-receipts/${jin.id}/equipment-groups`, f.purchase, { assembly_id: f.assemblyId, quantity_received: 1 }));
    const ex = ok(await api('post', `/equipment-groups/${g.id}/expand`, f.purchase, { location_id: f.custodyLocationId, custodian_id: f.purchase }));
    s.unit = ex.units[0].id;
    s.unitUp = await upload(f.purchase, png(1), 'unit front.png');
    ok(await api('post', `/equipment-units/${s.unit}/photos`, f.purchase, { file_uri: s.unitUp.file_uri, file_name: 'unit front.png' }));
    s.job = ok(await api('post', `/equipment-units/${s.unit}/verify`, f.purchase)).job;
    ok(await api('post', `/jobs/${s.job.id}/assign`, f.purchase, { engineer_id: f.engineer }));
  });
  afterAll(() => c?.end());

  it('the bytes are stored in Postgres, not only on the API host disk', async () => {
    const r = await c.query(`SELECT octet_length(bytes)::int n FROM file_upload_blobs WHERE upload_id=$1`, [s.unitUp.id]);
    expect(r.rows[0]?.n).toBe(png(1).length);
  });

  it('custody photo: only the engineer holding the job, only after custody, only an upload of this company', async () => {
    const up = await upload(f.engineer, png(2), 'custody.png');
    fails(await api('post', `/jobs/${s.job.id}/photos`, f.engineer, { stage: 'CUSTODY', file_uri: up.file_uri, file_name: 'custody.png' }),
      400, /engineer who has custody/); // custody not yet acknowledged
    ok(await api('post', `/jobs/${s.job.id}/custody-ack`, f.engineer, { condition_note: 'Front panel cracked' }));
    s.custody = ok(await api('post', `/jobs/${s.job.id}/photos`, f.engineer, { stage: 'CUSTODY', file_uri: up.file_uri, file_name: 'custody.png' }));
    expect(s.custody).toMatchObject({ stage: 'CUSTODY', media_type: 'PHOTO', file_uri: up.file_uri, uploaded_by_id: f.engineer });

    fails(await api('post', `/jobs/${s.job.id}/photos`, otherEngineer, { stage: 'CUSTODY', file_uri: up.file_uri, file_name: 'x.png' }),
      400, /engineer who has custody/);
    fails(await api('post', `/jobs/${s.job.id}/photos`, f.engineer, { stage: 'CUSTODY', file_uri: 's3://elsewhere/x.png', file_name: 'x.png' }),
      400, /Upload the photo first/);
    fails(await api('post', `/jobs/${s.job.id}/photos`, f.engineer, { stage: 'REPAIR', file_uri: '/api/uploads/00000000-0000-4000-8000-000000000000', file_name: 'x.png' }),
      400, /Upload the photo first/);
    fails(await api('post', `/jobs/${s.job.id}/photos`, f.purchase, { stage: 'CUSTODY', file_uri: up.file_uri, file_name: 'x.png' }), 403);
    fails(await api('post', `/jobs/${s.job.id}/photos`, f.engineer, { stage: 'OTHER', file_uri: up.file_uri, file_name: 'x.png' }), 400);
    expect(await c.query(`SELECT count(*)::int n FROM activity_audit_log WHERE entity_table='job_photos' AND entity_id=$1 AND action='JOB_PHOTO_ADDED'`,
      [s.custody.id]).then((r) => r.rows[0].n)).toBe(1);
  });

  it('inspection photo: engineer uploads + attaches it on the report', async () => {
    const sess = ok(await api('post', `/jobs/${s.job.id}/inspection-sessions`, f.engineer));
    ok(await api('post', `/inspection-sessions/${sess.id}/stop`, f.engineer));
    s.report = ok(await api('post', `/jobs/${s.job.id}/inspection-reports`, f.engineer));
    s.inspUp = await upload(f.engineer, png(3), 'igbt.png');
    s.media = ok(await api('post', `/inspection-reports/${s.report.id}/media`, f.engineer, {
      media_type: 'PHOTO', file_uri: s.inspUp.file_uri, file_name: 'igbt.png',
    }));
  });

  it('reopened as Purchase / Management: the read APIs list every photo and the bytes are viewable', async () => {
    for (const viewer of [f.purchase, f.mgmt]) {
      const rows = ok<any[]>(await api('get', `/jobs/${s.job.id}/photos`, viewer));
      expect(rows.map((r) => r.stage)).toEqual(['UNIT', 'CUSTODY', 'INSPECTION']);
      expect(rows.every((r) => r.viewable)).toBe(true);
      expect(rows[1]).toMatchObject({ id: s.custody.id, uploaded_by_name: `IT ENG ${RUN}` });
      const media = ok<any[]>(await api('get', `/inspection-reports/${s.report.id}/media`, viewer));
      expect(media.map((m) => m.file_uri)).toContain(s.inspUp.file_uri);
      for (const [r, n] of [[rows[0], 1], [rows[1], 2], [rows[2], 3]] as const) {
        const got = await bytesAs(viewer, r.file_uri);
        expect(got.status).toBe(200);
        expect(got.headers['content-type']).toBe('image/png');
        expect(Buffer.compare(got.body as Buffer, png(n))).toBe(0);
      }
    }
  });

  it('another company sees neither the list nor the bytes', async () => {
    fails(await api('get', `/jobs/${s.job.id}/photos`, foreignPurchase), 403);
    fails(await api('get', `/uploads/${s.inspUp.id}`, foreignPurchase), 403);
  });

  it('a reference that was never uploaded is listed as not viewable', async () => {
    // Pre-12 Dec engineer devices stored "pending-upload://" placeholders; the read flags them instead of a broken image.
    await c.query(`INSERT INTO br03_inspection_media(report_id, job_id, media_type, file_uri, file_name, uploaded_by_id)
                   VALUES ($1,$2,'PHOTO','pending-upload://legacy/x.jpg','x.jpg',$3)`, [s.report.id, s.job.id, f.engineer]);
    const rows = ok<any[]>(await api('get', `/jobs/${s.job.id}/photos`, f.purchase));
    expect(rows.find((r) => r.file_uri.startsWith('pending-upload://'))?.viewable).toBe(false);
  });

  it('job photos and stored bytes are append-only', async () => {
    const tryIt = async (sql: string, p: unknown[]) => {
      await c.query('BEGIN');
      try { await c.query(sql, p); return ''; } catch (e) { return (e as Error).message; } finally { await c.query('ROLLBACK'); }
    };
    expect(await tryIt(`DELETE FROM job_photos WHERE id=$1`, [s.custody.id])).toMatch(/cannot be changed or removed/);
    expect(await tryIt(`UPDATE file_upload_blobs SET bytes='\\x00' WHERE upload_id=$1`, [s.unitUp.id])).toMatch(/cannot be changed or removed/);
  });
});
