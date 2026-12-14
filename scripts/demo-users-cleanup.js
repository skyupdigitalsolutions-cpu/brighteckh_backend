#!/usr/bin/env node
/* eslint-disable no-console */
/**
 * One active login per department on the demo / staging company (14 Dec 2026).
 *
 *   npm run demo:users                -> DRY RUN: lists the extra BLR logins and the open work each one holds
 *   npm run demo:users -- --execute   -> moves that work to the department's demo login, then SUSPENDS the extras
 *   add --drop-emp-pur                -> also suspends EMP-PUR-01 (default: kept as the 2nd Purchase user, because the
 *                                        BR-13 supplier-return maker-checker needs a second Purchase person to authorise)
 *
 * Kept: DEMO-PUR, DEMO-SAL, DEMO-STO, DEMO-FIN, DEMO-MGT, DEMO-ADM, DEMO-ENG (+ EMP-PUR-01 unless --drop-emp-pur).
 * Integration-test logins (IT-* / FL-*) are NOT handled here: `npm run test:clean -- --execute` deletes them with their data.
 *
 * Work moved before a login is suspended (nothing is left pointing at a suspended user):
 *   - engineers: every open job whose CURRENT assignment is theirs -> reassigned to DEMO-ENG through the real API
 *     (POST /jobs/:id/assign as DEMO-PUR, reason given: new assignment row + BR02_JOB_REASSIGNED audit + bell alert).
 *   - Sales: repair quotes released / sent to them (latest revision) -> handoff moved to DEMO-SAL + audit row
 *     BR04_QUOTE_SALES_REASSIGNED (no API: the take-over endpoint is for Sales themselves).
 *   - Product enquiries they own stay as they are: the enquiry row is immutable by design, and product quotes are listed
 *     company-wide for every Sales user, so nothing disappears.
 * Suspend = employees.is_active=false + login disabled + session_version+1 + live refresh tokens revoked (sessions end now)
 * + audit EMPLOYEE_SUSPENDED_CLEANUP. Rows are never deleted (history keeps its actors). Needs the API running
 * (SEED_API_URL, default http://localhost:3000/api) and DEMO_LOGIN_PASSWORD in .env. Staging / local only.
 */
const { Client } = require('pg');

const API = process.env.SEED_API_URL || 'http://localhost:3000/api';
const PASSWORD = process.env.DEMO_LOGIN_PASSWORD;
const EXECUTE = process.argv.includes('--execute');
const DROP_EMP_PUR = process.argv.includes('--drop-emp-pur');
const KEEP = ['DEMO-PUR', 'DEMO-SAL', 'DEMO-STO', 'DEMO-FIN', 'DEMO-MGT', 'DEMO-ADM', 'DEMO-ENG', ...(DROP_EMP_PUR ? [] : ['EMP-PUR-01'])];

