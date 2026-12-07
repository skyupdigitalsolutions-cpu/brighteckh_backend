import { Client } from 'pg';
import request from 'supertest';
import { BASE, db, employeeIn, Fixtures, fails, loginFor, ok, otherCompany, RUN, setupFixtures } from './helpers';

/**
 * Password reset (migration 035, src/modules/auth): email delivery is not configured, so the reset is admin-driven.
 *   forgot-password: one generic answer (no enumeration), audited, rate-limited per login ID;
 *   SYSTEM_ADMIN reset: temporary password shown once, must change at next login, every session ends, audited;
 *   change-password: current password + strength rule, ends every other session, returns a fresh pair.
 * Uses its own fixture employees; every assertion goes through the live HTTP API except audit read-backs.
 */
describe('Password reset (admin-driven) + forced change', () => {
  let c: Client;
  let f: Fixtures;
  const post = (path: string, body: object, token?: string) => {
    const r = request(BASE).post(path).send(body);
    return token ? r.set('Authorization', `Bearer ${token}`) : r;
  };
  const get = (path: string, token?: string) => {
    const r = request(BASE).get(path);
    return token ? r.set('Authorization', `Bearer ${token}`) : r;
  };
  const login = async (employeeId: string) => ok(await post('/auth/login', loginFor(employeeId)));
  const authEvents = async (employeeId: string) => (await c.query(
    `SELECT event_type, reason FROM auth_events WHERE employee_id=$1 ORDER BY id`, [employeeId],
  )).rows;
  const STRONG = `Nw-${RUN}-pass9`;

  beforeAll(async () => { c = await db(); f = await setupFixtures(c); });
  afterAll(() => c?.end());

  it('forgot-password: the same answer for a known and an unknown login (no enumeration), audited', async () => {
    const known = await post('/auth/forgot-password', { login_id: loginFor(f.finance).login_id });
    const unknown = await post('/auth/forgot-password', { login_id: `IT-NOPE-${RUN}-FP` });
    expect(known.status).toBe(200);
    expect(unknown.status).toBe(200);
    expect(known.body).toEqual(unknown.body);
    expect(known.body).toEqual({ message: 'Contact your System Admin to reset your password.', reset_mode: 'ADMIN' });
    expect(await authEvents(f.finance)).toContainEqual({ event_type: 'PASSWORD_RESET_REQUESTED', reason: 'ADMIN_RESET_PATH' });
    // forgot-password changes nothing: the old password still works
    await login(f.finance);
    fails(await post('/auth/forgot-password', {}), 400);
    fails(await post('/auth/forgot-password', { login_id: 'x', email: 'a@b.c' }), 400);
  });

  it('forgot-password is rate-limited per login ID, and the 429 is the same for a known and an unknown login', async () => {
    const knownId = loginFor(f.mgmt).login_id;
    const unknownId = `IT-NOPE-${RUN}-RL`;
    for (let i = 0; i < 5; i++) {
      ok(await post('/auth/forgot-password', { login_id: knownId }));
      ok(await post('/auth/forgot-password', { login_id: unknownId }));
    }
    const k = await post('/auth/forgot-password', { login_id: knownId.toLowerCase() });
    const u = await post('/auth/forgot-password', { login_id: unknownId });
    expect(k.status).toBe(429);
    expect(u.status).toBe(429);
    expect(k.body).toEqual(u.body);
  });

  it('admin reset is SYSTEM_ADMIN only, own company only, never your own account', async () => {
    const adm = await login(f.admin);
    const pur = await login(f.purchase2);
    fails(await post(`/admin/users/${f.engineer}/reset-password`, {}, pur.access_token), 403);
    fails(await get('/admin/users', pur.access_token), 403);
    fails(await post(`/admin/users/${f.admin}/reset-password`, {}, adm.access_token), 400, /Change password/);
    const outsider = await employeeIn(c, await otherCompany(c), 'ENG', 'ENGINEER', 'PW');
    fails(await post(`/admin/users/${outsider}/reset-password`, {}, adm.access_token), 404, /User not found/);
    fails(await post('/admin/users/00000000-0000-0000-0000-000000000000/reset-password', {}, adm.access_token), 404, /User not found/);
    fails(await post('/admin/users/not-a-uuid/reset-password', {}, adm.access_token), 400);

    const list = ok(await get(`/admin/users?search=${encodeURIComponent(RUN)}&page_size=100`, adm.access_token));
    const ids = list.rows.map((r: any) => r.employee_id);
    expect(ids).toEqual(expect.arrayContaining([f.purchase, f.engineer, f.admin]));
    expect(ids).not.toContain(outsider);
    expect(JSON.stringify(list)).not.toMatch(/password_hash|\$2[aby]\$/);
    fails(await get('/admin/users?role=x', adm.access_token), 400);
  });

  it('admin reset: temporary password shown once, every session ends, forced change, audited', async () => {
    const adm = await login(f.admin);
    const before = await login(f.purchase);           // an existing session of the user
    ok(await get('/masters/items', before.access_token));

    const res = await post(`/admin/users/${f.purchase}/reset-password`, {}, adm.access_token);
    const reset = ok(res);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(reset).toMatchObject({ employee_id: f.purchase, login_id: loginFor(f.purchase).login_id, must_change_password: true });
    expect(reset.sessions_ended).toBeGreaterThanOrEqual(1);
    const temp: string = reset.temporary_password;
    expect(temp).toMatch(/^.{14}$/);

    // session invalidation: the old access token and the old refresh token are both dead at once
    fails(await get('/masters/items', before.access_token), 401, /session ended/);
    fails(await get('/auth/me', before.access_token), 401);
    fails(await post('/auth/refresh', { refresh_token: before.refresh_token }), 401);
    // the old password no longer works
    fails(await post('/auth/login', loginFor(f.purchase)), 401);

    // the temporary password signs in, but only to change it
    const t = ok(await post('/auth/login', { login_id: loginFor(f.purchase).login_id, password: temp }));
    expect(t.user.must_change_password).toBe(true);
    const blocked = await get('/masters/items', t.access_token);
    fails(blocked, 403);
    expect(blocked.body.error).toBe('PASSWORD_CHANGE_REQUIRED');
    expect(ok(await get('/auth/me', t.access_token)).must_change_password).toBe(true);

    // listed as pending, with who reset it
    const row = ok(await get(`/admin/users?search=${encodeURIComponent(loginFor(f.purchase).login_id)}`, adm.access_token))
      .rows.find((r: any) => r.employee_id === f.purchase);
    expect(row).toMatchObject({ must_change_password: true, password_reset_by_id: f.admin, password_reset_by_name: `IT ADM ${RUN}` });

    // audit: who reset whom, never the password
    const audit = (await c.query(
      `SELECT actor_id, action, before_state, after_state FROM activity_audit_log
        WHERE entity_table='employee_credentials' AND entity_id=$1 ORDER BY changed_at`, [f.purchase],
    )).rows;
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ actor_id: f.admin, action: 'AUTH_PASSWORD_RESET_BY_ADMIN' });
    expect(audit[0].after_state).toMatchObject({ must_change_password: true, password_reset_by_id: f.admin });
    expect(await authEvents(f.purchase)).toContainEqual({ event_type: 'PASSWORD_RESET_BY_ADMIN', reason: `BY_ADMIN IT-ADM-${RUN}` });
    const leaks = await c.query(
      `SELECT count(*)::int n FROM (
         SELECT before_state::text || after_state::text AS t FROM activity_audit_log WHERE entity_id=$1
         UNION ALL SELECT coalesce(reason,'') || coalesce(login_id_attempted,'') FROM auth_events WHERE employee_id=$1) x
        WHERE position($2 in t) > 0`, [f.purchase, temp],
    );
    expect(leaks.rows[0].n).toBe(0);
    const stored = (await c.query(`SELECT password_hash FROM employee_credentials WHERE employee_id=$1`, [f.purchase])).rows[0];
    expect(stored.password_hash).toMatch(/^\$2[aby]\$/);

    // ---- forced change
    const cp = (body: object, token = t.access_token) => post('/auth/change-password', body, token);
    fails(await cp({ current_password: 'wrong-temp', new_password: STRONG, confirm_password: STRONG }), 400, /current password is incorrect/);
    fails(await cp({ current_password: temp, new_password: 'short1A', confirm_password: 'short1A' }), 400, /at least 10 characters/);
    fails(await cp({ current_password: temp, new_password: 'alllowercaseletters', confirm_password: 'alllowercaseletters' }), 400, /at least 3 of/);
    const withLogin = `X1!${loginFor(f.purchase).login_id}`;
    fails(await cp({ current_password: temp, new_password: withLogin, confirm_password: withLogin }), 400, /login ID/);
    fails(await cp({ current_password: temp, new_password: temp, confirm_password: temp }), 400, /different from the current/);
    fails(await cp({ current_password: temp, new_password: STRONG, confirm_password: `${STRONG}x` }), 400, /do not match/);
    fails(await cp({ current_password: temp, new_password: STRONG }), 400);

    const other = ok(await post('/auth/login', { login_id: loginFor(f.purchase).login_id, password: temp })); // 2nd session
    const changed = ok(await cp({ current_password: temp, new_password: STRONG, confirm_password: STRONG }));
    expect(changed.user.must_change_password).toBe(false);
    expect(changed.sessions_ended).toBeGreaterThanOrEqual(2);
    expect(JSON.stringify(changed)).not.toContain(STRONG);
    ok(await get('/masters/items', changed.access_token));
    ok(await post('/auth/refresh', { refresh_token: changed.refresh_token }));

    // every older session is gone, and the used temporary password cannot be used again
    fails(await get('/auth/me', t.access_token), 401);
    fails(await get('/auth/me', other.access_token), 401);
    fails(await post('/auth/refresh', { refresh_token: other.refresh_token }), 401);
    fails(await post('/auth/login', { login_id: loginFor(f.purchase).login_id, password: temp }), 401);
    const fresh = ok(await post('/auth/login', { login_id: loginFor(f.purchase).login_id, password: STRONG }));
    expect(fresh.user.must_change_password).toBe(false);

    expect(await authEvents(f.purchase)).toEqual(expect.arrayContaining([
      { event_type: 'PASSWORD_CHANGE_FAILED', reason: 'BAD_CURRENT_PASSWORD' },
      { event_type: 'PASSWORD_CHANGE_FAILED', reason: 'WEAK_PASSWORD' },
      { event_type: 'PASSWORD_CHANGED', reason: 'FORCED_AFTER_ADMIN_RESET' },
    ]));
    const revoked = (await c.query(
      `SELECT revoked_reason, count(*)::int n FROM auth_refresh_tokens WHERE employee_id=$1 GROUP BY 1`, [f.purchase],
    )).rows;
    expect(revoked.map((r) => r.revoked_reason)).toEqual(expect.arrayContaining(['PASSWORD_RESET', 'PASSWORD_CHANGED']));
  });

  it('a second reset invalidates the first temporary password', async () => {
    const adm = await login(f.admin);
    const first = ok(await post(`/admin/users/${f.sales}/reset-password`, {}, adm.access_token)).temporary_password;
    const second = ok(await post(`/admin/users/${f.sales}/reset-password`, {}, adm.access_token)).temporary_password;
    expect(second).not.toBe(first);
    fails(await post('/auth/login', { login_id: loginFor(f.sales).login_id, password: first }), 401);
    ok(await post('/auth/login', { login_id: loginFor(f.sales).login_id, password: second }));
  });

  it('self-service change (no reset): needs the current password; 5 wrong attempts = 429', async () => {
    const s = await login(f.stores);
    for (let i = 0; i < 5; i++) {
      fails(await post('/auth/change-password', { current_password: `wrong-${i}`, new_password: STRONG, confirm_password: STRONG }, s.access_token), 400);
    }
    fails(await post('/auth/change-password', { current_password: loginFor(f.stores).password, new_password: STRONG, confirm_password: STRONG }, s.access_token), 429);
    fails(await post('/auth/change-password', { current_password: 'x', new_password: STRONG, confirm_password: STRONG }), 401);
  });
});
