/* eslint-disable */
/**
 * Remove rows left behind by the integrity suite (test/*.e2e-spec.ts) and the UI flow suite from the
 * STAGING DB in .env. Never drops or alters tables persistently.
 *
 *   npm run test:clean              -> DRY RUN (default): shows what would be deleted / re-pointed
 *   npm run test:clean -- --execute -> applies it, in ONE transaction (all or nothing)
 *   --demo-seed                     -> instead of test rows, remove what scripts/seed-demo.js created (used by its --reset)
 *
 * What counts as test data
 *   ROOTS   = rows matching the fixture naming of test/helpers.ts (IT-<ROLE>-<RUN> employees, IT-CUST-* customers,
 *             "integrity run" items, IT-ASM-* models, IT racks, IT suppliers, company ZZB) and the UI flows (FL-*).
 *   CLOSURE = every TRANSACTIONAL row that references a root through a foreign key, directly or transitively
 *             (everything the API created for a test actor / customer / item / company).
 *
 * Rows that are never deleted through the closure
 *   CONFIG tables (calendars, counters, policies, authorities, GST rates, catalogues, templates, locations, ...): a config
 *     row is removed only when it belongs to a test COMPANY (company_id / calendar_id). Any other reference to a test row
 *     (e.g. company_policy_config.updated_by_id = a test admin who saved + restored a setting) is RE-POINTED.
 *   MASTER tables (employees, customers, equipment models, items, suppliers, racks): removed only when they match a root
 *     pattern or were CREATED by a test employee / company (created_by_id, company_id). Other references (decided_by,
 *     approved_by, ...) are re-pointed, so a demo model a test admin set a warranty term on stays.
 *   Re-point = NULL when the column allows it (and no CHECK refuses), else the company's DEMO-ADM (then any DEMO-ADM).
 *
 * Afterwards (same transaction): in-app notifications, outbox rows and audit rows whose entity no longer exists are
 * removed (they would deep-link to nothing), and the inventory balances are checked against the journal.
 *
 * Safety
 *   - Refuses to run unless DATABASE_URL host looks like staging (Neon / localhost) unless TEST_CLEAN_ALLOW_HOST is set.
 *   - User triggers (append-only / immutability guards, AFTER-maintenance) are disabled ONLY for the affected tables, ONLY
 *     inside the transaction, re-enabled and verified before COMMIT. FK constraints stay enforced throughout.
 *   - FK cycles are resolved row by row: tables are deleted in repeated passes; when no table can go, the nullable FK
 *     columns that tie the remaining closure rows together are cleared first.
 */
const { Client } = require('pg');

const EXECUTE = process.argv.includes('--execute');

const DEMO_SEED = process.argv.includes('--demo-seed');
// --demo-seed: the rows scripts/seed-demo.js made (every master it creates carries this note), not test-run rows.
const SEED_NOTE = 'demo seed v1 (scripts/seed-demo.js)';
const SEED_ROOTS = [
  { table: 'customers', where: `duplicate_review_note = '${SEED_NOTE}'` },
  { table: 'fdn_suppliers', where: `duplicate_review_note = '${SEED_NOTE}'` },
  { table: 'fdn_item_master', where: `duplicate_review_note = '${SEED_NOTE}'` },
  { table: 'assemblies', where: `duplicate_review_note = '${SEED_NOTE}'` },
];
const TEST_ROOTS = [
  { table: 'employees', where: `employee_code ~ '^(IT|FL)-[A-Z0-9-]+$'` },
  { table: 'customers', where: `customer_code ~ '^(IT|FL)-[A-Z0-9-]+$' OR customer_name ~ '^IT (Customer|other customer) [0-9A-Z]+$'` },
  { table: 'custody_locations', where: `location_code ~ '^(IT|FL)-'` },
  { table: 'assemblies', where: `assembly_code ~ '^(IT|FL)-'` },
  { table: 'fdn_item_master', where: `duplicate_review_note ~ '^(integrity run|flow run) ' OR standard_name ~ '^IT '` },
  { table: 'fdn_assembly_master', where: `standard_name ~ '^IT '` },
  { table: 'fdn_suppliers', where: `legal_name ~ '^(IT Supplier|IT Volt Components|Flow Supplier) '` },
  { table: 'br03_item_catalog_bridge', where: `item_code ~ '^IT-[0-9A-Z]+-[0-9a-f]{8}$' AND item_name ~ '^IT bridge [0-9A-Z]+$'` },
  { table: 'legal_entities', where: `entity_code = 'ZZB' AND name = 'IT test company B (integrity suite)'` },
  { table: 'auth_events', where: `employee_id IS NULL AND login_id_attempted ~ '^(IT|FL)-'` },
];
const ROOTS = DEMO_SEED ? SEED_ROOTS : TEST_ROOTS;