async function login(who) {
  const res = await fetch(`${API}/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ login_id: who, password: PASSWORD }) });
  if (!res.ok) throw new Error(`login ${who} -> ${res.status}`);
  return (await res.json()).access_token;
}

(async () => {
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL not set');
  const c = new Client({ connectionString: process.env.DATABASE_URL });
  await c.connect();
  try {
    const co = (await c.query(`SELECT id FROM legal_entities WHERE entity_code='BLR'`)).rows[0]?.id;
    if (!co) throw new Error('company BLR not found');
    const keep = Object.fromEntries((await c.query(
      `SELECT employee_code, id FROM employees WHERE company_id=$1 AND employee_code = ANY($2) AND is_active`, [co, KEEP])).rows
      .map((r) => [r.employee_code, r.id]));
    for (const k of KEEP) if (!keep[k]) throw new Error(`${k} is missing or inactive: nothing changed`);

    const extras = (await c.query(
      `SELECT e.id, e.employee_code, e.full_name, e.role_code FROM employees e
        WHERE e.company_id=$1 AND e.is_active AND e.employee_code <> ALL($2)
          AND e.employee_code NOT LIKE 'IT-%' AND e.employee_code NOT LIKE 'FL-%'
        ORDER BY e.role_code, e.employee_code`, [co, KEEP])).rows;
    const testLogins = (await c.query(
      `SELECT count(*)::int n FROM employees WHERE company_id=$1 AND is_active AND (employee_code LIKE 'IT-%' OR employee_code LIKE 'FL-%')`, [co])).rows[0].n;

    const plan = [];
    for (const e of extras) {
      const jobs = (await c.query(
        `SELECT j.id, j.job_number, j.status FROM job_assignments a JOIN service_jobs j ON j.id=a.job_id
          WHERE a.is_current AND a.engineer_id=$1 AND j.status NOT IN ('CLOSED','CANCELLED') ORDER BY j.job_number`, [e.id])).rows;
      const quotes = (await c.query(
        `SELECT h.id AS handoff_id, q.quote_number, lr.id AS revision_id, lr.quote_status FROM br04_customer_quotes q
           JOIN LATERAL (SELECT id, quote_status FROM br04_customer_quote_revisions WHERE quote_id=q.id ORDER BY revision_no DESC LIMIT 1) lr ON true
           JOIN br04_quote_sales_handoffs h ON h.quote_revision_id=lr.id
          WHERE h.assigned_sales_id=$1 AND lr.quote_status IN ('RELEASED_TO_SALES','SENT') ORDER BY q.quote_number`, [e.id])).rows;
      const enquiries = (await c.query(
        `SELECT count(*)::int n FROM br11_sales_enquiries WHERE sales_owner_id=$1 AND status NOT IN ('CANCELLED')`, [e.id])).rows[0].n;
      plan.push({ e, jobs, quotes, enquiries });
      console.log(`${e.employee_code.padEnd(12)} ${e.role_code.padEnd(15)} open jobs ${jobs.length}, open repair quotes ${quotes.length}, product enquiries owned ${enquiries}`);
    }
    console.log(`\nKept: ${KEEP.join(', ')}. Extras to suspend: ${extras.length}.`);
    if (testLogins) console.log(`Also ${testLogins} active integration-test logins (IT-* / FL-*): run \`npm run test:clean -- --execute\` to delete them.`);
    if (!EXECUTE) { console.log('\nDRY RUN: nothing changed. Re-run with --execute to apply.'); return; }
    if (!PASSWORD) throw new Error('DEMO_LOGIN_PASSWORD not set');

    // 1. engineers' open jobs -> DEMO-ENG through the API (one call per job; failures are reported, the login is then kept)
    const token = await login('DEMO-PUR');
    const failed = new Set();
    for (const { e, jobs } of plan) {
      for (const j of jobs) {
        const res = await fetch(`${API}/jobs/${j.id}/assign`, {
          method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
          body: JSON.stringify({ engineer_id: keep['DEMO-ENG'], reassignment_reason: `Demo cleanup: ${e.employee_code} login suspended (one engineer login)` }),
        });
        if (!res.ok) { failed.add(e.id); console.log(`  ! ${j.job_number} (${j.status}) not reassigned: ${res.status} ${(await res.text()).slice(0, 160)}`); }
        else console.log(`  ${j.job_number} (${j.status}) -> DEMO-ENG`);
      }
    }

    // 2. Sales handoffs + 3. suspend, one transaction
    await c.query('BEGIN');
    for (const { e, quotes } of plan) {
      if (failed.has(e.id)) { console.log(`  kept ${e.employee_code}: some jobs could not be reassigned`); continue; }
      for (const q of quotes) {
        await c.query(`UPDATE br04_quote_sales_handoffs SET assigned_sales_id=$2 WHERE id=$1`, [q.handoff_id, keep['DEMO-SAL']]);
        await c.query(
          `INSERT INTO activity_audit_log(company_id,actor_id,entity_table,entity_id,action,before_state,after_state)
           VALUES ($1,$2,'br04_quote_sales_handoffs',$3,'BR04_QUOTE_SALES_REASSIGNED',$4,$5)`,
          [co, keep['DEMO-ADM'], q.handoff_id, { assigned_sales_id: e.id, quote_revision_id: q.revision_id },
            { assigned_sales_id: keep['DEMO-SAL'], quote_revision_id: q.revision_id, reason: 'demo cleanup: one Sales login' }]);
        console.log(`  ${q.quote_number} (${q.quote_status}) -> DEMO-SAL`);
      }
      await c.query(`UPDATE employees SET is_active=false WHERE id=$1`, [e.id]);
      const cred = (await c.query(
        `UPDATE employee_credentials SET is_active=false, session_version=session_version+1 WHERE employee_id=$1 RETURNING session_version`, [e.id])).rows[0];
      await c.query(`UPDATE auth_refresh_tokens SET revoked_at=now(), revoked_reason='LOGOUT' WHERE employee_id=$1 AND revoked_at IS NULL`, [e.id]);
      await c.query(
        `INSERT INTO activity_audit_log(company_id,actor_id,entity_table,entity_id,action,before_state,after_state)
         VALUES ($1,$2,'employees',$3,'EMPLOYEE_SUSPENDED_CLEANUP',$4,$5)`,
        [co, keep['DEMO-ADM'], e.id, { is_active: true, login_active: !!cred },
          { is_active: false, login_active: false, session_version: cred?.session_version ?? null, reason: 'demo cleanup: one active login per department' }]);
      console.log(`  suspended ${e.employee_code}`);
    }
    await c.query('COMMIT');
    console.log('\nDone.');
  } catch (err) {
    await c.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    await c.end();
  }
})().catch((e) => { console.error(e.message); process.exit(1); });
