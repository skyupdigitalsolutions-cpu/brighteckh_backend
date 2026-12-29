/* eslint-disable */
/**
 * DEV/STAGING ONLY: a small, realistic demo dataset so every role's pages show data without thousands of rows.
 *
 *   npm run seed:demo             API running on SEED_API_URL (default http://localhost:3000/api); .env has DATABASE_URL +
 *                                 DEMO_LOGIN_PASSWORD. Skips (prints counts) when the seed is already present.
 *   npm run seed:demo -- --reset  removes this seed's rows first (scripts/test-clean.js --demo-seed --execute), then seeds.
 *
 * What it creates (all through the REAL API as the demo logins, so every guard / trigger / counter / ledger rule applies):
 *   masters   20 customers (18 approved, 2 pending), 15 suppliers, 14 items with HSN codes, 6 equipment models (2 with own
 *             warranty terms). Every master row carries duplicate_review_note = NOTE: that note is how --reset finds them.
 *   repair    12 jobs: unassigned, awaiting custody, inspecting, report to review, quote with customer, parts on order
 *             (supplier PO acknowledged), in repair, ready to dispatch, dispatched + invoiced, closed (paid), on hold, cancelled.
 *   sales     enquiry, quote to price, quote with customer, quote rejected, order awaiting verification, order with a
 *             confirmed advance, reserved order, part-delivered, delivered + invoiced, closed (paid), invoice cancelled by a
 *             credit note.
 *   alerts    the API writes them (assignment, review, release, PO, dispatch ...); reminders run once; a BR-10 grant waits
 *             for Management's approval. The System Admin's one alert is written through ntf_alert (the DB's own writer).
 *
 * Never changes client-confirmed config (policies, GST rates, warranty defaults, entity invoicing profile). If something the
 * seed needs is not configured (e.g. the company invoicing profile), that part is skipped and reported, never invented.
 * Refuses to run against anything but Neon staging / localhost.
 */
const { Client } = require('pg');
const { randomUUID } = require('crypto');
const { execFileSync } = require('child_process');
const path = require('path');

const API = process.env.SEED_API_URL || 'http://localhost:3000/api';
const PASSWORD = process.env.DEMO_LOGIN_PASSWORD;
const RESET = process.argv.includes('--reset');
const NOTE = 'demo seed v1 (scripts/seed-demo.js)';

