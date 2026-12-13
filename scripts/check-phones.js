/* eslint-disable */
/**
 * Read-only report: customer / supplier phone numbers that fail the Indian mobile rule (12 Dec 2026; same rule as
 * src/common/validation/indian-mobile.ts: 10 digits starting 6-9, optional +91 / 0, spaces and dashes allowed).
 * The API now refuses such values on create / edit; rows saved before the rule are listed here so they can be corrected
 * (customers: Sales, while pending / rejected; suppliers: no edit path exists yet -- see the output note).
 *
 *   npm run phones:check
 */
const { Client } = require('pg');

const RE = /^(?:\+91|0)?[6-9][0-9]{9}$/;
const ok = (v) => RE.test(String(v).trim().replace(/[\s-]+/g, ''));

(async () => {
  const c = new Client({ connectionString: process.env.DATABASE_URL });
  await c.connect();
  const bad = [];
  const cust = (await c.query(`SELECT l.entity_code, c.customer_code AS code, c.customer_name AS name, c.status, c.mobile, c.whatsapp
                                 FROM customers c JOIN legal_entities l ON l.id = c.company_id
                                WHERE c.mobile IS NOT NULL OR c.whatsapp IS NOT NULL ORDER BY 1, 2`)).rows;
  const sup = (await c.query(`SELECT 'ALL' AS entity_code, supplier_code AS code, legal_name AS name, status, mobile, whatsapp
                                FROM fdn_suppliers WHERE mobile IS NOT NULL OR whatsapp IS NOT NULL ORDER BY 2`)).rows;
  for (const [kind, rows] of [['customer', cust], ['supplier', sup]]) {
    for (const r of rows) {
      for (const f of ['mobile', 'whatsapp']) {
        if (r[f] && !ok(r[f])) bad.push({ kind, company: r.entity_code, code: r.code, name: r.name, status: r.status, field: f, value: r[f] });
      }
    }
  }
  await c.end();
  console.log(`Checked ${cust.length} customer(s) and ${sup.length} supplier(s) with a phone. Invalid: ${bad.length}.`);
  for (const b of bad) console.log(`  ${b.kind} ${b.code} "${b.name}" [${b.status}] ${b.field} = "${b.value}"`);
})().catch((e) => { console.error(e.message || e); process.exit(1); });