const CONFIG = new Set([
  '_migrations', 'br04_global_number_counters', 'br05_supplier_po_authority_policies', 'br07_test_sla_targets',
  'br08_fy_counters', 'br08_gst_rate_config', 'br09_authority_config', 'br09_sla_targets', 'br10_authority_config',
  'br10_column_masks', 'br10_permission_matrix', 'br10_report_catalogue', 'br10_role_catalogue', 'br11_company_policies',
  'calendar_holidays', 'company_number_counters', 'company_policy_config', 'fdn_code_dictionary', 'fdn_inventory_locations',
  'gst_states', 'notification_templates', 'sla_policy_rules', 'working_calendar_day_rules', 'working_calendars',
  'legal_entities',
]);
const MASTER = new Set(['employees', 'customers', 'assemblies', 'fdn_item_master', 'fdn_assembly_master', 'fdn_suppliers',
  'custody_locations', 'br03_item_catalog_bridge']);
const CONFIG_FOLLOW = new Set(['company_id', 'calendar_id']);
const MASTER_FOLLOW = new Set(['company_id', 'created_by_id', 'br01_item_id']);

const qi = (s) => '"' + s.replace(/"/g, '""') + '"';
const followable = (fk) => {
  if (fk.child === 'legal_entities') return false;
  const allow = CONFIG.has(fk.child) ? CONFIG_FOLLOW : MASTER.has(fk.child) ? MASTER_FOLLOW : null;
  return !allow || (fk.child_cols.length === 1 && allow.has(fk.child_cols[0]));
};

(async () => {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error('DATABASE_URL not set');
  const host = new URL(url).hostname;
  const allowed = /neon\.tech$|^localhost$|^127\.0\.0\.1$/.test(host) || host === process.env.TEST_CLEAN_ALLOW_HOST;
  if (!allowed) throw new Error(`refusing to run against ${host} (staging/local only; set TEST_CLEAN_ALLOW_HOST to override)`);

  const c = new Client({ connectionString: url });
  c.on('error', (e) => console.warn('pg:', e.message));
  await c.connect();
  const q = async (sql, p) => (await c.query(sql, p)).rows;
  const count = async (t) => (await q(`SELECT count(*)::int n FROM ${qi(t)}`))[0].n;

  const fks = await q(`
    SELECT con.conname, ch.relname AS child, pa.relname AS parent,
           array_agg(ca.attname::text ORDER BY k.ord) AS child_cols,
           array_agg(pa_att.attname::text ORDER BY k.ord) AS parent_cols,
           array_agg(NOT ca.attnotnull ORDER BY k.ord) AS child_nullable
      FROM pg_constraint con
      JOIN pg_class ch ON ch.oid=con.conrelid
      JOIN pg_class pa ON pa.oid=con.confrelid
      JOIN pg_namespace n ON n.oid=ch.relnamespace AND n.nspname='public'
      CROSS JOIN LATERAL unnest(con.conkey, con.confkey) WITH ORDINALITY AS k(ck, pk, ord)
      JOIN pg_attribute ca ON ca.attrelid=con.conrelid AND ca.attnum=k.ck
      JOIN pg_attribute pa_att ON pa_att.attrelid=con.confrelid AND pa_att.attnum=k.pk
     WHERE con.contype='f'
     GROUP BY con.conname, ch.relname, pa.relname`);
  const join = (fk) => fk.child_cols.map((x, i) => `ch.${qi(x)} = p.${qi(fk.parent_cols[i])}`).join(' AND ');
  const inCl = (alias, tblParam) => `${alias}.ctid = ANY (ARRAY(SELECT rid FROM _cl WHERE tbl=${tblParam}))`;

  await c.query('BEGIN');
  await c.query(`CREATE TEMP TABLE _cl (tbl text NOT NULL, rid tid NOT NULL, gen int NOT NULL, PRIMARY KEY (tbl, rid)) ON COMMIT DROP`);
  for (const r of ROOTS) await c.query(`INSERT INTO _cl SELECT $1, ctid, 0 FROM ${qi(r.table)} WHERE ${r.where} ON CONFLICT DO NOTHING`, [r.table]);

  // ---- closure (semi-naive fixpoint over followable edges)
  const follow = fks.filter(followable);
  for (let gen = 1; ; gen++) {
    const grown = new Set((await q(`SELECT DISTINCT tbl FROM _cl WHERE gen=$1`, [gen - 1])).map((r) => r.tbl));
    if (!grown.size) break;
    for (const fk of follow.filter((f) => grown.has(f.parent))) {
      await c.query(
        `INSERT INTO _cl SELECT $1, ch.ctid, $3 FROM ${qi(fk.child)} ch
          WHERE EXISTS (SELECT 1 FROM ${qi(fk.parent)} p WHERE ${join(fk)}
                          AND p.ctid = ANY (ARRAY(SELECT rid FROM _cl WHERE tbl=$2 AND gen=$4)))
         ON CONFLICT DO NOTHING`, [fk.child, fk.parent, gen, gen - 1]);
    }
  }
  const counts = await q(`SELECT tbl, count(*)::int n FROM _cl GROUP BY tbl ORDER BY tbl`);
  const inSet = new Set(counts.map((r) => r.tbl));
  const planned = counts.reduce((a, r) => a + r.n, 0);

  // ---- references from KEPT rows to closure rows (only possible through non-followed edges): re-point
  const repoints = [];
  for (const fk of fks.filter((f) => !followable(f) && inSet.has(f.parent))) {
    const n = (await q(
      `SELECT count(*)::int n FROM ${qi(fk.child)} ch
        WHERE NOT (${inCl('ch', '$1')})
          AND EXISTS (SELECT 1 FROM ${qi(fk.parent)} p WHERE ${join(fk)} AND ${inCl('p', '$2')})`, [fk.child, fk.parent]))[0].n;
    if (n) repoints.push({ fk, n });
  }

  // ---- report
  console.log(`\n${EXECUTE ? 'EXECUTE' : 'DRY RUN'} against ${host}`);
  console.log('\nRoots:');
  for (const r of ROOTS) {
    const n = (await q(`SELECT count(*)::int n FROM _cl WHERE tbl=$1 AND gen=0`, [r.table]))[0].n;
    console.log(`  ${r.table.padEnd(28)} ${String(n).padStart(6)} of ${await count(r.table)}`);
  }
  console.log(`\nRows to delete by table (${planned} total):`);
  for (const r of counts) {
    const all = await count(r.tbl);
    console.log(`  ${r.tbl.padEnd(40)} ${String(r.n).padStart(6)} of ${String(all).padStart(6)}${r.n === all ? '  (all)' : ''}`);
  }
  console.log(`\nKept rows that reference a deleted row (re-pointed: NULL, else DEMO-ADM):${repoints.length ? '' : ' none'}`);
  for (const { fk, n } of repoints) console.log(`  ${fk.child}.${fk.child_cols.join(',')} -> ${fk.parent}: ${n}`);

  if (!EXECUTE) {
    await c.query('ROLLBACK');
    console.log('\nDRY RUN — nothing changed. Re-run with --execute to apply.');
    return c.end();
  }

  // ---- apply
  const touched = [...new Set([...inSet, ...repoints.map((r) => r.fk.child),
    'user_notifications', 'notification_outbox', 'activity_audit_log'])];
  const trig = await q(
    `SELECT c.relname AS tbl, t.tgname FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid
      WHERE NOT t.tgisinternal AND t.tgenabled <> 'D' AND c.relname = ANY($1) AND c.relnamespace='public'::regnamespace`, [touched]);
  try {
    for (const t of trig) await c.query(`ALTER TABLE ${qi(t.tbl)} DISABLE TRIGGER ${qi(t.tgname)}`);

    const keeper = async (companyId) => (await q(
      `SELECT id FROM employees WHERE employee_code='DEMO-ADM' ORDER BY (company_id = $1) DESC LIMIT 1`, [companyId]))[0]?.id;
    for (const { fk } of repoints) {
      const cols = fk.child_cols.filter((x) => x !== 'company_id');
      const where = `NOT (${inCl('ch', '$1')}) AND EXISTS (SELECT 1 FROM ${qi(fk.parent)} p WHERE ${join(fk)} AND ${inCl('p', '$2')})`;
      const nullable = fk.child_cols.every((x, i) => x === 'company_id' || fk.child_nullable[i]);
      await c.query('SAVEPOINT rp');
      try {
        if (!nullable) throw new Error('not nullable');
        await c.query(`UPDATE ${qi(fk.child)} ch SET ${cols.map((x) => `${qi(x)} = NULL`).join(', ')} WHERE ${where}`, [fk.child, fk.parent]);
        await c.query('RELEASE SAVEPOINT rp');
      } catch (e) {
        await c.query('ROLLBACK TO SAVEPOINT rp');
        if (fk.parent !== 'employees' || cols.length !== 1) throw new Error(`cannot re-point ${fk.child}.${cols} (${e.message})`);
        const rows = await q(`SELECT ch.ctid::text AS rid, ${fk.child_cols.includes('company_id') ? 'ch.company_id' : 'NULL::uuid AS company_id'} FROM ${qi(fk.child)} ch WHERE ${where}`, [fk.child, fk.parent]);
        for (const r of rows) {
          const k = await keeper(r.company_id);
          if (!k) throw new Error(`no DEMO-ADM to re-point ${fk.child}.${cols[0]} to`);
          await c.query(`UPDATE ${qi(fk.child)} SET ${qi(cols[0])} = $1 WHERE ctid = $2::tid`, [k, r.rid]);
        }
      }
    }

    // delete in passes; break FK cycles by clearing nullable intra-closure references when stuck
    // Child-first order over the table-level FK graph; a cycle is broken by taking its table with the fewest closure rows
    // (row-level FK failures inside a cycle are retried in later passes).
    const n = Object.fromEntries(counts.map((r) => [r.tbl, r.n]));
    const edges = fks.filter((f) => inSet.has(f.child) && inSet.has(f.parent) && f.child !== f.parent);
    const order = [];
    for (const rest = new Set(inSet); rest.size;) {
      let leaf = [...rest].filter((t) => !edges.some((e) => e.parent === t && rest.has(e.child)));
      if (!leaf.length) leaf = [[...rest].sort((a, b) => n[a] - n[b])[0]];
      leaf.sort().forEach((t) => { order.push(t); rest.delete(t); });
    }
    const left = new Set(inSet);
    let deleted = 0;
    while (left.size) {
      let progress = false;
      for (const t of order.filter((x) => left.has(x))) {
        await c.query('SAVEPOINT d');
        try {
          const r = await c.query(`DELETE FROM ${qi(t)} WHERE ctid = ANY (ARRAY(SELECT rid FROM _cl WHERE tbl=$1))`, [t]);
          await c.query('RELEASE SAVEPOINT d');
          deleted += r.rowCount; left.delete(t); progress = true;
        } catch (e) {
          await c.query('ROLLBACK TO SAVEPOINT d');
          if (e.code !== '23503') throw e; // only FK ordering failures are retried
        }
      }
      if (progress) continue;
      let cleared = 0;
      for (const fk of fks.filter((f) => left.has(f.child) && left.has(f.parent))) {
        const cols = fk.child_cols.filter((x) => x !== 'company_id');
        if (!cols.length || !fk.child_cols.every((x, i) => x === 'company_id' || fk.child_nullable[i])) continue;
        const old = (await q(
          `SELECT ch.ctid::text AS rid FROM ${qi(fk.child)} ch WHERE ${inCl('ch', '$1')}
              AND EXISTS (SELECT 1 FROM ${qi(fk.parent)} p WHERE ${join(fk)} AND ${inCl('p', '$2')})`, [fk.child, fk.parent])).map((r) => r.rid);
        if (!old.length) continue;
        await c.query('SAVEPOINT cy');
        try {
          const neu = (await q(`UPDATE ${qi(fk.child)} SET ${cols.map((x) => `${qi(x)} = NULL`).join(', ')}
                                 WHERE ctid = ANY ($1::tid[]) RETURNING ctid::text AS rid`, [old])).map((r) => r.rid);
          await c.query(`DELETE FROM _cl WHERE tbl=$1 AND rid = ANY ($2::tid[])`, [fk.child, old]);
          await c.query(`INSERT INTO _cl SELECT $1, x::tid, -1 FROM unnest($2::text[]) x`, [fk.child, neu]);
          await c.query('RELEASE SAVEPOINT cy');
          cleared += neu.length;
        } catch (e) {
          await c.query('ROLLBACK TO SAVEPOINT cy');
          if (!['23514', '23502'].includes(e.code)) throw e; // a CHECK / NOT NULL needs this column: try another edge
        }
      }
      if (!cleared) throw new Error(`stuck: cannot delete ${[...left].join(', ')}`);
      console.log(`  (cycle) cleared ${cleared} intra-closure reference(s)`);
    }
    if (deleted !== planned) throw new Error(`deleted ${deleted} but planned ${planned}`);

    // dangling alerts / outbox / audit: their entity row no longer exists
    let dangling = 0;
    for (const t of ['user_notifications', 'notification_outbox', 'activity_audit_log']) {
      const ents = (await q(`SELECT DISTINCT entity_table FROM ${qi(t)} WHERE entity_id IS NOT NULL AND entity_table IS NOT NULL`)).map((r) => r.entity_table);
      for (const e of ents) {
        const ok = (await q(`SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name=$1 AND column_name='id'`, [e])).length;
        if (!ok) continue;
        const r = await c.query(`DELETE FROM ${qi(t)} x WHERE x.entity_table=$1 AND NOT EXISTS (SELECT 1 FROM ${qi(e)} y WHERE y.id = x.entity_id)`, [e]);
        dangling += r.rowCount;
      }
    }

    for (const t of trig) await c.query(`ALTER TABLE ${qi(t.tbl)} ENABLE TRIGGER ${qi(t.tgname)}`);
    const still = await q(
      `SELECT count(*)::int n FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid
        WHERE NOT t.tgisinternal AND t.tgenabled = 'D' AND c.relname = ANY($1) AND t.tgname = ANY($2)`,
      [trig.map((t) => t.tbl), trig.map((t) => t.tgname)]);
    if (still[0].n) throw new Error(`${still[0].n} trigger(s) still disabled`);

    // ledger sanity: on-hand balances must equal the journal for every remaining (company, item, location)
    const drift = await q(`
      WITH j AS (
        SELECT company_id, item_id, loc, sum(q) q FROM (
          SELECT company_id, item_id, to_location_id loc, qty q FROM fdn_inventory_journal WHERE to_location_id IS NOT NULL
          UNION ALL SELECT company_id, item_id, from_location_id, -qty FROM fdn_inventory_journal WHERE from_location_id IS NOT NULL) s
        GROUP BY 1, 2, 3)
      SELECT count(*)::int n FROM fdn_inventory_balances b
        LEFT JOIN j ON j.company_id=b.company_id AND j.item_id=b.item_id AND j.loc=b.location_id
       WHERE b.qty_on_hand <> coalesce(j.q, 0)`).catch((e) => [{ n: `not checked (${e.message})` }]);

    await c.query('COMMIT');
    console.log(`\nCOMMITTED: deleted ${deleted} closure rows + ${dangling} dangling alert / outbox / audit rows; `
      + `re-pointed ${repoints.reduce((a, r) => a + r.n, 0)} reference(s); ${trig.length} triggers re-enabled. `
      + `Balance rows that differ from the journal: ${drift[0].n}.`);
  } catch (e) {
    await c.query('ROLLBACK');
    console.error('\nROLLED BACK — nothing changed:', e.message);
    process.exitCode = 1;
  }
  await c.end();
})().catch((e) => { console.error(e.message); process.exit(1); });