// ------------------------------------------------------------------ data
const CUSTOMERS = [
  // [name, city / address, state, PAN body (5 letters + 4 digits + letter), mobile, contact, credit days, approved]
  ['Bhadra Paper Mills Ltd', 'Plot 42, KIADB Industrial Area, Bommasandra, Bengaluru 560099', '29', 'AAKCK4821P', '9845012471', 'Ramesh Gowda', 30, true],
  ['Vijayanagar Steel Fabricators', 'Survey 118, Peenya 2nd Stage, Bengaluru 560058', '29', 'AADFD7315Q', '9880234516', 'Suresh Hegde', 45, true],
  ['Nandi Food Processing Pvt Ltd', '7A Hosur Road Industrial Estate, Bengaluru 560068', '29', 'AAJCS2290L', '9900345127', 'Anitha Rao', 30, true],
  ['Tungabhadra Sugars Ltd', 'Munirabad Road, Hosapete, Vijayanagara 583201', '29', 'AABCT6612M', '9448456238', 'Basavaraj Patil', 30, true],
  ['Mysore Precision Castings', 'Hebbal Industrial Area, Mysuru 570016', '29', 'AAGFM3384K', '9741567349', 'Prakash Shetty', 30, true],
  ['Malnad Agro Processors', 'KSSIDC Estate, Shivamogga 577204', '29', 'AAFCM8857R', '9620678450', 'Shilpa N', 15, true],
  ['Sri Rangam Textiles Ltd', 'SIDCO Industrial Estate, Ambattur, Chennai 600098', '33', 'AABCC5521D', '9840789561', 'Karthik Subramanian', 30, true],
  ['Kongu Spinning Mills', 'SIPCOT Perundurai, Erode 638052', '33', 'AAHCK9043F', '9443890672', 'Senthil Kumar', 45, true],
  ['Hosur Auto Components Pvt Ltd', 'SIPCOT Phase II, Hosur 635109', '33', 'AAKCH1176G', '9786901783', 'Lakshmi Narayanan', 30, true],
  ['Pune Forgings & Engineering', 'MIDC Bhosari, Pune 411026', '27', 'AADCP4408H', '9822012894', 'Amit Kulkarni', 30, true],
  ['Nashik Bottling Co', 'MIDC Ambad, Nashik 422010', '27', 'AAECN6739J', '9890123905', 'Sneha Deshpande', 30, true],
  ['Deccan Pharma Packaging', 'IDA Patancheru, Sangareddy 502319', '36', 'AAFCD2257K', '9848234016', 'Venkat Reddy', 30, true],
  ['Godavari Cement Works', 'Nadikudi Road, Nalgonda 508001', '36', 'AABCG8864L', '9849345127', 'Srinivas Rao', 60, true],
  ['Kochi Marine Exports', 'Cochin SEZ, Kakkanad, Kochi 682037', '32', 'AAGCK3315M', '9847456238', 'Thomas Mathew', 30, true],
  ['Palakkad Rubber Products', 'Kanjikode Industrial Area, Palakkad 678621', '32', 'AAHCP5592N', '9946567349', 'Rajesh Menon', 30, true],
  ['Bidar Ceramics Pvt Ltd', 'KIADB Kolhar, Bidar 585403', '29', 'AAJCB7728P', '9535678450', 'Mohammed Irfan', 30, true],
  ['Hubli Machine Tools', 'Gokul Road Industrial Estate, Hubballi 580030', '29', 'AAKCH4461Q', '9686789561', 'Vinayak Kulkarni', 30, true],
  ['Mangalore Fisheries Cold Chain', 'Baikampady Industrial Area, Mangaluru 575011', '29', 'AALCM9935R', '9743890672', 'Ashwin Pai', 30, true],
  ['Shree Ganesh Plastics', 'Doddaballapura Industrial Area, Bengaluru Rural 561203', '29', 'AAMCS1187S', '9611901783', 'Ganesh Murthy', 30, false],
  ['Vijaya Engineering Works', 'Industrial Suburb, Yeshwanthpur, Bengaluru 560022', '29', null, '9535012894', 'Vijay Kumar', 0, false], // no GSTIN (cash-bill customer)
];
const SUPPLIERS = [
  ['Elecon Components Pvt Ltd', '29', 'AAECE3104A', '9845100201', 'Capacitors, fuses, passive components', 5],
  ['Sri Venkateswara Electronics', '29', 'AAFFS5527B', '9880200302', 'Drive spares, IGBT modules', 7],
  ['Bharat Drive Spares', '27', 'AAGCB7741C', '9822300403', 'AC drive control boards, fans', 10],
  ['Shakti Power Semiconductors', '33', 'AAHCS2268D', '9840400504', 'Thyristors, diodes, IGBTs', 12],
  ['Raj Industrial Automation', '29', 'AAJCR4495E', '9900500605', 'PLC I/O modules, relays', 6],
  ['Kumar Cables & Wires', '29', 'AAKFK6612F', '9448600706', 'Control cables, lugs', 3],
  ['Precision Bearings Agency', '33', 'AALCP8839G', '9443700807', 'Motor bearings, seals', 8],
  ['Omega Encoders India', '27', 'AAMCO1156H', '9890800908', 'Encoders, feedback devices', 14],
  ['Sunrise Display Systems', '36', 'AANCS3383J', '9848901009', 'HMI panels, displays', 15],
  ['Coastal Electricals', '32', 'AAOCC5510K', '9847002110', 'Contactors, MCCBs', 4],
  ['Apex Thermal Solutions', '29', 'AAPCA7737L', '9741103211', 'Heat sinks, cooling fans', 9],
  ['Nandi Transformers', '29', 'AAQCN9964M', '9620204312', 'Control transformers, chokes', 11],
  ['Vertex Test Instruments', '27', 'AARCV2281N', '9822305413', 'Calibration, test equipment', 20],
  ['Southern Hydraulics', '33', 'AASCS4418P', '9786406514', 'Hydraulic seals, valves', 10],
  ['Metro Fasteners & Tools', '29', 'AATCM6645Q', '9535507615', 'Fasteners, tools, consumables', 2],
];
const ITEMS = [
  // [name, HSN, short description, price paise (resale), list paise]
  ['DC bus capacitor 470uF 450V', '85322200', '470uF 450V 105C snap-in', 185000, 210000],
  ['Semiconductor fuse 63A 690V', '85361010', '63A 690V aR square body', 240000, 265000],
  ['Interface relay module 24V DC 4-channel', '85364900', '24V DC coil, 4 x SPDT 6A, DIN rail', 325000, 360000],
  ['IGBT module 1200V 100A', '85412900', 'Dual IGBT half-bridge, 62mm', 1150000, 1290000],
  ['Cooling fan 120mm 24V DC', '84145930', '120x120x38mm ball bearing', 95000, 110000],
  ['Control transformer 230/24V 100VA', '85043100', 'Panel-mount, dual bobbin', 165000, 180000],
  ['Incremental encoder 1024 PPR', '90318000', '10-30V HTL, 10mm shaft', 780000, 850000],
  ['Contactor 25A 3-pole 230V AC coil', '85364900', 'AC-3 11kW', 210000, 235000],
  ['Thyristor module 1600V 90A', '85413010', 'Dual SCR module', 640000, 700000],
  ['Braking resistor 100 ohm 1kW', '85331000', 'Aluminium housed', 285000, 320000],
  ['Gate driver board for 7.5kW drive', '85371000', 'OEM-equivalent driver PCB', 1450000, 1600000],
  ['Current sensor 200A Hall effect', '90303900', 'Closed loop, +-15V', 420000, 465000],
  ['Deep groove ball bearing 6205-2RS', '84821011', 'Sealed, 25x52x15mm', 32000, 38000],
  ['Thermal paste 100g', '34039900', 'Silicone heat-sink compound', 45000, 52000],
];
const MODELS = [
  // [name, OEM compatibility, warranty months (null = default 3)]
  ['AC Drive 7.5 kW (V/f + vector)', 'ABB ACS550 / Siemens G120 class', 6],
  ['Servo Drive 2 kW', 'Yaskawa Sigma-5 / Delta ASDA class', null],
  ['DC Drive 55 kW', 'Siemens 6RA70 class', null],
  ['Soft Starter 37 kW', 'Schneider ATS48 class', 12],
  ['PLC CPU with I/O rack', 'Allen-Bradley CompactLogix class', null],
  ['HMI Panel 10 inch', 'Siemens KTP1000 class', null],
];

// ------------------------------------------------------------------ helpers
const ALNUM = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ';
/** A GSTIN with the real check character (state + PAN + entity 1 + Z + check). */
function gstin(state, pan) {
  const body = `${state}${pan}1Z`;
  let sum = 0;
  for (let i = 0; i < body.length; i++) {
    const p = ALNUM.indexOf(body[i]) * (i % 2 ? 2 : 1);
    sum += Math.floor(p / 36) + (p % 36);
  }
  return body + ALNUM[(36 - (sum % 36)) % 36];
}
// `who` = a demo login id (or null); its access token is fetched on first use and renewed every 10 minutes (tokens last 15).
const sessions = {};
async function tokenOf(who) {
  const s = sessions[who];
  if (s && Date.now() - s.at < 10 * 60 * 1000) return s.token;
  const res = await fetch(`${API}/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ login_id: who, password: PASSWORD }) });
  if (!res.ok) throw new Error(`login ${who} -> ${res.status}`);
  sessions[who] = { token: (await res.json()).access_token, at: Date.now() };
  return sessions[who].token;
}
async function call(method, p, who, body, headers = {}) {
  const token = who ? await tokenOf(who) : null;
  const res = await fetch(`${API}${p}`, {
    method,
    headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${p} -> ${res.status}: ${text}`);
  return text ? JSON.parse(text) : null;
}
const idem = () => ({ 'Idempotency-Key': `demo-seed-${randomUUID()}` });
const iso = (d = new Date()) => d.toISOString();

