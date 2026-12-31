import { randomUUID } from 'crypto';
import { Client } from 'pg';
import request from 'supertest';
import {
  uniqueGstin, api, balances, BASE, bridge, createItem, db, dbRejects, employeeIn, Fixtures, fails, forgedToken, invoiceReminder, masterSupplier, ok, otherCompany, RUN, setupFixtures, tokenFor,
} from './helpers';

/**
 * One fresh job driven BR-02 -> BR-07 through the live API, asserting the
 * integrity rules at each stage. Tests run in order and share state `s`; if an
 * early stage breaks, later stages fail too (the first failure is the real one).
 *
 * Stock story for the one material line (fresh item => starts at 0):
 *   MR needs 8 -> shortage 8 -> supplier offers 10 -> GRN receives 10:
 *   8 accepted (MAIN), 1 rejected + 1 held (QUARANTINE) -> reserve 8 ->
 *   issue 8 (MAIN -> ENGINEER_HELD) -> consume 5, return 3 -> MAIN 3.
 */
describe('Job lifecycle integrity (BR-02 -> BR-07)', () => {
  let c: Client;
  let f: Fixtures;
  const s: Record<string, any> = {};

  const P = () => f.purchase;
  const E = () => f.engineer;
  /** GET /next-step/JOB/:id (§4z) as `actor`; `keys` = primary + also action keys. */
  const ns = async (actor = f.purchase, id = s.job) => ok(await api('get', `/next-step/JOB/${id}`, actor));
  const keys = (n: any) => [n.primary?.key, ...n.also.map((t: any) => t.key)].filter(Boolean);

  beforeAll(async () => {
    c = await db();
    f = await setupFixtures(c);
    s.item = await createItem(f.purchase, true, 'flow-part');
    s.draftItem = await createItem(f.purchase, false, 'flow-unapproved');
    s.bridgeOk = await bridge(c, s.item, 'APPROVED');
    s.bridgePending = await bridge(c, s.draftItem, 'PENDING_APPROVAL');
  });
  afterAll(() => c?.end());

  // ============================================================== BR-02
  describe('BR-02 inward -> Job ID -> assignment', () => {
    it('rejects a caller-supplied JIN number', async () => {
      fails(await api('post', '/inward-receipts', P(), {
        customer_id: f.customerId, receipt_at: new Date().toISOString(), receipt_channel: 'WALK_IN', customer_dc_number: `DC-${RUN}`,
        jin_number: 'FAKE-0001',
      }), 400, /jin_number/);
    });

    it('creates JIN, adds a 2-unit group and expands it into 2 units', async () => {
      s.jin = ok(await api('post', '/inward-receipts', P(), {
        customer_id: f.customerId, receipt_at: new Date().toISOString(), receipt_channel: 'WALK_IN', customer_dc_number: `DC-${RUN}`,
        notes: `integrity ${RUN}`,
      }));
      const g = ok(await api('post', `/inward-receipts/${s.jin.id}/equipment-groups`, P(), {
        assembly_id: f.assemblyId, quantity_received: 2,
      }));
      const ex = ok(await api('post', `/equipment-groups/${g.id}/expand`, P(), {
        location_id: f.custodyLocationId, custodian_id: f.purchase,
      }));
      expect(ex.units).toHaveLength(2);
      [s.unit1, s.unit2] = ex.units.map((u: any) => u.id);
    });

    it('photo-before-verify: a unit without a photo cannot be verified', async () => {
      fails(await api('post', `/equipment-units/${s.unit1}/verify`, P()), 400, /photo/i);
      const jobs = await c.query(`SELECT count(*)::int n FROM service_jobs WHERE unit_id=$1`, [s.unit1]);
      expect(jobs.rows[0].n).toBe(0);
    });

    it('one Job ID per unit: verify allocates exactly one, re-verify is rejected', async () => {
      for (const u of [s.unit1, s.unit2]) {
        ok(await api('post', `/equipment-units/${u}/photos`, P(), { file_uri: `s3://it/${u}.jpg`, file_name: 'unit.jpg' }));
      }
      const v1 = ok(await api('post', `/equipment-units/${s.unit1}/verify`, P()));
      const v2 = ok(await api('post', `/equipment-units/${s.unit2}/verify`, P()));
      s.job = v1.job.id;
      s.job2 = v2.job.id; // never driven past BR-02: used for BR-08 negative/waiver cases
      expect(v1.job.unit_id).toBe(s.unit1);
      expect(v1.job.job_number).not.toBe(v2.job.job_number);

      fails(await api('post', `/equipment-units/${s.unit1}/verify`, P()), 400, /already verified/);
      const jobs = await c.query(`SELECT count(*)::int n FROM service_jobs WHERE unit_id=$1`, [s.unit1]);
      expect(jobs.rows[0].n).toBe(1);
      // next step: Purchase assigns an engineer; the stepper starts at ASSIGN
      const n0 = await ns();
      expect(n0).toMatchObject({ kind: 'JOB', record_number: v1.job.job_number, done: false });
      expect(n0.primary).toMatchObject({ key: 'ASSIGN_ENGINEER', role: 'PURCHASE', viewer_can_act: true, href: `/p/jobs/${s.job}/overview` });
      expect(n0.steps[0]).toMatchObject({ key: 'ASSIGN', state: 'current' });

      // DB layer too: a second Job ID for the same unit violates the schema.
      const msg = await dbRejects(c,
        `INSERT INTO service_jobs(company_id,inward_id,unit_id,job_number) VALUES ($1,$2,$3,$4)`,
        [f.companyId, s.jin.id, s.unit1, `DUP-${RUN}`]);
      expect(msg).toMatch(/unique|duplicate/i);
    });

    it('an ENGINEER cannot assign a job (403); PURCHASE can', async () => {
      fails(await api('post', `/jobs/${s.job}/assign`, E(), { engineer_id: f.engineer }), 403);
      const a = ok(await api('post', `/jobs/${s.job}/assign`, P(), { engineer_id: f.engineer }));
      expect(a.engineer_id).toBe(f.engineer);
      // the assigned engineer acknowledges custody: their step (only theirs), Purchase waits; Admin has no job access
      expect((await ns(E())).primary).toMatchObject({ key: 'ACK_CUSTODY', role: 'ENGINEER', viewer_can_act: true, href: `/jobs/${s.job}` });
      expect((await ns()).primary).toMatchObject({ key: 'ACK_CUSTODY', viewer_can_act: false });
      fails(await api('get', `/next-step/JOB/${s.job}`, f.admin), 403);
    });

    it('role comes from the server, not the request (forged PURCHASE token is 401)', async () => {
      // A client-built token claiming PURCHASE for this company, signed with a key the server doesn't know.
      const forged = forgedToken({ sub: f.engineer, role: 'PURCHASE', company_id: f.companyId });
      fails(await api('post', `/jobs/${s.job}/assign`, undefined, { engineer_id: f.engineer },
        { Authorization: `Bearer ${forged}` }), 401);
    });
  });

  // ============================================================== BR-03
  describe('BR-03 custody -> inspection -> material request', () => {
    it('material request is blocked until Purchase accepts an inspection', async () => {
      ok(await api('post', `/jobs/${s.job}/custody-ack`, E(), { condition_note: 'ok' }));
      fails(await api('post', `/jobs/${s.job}/material-requests`, E(), { priority: 'NORMAL' }),
        400, /accepted inspection/i);
    });

    it('next step after custody: the engineer starts the inspection timer first (047 gate)', async () => {
      expect((await ns(E())).primary).toMatchObject({ key: 'START_INSPECTION', role: 'ENGINEER', href: `/jobs/${s.job}/inspect` });
    });

    it('inspection session -> report -> Purchase ACCEPT', async () => {
      const sess = ok(await api('post', `/jobs/${s.job}/inspection-sessions`, E()));
      // pause needs a reason; Purchase can't drive the engineer's timer; resume restarts it (coverage audit 1 Dec 2026)
      fails(await api('post', `/inspection-sessions/${sess.id}/pause`, E(), {}), 400);
      fails(await api('post', `/inspection-sessions/${sess.id}/pause`, P(), { pause_reason: 'x' }), 403);
      expect(ok(await api('post', `/inspection-sessions/${sess.id}/pause`, E(), { pause_reason: 'waiting for a manual' })).status).toBe('PAUSED');
      expect(ok(await api('post', `/inspection-sessions/${sess.id}/resume`, E())).status).toBe('ACTIVE');
      const sessions = ok(await api('get', `/jobs/${s.job}/inspection-sessions`, E()));
      expect(sessions.sessions.map((x: any) => x.id)).toContain(sess.id);
      expect(ok(await api('get', `/jobs/${s.job}`, E())).id).toBe(s.job);
      ok(await api('post', `/inspection-sessions/${sess.id}/stop`, E()));
      const rep = ok(await api('post', `/jobs/${s.job}/inspection-reports`, E()));
      fails(await api('post', `/inspection-reports/${rep.id}/submit`, E(), {
        inspection_description: 'no photo yet', outcome: 'REPAIR_REQUIRED',
      }), 400, /photo/i);
      ok(await api('post', `/inspection-reports/${rep.id}/media`, E(), {
        media_type: 'PHOTO', file_uri: `s3://it/insp-${RUN}.jpg`, file_name: 'insp.jpg',
      }));
      ok(await api('post', `/inspection-reports/${rep.id}/submit`, E(), {
        inspection_description: 'DC bus capacitor failed', outcome: 'REPAIR_REQUIRED',
      }));
      expect((await ns()).primary).toMatchObject({ key: 'REVIEW_INSPECTION', role: 'PURCHASE', viewer_can_act: true, href: `/p/jobs/${s.job}/inspection` });
      const rv = ok(await api('post', `/inspection-reports/${rep.id}/review`, P(), { decision: 'ACCEPT' }));
      expect(rv.version.version_status).toBe('ACCEPTED');
      // accepted as REPAIR_REQUIRED: the engineer requests parts (051 INSPECTION_ACCEPTED)
      const n = await ns(E());
      expect(n.primary).toMatchObject({ key: 'SUBMIT_MR', role: 'ENGINEER', viewer_can_act: true, href: `/jobs/${s.job}/material` });
      expect(n.steps.find((x: any) => x.key === 'REVIEW').state).toBe('done');
    });

    it('APPROVED items only: a PENDING_APPROVAL item line is rejected', async () => {
      s.mr = ok(await api('post', `/jobs/${s.job}/material-requests`, E(), { priority: 'NORMAL' })).id;
      fails(await api('post', `/material-requests/${s.mr}/lines`, E(), { item_bridge_id: s.bridgePending, quantity: 1 }),
        400, /Approved/);
      ok(await api('post', `/material-requests/${s.mr}/lines`, E(), { item_bridge_id: s.bridgeOk, quantity: 8 }));
    });

    // Security fix (19 Nov 2026): GET /material-requests was readable by every role, across the whole company.
    it('GET /material-requests: Purchase / Management see the inbox; an Engineer only their own; Sales / Stores 403', async () => {
      const ids = async (actor: string) => ok<{ id: string }[]>(await api('get', '/material-requests', actor)).map((r) => r.id);
      expect(await ids(P())).toContain(s.mr);
      expect(await ids(f.mgmt)).toContain(s.mr);
      expect(await ids(E())).toContain(s.mr); // responsible + currently assigned engineer
      const otherEngineer = await employeeIn(c, f.companyId, 'ENG', 'ENGINEER', 'MRX');
      expect(await ids(otherEngineer)).not.toContain(s.mr);
      fails(await api('get', '/material-requests', f.sales), 403);
      fails(await api('get', '/material-requests', f.stores), 403);
    });

    it('no approval gate: submit lands directly in Purchase inbox as SUBMITTED', async () => {
      const sub = ok(await api('post', `/material-requests/${s.mr}/submit`, E()));
      expect(sub.status).toBe('SUBMITTED');
      const inbox = ok(await api('get', `/material-requests?status=SUBMITTED`, P()));
      expect(inbox.map((r: any) => r.id)).toContain(s.mr);
      // There is no approve endpoint to call.
      fails(await api('post', `/material-requests/${s.mr}/approve`, P()), 404);
      expect((await ns()).primary).toMatchObject({ key: 'PROCESS_MR', role: 'PURCHASE', href: `/p/requests?mr=${s.mr}&job=${s.job}` });
    });

    it('edit-lock deadline = 1 WORKING hour after submit (working calendar)', async () => {
      const r = (await c.query(
        `SELECT self_edit_deadline_at, submitted_at,
                cal_add_working_minutes(company_id, submitted_at, 60) AS expected
           FROM br03_material_requests WHERE id=$1`, [s.mr])).rows[0];
      expect(r.self_edit_deadline_at).not.toBeNull();
      expect(r.self_edit_deadline_at.getTime()).toBe(r.expected.getTime());
      expect(r.self_edit_deadline_at.getTime()).toBeGreaterThan(r.submitted_at.getTime());
    });

    it('locks when Purchase starts processing: direct line edits blocked, change-request path works', async () => {
      ok(await api('post', `/material-requests/${s.mr}/start-processing`, P()));
      // Processing started => locked even though the 1-working-hour window is still open.
      fails(await api('post', `/material-requests/${s.mr}/lines`, E(), { item_bridge_id: s.bridgeOk, quantity: 1 }),
        400, /locked/i);
      const cr = ok(await api('post', `/material-requests/${s.mr}/change-requests`, E(), {
        change_reason: 'integrity test', proposed_change: { note: 'no-op' },
      }));
      const rv = ok(await api('post', `/material-requests/${s.mr}/change-requests/${cr.id}/review`, P(), {
        decision: 'REJECTED', comment: 'keep original',
      }));
      expect(rv.review_status).toBe('REJECTED');
      const mr = ok(await api('get', `/material-requests/${s.mr}`, P()));
      expect(mr.lines).toHaveLength(1);
      expect(Number(mr.lines[0].quantity)).toBe(8);
    });
  });

  // ============================================================== BR-04
  describe('BR-04 stock check -> RFQ -> quotation', () => {
    const SUPPLIER_PRICE = 123.45;

    it('stock check posts nothing and records the full shortage', async () => {
      const chk = ok(await api('post', `/jobs/${s.job}/stock-checks`, P(), { material_request_id: s.mr }));
      expect(Number(chk.lines[0].shortage_quantity)).toBe(8);
      const j = await c.query(`SELECT count(*)::int n FROM fdn_inventory_journal WHERE item_id=$1`, [s.item]);
      expect(j.rows[0].n).toBe(0);
    });

    it('next step after the stock check: ask suppliers for the shortage', async () => {
      expect((await ns()).primary).toMatchObject({ key: 'CREATE_RFQ', role: 'PURCHASE', href: `/p/jobs/${s.job}/sourcing` });
    });

    it('RFQ "Send to supplier" (058): Supplier Master pick, request logged to the outbox (not sent), offer recorded by hand + marked valid', async () => {
      const sh = ok(await api('get', `/jobs/${s.job}/shortages`, P()));
      const rfq = ok(await api('post', `/jobs/${s.job}/rfqs`, P(), {
        lines: [{ shortage_source_id: sh[0].id, technical_specification: '470uF 450V 105C' }],
      }));
      s.rfq = rfq.id;
      // Next step on the job: the draft RFQ must be sent first (same SEND_RFQ key as the sales enquiry)
      expect((await ns()).primary).toMatchObject({ key: 'SEND_RFQ', role: 'PURCHASE', label: 'Send to supplier',
        href: `/p/rfqs/${rfq.id}?tab=suppliers&action=invite` });
      const sup = await masterSupplier(P(), 'RFQ');
      // no free-typed supplier any more: the old body and an unknown supplier are refused
      fails(await api('post', `/rfqs/${rfq.id}/supplier-invites`, P(), { supplier_name_snapshot: `IT Supplier ${RUN}` }), 400, /supplier/i);
      fails(await api('post', `/rfqs/${rfq.id}/supplier-invites`, P(), { supplier_ids: [randomUUID()] }), 400, /not found in the Supplier Master/);
      fails(await api('post', `/rfqs/${rfq.id}/supplier-invites`, f.sales, { supplier_ids: [sup.id] }), 403);
      const sent = ok(await api('post', `/rfqs/${rfq.id}/supplier-invites`, P(), { supplier_ids: [sup.id], channel: 'WHATSAPP' }));
      expect(sent.invites).toHaveLength(1);
      expect(sent.invites[0]).toMatchObject({ supplier_master_id: sup.id, supplier_name_snapshot: sup.legal_name, invitation_status: 'SENT' });
      const cfg = (await c.query(`SELECT notifications_enabled FROM company_policy_config WHERE company_id=$1`, [f.companyId])).rows[0];
      expect(sent.requests).toHaveLength(1);
      expect(sent.requests[0]).toMatchObject({ supplier_id: sup.id, supplier_name: sup.legal_name, channel: 'WHATSAPP',
        status: cfg?.notifications_enabled ? 'QUEUED' : 'SUPPRESSED', will_send: false });
      expect(sent.requests[0].blockers.length).toBeGreaterThan(0);   // template unapproved / no provider: nothing actually goes out
      const ob = (await c.query(`SELECT * FROM notification_outbox WHERE id=$1`, [sent.requests[0].outbox_id])).rows[0];
      expect(ob).toMatchObject({ event_code: 'RFQ_QUOTE_REQUEST', recipient_kind: 'SUPPLIER', recipient_id: sup.id, entity_table: 'br04_rfqs',
        entity_id: rfq.id, channel: 'WHATSAPP', provider_message_id: null });
      expect(ob.status).not.toBe('SENT');
      expect(ob.payload).toMatchObject({ document_number: sent.rfq_number, manual: true });
      expect(ob.payload.items).toMatch(/470uF 450V 105C/);
      expect((await c.query(`SELECT count(*)::int n FROM activity_audit_log WHERE entity_id=$1 AND action='NTF_RFQ_QUOTE_REQUESTED'`,
        [rfq.id])).rows[0].n).toBe(1);
      fails(await api('post', `/rfqs/${rfq.id}/supplier-invites`, P(), { supplier_ids: [sup.id] }), 400, /already on this RFQ/);
      expect((await ns()).primary).toMatchObject({ key: 'RECORD_SUPPLIER_QUOTES', href: `/p/rfqs/${rfq.id}` });
      // the RFQ shows "Sent to <supplier>" with the request
      const shown = ok(await api('get', `/rfqs/${rfq.id}`, P()));
      expect(shown.rfq_status).toBe('SENT');
      expect(shown.invites[0]).toMatchObject({ supplier_code: sup.supplier_code,
        quote_request: { outbox_id: sent.requests[0].outbox_id, channel: 'WHATSAPP', requests_count: 1 } });
      const inv = sent.invites[0];
      // Purchase records the supplier's quotation by hand
      ok(await api('post', `/rfqs/${rfq.id}/offers`, P(), {
        supplier_invite_id: inv.id,
        lines: [{ rfq_line_id: rfq.lines[0].id, offered_quantity: 10, quoted_unit_price: SUPPLIER_PRICE }],
      }));
      const full = ok(await api('get', `/rfqs/${rfq.id}`, P()));
      s.offerLine = full.offers[0].lines[0].id;
      ok(await api('post', `/offer-lines/${s.offerLine}/mark-validity`, P(), { valid: true }));
    });

    it('next step with the supplier offer in: prepare the customer quote', async () => {
      expect((await ns()).primary).toMatchObject({ key: 'CREATE_QUOTE', role: 'PURCHASE', href: `/p/jobs/${s.job}/quote` });
    });

    it('manual price: total is exactly the typed prices, even below supplier cost', async () => {
      const q = ok(await api('post', `/jobs/${s.job}/quotes`, P(), {
        quote_type: 'ITEM', reference_offer_line_id: s.offerLine, procurement_offer_line_id: s.offerLine,
        lines: [
          { line_type: 'MATERIAL', line_description: 'Capacitor', quantity: 8, uom: 'NOS', net_unit_price_pre_tax: 100 },
          { line_type: 'REPAIR_SERVICE', line_description: 'Repair', quantity: 1, uom: 'NOS', net_unit_price_pre_tax: 1000 },
        ],
      }));
      s.quote = q.id;
      expect(Number(q.revision.original_authorised_pre_tax)).toBe(1800);
      expect(Number(q.revision.revised_pre_tax)).toBe(1800);
      expect(Number(q.lines[0].net_unit_price_pre_tax)).toBe(100); // < 123.45 supplier cost: no markup formula
    });

    it('supplier cost never appears in the quote response (Purchase or Sales view)', async () => {
      for (const actor of [P(), f.sales]) {
        const body = JSON.stringify(ok(await api('get', `/quotes/${s.quote}`, actor)));
        expect(body).not.toContain(String(SUPPLIER_PRICE));
        expect(body).not.toMatch(/quoted_unit_price|supplier_name|unit_price"/);
      }
    });

    it('SALES cannot create or revise a price (403)', async () => {
      const lines = [{ line_type: 'REPAIR_SERVICE', line_description: 'x', quantity: 1, uom: 'NOS', net_unit_price_pre_tax: 1 }];
      fails(await api('post', `/quotes/${s.quote}/revise`, f.sales, { revision_reason: 'sales edit', lines }), 403);
      fails(await api('post', `/jobs/${s.job}/quotes`, f.sales, { quote_type: 'ITEM', lines }), 403);
    });

    it('mandatory upfront: a validity date already in the past is refused at entry (an expired quote can never be authorised)', async () => {
      const lines = [{ line_type: 'REPAIR_SERVICE', line_description: 'x', quantity: 1, uom: 'NOS', net_unit_price_pre_tax: 1 }];
      fails(await api('post', `/quotes/${s.quote}/revise`, P(), { revision_reason: 'past date', lines, valid_until: '2020-01-01' }),
        400, /Valid until can't be in the past/);
      fails(await api('post', `/jobs/${s.job}/quotes`, P(), { quote_type: 'ITEM', lines, valid_until: '2020-01-01' }), 400, /Valid until can't be in the past/);
    });

    const revLines = (repair: number) => [
      { line_type: 'MATERIAL', line_description: 'Capacitor', quantity: 8, uom: 'NOS', net_unit_price_pre_tax: 100 },
      { line_type: 'REPAIR_SERVICE', line_description: 'Repair', quantity: 1, uom: 'NOS', net_unit_price_pre_tax: repair },
    ];

    // Threshold = company_policy_config.max_discount_percent (migration 026; client-confirmed 5%, unset = 10%).
    it('discount within the threshold (5% off) needs no extra approval', async () => {
      const r = ok(await api('post', `/quotes/${s.quote}/revise`, P(), { revision_reason: '5% off', lines: revLines(910) }));
      expect(Number(r.revision.revised_pre_tax)).toBe(1710);
    });

    it('discount over the threshold (50% off) is blocked without an explicit approver + reason', async () => {
      fails(await api('post', `/quotes/${s.quote}/revise`, P(), { revision_reason: '50% off', lines: revLines(100) }),
        400, /more than [\d.]+% below the originally authorised price/);
      fails(await api('post', `/quotes/${s.quote}/revise`, P(), {
        revision_reason: '50% off', lines: revLines(100), higher_discount_approved_by_id: f.purchase2,
      }), 400, /higher.discount reason/i);
    });

    it('the company threshold is read at insert: 6% off is blocked at 5% and allowed at 10% (config restored)', async () => {
      const saved = (await c.query(`SELECT * FROM company_policy_config WHERE company_id=$1`, [f.companyId])).rows;
      try {
        ok(await api('put', '/company-config', f.admin, { max_discount_percent: 5 }));
        fails(await api('post', `/quotes/${s.quote}/revise`, P(), { revision_reason: '6% off', lines: revLines(892) }),
          400, /more than 5% below/);
        // 10%: the DB function alone (no revision is written by this test)
        ok(await api('put', '/company-config', f.admin, { max_discount_percent: 10 }));
        expect(Number((await c.query(`SELECT br04_max_discount_percent($1) AS v`, [f.companyId])).rows[0].v)).toBe(10);
      } finally {
        await c.query(`DELETE FROM company_policy_config WHERE company_id=$1`, [f.companyId]);
        for (const r of saved) {
          const cols = Object.keys(r);
          await c.query(`INSERT INTO company_policy_config(${cols.join(',')}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(',')})`,
            cols.map((k) => r[k]));
        }
      }
    });

    it('discount over the threshold succeeds with explicit approver + reason, recorded on the revision', async () => {
      const r = ok(await api('post', `/quotes/${s.quote}/revise`, P(), {
        revision_reason: '50% off', lines: revLines(100),
        higher_discount_approved_by_id: f.purchase2, higher_discount_reason: 'key account',
      }));
      expect(Number(r.revision.revised_pre_tax)).toBe(900);
      expect(r.revision.higher_discount_approved_by_id).toBe(f.purchase2);
      expect(r.revision.higher_discount_approved_at).toBeTruthy();
      s.quoteRevision = r.revision.id;
    });
  });

  // ============================================================== BR-05
  describe('BR-05 customer authority -> authorisation -> release', () => {
    it('email authorisation is first-class (needs sender + received time, no PO ref)', async () => {
      fails(await api('post', `/jobs/${s.job}/customer-authority`, P(), { authority_type: 'EMAIL_AUTHORISATION' }),
        400, /Customer email sender is required/);
      const o = ok(await api('post', `/jobs/${s.job}/customer-authority`, P(), {
        authority_type: 'EMAIL_AUTHORISATION', customer_email_sender: 'buyer@example.com',
        customer_email_received_at: new Date().toISOString(),
      }));
      expect(o.order_type).toBe('EMAIL_AUTHORISATION');
      expect(o.customer_order_ref).toBeNull();
      s.order = o.id;
      ok(await api('post', `/customer-authority/${s.order}/verify`, P(), {}));
    });

    // Since the 16 Nov 2026 server-side guard, a customer response (and so an allocation + authorisation) cannot exist
    // for a revision that was never sent: the API rejects the response itself, before any BR-05 ref is created.
    it('cannot record a customer response (so cannot authorise) against a quote that was never sent', async () => {
      fails(await api('post', `/jobs/${s.job}/quote-responses`, f.sales, {
        br04_quote_revision_id: s.quoteRevision, response_type: 'ACCEPTED', response_channel: 'EMAIL',
      }), 400, /not been sent/);
      expect(ok(await api('get', `/jobs/${s.job}/quote-responses`, f.sales))).toHaveLength(0);
      expect(ok(await api('get', `/jobs/${s.job}/authorisations`, P()))).toHaveLength(0);
    });

    it('after release-to-sales + send, the email authority authorises the job', async () => {
      fails(await api('post', `/quotes/${s.quote}/send`, f.sales), 400, /released to Sales/);
      expect((await ns()).primary).toMatchObject({ key: 'RELEASE_QUOTE', role: 'PURCHASE' });
      ok(await api('post', `/quotes/${s.quote}/release-to-sales`, P(), { assigned_sales_id: f.sales }));
      // 058 chain: the quote Sales now holds is built on the offer recorded by hand from the Supplier Master supplier
      const held = ok(await api('get', `/quotes/${s.quote}`, f.sales));
      // the quote was built on that offer (first revision; later revisions only re-price the lines)
      expect(held.revisions[0]).toMatchObject({ reference_offer_line_id: s.offerLine });
      expect(held.revisions.find((r: any) => r.id === s.quoteRevision)).toMatchObject({
        quote_status: 'RELEASED_TO_SALES', assigned_sales_id: f.sales });
      const offerInvite = (await c.query(
        `SELECT i.supplier_master_id FROM br04_supplier_offer_lines ol JOIN br04_supplier_offer_versions v ON v.id = ol.offer_version_id
           JOIN br04_supplier_offer_headers h ON h.id = v.offer_header_id JOIN br04_rfq_supplier_invites i ON i.id = h.supplier_invite_id
          WHERE ol.id=$1`, [s.offerLine])).rows[0];
      expect(offerInvite.supplier_master_id).toBeTruthy();
      expect((await ns(f.sales)).primary).toMatchObject({ key: 'SEND_QUOTE', role: 'SALES', viewer_can_act: true, href: `/s/quotes/${s.quote}` });
      ok(await api('post', `/quotes/${s.quote}/send`, f.sales));
      expect((await ns(f.sales)).primary).toMatchObject({ key: 'RECORD_RESPONSE', role: 'SALES', viewer_can_act: true });
      const resp = ok(await api('post', `/jobs/${s.job}/quote-responses`, f.sales, {
        br04_quote_revision_id: s.quoteRevision, response_type: 'ACCEPTED', response_channel: 'EMAIL',
      }));
      s.quoteRef = resp.quote_revision_ref_id;
      // 051: Sales recorded the acceptance -> Purchase is told to authorise the job (BR-05 audits into its own table)
      const accepted = async () => ok<{ rows: any[] }>(await api('get', '/notifications?page_size=100', P())).rows
        .find((n) => n.notif_type === 'QUOTE_ACCEPTED' && n.entity_id === s.job);
      expect(await accepted()).toMatchObject({ link: `/p/jobs/${s.job}/authorisation`, resolved_at: null });
      // the customer's email authority was verified earlier: the next step is allocating it to this job
      expect((await ns()).primary).toMatchObject({ key: 'ALLOCATE_ORDER', role: 'PURCHASE', href: `/p/jobs/${s.job}/authorisation` });
      const respRow = ok(await api('get', `/jobs/${s.job}/quote-responses`, P())).find((r: any) => r.quote_revision_id === s.quoteRef);
      expect(Number(respRow.quote_total_pre_tax)).toBe(900);

      // Pre-flight (29 Dec 2026, B-147): a second customer order allocated for PART of the quote (₹250 of ₹900). The repair invoice
      // would refuse it (br08_build_invoice), so the warning shows at allocation / verify / authorise, and once authorised the job's
      // Next step is blocked with the reason + fix -- long before anyone reaches the invoice.
      const o2 = ok(await api('post', `/jobs/${s.job}/customer-authority`, P(), {
        authority_type: 'EMAIL_AUTHORISATION', customer_email_sender: 'buyer2@example.com', customer_email_received_at: new Date().toISOString() }));
      ok(await api('post', `/customer-authority/${o2.id}/verify`, P(), {}));
      const part = ok(await api('post', `/jobs/${s.job}/order-allocations`, P(), {
        order_id: o2.id, quote_revision_ref_id: s.quoteRef, allocated_pre_tax: 250 }));
      const partRow = ok(await api('get', `/jobs/${s.job}/order-allocations`, P())).find((x: any) => x.id === part.id);
      expect(partRow).toMatchObject({ invoice_blocker_kind: 'PARTIAL_ACCEPTANCE' });
      expect(Number(partRow.quote_total_pre_tax)).toBe(900);
      expect(partRow.invoice_blocker).toMatch(/authorised for ₹250\.00 but quote .* totals ₹900\.00/);
      const nV = await ns();
      expect(nV.primary).toMatchObject({ key: 'VERIFY_ALLOCATION', blocker: null, viewer_can_act: true });
      expect(nV.primary.warning.reason).toMatch(/partly accepted quote is not decided/);
      ok(await api('post', `/order-allocations/${part.id}/verify`, P()));
      const nAu = await ns();
      expect(nAu.primary).toMatchObject({ key: 'AUTHORISE_JOB', blocker: null });
      expect(nAu.primary.warning).toMatchObject({ fix_role: 'PURCHASE', fix_key: 'REVISE_QUOTE' });
      ok(await api('post', `/jobs/${s.job}/authorisations`, P(), { order_job_allocation_id: part.id }));
      const nP = await ns();
      const resolve = [nP.primary, ...nP.also].find((t: any) => t?.key === 'RESOLVE_INVOICE_TERMS');
      expect(resolve).toMatchObject({ role: 'PURCHASE', title: expect.stringMatching(/Invoice will be refused/) });
      expect(resolve.blocker.reason).toMatch(/authorised for ₹250\.00/);
      expect(nP.steps.find((x: any) => x.key === 'INVOICE')).toMatchObject({ state: 'blocked' });

      // the fix: the order for the full quote total, verified and authorised again (supersedes the partial authorisation)
      const alloc = ok(await api('post', `/jobs/${s.job}/order-allocations`, P(), {
        order_id: s.order, quote_revision_ref_id: s.quoteRef, allocated_pre_tax: 900,
      }));
      s.alloc = alloc.id;
      ok(await api('post', `/order-allocations/${s.alloc}/verify`, P()));
      const fullRow = ok(await api('get', `/jobs/${s.job}/order-allocations`, P())).find((x: any) => x.id === s.alloc);
      expect(fullRow).toMatchObject({ invoice_blocker: null, invoice_blocker_kind: null });
      const a = ok(await api('post', `/jobs/${s.job}/authorisations`, P(), { order_job_allocation_id: s.alloc }));
      expect(a.authorisation_kind).toBe('EMAIL_AUTHORISATION');
      expect((await accepted()).resolved_reason).toBe('Handled');
      const nA = await ns();
      expect(nA.primary).toMatchObject({ key: 'RECHECK_STOCK', role: 'PURCHASE' });
      expect(nA.steps.find((x: any) => x.key === 'AUTHORISATION').state).toBe('done');
      expect([nA.primary, ...nA.also].some((t: any) => t?.key === 'RESOLVE_INVOICE_TERMS')).toBe(false);
      expect(nA.steps.find((x: any) => x.key === 'INVOICE').state).not.toBe('blocked');
    });

    it('quote-response + allocation reads name the BR-04 revision behind the BR-05 ref', async () => {
      const quote = ok(await api('get', `/quotes/${s.quote}`, P()));
      const rev = quote.revisions.find((r: any) => r.id === s.quoteRevision);
      const expected = {
        source_br04_quote_revision_id: s.quoteRevision, quote_id: s.quote,
        quote_number: quote.quote_number, revision_no: rev.revision_no,
      };
      const resp = ok(await api('get', `/jobs/${s.job}/quote-responses`, f.sales))
        .find((r: any) => r.quote_revision_id === s.quoteRef);
      expect(resp).toMatchObject(expected);
      const alloc = ok(await api('get', `/jobs/${s.job}/order-allocations`, P())).find((a: any) => a.id === s.alloc);
      expect(alloc).toMatchObject({ ...expected, accepted_quote_revision_id: s.quoteRef });
    });

    it('quote detail shows the Sales person each revision was released to (null before release)', async () => {
      const quote = ok(await api('get', `/quotes/${s.quote}`, P()));
      const released = quote.revisions.find((r: any) => r.id === s.quoteRevision);
      expect(released.assigned_sales_id).toBe(f.sales);
      expect(released.released_to_sales_by_id).toBe(f.purchase);
      expect(released.released_to_sales_at).toBeTruthy();
      for (const r of quote.revisions.filter((x: any) => x.id !== s.quoteRevision)) {
        expect(r).toMatchObject({ assigned_sales_id: null, released_to_sales_by_id: null, released_to_sales_at: null });
      }
    });

    it('stock recheck + job release', async () => {
      const rc = ok(await api('post', `/jobs/${s.job}/stock-rechecks`, P(), { material_request_id: s.mr }));
      s.recheckLine = rc.lines[0].id;
      ok(await api('post', `/jobs/${s.job}/release`, P(), { release_notes: 'integrity' }));
      // no stock (pre-GRN) and no PO yet: raise a supplier PO
      expect(keys(await ns())).toContain('RAISE_PO');
    });
  });

  // ============================================================== BR-06
  describe('BR-06 PO -> GRN -> stock', () => {
    it('PO released, acknowledged; GRN of 10 created by Stores', async () => {
      const po = ok(await api('post', `/jobs/${s.job}/purchase-orders`, P(), { offer_line_ids: [s.offerLine] }));
      ok(await api('post', `/purchase-orders/${po.id}/release`, P()));
      expect((await ns()).primary).toMatchObject({ key: 'RECORD_PO_ACK', href: `/p/orders/${po.id}` });
      ok(await api('post', `/purchase-orders/${po.id}/acknowledge`, P(), { supplier_reference: `SO-${RUN}` }));
      fails(await api('post', `/purchase-orders/${po.id}/grns`, P(), { lines: [] }), 403); // Purchase isn't Stores
      expect((await ns(f.stores)).primary).toMatchObject({ key: 'RECEIVE_PO', role: 'STORES_QUALITY', viewer_can_act: true, href: `/st/receive/${po.id}` });
      const grn = ok(await api('post', `/purchase-orders/${po.id}/grns`, f.stores, {
        lines: [{ po_line_id: po.lines[0].id, received_quantity: 10 }],
      }));
      s.grnLine = grn.lines[0].id;
      s.grn = grn.id;
      s.po = po.id;
      s.poLine = po.lines[0].id;
      s.poOrdered = Number(po.lines[0].quantity);
      // A GRN that is only counted (not yet posted) does not move the PO.
      expect(ok(await api('get', `/purchase-orders/${po.id}`, P())).po_status).toBe('ACKNOWLEDGED');
      expect(ok(await api('get', `/jobs/${s.job}/purchase-orders`, P())).map((x: any) => x.id)).toContain(po.id);
      fails(await api('get', `/jobs/${s.job}/purchase-orders`, f.sales), 403);
      expect(ok(await api('get', `/purchase-orders/${po.id}/grns`, P())).map((x: any) => x.id)).toEqual([grn.id]);
      expect(ok(await api('get', `/grns/${grn.id}`, f.stores)).lines.map((l: any) => l.id)).toEqual([grn.lines[0].id]);
      expect((await ns(f.stores)).primary).toMatchObject({ key: 'POST_GRN', href: `/st/grns/${grn.id}` });
      // 057 carry-forward: the supplier reference Purchase typed on the acknowledgement reaches Stores' PO + GRN screens,
      // Purchase's register and Management's view without being typed again
      const sd = ok(await api('get', `/stores/grns/${grn.id}`, f.stores));
      expect(sd.supplier_reference).toBe(`SO-${RUN}`);
      expect(Array.isArray(sd.supplier_quote_refs)).toBe(true);
      expect(ok(await api('get', `/stores/purchase-orders/${po.id}`, f.stores)).supplier_reference).toBe(`SO-${RUN}`);
      expect(ok(await api('get', `/purchase-orders/${po.id}`, P())).supplier_reference).toBe(`SO-${RUN}`);
      expect(ok(await api('get', `/management/purchase-orders/${po.id}`, f.mgmt)).supplier_reference).toBe(`SO-${RUN}`);
    });

    // Stores desk reads (CLAUDE.md §4i "Stores desk reads"): what the Stores screens need, quantities only.
    const PRICE_RE = /unit_price|currency_code|payment_terms/;
    it('Stores desk: the PO is on the receivable list with its acknowledgement; PO lines carry item + qty, never price', async () => {
      const poNumber = ok(await api('get', `/purchase-orders/${s.po}`, P())).po_number;
      const page = ok(await api('get', `/stores/receivable-pos?search=${encodeURIComponent(poNumber)}`, f.stores));
      expect(page.total).toBe(1);
      expect(page.counts_by_status).toEqual({ RELEASED: 0, ACKNOWLEDGED: 1, SHIPPED: 0 });
      const row = page.rows[0];
      expect(row).toMatchObject({
        po_id: s.po, po_number: poNumber, po_status: 'ACKNOWLEDGED', purchase_purpose: 'CUSTOMER_JOB', job_id: s.job,
        can_receive: true, lines_total: 1, lines_outstanding: s.poOrdered > 10 ? 1 : 0, open_grns: 1, latest_shipment: null,
      });
      expect(row.acknowledgement).toMatchObject({ supplier_reference: `SO-${RUN}` });
      expect(row.job_number).toBeTruthy();
      expect(JSON.stringify(page)).not.toMatch(PRICE_RE);
      expect(ok(await api('get', `/stores/receivable-pos?status=SHIPPED&search=${encodeURIComponent(poNumber)}`, f.stores)).total).toBe(0);

      const po = ok(await api('get', `/stores/purchase-orders/${s.po}`, f.stores));
      expect(JSON.stringify(po)).not.toMatch(PRICE_RE);
      expect(po.lines).toHaveLength(1);
      expect(po.lines[0]).toMatchObject({ po_line_id: s.poLine, line_no: 1, uom: expect.any(String) });
      expect(po.lines[0].item_code).toBeTruthy();
      expect(po.lines[0].item_name).toBeTruthy();
      expect(Number(po.lines[0].received_quantity)).toBe(10);
      expect(Number(po.lines[0].posted_quantity)).toBe(0);
      expect(Number(po.lines[0].outstanding_quantity)).toBe(Math.max(s.poOrdered - 10, 0));
      expect(po.grns).toHaveLength(1);
      expect(po.grns[0]).toMatchObject({ grn_id: s.grn, lines_total: 1, lines_posted: 0, grn_status: 'OPEN' });
    });

    // Purchase PO register + detail additions (CLAUDE.md §4i "Purchase PO register"): the Orders pill.
    const PO_ROW_KEYS = [
      'id', 'po_number', 'po_status', 'purchase_purpose', 'supplier_id', 'supplier_name', 'job_id', 'job_number',
      'sales_order_id', 'sales_order_number', 'customer_name', 'currency_code', 'payment_terms', 'lines_count',
      'value_pre_tax', 'created_at', 'created_by_name', 'released_at', 'released_by_name', 'acknowledgement',
      'latest_shipment', 'expected_date', 'grns_count', 'last_received_at', 'lines_outstanding',
      'supplier_reference', 'supplier_quote_refs', // 057: read live from the acknowledgement / source offers
    ].sort();
    // Offer / sourcing / sell-price fields that must never reach the register.
    const OFFER_RE = /offer_line|offer_version|landed|quoted_|selected_rank|sourcing_authorisation|evidence_uri|revised_pre_tax/;
    it('PO register: GET /purchase-orders lists the PO with job, customer, value, ack and GRN count; nothing from the offer', async () => {
      const po = ok(await api('get', `/purchase-orders/${s.po}`, P()));
      const expectedValue = po.lines.reduce((t: number, l: any) => t + Math.round(Number(l.quantity) * Number(l.unit_price) * 100) / 100, 0);
      const page = ok(await api('get', `/purchase-orders?search=${encodeURIComponent(po.po_number)}`, P()));
      expect(page).toMatchObject({ total: 1, page: 1, page_size: 25 });
      expect(page.counts_by_status).toEqual({ DRAFT: 0, RELEASED: 0, ACKNOWLEDGED: 1, SHIPPED: 0, RECEIVED: 0, CLOSED: 0, CANCELLED: 0 });
      const row = page.rows[0];
      expect(Object.keys(row).sort()).toEqual(PO_ROW_KEYS);
      expect(row.supplier_reference).toBe(`SO-${RUN}`);
      expect(Array.isArray(row.supplier_quote_refs)).toBe(true);
      expect(row).toMatchObject({
        id: s.po, po_status: 'ACKNOWLEDGED', purchase_purpose: 'CUSTOMER_JOB', job_id: s.job, job_number: po.job_number,
        sales_order_id: null, sales_order_number: null, currency_code: po.currency_code, lines_count: 1,
        latest_shipment: null, grns_count: 1, lines_outstanding: s.poOrdered > 10 ? 1 : 0,
      });
      expect(Number(row.value_pre_tax)).toBeCloseTo(expectedValue, 2);
      expect(row.acknowledgement).toMatchObject({ supplier_reference: `SO-${RUN}` });
      expect(row.expected_date).toBe(row.acknowledgement.expected_delivery_date);
      expect(row.customer_name).toBeTruthy();
      expect(row.created_by_name).toBeTruthy();
      expect(row.released_by_name).toBeTruthy();
      expect(row.last_received_at).toBeTruthy();
      expect(JSON.stringify(page)).not.toMatch(OFFER_RE);
      // search by the ack supplier reference and by job; filters narrow, counts ignore them
      expect(ok(await api('get', `/purchase-orders?search=${encodeURIComponent(`SO-${RUN}`)}`, P())).rows.map((r: any) => r.id)).toEqual([s.po]);
      expect(ok(await api('get', `/purchase-orders?job_id=${s.job}`, P())).rows.map((r: any) => r.id)).toContain(s.po);
      const none = ok(await api('get', `/purchase-orders?status=DRAFT,RECEIVED&search=${encodeURIComponent(po.po_number)}`, P()));
      expect(none.total).toBe(0);
      expect(none.counts_by_status.ACKNOWLEDGED).toBe(1);
      expect(ok(await api('get', `/purchase-orders?purpose=SALES_ORDER&search=${encodeURIComponent(po.po_number)}`, P())).total).toBe(0);
    });

    it('PO detail: GET /purchase-orders/:id adds names, acknowledgement, shipments, GRN summary and item/offer refs per line', async () => {
      const po = ok(await api('get', `/purchase-orders/${s.po}`, P()));
      expect(po).toMatchObject({ id: s.po, po_status: 'ACKNOWLEDGED', shipments: [], sales_order_number: null });
      expect(po.job_number).toBeTruthy();
      expect(po.customer_name).toBeTruthy();
      expect(po.created_by_name).toBeTruthy();
      expect(po.released_by_name).toBeTruthy();
      expect(po.acknowledgement).toMatchObject({ supplier_reference: `SO-${RUN}`, recorded_by_id: f.purchase });
      expect(po.acknowledgement.recorded_by_name).toBeTruthy();
      expect(po.grns).toHaveLength(1);
      expect(po.grns[0]).toMatchObject({ grn_id: s.grn, received_by_id: f.stores, lines_total: 1, lines_posted: 0 });
      expect([po.grns[0].received_quantity, po.grns[0].accepted_quantity].map(Number)).toEqual([10, 0]);
      const line = po.lines[0];
      expect(line).toMatchObject({ id: s.poLine, source_br04_offer_line_id: s.offerLine });
      expect(line.unit_price).toBeDefined(); // Purchase already saw unit_price; unchanged
      expect(line.item_code).toBeTruthy();
      expect(line.item_name).toBeTruthy();
      expect(line.product_condition).toBeTruthy();
      expect(Number(line.received_quantity)).toBe(10);
      expect(Number(line.outstanding_quantity)).toBe(Math.max(s.poOrdered - 10, 0));
      // offer discount / freight / landed cost are offer-quantity values, not PO values: never returned
      expect(JSON.stringify(po)).not.toMatch(/landed|quoted_discount|freight_packing/);
    });

    it('PO register: PURCHASE only (Management not yet), company-scoped, filters validated', async () => {
      for (const who of [f.mgmt, f.stores, f.sales, f.engineer, f.finance, f.admin]) {
        fails(await api('get', '/purchase-orders', who), 403);
        fails(await api('get', `/purchase-orders/${s.po}`, who), 403);
      }
      const foreignPurchase = await employeeIn(c, await otherCompany(c), 'PUR', 'PURCHASE', 'POX');
      expect(JSON.stringify(ok(await api('get', '/purchase-orders?page_size=100', foreignPurchase)))).not.toContain(s.po);
      fails(await api('get', `/purchase-orders/${s.po}`, foreignPurchase), 403);
      fails(await api('get', '/purchase-orders?status=OPEN', P()), 400);
      fails(await api('get', '/purchase-orders?purpose=REPAIR', P()), 400);
      fails(await api('get', '/purchase-orders?job_id=not-a-uuid', P()), 400);
      fails(await api('get', '/purchase-orders?page_size=101', P()), 400);
      fails(await api('get', '/purchase-orders?company_id=x', P()), 400);
    });

    it('Management PO view: /management/purchase-orders(/:id) mirror the register + detail with no money; MANAGEMENT only', async () => {
      const po = ok(await api('get', `/purchase-orders/${s.po}`, P()));
      const page = ok(await api('get', `/management/purchase-orders?search=${encodeURIComponent(po.po_number)}`, f.mgmt));
      expect(page).toMatchObject({ total: 1, page: 1, page_size: 25 });
      expect(page.counts_by_status.ACKNOWLEDGED).toBe(1);
      const row = page.rows[0];
      expect(Object.keys(row).sort()).toEqual(PO_ROW_KEYS.filter((k) => k !== 'value_pre_tax' && k !== 'currency_code'));
      expect(row).toMatchObject({ id: s.po, po_status: 'ACKNOWLEDGED', job_id: s.job, lines_count: 1, grns_count: 1 });
      const d = ok(await api('get', `/management/purchase-orders/${s.po}`, f.mgmt));
      expect(d).toMatchObject({ id: s.po, po_number: po.po_number, supplier_name: po.supplier_name_snapshot, job_number: po.job_number });
      expect(d.grns).toHaveLength(1);
      expect(d.acknowledgement).toMatchObject({ supplier_reference: `SO-${RUN}` });
      expect(Object.keys(d.lines[0]).sort()).toEqual([
        'id', 'item_code', 'item_name', 'line_no', 'offered_make', 'offered_part_number', 'outstanding_quantity',
        'part_number', 'part_source', 'product_condition', 'quantity', 'received_quantity', 'uom',
      ]);
      // no supplier money and no offer / sourcing ids anywhere
      const MONEY_RE = /unit_price|value_pre_tax|currency_code|landed|freight|discount|offer_line_id|sourcing_authorisation/;
      expect(JSON.stringify(page)).not.toMatch(MONEY_RE);
      expect(JSON.stringify(d)).not.toMatch(MONEY_RE);
      for (const who of [P(), f.stores, f.sales, f.engineer, f.finance, f.admin]) {
        fails(await api('get', '/management/purchase-orders', who), 403);
        fails(await api('get', `/management/purchase-orders/${s.po}`, who), 403);
      }
      const foreignMgmt = await employeeIn(c, await otherCompany(c), 'PUR', 'MANAGEMENT', 'MPO');
      expect(JSON.stringify(ok(await api('get', '/management/purchase-orders?page_size=100', foreignMgmt)))).not.toContain(s.po);
      fails(await api('get', `/management/purchase-orders/${s.po}`, foreignMgmt), 403);
      fails(await api('get', '/management/purchase-orders?status=OPEN', f.mgmt), 400);
    });

    it('Stores desk: the GRN register + detail show the new GRN OPEN with no photos yet', async () => {
      const grn = ok(await api('get', `/stores/grns/${s.grn}`, f.stores));
      expect(grn).toMatchObject({ grn_id: s.grn, po_id: s.po, grn_status: 'OPEN', lines_total: 1, lines_posted: 0, received_by_id: f.stores });
      expect(grn.received_by_name).toBeTruthy();
      expect(grn.lines[0]).toMatchObject({
        id: s.grnLine, po_line_id: s.poLine, line_no: 1, posted_at: null, posted_by_id: null, media: [], movements: [],
      });
      expect(Number(grn.lines[0].received_quantity)).toBe(10);
      const list = ok(await api('get', `/stores/grns?search=${encodeURIComponent(grn.grn_number)}`, f.stores));
      expect(list.rows.map((r: any) => r.grn_id)).toEqual([s.grn]);
      expect(list.counts_by_status).toEqual({ OPEN: 1, PARTIAL: 0, POSTED: 0 });
      expect(ok(await api('get', `/stores/grns?status=POSTED&search=${encodeURIComponent(grn.grn_number)}`, f.stores)).total).toBe(0);
    });

    it('Stores desk: STORES_QUALITY only, company-scoped, ids + filters validated', async () => {
      for (const path of ['/stores/receivable-pos', `/stores/purchase-orders/${s.po}`, '/stores/grns', `/stores/grns/${s.grn}`]) {
        fails(await api('get', path, P()), 403);
        fails(await api('get', path, f.sales), 403);
      }
      const foreignStores = await employeeIn(c, await otherCompany(c), 'PUR', 'STORES_QUALITY', 'STX');
      fails(await api('get', `/stores/purchase-orders/${s.po}`, foreignStores), 403);
      fails(await api('get', `/stores/grns/${s.grn}`, foreignStores), 403);
      expect(JSON.stringify(ok(await api('get', '/stores/grns?page_size=100', foreignStores)))).not.toContain(s.grn);
      fails(await api('get', '/stores/grns/not-a-uuid', f.stores), 400);
      fails(await api('get', '/stores/grns/00000000-0000-4000-8000-000000000000', f.stores), 404);
      fails(await api('get', '/stores/grns?status=CLOSED', f.stores), 400);
      fails(await api('get', '/stores/receivable-pos?status=RECEIVED', f.stores), 400);
    });

    it('photo-per-line gate: cannot post a GRN line without a photo', async () => {
      fails(await api('post', `/grn-lines/${s.grnLine}/post`, f.stores, {
        accepted_quantity: 8, rejected_quantity: 1, held_quantity: 1,
      }), 400, /photo/i);
      expect((await balances(f.companyId, s.item, P())).main).toBe(0);
    });

    it('disposition cannot exceed the received quantity', async () => {
      ok(await api('post', `/grn-lines/${s.grnLine}/media`, f.stores, { file_uri: `s3://it/grn-${RUN}.jpg`, file_name: 'grn.jpg' }));
      fails(await api('post', `/grn-lines/${s.grnLine}/post`, f.stores, {
        accepted_quantity: 9, rejected_quantity: 1, held_quantity: 1,
      }), 400, /exceed/);
    });

    it('Stores desk: the photo shows on the GRN line', async () => {
      const line = ok(await api('get', `/stores/grns/${s.grn}`, f.stores)).lines[0];
      expect(line.media).toEqual([expect.objectContaining({ file_uri: `s3://it/grn-${RUN}.jpg`, file_name: 'grn.jpg', uploaded_by_id: f.stores })]);
      expect(line.posted_at).toBeNull();
    });

    it('8-of-10: only accepted qty reaches MAIN_STORE; rejected + held go to QUARANTINE', async () => {
      ok(await api('post', `/grn-lines/${s.grnLine}/post`, f.stores, {
        accepted_quantity: 8, rejected_quantity: 1, held_quantity: 1,
      }));
      const b = await balances(f.companyId, s.item, P());
      expect(b).toMatchObject({ main: 8, quarantine: 2, allocatable: 8 });
      fails(await api('post', `/grn-lines/${s.grnLine}/post`, f.stores, {
        accepted_quantity: 8, rejected_quantity: 1, held_quantity: 1,
      }), 400, /already posted/);
      expect((await balances(f.companyId, s.item, P())).main).toBe(8);
    });

    it('Stores desk: posted line shows who posted it and the MAIN_STORE / QUARANTINE ledger movements', async () => {
      const grn = ok(await api('get', `/stores/grns/${s.grn}`, f.stores));
      expect(grn).toMatchObject({ grn_status: 'POSTED', lines_posted: 1 });
      const line = grn.lines[0];
      expect(line.posted_at).toBeTruthy();
      expect(line.posted_by_id).toBe(f.stores);
      expect(line.posted_by_name).toBeTruthy();
      expect([line.accepted_quantity, line.rejected_quantity, line.held_quantity].map(Number)).toEqual([8, 1, 1]);
      expect(line.movements).toHaveLength(2);
      const byRole = Object.fromEntries(line.movements.map((m: any) => [m.to_location_role, m]));
      expect(byRole.MAIN_STORE).toMatchObject({
        id: line.main_store_movement_ref, movement_type: 'RECEIPT', status: 'POSTED', from_location_role: null,
      });
      expect(Number(byRole.MAIN_STORE.qty)).toBe(8);
      expect(byRole.MAIN_STORE.to_location_code).toBeTruthy();
      expect(byRole.QUARANTINE).toMatchObject({ id: line.quarantine_movement_ref, movement_type: 'RECEIPT' });
      expect(Number(byRole.QUARANTINE.qty)).toBe(2);
    });

    it('PO -> RECEIVED once every line’s posted qty (accepted + rejected + held) covers the order', async () => {
      // 8 accepted + 1 rejected + 1 held = 10 posted against the ordered quantity.
      expect(s.poOrdered).toBeLessThanOrEqual(10);
      const po = ok(await api('get', `/purchase-orders/${s.po}`, P()));
      expect(po.po_status).toBe('RECEIVED');
      const audit = await c.query(
        `SELECT before_state->>'po_status' AS was, after_state->>'po_status' AS now
           FROM activity_audit_log WHERE entity_id=$1 AND action='BR06_PO_RECEIVED'`, [s.po],
      );
      expect(audit.rows).toEqual([{ was: 'ACKNOWLEDGED', now: 'RECEIVED' }]);
      // A fully received PO takes no further GRN.
      fails(await api('post', `/purchase-orders/${s.po}/grns`, f.stores, {
        lines: [{ po_line_id: s.poLine, received_quantity: 1 }],
      }), 400, /ACKNOWLEDGED or SHIPPED/);
    });

    it('Stores desk: a RECEIVED PO leaves the receivable list; its detail still reads (can_receive false)', async () => {
      const po = ok(await api('get', `/stores/purchase-orders/${s.po}`, f.stores));
      expect(po).toMatchObject({ po_status: 'RECEIVED', can_receive: false });
      expect(ok(await api('get', `/stores/receivable-pos?search=${encodeURIComponent(po.po_number)}`, f.stores)).total).toBe(0);
    });

    it('PO register: the RECEIVED PO counts under RECEIVED with nothing outstanding; detail GRN shows 8 / 1 / 1', async () => {
      const po = ok(await api('get', `/purchase-orders/${s.po}`, P()));
      const page = ok(await api('get', `/purchase-orders?status=RECEIVED&search=${encodeURIComponent(po.po_number)}`, P()));
      expect(page.rows.map((r: any) => r.id)).toEqual([s.po]);
      expect(page.counts_by_status).toMatchObject({ ACKNOWLEDGED: 0, RECEIVED: 1 });
      expect(page.rows[0]).toMatchObject({ po_status: 'RECEIVED', lines_outstanding: 0, grns_count: 1 });
      expect(page.rows[0].last_received_at).toBe(po.grns[0].received_at);
      expect(po.grns[0]).toMatchObject({ lines_posted: 1 });
      expect([po.grns[0].accepted_quantity, po.grns[0].rejected_quantity, po.grns[0].held_quantity].map(Number)).toEqual([8, 1, 1]);
      expect(Number(po.lines[0].outstanding_quantity)).toBe(0);
    });

    it('Stores quarantine (SQ0): the held 1 + rejected 1 show IN_QUARANTINE with source GRN / PO and next step; Stores only', async () => {
      const po = ok(await api('get', `/purchase-orders/${s.po}`, P()));
      s.poNumber = po.po_number;
      const page = ok(await api('get', `/stores/quarantine?search=${encodeURIComponent(po.po_number)}`, f.stores));
      expect(page).toMatchObject({ total: 2, page: 1, page_size: 25, counts_by_status: { IN_QUARANTINE: 2, RETURNED_TO_SUPPLIER: 0 } });
      const grn = ok(await api('get', `/stores/grns/${s.grn}`, f.stores));
      const common = {
        grn_line_id: s.grnLine, qty: '1', status: 'IN_QUARANTINE', reason: null, item_id: s.item, grn_id: s.grn,
        grn_number: grn.grn_number, line_no: grn.lines[0].line_no, po_id: s.po, po_number: po.po_number,
        supplier_name: po.supplier_name_snapshot, job_number: po.job_number, returned_at: null,
        posted_by_name: grn.lines[0].posted_by_name,
      };
      const byType = Object.fromEntries(page.rows.map((r: any) => [r.hold_type, r]));
      expect(byType.HELD).toMatchObject({ ...common, next_step: 'PURCHASE_DECIDES' });
      expect(byType.REJECTED).toMatchObject({ ...common, next_step: 'SUPPLIER_RETURN_BY_PURCHASE' });
      expect(byType.HELD.item_code).toBe(grn.lines[0].item_code);
      expect(JSON.stringify(page)).not.toMatch(/unit_price|currency|value_pre_tax|landed/);
      // the item's QUARANTINE ledger balance (2) equals its open GRN quarantine qty -> no mismatch reported
      expect(page.ledger_mismatches.map((m: any) => m.item_id)).not.toContain(s.item);
      expect(ok(await api('get', `/stores/quarantine?search=${encodeURIComponent(po.po_number)}&hold_type=HELD`, f.stores)).rows
        .map((r: any) => r.hold_type)).toEqual(['HELD']);
      const ret = ok(await api('get', `/stores/quarantine?search=${encodeURIComponent(po.po_number)}&status=RETURNED_TO_SUPPLIER`, f.stores));
      expect(ret).toMatchObject({ total: 0, counts_by_status: { IN_QUARANTINE: 2 } });
      for (const who of [P(), f.mgmt, f.sales, f.engineer, f.finance, f.admin]) fails(await api('get', '/stores/quarantine', who), 403);
      fails(await api('get', '/stores/quarantine'), 401);
      fails(await api('get', '/stores/quarantine?status=HELD', f.stores), 400);
      fails(await api('get', '/stores/quarantine?company_id=x', f.stores), 400);
      const foreignStores = await employeeIn(c, await otherCompany(c), 'PUR', 'STORES_QUALITY', 'SQ0');
      expect(ok(await api('get', `/stores/quarantine?search=${encodeURIComponent(po.po_number)}`, foreignStores)).total).toBe(0);
    });

    it('Stores inventory (SI0): item picker + per-item availability (MAIN 8, QUARANTINE 2, allocatable 8); Stores only', async () => {
      const code = (await c.query(`SELECT item_code FROM fdn_item_master WHERE id=$1`, [s.item])).rows[0].item_code;
      const pick = ok(await api('get', `/stores/inventory/items?search=${encodeURIComponent(code)}`, f.stores));
      expect(pick.rows).toEqual([expect.objectContaining({ id: s.item, item_code: code })]);
      expect(Object.keys(pick.rows[0]).sort()).toEqual(['base_uom', 'id', 'item_code', 'standard_name', 'status']);
      expect(ok(await api('get', `/stores/inventory/items?ids=${s.item}`, f.stores)).rows.map((r: any) => r.id)).toEqual([s.item]);
      const d = ok(await api('get', `/stores/inventory/items/${s.item}`, f.stores));
      expect(d).toMatchObject({ id: s.item, item_code: code, allocatable: '8', reserved: '0' });
      const sum = (role: string) => d.balances.filter((b: any) => b.role === role).reduce((a: number, b: any) => a + Number(b.qty_on_hand), 0);
      expect([sum('MAIN_STORE'), sum('QUARANTINE')]).toEqual([8, 2]);
      expect(JSON.stringify(d)).not.toMatch(/price|cost|value/);
      for (const who of [P(), f.mgmt, f.sales, f.engineer, f.finance, f.admin]) {
        fails(await api('get', '/stores/inventory/items', who), 403);
        fails(await api('get', `/stores/inventory/items/${s.item}`, who), 403);
      }
      fails(await api('get', `/stores/inventory/items/${randomUUID()}`, f.stores), 404);
      fails(await api('get', '/stores/inventory/items/not-a-uuid', f.stores), 400);
      fails(await api('get', '/stores/inventory/items?ids=nope', f.stores), 400);
      // /stock/* is NOT opened to Stores
      fails(await api('get', '/stock/items', f.stores), 403);
    });
  });

  // ============================================================== BR-05 reservation
  describe('BR-05 reservation against the ledger', () => {
    it('reservation is capped by the release snapshot (pre-GRN snapshot saw 0)', async () => {
      fails(await api('post', `/jobs/${s.job}/reservations`, P(), {
        stock_recheck_line_id: s.recheckLine, reserved_quantity: 8,
      }), 400, /exceeds snapshot availability/);
    });

    it('post-GRN: re-authorise -> recheck -> release', async () => {
      // One release per authorisation (unique), and a reservation must use the
      // release's own recheck -- same sequence as the manual run.
      ok(await api('post', `/jobs/${s.job}/authorisations`, P(), { order_job_allocation_id: s.alloc }));
      s.recheck = ok(await api('post', `/jobs/${s.job}/stock-rechecks`, P(), { material_request_id: s.mr })).lines[0];
      s.recheckLine = s.recheck.id;
      ok(await api('post', `/jobs/${s.job}/release`, P(), { release_notes: 'post-GRN' }));
    });

    it('snapshot (MAIN=8, QUARANTINE=2): physical 10, quarantined 2, reserved 0, available 8', () => {
      // Quarantine is a hold INSIDE store physical in the snapshot schema, so it is
      // counted in physical and subtracted exactly once -> never available.
      expect(Number(s.recheck.store_physical_quantity)).toBe(10);
      expect(Number(s.recheck.quarantined_store_quantity)).toBe(2);
      expect(Number(s.recheck.reserved_store_quantity)).toBe(0);
      expect(Number(s.recheck.available_store_quantity)).toBe(8);
      expect(Number(s.recheck.shortage_quantity)).toBe(0);
    });

    it('reservation of 8 succeeds; quarantined 2 stays non-allocatable', async () => {
      const r = ok(await api('post', `/jobs/${s.job}/reservations`, P(), {
        stock_recheck_line_id: s.recheckLine, reserved_quantity: 8,
      }));
      expect(r.reservation_status).toBe('COMMITTED');
      s.reservation = r.id;
      expect((await ns()).primary).toMatchObject({ key: 'ISSUE_PARTS', role: 'PURCHASE', href: `/p/jobs/${s.job}/repair-test` });
      const b = await balances(f.companyId, s.item, P());
      expect(b).toMatchObject({ main: 8, quarantine: 2, allocatable: 0 }); // on-hand unchanged

      // The 2 quarantined units cannot be reserved: not via the snapshot (requirement
      // already met) and not via the ledger (allocatable counts MAIN_STORE only).
      fails(await api('post', `/jobs/${s.job}/reservations`, P(), {
        stock_recheck_line_id: s.recheckLine, reserved_quantity: 1,
      }), 400, /exceeds snapshot availability/);
      fails(await api('post', '/inventory/reservations', P(), {
        company_id: f.companyId, item_id: s.item, uom: 'NOS', qty: 1, reference_id: s.reservation,
      }, { 'Idempotency-Key': `it-${RUN}-quarantine-probe` }), 409, /Not enough free stock/);
    });

    it('job-tab reads (BR-04 / BR-05): each list shows the job records; Purchase only (coverage audit 1 Dec 2026)', async () => {
      for (const tab of ['stock-checks', 'rfqs', 'customer-authority', 'stock-rechecks', 'reservations']) {
        const rows = ok(await api('get', `/jobs/${s.job}/${tab}`, P()));
        expect(Array.isArray(rows) ? rows.length : Object.keys(rows).length).toBeGreaterThan(0);
        fails(await api('get', `/jobs/${s.job}/${tab}`, f.sales), 403);
      }
      expect(ok(await api('get', `/jobs/${s.job}/release`, P()))).toBeTruthy();
      fails(await api('get', `/jobs/${s.job}/release`, f.sales), 403);
      expect(ok(await api('get', `/jobs/${s.job}/quotes`, P())).length).toBeGreaterThan(0);
    });
  });

  // ============================================================== BR-07
  describe('BR-07 issue -> repair -> test -> handoff -> dispatch release', () => {
    it('issuing reserved stock does not double-count allocatable', async () => {
      const iss = ok(await api('post', `/jobs/${s.job}/material-issues`, P(), { br05_material_reservation_id: s.reservation }));
      expect(iss.issue_status).toBe('ISSUED');
      expect((await ns(E())).primary).toMatchObject({ key: 'ACK_PARTS', role: 'ENGINEER', viewer_can_act: true, href: `/jobs/${s.job}/repair/material` });
      expect(iss.ledger_reservation_status).toBe('CONSUMED');
      s.issue = iss.id;
      const b = await balances(f.companyId, s.item, P());
      // MAIN 8 -> 0 and allocatable stays 0 (would be -8 if the reservation were double-counted).
      expect(b).toMatchObject({ main: 0, held: 8, quarantine: 2, allocatable: 0 });
      fails(await api('post', `/jobs/${s.job}/material-issues`, P(), { br05_material_reservation_id: s.reservation }),
        400, /already been issued/);

      // CHECK regression: QUARANTINE (2) > MAIN_STORE (0) used to violate
      // reserved+quarantined <= store_physical and 400 the whole recheck.
      const rc = ok(await api('post', `/jobs/${s.job}/stock-rechecks`, P(), { material_request_id: s.mr })).lines[0];
      expect(Number(rc.store_physical_quantity)).toBe(2);
      expect(Number(rc.quarantined_store_quantity)).toBe(2);
      expect(Number(rc.reserved_store_quantity)).toBe(0);
      expect(Number(rc.available_store_quantity)).toBe(0);
    });

    it('consume 5 + verified return 3 balances exactly', async () => {
      ok(await api('post', `/material-issues/${s.issue}/acknowledge`, E(), {}));
      const con = ok(await api('post', `/material-issues/${s.issue}/consumptions`, E(), { quantity: 5 }));
      ok(await api('post', `/material-consumptions/${con.id}/post`, E()));
      fails(await api('post', `/material-issues/${s.issue}/returns`, E(), { quantity: 4 }), 400, /exceeds/);
      const ret = ok(await api('post', `/material-issues/${s.issue}/returns`, E(), { quantity: 3 }));
      fails(await api('post', `/material-returns/${ret.id}/verify`, E(), { decision: 'VERIFY' }), 403);
      ok(await api('post', `/material-returns/${ret.id}/verify`, P(), { decision: 'VERIFY' }));
      // parts with the engineer and confirmed: the repair can start (br07_repair_start_blocker is clear)
      expect((await ns(E())).primary).toMatchObject({ key: 'START_REPAIR', role: 'ENGINEER', viewer_can_act: true, blocker: null });

      const b = await balances(f.companyId, s.item, P());
      expect(b).toMatchObject({ main: 3, held: 0, consumed: 5, quarantine: 2, allocatable: 3 });
      expect(b.main + b.held + b.consumed).toBe(8); // all 8 accepted units accounted for
    });

    it('GET /jobs/:id/material-requests: per-job read with each line live fulfilment', async () => {
      fails(await api('get', `/jobs/${s.job}/material-requests`, E()), 403);
      const mrs = ok(await api('get', `/jobs/${s.job}/material-requests`, P()));
      expect(mrs.map((m: any) => m.id)).toContain(s.mr);
      const mr = mrs.find((m: any) => m.id === s.mr);
      expect(Array.isArray(mr.change_requests)).toBe(true);
      expect(mr.lines.length).toBeGreaterThan(0);
      const line = mr.lines[0];
      expect(line.item_code).toBeTruthy();
      expect(line.item_name).toBeTruthy();
      // reserved 8 -> issued 8 -> consumed 5 + verified return 3; ledger allocatable back to 3 (MAIN 3, no reservation)
      expect(line.fulfilment).toEqual({
        allocatable_now: 3, reserved_quantity: 8, issued_quantity: 8, consumed_quantity: 5, returned_quantity: 3,
      });
    });

    it('Stock desk: GET /stock/journal resolves the item trail to its GRN / job numbers, locations and actors', async () => {
      const refs = (await c.query(
        `SELECT g.grn_number, p.po_number, j.job_number, i.item_code
           FROM br06_grns g JOIN br06_supplier_purchase_orders p ON p.id=g.po_id JOIN service_jobs j ON j.id=$2
           JOIN fdn_item_master i ON i.id=$3 WHERE g.id=$1`, [s.grn, s.job, s.item])).rows[0];
      const j = ok(await api('get', `/stock/journal?item_id=${s.item}&page_size=100`, P()));
      const trail = j.rows.map((r: any) => [r.movement_type, r.qty, r.from_location_role, r.to_location_role, r.reference_kind,
        r.reference_document, r.reference_label, r.actor_name].join('|')).sort();
      expect(trail).toEqual([
        `CONSUME|5|ENGINEER_HELD|CONSUMED|BR07_CONSUME|JOB|${refs.job_number}|IT ENG ${RUN}`,
        `ISSUE|8|MAIN_STORE|ENGINEER_HELD|BR07_ISSUE|JOB|${refs.job_number}|IT PUR ${RUN}`,
        `RECEIPT|2||QUARANTINE|BR06_GRN_LINE|GRN|${refs.grn_number}|IT SQ ${RUN}`,
        `RECEIPT|8||MAIN_STORE|BR06_GRN_LINE|GRN|${refs.grn_number}|IT SQ ${RUN}`,
        `RETURN|3|ENGINEER_HELD|MAIN_STORE|BR07_RETURN|JOB|${refs.job_number}|IT PUR ${RUN}`,
      ]);
      for (const r of j.rows) expect(r).toMatchObject({ job_id: s.job, job_number: refs.job_number, item_code: refs.item_code, status: 'POSTED' });
      for (const r of j.rows.filter((x: any) => x.reference_document === 'GRN')) {
        expect(r).toMatchObject({ grn_id: s.grn, po_id: s.po, po_number: refs.po_number, reference_id: s.grnLine });
      }
      const iss = j.rows.find((r: any) => r.movement_type === 'ISSUE');
      expect(iss).toMatchObject({ reference_id: s.issue, grn_id: null, po_id: null, outward_id: null, sales_order_id: null });

      // filters + search by document number
      const byJob = ok(await api('get', `/stock/journal?search=${refs.job_number}&item_id=${s.item}`, P()));
      expect(byJob.total).toBe(5);
      const byGrn = ok(await api('get', `/stock/journal?search=${refs.grn_number}`, P()));
      expect(byGrn.rows.map((r: any) => r.movement_type)).toEqual(['RECEIPT', 'RECEIPT']);
      expect(byGrn.counts_by_movement_type).toMatchObject({ RECEIPT: 2, ISSUE: 0, CONSUME: 0, RETURN: 0 });
      expect(ok(await api('get', `/stock/journal?item_id=${s.item}&reference_kind=BR07_ISSUE,BR07_RETURN`, P())).total).toBe(2);
      expect(ok(await api('get', `/stock/journal?item_id=${s.item}&location_role=ENGINEER_HELD`, P())).total).toBe(3);
      expect(ok(await api('get', `/stock/journal?item_id=${s.item}&reference_id=${s.issue}`, P())).rows.map((r: any) => r.movement_type))
        .toEqual(['ISSUE']);
      fails(await api('get', `/stock/journal?item_id=${s.item}`, f.stores), 403);
    });

    const startCycle = async () =>
      ok(await api('post', `/jobs/${s.job}/test-runs`, E(), { test_procedure: 'Load test 2h @ rated current' })).id;
    const result = (id: string, r: 'PASS' | 'FAIL', actor = E()) =>
      api('post', `/test-runs/${id}/result`, actor, { result: r, observations: `integrity ${r}` });

    it('repair session + report opens the test-start SLA with a calendar-computed due_at', async () => {
      const rs = ok(await api('post', `/jobs/${s.job}/repair-sessions`, E()));
      fails(await api('post', `/repair-sessions/${rs.id}/pause`, E(), { pause_reason: '' }), 400);
      fails(await api('post', `/repair-sessions/${rs.id}/pause`, P(), { pause_reason: 'x' }), 403);
      expect(ok(await api('post', `/repair-sessions/${rs.id}/pause`, E(), { pause_reason: 'part on order' })).status).toBe('PAUSED');
      expect(ok(await api('post', `/repair-sessions/${rs.id}/resume`, E())).status).toBe('ACTIVE');
      ok(await api('post', `/repair-sessions/${rs.id}/stop`, E()));
      expect((await ns(E())).primary).toMatchObject({ key: 'SUBMIT_REPAIR_REPORT', href: `/jobs/${s.job}/repair/report` });
      const rep = ok(await api('post', `/jobs/${s.job}/repair-report`, E(), { work_performed: 'Replaced DC bus caps' }));
      expect(rep.test_sla.due_at).toBeTruthy();
      expect(rep.test_sla.due_at_reason).toBeNull();
      // NORMAL priority = 1 WORKING_DAY = same clock time on the next working day.
      const r = (await c.query(
        `SELECT due_at, cal_add_working_days(company_id, started_at, 1) AS expected FROM sla_instances WHERE id=$1`,
        [rep.test_sla.sla_instance_id])).rows[0];
      expect(r.due_at.getTime()).toBe(r.expected.getTime());
      expect((await ns(E())).primary).toMatchObject({ key: 'START_TEST', title: 'Test the repaired unit' });
    });

    it('engineer cannot turn a FAIL into a PASS (API and DB)', async () => {
      const first = ok(await api('post', `/jobs/${s.job}/test-runs`, E(), { test_procedure: 'Load test 2h @ rated current' }));
      s.t1 = first.id;
      // Test started well before due_at => the SLA closes as MET (no longer UNDETERMINED).
      expect(first.test_sla.state).toBe('MET');
      expect(first.test_sla.outcome).toBe('MET');
      fails(await result(s.t1, 'PASS', P()), 403); // Purchase can't record results either
      ok(await result(s.t1, 'FAIL'));
      fails(await result(s.t1, 'PASS'), 400, /immutable/);
      const msg = await dbRejects(c, `UPDATE br07_test_runs SET result='PASS' WHERE id=$1`, [s.t1]);
      expect(msg).toMatch(/immutable/);
    });

    it('handoff is blocked while the latest cycle is a FAIL', async () => {
      fails(await api('post', `/jobs/${s.job}/technical-handoff`, E(), {}), 400, /PASS/);
    });

    it('2-fail gate: a third cycle needs a Purchase review first', async () => {
      const t2 = await startCycle();
      const r2 = ok(await result(t2, 'FAIL'));
      expect(r2.failed_cycles).toBe(2);
      expect(r2.purchase_review_required).toBe(true);

      fails(await api('post', `/jobs/${s.job}/test-runs`, E(), { test_procedure: 'retry' }), 400, /Purchase review/);
      fails(await api('post', `/jobs/${s.job}/test-failure-reviews`, E(), { decision: 'CONTINUE', comment: 'x' }), 403);
      // 051 TEST_REVIEW: Purchase decides before cycle 3; the engineer sees whose step it is
      expect((await ns(E())).primary).toMatchObject({ key: 'REVIEW_TEST_FAILURE', role: 'PURCHASE', viewer_can_act: false });
      ok(await api('post', `/jobs/${s.job}/test-failure-reviews`, P(), { decision: 'CONTINUE', comment: 'retest after rework' }));

      s.t3 = await startCycle();
      ok(await result(s.t3, 'PASS'));
    });

    it('handoff needs the LATEST cycle to be PASS (an earlier PASS is not enough)', async () => {
      const t4 = await startCycle();
      ok(await result(t4, 'FAIL'));
      fails(await api('post', `/jobs/${s.job}/technical-handoff`, E(), {}), 400, /PASS/);

      // DB layer: pointing a handoff at the older PASS (cycle 3) is rejected too.
      const msg = await dbRejects(c,
        `INSERT INTO br07_technical_handoffs(company_id,job_id,test_run_id,engineer_id) VALUES ($1,$2,$3,$4)`,
        [f.companyId, s.job, s.t3, f.engineer]);
      expect(msg).toMatch(/no longer current|later test cycle/);
    });

    it('after review + a new PASS: handoff and dispatch release succeed once', async () => {
      fails(await api('post', `/jobs/${s.job}/test-runs`, E(), { test_procedure: 'retry' }), 400, /Purchase review/);
      ok(await api('post', `/jobs/${s.job}/test-failure-reviews`, P(), { decision: 'CONTINUE', comment: 'one more' }));
      const t5 = await startCycle();
      ok(await result(t5, 'PASS'));

      fails(await api('post', `/jobs/${s.job}/dispatch-release`, E(), {}), 403);
      const h = ok(await api('post', `/jobs/${s.job}/technical-handoff`, E(), { note: 'ready' }));
      expect((await ns()).primary).toMatchObject({ key: 'RELEASE_FOR_DISPATCH', role: 'PURCHASE' });
      expect(h.test_run_id).toBe(t5);
      // 062: Management's work-done breakdown counts this job once, as INTERNAL work of the engineer who handed it off (today)
      fails(await api('get', '/management/engineer-work', P()), 403);
      const work = ok(await api('get', '/management/engineer-work', f.mgmt));
      expect(work.jobs.find((j: any) => j.job_id === s.job)).toMatchObject({ kind: 'INTERNAL', engineer_id: E() });
      expect(work.rows.find((r: any) => r.kind === 'INTERNAL' && r.engineer_id === E()).completed_jobs).toBeGreaterThanOrEqual(1);
      expect(work.totals.all).toBe(work.totals.internal + work.totals.external);
      ok(await api('post', `/jobs/${s.job}/dispatch-release`, P(), { note: 'release' }));
      fails(await api('post', `/jobs/${s.job}/dispatch-release`, P(), {}), 400, /already dispatch-released/);
      expect((await ns()).primary).toMatchObject({ key: 'ADD_TO_DISPATCH', href: '/p/dispatch' });
    });

    it('BR-07 reads: repair status / sessions / report / test runs / material issues reflect the cycle (coverage audit)', async () => {
      const st = ok(await api('get', `/jobs/${s.job}/repair-status`, E()));
      expect(st.dispatch_release).toBeTruthy();
      expect(st.repair_report).toBeTruthy();
      expect(ok(await api('get', `/jobs/${s.job}/repair-sessions`, E())).sessions.length).toBeGreaterThan(0);
      expect(ok(await api('get', `/jobs/${s.job}/repair-report`, P())).status).toBe('SUBMITTED');
      const runs = ok(await api('get', `/jobs/${s.job}/test-runs`, P()));
      expect(JSON.stringify(runs)).toContain('PASS');
      const mat = ok(await api('get', `/jobs/${s.job}/material-issues`, P()));
      expect(mat.issues.length).toBeGreaterThan(0); // BR-07 issued material on this job
      expect(Array.isArray(mat.consumptions) && Array.isArray(mat.returns)).toBe(true);
      const foreign = await employeeIn(c, await otherCompany(c), 'PUR', 'PURCHASE', 'R07');
      expect([403, 404]).toContain((await api('get', `/jobs/${s.job}/repair-status`, foreign)).status);
    });
  });

  // ============================================================== Stores quarantine outcome (after BR-07: nothing later reads this item's quarantine)
  describe('Stores quarantine: Purchase supplier return shows as the outcome', () => {
    it('Stores cannot return; Purchase returns the line -> both rows RETURNED_TO_SUPPLIER with returned_at', async () => {
      fails(await api('post', `/grn-lines/${s.grnLine}/supplier-return`, f.stores), 403);
      ok(await api('post', `/grn-lines/${s.grnLine}/supplier-return`, P()));
      const page = ok(await api('get', `/stores/quarantine?search=${encodeURIComponent(s.poNumber)}`, f.stores));
      expect(page.counts_by_status).toEqual({ IN_QUARANTINE: 0, RETURNED_TO_SUPPLIER: 2 });
      for (const r of page.rows) {
        expect(r).toMatchObject({ grn_line_id: s.grnLine, status: 'RETURNED_TO_SUPPLIER', next_step: 'RETURNED' });
        expect(r.returned_at).toBeTruthy();
      }
      expect(page.ledger_mismatches.map((m: any) => m.item_id)).not.toContain(s.item);
      const d = ok(await api('get', `/stores/inventory/items/${s.item}`, f.stores));
      const sum = (role: string) => d.balances.filter((b: any) => b.role === role).reduce((a: number, b: any) => a + Number(b.qty_on_hand), 0);
      expect([sum('QUARANTINE'), sum('SUPPLIER_RETURN')]).toEqual([0, 2]);
    });
  });

  // ============================================================== BR-08
  describe('BR-08 dispatch -> challan -> invoice -> payment -> closure', () => {
    const F = () => f.finance;
    let fy: string;    // e.g. 2026-27
    let short: string; // e.g. 26-27
    let today: string; // company-local date, YYYY-MM-DD

    beforeAll(async () => {
      const r = (await c.query(
        `SELECT br08_fiscal_year(br08_local_today($1)) AS fy, to_char(br08_local_today($1),'YYYY-MM-DD') AS today`,
        [f.companyId])).rows[0];
      fy = r.fy; today = r.today; short = `${fy.slice(2, 4)}-${fy.slice(5, 7)}`;
    });

    it('company invoicing profile: SYSTEM_ADMIN only; BLR prefix BIAPL / Karnataka from config', async () => {
      fails(await api('put', '/br08/entity-profile', F(), { registered_address: 'x' }), 403);
      const prof = ok(await api('get', '/br08/entity-profile', F()));
      expect(prof).toMatchObject({ doc_prefix: 'BIAPL', state_code: '29', legal_name: 'Brightech Industrial Automation Pvt Ltd' });
      // Staging has no real GSTIN/bank yet: fill ONLY the missing fields (never overwrite a configured profile).
      const patch: Record<string, string> = {};
      if (!prof.gstin) patch.gstin = '29AAACB0000B1Z5';
      if (!prof.registered_address) patch.registered_address = 'IT staging address, Bengaluru';
      if (!prof.bank_name) patch.bank_name = 'IT Staging Bank';
      if (!prof.bank_account_no) patch.bank_account_no = '000111222333';
      if (!prof.bank_ifsc) patch.bank_ifsc = 'HDFC0000001';
      if (Object.keys(patch).length) ok(await api('put', '/br08/entity-profile', f.admin, patch));
    });

    const batchBody = (jobs: string[]) => ({
      customer_id: f.customerId, carrier_name: 'IT Carrier', destination_address: 'IT customer site', job_ids: jobs,
    });

    it('desk (9 Dec 2026): GET /dispatch/ready-jobs lists the released job (PURCHASE / MANAGEMENT only, paging conventions)', async () => {
      const r = ok(await api('get', `/dispatch/ready-jobs?job_id=${s.job}`, P()));
      expect(r).toMatchObject({ total: 1, page: 1, page_size: 25 });
      expect(r.rows[0]).toMatchObject({ job_id: s.job, customer_id: f.customerId, waived: false });
      expect(r.rows[0].released_at).toBeTruthy();
      expect(r.rows[0].assembly_name).toBeTruthy();
      // job2 has no BR-07 dispatch release: never listed
      expect(ok(await api('get', `/dispatch/ready-jobs?job_id=${s.job2}`, P())).total).toBe(0);
      expect(ok(await api('get', `/dispatch/ready-jobs?customer_id=${f.customerId}&page_size=100`, f.mgmt)).rows.map((x: any) => x.job_id))
        .toContain(s.job);
      fails(await api('get', '/dispatch/ready-jobs', F()), 403);
      fails(await api('get', '/dispatch/ready-jobs', f.sales), 403);
      fails(await api('get', '/dispatch/ready-jobs', E()), 403);
      fails(await api('get', '/dispatch/ready-jobs?foo=1', P()), 400);
      fails(await api('get', '/dispatch/ready-jobs?page_size=101', P()), 400);
    });

    it('dispatch batch: PURCHASE only, and only BR-07 dispatch-released jobs', async () => {
      fails(await api('post', '/dispatch-batches', F(), batchBody([s.job])), 403);
      fails(await api('post', '/dispatch-batches', P(), batchBody([s.job2])), 400, /dispatch release/);
      const b = ok(await api('post', '/dispatch-batches', P(), batchBody([s.job])));
      expect(b.batch_status).toBe('DRAFT');
      s.batch = b.id;
    });

    it('a tax invoice cannot precede dispatch', async () => {
      fails(await api('post', '/invoices', F(), { job_ids: [s.job] }), 400, /at-or-after dispatch/);
    });

    it('dispatch issues a Job Work challan <seq>/BIAPL/NA/<FY> and posts nothing to the stock ledger', async () => {
      const journal = async () => (await c.query(
        `SELECT count(*)::int n FROM fdn_inventory_journal WHERE company_id=$1`, [f.companyId])).rows[0].n;
      const before = await journal();
      const d = ok(await api('post', `/dispatch-batches/${s.batch}/dispatch`, P(), { carrier_reference: `AWB-${RUN}` }));
      expect(d.delivery_challan.challan_number).toMatch(new RegExp(`^\\d+/BIAPL/NA/${fy}$`));
      expect(d.delivery_challan.challan_type).toBe('JOB_WORK');
      expect(d.delivery_challan.lines_snapshot).toHaveLength(1);
      expect(d.batch.batch_status).toBe('DISPATCHED');
      s.challan = d.delivery_challan;
      // next step: Finance raises the repair invoice from the batch (link = that batch's preview)
      expect((await ns(F())).primary).toMatchObject({ key: 'RAISE_INVOICE', role: 'FINANCE', viewer_can_act: true, href: `/f/repair-invoices/new/${s.batch}` });
      expect(await journal()).toBe(before); // customer-owned equipment: no ledger movement
      // 050: Finance gets ONE repair reminder for the batch: customer · DC · jobs, opening that batch's invoice preview
      const who = (await c.query(`SELECT c.customer_name, j.job_number FROM service_jobs j JOIN inward_receipts ir ON ir.id = j.inward_id
                                    JOIN customers c ON c.id = ir.customer_id WHERE j.id = $1`, [s.job])).rows[0];
      expect(await invoiceReminder(F(), s.batch)).toMatchObject({
        title: 'Repair invoice to raise', entity_table: 'br08_dispatch_batches', link: `/f/repair-invoices/new/${s.batch}`,
        body: `${who.customer_name} · DC ${d.delivery_challan.challan_number} · ${who.job_number}`, resolved_at: null,
      });

      fails(await api('post', `/dispatch-batches/${s.batch}/dispatch`, P(), {}), 400, /already dispatched/);
      const bd = ok(await api('get', `/dispatch-batches/${s.batch}`, P()));
      expect(bd).toMatchObject({ id: s.batch, batch_status: 'DISPATCHED' });
      expect(bd.delivery_challan.id).toBe(s.challan.id);
      expect(ok(await api('get', `/delivery-challans/${s.challan.id}`, P())).challan_number).toBe(s.challan.challan_number);
      // 057 carry-forward: the customer's DC number Purchase typed at inward reaches the job, the dispatch batch and the
      // challan (every role that reads them), never typed again
      expect(ok(await api('get', `/delivery-challans/${s.challan.id}`, f.finance)).customer_refs)
        .toEqual([expect.objectContaining({ job_id: s.job, customer_dc_number: `DC-${RUN}` })]);
      expect(bd.jobs[0]).toMatchObject({ job_id: s.job, customer_dc_number: `DC-${RUN}` });
      expect(ok(await api('get', `/jobs/${s.job}`, f.sales))).toMatchObject({ customer_dc_number: `DC-${RUN}`, customer_order_type: 'EMAIL_AUTHORISATION' });
      expect(await dbRejects(c, `UPDATE br08_delivery_challans SET challan_number='X' WHERE id=$1`, [s.challan.id]))
        .toMatch(/append_only/);
    });

    it('desk (9 Dec 2026): dispatched batch in the register + Finance repair invoice queue; dispatched job leaves the ready list', async () => {
      expect(ok(await api('get', `/dispatch/ready-jobs?job_id=${s.job}`, P())).total).toBe(0);
      const reg = ok(await api('get', `/dispatch-batches?job_id=${s.job}`, P()));
      expect(reg.total).toBe(1);
      expect(reg.rows[0]).toMatchObject({
        id: s.batch, stage: 'DISPATCHED', batch_status: 'DISPATCHED', challan_number: s.challan.challan_number, jobs_count: 1,
        invoiced_jobs: 0, waived_jobs: 0, customer_id: f.customerId,
      });
      expect(reg.rows[0].jobs[0]).toMatchObject({ job_id: s.job, invoice_id: null, waived: false });
      expect(Object.keys(reg.counts_by_stage).sort()).toEqual(['DELIVERED', 'DISPATCHED', 'DRAFT']);
      expect(ok(await api('get', `/dispatch-batches?job_id=${s.job}&stage=DRAFT`, F())).total).toBe(0);
      expect(ok(await api('get', `/dispatch-batches?search=${encodeURIComponent(s.challan.challan_number)}`, f.mgmt)).rows.map((x: any) => x.id))
        .toContain(s.batch);
      fails(await api('get', '/dispatch-batches', f.sales), 403);
      fails(await api('get', '/dispatch-batches', E()), 403);
      fails(await api('get', '/dispatch-batches?stage=SHIPPED', P()), 400);

      const queue = ok(await api('get', `/repair-invoice-queue?search=${encodeURIComponent(s.challan.challan_number)}`, F()));
      const row = queue.rows.find((x: any) => x.batch_id === s.batch);
      expect(row).toMatchObject({
        stage: 'DISPATCHED', challan_number: s.challan.challan_number, jobs_count: 1, jobs_to_invoice: 1,
        customer_has_gstin: true, suggested_bill_kind: 'TAX_INVOICE',
      });
      fails(await api('get', '/repair-invoice-queue', P()), 403);
      fails(await api('get', '/repair-invoice-queue', f.sales), 403);

      // batch detail additive fields + the 9 Dec 2026 read locks
      const bd = ok(await api('get', `/dispatch-batches/${s.batch}`, F()));
      expect(bd.customer_name).toBeTruthy();
      expect(bd.jobs[0]).toMatchObject({ job_id: s.job, invoice_id: null, waived: false });
      expect(bd.jobs[0].assembly_name).toBeTruthy();
      fails(await api('get', `/dispatch-batches/${s.batch}`, f.sales), 403);
      fails(await api('get', `/dispatch-batches/${s.batch}`, E()), 403);
      ok(await api('get', `/delivery-challans/${s.challan.id}`, f.sales));
      fails(await api('get', `/delivery-challans/${s.challan.id}`, E()), 403);
      fails(await api('get', `/delivery-challans/${s.challan.id}`, f.stores), 403);
      fails(await api('get', `/jobs/${s.job}/billing`, P()), 403);
      fails(await api('get', `/jobs/${s.job}/billing`, E()), 403);
      expect(ok(await api('get', `/jobs/${s.job}/billing`, f.mgmt)).challan_number).toBe(s.challan.challan_number);
    });

    it('GST is server-derived from place of supply: KA -> CGST 9% + SGST 9%, TN -> IGST 18%', async () => {
      const intra = ok(await api('post', '/invoices/preview', F(), { job_ids: [s.job] }));
      expect(intra.tax_regime).toBe('INTRA_STATE');
      expect(intra.place_of_supply).toMatchObject({ state_code: '29', state_name: 'Karnataka' });
      // Authorised quote 8 x 100 + 1 x 100 = Rs 900.00 -> 9% + 9%.
      expect(intra).toMatchObject({ sub_total_paise: 90000, cgst_paise: 8100, sgst_paise: 8100, igst_paise: 0, total_paise: 106200 });
      expect(intra.invoice_number).toBeNull();
      // 057: the invoice preview shows the customer's DC number (inward) and every line's part number field
      expect(intra.customer_dc_refs).toEqual([expect.objectContaining({ job_id: s.job, customer_dc_number: `DC-${RUN}` })]);
      for (const l of intra.lines) expect(l).toHaveProperty('part_number');
      for (const l of intra.lines) {
        expect(l.hsn_sac).toBe('998732');
        expect([Number(l.cgst_rate), Number(l.sgst_rate), Number(l.igst_rate)]).toEqual([9, 9, 0]);
      }

      await c.query(`UPDATE customers SET gstin=$2, state_code='33' WHERE id=$1`, [f.customerId, uniqueGstin('33', 'flow-inter')]);
      try {
        const inter = ok(await api('post', '/invoices/preview', F(), { job_ids: [s.job] }));
        expect(inter.tax_regime).toBe('INTER_STATE');
        expect(inter.place_of_supply).toMatchObject({ state_code: '33', state_name: 'Tamil Nadu' });
        expect(inter).toMatchObject({ sub_total_paise: 90000, cgst_paise: 0, sgst_paise: 0, igst_paise: 16200, total_paise: 106200 });
        for (const l of inter.lines) expect([Number(l.cgst_rate), Number(l.sgst_rate), Number(l.igst_rate)]).toEqual([0, 0, 18]);
      } finally {
        await c.query(`UPDATE customers SET gstin=$2, state_code='29' WHERE id=$1`, [f.customerId, f.customerGstin]);
      }

      // The client can never choose the tax type or amounts.
      fails(await api('post', '/invoices/preview', F(), { job_ids: [s.job], tax_regime: 'INTER_STATE' }), 400, /tax_regime/);
      fails(await api('post', '/invoices', F(), { job_ids: [s.job], igst_paise: 0 }), 400, /igst_paise/);
    });

    it('invoice blocked until customer AND assembly are both APPROVED (D6)', async () => {
      await c.query(`UPDATE customers SET status='PENDING_APPROVAL' WHERE id=$1`, [f.customerId]);
      try {
        fails(await api('post', '/invoices', F(), { job_ids: [s.job] }), 400, /D6/);
        // the job's next step says why, and who fixes it (the configured customer approver), before Finance tries
        const blocked = (await ns(F())).primary;
        expect(blocked).toMatchObject({ key: 'RAISE_INVOICE', viewer_can_act: false });
        expect(blocked.blocker.reason).toMatch(/not approved yet/);
        expect(blocked.blocker.fix_role).toBeTruthy();
      } finally {
        await c.query(`UPDATE customers SET status='APPROVED' WHERE id=$1`, [f.customerId]);
      }
      await c.query(`UPDATE assemblies SET status='PENDING_APPROVAL' WHERE id=$1`, [f.assemblyId]);
      try {
        fails(await api('post', '/invoices', F(), { job_ids: [s.job] }), 400, /D6/);
      } finally {
        await c.query(`UPDATE assemblies SET status='APPROVED' WHERE id=$1`, [f.assemblyId]);
      }
      expect(ok(await api('get', `/jobs/${s.job}/billing`, F())).invoice_id).toBeNull();
    });

    it('only FINANCE issues invoices (PURCHASE/SALES 403; DB rejects a non-Finance issuer)', async () => {
      fails(await api('post', '/invoices', P(), { job_ids: [s.job] }), 403);
      fails(await api('post', '/invoices', f.sales, { job_ids: [s.job] }), 403);
      const msg = await dbRejects(c, `SELECT br08_issue_invoice($1,$2,ARRAY[$3]::uuid[],NULL)`, [f.companyId, f.purchase, s.job]);
      expect(msg).toMatch(/only Finance/);
    });

    it('cash bill (028): no-GSTIN customer -> non-GST CB/<PREFIX>/<seq>/<FY> bill, amount only; tax invoice refused; Finance only', async () => {
      await c.query(`UPDATE customers SET gstin=NULL WHERE id=$1`, [f.customerId]);
      try {
        fails(await api('post', '/invoices/preview', F(), { job_ids: [s.job], bill_kind: 'TAX_INVOICE' }), 400, /no GSTIN.*cash bill/);
        fails(await api('post', '/invoices', F(), { job_ids: [s.job] }), 400, /no GSTIN.*cash bill/); // issue default stays TAX_INVOICE
        const p = ok(await api('post', '/invoices/preview', F(), { job_ids: [s.job] })); // preview picks the kind
        expect(p).toMatchObject({
          bill_kind: 'CASH_BILL', tax_regime: null, sub_total_paise: 90000, cgst_paise: 0, sgst_paise: 0, igst_paise: 0,
          total_paise: 90000, total_in_words: 'Rupees Nine Hundred Only', invoice_number: null,
        });
        expect(p.place_of_supply).toEqual({ state_code: null, state_name: null });
        for (const l of p.lines) {
          expect([l.cgst_rate, l.sgst_rate, l.igst_rate, l.cgst_paise, l.sgst_paise, l.igst_paise].map(Number)).toEqual([0, 0, 0, 0, 0, 0]);
          expect(Number(l.line_total_paise)).toBe(Number(l.taxable_paise));
        }
        fails(await api('post', '/invoices', P(), { job_ids: [s.job], bill_kind: 'CASH_BILL' }), 403);
        fails(await api('post', '/invoices', f.sales, { job_ids: [s.job], bill_kind: 'CASH_BILL' }), 403);
        fails(await api('post', '/invoices', F(), { job_ids: [s.job], bill_kind: 'NON_GST' }), 400, /bill_kind/);
        expect(await dbRejects(c, `SELECT br08_issue_invoice($1,$2,ARRAY[$3]::uuid[],NULL,'CASH_BILL')`, [f.companyId, f.purchase, s.job]))
          .toMatch(/only Finance/);

        const ctr = async (kind: string) => (await c.query(
          `SELECT last_value FROM br08_fy_counters WHERE company_id=$1 AND doc_kind=$2 AND fiscal_year=$3`, [f.companyId, kind, fy])).rows[0]?.last_value ?? '0';
        const prev = await ctr('CB');
        const invPrev = await ctr('INV');
        const cb = ok(await api('post', '/invoices', F(), { job_ids: [s.job], bill_kind: 'CASH_BILL' }));
        expect(cb.invoice_number).toBe(`CB/BIAPL/${Number(prev) + 1}/${short}`);
        expect(cb).toMatchObject({
          bill_kind: 'CASH_BILL', invoice_type: 'REPAIR', customer_gstin: null, tax_regime: null, place_of_supply_state_code: null,
          sub_total_paise: '90000', cgst_paise: '0', sgst_paise: '0', igst_paise: '0', total_paise: '90000', invoice_status: 'ISSUED',
          balance_paise: '90000',
        });
        expect(await ctr('INV')).toBe(invPrev); // the tax-invoice series is untouched by a cash bill
        const print = ok(await api('get', `/invoices/${cb.id}/print`, F()));
        expect(print).toMatchObject({ copies: ['ORIGINAL', 'DUPLICATE', 'TRIPLICATE'], document_title: 'CASH BILL', show_tax: false });
        expect(print.document.invoice_number).toBe(cb.invoice_number);
        // release the job (cancel the cash bill) so the tax-invoice path below runs on the same job
        const cn = ok(await api('post', `/invoices/${cb.id}/credit-note`, F(), { reason_code: 'INVOICE_CORRECTION', reason: 'IT: re-issue as tax invoice' }));
        expect(cn).toMatchObject({ total_paise: '90000', cgst_paise: '0', sgst_paise: '0', igst_paise: '0' });
      } finally {
        await c.query(`UPDATE customers SET gstin=$2, state_code='29' WHERE id=$1`, [f.customerId, f.customerGstin]);
      }
      fails(await api('post', '/invoices/preview', F(), { job_ids: [s.job], bill_kind: 'CASH_BILL' }), 400, /has a GSTIN/);
      expect(ok(await api('post', '/invoices/preview', F(), { job_ids: [s.job] })).bill_kind).toBe('TAX_INVOICE');
    });

    it('issues BIAPL/<next seq>/<FY>; due date = invoice date + customer credit days; 3 print copies', async () => {
      const prev = (await c.query(
        `SELECT last_value FROM br08_fy_counters WHERE company_id=$1 AND doc_kind='INV' AND fiscal_year=$2`,
        [f.companyId, fy])).rows[0]?.last_value ?? '0';
      const inv = ok(await api('post', '/invoices', F(), { job_ids: [s.job] }));
      expect(inv.invoice_number).toBe(`BIAPL/${Number(prev) + 1}/${short}`);
      expect(inv).toMatchObject({
        fiscal_year: fy, tax_regime: 'INTRA_STATE', invoice_status: 'ISSUED', credit_days: 30,
        sub_total_paise: '90000', cgst_paise: '8100', sgst_paise: '8100', igst_paise: '0', total_paise: '106200',
        balance_paise: '106200', supplier_state_code: '29', place_of_supply_state_code: '29',
        customer_gstin: f.customerGstin, total_in_words: 'Rupees One Thousand Sixty Two Only',
      });
      const gap = (await c.query(`SELECT due_date - invoice_date AS d FROM br08_invoices WHERE id=$1`, [inv.id])).rows[0].d;
      expect(gap).toBe(30);
      expect(inv.lines).toHaveLength(2);
      expect(inv.jobs[0].challan_number).toBe(s.challan.challan_number);
      s.invoice = inv;
      expect(await invoiceReminder(F(), s.batch)).toMatchObject({ resolved_reason: 'Invoiced', link: `/f/repair-invoices/${inv.id}` });

      fails(await api('post', '/invoices', F(), { job_ids: [s.job] }), 400, /already on a live invoice/);
      const print = ok(await api('get', `/invoices/${inv.id}/print`, f.sales));
      expect(print.copies).toEqual(['ORIGINAL', 'DUPLICATE', 'TRIPLICATE']);
      expect(print).toMatchObject({ document_title: 'TAX INVOICE', show_tax: true });
      expect(inv.bill_kind).toBe('TAX_INVOICE');
      expect(print.document.invoice_number).toBe(inv.invoice_number);
    });

    it('desk (9 Dec 2026): invoiced batch leaves the queue; the invoice register shows balance and jobs; invoice reads are locked', async () => {
      const queue = ok(await api('get', `/repair-invoice-queue?search=${encodeURIComponent(s.challan.challan_number)}`, F()));
      expect(queue.rows.find((x: any) => x.batch_id === s.batch)).toBeUndefined();
      const reg = ok(await api('get', `/invoice-register?search=${encodeURIComponent(s.invoice.invoice_number)}&invoice_type=REPAIR`, F()));
      const row = reg.rows.find((x: any) => x.id === s.invoice.id);
      expect(row).toMatchObject({
        invoice_number: s.invoice.invoice_number, invoice_type: 'REPAIR', bill_kind: 'TAX_INVOICE', invoice_status: 'ISSUED',
        total_paise: '106200', amount_paid_paise: '0', balance_paise: '106200', overdue: false,
        challan_numbers: [s.challan.challan_number], credit_note_id: null,
      });
      expect(row.job_numbers).toHaveLength(1);
      expect(Object.keys(reg.counts_by_status).sort()).toEqual(['CANCELLED', 'ISSUED', 'PAID', 'PARTIALLY_PAID']);
      expect(ok(await api('get', `/invoice-register?customer_id=${f.customerId}&open=true&page_size=100`, f.mgmt)).rows.map((x: any) => x.id))
        .toContain(s.invoice.id);
      expect(ok(await api('get', `/invoice-register?customer_id=${f.customerId}&open=false&page_size=100`, F())).rows.map((x: any) => x.id))
        .not.toContain(s.invoice.id);
      fails(await api('get', '/invoice-register', P()), 403);
      fails(await api('get', '/invoice-register', f.sales), 403);
      fails(await api('get', '/invoice-register?open=yes', F()), 400);
      const bd = ok(await api('get', `/dispatch-batches?job_id=${s.job}`, P()));
      expect(bd.rows[0]).toMatchObject({ invoiced_jobs: 1 });
      expect(bd.rows[0].jobs[0].invoice_id).toBe(s.invoice.id);

      for (const path of [`/invoices/${s.invoice.id}`, `/invoices/${s.invoice.id}/print`, '/invoices']) {
        fails(await api('get', path, P()), 403);
        fails(await api('get', path, E()), 403);
        fails(await api('get', path, f.stores), 403);
      }
      ok(await api('get', `/invoices/${s.invoice.id}`, f.sales));
      ok(await api('get', `/invoices/${s.invoice.id}`, f.mgmt));
    });

    it('numbering is per company AND per FY (DB function; rolled back)', async () => {
      const zzb = await otherCompany(c);
      await c.query('BEGIN');
      try {
        await c.query(`UPDATE legal_entities SET doc_prefix='ZZBIT' WHERE id=$1`, [zzb]);
        const n = async (co: string, kind: string, d: string) =>
          (await c.query(`SELECT (br08_next_doc_number($1,$2,$3::date)).doc_number AS n`, [co, kind, d])).rows[0].n;
        // Company B has its own series, starting at 1, regardless of BLR's count.
        expect(await n(zzb, 'INV', '2026-11-05')).toBe('ZZBIT/1/26-27');
        expect(await n(zzb, 'INV', '2026-11-05')).toBe('ZZBIT/2/26-27');
        // A new financial year (from 1 April) restarts the series.
        expect(await n(zzb, 'INV', '2027-04-01')).toBe('ZZBIT/1/27-28');
        expect(await n(f.companyId, 'INV', '2027-04-01')).toBe('BIAPL/1/27-28');
        expect(await n(f.companyId, 'DC', '2027-04-01')).toBe('1/BIAPL/NA/2027-28');
        expect(await n(f.companyId, 'CN', '2027-04-01')).toBe('CN/BIAPL/1/27-28');
        // 31 March still belongs to the old FY.
        expect(await n(zzb, 'INV', '2027-03-31')).toBe('ZZBIT/3/26-27');
      } finally {
        await c.query('ROLLBACK');
      }
    });

    it('an issued invoice is immutable (no edit route; DB rejects UPDATE / DELETE / late lines)', async () => {
      const id = s.invoice.id;
      expect(await dbRejects(c, `UPDATE br08_invoices SET total_paise=1 WHERE id=$1`, [id])).toMatch(/immutable/);
      expect(await dbRejects(c, `UPDATE br08_invoices SET customer_name='x' WHERE id=$1`, [id])).toMatch(/immutable/);
      expect(await dbRejects(c,
        `UPDATE br08_invoices SET invoice_status='PAID', amount_paid_paise=total_paise WHERE id=$1`, [id]))
        .toMatch(/maintained only by payment allocations/);
      expect(await dbRejects(c, `UPDATE br08_invoice_lines SET unit_price=1 WHERE invoice_id=$1`, [id])).toMatch(/append_only/);
      expect(await dbRejects(c, `DELETE FROM br08_invoices WHERE id=$1`, [id])).toMatch(/append_only/);
      expect(await dbRejects(c,
        `INSERT INTO br08_invoice_lines(invoice_id,line_no,job_id,source_quote_line_id,line_type,description,hsn_sac,
           quantity,uom,unit_price,taxable_paise,cgst_rate,sgst_rate,igst_rate,cgst_paise,sgst_paise,igst_paise,line_total_paise)
         VALUES ($1,99,$2,$3,'OTHER','late line','998732',1,'NOS',1,100,9,9,0,9,9,0,118)`,
        [id, s.job, s.invoice.lines[0].source_quote_line_id])).toMatch(/immutable/);
      fails(await api('put', `/invoices/${id}`, F(), { total_paise: 1 }), 404);
    });

    it('credit note: FINANCE only; a warranty credit note needs proof of delivery first', async () => {
      const cn = { reason_code: 'WARRANTY_FAILURE', reason: 'failed in field', failed_job_id: s.job };
      fails(await api('post', `/invoices/${s.invoice.id}/credit-note`, P(), cn), 403);
      fails(await api('post', `/invoices/${s.invoice.id}/credit-note`, f.sales, cn), 403);
      fails(await api('post', `/invoices/${s.invoice.id}/credit-note`, F(), cn), 400, /proof of delivery/);
    });

    it('proof of delivery: PURCHASE only', async () => {
      // A time between dispatch and DB now() (avoids test-machine clock skew).
      const at = (await c.query(
        `SELECT dispatched_at + (now() - dispatched_at) / 2 AS t FROM br08_dispatch_batches WHERE id=$1`, [s.batch])).rows[0].t;
      const body = { received_by_name: 'Customer stores', received_at: at.toISOString() };
      fails(await api('post', `/dispatch-batches/${s.batch}/proof-of-delivery`, F(), body), 403);
      const pod = ok(await api('post', `/dispatch-batches/${s.batch}/proof-of-delivery`, P(), body));
      expect(pod.delivered_on).toBeTruthy();
      fails(await api('post', `/dispatch-batches/${s.batch}/proof-of-delivery`, P(), body), 400, /already exists/i);
      // desk (9 Dec 2026): the batch is now DELIVERED in the register
      const reg = ok(await api('get', `/dispatch-batches?job_id=${s.job}&stage=DELIVERED`, P()));
      expect(reg.rows[0]).toMatchObject({ id: s.batch, stage: 'DELIVERED', received_by_name: 'Customer stores' });
      expect(reg.rows[0].delivered_on).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    });

    it('partial payment keeps the job open; the balance-clearing payment closes it (FINANCE only)', async () => {
      const pay = (actor: string, amount: number, alloc?: number) => api('post', '/payments', actor, {
        customer_id: f.customerId, amount_paise: amount, received_on: today, payment_mode: 'NEFT',
        payment_reference: `UTR-${RUN}-${amount}`,
        allocations: alloc ? [{ invoice_id: s.invoice.id, amount_paise: alloc }] : [],
      });
      const jobStatus = async () => (await c.query(`SELECT status, closed_at FROM service_jobs WHERE id=$1`, [s.job])).rows[0];

      const nP = (await ns(F())).primary;
      expect(nP).toMatchObject({ key: 'RECORD_PAYMENT', role: 'FINANCE', href: `/f/repair-invoices/${s.invoice.id}` });
      expect(nP.title).toContain(s.invoice.invoice_number);
      fails(await pay(f.sales, 1000, 1000), 403);
      fails(await pay(P(), 1000, 1000), 403);

      const r1 = ok(await pay(F(), 50000, 50000));
      expect(r1.allocations[0]).toMatchObject({ invoice_status: 'PARTIALLY_PAID', amount_paid_paise: '50000' });
      expect(r1.unallocated_paise).toBe('0');
      expect((await jobStatus()).status).not.toBe('CLOSED');

      const r2 = ok(await pay(F(), 60000)); // received, not yet allocated
      fails(await api('post', `/payments/${r2.id}/allocations`, F(), { invoice_id: s.invoice.id, amount_paise: 60000 }),
        400, /exceeds the invoice balance/);
      expect((await jobStatus()).status).not.toBe('CLOSED');

      const r2b = ok(await api('post', `/payments/${r2.id}/allocations`, F(), { invoice_id: s.invoice.id, amount_paise: 56200 }));
      expect(r2b.unallocated_paise).toBe('3800');
      const inv = ok(await api('get', `/invoices/${s.invoice.id}`, F()));
      expect(inv).toMatchObject({ invoice_status: 'PAID', amount_paid_paise: '106200', balance_paise: '0' });

      const js = await jobStatus();
      expect(js.status).toBe('CLOSED');
      expect(await ns(F())).toMatchObject({ done: true, title: 'Job closed', primary: null });
      expect(js.closed_at).not.toBeNull();
      const hist = await c.query(
        `SELECT reason FROM job_status_history WHERE job_id=$1 AND new_status='CLOSED'`, [s.job]);
      expect(hist.rows[0].reason).toMatch(/fully paid/);
      s.receipts = [r1.id, r2.id];
      // 9 Dec 2026: receipt read adds names; Finance / Management only
      const rd = ok(await api('get', `/payments/${r2.id}`, F()));
      expect(rd.customer_name).toBeTruthy();
      expect(rd.allocations[0]).toMatchObject({ invoice_type: 'REPAIR' });
      ok(await api('get', `/payments/${r2.id}`, f.mgmt));
      fails(await api('get', `/payments/${r2.id}`, f.sales), 403);
      fails(await api('get', `/payments/${r2.id}`, P()), 403);
      expect(ok(await api('get', `/invoice-register?search=${encodeURIComponent(s.invoice.invoice_number)}`, F())).rows
        .find((x: any) => x.id === s.invoice.id)).toMatchObject({ invoice_status: 'PAID', balance_paise: '0' });
    });

    it('warranty credit note (within the warranty from POD) cancels the invoice and returns payments to the receipts', async () => {
      // 028: default term 3 months; the job's assembly term (6 here) drives the window when set
      expect((await c.query(`SELECT br08_job_warranty_months($1) AS m`, [s.job])).rows[0].m).toBe(3);
      await c.query(`UPDATE assemblies SET warranty_months=6 WHERE id=$1`, [f.assemblyId]);
      let cn: any;
      try {
        expect((await c.query(`SELECT br08_job_warranty_months($1) AS m`, [s.job])).rows[0].m).toBe(6);
        cn = ok(await api('post', `/invoices/${s.invoice.id}/credit-note`, F(), {
          reason_code: 'WARRANTY_FAILURE', reason: 'failed within warranty', failed_job_id: s.job,
        }));
      } finally {
        await c.query(`UPDATE assemblies SET warranty_months=NULL WHERE id=$1`, [f.assemblyId]);
      }
      const w = (await c.query(`SELECT warranty_end_date::text AS e, (warranty_start_date + interval '6 months')::date::text AS x
                                  FROM br08_credit_notes WHERE id=$1`, [cn.id])).rows[0];
      expect(w.e).toBe(w.x);
      expect(cn.credit_note_number).toMatch(new RegExp(`^CN/BIAPL/\\d+/${short}$`));
      expect(cn).toMatchObject({ total_paise: '106200', payments_reversed_paise: '106200', reason_code: 'WARRANTY_FAILURE' });
      expect(cn.warranty_end_date).toBeTruthy();
      expect(cn.payment_reversals).toHaveLength(2);
      // 9 Dec 2026: additive names on the credit-note read; Finance / Management only
      expect(cn).toMatchObject({ invoice_number: s.invoice.invoice_number, invoice_type: 'REPAIR' });
      expect(cn.failed_job_number).toBeTruthy();
      ok(await api('get', `/credit-notes/${cn.id}`, f.mgmt));
      fails(await api('get', `/credit-notes/${cn.id}`, f.sales), 403);
      fails(await api('get', `/credit-notes/${cn.id}`, P()), 403);

      const inv = ok(await api('get', `/invoices/${s.invoice.id}`, F()));
      expect(inv).toMatchObject({ invoice_status: 'CANCELLED', amount_paid_paise: '0' });
      expect(inv.jobs[0].is_live).toBe(false);
      expect(ok(await api('get', `/payments/${s.receipts[0]}`, F())).unallocated_paise).toBe('50000');
      expect(ok(await api('get', `/payments/${s.receipts[1]}`, F())).unallocated_paise).toBe('60000');

      fails(await api('post', `/invoices/${s.invoice.id}/credit-note`, F(), {
        reason_code: 'INVOICE_CORRECTION', reason: 'again',
      }), 400, /already cancelled/);
      expect(await dbRejects(c, `UPDATE br08_credit_notes SET total_paise=0 WHERE id=$1`, [cn.id])).toMatch(/append_only/);
      // Payments can no longer be applied to a cancelled invoice.
      fails(await api('post', `/payments/${s.receipts[0]}/allocations`, F(), { invoice_id: s.invoice.id, amount_paise: 100 }),
        400, /cancelled invoice/);
    });

    it('no-charge waiver / closure: SALES only (others 403)', async () => {
      const w = { reason: 'goodwill -- no charge' };
      fails(await api('post', `/jobs/${s.job2}/waiver`, F(), w), 403);
      fails(await api('post', `/jobs/${s.job2}/waiver`, P(), w), 403);
      fails(await api('post', `/jobs/${s.job2}/waiver`, E(), w), 403);
      const r = ok(await api('post', `/jobs/${s.job2}/waiver`, f.sales, w));
      expect(r.job.status).toBe('CLOSED');
      fails(await api('post', `/jobs/${s.job2}/waiver`, f.sales, w), 400, /already CLOSED|already exists/i);
      expect(ok(await api('get', `/jobs/${s.job2}/billing`, f.sales)).waiver_id).toBe(r.waiver.id);
      // DB layer: a non-Sales employee cannot insert a waiver directly either.
      expect(await dbRejects(c, `INSERT INTO br08_job_waivers(company_id,job_id,reason,waived_by_id) VALUES ($1,$2,'x',$3)`,
        [f.companyId, s.job, f.finance])).toMatch(/only Sales/);
    });
  });

  // ============================================================== BR-09
  describe('BR-09 complaint -> repeat return -> claim -> credit-note request -> case closure', () => {
    /** GET /next-step/SUPPORT_CASE/:id (§4z). */
    const nsc = async (actor: string = f.purchase, id: string = s.case.id) => ok(await api('get', `/next-step/SUPPORT_CASE/${id}`, actor));
    const keysOf = (n: any) => [n.primary?.key, ...n.also.map((x: any) => x.key)].filter(Boolean);
    const F = () => f.finance;
    let savedAuth: any[] | null = null; // null = never saved: afterAll must not delete the real config

    // The approver roles are CLIENT-UNCONFIRMED company config. The suite assigns
    // them temporarily and restores whatever was there before.
    beforeAll(async () => {
      savedAuth = (await c.query(`SELECT * FROM br09_authority_config WHERE company_id=$1`, [f.companyId])).rows;
      await c.query(`DELETE FROM br09_authority_config WHERE company_id=$1`, [f.companyId]);
    });
    afterAll(async () => {
      if (!savedAuth) return;
      await c.query(`DELETE FROM br09_authority_config WHERE company_id=$1`, [f.companyId]);
      for (const r of savedAuth) {
        await c.query(
          `INSERT INTO br09_authority_config(company_id,decision_kind,approver_role_code,note,updated_by_id,updated_at)
           VALUES ($1,$2,$3,$4,$5,$6)`,
          [r.company_id, r.decision_kind, r.approver_role_code, r.note, r.updated_by_id, r.updated_at]);
      }
    });

    /** A physical return through BR-02 only: new JIN -> 1-unit group -> photo -> verify -> NEW Job. */
    const newReturnJob = async (tag: string) => {
      const jin = ok(await api('post', '/inward-receipts', P(), {
        customer_id: f.customerId, receipt_at: new Date().toISOString(), receipt_channel: 'COURIER', courier_awb: `AWB-${RUN}`,
        customer_dc_number: `RET-${tag}-${RUN}`, notes: `warranty return ${tag}`,
      }));
      const g = ok(await api('post', `/inward-receipts/${jin.id}/equipment-groups`, P(), { assembly_id: f.assemblyId, quantity_received: 1 }));
      const unit = ok(await api('post', `/equipment-groups/${g.id}/expand`, P(), {
        location_id: f.custodyLocationId, custodian_id: f.purchase,
      })).units[0].id;
      ok(await api('post', `/equipment-units/${unit}/photos`, P(), { file_uri: `s3://it/ret-${tag}-${RUN}.jpg`, file_name: 'ret.jpg' }));
      return { jin: jin.id, job: ok(await api('post', `/equipment-units/${unit}/verify`, P())).job };
    };
    const caseBody = (extra: Record<string, unknown>) => ({
      customer_id: f.customerId, complaint_type: 'REPEAT_FAILURE', channel: 'PHONE',
      contact_name: 'Plant maintenance', contact_detail: '+91 90000 00000',
      fault_description: 'Drive trips on overcurrent again after repair', ...extra,
    });
    const setAuthority = (kind: string, role: string | null) =>
      api('put', '/support-config/authorities', f.admin, { decision_kind: kind, approver_role_code: role, note: `integrity ${RUN}` });

    it('setup: Finance re-invoices the original job (its BR-08 invoice was cancelled by the earlier credit note)', async () => {
      s.inv2 = ok(await api('post', '/invoices', F(), { job_ids: [s.job] }));
      expect(s.inv2.invoice_status).toBe('ISSUED');
    });

    it('only SALES registers; the case links the ORIGINAL job and its live BR-08 invoice; warranty from POD', async () => {
      fails(await api('post', '/support-cases', P(), caseBody({ original_job_id: s.job })), 403);
      fails(await api('post', '/support-cases', f.sales, caseBody({ original_job_id: s.job2 })), 400, /never dispatched/);
      fails(await api('post', '/support-cases', f.sales, caseBody({ original_job_id: s.job, case_number: 'X' })), 400, /case_number/);

      const cs = ok(await api('post', '/support-cases', f.sales, caseBody({ original_job_id: s.job })));
      expect(cs.case_number).toMatch(/^ASC-BLR-\d{6}$/);
      expect(cs).toMatchObject({ case_status: 'REGISTERED', original_job_id: s.job, original_invoice_id: s.inv2.id,
        warranty_status: 'IN_WARRANTY' });
      expect(cs.original_invoice.invoice_number).toBe(s.inv2.invoice_number);
      expect(cs.original_pod_date).toBeTruthy();
      // Unseeded SLA targets: clocks run, but no due date is invented.
      expect(cs.sla.map((x: any) => x.event_code).sort()).toEqual(['ACKNOWLEDGEMENT', 'INITIAL_ASSESSMENT', 'RESOLUTION']);
      expect(cs.sla.every((x: any) => x.due_at === null && x.state === 'OPEN')).toBe(true);
      s.case = cs;
      // next step: Purchase starts the review; Sales acknowledges the complaint at the same time
      const n = await nsc();
      expect(n).toMatchObject({ kind: 'SUPPORT_CASE', record_number: cs.case_number, primary: { key: 'START_REVIEW', role: 'PURCHASE', href: `/p/warranty/${cs.id}` } });
      expect(n.also.find((x: any) => x.key === 'ACKNOWLEDGE_CASE')).toMatchObject({ role: 'SALES', viewer_can_act: false });
      expect((await nsc(f.sales)).also.find((x: any) => x.key === 'ACKNOWLEDGE_CASE').viewer_can_act).toBe(true);
    });

    it('desk (9 Dec 2026): case register + customer-job picker; case detail adds names and is role-locked', async () => {
      for (const who of [f.sales, P(), F(), f.mgmt]) {
        const r = ok(await api('get', `/support-desk/cases?search=${encodeURIComponent(s.case.case_number)}`, who));
        expect(r.rows.find((x: any) => x.id === s.case.id)).toMatchObject({
          case_status: 'REGISTERED', customer_id: f.customerId, original_job_id: s.job, repeat_jobs: 0, current_resolution: null,
          open_credit_note_requests: 0, warranty_status: 'IN_WARRANTY',
        });
      }
      const page = ok(await api('get', '/support-desk/cases?status=REGISTERED,UNDER_REVIEW', P()));
      expect(Object.keys(page.counts_by_status).sort()).toEqual(['CANCELLED', 'CLOSED', 'DECIDED', 'ON_HOLD', 'REGISTERED', 'UNDER_REVIEW']);
      fails(await api('get', '/support-desk/cases', E()), 403);
      fails(await api('get', '/support-desk/cases', f.stores), 403);
      fails(await api('get', '/support-desk/cases?status=OPEN', P()), 400);
      fails(await api('get', '/support-desk/cases?bogus=1', P()), 400);

      const jobs = ok(await api('get', `/support-desk/customer-jobs?customer_id=${f.customerId}&page_size=100`, f.sales));
      expect(jobs.rows.find((x: any) => x.job_id === s.job)).toMatchObject({
        challan_number: s.challan.challan_number, warranty_status: 'IN_WARRANTY', warranty_months: 3,
      });
      expect(jobs.rows.map((x: any) => x.job_id)).not.toContain(s.job2); // never dispatched
      expect(ok(await api('get', `/support-desk/customer-jobs?case_id=${s.case.id}&page_size=100`, P())).rows.map((x: any) => x.job_id))
        .toContain(s.job);
      fails(await api('get', '/support-desk/customer-jobs', f.sales), 400, /Customer is required/);
      fails(await api('get', `/support-desk/customer-jobs?customer_id=${f.customerId}`, E()), 403);

      const d = ok(await api('get', `/support-cases/${s.case.id}`, f.sales));
      expect(d.customer_name).toBeTruthy();
      expect(d.employee_names[f.sales]).toBeTruthy();
      expect(d.original_job).toMatchObject({ id: s.job, challan_number: s.challan.challan_number });
      ok(await api('get', `/support-cases/${s.case.id}`, E()));
      ok(await api('get', `/support-cases/${s.case.id}`, F()));
      fails(await api('get', `/support-cases/${s.case.id}`, f.stores), 403);
      fails(await api('get', `/support-cases/${s.case.id}`, f.admin), 403);
    });

    it('unlocated original job: enquiry goes to the unmatched queue; only Purchase matches it', async () => {
      const cs = ok(await api('post', '/support-cases', f.sales,
        caseBody({ complaint_type: 'WARRANTY_ENQUIRY', customer_reference: 'old DC 123' })));
      expect(cs).toMatchObject({ original_job_id: null, original_invoice_id: null, warranty_status: 'UNKNOWN' });
      expect(ok(await api('get', '/support-cases?unmatched=true', P())).map((x: any) => x.id)).toContain(cs.id);
      fails(await api('post', `/support-cases/${cs.id}/match-original-job`, f.sales, { original_job_id: s.job }), 403);
      const m = ok(await api('post', `/support-cases/${cs.id}/match-original-job`, P(), { original_job_id: s.job }));
      expect(m).toMatchObject({ original_job_id: s.job, original_invoice_id: s.inv2.id, warranty_status: 'IN_WARRANTY' });
      fails(await api('post', `/support-cases/${cs.id}/match-original-job`, P(), { original_job_id: s.job }), 400, /already matched/);
      s.case2 = m;
      expect(ok(await api('get', '/support-desk/cases?unmatched=false&page_size=100', P())).rows.map((x: any) => x.id)).toContain(m.id);
    });

    it('028: case warranty end = POD + the assembly warranty term (default 3 months; a set term is read at match)', async () => {
      const sql = `SELECT x.warranty_end_date::text AS e, x.warranty_status AS st,
                          (sc.original_pod_date + make_interval(months => $2::int))::date::text AS want
                     FROM br09_support_cases sc CROSS JOIN LATERAL br09_apply_original_job(sc) x WHERE sc.id = $1`;
      const d = (await c.query(sql, [s.case.id, 3])).rows[0];
      expect(d.e).toBe(d.want);
      const stored = (await c.query(`SELECT warranty_end_date::text AS e FROM br09_support_cases WHERE id=$1`, [s.case.id])).rows[0];
      expect(stored.e).toBe(d.want);
      await c.query('BEGIN');
      try {
        await c.query(`UPDATE assemblies SET warranty_months=12 WHERE id=$1`, [f.assemblyId]);
        const t = (await c.query(sql, [s.case.id, 12])).rows[0];
        expect(t).toMatchObject({ e: t.want, st: 'IN_WARRANTY' });
      } finally {
        await c.query('ROLLBACK');
      }
    });

    it('Sales acknowledges (stops the acknowledgement SLA); Purchase starts review', async () => {
      fails(await api('post', `/support-cases/${s.case.id}/communications`, P(),
        { comm_type: 'ACKNOWLEDGEMENT', channel: 'EMAIL', summary: 'x' }), 403);
      const a = ok(await api('post', `/support-cases/${s.case.id}/communications`, f.sales,
        { comm_type: 'ACKNOWLEDGEMENT', channel: 'EMAIL', summary: 'Complaint received, case opened' }));
      expect(a.sla.find((x: any) => x.event_code === 'ACKNOWLEDGEMENT').state).toBe('NO_TARGET');
      fails(await api('post', `/support-cases/${s.case.id}/start-review`, f.sales, {}), 403);
      const r = ok(await api('post', `/support-cases/${s.case.id}/start-review`, P(), {}));
      expect(r).toMatchObject({ case_status: 'UNDER_REVIEW', assigned_to_id: f.purchase });
      const n = await nsc();
      expect(n.primary).toMatchObject({ key: 'LINK_REPEAT_JOB', role: 'PURCHASE' });
      expect(keysOf(n)).not.toContain('ACKNOWLEDGE_CASE');
    });

    it('ON_HOLD (Purchase only): resumes to the held-from status; no decision while held; evidence + comms still allowed', async () => {
      fails(await api('post', `/support-cases/${s.case.id}/hold`, f.sales, { reason: 'awaiting customer photos' }), 403);
      const h = ok(await api('post', `/support-cases/${s.case.id}/hold`, P(), { reason: 'awaiting customer photos' }));
      expect(h).toMatchObject({ case_status: 'ON_HOLD', hold_from_status: 'UNDER_REVIEW', held_by_id: f.purchase });
      expect(h.closure_blocker).toMatch(/ON_HOLD/);
      ok(await api('post', `/support-cases/${s.case.id}/communications`, f.sales,
        { comm_type: 'STATUS_UPDATE', channel: 'EMAIL', summary: 'Please send photos of the failed drive' }));
      const ev = ok(await api('post', `/support-cases/${s.case.id}/evidence`, f.sales, {
        evidence_type: 'CUSTOMER_PHOTO', file_uri: `s3://it/case-${RUN}/drive.jpg`, file_name: 'drive.jpg',
        submitted_by_kind: 'CUSTOMER', description: 'Burnt capacitor bank' }));
      expect(ev.evidence).toHaveLength(1);
      expect(ev.evidence[0]).toMatchObject({ evidence_type: 'CUSTOMER_PHOTO', submitted_by_kind: 'CUSTOMER', recorded_by_id: f.sales });
      expect(await dbRejects(c, `UPDATE br09_support_cases SET case_status='DECIDED' WHERE id=$1`, [s.case.id]))
        .toMatch(/resumes to UNDER_REVIEW/);
      expect(await dbRejects(c, `UPDATE br09_support_cases SET case_status='REGISTERED', last_resumed_by_id=$2 WHERE id=$1`,
        [s.case.id, f.purchase])).toMatch(/resumes to UNDER_REVIEW/);
      fails(await api('post', `/support-cases/${s.case.id}/resume`, f.sales), 403);
      const r = ok(await api('post', `/support-cases/${s.case.id}/resume`, P()));
      expect(r).toMatchObject({ case_status: 'UNDER_REVIEW', hold_from_status: null, last_resumed_by_id: f.purchase });
    });

    it('case evidence: Sales/Purchase only, append-only, decision link must be the same case, never future-dated', async () => {
      const body = { evidence_type: 'DELIVERY_POD', file_uri: `s3://it/case-${RUN}/pod.pdf`, file_name: 'pod.pdf', submitted_by_kind: 'STAFF' };
      fails(await api('post', `/support-cases/${s.case.id}/evidence`, E(), body), 403);
      fails(await api('post', `/support-cases/${s.case.id}/evidence`, P(), { ...body, evidence_type: 'SELFIE' }), 400);
      fails(await api('post', `/support-cases/${s.case.id}/evidence`, P(),
        { ...body, received_at: new Date(Date.now() + 86400000).toISOString() }), 400, /future/);
      ok(await api('post', `/support-cases/${s.case.id}/evidence`, P(), body));
      expect(await dbRejects(c, `UPDATE br09_case_evidence SET file_uri='x' WHERE case_id=$1`, [s.case.id])).toMatch(/append_only|mutation/i);
      expect(await dbRejects(c, `DELETE FROM br09_case_evidence WHERE case_id=$1`, [s.case.id])).toMatch(/append_only|mutation/i);
    });

    it('CANCELLED (Purchase only, with reason) is terminal; a cancelled case accepts nothing further', async () => {
      const dup = ok(await api('post', '/support-cases', f.sales, caseBody({ original_job_id: s.job, customer_reference: `DUP-${RUN}` })));
      fails(await api('post', `/support-cases/${dup.id}/cancel`, f.sales, { reason: 'duplicate of earlier case' }), 403);
      const x = ok(await api('post', `/support-cases/${dup.id}/cancel`, P(), { reason: 'duplicate of earlier case' }));
      expect(x).toMatchObject({ case_status: 'CANCELLED', cancelled_by_id: f.purchase, closure_blocker: null });
      expect(x.sla.every((k: any) => k.state !== 'OPEN')).toBe(true);
      fails(await api('post', `/support-cases/${dup.id}/communications`, f.sales,
        { comm_type: 'STATUS_UPDATE', channel: 'EMAIL', summary: 'late' }), 400, /cancelled/);
      fails(await api('post', `/support-cases/${dup.id}/evidence`, P(),
        { evidence_type: 'CUSTOMER_EMAIL', file_uri: 's3://x', file_name: 'x.eml', submitted_by_kind: 'CUSTOMER' }), 400, /cancelled/);
      fails(await api('post', `/support-cases/${dup.id}/start-review`, P(), {}), 400, /cancelled case is immutable/);
      expect(await dbRejects(c, `UPDATE br09_support_cases SET cancel_reason='edited' WHERE id=$1`, [dup.id])).toMatch(/cancelled case is immutable/);
    });

    it('warranty repeat return = NEW JIN + Job via BR-02, linked R01 to the original (no Job ID created by BR-09)', async () => {
      const ret = await newReturnJob('R1');
      expect(ret.job.job_number).toMatch(/^JOB-BLR-\d{6}$/); // allocated by BR-02's own counter
      expect(ret.job.inward_id).toBe(ret.jin);
      // desk (9 Dec 2026): the new return job is a candidate that still needs the BR-02 repeat link
      const cand = async () => ok(await api('get', `/support-desk/repeat-candidates?case_id=${s.case.id}&page_size=100`, P()))
        .rows.find((x: any) => x.job_id === ret.job.id);
      expect(await cand()).toMatchObject({ action: 'LINK_AND_ATTACH', repeat_ref: null });
      fails(await api('get', `/support-desk/repeat-candidates?case_id=${s.case.id}`, f.sales), 403);
      fails(await api('get', '/support-desk/repeat-candidates', P()), 400);
      fails(await api('post', `/jobs/${ret.job.id}/repeat-link`, E(), { repeat_of_job_id: s.job, return_reason: 'x' }), 403);
      fails(await api('post', `/jobs/${ret.job.id}/repeat-link`, P(), { repeat_of_job_id: s.job2, return_reason: 'x' }),
        400, /never dispatched/);
      const link = ok(await api('post', `/jobs/${ret.job.id}/repeat-link`, P(),
        { repeat_of_job_id: s.job, return_reason: 'same fault within warranty' }));
      expect(link).toMatchObject({ job_id: ret.job.id, original_job_id: s.job, previous_job_id: null, repeat_ref: 'R01' });
      fails(await api('post', `/jobs/${ret.job.id}/repeat-link`, P(), { repeat_of_job_id: s.job, return_reason: 'x' }),
        400, /already linked/);
      s.rep1 = ret.job.id;
      expect(await cand()).toMatchObject({ action: 'ATTACH', repeat_ref: 'R01' });

      // Attach to the case: Purchase only, and only a BR-02 repeat of THIS case's original job.
      fails(await api('post', `/support-cases/${s.case.id}/repeat-jobs`, f.sales, { repeat_job_id: s.rep1 }), 403);
      fails(await api('post', `/support-cases/${s.case.id}/repeat-jobs`, P(), { repeat_job_id: s.job2 }), 400, /not a BR-02 repeat/);
      const cs = ok(await api('post', `/support-cases/${s.case.id}/repeat-jobs`, P(), { repeat_job_id: s.rep1 }));
      expect(cs.repeat_jobs).toHaveLength(1);
      expect(cs.repeat_jobs[0]).toMatchObject({ repeat_job_id: s.rep1, repeat_ref: 'R01' });
      expect(cs.original_job.id).toBe(s.job);
      expect(await cand()).toBeUndefined(); // attached jobs leave the candidate list
      // the returned unit needs an engineer before it can be assessed: the fix is Purchase's
      const na = (await nsc()).primary;
      expect(na).toMatchObject({ key: 'ASSESS_RETURNED_UNIT', blocker: { fix_role: 'PURCHASE', fix_href: `/p/jobs/${s.rep1}/overview` } });
    });

    it('technical assessment only by the current accepted engineer of the repeat job', async () => {
      ok(await api('post', `/jobs/${s.rep1}/assign`, P(), { engineer_id: f.engineer }));
      ok(await api('post', `/jobs/${s.rep1}/custody-ack`, E(), { condition_note: 'returned unit received' }));
      const body = { repeat_job_id: s.rep1, outcome: 'REPEAT_FAULT', findings: 'Same DC-bus capacitor bank failed',
        root_cause_category: 'Component ageing' };
      fails(await api('post', `/support-cases/${s.case.id}/technical-assessments`, P(), body), 403);
      expect((await nsc(E())).primary).toMatchObject({ key: 'ASSESS_RETURNED_UNIT', viewer_can_act: true, href: `/jobs/warranty/${s.case.id}/${s.rep1}` });
      const cs = ok(await api('post', `/support-cases/${s.case.id}/technical-assessments`, E(), body));
      expect(cs.technical_assessments[0]).toMatchObject({ outcome: 'REPEAT_FAULT', assessed_by_id: f.engineer });
    });

    it('desk (9 Dec 2026): engineer assessment worklist = repeat jobs where the caller is the current accepted engineer', async () => {
      const r = ok(await api('get', `/engineer/support-assessments?search=${encodeURIComponent(s.case.case_number)}`, E()));
      expect(r.rows.find((x: any) => x.repeat_job_id === s.rep1)).toMatchObject({ case_id: s.case.id, assessments: 1, latest_outcome: 'REPEAT_FAULT' });
      expect(ok(await api('get', `/engineer/support-assessments?pending=true&search=${encodeURIComponent(s.case.case_number)}`, E())).rows
        .find((x: any) => x.repeat_job_id === s.rep1)).toBeUndefined();
      fails(await api('get', '/engineer/support-assessments', P()), 403);
    });

    it('claim decision is BLOCKED while the approver role is CLIENT-UNCONFIRMED; config is SYSTEM_ADMIN only', async () => {
      const cfg = ok(await api('get', '/support-config', P()));
      expect(cfg.authorities.find((a: any) => a.decision_kind === 'CLAIM_DECISION').status).toMatch(/CLIENT-UNCONFIRMED/);
      expect((await nsc()).primary).toMatchObject({ key: 'DECIDE_CLAIM', viewer_can_act: false, blocker: { fix_role: 'SYSTEM_ADMIN' } });
      fails(await api('post', `/support-cases/${s.case.id}/decision`, P(),
        { resolution: 'REFUND_REVIEW', decision_reason: 'repeat fault in warranty' }), 400, /CLIENT-UNCONFIRMED/);
      fails(await api('put', '/support-config/authorities', P(), { decision_kind: 'CLAIM_DECISION', approver_role_code: 'PURCHASE' }), 403);
      // Test-only assignment (restored in afterAll) -- NOT a decision about who approves.
      const set = ok(await setAuthority('CLAIM_DECISION', 'PURCHASE'));
      expect(set.authorities.find((a: any) => a.decision_kind === 'CLAIM_DECISION').status).toBe('CONFIGURED');
      expect((await nsc()).primary).toMatchObject({ key: 'DECIDE_CLAIM', role: 'PURCHASE', viewer_can_act: true, blocker: null });
      // Wrong role for the configured authority -> 403 (API) ...
      fails(await api('post', `/support-cases/${s.case.id}/decision`, f.sales,
        { resolution: 'REFUND_REVIEW', decision_reason: 'x' }), 403, /configured approver role/);
      // ... and the DB rejects it independently.
      expect(await dbRejects(c,
        `INSERT INTO br09_claim_decisions(company_id,case_id,resolution,decision_reason,decided_by_id,decided_role_code,warranty_status_at_decision)
         VALUES ($1,$2,'REJECTED','x',$3,'','')`, [f.companyId, s.case.id, f.sales])).toMatch(/configured approver role/);
    });

    it('REFUND_REVIEW needs the separate REFUND_REPLACEMENT_REVIEW authority (unconfigured = blocked) before any credit-note request', async () => {
      const d = ok(await api('post', `/support-cases/${s.case.id}/decision`, P(),
        { resolution: 'REFUND_REVIEW', decision_reason: 'repeat fault within warranty -- customer wants credit' }));
      expect(d.case_status).toBe('DECIDED');
      expect(d.credit_note_requests).toHaveLength(0);                       // no Finance request until the review approves
      expect(d.closure_blocker).toMatch(/refund\/replacement review authority/);
      const nd = await nsc();
      expect(nd.primary).toMatchObject({ key: 'REVIEW_REFUND_REPLACEMENT', blocker: { fix_role: 'SYSTEM_ADMIN' } });
      expect(keysOf(nd)).toContain('SEND_RESOLUTION');
      // hold / cancel are blocked once a decision exists
      fails(await api('post', `/support-cases/${s.case.id}/hold`, P(), { reason: 'x' }), 400, /claim decision exists|REGISTERED or UNDER_REVIEW/);
      fails(await api('post', `/support-cases/${s.case.id}/cancel`, P(), { reason: 'x' }), 400, /cannot be cancelled|claim decision exists/);
      // evidence can be tied to the decision it supports
      const ev = ok(await api('post', `/support-cases/${s.case.id}/evidence`, P(), {
        evidence_type: 'TEST_RECORD', file_uri: `s3://it/case-${RUN}/test.pdf`, file_name: 'test.pdf', submitted_by_kind: 'STAFF',
        claim_decision_id: d.decisions.find((x: any) => x.is_current).id }));
      expect(ev.evidence.some((e: any) => e.claim_decision_id)).toBe(true);

      const cfg = ok(await api('get', '/support-config', P()));
      expect(cfg.authorities.find((a: any) => a.decision_kind === 'REFUND_REPLACEMENT_REVIEW').status).toMatch(/CLIENT-UNCONFIRMED/);
      const review = { outcome: 'APPROVED', note: 'refund justified by the repeat-fault assessment' };
      fails(await api('post', `/support-cases/${s.case.id}/refund-replacement-review`, f.mgmt, review), 400, /CLIENT-UNCONFIRMED/);
      // Test-only assignment (restored in afterAll) -- NOT a decision about who reviews refunds/replacements.
      ok(await setAuthority('REFUND_REPLACEMENT_REVIEW', 'MANAGEMENT'));
      fails(await api('post', `/support-cases/${s.case.id}/refund-replacement-review`, P(), review), 403, /configured approver role/);
      s.rrReviewed = ok(await api('post', `/support-cases/${s.case.id}/refund-replacement-review`, f.mgmt, review));
      expect(s.rrReviewed.refund_replacement_reviews[0]).toMatchObject({ outcome: 'APPROVED', reviewed_by_id: f.mgmt, reviewer_role_code: 'MANAGEMENT' });
      expect(await dbRejects(c, `UPDATE br09_refund_replacement_reviews SET outcome='REJECTED' WHERE id=$1`,
        [s.rrReviewed.refund_replacement_reviews[0].id])).toMatch(/append_only|mutation/i);
    });

    it('an APPROVED refund review triggers the Finance credit-note REQUEST (no credit note yet); closure waits for Finance', async () => {
      const cs = s.rrReviewed;
      expect(cs.case_status).toBe('DECIDED');
      expect(cs.credit_note_requests).toHaveLength(1);
      expect(cs.credit_note_requests[0]).toMatchObject({ request_status: 'REQUESTED', invoice_id: s.inv2.id, failed_job_id: s.job });
      expect(ok(await api('get', `/invoices/${s.inv2.id}`, F())).invoice_status).toBe('ISSUED');
      expect(cs.closure_blocker).toMatch(/pending with Finance/);
      s.cnReq = cs.credit_note_requests[0].id;
      expect((await nsc(F())).primary).toMatchObject({ key: 'FULFIL_CREDIT_NOTE', role: 'FINANCE', viewer_can_act: true, href: '/f/warranty/credit-requests' });
      const inbox = ok(await api('get', '/support-desk/credit-note-requests?status=REQUESTED&page_size=100', F()));
      expect(inbox.rows.find((x: any) => x.id === s.cnReq)).toMatchObject({
        case_id: s.case.id, case_number: s.case.case_number, invoice_id: s.inv2.id, resolution: 'REFUND_REVIEW', credit_note_id: null,
      });
      expect(Object.keys(inbox.counts_by_status).sort()).toEqual(['DECLINED', 'FULFILLED', 'REQUESTED']);
      fails(await api('get', '/support-desk/credit-note-requests', P()), 403);
      fails(await api('get', '/support-desk/credit-note-requests', f.sales), 403);
      expect(ok(await api('get', `/support-desk/cases?search=${encodeURIComponent(s.case.case_number)}`, F())).rows
        .find((x: any) => x.id === s.case.id)).toMatchObject({ open_credit_note_requests: 1, current_resolution: 'REFUND_REVIEW' });
      expect(await dbRejects(c,
        `INSERT INTO br09_credit_note_requests(company_id,case_id,decision_id,invoice_id,failed_job_id,requested_by_id)
         SELECT company_id,case_id,decision_id,invoice_id,failed_job_id,requested_by_id FROM br09_credit_note_requests WHERE id=$1`,
        [s.cnReq])).toMatch(/created only by a REFUND_REVIEW/);
    });

    it('Finance fulfils through the BR-08 credit note: original invoice cancelled, CN linked to case + repeat job', async () => {
      fails(await api('post', `/credit-note-requests/${s.cnReq}/fulfil`, P()), 403);
      const r = ok(await api('post', `/credit-note-requests/${s.cnReq}/fulfil`, F()));
      expect(r.request).toMatchObject({ request_status: 'FULFILLED', br08_credit_note_id: r.credit_note.id });
      expect(r.credit_note.credit_note_number).toMatch(/^CN\/BIAPL\/\d+\/\d{2}-\d{2}$/);
      expect(r.credit_note).toMatchObject({ invoice_id: s.inv2.id, reason_code: 'WARRANTY_FAILURE',
        failed_job_id: s.job, warranty_return_job_id: s.rep1 });
      expect(ok(await api('get', `/invoices/${s.inv2.id}`, F())).invoice_status).toBe('CANCELLED');
      fails(await api('post', `/credit-note-requests/${s.cnReq}/fulfil`, F()), 400, /already FULFILLED/);
      // reads + decline guards (coverage audit 1 Dec 2026): a fulfilled request can't be declined; decline is Finance only
      expect(ok(await api('get', `/credit-notes/${r.credit_note.id}`, F())).credit_note_number).toBe(r.credit_note.credit_note_number);
      const reqs = ok(await api('get', '/credit-note-requests?status=FULFILLED', F()));
      expect(reqs.find((x: any) => x.id === s.cnReq)).toMatchObject({ request_status: 'FULFILLED', br08_credit_note_id: r.credit_note.id });
      fails(await api('post', `/credit-note-requests/${s.cnReq}/decline`, P(), { reason: 'x' }), 403);
      fails(await api('post', `/credit-note-requests/${s.cnReq}/decline`, F(), {}), 400);
      fails(await api('post', `/credit-note-requests/${s.cnReq}/decline`, F(), { reason: 'too late' }), 400, /FULFILLED/);
      expect(ok(await api('get', `/support-cases/${s.case.id}`, P())).credit_note_requests[0].request_status).toBe('FULFILLED');
      expect(ok(await api('get', '/support-desk/credit-note-requests?status=FULFILLED&page_size=100', f.mgmt)).rows
        .find((x: any) => x.id === s.cnReq)).toMatchObject({ credit_note_id: r.credit_note.id, credit_note_number: r.credit_note.credit_note_number });
    });

    it('case closure is independent of job closure (Purchase only; needs a RESOLUTION communication)', async () => {
      fails(await api('post', `/support-cases/${s.case.id}/close`, P(), { closure_reason: 'credited' }), 400, /RESOLUTION communication/);
      expect((await nsc(f.sales)).primary).toMatchObject({ key: 'SEND_RESOLUTION', role: 'SALES', viewer_can_act: true, href: `/s/warranty/${s.case.id}` });
      ok(await api('post', `/support-cases/${s.case.id}/communications`, f.sales,
        { comm_type: 'RESOLUTION', channel: 'EMAIL', summary: 'Credit note issued against the original invoice' }));
      fails(await api('post', `/support-cases/${s.case.id}/close`, f.sales, { closure_reason: 'x' }), 403);
      expect((await nsc()).primary).toMatchObject({ key: 'CLOSE_CASE', blocker: null });

      const jobsBefore = (await c.query(
        `SELECT id, status, closed_at FROM service_jobs WHERE id = ANY($1) ORDER BY id`, [[s.job, s.rep1]])).rows;
      const histBefore = (await c.query(
        `SELECT count(*)::int n FROM job_status_history WHERE job_id = ANY($1)`, [[s.job, s.rep1]])).rows[0].n;

      const cs = ok(await api('post', `/support-cases/${s.case.id}/close`, P(), { closure_reason: 'Credit note issued; customer informed' }));
      expect(cs).toMatchObject({ case_status: 'CLOSED', closure_disposition: 'REFUND_REVIEW', closed_by_id: f.purchase });
      expect(await nsc()).toMatchObject({ done: true, title: 'Warranty case closed', primary: null });
      expect(cs.sla.find((x: any) => x.event_code === 'RESOLUTION').state).toBe('NO_TARGET');

      // Neither the original job nor the repeat job was touched by the case closure.
      const jobsAfter = (await c.query(
        `SELECT id, status, closed_at FROM service_jobs WHERE id = ANY($1) ORDER BY id`, [[s.job, s.rep1]])).rows;
      expect(jobsAfter).toEqual(jobsBefore);
      expect(jobsAfter.find((j: any) => j.id === s.rep1).status).not.toBe('CLOSED');
      expect((await c.query(`SELECT count(*)::int n FROM job_status_history WHERE job_id = ANY($1)`, [[s.job, s.rep1]])).rows[0].n)
        .toBe(histBefore);

      // A closed case is immutable.
      fails(await api('post', `/support-cases/${s.case.id}/communications`, f.sales,
        { comm_type: 'STATUS_UPDATE', channel: 'EMAIL', summary: 'late' }), 400, /closed/);
      expect(await dbRejects(c, `UPDATE br09_support_cases SET closure_reason='edited' WHERE id=$1`, [s.case.id]))
        .toMatch(/closed case is immutable/);
    });

    it('optional customer feedback (Sales, once)', async () => {
      fails(await api('post', `/support-cases/${s.case.id}/feedback`, P(), { rating: 4 }), 403);
      expect(ok(await api('post', `/support-cases/${s.case.id}/feedback`, f.sales, { rating: 4, comment: 'quick credit' })).rating).toBe(4);
      fails(await api('post', `/support-cases/${s.case.id}/feedback`, f.sales, { rating: 5 }), 400, /already exists/i);
    });

    it('second return links R02 (previous = R01); GOODWILL needs the separate, configured goodwill authority', async () => {
      ok(await api('post', `/support-cases/${s.case2.id}/start-review`, P(), {}));
      const ret = await newReturnJob('R2');
      const link = ok(await api('post', `/jobs/${ret.job.id}/repeat-link`, P(), { repeat_of_job_id: s.rep1, return_reason: 'failed again' }));
      expect(link).toMatchObject({ original_job_id: s.job, previous_job_id: s.rep1, repeat_ref: 'R02' });
      s.rep2 = ret.job.id;
      ok(await api('post', `/support-cases/${s.case2.id}/repeat-jobs`, P(), { repeat_job_id: s.rep2 }));
      ok(await api('post', `/jobs/${s.rep2}/assign`, P(), { engineer_id: f.engineer }));
      ok(await api('post', `/jobs/${s.rep2}/custody-ack`, E(), { condition_note: 'received' }));
      ok(await api('post', `/support-cases/${s.case2.id}/technical-assessments`, E(),
        { repeat_job_id: s.rep2, outcome: 'USER_DAMAGE', findings: 'Burnt terminal from wrong supply', root_cause_category: 'Site supply' }));

      const d = ok(await api('post', `/support-cases/${s.case2.id}/decision`, P(),
        { resolution: 'GOODWILL', decision_reason: 'user damage, key account goodwill repair' }));
      expect(d.closure_blocker).toMatch(/goodwill decision is not approved/);
      fails(await api('post', `/support-cases/${s.case2.id}/goodwill-approval`, P(),
        { outcome: 'APPROVED', note: 'ok' }), 400, /CLIENT-UNCONFIRMED/);
      ok(await setAuthority('GOODWILL_APPROVAL', 'PURCHASE'));
      const g = ok(await api('post', `/support-cases/${s.case2.id}/goodwill-approval`, f.purchase2,
        { outcome: 'APPROVED', note: 'approved as goodwill' }));
      expect(g.goodwill_approvals[0]).toMatchObject({ outcome: 'APPROVED', approved_by_id: f.purchase2, approver_role_code: 'PURCHASE' });
      // A repair resolution is only "completed" once the repeat job is dispatched back (BR-08).
      expect(g.closure_blocker).toMatch(/not yet dispatched/);
      fails(await api('post', `/support-cases/${s.case2.id}/close`, P(), { closure_reason: 'x' }), 400, /not yet dispatched/);
    });

    it('quality analytics: repeat failures, root cause, goodwill, feedback', async () => {
      const a = ok(await api('get', '/support-analytics', f.sales));
      const rf = a.repeat_failures.find((x: any) => x.original_job_id === s.job);
      expect(rf).toMatchObject({ repeat_count: '2', latest_repeat_number: 2 });
      expect(rf.assessment_outcomes.sort()).toEqual(['REPEAT_FAULT', 'USER_DAMAGE']);
      expect(a.root_cause.some((r: any) => r.outcome === 'REPEAT_FAULT' && r.root_cause_category === 'Component ageing')).toBe(true);
      expect(a.goodwill.find((g: any) => g.case_id === s.case2.id).goodwill_outcome).toBe('APPROVED');
      expect(Number(a.feedback.responses)).toBeGreaterThanOrEqual(1);
    });

    it('SLA targets are set through the API by SYSTEM_ADMIN only (validated, audited; restored afterwards)', async () => {
      const saved = (await c.query(`SELECT * FROM br09_sla_targets WHERE company_id=$1`, [f.companyId])).rows;
      try {
        const body = { priority: 'CRITICAL', event_code: 'RESOLUTION', target_amount: 3, target_unit: 'WORKING_DAY' };
        fails(await api('put', '/support-config/sla-targets', P(), body), 403);
        fails(await api('put', '/support-config/sla-targets', f.admin, { ...body, target_unit: 'MINUTE' }), 400);
        fails(await api('put', '/support-config/sla-targets', f.admin, { ...body, target_amount: 0 }), 400);
        ok(await api('put', '/support-config/sla-targets', f.admin, body));
        const row = (await c.query(`SELECT target_amount, target_unit, updated_by_id FROM br09_sla_targets
                                     WHERE company_id=$1 AND priority='CRITICAL' AND event_code='RESOLUTION'`, [f.companyId])).rows[0];
        expect(row).toEqual({ target_amount: 3, target_unit: 'WORKING_DAY', updated_by_id: f.admin });
      } finally {
        await c.query(`DELETE FROM br09_sla_targets WHERE company_id=$1`, [f.companyId]);
        for (const r of saved) {
          const cols = Object.keys(r);
          await c.query(`INSERT INTO br09_sla_targets(${cols.join(',')}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(',')})`, cols.map((k) => r[k]));
        }
      }
    });

    it('case SLA due dates use the working calendar once a target is configured (DB; rolled back)', async () => {
      await c.query('BEGIN');
      try {
        await c.query(`INSERT INTO br09_sla_targets(company_id,priority,event_code,target_amount,target_unit)
                       VALUES ($1,'NORMAL','ACKNOWLEDGEMENT',4,'WORKING_HOUR')
                       ON CONFLICT (company_id,priority,event_code) DO UPDATE SET target_amount=4, target_unit='WORKING_HOUR'`,
          [f.companyId]);
        const r = (await c.query(
          `SELECT br09_sla_due($1,'NORMAL','ACKNOWLEDGEMENT','2026-11-06T17:00:00+05:30') AS due,
                  br09_sla_due($1,'URGENT','ACKNOWLEDGEMENT','2026-11-06T17:00:00+05:30') AS none`, [f.companyId])).rows[0];
        // Fri 17:00 + 240 working min = 90 (Fri) + 150 (Sat 09:30 -> 12:00)
        expect(r.due.getTime()).toBe(new Date('2026-11-07T12:00:00+05:30').getTime());
        expect(r.none).toBeNull();
      } finally {
        await c.query('ROLLBACK');
      }
    });
  });

  // ============================================================== BR-10
  describe('BR-10 read-only MIS + RBAC (bindings, named grants, row scope, masking)', () => {
    const ADM = () => f.admin;
    let savedAuth: any[] | null = null; // null = never saved: afterAll must not delete the real config

    // Source-module tables BR-10 must never write (counts + content checksums).
    const SOURCE_TABLES = [
      'service_jobs', 'job_assignments', 'job_status_history', 'job_repeat_links', 'inward_receipts', 'customers', 'employees',
      'br03_material_requests', 'br04_customer_quotes', 'br04_customer_quote_lines', 'br05_job_authorisations',
      'br06_supplier_purchase_orders', 'br06_po_lines', 'br06_grn_lines', 'br07_test_runs', 'br07_dispatch_releases',
      'sla_instances', 'fdn_inventory_journal', 'fdn_inventory_balances', 'fdn_inventory_reservations',
      'br08_dispatch_batches', 'br08_invoices', 'br08_invoice_lines', 'br08_payment_receipts', 'br08_payment_allocations',
      'br08_credit_notes', 'br09_support_cases', 'br09_case_sla', 'br09_claim_decisions', 'activity_audit_log',
    ];
    const snapshot = async () => {
      const out: Record<string, string> = {};
      for (const t of SOURCE_TABLES) {
        const r = (await c.query(`SELECT count(*)::text AS n, md5(COALESCE(string_agg(x::text, '|' ORDER BY x::text), '')) AS h FROM ${t} x`)).rows[0];
        out[t] = `${r.n}:${r.h}`;
      }
      return out;
    };

    beforeAll(async () => {
      savedAuth = (await c.query(`SELECT * FROM br10_authority_config WHERE company_id=$1`, [f.companyId])).rows;
      await c.query(`DELETE FROM br10_authority_config WHERE company_id=$1`, [f.companyId]);
    });
    afterAll(async () => {
      if (!savedAuth) return;
      await c.query(`DELETE FROM br10_authority_config WHERE company_id=$1`, [f.companyId]);
      for (const r of savedAuth) {
        await c.query(
          `INSERT INTO br10_authority_config(company_id,authority_kind,approver_role_code,note,updated_by_id,updated_at)
           VALUES ($1,$2,$3,$4,$5,$6)`,
          [r.company_id, r.authority_kind, r.approver_role_code, r.note, r.updated_by_id, r.updated_at]);
      }
    });

    const bind = async (employee: string, role: string) => {
      const b = ok(await api('post', '/mis/role-bindings', ADM(), { employee_id: employee, role_code: role }));
      expect(b.status).toBe('INACTIVE');
      return ok(await api('post', `/mis/role-bindings/${b.id}/activate`, ADM()));
    };
    const grant = async (employee: string, report: string, action: 'VIEW' | 'EXPORT') =>
      ok(await api('post', '/mis/report-grants', ADM(), { employee_id: employee, report_code: report, action }));
    const standardGrant = async (employee: string, report: string, action: 'VIEW' | 'EXPORT') => {
      const g = await grant(employee, report, action);
      expect(g).toMatchObject({ status: 'INACTIVE', required_approvals: ['STANDARD'] });
      const a = ok(await api('post', `/mis/report-grants/${g.id}/approve`, ADM(), { approval_kind: 'STANDARD' }));
      expect(a.status).toBe('ACTIVE');
      return a;
    };
    const view = (actor: string, report: string, qs = '') => api('get', `/mis/reports/${report}${qs}`, actor);
    /** GET /mis/report-grants/pending-my-approval as `actor` -> { grantId: can_approve_kinds }. */
    const pending = async (actor: string) =>
      Object.fromEntries(ok<any[]>(await api('get', '/mis/report-grants/pending-my-approval', actor)).map((g) => [g.id, g.can_approve_kinds]));
    const download = async (actor: string, report: string, format: string) => {
      const res = await request(BASE).get(`/mis/reports/${report}/export?format=${format}`)
        .set('Authorization', `Bearer ${await tokenFor(actor)}`)
        .buffer(true).parse((r, cb) => { const chunks: Buffer[] = []; r.on('data', (d: Buffer) => chunks.push(d)); r.on('end', () => cb(null, Buffer.concat(chunks))); });
      if (res.status !== 200 && res.status !== 403) {
        throw new Error(`export ${format} -> ${res.status}: ${(res.body as Buffer).toString('utf8').slice(0, 300)}`);
      }
      return res;
    };

    it('bindings: SYSTEM_ADMIN only, start INACTIVE, no self-binding, R_* must map to the existing role_code', async () => {
      fails(await api('post', '/mis/role-bindings', P(), { employee_id: f.purchase, role_code: 'R_PURCHASE_EXEC' }), 403);
      fails(await api('post', '/mis/role-bindings', ADM(), { employee_id: f.engineer, role_code: 'R_SALES_EXEC' }),
        400, /second role system/);
      fails(await api('post', '/mis/role-bindings', ADM(), { employee_id: f.mgmt, role_code: 'R_AUDITOR' }),
        400, /no existing role_code mapping/);
      fails(await api('post', '/mis/role-bindings', ADM(), { employee_id: f.admin, role_code: 'R_TECH_ADMIN' }), 403, /no self-binding/);
      expect(await dbRejects(c,
        `INSERT INTO br10_role_bindings(company_id,employee_id,role_code,status,created_by_id,activated_by_id,activated_at)
         VALUES ($1,$2,'R_PURCHASE_EXEC','ACTIVE',$3,$3,now())`, [f.companyId, f.purchase, f.admin])).toMatch(/starts INACTIVE/);
      const cat = ok(await api('get', '/mis/catalogue', P()));
      expect(cat.roles.find((r: any) => r.role_code === 'R_MGMT_GROUP').maps_to_role_code).toBe('MANAGEMENT');
    });

    it('a report requires an ACTIVE binding AND its ACTIVE grant (ungranted -> 403, denial audited)', async () => {
      const b = ok(await api('post', '/mis/role-bindings', ADM(), { employee_id: f.purchase, role_code: 'R_PURCHASE_EXEC' }));
      fails(await view(P(), 'SERVICE_PIPELINE'), 403, /no ACTIVE BR-10 role binding/);
      s.purchaseBinding = ok(await api('post', `/mis/role-bindings/${b.id}/activate`, ADM())).id;
      fails(await view(P(), 'SERVICE_PIPELINE'), 403, /no ACTIVE VIEW grant/);

      const g = await grant(f.purchase, 'SERVICE_PIPELINE', 'VIEW');
      expect(g.status).toBe('INACTIVE');
      fails(await view(P(), 'SERVICE_PIPELINE'), 403, /no ACTIVE VIEW grant/);
      expect(await dbRejects(c, `UPDATE br10_report_grants SET status='ACTIVE', activated_at=now() WHERE id=$1`, [g.id]))
        .toMatch(/required approvals/);
      fails(await api('post', `/mis/report-grants/${g.id}/approve`, P(), { approval_kind: 'STANDARD' }), 403);
      // Governance read: the STANDARD approval is pending for SYSTEM_ADMIN only (never for the grantee).
      expect((await pending(ADM()))[g.id]).toEqual(['STANDARD']);
      expect((await pending(P()))[g.id]).toBeUndefined();
      ok(await api('post', `/mis/report-grants/${g.id}/approve`, ADM(), { approval_kind: 'STANDARD' }));
      expect((await pending(ADM()))[g.id]).toBeUndefined();

      const r = ok(await view(P(), 'SERVICE_PIPELINE'));
      expect(r.scope.row_scope).toBe('COMPANY');
      expect(r.rows.map((x: any) => x.job_id)).toContain(s.job);
      expect(new Set(r.rows.map((x: any) => x.customer_id)).size).toBeGreaterThan(1); // company-wide
      s.companyPipelineCount = r.rows.length;
      // Supplier cost / margin never appears outside the MARGIN_PROFIT report.
      expect(Object.keys(r.rows[0]).join(',')).not.toMatch(/cost|price|margin|paise/);

      const denied = await c.query(
        `SELECT count(*)::int n FROM br10_report_access_log WHERE employee_id=$1 AND outcome='DENIED' AND report_code='SERVICE_PIPELINE'`,
        [f.purchase]);
      expect(denied.rows[0].n).toBeGreaterThanOrEqual(3);
      expect(await dbRejects(c, `DELETE FROM br10_report_access_log WHERE employee_id=$1`, [f.purchase])).toMatch(/append_only/);
    });

    it('governance reads: bindings / grants / employees lists carry names (SYSTEM_ADMIN only); companies for anyone', async () => {
      for (const path of ['/mis/role-bindings', '/mis/employees', '/mis/report-grants']) fails(await api('get', path, P()), 403);

      const bindings = ok<any[]>(await api('get', '/mis/role-bindings', ADM()));
      const b = bindings.find((x) => x.id === s.purchaseBinding);
      expect(b).toMatchObject({ employee_id: f.purchase, role_code: 'R_PURCHASE_EXEC', status: 'ACTIVE', employee_role_code: 'PURCHASE', employee_is_active: true });
      expect(b.employee_name).toBeTruthy();
      expect(b.created_by_name).toBeTruthy();
      expect(b.activated_by_name).toBeTruthy();
      expect(b.revoked_by_name).toBeNull();
      expect(bindings.every((x) => x.company_id === f.companyId)).toBe(true);

      const emps = ok<any[]>(await api('get', '/mis/employees', ADM()));
      expect(emps.find((e) => e.id === f.purchase)).toMatchObject({ role_code: 'PURCHASE', bindable_role_codes: ['R_PURCHASE_EXEC'] });
      expect(emps.find((e) => e.id === f.mgmt).bindable_role_codes).toEqual(['R_MGMT_COMPANY', 'R_MGMT_GROUP']);

      const grants = ok<any[]>(await api('get', '/mis/report-grants', ADM()));
      const g = grants.find((x) => x.employee_id === f.purchase && x.report_code === 'SERVICE_PIPELINE' && x.action === 'VIEW' && x.status === 'ACTIVE');
      expect(g).toMatchObject({ data_class: 'OPERATIONS', target_company_id: f.companyId });
      expect(g.employee_name).toBeTruthy();
      expect(g.target_company_code).toMatch(/^[A-Z]{3}$/);
      expect(g.approvals).toEqual([expect.objectContaining({ approval_kind: 'STANDARD', approved_by_id: f.admin })]);

      const cos = ok<any[]>(await api('get', '/mis/companies', P()));
      expect(cos.find((x) => x.id === f.companyId)?.entity_code).toMatch(/^[A-Z]{3}$/);
    });

    it('VIEW grant is not EXPORT; exports (csv/xlsx/pdf) need their own grant, are masked and audited', async () => {
      const csvDenied = await download(P(), 'SERVICE_PIPELINE', 'csv');
      expect(csvDenied.status).toBe(403);
      await standardGrant(f.purchase, 'SERVICE_PIPELINE', 'EXPORT');

      const csv = await download(P(), 'SERVICE_PIPELINE', 'csv');
      expect(csv.status).toBe(200);
      expect(csv.headers['content-type']).toMatch(/text\/csv/);
      expect(csv.headers['content-disposition']).toMatch(/attachment; filename="service_pipeline_/);
      const text = (csv.body as Buffer).toString('utf8');
      const customerName = `IT Customer ${RUN}`;
      expect(text).toMatch(/job_number/);
      expect(text).not.toContain(customerName);          // masked on export...
      // ...and (migration 021) on screen too, until an explicit PII_CUSTOMER grant -- see the PII test below
      expect(ok(await view(P(), 'SERVICE_PIPELINE')).rows.some((x: any) => x.customer_name === customerName)).toBe(false);

      const xlsx = await download(P(), 'SERVICE_PIPELINE', 'xlsx');
      expect(xlsx.status).toBe(200);
      expect((xlsx.body as Buffer).subarray(0, 2).toString()).toBe('PK');
      const pdf = await download(P(), 'SERVICE_PIPELINE', 'pdf');
      expect(pdf.status).toBe(200);
      expect((pdf.body as Buffer).subarray(0, 4).toString()).toBe('%PDF');

      const log = (await c.query(
        `SELECT export_format, filter_checksum, row_scope FROM br10_report_access_log
          WHERE employee_id=$1 AND action='EXPORT' AND outcome='ALLOWED' ORDER BY id`, [f.purchase])).rows;
      expect(log.map((l) => l.export_format)).toEqual(['csv', 'xlsx', 'pdf']);
      expect(log[0].filter_checksum).toMatch(/^[0-9a-f]{64}$/);
    });

    it('PII_CUSTOMER: customer name masked ON SCREEN unless an explicit named PII grant; VIEW != EXPORT; revocation is immediate', async () => {
      const customerName = `IT Customer ${RUN}`;
      const masked = ok(await view(P(), 'SERVICE_PIPELINE'));
      expect(masked.scope.pii_unmasked).toBe(false);
      const mine = masked.rows.filter((x: any) => x.customer_id === f.customerId);
      expect(mine.length).toBeGreaterThan(0);
      expect(mine.every((x: any) => x.customer_name !== customerName && /^IT\*+$/.test(x.customer_name))).toBe(true);

      fails(await view(P(), 'PII_CUSTOMER'), 400, /entitlement/);                      // not a runnable report
      fails(await api('post', '/mis/report-grants', ADM(), { employee_id: f.stores, report_code: 'PII_CUSTOMER', action: 'VIEW' }),
        400, /ACTIVE BR-10 role binding/);                                              // no binding -> no PII grant
      fails(await api('post', '/mis/report-grants', P(), { employee_id: f.purchase, report_code: 'PII_CUSTOMER', action: 'VIEW' }), 403);

      const pii = await standardGrant(f.purchase, 'PII_CUSTOMER', 'VIEW');            // starts INACTIVE, admin approval
      const open = ok(await view(P(), 'SERVICE_PIPELINE'));
      expect(open.scope.pii_unmasked).toBe(true);
      expect(open.rows.some((x: any) => x.customer_name === customerName)).toBe(true);
      const csv = await download(P(), 'SERVICE_PIPELINE', 'csv');                      // a VIEW PII grant does not unmask exports
      expect((csv.body as Buffer).toString('utf8')).not.toContain(customerName);

      ok(await api('post', `/mis/report-grants/${pii.id}/revoke`, ADM()));
      expect(ok(await view(P(), 'SERVICE_PIPELINE')).rows.some((x: any) => x.customer_name === customerName)).toBe(false);
      expect(await dbRejects(c, `UPDATE br10_report_grants SET status='ACTIVE', revoked_at=NULL, revoked_by_id=NULL WHERE id=$1`, [pii.id]))
        .toMatch(/revoked grant stays revoked/);
    });

    it('engineer sees ONLY own assigned jobs, without customer fields; cannot be granted other classes', async () => {
      await bind(f.engineer, 'R_SERVICE_ENG');
      await standardGrant(f.engineer, 'SERVICE_PIPELINE', 'VIEW');
      const r = ok(await view(E(), 'SERVICE_PIPELINE'));
      expect(r.scope.row_scope).toBe('JOBS');
      expect(r.rows.length).toBeGreaterThan(0);
      expect(r.rows.every((x: any) => x.engineer_id === f.engineer)).toBe(true);
      expect(r.rows.map((x: any) => x.job_id)).toEqual(expect.arrayContaining([s.rep1, s.rep2]));
      expect(r.rows.every((x: any) => x.customer_name === null && x.customer_id === null)).toBe(true);
      expect(r.rows.length).toBeLessThan(s.companyPipelineCount);
      // Matrix: engineers have no PROCUREMENT / RECEIVABLES rights -> a grant cannot even be created.
      fails(await api('post', '/mis/report-grants', ADM(), { employee_id: f.engineer, report_code: 'PROCUREMENT_SUMMARY', action: 'VIEW' }),
        400, /no ACTIVE role binding/);
      fails(await api('post', '/mis/report-grants', ADM(), { employee_id: f.engineer, report_code: 'RECEIVABLES_AGING', action: 'VIEW' }),
        400, /no ACTIVE role binding/);
      // Another company is never implied.
      const zzb = await otherCompany(c);
      fails(await view(E(), 'SERVICE_PIPELINE', `?companies=${f.companyId},${zzb}`), 403, /another company/);
    });

    it('sales sees ONLY explicitly assigned customers; receivable status carries no amounts; no margin', async () => {
      await bind(f.sales, 'R_SALES_EXEC');
      await standardGrant(f.sales, 'SERVICE_PIPELINE', 'VIEW');
      await standardGrant(f.sales, 'RECEIVABLE_STATUS', 'VIEW');
      const none = ok(await view(f.sales, 'SERVICE_PIPELINE'));
      expect(none.scope.row_scope).toBe('CUSTOMERS');
      expect(none.rows).toHaveLength(0); // no ACTIVE assignment yet

      const a = ok(await api('post', '/mis/sales-assignments', ADM(), { employee_id: f.sales, customer_id: f.customerId }));
      expect(a.status).toBe('INACTIVE');
      expect(ok(await view(f.sales, 'SERVICE_PIPELINE')).rows).toHaveLength(0);
      ok(await api('post', `/mis/sales-assignments/${a.id}/activate`, ADM()));

      const r = ok(await view(f.sales, 'SERVICE_PIPELINE'));
      expect(r.rows.length).toBeGreaterThan(0);
      expect(r.rows.every((x: any) => x.customer_id === f.customerId)).toBe(true);
      const st = ok(await view(f.sales, 'RECEIVABLE_STATUS'));
      expect(st.rows.map((x: any) => x.invoice_number)).toEqual(expect.arrayContaining([s.invoice.invoice_number, s.inv2.invoice_number]));
      for (const row of st.rows) expect(Object.keys(row).join(',')).not.toMatch(/paise|amount|total|bank/);
      fails(await view(f.sales, 'RECEIVABLES_AGING'), 403);
      fails(await api('post', '/mis/report-grants', ADM(), { employee_id: f.sales, report_code: 'JOB_PROFITABILITY', action: 'VIEW' }),
        400, /no ACTIVE role binding/);
      // my-access shows the caller's own binding / grants / assignment; revoking the assignment empties the scope at once
      const mine = ok(await api('get', '/mis/my-access', f.sales));
      expect(mine.sales_customer_assignments.map((x: any) => x.id)).toContain(a.id);
      expect(mine.grants.length).toBeGreaterThan(0);
      fails(await api('post', `/mis/sales-assignments/${a.id}/revoke`, f.sales), 403);
      ok(await api('post', `/mis/sales-assignments/${a.id}/revoke`, ADM()));
      expect(ok(await view(f.sales, 'SERVICE_PIPELINE')).rows).toHaveLength(0);
      expect(ok(await api('get', '/mis/my-access', f.sales)).sales_customer_assignments.find((x: any) => x.id === a.id).status).toBe('REVOKED');
    });

    it('margin/profit needs an explicit named FINANCIAL grant: role alone, admin, or Purchase is not enough', async () => {
      await bind(f.finance, 'R_FINANCE_EXEC');
      fails(await view(f.finance, 'JOB_PROFITABILITY'), 403, /no ACTIVE VIEW grant/);
      const g = await grant(f.finance, 'JOB_PROFITABILITY', 'VIEW');
      expect(g.required_approvals).toEqual(['FINANCIAL']);
      fails(await api('post', `/mis/report-grants/${g.id}/approve`, ADM(), { approval_kind: 'STANDARD' }), 400, /does not need a STANDARD/);
      fails(await api('post', `/mis/report-grants/${g.id}/approve`, f.mgmt, { approval_kind: 'FINANCIAL' }), 400, /CLIENT-UNCONFIRMED/);
      expect((await pending(f.mgmt))[g.id]).toBeUndefined();   // no authoriser configured -> nobody can approve
      expect((await pending(ADM()))[g.id]).toBeUndefined();

      // Test-only authoriser assignment (restored in afterAll) -- NOT a decision about who authorises.
      ok(await api('put', '/mis/authorities', ADM(), { authority_kind: 'FINANCIAL_GRANT', approver_role_code: 'MANAGEMENT' }));
      fails(await api('post', `/mis/report-grants/${g.id}/approve`, ADM(), { approval_kind: 'FINANCIAL' }), 403, /authoriser role/);
      expect((await pending(f.mgmt))[g.id]).toEqual(['FINANCIAL']);  // the configured authoriser's queue
      expect((await pending(ADM()))[g.id]).toBeUndefined();          // T08: never the technical admin
      expect((await pending(f.finance))[g.id]).toBeUndefined();      // never the grantee
      expect(ok(await api('post', `/mis/report-grants/${g.id}/approve`, f.mgmt, { approval_kind: 'FINANCIAL' })).status).toBe('ACTIVE');
      expect((await pending(f.mgmt))[g.id]).toBeUndefined();

      const r = ok(await view(f.finance, 'JOB_PROFITABILITY'));
      expect(r.summary.kpi_status).toBe('UNVERIFIED');
      expect(r.formulas.provisional_margin_paise).toMatch(/supplier PO cost/);
      const row = r.rows.find((x: any) => x.job_id === s.job);
      expect(Number(row.supplier_po_cost)).toBeCloseTo(1234.5, 2); // 10 x 123.45 (BR-06 PO)
      expect(row.invoiced_taxable_paise).toBeNull();               // both invoices cancelled ...
      expect(row.provisional_margin_paise).toBeNull();             // ... so no margin -- never a silent zero

      // Purchase holds PO authority but no finance grant (T06).
      fails(await view(P(), 'JOB_PROFITABILITY'), 403);
      // T08: even if configured, SYSTEM_ADMIN can never authorise financial access (DB; rolled back).
      await c.query('BEGIN');
      try {
        await c.query(`UPDATE br10_authority_config SET approver_role_code='SYSTEM_ADMIN' WHERE company_id=$1 AND authority_kind='FINANCIAL_GRANT'`, [f.companyId]);
        const g2 = (await c.query(
          `INSERT INTO br10_report_grants(company_id,employee_id,report_code,action,target_company_id,created_by_id)
           VALUES ($1,$2,'JOB_PROFITABILITY','EXPORT',$1,$3) RETURNING id`, [f.companyId, f.finance, f.admin])).rows[0].id;
        await expect(c.query(
          `INSERT INTO br10_grant_approvals(grant_id,approval_kind,approver_company_id,approved_by_id,approver_role_code)
           VALUES ($1,'FINANCIAL',$2,$3,'')`, [g2, f.companyId, f.admin])).rejects.toThrow(/cannot authorise financial/);
      } finally {
        await c.query('ROLLBACK');
      }
    });

    it('BR-10 writes NOTHING to source tables (counts + checksums unchanged across every report and export)', async () => {
      await standardGrant(f.purchase, 'PROCUREMENT_SUMMARY', 'VIEW');
      await standardGrant(f.purchase, 'INVENTORY_POSITION', 'VIEW');
      await standardGrant(f.purchase, 'QUALITY_WARRANTY', 'VIEW');
      await standardGrant(f.purchase, 'SLA_MONITOR', 'VIEW');
      await standardGrant(f.engineer, 'ENGINEER_PERFORMANCE', 'VIEW');
      const logBefore = (await c.query(`SELECT count(*)::int n FROM br10_report_access_log`)).rows[0].n;
      const before = await snapshot();

      const runs: [string, string][] = [
        [P(), 'SERVICE_PIPELINE'], [P(), 'PROCUREMENT_SUMMARY'], [P(), 'INVENTORY_POSITION'], [P(), 'QUALITY_WARRANTY'],
        [P(), 'SLA_MONITOR'], [E(), 'SERVICE_PIPELINE'], [E(), 'ENGINEER_PERFORMANCE'], [f.sales, 'SERVICE_PIPELINE'],
        [f.sales, 'RECEIVABLE_STATUS'], [f.finance, 'JOB_PROFITABILITY'],
      ];
      for (const [actor, code] of runs) {
        const r = ok(await view(actor, code));
        expect(r.report_code).toBe(code);
      }
      for (const fmt of ['csv', 'xlsx', 'pdf']) expect((await download(P(), 'SERVICE_PIPELINE', fmt)).status).toBe(200);
      fails(await view(P(), 'RECEIVABLES_AGING'), 403); // denials don't write source data either

      expect(await snapshot()).toEqual(before);
      // The only rows written were BR-10's own access-log entries.
      expect((await c.query(`SELECT count(*)::int n FROM br10_report_access_log`)).rows[0].n).toBe(logBefore + runs.length + 3 + 1);

      const proc = ok(await view(P(), 'PROCUREMENT_SUMMARY'));
      expect(proc.summary.supplier_performance).toBeNull();
      expect(proc.readiness.find((x: any) => x.item.startsWith('Supplier performance')).status).toBe('SUPPLIER_MASTER_PENDING');
      expect(Object.keys(proc.rows[0] ?? {}).join(',')).not.toMatch(/price|cost|value/);
    }, 300_000); // full-content checksums of ~30 staging tables are slow

    it('revoking a binding takes effect on the very next call (no cached entitlement)', async () => {
      ok(await view(P(), 'SERVICE_PIPELINE'));
      ok(await api('post', `/mis/role-bindings/${s.purchaseBinding}/revoke`, ADM()));
      fails(await view(P(), 'SERVICE_PIPELINE'), 403, /no ACTIVE BR-10 role binding/);
    });
  });
});
