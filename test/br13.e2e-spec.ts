import { Client } from 'pg';
import {
  api, balances, createItem, db, dbRejects, employeeIn, Fixtures, fails, idem, ok, otherCompany, RUN, setupFixtures, tokenFor,
} from './helpers';

/**
 * BR-13 supplier returns & AP recovery through the live API (migration 032) + its BR-06 return source / replacement GRN
 * and the separate BR-08 supplier-AP adapter. Tests run in order and share state `s`.
 *
 * Fixture (real BR-11 -> BR-06 path): SO line of 12 -> sourcing 10 from supplier S1 (PO A, Rs 800/unit) + 2 from S2 (PO B)
 * -> PO A released + acknowledged -> GRN 8 of 10 -> post accepted 4 (MAIN), rejected 2 (QUARANTINE), 2 never stocked.
 * Case A lines: L1 MAIN_STORE 2 (WARRANTY_DEFECT), L2 QUARANTINE 2, L3 UNPOSTED 2 (EXCESS), L4 NOT_RECEIVED 2 (shortage).
 *
 * CLIENT-UNCONFIRMED config (supplier-return authority, AP officer, canonical Supplier Master, write-off authority) is
 * set TEMPORARILY by this suite and restored afterwards -- test values, not decisions.
 */
const pastIso = () => new Date(Date.now() - 5000).toISOString();
const DP = [{ file_uri: 's3://it/r13-defect.jpg', file_name: 'defect.jpg' }];   // mandatory defect photo per physical line (29 Dec 2026)
const RATE = 800; // rupees per unit on the PO (no tax on PO lines)
const LINE2 = Math.round(2 * RATE * 100 * 755200 / 640000); // 2 units at the invoice tax ratio = 188800 paise

