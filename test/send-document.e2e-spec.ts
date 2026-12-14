import { Client } from 'pg';
import { api, createItem, db, Fixtures, fails, ok, RUN, setupFixtures } from './helpers';

/**
 * "Send via WhatsApp / Email" (client feedback S2, 14 Dec 2026). The request goes through the existing outbox, restricted
 * to the chosen channel. With notifications switched off (the default) it is logged SUPPRESSED and nothing is sent; the
 * response lists every remaining blocker (switch, template approval, provider credentials, recipient address).
 */
describe('Send a customer document via WhatsApp / Email (outbox)', () => {
  let c: Client;
  let f: Fixtures;
  const s: Record<string, any> = {};
  const validity = new Date(Date.now() + 30 * 864e5).toISOString().slice(0, 10);

  beforeAll(async () => {
    c = await db();
    f = await setupFixtures(c);
    const item = await createItem(f.purchase, true, 'send-doc');
    const enq = ok(await api('post', '/sales-enquiries', f.sales, {
      customer_id: f.customerId, enquiry_channel: 'EMAIL', enquiry_details: 'send-document suite',
      source_evidence_uri: `s3://it/enq-sd-${RUN}.eml`,
      lines: [{ product_description: 'Capacitor', item_id: item, requested_qty: 2, uom: 'NOS', desired_condition: 'NEW' }],
    }));
    s.quote = ok(await api('post', '/sales-quotes', f.purchase, { enquiry_id: enq.id, validity_until: validity,
      payment_terms: '30 days', delivery_terms: 'Ex-works', warranty_terms: '3 months', tax_terms: 'GST extra' }));
    s.rev = s.quote.revisions[0];
    ok(await api('post', `/sales-quote-revisions/${s.rev.id}/lines`, f.purchase, { item_id: item, product_condition: 'NEW', qty: 2,
      unit_price_paise: 50000, list_unit_price_paise: 50000, manufacturer: 'IT', part_number: 'SD-1' }));
  });
  afterAll(() => c?.end());

  const body = (channel: string) => ({ document_kind: 'PRODUCT_QUOTE', document_id: s.quote.id, channel });

  it('a draft quote cannot be sent; roles and unknown ids are refused', async () => {
    fails(await api('post', '/notifications/send-document', f.sales, body('WHATSAPP')), 400, /Only an issued quote can be sent/);
    fails(await api('post', '/notifications/send-document', f.engineer, body('WHATSAPP')), 403);
    fails(await api('post', '/notifications/send-document', f.sales, { ...body('EMAIL'), document_kind: 'INVOICE' }), 403, /can't send this invoice/);
    fails(await api('post', '/notifications/send-document', f.sales, { ...body('EMAIL'), document_id: '00000000-0000-4000-8000-000000000000' }), 404);
    fails(await api('post', '/notifications/send-document', f.sales, { ...body('FAX') }), 400, /Channel must be EMAIL or WHATSAPP/);
  });

  it('issued quote: logged in the outbox for that one channel, nothing sent while the switch is off; audit row', async () => {
    ok(await api('post', `/sales-quote-revisions/${s.rev.id}/issue`, f.purchase));
    const enabled = (await c.query(`SELECT notifications_enabled FROM company_policy_config WHERE company_id=$1`, [f.companyId])).rows[0]?.notifications_enabled;
    for (const ch of ['WHATSAPP', 'EMAIL']) {
      const r = ok(await api('post', '/notifications/send-document', f.sales, body(ch)));
      expect(r).toMatchObject({ channel: ch, event_code: 'QUOTE_SENT', document_number: s.quote.quote_number, will_send: false });
      expect(r.blockers.length).toBeGreaterThan(0);
      if (!enabled) {
        expect(r.status).toBe('SUPPRESSED');
        expect(r.blockers.join(' ')).toMatch(/switched off/);
      }
      const row = (await c.query(`SELECT * FROM notification_outbox WHERE id=$1`, [r.id])).rows[0];
      expect(row).toMatchObject({ company_id: f.companyId, recipient_kind: 'CUSTOMER', recipient_id: f.customerId, channel: ch,
        entity_table: 'br11_sale_quotations', entity_id: s.quote.id });
      expect(row.payload).toMatchObject({ document_number: s.quote.quote_number, manual: true, requested_by_id: f.sales });
      expect(['SUPPRESSED', 'QUEUED']).toContain(row.status);
    }
    const audits = await c.query(`SELECT count(*)::int AS n FROM activity_audit_log WHERE entity_id=$1 AND action='NTF_DOCUMENT_SEND_REQUESTED'`, [s.quote.id]);
    expect(audits.rows[0].n).toBe(2);
    // a second click is a new request (re-send), not swallowed by the dedupe key
    ok(await api('post', '/notifications/send-document', f.purchase, body('EMAIL')));
    const n = await c.query(`SELECT count(*)::int AS n FROM notification_outbox WHERE entity_id=$1`, [s.quote.id]);
    expect(n.rows[0].n).toBe(3);
  });
});
