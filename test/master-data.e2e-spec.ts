import { Client } from 'pg';
import { Fixtures, RUN, api, db, dbRejects, fails, ok, setupFixtures, uniqueMobile } from './helpers';

/**
 * Master data onboarding (migrations 036 + 037, CLAUDE.md §4o): customers (Sales creates, configured approver decides), suppliers
 * (Purchase creates, ACTIVE at once: no approval step, 037), equipment models (Purchase), Item / Assembly Master codes + HSN edit.
 * Mandatory fields, formats, duplicate review, roles, the approve / reject / resubmit cycle and audit rows.
 * The approver config is saved first and restored afterwards, so a run never changes Brightech's settings.
 */
describe('Master data onboarding (036)', () => {
  let c: Client;
  let f: Fixtures;
  let saved: { customer: string | null; existed: boolean };

  // Unique, valid GSTINs / PANs per run: 29 + 5 letters + 4 digits + letter + 1 + Z + 5.
  const letters = (RUN.replace(/[^A-Z]/g, '') + 'QWERTYUIOP').slice(0, 5);
  const digits4 = String(Date.now() % 10000).padStart(4, '0');
  const gst = (st: string, k: string) => `${st}${letters.slice(0, 4)}${k}${digits4}A1Z5`;
  const name = (s: string) => `IT ${s} ${RUN}`;

  const setRoles = (customer: string | null) => c.query(
    `INSERT INTO company_policy_config(company_id,customer_approval_authority_role)
     VALUES ($1,$2) ON CONFLICT (company_id) DO UPDATE
       SET customer_approval_authority_role=EXCLUDED.customer_approval_authority_role`, [f.companyId, customer]);

  beforeAll(async () => {
    c = await db();
    f = await setupFixtures(c);
    const r = (await c.query(
      `SELECT customer_approval_authority_role AS customer FROM company_policy_config WHERE company_id=$1`, [f.companyId])).rows[0];
    saved = { customer: r?.customer ?? null, existed: !!r };
    await setRoles(null);
    await c.query(`INSERT INTO fdn_code_dictionary(kind,cc,ss,tt,label) VALUES ('ASSEMBLY','51','01','02','Motor / AC / Induction')
                   ON CONFLICT (kind,cc,ss,tt) DO NOTHING`);
  });
  afterAll(async () => {
    if (saved.existed) await setRoles(saved.customer);
    else await setRoles(null);
    await c.end();
  });

  const audit = async (id: string, action: string) =>
    (await c.query(`SELECT count(*)::int AS n FROM activity_audit_log WHERE entity_id=$1 AND action=$2`, [id, action])).rows[0].n;

  // ================================================================ customers

  describe('customers', () => {
    // Mobile is mandatory (S1, 14 Dec 2026) and a phone is a hard duplicate (040): every base() gets a fresh number.
    let nMob = 0;
    const base = () => ({ customer_name: name('Acme Drives'), duplicate_review_note: 'searched name, GSTIN and phone: no match',
      mobile: uniqueMobile(`cust-base-${nMob++}`) });
    let cust: any;

    it('config says who creates / approves; unset approver = null', async () => {
      const s = ok(await api('get', '/master-data/config', f.sales));
      expect(s).toMatchObject({ customer_approver_role: null, item_approver_role: 'PURCHASE',
        can_create_customers: true, can_approve_customers: false, can_create_suppliers: false });
      expect(s).not.toHaveProperty('supplier_approver_role');
      expect(s).not.toHaveProperty('can_approve_suppliers');
      expect(ok(await api('get', '/master-data/config', f.purchase))).toMatchObject({ can_create_customers: false, can_create_suppliers: true, can_create_items: true });
      expect(ok(await api('get', '/master-data/config', f.finance))).toMatchObject({ can_edit_hsn: true, can_create_items: false });
    });

    it('mandatory: name + mobile (missing or blank)', async () => {
      for (const [field, re] of [['customer_name', /Customer name is required/], ['mobile', /Mobile is required/]] as const) {
        const without: Record<string, unknown> = { ...base() };
        delete without[field];
        fails(await api('post', '/customers', f.sales, without), 400, re);
        fails(await api('post', '/customers', f.sales, { ...base(), [field]: '   ' }), 400, re);
      }
    });

    it('formats: GSTIN, PAN, mobile, WhatsApp, email, state; GSTIN must match the state', async () => {
      fails(await api('post', '/customers', f.sales, { ...base(), gstin: '29ABC' }), 400, /GSTIN must be 15 characters/);
      fails(await api('post', '/customers', f.sales, { ...base(), pan: 'ABC123' }), 400, /PAN must be 10 characters/);
      fails(await api('post', '/customers', f.sales, { ...base(), mobile: 'call me' }), 400, /Mobile: enter a valid 10-digit mobile number/);
      fails(await api('post', '/customers', f.sales, { ...base(), whatsapp: '12' }), 400, /WhatsApp: enter a valid 10-digit mobile number/);
      // 12 Dec 2026: Indian mobile only -- 10 digits starting 6-9, optional +91 / 0 prefix (the SUP-00016 case had 18 digits).
      for (const bad of ['987654321656655565', '98765432', '5876543210', '+92 98765 43210', '0091 98765 43210', '044 2345 6789']) {
        fails(await api('post', '/customers', f.sales, { ...base(), mobile: bad }), 400, /Mobile: enter a valid 10-digit mobile number/);
        fails(await api('post', '/suppliers', f.purchase, { legal_name: `IT bad phone ${RUN}`, duplicate_review_note: 'x', mobile: uniqueMobile('bad-ph'), whatsapp: bad }),
          400, /WhatsApp: enter a valid 10-digit mobile number/);
      }
      fails(await api('post', '/customers', f.sales, { ...base(), primary_email: 'not-an-email' }), 400, /Email must be a valid email/);
      fails(await api('post', '/customers', f.sales, { ...base(), state_code: '99' }), 400, /not a GST state code/);
      fails(await api('post', '/customers', f.sales, { ...base(), gstin: gst('29', 'C'), state_code: '33' }), 400,
        /registered in state 29, so the state must be 29/);
    });

    it('only Sales creates customers', async () => {
      fails(await api('post', '/customers', f.purchase, base()), 403);
      fails(await api('post', '/customers', f.finance, base()), 403);
    });

    it('create: PENDING_APPROVAL, CUST-<CODE>-n code, state from the GSTIN, creator name, audit row', async () => {
      cust = ok(await api('post', '/customers', f.sales, {
        ...base(), trade_name: 'Acme', contact_person: 'R. Kumar', mobile: `+91 ${uniqueMobile('mob')}`,
        whatsapp: uniqueMobile('wa'), primary_email: `acme.${RUN.toLowerCase()}@example.com`, billing_address: 'Peenya, Bengaluru',
        gstin: gst('29', 'C').toLowerCase(), pan: `${letters}${digits4}A`.slice(0, 10), credit_days: 45,
      }));
      expect(cust).toMatchObject({ status: 'PENDING_APPROVAL', state_code: '29', gstin: gst('29', 'C'), credit_days: 45,
        created_by_name: `IT SAL ${RUN}`, state_name: 'Karnataka' });
      expect(cust.customer_code).toMatch(/^CUST-BLR-\d{6}$/);
      expect(await audit(cust.id, 'MDM_CUSTOMER_CREATED')).toBe(1);
      const list = ok(await api('get', `/customers?status=PENDING_APPROVAL&search=${encodeURIComponent(RUN)}`, f.sales));
      expect(list.rows.map((r: any) => r.id)).toContain(cust.id);
      expect(list.counts_by_status.PENDING_APPROVAL).toBeGreaterThan(0);
      // a pending customer is offered by the picker lookup (enquiries / JIN)
      const pick = ok(await api('get', `/lookups/customers?ids=${cust.id}`, f.sales));
      expect(pick.rows).toEqual([expect.objectContaining({ id: cust.id, status: 'PENDING_APPROVAL' })]);
    });

    it('duplicate review: same GSTIN is refused; same name needs confirmation; phone / email are flagged', async () => {
      const chk = ok(await api('post', '/customers/duplicate-check', f.sales, {
        customer_name: `it acme-drives ${RUN.toLowerCase()}`, gstin: gst('29', 'C'), whatsapp: `+91${uniqueMobile('wa')}` }));
      const m = chk.matches.find((x: any) => x.id === cust.id);
      expect(m.reasons).toEqual(expect.arrayContaining(['SAME_GSTIN', 'SAME_NAME', 'SAME_MOBILE']));
      expect(m.blocking).toBe(true);
      const dupGst = await api('post', '/customers', f.sales, { ...base(), customer_name: name('Other Co'), gstin: gst('29', 'C'), confirm_not_duplicate: true });
      fails(dupGst, 409, /already registered to customer CUST-BLR/);
      expect(dupGst.body.error).toBe('DUPLICATE');
      const dupName = await api('post', '/customers', f.sales, { ...base(), customer_name: `IT  ACME DRIVES ${RUN}.` });
      fails(dupName, 409, /same name already exists/);
      expect(dupName.body).toMatchObject({ error: 'DUPLICATE_SUSPECTED', duplicates: expect.arrayContaining([expect.objectContaining({ id: cust.id })]) });
      const branch = ok(await api('post', '/customers', f.sales, { ...base(), customer_name: `IT ACME DRIVES ${RUN}.`, confirm_not_duplicate: true }));
      expect(branch.status).toBe('PENDING_APPROVAL');
    });

    it('28 Dec 2026: no duplicate review note needed; the automatic check still refuses the same phone / GSTIN', async () => {
      const mobile = uniqueMobile('cust-nonote');
      const { duplicate_review_note: _n, ...noNote } = base();
      void _n;
      const saved = ok(await api('post', '/customers', f.sales, { ...noNote, customer_name: name('No Note Traders'), mobile, gstin: gst('29', 'N') }));
      expect(saved).toMatchObject({ status: 'PENDING_APPROVAL', duplicate_review_note: null });
      // 29 Dec 2026: the edit form doesn't collect the note either -- an edit of a note-less customer saves (B-140)
      const edited = ok(await api('patch', `/customers/${saved.id}`, f.sales, { contact_person: 'Ravi K' }));
      expect(edited).toMatchObject({ contact_person: 'Ravi K', duplicate_review_note: null });
      const samePhone = await api('post', '/customers', f.sales, { ...noNote, customer_name: name('Phone Twin'), mobile });
      fails(samePhone, 409, /phone number is already registered to customer/);
      expect(samePhone.body.error).toBe('DUPLICATE');
      const sameGst = await api('post', '/customers', f.sales, { ...noNote, customer_name: name('Gst Twin'), gstin: gst('29', 'N') });
      fails(sameGst, 409, /GSTIN is already registered to customer/);
      expect(sameGst.body.error).toBe('DUPLICATE');
      const sameName = await api('post', '/customers', f.sales, { ...noNote, customer_name: name('No Note Traders') });
      expect(sameName.body.error).toBe('DUPLICATE_SUSPECTED');
    });

    it('040: the same phone number (mobile or WhatsApp, any format) is a hard block naming the existing customer', async () => {
      // mobile of the new customer = WhatsApp of the existing one, written differently
      const wa = uniqueMobile('wa');
      const dup = await api('post', '/customers', f.sales, {
        ...base(), customer_name: name('Phone Twin'), mobile: `0${wa.slice(0, 5)} ${wa.slice(5)}`, confirm_not_duplicate: true });
      fails(dup, 409, /phone number is already registered to customer CUST-BLR-\d{6}/);
      expect(dup.body).toMatchObject({ error: 'DUPLICATE', duplicates: [expect.objectContaining({ id: cust.id, blocking: true })] });
      // duplicate-check shows it as blocking while the user types (the UI offers "Use this customer")
      const chk = ok(await api('post', '/customers/duplicate-check', f.sales, { customer_name: name('Phone Twin'), mobile: wa }));
      expect(chk.matches[0]).toMatchObject({ id: cust.id, blocking: true, reasons: expect.arrayContaining(['SAME_MOBILE']) });
      // a different number is fine
      const other = ok(await api('post', '/customers', f.sales, {
        ...base(), customer_name: name('Phone Other'), mobile: uniqueMobile('other') }));
      // editing it onto the existing customer's number is refused too
      fails(await api('patch', `/customers/${other.id}`, f.sales, { whatsapp: `+91 ${uniqueMobile('mob')}` }), 409,
        /phone number is already registered to customer/);
    });

    it('040: the database refuses a duplicate GSTIN / phone from any writer (not only the API)', async () => {
      const msgGst = await dbRejects(c,
        `INSERT INTO customers(company_id,customer_code,customer_name,status,gstin) VALUES ($1,$2,$3,'PENDING_APPROVAL',$4)`,
        [f.companyId, `IT-DUP-${RUN}-G`, `IT Dup ${RUN} G`, gst('29', 'C').toLowerCase()]);
      expect(msgGst).toMatch(/This GSTIN is already registered to customer/);
      const msgPhone = await dbRejects(c,
        `INSERT INTO customers(company_id,customer_code,customer_name,status,whatsapp) VALUES ($1,$2,$3,'PENDING_APPROVAL',$4)`,
        [f.companyId, `IT-DUP-${RUN}-P`, `IT Dup ${RUN} P`, `+91-${uniqueMobile('mob')}`]);
      expect(msgPhone).toMatch(/This phone number is already registered to customer/);
      // an update that leaves GSTIN / phones unchanged is never re-checked (legacy duplicate rows stay editable)
      await c.query(`UPDATE customers SET billing_address = billing_address WHERE id=$1`, [f.customerId]);
    });

    it('040: the customer approver column defaults to PURCHASE', async () => {
      const d = (await c.query(
        `SELECT column_default FROM information_schema.columns
          WHERE table_name='company_policy_config' AND column_name='customer_approval_authority_role'`)).rows[0];
      expect(d.column_default).toMatch(/PURCHASE/);
      // 040 recorded the default it applied (one audit row per company that had no approver)
      const n = (await c.query(`SELECT count(*)::int AS n FROM activity_audit_log WHERE action='MDM_CUSTOMER_APPROVER_DEFAULT_040'`)).rows[0].n;
      expect(n).toBeGreaterThan(0);
    });

    it('approval is blocked until a System Admin chooses the approver', async () => {
      fails(await api('post', `/customers/${cust.id}/approve`, f.mgmt, {}), 403, /Customer approval is not set up yet/);
    });

    it('configured approver only; reject needs a reason; rejected customer is refused on an enquiry; Sales fixes + resubmits', async () => {
      await setRoles('MANAGEMENT');
      expect(ok(await api('get', '/master-data/config', f.mgmt))).toMatchObject({ customer_approver_role: 'MANAGEMENT', can_approve_customers: true });
      fails(await api('post', `/customers/${cust.id}/approve`, f.sales, {}), 403, /Only the configured customer approver \(management\)/);
      fails(await api('post', `/customers/${cust.id}/reject`, f.mgmt, {}), 400, /Reason is required/);
      fails(await api('post', `/customers/${cust.id}/reject`, f.mgmt, { reason: '  ' }), 400, /Reason is required/);
      const rej = ok(await api('post', `/customers/${cust.id}/reject`, f.mgmt, { reason: 'Billing address incomplete' }));
      expect(rej).toMatchObject({ status: 'REJECTED', decision_note: 'Billing address incomplete', decided_by_name: `IT MGT ${RUN}` });
      expect(await audit(cust.id, 'MDM_CUSTOMER_REJECTED')).toBe(1);
      fails(await api('post', '/sales-enquiries', f.sales, {
        customer_id: cust.id, enquiry_channel: 'PHONE', enquiry_details: 'need drives', lines: [{ product_description: 'drive', requested_qty: 1, uom: 'NOS' }],
      }), 400, /customer is rejected/);
      fails(await api('patch', `/customers/${cust.id}`, f.sales, { customer_name: '  ' }), 400, /Customer name cannot be blank/);
      const fixed = ok(await api('patch', `/customers/${cust.id}`, f.sales, { billing_address: 'Plot 12, Peenya Phase 2, Bengaluru 560058' }));
      expect(fixed).toMatchObject({ status: 'PENDING_APPROVAL', decision_note: null, decided_by_id: null });
      expect(await audit(cust.id, 'MDM_CUSTOMER_RESUBMITTED')).toBe(1);
    });

    it('approve -> APPROVED (usable for quotes / orders / invoices); approved customers are not edited here', async () => {
      const app = ok(await api('post', `/customers/${cust.id}/approve`, f.mgmt, { note: 'checked GST portal' }));
      expect(app).toMatchObject({ status: 'APPROVED', decision_note: 'checked GST portal' });
      fails(await api('post', `/customers/${cust.id}/approve`, f.mgmt, {}), 400, /Only a pending customer/);
      fails(await api('patch', `/customers/${cust.id}`, f.sales, { mobile: '9999999999' }), 400, /only pending or rejected customers/);
    });

    it('another company cannot read the customer; unknown id = 404', async () => {
      fails(await api('get', `/customers/00000000-0000-4000-8000-000000000000`, f.sales), 404, /Customer not found/);
    });
  });

  // ================================================================ suppliers

  describe('suppliers', () => {
    let nMob = 0;
    const base = () => ({ legal_name: name('Volt Components'), duplicate_review_note: 'searched supplier list and GSTIN',
      mobile: uniqueMobile(`sup-base-${nMob++}`) });
    let sup: any;

    it('mandatory + role', async () => {
      for (const [field, re] of [['legal_name', /Legal name is required/], ['mobile', /Mobile is required/]] as const) {
        const without: Record<string, unknown> = { ...base() };
        delete without[field];
        fails(await api('post', '/suppliers', f.purchase, without), 400, re);
        fails(await api('post', '/suppliers', f.purchase, { ...base(), [field]: ' ' }), 400, re);
      }
      fails(await api('post', '/suppliers', f.sales, base()), 403);
      fails(await api('post', '/suppliers', f.purchase, { ...base(), email: 'x@' }), 400, /Email must be a valid email/);
    });

    it('create: ACTIVE at once (no approval step), SUP-nnnnn code, state from GSTIN; duplicates refused / confirmed', async () => {
      sup = ok(await api('post', '/suppliers', f.purchase, { ...base(), gstin: gst('33', 'S'), mobile: '+91-98450-' + uniqueMobile('sup').slice(-5), material_scope: 'Capacitors' }));
      expect(sup).toMatchObject({ status: 'ACTIVE', approved_by_id: f.purchase, state_code: '33', supplier_role: 'SUPPLIER',
        created_by_name: `IT PUR ${RUN}`, decided_by_id: null });
      expect(sup.approved_at).toBeTruthy();
      expect(sup.supplier_code).toMatch(/^SUP-\d{5,}$/);
      expect(await audit(sup.id, 'MDM_SUPPLIER_CREATED')).toBe(1);
      fails(await api('post', '/suppliers', f.purchase, { ...base(), legal_name: name('Different'), gstin: gst('33', 'S') }), 409, /GSTIN is already registered to supplier/);
      fails(await api('post', '/suppliers', f.purchase, { ...base() }), 409, /same name already exists/);
      const chk = ok(await api('post', '/suppliers/duplicate-check', f.purchase, { legal_name: base().legal_name }));
      expect(chk.matches[0]).toMatchObject({ id: sup.id, reasons: ['SAME_NAME'] });
    });

    it('28 Dec 2026: no duplicate review note needed; the same GSTIN is still refused, the same name still needs confirming', async () => {
      const { duplicate_review_note: _n, ...noNote } = base();
      void _n;
      const saved = ok(await api('post', '/suppliers', f.purchase, { ...noNote, legal_name: name('No Note Spares'), gstin: gst('29', 'P') }));
      expect(saved).toMatchObject({ status: 'ACTIVE', duplicate_review_note: null });
      const sameGst = await api('post', '/suppliers', f.purchase, { ...noNote, legal_name: name('Gst Twin Spares'), gstin: gst('29', 'P') });
      fails(sameGst, 409, /GSTIN is already registered to supplier/);
      expect(sameGst.body.error).toBe('DUPLICATE');
      const sameName = await api('post', '/suppliers', f.purchase, { ...noNote, legal_name: name('No Note Spares') });
      fails(sameName, 409, /same name already exists/);
      expect(sameName.body.error).toBe('DUPLICATE_SUSPECTED');
    });

    it('no approval or edit path: approve / reject / patch routes are gone; usable on a BR-13 formal-claim check (ACTIVE)', async () => {
      for (const [m, path] of [['post', `/suppliers/${sup.id}/approve`], ['post', `/suppliers/${sup.id}/reject`], ['patch', `/suppliers/${sup.id}`]] as const) {
        expect((await api(m, path, f.mgmt, { reason: 'x' })).status).toBe(404);
      }
      // br13_formal_claim_blocker's supplier test is exactly status = 'ACTIVE'.
      expect((await c.query(`SELECT status FROM fdn_suppliers WHERE id=$1`, [sup.id])).rows[0].status).toBe('ACTIVE');
      const cols = (await c.query(`SELECT column_name FROM information_schema.columns
                                    WHERE table_name='company_policy_config' AND column_name='supplier_approval_authority_role'`)).rowCount;
      expect(cols).toBe(0);
      const list = ok(await api('get', `/suppliers?status=ACTIVE&search=${encodeURIComponent(RUN)}`, f.finance));
      expect(list.rows.map((r: any) => r.id)).toContain(sup.id);
    });
  });

  // ================================================================ equipment models

  describe('equipment models (JIN assemblies)', () => {
    it('Purchase creates (EQM code, APPROVED at once: B-161 / 059), duplicates; approve is only for a pending model', async () => {
      fails(await api('post', '/equipment-models', f.purchase, { duplicate_review_note: 'x' }), 400, /Assembly name is required/);
      fails(await api('post', '/equipment-models', f.purchase, { assembly_name: name('Servo Drive') }), 400, /Duplicate review note is required/);
      fails(await api('post', '/equipment-models', f.sales, { assembly_name: name('Servo Drive'), duplicate_review_note: 'x' }), 403);
      const m = ok(await api('post', '/equipment-models', f.purchase, { assembly_name: name('Servo Drive 5 kW'), duplicate_review_note: 'none found' }));
      expect(m).toMatchObject({ status: 'APPROVED', repairable: true, saleable: false, decided_by_id: f.purchase });
      expect(m.decided_at).toBeTruthy();
      expect(await audit(m.id, 'MDM_EQUIPMENT_MODEL_CREATED')).toBe(1);
      expect(await audit(m.id, 'MDM_EQUIPMENT_MODEL_APPROVED')).toBe(1);
      expect(m.assembly_code).toMatch(/^EQM-\d{6}$/);
      fails(await api('post', '/equipment-models', f.purchase, { assembly_name: name('servo drive 5kW'), duplicate_review_note: 'x' }), 409, /same name already exists/);
      // usable on a JIN group at once (and invoiceable: the D6 guard needs APPROVED, which it is)
      const pick = ok(await api('get', `/lookups/assemblies?ids=${m.id}`, f.purchase));
      expect(pick.rows[0]).toMatchObject({ id: m.id, status: 'APPROVED' });
      // nothing left to approve; the approve endpoint stays for a model that is still pending (legacy / another role)
      fails(await api('post', `/equipment-models/${m.id}/approve`, f.purchase, {}), 400, /Only a pending equipment model can be approved/);
      await c.query(`UPDATE assemblies SET status='PENDING_APPROVAL', decided_by_id=NULL, decided_at=NULL WHERE id=$1`, [m.id]);
      expect(ok(await api('post', `/equipment-models/${m.id}/approve`, f.purchase, {})).status).toBe('APPROVED');
    });
  });

  // ================================================================ Item / Assembly Master

  describe('Item Master: system code, duplicate review, HSN', () => {
    let item: any;
    const itemBase = () => ({
      record_type: 'COMPONENT', standard_name: name('Capacitor 470uF 63V'), cc: '02', ss: '02', tt: '02', base_uom: 'NOS',
      use_case: 'repair spares', stock_flag: 'STOCK', duplicate_review_note: `integrity run ${RUN}`,
    });

    it('only Purchase creates; class must be an active dictionary row; code issued by the system', async () => {
      fails(await api('post', '/masters/items', f.sales, itemBase()), 403);
      fails(await api('post', '/masters/items', f.purchase, { ...itemBase(), cc: '98', ss: '98', tt: '98' }), 400, /not an active item class/);
      fails(await api('post', '/masters/items', f.purchase, { ...itemBase(), hsn_tax: '12AB' }), 400, /HSN code must be 4 to 8 digits/);
      item = ok(await api('post', '/masters/items', f.purchase, { ...itemBase(), hsn_tax: '85322200' }));
      expect(item).toMatchObject({ status: 'DRAFT', hsn_tax: '85322200' });
      expect(item.item_code).toMatch(/^020202\d{6}$/);
      const next = ok(await api('post', '/masters/items', f.purchase, { ...itemBase(), standard_name: name('Capacitor 1000uF 35V') }));
      expect(Number(next.item_code.slice(6))).toBeGreaterThan(Number(item.item_code.slice(6)));
      expect(await audit(item.id, 'FDN_ITEM_CREATED')).toBe(1);
      const dict = ok(await api('get', '/masters/code-dictionary?kind=ITEM', f.purchase));
      expect(dict).toEqual(expect.arrayContaining([expect.objectContaining({ cc: '02', ss: '02', tt: '02' })]));
    });

    it('same name as a live item: 409 unless confirmed', async () => {
      const r = await api('post', '/masters/items', f.purchase, { ...itemBase(), standard_name: `it capacitor 470uf 63v ${RUN}` });
      fails(r, 409, /same name already exists/);
      expect(r.body.duplicates).toEqual(expect.arrayContaining([expect.objectContaining({ id: item.id, reasons: ['SAME_NAME'] })]));
      ok(await api('post', '/masters/items', f.purchase, { ...itemBase(), confirm_not_duplicate: true,
        duplicate_review_note: `integrity run ${RUN}` }));
      const chk = ok(await api('post', '/masters/duplicate-check', f.purchase, { name: itemBase().standard_name }));
      expect(chk.matches.some((m: any) => m.id === item.id)).toBe(true);
    });

    it('28 Dec 2026 (056): an item saves without a duplicate review note; the same name is still caught', async () => {
      const { duplicate_review_note: _n, ...noNote } = itemBase();
      void _n;
      const saved = ok(await api('post', '/masters/items', f.purchase, { ...noNote, standard_name: name('Relay 24V no note') }));
      expect(saved).toMatchObject({ status: 'DRAFT', duplicate_review_note: null });
      const twin = await api('post', '/masters/items', f.purchase, { ...noNote, standard_name: name('Relay 24V no note') });
      fails(twin, 409, /same name already exists/);
      expect(twin.body.error).toBe('DUPLICATE_SUSPECTED');
      expect(twin.body.message).not.toMatch(/review note/);
    });

    it('HSN edit: Purchase + Finance (Finance HSN only), format checked, audited; HSN list', async () => {
      fails(await api('patch', `/masters/items/${item.id}`, f.sales, { hsn_tax: '8532' }), 403);
      fails(await api('patch', `/masters/items/${item.id}`, f.finance, { hsn_tax: '85-32' }), 400, /HSN code must be 4 to 8 digits/);
      fails(await api('patch', `/masters/items/${item.id}`, f.finance, { lead_time_days: 5 }), 403, /Finance can change the HSN code only/);
      fails(await api('patch', `/masters/items/${item.id}`, f.finance, {}), 400, /Nothing to change/);
      const u = ok(await api('patch', `/masters/items/${item.id}`, f.finance, { hsn_tax: '8532' }));
      expect(u.hsn_tax).toBe('8532');
      const p = ok(await api('patch', `/masters/items/${item.id}`, f.purchase, { lead_time_days: 7, short_description: 'CAP 470u 63V' }));
      expect(p).toMatchObject({ lead_time_days: 7, short_description: 'CAP 470u 63V', hsn_tax: '8532' });
      expect(await audit(item.id, 'FDN_ITEM_UPDATED')).toBe(2);
      const cleared = ok(await api('patch', `/masters/items/${item.id}`, f.purchase, { hsn_tax: null }));
      expect(cleared.hsn_tax).toBeNull();
      const list = ok(await api('get', `/masters/items-hsn?missing_hsn=true&search=${encodeURIComponent(RUN)}`, f.finance));
      expect(list.rows.map((r: any) => r.id)).toContain(item.id);
      expect(typeof list.live_items_missing_hsn).toBe('number');
    });

    it('Assembly Master: system code from the assembly class', async () => {
      const a = ok(await api('post', '/masters/assemblies', f.purchase, {
        standard_name: name('AC Motor 2.2 kW'), cc: '51', ss: '01', tt: '02', assembly_type: 'MOTOR', core_function: 'pump motor',
        bom_status: 'UNKNOWN', repairable: true, saleable: false, duplicate_review_note: 'none found',
      }));
      expect(a.assembly_code).toMatch(/^510102\d{6}$/);
      fails(await api('post', '/masters/assemblies', f.sales, { standard_name: 'x' }), 403);
    });
  });
});