(async () => {
  if (!PASSWORD) throw new Error('DEMO_LOGIN_PASSWORD is not set in .env');
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error('DATABASE_URL not set');
  const host = new URL(url).hostname;
  if (!/neon\.tech$|^localhost$|^127\.0\.0\.1$/.test(host)) throw new Error(`refusing to seed ${host} (staging/local only)`);

  const c = new Client({ connectionString: url });
  c.on('error', (e) => console.warn(`pg client error: ${e.message}`));
  await c.connect();
  const one = async (sql, p) => (await c.query(sql, p)).rows[0];

  const existing = (await one(`SELECT count(*)::int n FROM customers WHERE duplicate_review_note=$1`, [NOTE])).n;
  if (existing && !RESET) {
    console.log(`Demo seed already present (${existing} customers carry the seed note). Pass --reset to re-apply it.`);
    return c.end();
  }
  let db = c;
  if (existing && RESET) {
    await c.end();
    console.log('Removing the previous demo seed ...');
    execFileSync(process.execPath, [path.join(__dirname, 'test-clean.js'), '--demo-seed', '--execute'], { stdio: 'inherit' });
    db = new Client({ connectionString: url });
    db.on('error', (e) => console.warn(`pg client error: ${e.message}`));
    await db.connect();
  }
  const q1 = async (sql, p) => (await db.query(sql, p)).rows[0];
  const qa = async (sql, p) => (await db.query(sql, p)).rows;

  const co = await q1(`SELECT id FROM legal_entities WHERE entity_code='BLR'`);
  const emp = Object.fromEntries((await qa(`SELECT employee_code, id FROM employees WHERE company_id=$1 AND employee_code LIKE 'DEMO-%'`, [co.id]))
    .map((r) => [r.employee_code, r.id]));
  for (const k of ['DEMO-PUR', 'DEMO-SAL', 'DEMO-STO', 'DEMO-FIN', 'DEMO-MGT', 'DEMO-ADM', 'DEMO-ENG', 'DEMO-ENG2', 'DEMO-ENG3']) {
    if (!emp[k]) throw new Error(`login ${k} missing (run the older demo seeds that create the DEMO-* logins)`);
  }
  const T = {};
  for (const k of ['DEMO-PUR', 'DEMO-SAL', 'DEMO-STO', 'DEMO-FIN', 'DEMO-ADM', 'DEMO-ENG', 'DEMO-ENG2', 'DEMO-ENG3']) { await tokenOf(k); T[k] = k; }
  const P = 'DEMO-PUR'; const S = 'DEMO-SAL'; const STO = 'DEMO-STO'; const F = 'DEMO-FIN'; const ADM = 'DEMO-ADM';
  const ENG = [['DEMO-ENG', T['DEMO-ENG']], ['DEMO-ENG2', T['DEMO-ENG2']], ['DEMO-ENG3', T['DEMO-ENG3']]];
  const dates = await q1(`SELECT to_char(br08_local_today($1),'YYYY-MM-DD') today, to_char(br08_local_today($1)+30,'YYYY-MM-DD') validity`, [co.id]);
  const out = { skipped: [] };

  // one uploaded photo, reused as evidence
  const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
  const form = new FormData();
  form.append('file', new Blob([PNG], { type: 'image/png' }), 'demo-evidence.png');
  const up = await (await fetch(`${API}/uploads`, { method: 'POST', headers: { Authorization: `Bearer ${await tokenOf(P)}` }, body: form })).json();
  const FILE = up.file_uri;

  // ================================================================== masters
  const cust = [];
  for (const [name, addr, state, pan, mobile, contact, credit, approve] of CUSTOMERS) {
    const r = await call('POST', '/customers', S, {
      customer_name: name, billing_address: addr, state_code: state, contact_person: contact, mobile: `+91 ${mobile.slice(0, 5)} ${mobile.slice(5)}`,
      primary_email: `purchase@${name.toLowerCase().replace(/[^a-z]+/g, '').slice(0, 18)}.example`,
      ...(pan ? { gstin: gstin(state, pan), pan } : {}), ...(credit ? { credit_days: credit } : {}), duplicate_review_note: NOTE,
    });
    if (approve) await call('POST', `/customers/${r.id}/approve`, P, { note: 'KYC and GSTIN checked' });
    cust.push({ ...r, name, addr, approved: approve });
  }
  const sup = [];
  for (const [name, state, pan, mobile, scope, lead] of SUPPLIERS) {
    sup.push(await call('POST', '/suppliers', P, {
      legal_name: name, gstin: gstin(state, pan), state_code: state, pan, contact_person: 'Sales desk', mobile: `+91 ${mobile}`,
      email: `sales@${name.toLowerCase().replace(/[^a-z]+/g, '').slice(0, 18)}.example`, address: `${name}, ${state === '29' ? 'Bengaluru' : 'India'}`,
      material_scope: scope, lead_time_days: lead, payment_terms: '30 days', duplicate_review_note: NOTE,
    }));
  }
  const classes = await qa(`SELECT cc, ss, tt FROM fdn_code_dictionary WHERE kind='ITEM' AND is_active ORDER BY cc, ss, tt`);
  if (!classes.length) throw new Error('no active ITEM class in the code dictionary');
  const items = [];
  for (const [i, [name, hsn, desc, price, list]] of ITEMS.entries()) {
    const k = classes[i % classes.length];
    const it = await call('POST', '/masters/items', P, {
      record_type: 'COMPONENT', standard_name: name, short_description: desc, cc: k.cc, ss: k.ss, tt: k.tt, base_uom: 'NOS',
      use_case: 'Repair spares and direct sale', stock_flag: 'STOCK', hsn_tax: hsn, duplicate_review_note: NOTE,
    });
    await call('POST', `/masters/items/${it.id}/approve`, P);
    const bridge = await q1(`SELECT id FROM br03_item_catalog_bridge WHERE br01_item_id=$1`, [it.id]);
    items.push({ ...it, name, price, list, bridgeId: bridge.id });
  }
  const models = [];
  for (const [name, oem, months] of MODELS) {
    const m = await call('POST', '/equipment-models', P, { assembly_name: `${name} (${oem})`, repairable: true, saleable: false, duplicate_review_note: NOTE });
    // approved at creation since 059 (B-161): Purchase-created models need no approve call
    if (months) await call('PUT', `/admin/settings/warranty-terms/${m.id}`, ADM, { warranty_months: months });
    models.push(m);
  }
  const rack = await q1(`SELECT id FROM custody_locations WHERE company_id=$1 AND is_active ORDER BY location_code LIMIT 1`, [co.id]);
  const main = await q1(`SELECT id FROM fdn_inventory_locations WHERE company_id=$1 AND role='MAIN_STORE' ORDER BY code LIMIT 1`, [co.id]);
  // opening stock for the resale items (ledger receipt; the GRN path is shown by the material job)
  for (const it of items.slice(0, 8)) {
    await call('POST', '/inventory/receipts', P, { company_id: co.id, item_id: it.id, uom: 'NOS', qty: 40, to_location_id: main.id, reference_id: randomUUID() }, idem());
  }
  out.masters = { customers: cust.length, suppliers: sup.length, items: items.length, equipment_models: models.length };

  // ================================================================== repair jobs
  const profile = await call('GET', '/br08/entity-profile', ADM).catch(() => null);
  const canInvoice = !!(profile && profile.gstin && profile.registered_address && profile.bank_name && profile.bank_account_no && profile.bank_ifsc);
  if (!canInvoice) out.skipped.push('repair + product invoices: the BLR invoicing profile (GSTIN / address / bank) is incomplete -- not invented');

  const jobs = {};
  /** JIN with `n` units of `model` for customer `ci` -> verified Job IDs. */
  const intake = async (ci, model, n, dc) => {
    const jin = await call('POST', '/inward-receipts', P, {
      customer_id: cust[ci].id, receipt_at: iso(), receipt_channel: 'COURIER', courier_awb: `AWB-${dc}`, customer_dc_number: dc,
    });
    const g = await call('POST', `/inward-receipts/${jin.id}/equipment-groups`, P, { assembly_id: models[model].id, quantity_received: n });
    const ex = await call('POST', `/equipment-groups/${g.id}/expand`, P, { location_id: rack.id, custodian_id: emp['DEMO-PUR'] });
    const res = [];
    for (const [i, u] of ex.units.entries()) {
      await call('PATCH', `/equipment-units/${u.id}`, P, { serial_number: `SN${dc.replace(/\D/g, '')}${i + 1}`, reported_fault: ['Trips on overvoltage under load', 'No display, no output', 'Overheating alarm after 20 min', 'Intermittent encoder fault'][i % 4] });
      await call('POST', `/equipment-units/${u.id}/photos`, P, { file_uri: FILE, file_name: 'unit.png' });
      res.push((await call('POST', `/equipment-units/${u.id}/verify`, P)).job);
    }
    return res;
  };
  const assign = (job, e) => call('POST', `/jobs/${job.id}/assign`, P, { engineer_id: emp[e] });
  const tok = (e) => T[e];
  const inspect = async (job, e, submit = true, accept = true) => {
    await call('POST', `/jobs/${job.id}/custody-ack`, tok(e), { condition_note: 'Received sealed, no visible damage' });
    const sess = await call('POST', `/jobs/${job.id}/inspection-sessions`, tok(e));
    if (!submit) return;
    await call('POST', `/inspection-sessions/${sess.id}/stop`, tok(e));
    const rep = await call('POST', `/jobs/${job.id}/inspection-reports`, tok(e));
    await call('POST', `/inspection-reports/${rep.id}/media`, tok(e), { media_type: 'PHOTO', file_uri: FILE, file_name: 'inspection.png' });
    await call('POST', `/inspection-reports/${rep.id}/submit`, tok(e), { inspection_description: 'DC bus capacitors bulged; driver section healthy', outcome: 'REPAIR_REQUIRED' });
    if (accept) await call('POST', `/inspection-reports/${rep.id}/review`, P, { decision: 'ACCEPT' });
  };
  /** Quote -> released -> sent. With `authorise` (engineer `e`): the engineer first requests 2 DC bus capacitors (in stock),
   *  the quote carries them + the repair service, the customer accepts by email, Purchase authorises, rechecks stock,
   *  releases, reserves and issues the parts (the engineer acknowledges them in repairAndTest). */
  const quoteJob = async (job, rupees, authorise, e) => {
    let mr = null;
    if (authorise) {
      mr = await call('POST', `/jobs/${job.id}/material-requests`, tok(e), { priority: 'NORMAL' });
      await call('POST', `/material-requests/${mr.id}/lines`, tok(e), { item_bridge_id: items[0].bridgeId, quantity: 2 });
      await call('POST', `/material-requests/${mr.id}/submit`, tok(e));
      await call('POST', `/material-requests/${mr.id}/start-processing`, P);
      await call('POST', `/jobs/${job.id}/stock-checks`, P, { material_request_id: mr.id });
    }
    const parts = authorise ? 2 * 1850 : 0;
    const qt = await call('POST', `/jobs/${job.id}/quotes`, P, {
      quote_type: 'ITEM', valid_until: dates.validity,
      lines: [
        ...(authorise ? [{ line_type: 'MATERIAL', line_description: items[0].name, quantity: 2, uom: 'NOS', net_unit_price_pre_tax: 1850 }] : []),
        { line_type: 'REPAIR_SERVICE', line_description: 'Drive repair, component-level, with full-load test', quantity: 1, uom: 'NOS', net_unit_price_pre_tax: rupees },
      ],
    });
    await call('POST', `/quotes/${qt.id}/release-to-sales`, P, { assigned_sales_id: emp['DEMO-SAL'] });
    await call('POST', `/quotes/${qt.id}/send`, S);
    if (!authorise) return qt;
    await call('POST', `/jobs/${job.id}/quote-responses`, S, { br04_quote_revision_id: qt.revision.id, response_type: 'ACCEPTED', response_channel: 'EMAIL' });
    const o = await call('POST', `/jobs/${job.id}/customer-authority`, P, {
      authority_type: 'EMAIL_AUTHORISATION', customer_email_sender: 'maintenance@customer.example', customer_email_received_at: iso(),
    });
    await call('POST', `/customer-authority/${o.id}/verify`, P, {});
    const resp = (await call('GET', `/jobs/${job.id}/quote-responses`, P))[0];
    const alloc = await call('POST', `/jobs/${job.id}/order-allocations`, P, { order_id: o.id, quote_revision_ref_id: resp.quote_revision_id, allocated_pre_tax: rupees + parts });
    await call('POST', `/order-allocations/${alloc.id}/verify`, P);
    await call('POST', `/jobs/${job.id}/authorisations`, P, { order_job_allocation_id: alloc.id });
    const rc = (await call('POST', `/jobs/${job.id}/stock-rechecks`, P, { material_request_id: mr.id })).lines[0];
    await call('POST', `/jobs/${job.id}/release`, P, { release_notes: 'Customer approved by email; parts from stock' });
    const r = await call('POST', `/jobs/${job.id}/reservations`, P, { stock_recheck_line_id: rc.id, reserved_quantity: 2 });
    job.issueId = (await call('POST', `/jobs/${job.id}/material-issues`, P, { br05_material_reservation_id: r.id })).id;
    return qt;
  };
  const repairAndTest = async (job, e, finish = true) => {
    if (job.issueId) await call('POST', `/material-issues/${job.issueId}/acknowledge`, tok(e), {});
    const rs = await call('POST', `/jobs/${job.id}/repair-sessions`, tok(e));
    if (!finish) return;
    await call('POST', `/repair-sessions/${rs.id}/stop`, tok(e));
    await call('POST', `/jobs/${job.id}/repair-report`, tok(e), { work_performed: 'Replaced DC bus capacitors, cleaned heat sink, re-applied thermal paste' });
    const tr = await call('POST', `/jobs/${job.id}/test-runs`, tok(e), { test_procedure: 'Full-load run 30 min at rated current' });
    await call('POST', `/test-runs/${tr.id}/result`, tok(e), { result: 'PASS', observations: 'No trips; heat-sink temperature 58 C' });
    await call('POST', `/jobs/${job.id}/technical-handoff`, tok(e), { note: 'Ready for dispatch' });
    await call('POST', `/jobs/${job.id}/dispatch-release`, P, { note: 'Released to customer' });
  };
  const dispatch = async (job, ci) => {
    const b = await call('POST', '/dispatch-batches', P, {
      customer_id: cust[ci].id, carrier_name: 'VRL Logistics', destination_address: cust[ci].addr, job_ids: [job.id],
    });
    await call('POST', `/dispatch-batches/${b.id}/dispatch`, P, { carrier_reference: `VRL${String(Date.now()).slice(-8)}` });
    const t = await q1(`SELECT dispatched_at + (now() - dispatched_at) / 2 AS t FROM br08_dispatch_batches WHERE id=$1`, [b.id]);
    await call('POST', `/dispatch-batches/${b.id}/proof-of-delivery`, P, { received_by_name: 'Stores in-charge', received_at: t.t.toISOString(), pod_document_uri: FILE });
    return b;
  };

  const [j1] = await intake(0, 0, 1, 'KVP/DC/2611');                       // J1 verified, not assigned
  const [j2, j11, j12] = await intake(1, 2, 3, 'DSR/DC/0457');             // J2 awaiting custody, J11 on hold, J12 cancelled
  await assign(j2, 'DEMO-ENG2');
  await assign(j11, 'DEMO-ENG2');
  await call('POST', `/jobs/${j11.id}/hold`, P, { reason: 'Customer asked to wait for their plant shutdown before quoting' });
  await assign(j12, 'DEMO-ENG3');
  await call('POST', `/jobs/${j12.id}/cancel`, P, { reason: 'Customer replaced the unit; collected back unrepaired' });
  const [j3, j4] = await intake(2, 1, 2, 'SPI/DC/1189');                   // J3 inspecting, J4 report to review
  await assign(j3, 'DEMO-ENG'); await inspect(j3, 'DEMO-ENG', false);
  await assign(j4, 'DEMO-ENG'); await inspect(j4, 'DEMO-ENG', true, false);
  const [j5] = await intake(3, 3, 1, 'TSL/DC/0333');                       // J5 quote with customer
  await assign(j5, 'DEMO-ENG3'); await inspect(j5, 'DEMO-ENG3'); await quoteJob(j5, 18500, false, 'DEMO-ENG3');
  const [j7, j8] = await intake(6, 0, 2, 'CTL/DC/7702');                   // J7 in repair, J8 ready to dispatch
  for (const j of [j7, j8]) { await assign(j, 'DEMO-ENG'); await inspect(j, 'DEMO-ENG'); await quoteJob(j, 22000, true, 'DEMO-ENG'); }
  await repairAndTest(j7, 'DEMO-ENG', false);
  await repairAndTest(j8, 'DEMO-ENG');
  const [j9, j10] = await intake(9, 4, 2, 'PFE/DC/5120');                  // J9 dispatched + invoiced, J10 closed (paid)
  for (const j of [j9, j10]) { await assign(j, 'DEMO-ENG3'); await inspect(j, 'DEMO-ENG3'); await quoteJob(j, 26500, true, 'DEMO-ENG3'); await repairAndTest(j, 'DEMO-ENG3'); }
  const b9 = await dispatch(j9, 9);
  const b10 = await dispatch(j10, 9);
  if (canInvoice) {
    const inv9 = await call('POST', '/invoices', F, { job_ids: [j9.id] });
    const inv10 = await call('POST', '/invoices', F, { job_ids: [j10.id] });
    const rc = await call('POST', '/payments', F, { customer_id: cust[9].id, amount_paise: Number(inv10.total_paise), received_on: dates.today, payment_mode: 'NEFT', payment_reference: `UTR${String(Date.now()).slice(-10)}` });
    await call('POST', `/payments/${rc.id}/allocations`, F, { invoice_id: inv10.id, amount_paise: Number(inv10.total_paise) });
    out.repair_invoices = [inv9.invoice_number, inv10.invoice_number];
  } else {
    out.skipped.push(`jobs ${j9.job_number} / ${j10.job_number} stop at proof of delivery (no invoice without the profile)`);
  }

  // J6: parts on order (material request -> RFQ -> valid offer -> quote -> authorise -> supplier PO acknowledged, GRN pending)
  const [j6] = await intake(12, 2, 1, 'GCW/DC/0904');
  await assign(j6, 'DEMO-ENG2'); await inspect(j6, 'DEMO-ENG2');
  {
    const it = items[10]; // no opening stock, so the request becomes a shortage -> RFQ -> supplier PO
    const mr = await call('POST', `/jobs/${j6.id}/material-requests`, tok('DEMO-ENG2'), { priority: 'URGENT' });
    await call('POST', `/material-requests/${mr.id}/lines`, tok('DEMO-ENG2'), { item_bridge_id: it.bridgeId, quantity: 2 });
    await call('POST', `/material-requests/${mr.id}/submit`, tok('DEMO-ENG2'));
    await call('POST', `/material-requests/${mr.id}/start-processing`, P);
    await call('POST', `/jobs/${j6.id}/stock-checks`, P, { material_request_id: mr.id });
    const sh = await call('GET', `/jobs/${j6.id}/shortages`, P);
    if (sh.length) {
      const rfq = await call('POST', `/jobs/${j6.id}/rfqs`, P, { lines: [{ shortage_source_id: sh[0].id, technical_specification: 'Gate driver PCB, OEM-equivalent, for 7.5 kW drive' }] });
      // 058: "Send to supplier" picks the Supplier Master supplier created above (no typed name)
      const inv = (await call('POST', `/rfqs/${rfq.id}/supplier-invites`, P, { supplier_ids: [sup[1].id], channel: 'EMAIL' })).invites[0];
      await call('POST', `/rfqs/${rfq.id}/offers`, P, { supplier_invite_id: inv.id, lines: [{ rfq_line_id: rfq.lines[0].id, offered_quantity: 2, quoted_unit_price: 12800 }] });
      const offerLine = (await call('GET', `/rfqs/${rfq.id}`, P)).offers[0].lines[0].id;
      await call('POST', `/offer-lines/${offerLine}/mark-validity`, P, { valid: true });
      const qt = await call('POST', `/jobs/${j6.id}/quotes`, P, {
        quote_type: 'ITEM', valid_until: dates.validity, reference_offer_line_id: offerLine, procurement_offer_line_id: offerLine,
        lines: [
          { line_type: 'MATERIAL', line_description: it.name, quantity: 2, uom: 'NOS', net_unit_price_pre_tax: 16500 },
          { line_type: 'REPAIR_SERVICE', line_description: 'DC drive power-stage repair and test', quantity: 1, uom: 'NOS', net_unit_price_pre_tax: 32000 },
        ],
      });
      await call('POST', `/quotes/${qt.id}/release-to-sales`, P, { assigned_sales_id: emp['DEMO-SAL'] });
      await call('POST', `/quotes/${qt.id}/send`, S);
      await call('POST', `/jobs/${j6.id}/quote-responses`, S, { br04_quote_revision_id: qt.revision.id, response_type: 'ACCEPTED', response_channel: 'EMAIL' });
      const o = await call('POST', `/jobs/${j6.id}/customer-authority`, P, { authority_type: 'EMAIL_AUTHORISATION', customer_email_sender: 'purchase@godavaricement.example', customer_email_received_at: iso() });
      await call('POST', `/customer-authority/${o.id}/verify`, P, {});
      const resp = (await call('GET', `/jobs/${j6.id}/quote-responses`, P))[0];
      const alloc = await call('POST', `/jobs/${j6.id}/order-allocations`, P, { order_id: o.id, quote_revision_ref_id: resp.quote_revision_id, allocated_pre_tax: 65000 });
      await call('POST', `/order-allocations/${alloc.id}/verify`, P);
      await call('POST', `/jobs/${j6.id}/authorisations`, P, { order_job_allocation_id: alloc.id });
      await call('POST', `/jobs/${j6.id}/stock-rechecks`, P, { material_request_id: mr.id });
      await call('POST', `/jobs/${j6.id}/release`, P, { release_notes: 'Customer approved; parts to be bought' });
      const po = await call('POST', `/jobs/${j6.id}/purchase-orders`, P, { offer_line_ids: [offerLine] });
      await call('POST', `/purchase-orders/${po.id}/release`, P);
      await call('POST', `/purchase-orders/${po.id}/acknowledge`, P, { supplier_reference: `SPS/SO/${String(Date.now()).slice(-5)}` });
      out.supplier_po = po.po_number;
    } else {
      out.skipped.push('parts-on-order job: stock covered the request, so no RFQ / PO was needed');
    }
  }
  Object.assign(jobs, { unassigned: j1, awaiting_custody: j2, inspecting: j3, report_to_review: j4, quote_with_customer: j5,
    parts_on_order: j6, in_repair: j7, ready_to_dispatch: j8, dispatched: j9, closed: j10, on_hold: j11, cancelled: j12 });
  out.repair_jobs = Object.fromEntries(Object.entries(jobs).map(([k, j]) => [k, j.job_number]));

  // ================================================================== product sales (BR-11)
  const enquiry = (ci, channel, details, lines) => call('POST', '/sales-enquiries', S, {
    customer_id: cust[ci].id, enquiry_channel: channel, enquiry_details: details, source_evidence_uri: FILE,
    lines: lines.map(([k, qty]) => ({ product_description: items[k].name, item_id: items[k].id, requested_qty: qty, uom: 'NOS', desired_condition: 'NEW' })),
  });
  const quote = async (enq, lines, payment, issue = true) => {
    const qt = await call('POST', '/sales-quotes', P, {
      enquiry_id: enq.id, validity_until: dates.validity, payment_terms: payment, delivery_terms: 'Ex-works Bengaluru, freight extra at actuals',
      warranty_terms: '12 months manufacturer warranty', tax_terms: 'GST extra as applicable',
    });
    const rev = qt.revisions[0];
    const ql = [];
    for (const [k, qty] of lines) {
      ql.push(await call('POST', `/sales-quote-revisions/${rev.id}/lines`, P, {
        item_id: items[k].id, manufacturer: 'OEM', part_number: items[k].item_code, specification: ITEMS[k][2], product_condition: 'NEW',
        warranty: '12 months', qty, unit_price_paise: items[k].price, list_unit_price_paise: items[k].list,
      }));
    }
    if (issue) await call('POST', `/sales-quote-revisions/${rev.id}/issue`, P);
    return { quote: qt, rev, lines: ql };
  };
  const sendAndRespond = async (qt, kind) => {
    await call('POST', `/sales-quote-revisions/${qt.rev.id}/dispatch`, S, { channel: 'EMAIL', recipient: 'purchase@customer.example' });
    if (kind) await call('POST', `/sales-quote-revisions/${qt.rev.id}/responses`, S, { response_kind: kind });
  };
  const order = async (qt, qty, poRef, verify = true, terms = 'NOT_REQUIRED') => {
    const so = await call('POST', '/sales-orders', S, { quote_revision_id: qt.rev.id, customer_order_reference: poRef, lines: [{ quote_line_id: qt.lines[0].id, accepted_qty: qty }] });
    const ev = await call('POST', `/sales-orders/${so.id}/authorisations`, S, { source_kind: 'CUSTOMER_PO', source_reference: poRef, received_at: iso(), evidence_uri: FILE });
    if (!verify) return so;
    const v = await call('POST', `/sales-orders/${so.id}/verify`, P, { authorisation_event_id: ev.id });
    if (terms === 'NOT_REQUIRED') await call('POST', `/sales-orders/${so.id}/payment-terms`, P, { advance_kind: 'NOT_REQUIRED', accepted_terms_evidence_uri: FILE });
    return v;
  };
  const ship = async (so, ci, qty, pod) => {
    const r = await call('POST', `/sales-order-lines/${so.lines[0].sales_order_line_id}/reservations`, P, { qty }, idem());
    const o = await call('POST', '/sales-outwards', P, {
      customer_id: cust[ci].id, dispatch_mode: 'COURIER', carrier_name: 'DTDC', recipient_name: 'Stores in-charge', destination_address: cust[ci].addr,
      lines: [{ reservation_request_id: r.id }],
    });
    const l = o.lines[0].id;
    await call('POST', `/sales-outward-lines/${l}/pick`, P, { verification_note: 'Part number and quantity checked against the order' });
    await call('POST', `/sales-outward-lines/${l}/packing-evidence`, P, { evidence_kind: 'PHOTO', file_uri: FILE, file_name: 'packing.png' });
    const d = await call('POST', `/sales-outwards/${o.id}/dispatch`, P, { tracking_reference: `D44${String(Date.now()).slice(-8)}` });
    if (pod) await call('POST', `/sales-outward-lines/${l}/delivery`, P, { delivery_status: 'DELIVERED', delivered_qty: qty, received_by_name: 'Stores in-charge', delivered_at: iso(), pod_uri: FILE });
    return d;
  };
  const sales = {};
  const e1 = await enquiry(4, 'PHONE', 'Needs 6 cooling fans for panel retrofit; send quote this week', [[4, 6]]);
  sales.enquiry_received = e1.enquiry_number;
  const q2 = await quote(await enquiry(5, 'EMAIL', 'Contactors for new conveyor MCC', [[7, 10]]), [[7, 10]], '30 days credit', false);
  sales.quote_to_price = q2.quote.quote_number;
  const q3 = await quote(await enquiry(7, 'EMAIL', 'Encoder spares for ring frames', [[6, 4]]), [[6, 4]], '30 days credit');
  await sendAndRespond(q3, null); sales.quote_with_customer = q3.quote.quote_number;
  const q4 = await quote(await enquiry(8, 'WHATSAPP', 'Price check on braking resistors', [[9, 3]]), [[9, 3]], '30 days credit');
  await sendAndRespond(q4, 'REJECTED'); sales.quote_rejected = q4.quote.quote_number;
  const q5 = await quote(await enquiry(10, 'EMAIL', 'Fuses for filler line drives', [[1, 8]]), [[1, 8]], '30 days credit');
  await sendAndRespond(q5, 'ACCEPTED');
  await order(q5, 8, 'NBC/PO/2026/118', false); sales.order_awaiting_verification = `(draft) from ${q5.quote.quote_number}`;
  // advance: FIXED_AMOUNT terms, Finance records the receipt and confirms it
  const q6 = await quote(await enquiry(13, 'EMAIL', 'Relay modules for chiller panels', [[2, 10]]), [[2, 10]], '30% advance with PO, balance 30 days');
  await sendAndRespond(q6, 'ACCEPTED');
  const so6 = await order(q6, 10, 'KME/PO/77/2026', true, 'ADVANCE');
  const adv = Math.round(10 * items[2].price * 0.3);
  await call('POST', `/sales-orders/${so6.id}/payment-terms`, P, { advance_kind: 'FIXED_AMOUNT', required_amount_paise: adv, accepted_terms_evidence_uri: FILE });
  const advRc = await call('POST', '/payments', F, { customer_id: cust[13].id, amount_paise: adv, received_on: dates.today, payment_mode: 'NEFT', payment_reference: `UTR${String(Date.now()).slice(-10)}` });
  await call('POST', `/sales-orders/${so6.id}/payment-terms/confirm-advance`, F, { br08_receipt_id: advRc.id, finance_confirmation_reference: 'Advance credited, bank statement 10-Dec' });
  sales.order_advance_confirmed = so6.sales_order_number;
  const q7 = await quote(await enquiry(11, 'EMAIL', 'Capacitors for blister-pack line drives', [[0, 12]]), [[0, 12]], '30 days credit');
  await sendAndRespond(q7, 'ACCEPTED');
  const so7 = await order(q7, 12, 'DPP/PO/4471');
  await call('POST', `/sales-order-lines/${so7.lines[0].sales_order_line_id}/reservations`, P, { qty: 12 }, idem());
  sales.order_reserved = so7.sales_order_number;
  const q8 = await quote(await enquiry(14, 'EMAIL', 'Contactors and fuses, staged delivery', [[7, 6]]), [[7, 6]], '30 days credit');
  await sendAndRespond(q8, 'ACCEPTED');
  const so8 = await order(q8, 6, 'PRP/PO/2026/52');
  await ship(so8, 14, 4, true); await ship(so8, 14, 2, false);   // 4 delivered, 2 in transit -> PART_DELIVERED
  sales.order_part_delivered = so8.sales_order_number;
  const delivered = async (ci, k, qty, poRef) => {
    const qt = await quote(await enquiry(ci, 'EMAIL', `${ITEMS[k][0]} x ${qty}`, [[k, qty]]), [[k, qty]], '30 days credit');
    await sendAndRespond(qt, 'ACCEPTED');
    const so = await order(qt, qty, poRef);
    await ship(so, ci, qty, true);
    return so;
  };
  const so9 = await delivered(15, 0, 5, 'BCP/PO/309');
  const so10 = await delivered(16, 5, 4, 'HMT/PO/88');
  const so11 = await delivered(17, 4, 6, 'MFC/PO/1207');
  sales.order_delivered = [so9.sales_order_number, so10.sales_order_number, so11.sales_order_number];
  if (canInvoice) {
    const pinv = async (so) => call('POST', '/sales-invoices', F, { sales_order_id: so.id }, idem());
    const i9 = await pinv(so9);
    const i10 = await pinv(so10);
    const rc = await call('POST', '/payments', F, { customer_id: cust[16].id, amount_paise: Number(i10.total_paise), received_on: dates.today, payment_mode: 'RTGS', payment_reference: `UTR${String(Date.now()).slice(-10)}` });
    await call('POST', `/payments/${rc.id}/allocations`, F, { invoice_id: i10.id, amount_paise: Number(i10.total_paise) });
    await call('POST', `/sales-orders/${so10.id}/close`, P, { closure_reason: 'Delivered, invoiced and paid in full' }).catch((e) => out.skipped.push(`close ${so10.sales_order_number}: ${e.message}`));
    const i11 = await pinv(so11);
    const cn = await call('POST', `/invoices/${i11.id}/credit-note`, F, { reason_code: 'INVOICE_CORRECTION', reason: 'Wrong billing address on the invoice; to be re-issued' });
    Object.assign(sales, { invoiced_unpaid: i9.invoice_number, invoiced_paid_closed: i10.invoice_number, credit_note: cn.credit_note_number ?? cn.id });
  }
  out.sales = sales;

  // ================================================================== alerts
  // BR-10: a Finance report grant waiting for Management (FINANCIAL authoriser) -> Management's bell
  await call('POST', '/mis/report-grants', ADM, { employee_id: emp['DEMO-FIN'], report_code: 'RECEIVABLES_AGING', action: 'EXPORT', note: 'Month-end receivables pack' })
    .catch((e) => { if (!/uq_br10_grant_live/.test(e.message)) out.skipped.push(`management alert grant: ${e.message}`); }); // already pending from an earlier run
  await call('POST', '/notifications/run', ADM, {});
  // the System Admin has no workflow alert; one through the DB's own writer, about the real state of the switch
  await db.query(`SELECT ntf_alert($1, $2, NULL, 'SETUP', 'Customer messages are switched off',
    'Email / WhatsApp / SMS stay in the outbox until the client provides credentials and approves the templates.',
    NULL, NULL, '/a/settings/notifications', 'demo-seed-notifications-off')`, [co.id, emp['DEMO-ADM']]);
  out.unread_alerts = Object.fromEntries((await qa(
    `SELECT e.employee_code, count(*) FILTER (WHERE n.read_at IS NULL)::int unread FROM employees e
       LEFT JOIN user_notifications n ON n.employee_id = e.id WHERE e.company_id=$1 AND e.employee_code LIKE 'DEMO-%'
      GROUP BY 1 ORDER BY 1`, [co.id])).map((r) => [r.employee_code, r.unread]));

  await db.end();
  console.log(JSON.stringify(out, null, 2));
})().catch((e) => { console.error(e.message || e); process.exit(1); });
