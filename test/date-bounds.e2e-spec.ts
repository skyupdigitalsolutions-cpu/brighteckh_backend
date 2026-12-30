import { randomUUID } from 'crypto';
import { Client } from 'pg';
import { businessToday, dateBound } from '../src/common/validation/date-bounds';
import { Fixtures, api, db, fails, setupFixtures } from './helpers';

/**
 * Date bounds (30 Dec 2026): a PLAN date (needed-by, expected delivery / arrival / return, valid-until, holiday) can't be in
 * the past; a RECORD date (received, dated, delivered, paid, invoiced, acknowledged…) can't be in the future. Every request
 * below is refused by DTO validation before any write (random uuids stand in for path ids), so nothing is created.
 */
describe('Date bounds: plans not in the past, records not in the future', () => {
  let c: Client;
  let f: Fixtures;
  const rid = () => randomUUID();
  const shift = (days: number) => {
    const d = new Date(`${businessToday()}T12:00:00Z`);
    d.setUTCDate(d.getUTCDate() + days);
    return d.toISOString().slice(0, 10);
  };
  const YESTERDAY = shift(-1);
  const TOMORROW = shift(1);
  const LATER = () => new Date(Date.now() + 2 * 3600_000).toISOString();

  beforeAll(async () => { c = await db(); f = await setupFixtures(c); });
  afterAll(async () => { await c.end(); });

  it('the rule: India date, today allowed both ways, timestamps against now (5 min slack), naive = India time', () => {
    const now = new Date('2026-12-30T20:00:00Z'); // 31 Dec 01:30 in India
    expect(businessToday(now)).toBe('2026-12-31');
    expect(dateBound('2026-12-31', now)).toBe('ok');
    expect(dateBound('2026-12-30', now)).toBe('past');
    expect(dateBound('2027-01-01', now)).toBe('future');
    expect(dateBound('2026-12-30T20:03:00Z', now)).toBe('ok');
    expect(dateBound('2026-12-30T21:00:00Z', now)).toBe('future');
    expect(dateBound('2026-12-31T01:30', now)).toBe('ok'); // datetime-local input, read as India time
    expect(dateBound('2026-12-31T09:00', now)).toBe('future');
    expect(dateBound('2026-02-30', now)).toBe('invalid');
    expect(dateBound('soon', now)).toBe('invalid');
  });

  it('plans: a past date is refused with a plain sentence', async () => {
    fails(await api('post', '/calendars/holidays', f.admin, { holiday_date: YESTERDAY, description: 'Past day' }), 400,
      /Holiday date can't be in the past/);
    fails(await api('post', `/jobs/${rid()}/material-requests`, f.engineer, { priority: 'URGENT', required_by_date: YESTERDAY, required_by_reason: 'x' }),
      400, /Required by date can't be in the past/);
    fails(await api('post', `/purchase-orders/${rid()}/acknowledge`, f.purchase, { expected_delivery_date: YESTERDAY }), 400,
      /Expected delivery date can't be in the past/);
    fails(await api('post', `/jobs/${rid()}/outsourcing`, f.purchase, { vendor_id: rid(), reason: 'Overload', expected_return_date: YESTERDAY, agreed_cost_paise: 100 }),
      400, /Expected return date can't be in the past/);
  });

  it('records: a future date is refused with a plain sentence', async () => {
    fails(await api('post', '/inward-receipts', f.purchase, { customer_id: f.customerId, receipt_at: LATER(), receipt_channel: 'WALK_IN', dc_date: TOMORROW }),
      400, /Received date can't be in the future.*DC date can't be in the future|DC date can't be in the future.*Received date can't be in the future/);
    fails(await api('post', '/payments', f.finance, { customer_id: f.customerId, amount_paise: 100, received_on: TOMORROW, payment_mode: 'NEFT', payment_reference: 'x' }),
      400, /Payment received date can't be in the future/);
    fails(await api('post', `/dispatch-batches/${rid()}/proof-of-delivery`, f.purchase, { received_at: LATER(), received_by_name: 'x', pod_uri: 's3://x' }),
      400, /Delivery received at can't be in the future/);
    fails(await api('post', `/outsourcings/${rid()}/vendor-invoice`, f.purchase, { invoice_number: 'VI', invoice_date: TOMORROW, amount_paise: 1 }),
      400, /Vendor invoice date can't be in the future/);
    fails(await api('post', `/supplier-outward-lines/${rid()}/acknowledgements`, f.purchase, { accepted_qty: 1, acknowledged_on: TOMORROW, evidence_uri: 's3://a' }),
      400, /Acknowledged on can't be in the future/);
  });

  it('a malformed date says so', async () => {
    fails(await api('post', '/payments', f.finance, { customer_id: f.customerId, amount_paise: 100, received_on: '2026-02-30', payment_mode: 'NEFT', payment_reference: 'x' }),
      400, /Payment received date must be a valid date/);
  });
});
