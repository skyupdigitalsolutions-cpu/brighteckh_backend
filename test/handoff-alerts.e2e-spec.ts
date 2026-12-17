import { randomUUID } from 'crypto';
import { Client } from 'pg';
import { api, createItem, db, employeeIn, Fixtures, idem, ok, RUN, setupFixtures } from './helpers';

/**
 * 051: every handoff raises a task alert for the next role that deep-links to the exact page, the same work is counted on the
 * sub-tab (leaf) and its top-nav pill (group), and doing the work resolves the alert and drops both counts. One handoff per
 * module here (Sales & Supply: test/enquiry-purchase-alert.e2e-spec.ts):
 *   Service:  inspection report submitted -> Purchase reviews (/p/jobs/<job>/inspection); accepting it -> engineer requests parts.
 *   Returns:  Sales registers a customer return -> the configured RMA approver (Purchase) decides (/p/returns/<case>).
 *   Warranty: Sales registers a case -> Sales acknowledges it to the customer (/s/warranty/<case>) + Purchase reviews it.
 */
type Tab = { key: string; parent: string; pending: number; fresh: number };
type Nav = { unread: number; tabs: Tab[]; groups: { key: string; pending: number; fresh: number }[] };

describe('051 handoff alerts: bell + deep link + sub-tab and pill badges, cleared by the work', () => {
  let c: Client;
  let f: Fixtures;
  let customer: string;
  const nav = async (who: string) => ok<Nav>(await api('get', '/notifications/nav-counts', who));
  const leaf = (n: Nav, key: string) => n.tabs.find((t) => t.key === key) ?? { key, parent: '', pending: 0, fresh: 0 };
  const group = (n: Nav, key: string) => n.groups.find((g) => g.key === key) ?? { key, pending: 0, fresh: 0 };
  const alert = async (who: string, type: string, entity: string) =>
    ok<{ rows: any[] }>(await api('get', '/notifications?page_size=100', who)).rows.find((n) => n.notif_type === type && n.entity_id === entity);

  beforeAll(async () => {
    c = await db();
    f = await setupFixtures(c);
    customer = (await c.query(`SELECT customer_name FROM customers WHERE id=$1`, [f.customerId])).rows[0].customer_name;
  });
  afterAll(() => c?.end());

  it('nav-counts: every leaf has a parent pill and each group is the sum of its leaves', async () => {
    for (const who of [f.purchase, f.sales, f.finance, f.engineer, f.stores]) {
      const n = await nav(who);
      expect(n.tabs.every((t) => typeof t.parent === 'string' && t.parent.length > 0)).toBe(true);
      for (const g of n.groups) {
        const kids = n.tabs.filter((t) => t.parent === g.key);
        expect(g.pending).toBe(kids.reduce((a, t) => a + t.pending, 0));
        expect(g.fresh).toBe(kids.reduce((a, t) => a + t.fresh, 0));
      }
    }
    const p = await nav(f.purchase);
    expect(leaf(p, '/p/supply/orders').parent).toBe('/p/supply');
    expect(leaf(p, '/p/stock/customers').parent).toBe('/p/stock');
    expect(leaf(p, '/p/returns/supplier').parent).toBe('/p/returns');
    expect(leaf(await nav(f.finance), '/f/warranty/credit-requests').parent).toBe('/f/warranty');
  });

  // ============================================================== Service / repair
  it('Service: inspection report submitted -> Purchase alert + /p/jobs badge; accepting it clears both and tells the engineer', async () => {
    const jin = ok(await api('post', '/inward-receipts', f.purchase, {
      customer_id: f.customerId, receipt_at: new Date().toISOString(), receipt_channel: 'WALK_IN', customer_dc_number: `DC-HA-${RUN}`,
    }));
    const g = ok(await api('post', `/inward-receipts/${jin.id}/equipment-groups`, f.purchase, { assembly_id: f.assemblyId, quantity_received: 1 }));
    const unit = ok(await api('post', `/equipment-groups/${g.id}/expand`, f.purchase, { location_id: f.custodyLocationId, custodian_id: f.purchase })).units[0].id;
    ok(await api('post', `/equipment-units/${unit}/photos`, f.purchase, { file_uri: `s3://it/ha-${unit}.jpg`, file_name: 'unit.jpg' }));
    const job = ok(await api('post', `/equipment-units/${unit}/verify`, f.purchase)).job;

    // job created -> "Job to assign" (Purchase users other than the one who verified it), cleared by the assignment
    const p2 = f.purchase2;
    expect(await alert(p2, 'JOB_TO_ASSIGN', job.id)).toMatchObject({ link: `/p/jobs/${job.id}/overview`, body: `${job.job_number} · ${customer}` });
    ok(await api('post', `/jobs/${job.id}/assign`, f.purchase, { engineer_id: f.engineer }));
    expect((await alert(p2, 'JOB_TO_ASSIGN', job.id)).resolved_at).not.toBeNull();
    expect(await alert(f.engineer, 'JOB_ASSIGNED', job.id)).toMatchObject({ link: `/jobs/${job.id}` });

    ok(await api('post', `/jobs/${job.id}/custody-ack`, f.engineer, {}));
    expect((await alert(f.engineer, 'JOB_ASSIGNED', job.id)).resolved_at).not.toBeNull();
    const report = ok(await api('post', `/jobs/${job.id}/inspection-reports`, f.engineer));
    ok(await api('post', `/inspection-reports/${report.id}/media`, f.engineer, { media_type: 'PHOTO', file_uri: `s3://it/ha-r-${report.id}.jpg`, file_name: 'r.jpg' }));
    const sess = ok(await api('post', `/jobs/${job.id}/inspection-sessions`, f.engineer));
    ok(await api('post', `/inspection-sessions/${sess.id}/stop`, f.engineer));

    ok(await api('post', '/notifications/nav-seen', f.purchase, { nav_key: '/p/jobs' }));
    const before = await nav(f.purchase);
    ok(await api('post', `/inspection-reports/${report.id}/submit`, f.engineer, { inspection_description: 'IGBT shorted', outcome: 'REPAIR_REQUIRED' }));

    const a = await alert(f.purchase, 'INSPECTION_REVIEW', job.id);
    expect(a).toMatchObject({ title: 'Inspection report to review', body: `${job.job_number} · ${customer}`,
      link: `/p/jobs/${job.id}/inspection`, read_at: null, resolved_at: null });
    let n = await nav(f.purchase);
    expect(leaf(n, '/p/jobs').pending).toBe(leaf(before, '/p/jobs').pending + 1);
    expect(leaf(n, '/p/jobs').fresh).toBe(leaf(before, '/p/jobs').fresh + 1);
    expect(group(n, '/p/jobs').pending).toBe(group(before, '/p/jobs').pending + 1);
    expect(n.unread).toBeGreaterThan(0);

    ok(await api('post', `/inspection-reports/${report.id}/review`, f.purchase, { decision: 'ACCEPT', comment: 'ok' }));
    n = await nav(f.purchase);
    expect(leaf(n, '/p/jobs').pending).toBe(leaf(before, '/p/jobs').pending);
    expect(group(n, '/p/jobs').pending).toBe(group(before, '/p/jobs').pending);
    const done = await alert(f.purchase, 'INSPECTION_REVIEW', job.id);
    expect(done.resolved_at).not.toBeNull();
    expect(done.resolved_reason).toBe('Handled');
    expect(done.read_at).not.toBeNull();

    // next handoff: the engineer requests the parts
    expect(await alert(f.engineer, 'INSPECTION_ACCEPTED', job.id)).toMatchObject({ link: `/jobs/${job.id}/material`, resolved_at: null });
    expect(leaf(await nav(f.engineer), '/jobs').pending).toBeGreaterThan(0);
  });

  // ============================================================== Customer returns (BR-12)
  describe('Customer return -> Purchase', () => {
    const s: Record<string, any> = {};
    const saved: Record<string, any> = {};

    beforeAll(async () => {
      saved.cfg = (await c.query(`SELECT customer_return_authority_role, customer_return_window_days, return_freight_payer
                                    FROM company_policy_config WHERE company_id=$1`, [f.companyId])).rows[0];
      saved.br11 = (await c.query(`SELECT * FROM br11_company_policies WHERE company_id=$1`, [f.companyId])).rows;
      await c.query(`INSERT INTO company_policy_config(company_id) VALUES ($1) ON CONFLICT (company_id) DO NOTHING`, [f.companyId]);
      await c.query(`UPDATE company_policy_config SET customer_return_authority_role='PURCHASE', customer_return_window_days=15,
                       return_freight_payer='CUSTOMER' WHERE company_id=$1`, [f.companyId]);
      await c.query(`DELETE FROM br11_company_policies WHERE company_id=$1`, [f.companyId]);
      await c.query(`INSERT INTO br11_company_policies(company_id,invoice_trigger,requires_full_payment_for_closure,advance_policy,note,updated_by_id)
                     VALUES ($1,'DELIVERY',false,'NONE','IT handoff alerts',$2)`, [f.companyId, f.admin]);

      // a delivered BR-11 sale of 2
      const item = await createItem(f.purchase, true, 'ha-rma');
      ok(await api('post', '/inventory/receipts', f.purchase, {
        company_id: f.companyId, item_id: item, uom: 'NOS', qty: 2, to_location_id: f.loc.MAIN_STORE, reference_id: randomUUID(),
      }, { 'Idempotency-Key': idem() }));
      const validity = (await c.query(`SELECT to_char(br08_local_today($1)+30,'YYYY-MM-DD') AS d`, [f.companyId])).rows[0].d;
      const enq = ok(await api('post', '/sales-enquiries', f.sales, {
        customer_id: f.customerId, enquiry_channel: 'EMAIL', enquiry_details: 'handoff alerts', source_evidence_uri: `s3://it/ha-enq-${RUN}.eml`,
        lines: [{ product_description: 'Relay', item_id: item, requested_qty: 2, uom: 'NOS', desired_condition: 'NEW' }],
      }));
      const q = ok(await api('post', '/sales-quotes', f.purchase, { enquiry_id: enq.id, validity_until: validity, payment_terms: '30 days',
        delivery_terms: 'Ex-works', warranty_terms: '3 months', tax_terms: 'GST extra' }));
      const rev = q.revisions[0];
      const qline = ok(await api('post', `/sales-quote-revisions/${rev.id}/lines`, f.purchase, { item_id: item, product_condition: 'NEW', qty: 2,
        unit_price_paise: 50000, list_unit_price_paise: 50000, manufacturer: 'IT', part_number: 'HA-1' }));
      ok(await api('post', `/sales-quote-revisions/${rev.id}/issue`, f.purchase));
      ok(await api('post', `/sales-quote-revisions/${rev.id}/dispatch`, f.sales, { channel: 'EMAIL', recipient: 'buyer@it.example' }));
      ok(await api('post', `/sales-quote-revisions/${rev.id}/responses`, f.sales, { response_kind: 'ACCEPTED' }));
      s.so = ok(await api('post', '/sales-orders', f.sales, { quote_revision_id: rev.id, customer_order_reference: `PO-HA-${RUN}`,
        lines: [{ quote_line_id: qline.id, accepted_qty: 2 }] }));
      const sol = s.so.lines[0].sales_order_line_id;
      s.sol = sol;
      const ev = ok(await api('post', `/sales-orders/${s.so.id}/authorisations`, f.sales, { source_kind: 'CUSTOMER_PO', source_reference: `PO-HA-${RUN}`,
        received_at: new Date(Date.now() - 5000).toISOString(), evidence_uri: `s3://it/ha-po-${RUN}.pdf` }));
      // order handed to Purchase to verify -> alert + /p/supply/orders badge (Sales & Supply sub-tab)
      expect(await alert(f.purchase, 'ORDER_TO_VERIFY', s.so.id)).toMatchObject({ link: `/p/supply/orders/${s.so.id}` });
      ok(await api('post', `/sales-orders/${s.so.id}/verify`, f.purchase, { authorisation_event_id: ev.id }));
      const res = ok(await api('post', `/sales-order-lines/${sol}/reservations`, f.purchase, { qty: 2 }, { 'Idempotency-Key': idem() }));
      const out = ok(await api('post', '/sales-outwards', f.purchase, { customer_id: f.customerId, dispatch_mode: 'COURIER', carrier_name: 'IT',
        recipient_name: 'IT', destination_address: 'IT site', lines: [{ reservation_request_id: res.id }] }));
      const ol = out.lines[0].id;
      ok(await api('post', `/sales-outward-lines/${ol}/pick`, f.purchase, { verification_note: 'ok' }));
      ok(await api('post', `/sales-outward-lines/${ol}/packing-evidence`, f.purchase, { evidence_kind: 'PHOTO', file_uri: `s3://it/ha-pack-${RUN}.jpg`, file_name: 'p.jpg' }));
      ok(await api('post', `/sales-outwards/${out.id}/dispatch`, f.purchase, { tracking_reference: `AWB-HA-${RUN}` }));
      const at = (await c.query(`SELECT dispatched_at + interval '1 millisecond' AS t FROM br11_outward_batches WHERE id=$1`, [out.id])).rows[0].t;
      ok(await api('post', `/sales-outward-lines/${ol}/delivery`, f.purchase, { delivery_status: 'DELIVERED', delivered_qty: 2, received_by_name: 'IT',
        delivered_at: new Date(at).toISOString(), pod_uri: `s3://it/ha-pod-${RUN}.pdf` }));
      s.p2 = await employeeIn(c, f.companyId, 'PUR', 'PURCHASE', 'HR');
    }, 240_000);

    afterAll(async () => {
      if (saved.cfg) {
        await c.query(`UPDATE company_policy_config SET customer_return_authority_role=$2, customer_return_window_days=$3, return_freight_payer=$4
                        WHERE company_id=$1`, [f.companyId, saved.cfg.customer_return_authority_role, saved.cfg.customer_return_window_days,
          saved.cfg.return_freight_payer]);
      }
      if (saved.br11) {
        await c.query(`DELETE FROM br11_company_policies WHERE company_id=$1`, [f.companyId]);
        for (const r of saved.br11) {
          const cols = Object.keys(r);
          await c.query(`INSERT INTO br11_company_policies(${cols.join(',')}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(',')})`, cols.map((k) => r[k]));
        }
      }
    });

    it('registered -> Purchase "awaiting decision" alert + /p/returns badge; authorising moves it to "receive the goods"', async () => {
      ok(await api('post', '/notifications/nav-seen', f.purchase, { nav_key: '/p/returns' }));
      const before = await nav(f.purchase);
      const rma = ok(await api('post', '/return-cases', f.sales, { customer_id: f.customerId, sales_order_id: s.so.id, case_type: 'DEFECTIVE',
        source_channel: 'EMAIL', complaint_summary: `IT handoff ${RUN}`, lines: [{ sales_order_line_id: s.sol, qty: 1, reason: 'Coil open' }] }));

      const a = await alert(f.purchase, 'RETURN_APPROVAL', rma.id);
      expect(a).toMatchObject({ title: 'Customer return awaiting decision', link: `/p/returns/${rma.id}`,
        body: `Return request · ${customer} · ${s.so.sales_order_number ?? (await c.query(`SELECT sales_order_number FROM br11_sales_orders WHERE id=$1`, [s.so.id])).rows[0].sales_order_number}` });
      let n = await nav(f.purchase);
      expect(leaf(n, '/p/returns').parent).toBe('/p/returns');
      expect(leaf(n, '/p/returns').pending).toBe(leaf(before, '/p/returns').pending + 1);
      expect(leaf(n, '/p/returns').fresh).toBe(leaf(before, '/p/returns').fresh + 1);
      expect(group(n, '/p/returns').pending).toBe(group(before, '/p/returns').pending + 1);
      // opening the sub-tab clears its fresh count (and the pill's share of it), not the work
      ok(await api('post', '/notifications/nav-seen', f.purchase, { nav_key: '/p/returns' }));
      n = await nav(f.purchase);
      expect(leaf(n, '/p/returns').fresh).toBe(0);
      expect(leaf(n, '/p/returns').pending).toBe(leaf(before, '/p/returns').pending + 1);

      ok(await api('post', `/return-cases/${rma.id}/decision`, f.purchase, { decision: 'APPROVED', reason: 'within window' }));
      expect((await alert(f.purchase, 'RETURN_APPROVAL', rma.id)).resolved_at).not.toBeNull();
      // the next step (receive the goods) is Purchase's too: another Purchase user is told; the count stays at +1 (one task, not two)
      const rmaNo = (await c.query(`SELECT rma_number FROM br12_return_cases WHERE id=$1`, [rma.id])).rows[0].rma_number;
      expect(await alert(s.p2, 'RETURN_TO_RECEIVE', rma.id)).toMatchObject({ link: `/p/returns/${rma.id}`, resolved_at: null });
      expect((await alert(s.p2, 'RETURN_TO_RECEIVE', rma.id)).body).toContain(rmaNo);
      n = await nav(f.purchase);
      expect(leaf(n, '/p/returns').pending).toBe(leaf(before, '/p/returns').pending + 1);
      // Sales (the registrant) hears the decision
      expect(await alert(f.sales, 'RETURN_DECIDED', rma.id)).toMatchObject({ link: `/s/returns/${rma.id}` });

      // the customer cancels nothing here; closing the window: Purchase closes the line short -> nothing left to receive
      const line = (await c.query(`SELECT id FROM br12_return_lines WHERE return_case_id=$1`, [rma.id])).rows[0].id;
      ok(await api('post', `/return-lines/${line}/close-remainder`, f.purchase, { reason: 'customer kept the unit' }));
      n = await nav(f.purchase);
      expect(leaf(n, '/p/returns').pending).toBe(leaf(before, '/p/returns').pending);
      expect(group(n, '/p/returns').pending).toBe(group(before, '/p/returns').pending);
      expect((await alert(s.p2, 'RETURN_TO_RECEIVE', rma.id)).resolved_at).not.toBeNull();
    });
  });

  // ============================================================== Warranty (BR-09)
  it('Warranty: Sales registers a case -> Sales "acknowledge" alert + /s/warranty badge, Purchase review alert; doing each clears it', async () => {
    ok(await api('post', '/notifications/nav-seen', f.sales, { nav_key: '/s/warranty' }));
    const sBefore = await nav(f.sales);
    const pBefore = await nav(f.purchase);
    const cs = ok(await api('post', '/support-cases', f.sales, { customer_id: f.customerId, complaint_type: 'WARRANTY_ENQUIRY', channel: 'PHONE',
      contact_name: 'Plant maintenance', contact_detail: '+91 90000 00000', fault_description: `handoff alerts ${RUN}` }));

    const ack = await alert(f.sales, 'CASE_TO_ACKNOWLEDGE', cs.id);
    expect(ack).toMatchObject({ title: 'Acknowledge the warranty case to the customer', body: `${cs.case_number} · ${customer}`,
      link: `/s/warranty/${cs.id}`, resolved_at: null });
    expect(await alert(f.purchase, 'SUPPORT_CASE', cs.id)).toMatchObject({ link: `/p/warranty/${cs.id}`, body: `${cs.case_number} · ${customer}` });
    let sn = await nav(f.sales);
    expect(leaf(sn, '/s/warranty').pending).toBe(leaf(sBefore, '/s/warranty').pending + 1);
    expect(leaf(sn, '/s/warranty').fresh).toBe(leaf(sBefore, '/s/warranty').fresh + 1);
    expect(group(sn, '/s/warranty').pending).toBe(group(sBefore, '/s/warranty').pending + 1);
    expect(leaf(await nav(f.purchase), '/p/warranty').pending).toBe(leaf(pBefore, '/p/warranty').pending + 1);

    ok(await api('post', `/support-cases/${cs.id}/communications`, f.sales, { comm_type: 'ACKNOWLEDGEMENT', channel: 'EMAIL', summary: 'Case opened' }));
    sn = await nav(f.sales);
    expect(leaf(sn, '/s/warranty').pending).toBe(leaf(sBefore, '/s/warranty').pending);
    expect(group(sn, '/s/warranty').pending).toBe(group(sBefore, '/s/warranty').pending);
    expect((await alert(f.sales, 'CASE_TO_ACKNOWLEDGE', cs.id)).resolved_at).not.toBeNull();

    ok(await api('post', `/support-cases/${cs.id}/start-review`, f.purchase, {}));
    expect(leaf(await nav(f.purchase), '/p/warranty').pending).toBe(leaf(pBefore, '/p/warranty').pending);
    expect((await alert(f.purchase, 'SUPPORT_CASE', cs.id)).resolved_at).not.toBeNull();
  });
});
