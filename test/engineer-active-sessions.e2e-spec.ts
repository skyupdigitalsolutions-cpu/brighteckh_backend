import { Client } from 'pg';
import { Fixtures, RUN, api, db, fails, ok, setupFixtures } from './helpers';

/**
 * GET /engineer/active-sessions: the signed-in engineer's open inspection / repair sessions, for the always-visible
 * running timer in the engineer app. Start -> ACTIVE with server-computed active time; pause -> PAUSED with the reason;
 * stop -> gone. ENGINEER only.
 */
describe('Engineer active sessions (running timer)', () => {
  let c: Client;
  let f: Fixtures;
  let jobId = '';
  let jobNumber = '';

  beforeAll(async () => {
    c = await db();
    f = await setupFixtures(c);
    const jin = ok(await api('post', '/inward-receipts', f.purchase, {
      customer_id: f.customerId, receipt_at: new Date().toISOString(), receipt_channel: 'WALK_IN', customer_dc_number: `DC-EAS-${RUN}`,
    }));
    const g = ok(await api('post', `/inward-receipts/${jin.id}/equipment-groups`, f.purchase, { assembly_id: f.assemblyId, quantity_received: 1 }));
    const ex = ok(await api('post', `/equipment-groups/${g.id}/expand`, f.purchase, { location_id: f.custodyLocationId, custodian_id: f.purchase }));
    const unit = ex.units[0].id;
    ok(await api('post', `/equipment-units/${unit}/photos`, f.purchase, { file_uri: `s3://it/eas-${unit}.jpg`, file_name: 'unit.jpg' }));
    const job = ok(await api('post', `/equipment-units/${unit}/verify`, f.purchase)).job;
    jobId = job.id;
    jobNumber = job.job_number;
    ok(await api('post', `/jobs/${jobId}/assign`, f.purchase, { engineer_id: f.engineer }));
    ok(await api('post', `/jobs/${jobId}/custody-ack`, f.engineer, {}));
  });
  afterAll(async () => { await c.end(); });

  const mine = async () => {
    const r = ok(await api('get', '/engineer/active-sessions', f.engineer));
    expect(typeof r.server_now).toBe('string');
    return r.sessions.filter((s: { job_id: string }) => s.job_id === jobId);
  };

  it('start -> ACTIVE, pause -> PAUSED with the reason, stop -> gone', async () => {
    expect(await mine()).toEqual([]);
    const sess = ok(await api('post', `/jobs/${jobId}/inspection-sessions`, f.engineer));

    const [running] = await mine();
    expect(running).toMatchObject({ kind: 'INSPECTION', session_id: sess.id, job_number: jobNumber, status: 'ACTIVE', pause_reason: null });
    expect(running.active_seconds).toBeGreaterThanOrEqual(0);
    expect(new Date(running.started_at).getTime()).toBeLessThanOrEqual(Date.now() + 5000);

    ok(await api('post', `/inspection-sessions/${sess.id}/pause`, f.engineer, { pause_reason: 'waiting for a part' }));
    const [paused] = await mine();
    expect(paused).toMatchObject({ status: 'PAUSED', pause_reason: 'waiting for a part' });

    ok(await api('post', `/inspection-sessions/${sess.id}/resume`, f.engineer));
    expect((await mine())[0]).toMatchObject({ status: 'ACTIVE', pause_reason: null });

    ok(await api('post', `/inspection-sessions/${sess.id}/stop`, f.engineer));
    expect(await mine()).toEqual([]);
  });

  it('is ENGINEER only', async () => {
    fails(await api('get', '/engineer/active-sessions', f.purchase), 403);
  });
});