describe('BR-13 supplier returns & AP recovery (register -> authorise -> outward -> ack -> remedy -> AP -> close)', () => {
  let c: Client;
  let f: Fixtures;
  const s: Record<string, any> = {};
  const saved: Record<string, any[]> = {};
  const P = () => f.purchase;
  const P2 = () => f.purchase2;
  const F = () => f.finance;
  const setCfg = (cols: Record<string, unknown>) => c.query(
    `INSERT INTO company_policy_config(company_id, ${Object.keys(cols).join(',')}) VALUES ($1, ${Object.keys(cols).map((_, i) => `$${i + 2}`).join(',')})
     ON CONFLICT (company_id) DO UPDATE SET ${Object.keys(cols).map((k) => `${k}=EXCLUDED.${k}`).join(',')}`,
    [f.companyId, ...Object.values(cols)]);
  const get = async (id = s.caseA.id, who = P()) => ok(await api('get', `/supplier-returns/${id}`, who));
  const lineOf = (cs: any, no: number) => cs.lines.find((l: any) => l.line_no === no);
  /** GET /next-step/SUPPLIER_RETURN/:id (§4z); `keys` = primary + also action keys. */
  const ns = async (id = s.caseA.id, who = P()) => ok(await api('get', `/next-step/SUPPLIER_RETURN/${id}`, who));
  const keys = (n: any) => [n.primary?.key, ...n.also.map((x: any) => x.key)].filter(Boolean);
  const today = async () => (await c.query(`SELECT to_char(br08_local_today($1),'YYYY-MM-DD') AS d`, [f.companyId])).rows[0].d;

  beforeAll(async () => {
    c = await db();
    f = await setupFixtures(c);
    s.item = await createItem(f.purchase, true, 'vendor-return');
    s.itemCode = (await c.query(`SELECT item_code FROM fdn_item_master WHERE id=$1`, [s.item])).rows[0].item_code;
    s.companyB = await otherCompany(c);
    s.bPurchase = await employeeIn(c, s.companyB, 'PUR', 'PURCHASE', 'R13');
    s.jobsBefore = (await c.query(`SELECT count(*)::int AS n FROM service_jobs WHERE company_id=$1`, [f.companyId])).rows[0].n;
    s.s1 = (await c.query(`INSERT INTO fdn_suppliers(supplier_code,legal_name,status) VALUES ($1,$2,'ACTIVE') RETURNING id`,
      [`IT1${RUN}`.slice(0, 20), `IT Supplier One ${RUN}`])).rows[0].id;
    s.s2 = (await c.query(`INSERT INTO fdn_suppliers(supplier_code,legal_name,status) VALUES ($1,$2,'ACTIVE') RETURNING id`,
      [`IT2${RUN}`.slice(0, 20), `IT Supplier Two ${RUN}`])).rows[0].id;

    saved.br11 = (await c.query(`SELECT * FROM br11_company_policies WHERE company_id=$1`, [f.companyId])).rows;
    saved.cfg = (await c.query(`SELECT * FROM company_policy_config WHERE company_id=$1`, [f.companyId])).rows;
    await c.query(`DELETE FROM br11_company_policies WHERE company_id=$1`, [f.companyId]);
    await c.query(`INSERT INTO br11_company_policies(company_id,invoice_trigger,requires_full_payment_for_closure,advance_policy,note,updated_by_id)
                   VALUES ($1,'DELIVERY',false,'NONE','IT br13',$2)`, [f.companyId, f.admin]);
    await c.query(`DELETE FROM company_policy_config WHERE company_id=$1`, [f.companyId]);
    await c.query(`INSERT INTO company_policy_config(company_id) VALUES ($1)`, [f.companyId]); // every BR-13 gate unset

    // ---- BR-11 sales order of 12 -> two SALES_ORDER POs (S1: 10, S2: 2) through the real API
    const S = f.sales;
    const validity = (await c.query(`SELECT to_char(br08_local_today($1)+30,'YYYY-MM-DD') AS d`, [f.companyId])).rows[0].d;
    const enq = ok(await api('post', '/sales-enquiries', S, {
      customer_id: f.customerId, enquiry_channel: 'EMAIL', enquiry_details: 'Need 12 x relays', source_evidence_uri: `s3://it/r13-enq-${RUN}.eml`,
      lines: [{ product_description: 'Relay', item_id: s.item, requested_qty: 12, uom: 'NOS', desired_condition: 'NEW' }],
    }));
    const q = ok(await api('post', '/sales-quotes', P(), {
      enquiry_id: enq.id, validity_until: validity, payment_terms: '30 days', delivery_terms: 'Ex-works', warranty_terms: '3 months',
      tax_terms: 'GST extra',
    }));
    const rev = q.revisions[0];
    const qline = ok(await api('post', `/sales-quote-revisions/${rev.id}/lines`, P(), {
      item_id: s.item, product_condition: 'NEW', qty: 12, unit_price_paise: 100000, list_unit_price_paise: 110000,
      manufacturer: 'IT Mfr', part_number: 'RLY-R13',
    }));
    ok(await api('post', `/sales-quote-revisions/${rev.id}/issue`, P()));
    ok(await api('post', `/sales-quote-revisions/${rev.id}/dispatch`, S, { channel: 'EMAIL', recipient: 'buyer@it.example' }));
    ok(await api('post', `/sales-quote-revisions/${rev.id}/responses`, S, { response_kind: 'ACCEPTED' }));
    const so = ok(await api('post', '/sales-orders', S, {
      quote_revision_id: rev.id, customer_order_reference: `PO-R13-${RUN}`, lines: [{ quote_line_id: qline.id, accepted_qty: 12 }] }));
    const sol = so.lines[0].sales_order_line_id;
    const ev = ok(await api('post', `/sales-orders/${so.id}/authorisations`, S, {
      source_kind: 'CUSTOMER_PO', source_reference: `PO-R13-${RUN}`, received_at: pastIso(), evidence_uri: `s3://it/r13-po-${RUN}.pdf` }));
    ok(await api('post', `/sales-orders/${so.id}/verify`, P(), { authorisation_event_id: ev.id }));
    const src = (qty: number, supplier: string, name: string) => api('post', `/sales-order-lines/${sol}/sourcing-authorisations`, P(), {
      quantity: qty, supplier_id: supplier, supplier_name: name, supplier_unit_price: RATE, supplier_offer_evidence_uri: 's3://it/offer.pdf',
      comparison_evidence_uri: 's3://it/cmp.xlsx', selected_rank: 1 });
    const a1 = ok(await src(10, s.s1, `IT Supplier One ${RUN}`));
    const a2 = ok(await src(2, s.s2, `IT Supplier Two ${RUN}`));
    s.poA = ok(await api('post', `/sales-orders/${so.id}/purchase-orders`, P(), { sourcing_authorisation_ids: [a1.id] }));
    s.poB = ok(await api('post', `/sales-orders/${so.id}/purchase-orders`, P(), { sourcing_authorisation_ids: [a2.id] }));
    for (const po of [s.poA, s.poB]) ok(await api('post', `/purchase-orders/${po.id}/release`, P()));
    ok(await api('post', `/purchase-orders/${s.poA.id}/acknowledge`, P(), { supplier_reference: `ACK-R13-${RUN}` }));
    const grn = ok(await api('post', `/purchase-orders/${s.poA.id}/grns`, f.stores, { lines: [{ po_line_id: s.poA.lines[0].id, received_quantity: 8 }] }));
    s.grn = grn;
    s.grnLine = grn.lines[0].id;
    ok(await api('post', `/grn-lines/${s.grnLine}/media`, f.stores, { file_uri: `s3://it/r13-grn-${RUN}.jpg`, file_name: 'grn.jpg' }));
    ok(await api('post', `/grn-lines/${s.grnLine}/post`, f.stores, { accepted_quantity: 4, rejected_quantity: 2, held_quantity: 0 }));
  }, 240_000);

  afterAll(async () => {
    try {
      if (s.itHold) await c.query(`SELECT fdn_release_reservation($1)`, [s.itHold]);
      if (saved.br11) await c.query(`DELETE FROM br11_company_policies WHERE company_id=$1`, [f.companyId]); // not saved = never wipe
      for (const r of saved.br11 ?? []) {
        await c.query(
          `INSERT INTO br11_company_policies(company_id,invoice_trigger,requires_full_payment_for_closure,note,updated_by_id,updated_at,advance_policy)
           VALUES ($1,$2,$3,$4,$5,$6,$7)`,
          [r.company_id, r.invoice_trigger, r.requires_full_payment_for_closure, r.note, r.updated_by_id, r.updated_at, r.advance_policy ?? null]);
      }
      if (saved.cfg) await c.query(`DELETE FROM company_policy_config WHERE company_id=$1`, [f.companyId]);
      for (const r of saved.cfg ?? []) {
        const cols = Object.keys(r);
        await c.query(`INSERT INTO company_policy_config(${cols.join(',')}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(',')})`,
          cols.map((k) => r[k]));
      }
    } finally { await c?.end(); }
  });

  // ============================================================== 13A

  describe('13A request + authorisation', () => {
    it('fixture: GRN posted 4 MAIN + 2 QUARANTINE, 2 received but never stocked', async () => {
      expect(await balances(f.companyId, s.item, P())).toMatchObject({ main: 4, quarantine: 2, allocatable: 4 });
    });

    it('N16: only an ACTIVE Purchase employee registers (Sales 403; deactivated Purchase refused)', async () => {
      const body = { po_id: s.poA.id, grn_id: s.grn.id, problem_description: 'x',
        lines: [{ grn_line_id: s.grnLine, source_location: 'MAIN_STORE', qty: 1, reason_code: 'OTHER', narrative: 'x', defect_photos: DP }] };
      fails(await api('post', '/supplier-returns', f.sales, body), 403);
      const inactive = await employeeIn(c, f.companyId, 'PUR', 'PURCHASE', 'R13X');
      await tokenFor(inactive); // logged in while active
      await c.query(`UPDATE employees SET is_active=false WHERE id=$1`, [inactive]);
      const r = await api('post', '/supplier-returns', inactive, body);
      expect([401, 403]).toContain(r.status);
      expect((await c.query(`SELECT count(*)::int AS n FROM br13_cases WHERE registered_by_id=$1`, [inactive])).rows[0].n).toBe(0);
    });

    it('N1 / N18: wrong company (404) and a GRN of another PO / supplier (400)', async () => {
      const line = { grn_line_id: s.grnLine, source_location: 'MAIN_STORE', qty: 1, reason_code: 'OTHER', narrative: 'x', defect_photos: DP };
      fails(await api('post', '/supplier-returns', s.bPurchase, { po_id: s.poA.id, grn_id: s.grn.id, problem_description: 'x', lines: [line] }), 404);
      fails(await api('post', '/supplier-returns', P(), { po_id: s.poB.id, grn_id: s.grn.id, problem_description: 'x', lines: [line] }), 400,
        /another purchase order \/ supplier/);
      fails(await api('post', '/supplier-returns', P(), { po_id: s.poA.id, grn_id: s.grn.id, problem_description: 'x',
        lines: [{ ...line, source_location: 'NOT_RECEIVED' }] }), 400, /SHORTAGE_CORRECTION/);
    });

    it('registers case A on the snapshot (no number yet); hard BR-06 limits refuse over-returns per source', async () => {
      const base = { po_id: s.poA.id, grn_id: s.grn.id, problem_description: 'Mixed problems on GRN' };
      const L = (loc: string, qty: number, reason: string) => ({ grn_line_id: s.grnLine, source_location: loc, qty, reason_code: reason, narrative: `${reason} ${loc}`,
        ...(loc !== 'NOT_RECEIVED' ? { defect_photos: [{ file_uri: `s3://it/r13-defect-${loc}-${RUN}.jpg`, file_name: `${loc}.jpg` }] } : {}) });
      // mandatory upfront (29 Dec 2026): a physical line needs its defect photo at registration (authorisation refuses one without);
      // a shortage line (nothing ships) does not
      const { defect_photos: _dp, ...noPhoto } = L('MAIN_STORE', 1, 'WRONG_ITEM');
      fails(await api('post', '/supplier-returns', P(), { ...base, lines: [noPhoto] }), 400, /Line 1: Defect photos is required|defect photo/);
      fails(await api('post', '/supplier-returns', P(), { ...base, lines: [{ ...noPhoto, defect_photos: [] }] }), 400,
        /Add at least one defect photo for each line being sent back/);
      fails(await api('post', '/supplier-returns', P(), { ...base, lines: [L('MAIN_STORE', 5, 'WRONG_ITEM')] }), 400, /exceeds the eligible 4/);
      fails(await api('post', '/supplier-returns', P(), { ...base, lines: [L('QUARANTINE', 3, 'DAMAGED')] }), 400, /exceeds the eligible 2/);
      fails(await api('post', '/supplier-returns', P(), { ...base, lines: [L('UNPOSTED', 3, 'EXCESS')] }), 400, /exceeds the eligible 2/);
      fails(await api('post', '/supplier-returns', P(), { ...base, lines: [L('NOT_RECEIVED', 3, 'SHORTAGE_CORRECTION')] }), 400, /exceeds the eligible 2/);
      s.caseA = ok(await api('post', '/supplier-returns', P(), { ...base, lines: [
        L('MAIN_STORE', 2, 'WARRANTY_DEFECT'), L('QUARANTINE', 2, 'FAILED_INSPECTION'), L('UNPOSTED', 2, 'EXCESS'),
        L('NOT_RECEIVED', 2, 'SHORTAGE_CORRECTION')] }));
      expect(s.caseA).toMatchObject({ status: 'REGISTERED', case_number: null, supplier_id: s.s1, supplier_name_snapshot: `IT Supplier One ${RUN}` });
      expect(s.caseA.lines.map((l: any) => [l.line_no, l.source_location, l.qty, l.status])).toEqual([
        [1, 'MAIN_STORE', '2', 'REQUESTED'], [2, 'QUARANTINE', '2', 'REQUESTED'], [3, 'UNPOSTED', '2', 'REQUESTED'], [4, 'NOT_RECEIVED', '2', 'REQUESTED']]);
      // the BR-06 return is the source identity
      const src = (await c.query(`SELECT r.status, r.po_id FROM br06_supplier_returns r JOIN br13_cases c ON c.br06_supplier_return_id=r.id WHERE c.id=$1`, [s.caseA.id])).rows[0];
      expect(src).toEqual({ status: 'REQUESTED', po_id: s.poA.id });
      s.L = (no: number) => lineOf(s.caseA, no);
      // the photos were saved with the registration (one DEFECT_PHOTO per physical line, none on the shortage line)
      const photos = (await c.query(`SELECT cl.id, count(e.id)::int AS n FROM br13_case_lines cl
          LEFT JOIN br13_evidence e ON e.case_line_id = cl.id AND e.evidence_kind = 'DEFECT_PHOTO' WHERE cl.case_id = $1 GROUP BY cl.id`, [s.caseA.id])).rows;
      expect(Object.fromEntries(photos.map((r: any) => [r.id, r.n]))).toEqual({ [s.L(1).id]: 1, [s.L(2).id]: 1, [s.L(3).id]: 1, [s.L(4).id]: 0 });
    });

    it('N2: eligibility subtracts earlier returns and the ledger (reserved / issued stock) -> ON_HOLD', async () => {
      s.itHold = (await c.query(`SELECT fdn_reserve($1,$2,3,'IT_BR13_HOLD',NULL,$3,$4,NULL) AS id`,
        [f.companyId, s.item, `it-r13-hold-${RUN}`, P()])).rows[0].id; // allocatable 4 -> 1
      const base = { po_id: s.poA.id, grn_id: s.grn.id, problem_description: 'Second claim' };
      fails(await api('post', '/supplier-returns', P(), { ...base,
        lines: [{ grn_line_id: s.grnLine, source_location: 'MAIN_STORE', qty: 3, reason_code: 'WRONG_ITEM', narrative: 'x', defect_photos: DP }] }), 400,
      /exceeds the eligible 2/); // 4 accepted - 2 already on case A
      s.caseB = ok(await api('post', '/supplier-returns', P(), { ...base,
        lines: [{ grn_line_id: s.grnLine, source_location: 'MAIN_STORE', qty: 2, reason_code: 'WRONG_ITEM', narrative: 'x', defect_photos: DP }] }));
      expect(s.caseB.status).toBe('ON_HOLD');
      expect(s.caseB.hold_reason).toMatch(/MAIN_STORE allocatable 1 < 2/);
    });

    it('authorisation gates: defect photos, engineer opinion (WARRANTY_DEFECT), configured role, maker-checker (N15)', async () => {
      const id = s.caseA.id;
      const decide = (who: string) => api('post', `/supplier-returns/${id}/decision`, who, { decision: 'APPROVED', reason: 'claim valid' });
      fails(await decide(P2()), 400, /CLIENT-UNCONFIRMED -- no supplier return authorisation/);
      expect((await ns(id, P2())).primary).toMatchObject({ key: 'DECIDE_SUPPLIER_RETURN', viewer_can_act: false, blocker: { fix_role: 'SYSTEM_ADMIN' } });
      await setCfg({ supplier_return_authority_role: 'FINANCE' });
      fails(await decide(P2()), 403, /requires the configured role FINANCE/);
      await setCfg({ supplier_return_authority_role: 'PURCHASE' });
      fails(await decide(P()), 403, /maker-checker/);
      // the defect photos came with the registration, so "no defect photo" never reaches the authority
      expect(JSON.stringify(await ns(id, P2()))).not.toMatch(/ADD_DEFECT_PHOTO/);
      fails(await api('post', `/supplier-returns/${id}/evidence`, P(), { evidence_kind: 'DEFECT_PHOTO', file_uri: 's3://x.jpg' }), 400);
      fails(await decide(P2()), 400, /WARRANTY_DEFECT\) needs an engineer opinion/);
      // ... then the engineer opinion (the engineer fixes it from the returns worklist)
      expect((await ns(id, P2())).primary.blocker).toMatchObject({ fix_role: 'ENGINEER', fix_href: '/jobs/returns' });
      fails(await api('post', `/supplier-return-lines/${s.L(1).id}/engineer-opinion`, P(), { opinion: 'SUPPLIER_DEFECT', notes: 'x' }), 403);
      // engineer worklist: the WARRANTY_DEFECT line waits for an opinion (other reasons never appear)
      const work = ok(await api('get', `/engineer/returns?kind=BR13_OPINION&search=${encodeURIComponent(`IT Supplier One ${RUN}`)}`, f.engineer));
      expect(work.rows.map((r: any) => r.target_id)).toEqual([s.L(1).id]);
      expect(work.rows[0]).toMatchObject({ kind: 'BR13_OPINION', case_id: id, case_status: 'REGISTERED', detail: 'WARRANTY_DEFECT', photos: 1, qty: '2' });
      ok(await api('post', `/supplier-return-lines/${s.L(1).id}/engineer-opinion`, f.engineer,
        { opinion: 'SUPPLIER_DEFECT', notes: 'Coil open circuit on arrival' }));
      expect(ok(await api('get', `/engineer/returns?kind=BR13_OPINION&search=${encodeURIComponent(`IT Supplier One ${RUN}`)}`, f.engineer)).total).toBe(0);
      // ledger shortfall (IT reservation) at authorisation: AUTO_HOLD, no error, no number
      const held = ok(await decide(P2()));
      expect(held).toMatchObject({ status: 'ON_HOLD', case_number: null });
      expect(held.authorisation_events.map((e: any) => e.decision)).toEqual(['AUTO_HOLD']);
      expect((await ns(id, P2())).primary).toMatchObject({ key: 'DECIDE_SUPPLIER_RETURN', title: 'Decide the held supplier return', viewer_can_act: true });
      expect((await ns(id, P())).primary.viewer_can_act).toBe(false); // maker-checker: the registrant waits
      // release the hold + cancel case B -> approval succeeds, SRN number, MAIN stock reserved
      await c.query(`SELECT fdn_release_reservation($1)`, [s.itHold]); s.itHold = null;
      ok(await api('post', `/supplier-returns/${s.caseB.id}/cancel`, P(), { reason: 'duplicate claim' }));
      s.caseA = ok(await decide(P2()));
      expect(s.caseA.status).toBe('AUTHORISED');
      expect(s.caseA.case_number).toMatch(/^SRN-BLR-\d{6}$/);
      expect(s.caseA.approver_role_code).toBe('PURCHASE');
      expect(s.caseA.lines.every((l: any) => l.status === 'AUTHORISED')).toBe(true);
      expect(s.L(1).reservation_id).toBeTruthy();
      s.resv1 = s.L(1).reservation_id;
      expect(await balances(f.companyId, s.item, P())).toMatchObject({ main: 4, allocatable: 2 });
      expect(s.caseA.sla.status).toBe('PENDING_CONFIG'); // N19
      expect((await ns(id)).primary).toMatchObject({ key: 'CREATE_SUPPLIER_OUTWARD', role: 'PURCHASE', href: `/p/returns/supplier/${id}` });
    });

    it('legacy BR-06 whole-remainder supplier return skips quantity committed to a BR-13 case', async () => {
      fails(await api('post', `/grn-lines/${s.grnLine}/supplier-return`, P()), 400, /BR-13 supplier return case/);
    });

    it('N17: formal claim blocked until the canonical Supplier Master is live (draft on the snapshot only)', async () => {
      fails(await api('post', `/supplier-returns/${s.caseA.id}/formal-claim`, P(), { claim_evidence_uri: 's3://it/claim.pdf' }), 400,
        /canonical Supplier Master is not live/);
      expect((await get()).formal_claim_blocker).toMatch(/canonical Supplier Master/);
      await setCfg({ canonical_supplier_master_live: true });
      await c.query(`UPDATE fdn_suppliers SET status='SUSPENDED' WHERE id=$1`, [s.s1]);
      fails(await api('post', `/supplier-returns/${s.caseA.id}/formal-claim`, P(), { claim_evidence_uri: 's3://it/claim.pdf' }), 400, /SUSPENDED, not ACTIVE/);
      await c.query(`UPDATE fdn_suppliers SET status='ACTIVE' WHERE id=$1`, [s.s1]);
      const cs = ok(await api('post', `/supplier-returns/${s.caseA.id}/formal-claim`, P(), {
        claim_reference: `SUP-RMA-${RUN}`, claim_evidence_uri: `s3://it/r13-claim-${RUN}.pdf` }));
      expect(cs.formal_claim).toMatchObject({ supplier_id: s.s1, claim_reference: `SUP-RMA-${RUN}` });
      expect(cs.formal_claim_blocker).toBeNull();
    });

    it('N18: another company can neither read nor decide the case', async () => {
      fails(await api('get', `/supplier-returns/${s.caseA.id}`, s.bPurchase), 404);
      fails(await api('post', `/supplier-returns/${s.caseA.id}/cancel`, s.bPurchase, { reason: 'x' }), 404);
      const page = ok(await api('get', `/supplier-returns?search=${encodeURIComponent(s.caseA.case_number)}`, s.bPurchase));
      expect(page.total).toBe(0);
    });
  });

  // ============================================================== 13B

  describe('13B outward, custody, acknowledgement', () => {
    it('creates a VOUT outward (own series); a shortage line has nothing to ship; qty capped', async () => {
      const id = s.caseA.id;
      fails(await api('post', `/supplier-returns/${id}/outwards`, P(), { dispatch_mode: 'COURIER',
        lines: [{ return_line_id: s.L(4).return_line_id, qty: 1 }] }), 400, /nothing to ship/);
      fails(await api('post', `/supplier-returns/${id}/outwards`, P(), { dispatch_mode: 'COURIER',
        lines: [{ return_line_id: s.L(1).return_line_id, qty: 3 }] }), 400, /exceeds the authorised/);
      const cs = ok(await api('post', `/supplier-returns/${id}/outwards`, P(), { dispatch_mode: 'COURIER', carrier: 'IT Courier',
        lines: [1, 2, 3].map((no) => ({ return_line_id: s.L(no).return_line_id, qty: 2 })) }));
      s.out = cs.outwards[0];
      expect(s.out.outward_number).toMatch(/^VOUT-BLR-\d{6}$/);
      expect(s.out.status).toBe('DRAFT');
      s.OL = (no: number) => s.out.lines.find((x: any) => x.br06_return_line_id === s.L(no).return_line_id);
      expect((await ns(id)).primary).toMatchObject({ key: 'HAND_OVER_OUTWARD' });
    });

    it('pack gate: part number = item code, qty = line qty', async () => {
      const ph = (no: number) => ({ packing_photo_uri: `s3://it/r13-pack-${no}-${RUN}.jpg`, packing_photo_name: `pack-${no}.jpg` });
      // mandatory upfront: the packing photo is part of the pack (handover refuses a line without one)
      fails(await api('post', `/supplier-outward-lines/${s.OL(1).id}/pack`, P(), { part_number: s.itemCode, qty: 2 }), 400, /Packing photo is required to pack this line/);
      fails(await api('post', `/supplier-outward-lines/${s.OL(1).id}/pack`, P(), { part_number: 'WRONG-PART', qty: 2, ...ph(1) }), 400, /does not match the returned item/);
      fails(await api('post', `/supplier-outward-lines/${s.OL(1).id}/pack`, P(), { part_number: s.itemCode, qty: 1, ...ph(1) }), 400, /packed quantity/);
      // a refused pack saves no photo either (same transaction)
      expect((await c.query(`SELECT count(*)::int AS n FROM br13_evidence WHERE outward_line_id=$1`, [s.OL(1).id])).rows[0].n).toBe(0);
      for (const no of [1, 2, 3]) {
        ok(await api('post', `/supplier-outward-lines/${s.OL(no).id}/pack`, P(), { part_number: s.itemCode.toLowerCase(), serial: `SN-${no}`, qty: 2, ...ph(no) }));
      }
    });

    it('N4: every packed line already has its packing photo (handover never meets a missing one); COURIER needs tracking', async () => {
      const ho = { collected_by_name: 'IT Courier rider', handover_evidence_uri: `s3://it/r13-ho-${RUN}.pdf` };
      for (const no of [1, 2, 3]) {
        expect((await c.query(`SELECT count(*)::int AS n FROM br13_evidence WHERE outward_line_id=$1 AND evidence_kind='PACKING_PHOTO'`,
          [s.OL(no).id])).rows[0].n).toBe(1);
      }
      fails(await api('post', `/supplier-outwards/${s.out.id}/handover`, P(), ho), 400, /tracking reference/);
      s.beforeHandover = await balances(f.companyId, s.item, P());
      const cs = ok(await api('post', `/supplier-outwards/${s.out.id}/handover`, P(), { ...ho, tracking_reference: `AWB-R13-${RUN}` }));
      s.caseA = cs;
      expect(cs.outwards[0].status).toBe('HANDED_OVER');
    });

    it('N3: posted stock leaves via the idempotent ledger (journal ids); unposted goods get a custody release, no stock reversal', async () => {
      const after = await balances(f.companyId, s.item, P());
      expect(after.main).toBe(s.beforeHandover.main - 2);
      expect(after.quarantine).toBe(s.beforeHandover.quarantine - 2);
      expect(after.supplierReturn).toBe(s.beforeHandover.supplierReturn + 4); // NOT +6: the 2 unposted never were stock
      expect(after.allocatable).toBe(2);
      const ol = s.caseA.outwards[0].lines;
      const byLine = (no: number) => ol.find((x: any) => x.br06_return_line_id === s.L(no).return_line_id);
      for (const no of [1, 2]) {
        expect(byLine(no).ledger_posting).toMatchObject({ movement: 'VENDOR_OUTWARD', state: 'ACKNOWLEDGED', qty: '2.0000' });
        expect(byLine(no).custody_release).toBeNull();
        const j = (await c.query(`SELECT movement_type, reference_kind, qty::text FROM fdn_inventory_journal WHERE id=$1`,
          [byLine(no).ledger_posting.ledger_journal_id])).rows[0];
        expect(j).toEqual({ movement_type: 'SUPPLIER_RETURN', reference_kind: 'BR13_VENDOR_OUTWARD', qty: '2.0000' });
      }
      expect(byLine(3).ledger_posting).toBeNull();
      expect(byLine(3).custody_release).toMatchObject({ collected_by_name: 'IT Courier rider' });
      expect((await c.query(`SELECT count(*)::int AS n FROM fdn_inventory_journal WHERE reference_id=$1`, [byLine(3).id])).rows[0].n).toBe(0);
      // MAIN reservation consumed; quarantine qty now counts as BR-06 returned
      expect((await c.query(`SELECT status FROM fdn_inventory_reservations WHERE id=$1`, [s.resv1])).rows[0].status).toBe('CONSUMED');
      expect(Number((await c.query(`SELECT returned_quantity FROM br06_grn_lines WHERE id=$1`, [s.grnLine])).rows[0].returned_quantity)).toBe(2);
      expect(lineOf(s.caseA, 1)).toMatchObject({ status: 'SHIPPED', handed_over_qty: '2', reservation_id: null });
      expect(lineOf(s.caseA, 4).status).toBe('AUTHORISED'); // nothing to ship
      fails(await api('post', `/supplier-outwards/${s.out.id}/handover`, P(), { collected_by_name: 'x', handover_evidence_uri: 'x' }), 400, /already HANDED_OVER/);
    });

    it('N5: a partial supplier acknowledgement never marks the line / case acknowledged', async () => {
      const on = await today();
      fails(await api('post', `/supplier-outward-lines/${s.OL(1).id}/acknowledgements`, P(), { accepted_qty: 3, acknowledged_on: on, evidence_uri: 's3://a' }), 400,
        /exceeds what was handed over/);
      fails(await api('post', `/supplier-outward-lines/${s.OL(1).id}/acknowledgements`, P(), { accepted_qty: 1, acknowledged_on: '2099-01-01', evidence_uri: 's3://a' }), 400,
        /Acknowledged on can't be in the future/); // date bounds (30 Dec 2026): refused at the API before the DB's handover..today rule
      let cs = ok(await api('post', `/supplier-outward-lines/${s.OL(1).id}/acknowledgements`, P(), {
        accepted_qty: 1, acknowledged_on: on, supplier_reference: 'SUP-ACK-1', evidence_uri: `s3://it/r13-ack1-${RUN}.pdf` }));
      expect(lineOf(cs, 1).ack_status).toBe('PARTIAL');
      expect(cs.supplier_ack_status).toBe('PARTIAL');
      cs = ok(await api('post', `/supplier-outward-lines/${s.OL(1).id}/acknowledgements`, P(), { accepted_qty: 1, acknowledged_on: on, evidence_uri: 's3://a2' }));
      cs = ok(await api('post', `/supplier-outward-lines/${s.OL(2).id}/acknowledgements`, P(), { accepted_qty: 2, acknowledged_on: on, evidence_uri: 's3://a3' }));
      expect(lineOf(cs, 1).ack_status).toBe('FULL');
      expect(cs.supplier_ack_status).toBe('PARTIAL'); // line 3 not acknowledged yet
      fails(await api('post', `/supplier-outward-lines/${s.OL(3).id}/acknowledgements`, P(), { disputed_qty: 2, acknowledged_on: on, evidence_uri: 's3://a4' }), 400,
        /dispute note/i);
      cs = ok(await api('post', `/supplier-outward-lines/${s.OL(3).id}/acknowledgements`, P(), {
        disputed_qty: 2, acknowledged_on: on, evidence_uri: 's3://a4', dispute_note: 'Supplier says only 1 excess unit was sent' }));
      expect(cs.supplier_ack_status).toBe('FULL');
      expect(cs.disputes).toHaveLength(1);
      expect(cs.disputes[0]).toMatchObject({ status: 'OPEN', qty: '2.0000' });
      s.dispute = cs.disputes[0].id;
    });
  });

  // ============================================================== 13C

  describe('13C remedies, replacement GRN, AP recovery, closure', () => {
    it('N12: closure refused with an unresolved line; remedies capped by handed-over qty; PARTIAL_SETTLEMENT gated', async () => {
      const close = { reason: 'done', review_evidence_uri: 's3://it/review.pdf' };
      fails(await api('post', `/supplier-returns/${s.caseA.id}/close`, P(), close), 400, /unresolved line 1/);
      fails(await api('post', `/supplier-return-lines/${s.L(1).id}/remedies`, P(), { remedy_kind: 'REPLACEMENT', qty: 3, reason: 'x' }), 400, /exceeds what is open/);
      fails(await api('post', `/supplier-return-lines/${s.L(2).id}/remedies`, P(), { remedy_kind: 'PARTIAL_SETTLEMENT', qty: 2, amount_paise: 0, reason: 'x' }), 400,
        /CLIENT-UNCONFIRMED -- no supplier write-off/);
      fails(await api('post', `/supplier-return-lines/${s.L(2).id}/remedies`, P(), { remedy_kind: 'VENDOR_CREDIT', qty: 2, reason: 'x' }), 400,
        /Amount is required/);
      ok(await api('post', `/supplier-return-lines/${s.L(1).id}/remedies`, P(), { remedy_kind: 'REPLACEMENT', qty: 2, reason: 'Supplier ships 2 good relays' }));
      ok(await api('post', `/supplier-return-lines/${s.L(2).id}/remedies`, P(), { remedy_kind: 'VENDOR_CREDIT', qty: 2, amount_paise: LINE2, reason: 'Credit for 2 failed' }));
      ok(await api('post', `/supplier-return-lines/${s.L(3).id}/remedies`, P(), { remedy_kind: 'SUPPLIER_REFUND', qty: 2, amount_paise: LINE2, reason: 'Refund excess' }));
      const cs = ok(await api('post', `/supplier-return-lines/${s.L(4).id}/remedies`, P(), { remedy_kind: 'REJECTION', qty: 2, reason: 'Supplier proved full despatch' }));
      expect(cs.closure_blocker).toMatch(/line 1: REPLACEMENT remedy not verified/);
      s.caseA = cs;
    });

    it('N6: a replacement is only a BR-06 GRN (Stores, capped by the remedy, photo gate)', async () => {
      const rl = s.L(1).return_line_id;
      fails(await api('post', `/supplier-return-source-lines/${rl}/replacement-grn`, P(), { qty: 2 }), 403);
      fails(await api('post', `/supplier-return-source-lines/${s.L(2).return_line_id}/replacement-grn`, f.stores, { qty: 1 }), 400,
        /exceeds the Purchase-recorded replacement remedy \(0 remedied/);
      fails(await api('post', `/supplier-return-source-lines/${rl}/replacement-grn`, f.stores, { qty: 3 }), 400, /exceeds the Purchase-recorded/);
      s.repl = ok(await api('post', `/supplier-return-source-lines/${rl}/replacement-grn`, f.stores, { qty: 2, notes: `DN-R13-${RUN}` }));
      expect(s.repl.grn_number).toMatch(/^GRN-BLR-\d{6}$/);
      expect(s.repl.po_id).toBe(s.poA.id);
      expect(s.repl.lines[0]).toMatchObject({ replacement_of_return_line_id: rl, po_line_id: s.poA.lines[0].id, posted_at: null });
      fails(await api('post', `/supplier-return-source-lines/${rl}/replacement-grn`, f.stores, { qty: 1 }), 400, /2 already received/);
      // BR-06 photo-before-post gate applies to the replacement as to any GRN
      fails(await api('post', `/grn-lines/${s.repl.lines[0].id}/post`, f.stores, { accepted_quantity: 2, rejected_quantity: 0, held_quantity: 0 }), 400, /photo/i);
    });

    it('N7: the replacement is not available before the GRN post (QC) + ledger receipt', async () => {
      let cs = await get();
      expect(lineOf(cs, 1).replacement_grns[0].available).toBe(false);
      expect(lineOf(cs, 1).remedies[0].done).toBe(false);
      expect((await balances(f.companyId, s.item, P())).main).toBe(2);
      ok(await api('post', `/grn-lines/${s.repl.lines[0].id}/media`, f.stores, { file_uri: `s3://it/r13-repl-${RUN}.jpg`, file_name: 'r.jpg' }));
      ok(await api('post', `/grn-lines/${s.repl.lines[0].id}/post`, f.stores, { accepted_quantity: 2, rejected_quantity: 0, held_quantity: 0 }));
      cs = await get();
      expect(lineOf(cs, 1).replacement_grns[0]).toMatchObject({ available: true, accepted_quantity: '2' });
      expect(lineOf(cs, 1).remedies[0].done).toBe(true);
      expect(await balances(f.companyId, s.item, P())).toMatchObject({ main: 4, allocatable: 4 });
      // a replacement never completes the original order (PO stays short: 8 of 10 originally received)
      expect((await c.query(`SELECT po_status FROM br06_supplier_purchase_orders WHERE id=$1`, [s.poA.id])).rows[0].po_status).toBe('ACKNOWLEDGED');
    });

    it('a wrong replacement opens a NEW linked return off the replacement GRN', async () => {
      const cs = ok(await api('post', '/supplier-returns', P(), { po_id: s.poA.id, grn_id: s.repl.id, problem_description: 'Replacement is the wrong variant',
        lines: [{ grn_line_id: s.repl.lines[0].id, source_location: 'MAIN_STORE', qty: 1, reason_code: 'WRONG_ITEM', narrative: '24V coil, ordered 230V', defect_photos: DP }] }));
      expect(cs.linked_from_case_id).toBe(s.caseA.id);
      expect(cs.lines[0].linked_from_return_line_id).toBe(s.L(1).return_line_id);
      ok(await api('post', `/supplier-returns/${cs.id}/cancel`, P(), { reason: 'resolved by phone' }));
    });

    it('supplier invoices: configured AP officer only; currency must match the PO', async () => {
      const inv = { po_id: s.poA.id, supplier_invoice_number: `SINV-${RUN}`, invoice_date: await today(), currency_code: 'INR',
        taxable_paise: 640000, tax_paise: 115200, paid_paise: 755200, document_uri: `s3://it/r13-sinv-${RUN}.pdf` };
      fails(await api('post', '/supplier-invoices', F(), inv), 400, /CLIENT-UNCONFIRMED -- no supplier invoice registration/);
      await setCfg({ supplier_refund_authority_role: 'FINANCE' });
      fails(await api('post', '/supplier-invoices', P(), inv), 403);
      fails(await api('post', '/supplier-invoices', F(), { ...inv, currency_code: 'USD' }), 400, /does not match the PO currency/);
      s.inv = ok(await api('post', '/supplier-invoices', F(), inv));
      expect(s.inv).toMatchObject({ total_paise: '755200', paid_paise: '755200', credited_paise: '0', supplier_id: s.s1 });
      fails(await api('post', '/supplier-invoices', F(), inv), 409);
      s.small = ok(await api('post', '/supplier-invoices', F(), { ...inv, supplier_invoice_number: `SINV-S-${RUN}`, taxable_paise: 100000,
        tax_paise: 18000, paid_paise: 0 }));
      s.invB = ok(await api('post', '/supplier-invoices', F(), { ...inv, po_id: s.poB.id, supplier_invoice_number: `SINV-B-${RUN}` }));
      expect(s.invB.supplier_id).toBe(s.s2);
    });

    it('AP requests: N10 wrong invoice / supplier, N11 over-credit, line cap, idempotency', async () => {
      const credit = lineOf(await get(), 2).remedies[0].id;
      const refund = lineOf(await get(), 3).remedies[0].id;
      const req = (rem: string, body: any, key = idem(), who = P()) =>
        api('post', `/supplier-return-remedies/${rem}/ap-requests`, who, body, { 'Idempotency-Key': key });
      fails(await req(credit, { supplier_invoice_ref_id: s.inv.id, amount_paise: 1000 }, ''), 400, /Idempotency-Key/);
      fails(await req(credit, { supplier_invoice_ref_id: s.invB.id, amount_paise: 1000 }), 400, /not the original invoice of this return/);
      fails(await req(credit, { supplier_invoice_ref_id: s.small.id, amount_paise: 150000 }), 400, /credit exceeds the supplier invoice \(total ₹1,180\.00/);
      fails(await req(credit, { supplier_invoice_ref_id: s.inv.id, amount_paise: LINE2 + 1 }), 400, /exceeds the remedy amount/);
      fails(await req(refund, { supplier_invoice_ref_id: s.small.id, amount_paise: 1000 }), 400, /refund exceeds what was paid/);
      const k1 = idem();
      let cs = ok(await req(credit, { supplier_invoice_ref_id: s.inv.id, amount_paise: LINE2 }, k1));
      const again = ok(await req(credit, { supplier_invoice_ref_id: s.inv.id, amount_paise: LINE2 }, k1)); // same key + same request = same
      expect(again.ap_requests).toHaveLength(1);
      fails(await req(refund, { supplier_invoice_ref_id: s.inv.id, amount_paise: LINE2 }, k1), 409);
      cs = ok(await req(refund, { supplier_invoice_ref_id: s.inv.id, amount_paise: LINE2 }));
      expect(cs.ap_requests.map((r: any) => [r.request_kind, r.amount_paise, r.line_basis_paise, r.status])).toEqual([
        ['VENDOR_CREDIT', String(LINE2), String(LINE2), 'REQUESTED'], ['SUPPLIER_REFUND', String(LINE2), String(LINE2), 'REQUESTED']]);
      s.creditReq = cs.ap_requests[0].id;
      s.refundReq = cs.ap_requests[1].id;
    });

    it('Finance posting: N8 refund needs the posted bank ref, N9 duplicate idempotency key, configured AP officer only', async () => {
      const inbox = ok(await api('get', '/supplier-ap-requests?status=REQUESTED', F()));
      expect(inbox.map((r: any) => r.id)).toEqual(expect.arrayContaining([s.creditReq, s.refundReq]));
      const post = (id: string, body: any, key: string, who = F()) => api('post', `/supplier-ap-requests/${id}/post`, who, body, { 'Idempotency-Key': key });
      const k = idem();
      fails(await post(s.creditReq, { external_ap_document_ref: 'VCN-1', posted_on: await today() }, idem(), P()), 403);
      const posted = ok(await post(s.creditReq, { external_ap_document_ref: `VCN-${RUN}`, posted_on: await today() }, k));
      expect(posted).toMatchObject({ status: 'POSTED', posting: { posting_kind: 'VENDOR_CREDIT', amount_paise: String(LINE2), role_code: 'FINANCE' } });
      expect(posted.posting.idempotency_key).toBeUndefined();
      expect(ok(await post(s.creditReq, { external_ap_document_ref: `VCN-${RUN}`, posted_on: await today() }, k)).posting.id).toBe(posted.posting.id);
      fails(await post(s.refundReq, { external_ap_document_ref: `RF-${RUN}`, posted_on: await today() }, idem()), 400, /needs the posted bank reference/);
      fails(await post(s.refundReq, { external_ap_document_ref: `RF-${RUN}`, bank_reference: 'UTR1', posted_on: await today() }, k), 409);
      ok(await post(s.refundReq, { external_ap_document_ref: `RF-${RUN}`, bank_reference: `UTR-${RUN}`, posted_on: await today() }, idem()));
      const inv = ok(await api('get', `/supplier-invoices?po_id=${s.poA.id}`, F())).find((x: any) => x.id === s.inv.id);
      expect(inv).toMatchObject({ credited_paise: String(LINE2), refunded_paise: String(LINE2) });
    });

    it('N13 / N14: closure refused with an open dispute, then without supplier communication; then closes (Purchase only)', async () => {
      const close = { reason: 'Recovered: replacement + credit + refund; shortage rejected', review_evidence_uri: `s3://it/r13-review-${RUN}.pdf` };
      let cs = await get();
      expect(cs.lines.flatMap((l: any) => l.remedies).every((m: any) => m.done)).toBe(true);
      expect(cs.closure_blocker).toBe('an open supplier dispute');
      fails(await api('post', `/supplier-returns/${s.caseA.id}/close`, P(), close), 400, /open supplier dispute/);
      expect((await ns()).primary).toMatchObject({ key: 'RESOLVE_SUPPLIER_DISPUTE' });
      ok(await api('post', `/supplier-return-disputes/${s.dispute}/resolve`, P(), { resolution: 'Supplier accepted both units after CCTV review' }));
      fails(await api('post', `/supplier-returns/${s.caseA.id}/close`, P(), close), 400, /no supplier communication/);
      expect((await ns()).primary).toMatchObject({ key: 'RECORD_SUPPLIER_COMM' });
      ok(await api('post', `/supplier-returns/${s.caseA.id}/communications`, P(), {
        comm_kind: 'SETTLEMENT', channel: 'EMAIL', summary: 'Confirmed credit, refund and replacement', evidence_uri: 's3://it/mail.eml' }));
      expect((await ns()).primary).toMatchObject({ key: 'CLOSE_SUPPLIER_RETURN', blocker: null });
      fails(await api('post', `/supplier-returns/${s.caseA.id}/close`, P(), { reason: 'x' }), 400); // reviewer evidence mandatory
      fails(await api('post', `/supplier-returns/${s.caseA.id}/close`, F(), close), 403);
      const poBefore = (await c.query(`SELECT po_status FROM br06_supplier_purchase_orders WHERE id=$1`, [s.poA.id])).rows[0].po_status;
      cs = ok(await api('post', `/supplier-returns/${s.caseA.id}/close`, P(), close));
      expect(cs).toMatchObject({ status: 'CLOSED', closure_review_evidence_uri: close.review_evidence_uri, closure_blocker: null });
      expect(await ns()).toMatchObject({ done: true, title: 'Supplier return closed', primary: null });
      expect((await c.query(`SELECT status FROM br06_supplier_returns WHERE id=$1`, [cs.br06_supplier_return_id])).rows[0].status).toBe('CLOSED');
      expect((await c.query(`SELECT po_status FROM br06_supplier_purchase_orders WHERE id=$1`, [s.poA.id])).rows[0].po_status).toBe(poBefore);
      expect((await c.query(`SELECT count(*)::int AS n FROM service_jobs WHERE company_id=$1`, [f.companyId])).rows[0].n).toBe(s.jobsBefore); // no Job ID
    });

    it('PARTIAL_SETTLEMENT needs the configured write-off authority, never the recorder', async () => {
      let cs = ok(await api('post', '/supplier-returns', P(), { po_id: s.poA.id, grn_id: s.grn.id, problem_description: 'Dented unit, settle',
        lines: [{ grn_line_id: s.grnLine, source_location: 'MAIN_STORE', qty: 1, reason_code: 'DAMAGED', narrative: 'dent', defect_photos: DP }] }));
      const id = cs.id;
      const cl = cs.lines[0];
      ok(await api('post', `/supplier-returns/${id}/evidence`, P(), { evidence_kind: 'DEFECT_PHOTO', case_line_id: cl.id, file_uri: 's3://d.jpg' }));
      ok(await api('post', `/supplier-returns/${id}/decision`, P2(), { decision: 'APPROVED', reason: 'ok' }));
      fails(await api('post', `/supplier-return-lines/${cl.id}/remedies`, P(), { remedy_kind: 'REPLACEMENT', qty: 1, reason: 'x' }), 400,
        /0 handed over/); // nothing with the supplier yet
      fails(await api('post', `/supplier-returns/${id}/close`, P(), { reason: 'x', review_evidence_uri: 'x' }), 400, /0 of 1 handed over/);
      // a DRAFT outward can be cancelled (reason required, Purchase only) and frees its quantity (coverage audit 1 Dec 2026)
      const d0 = ok(await api('post', `/supplier-returns/${id}/outwards`, P(), { dispatch_mode: 'COURIER',
        lines: [{ return_line_id: cl.return_line_id, qty: 1 }] })).outwards[0];
      fails(await api('post', `/supplier-returns/${id}/outwards`, P(), { dispatch_mode: 'COURIER',
        lines: [{ return_line_id: cl.return_line_id, qty: 1 }] }), 400, /exceeds the authorised/);
      fails(await api('post', `/supplier-outwards/${d0.id}/cancel`, f.finance, { reason: 'x' }), 403);
      fails(await api('post', `/supplier-outwards/${d0.id}/cancel`, P(), { reason: '' }), 400);
      const cancelled = ok(await api('post', `/supplier-outwards/${d0.id}/cancel`, P(), { reason: 'supplier collects instead' }));
      expect(cancelled.outwards.find((o: any) => o.id === d0.id).status).toBe('CANCELLED');
      fails(await api('post', `/supplier-outwards/${d0.id}/handover`, P(), { collected_by_name: 'x', handover_evidence_uri: 'x' }), 400, /CANCELLED/);
      // a dispute can also be raised by hand (not only from an acknowledgement); open disputes block closure until resolved
      fails(await api('post', `/supplier-returns/${id}/disputes`, f.finance, { description: 'x' }), 403);
      const disp = ok(await api('post', `/supplier-returns/${id}/disputes`, P(), { description: 'Supplier denies the dent' })).disputes;
      expect(disp).toHaveLength(1);
      expect(disp[0]).toMatchObject({ status: 'OPEN', qty: null, outward_line_id: null, raised_by_id: P() });
      ok(await api('post', `/supplier-return-disputes/${disp[0].id}/resolve`, P(), { resolution: 'Photos accepted by supplier' }));
      cs = ok(await api('post', `/supplier-returns/${id}/outwards`, P(), { dispatch_mode: 'SUPPLIER_PICKUP',
        lines: [{ return_line_id: cl.return_line_id, qty: 1 }] }));
      const out = cs.outwards.find((o: any) => o.status === 'DRAFT');
      ok(await api('post', `/supplier-outward-lines/${out.lines[0].id}/pack`, P(), { part_number: s.itemCode, qty: 1, packing_photo_uri: 's3://p.jpg' }));
      ok(await api('post', `/supplier-outwards/${out.id}/handover`, P(), { collected_by_name: 'Supplier rep', handover_evidence_uri: 's3://h.pdf' }));
      await setCfg({ supplier_writeoff_authority_role: 'PURCHASE' });
      cs = ok(await api('post', `/supplier-return-lines/${cl.id}/remedies`, P(), { remedy_kind: 'PARTIAL_SETTLEMENT', qty: 1, amount_paise: 0,
        reason: 'Supplier refuses; written off' }));
      const rem = cs.lines[0].remedies[0];
      expect(rem.done).toBe(false);
      fails(await api('post', `/supplier-return-remedies/${rem.id}/approve-settlement`, P()), 403, /maker-checker/);
      fails(await api('post', `/supplier-return-remedies/${rem.id}/approve-settlement`, F()), 403, /requires the configured role PURCHASE/);
      cs = ok(await api('post', `/supplier-return-remedies/${rem.id}/approve-settlement`, P2()));
      expect(cs.lines[0].remedies[0]).toMatchObject({ done: true, settlement_approver_role: 'PURCHASE' });
      expect(cs.closure_blocker).toBe('no supplier communication recorded');
      s.caseD = cs;
    });

    it('N19 SLA OFF + BR-10 metrics PENDING_SOURCE; list + Management read', async () => {
      const m = ok(await api('get', '/supplier-returns/metrics', f.mgmt));
      expect(m).toEqual({ status: 'PENDING_SOURCE', reason: expect.stringMatching(/BR10-01/), metrics: null });
      const page = ok(await api('get', `/supplier-returns?po_id=${s.poA.id}&status=CLOSED`, f.mgmt));
      expect(page.rows.map((r: any) => r.id)).toEqual([s.caseA.id]);
      const d = await get(s.caseA.id, f.mgmt);
      expect(d.sla).toEqual({ status: 'PENDING_CONFIG', reason: expect.stringMatching(/OFF/) });
      expect(d.config).toMatchObject({ return_authority_role: 'PURCHASE', ap_authority_role: 'FINANCE', return_window_enforced: false });
      fails(await api('get', `/supplier-returns/${s.caseA.id}`, f.sales), 403);
      // employee names (additive)
      const nameOf = async (eid: string) => (await c.query(`SELECT full_name FROM employees WHERE id=$1`, [eid])).rows[0].full_name;
      expect(d).toMatchObject({ registered_by_name: await nameOf(P()), decided_by_name: await nameOf(P2()), closed_by_name: await nameOf(P()) });
      expect(d.employee_names).toMatchObject({ [f.engineer]: await nameOf(f.engineer), [f.finance]: await nameOf(f.finance) });
      expect(page.rows[0].registered_by_name).toBe(await nameOf(P()));
      const inbox = ok(await api('get', `/supplier-ap-requests?case_id=${s.caseA.id}`, f.finance));
      const posted = inbox.filter((r: any) => r.status === 'POSTED');
      expect(posted.length).toBeGreaterThan(0);
      for (const r of posted) expect(r.posted_by_name).toBe(await nameOf(f.finance));
      const inv = ok(await api('get', `/supplier-invoices?po_id=${s.poA.id}`, f.finance));
      expect(inv[0].registered_by_name).toBe(await nameOf(f.finance));
    });

    it('N20: direct DML on BR-13 / BR-06 return / supplier-AP tables is refused', async () => {
      expect(await dbRejects(c, `UPDATE br13_cases SET status='CLOSED' WHERE id=$1`, [s.caseD.id])).toMatch(/written only through/);
      expect(await dbRejects(c, `UPDATE br06_supplier_return_lines SET reservation_id=NULL WHERE id=$1`, [s.L(1).return_line_id])).toMatch(/written only through/);
      expect(await dbRejects(c, `UPDATE br06_supplier_return_lines SET qty=99 WHERE id=$1`, [s.L(1).return_line_id])).toMatch(/immutable once registered/);
      expect(await dbRejects(c, `DELETE FROM br13_remedies WHERE case_line_id=$1`, [s.L(4).id])).toMatch(/written only through/);
      expect(await dbRejects(c,
        `INSERT INTO br08_supplier_ap_postings(company_id,ap_request_id,supplier_invoice_ref_id,supplier_id,posting_kind,amount_paise,currency_code,
           external_ap_document_ref,bank_reference,posted_on,idempotency_key,posted_by_id,role_code)
         SELECT company_id,id,supplier_invoice_ref_id,supplier_id,request_kind,amount_paise,currency_code,'X','Y',current_date,'it-x',$2,'FINANCE'
           FROM br13_ap_requests WHERE id=$1`, [s.creditReq, f.finance])).toMatch(/written only through/);
      expect(await dbRejects(c, `UPDATE br08_supplier_invoice_refs SET paid_paise=0 WHERE id=$1`, [s.inv.id])).toMatch(/append_only|written only through/);
      expect(await dbRejects(c,
        `INSERT INTO br13_cases(company_id,br06_supplier_return_id,po_id,source_grn_id,supplier_name_snapshot,problem_description,registered_by_id)
         SELECT company_id,br06_supplier_return_id,po_id,source_grn_id,'x','x',$2 FROM br13_cases WHERE id=$1`, [s.caseD.id, f.purchase]))
        .toMatch(/written only through/);
    });
  });
});
