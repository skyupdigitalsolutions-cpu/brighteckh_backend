import { randomUUID } from 'crypto';
import { Client } from 'pg';
import request from 'supertest';
import { BASE, Fixtures, api, db, fails, ok, setupFixtures } from './helpers';

/**
 * Mandatory fields — Admin, users, settings (auth, admin settings, company config, calendar, BR-10 governance, BR-09
 * support config + case DTOs). Every request here is refused by DTO validation (or the settings service before any
 * write), so nothing is created or changed: random uuids stand in for path ids.
 */
describe('Mandatory fields: admin, users, settings', () => {
  let c: Client;
  let f: Fixtures;
  const rid = () => randomUUID();

  beforeAll(async () => {
    c = await db();
    f = await setupFixtures(c);
  });
  afterAll(async () => { await c.end(); });

  /** Each listed field: omitted -> 400 `re`; text fields also sent as "   " -> 400 `re`. */
  async function eachMissing(
    method: 'post' | 'put', path: string, actor: string | undefined, base: Record<string, unknown>,
    fields: Array<[string, RegExp, boolean?]>,
  ) {
    for (const [field, re, text] of fields) {
      const without = { ...base };
      delete without[field];
      fails(actor ? await api(method, path, actor, without) : await request(BASE)[method](path).send(without), 400, re);
      if (text) {
        const blank = { ...base, [field]: '   ' };
        fails(actor ? await api(method, path, actor, blank) : await request(BASE)[method](path).send(blank), 400, re);
      }
    }
  }

  // ---------------------------------------------------------------- auth

  it('login: login ID + password', async () => {
    await eachMissing('post', '/auth/login', undefined, { login_id: 'IT-NOBODY', password: 'not-checked-here' }, [
      ['login_id', /Enter your login ID/, true],
      ['password', /Password is required/, true],
    ]);
  });

  it('forgot password: login ID', async () => {
    await eachMissing('post', '/auth/forgot-password', undefined, { login_id: 'IT-NOBODY' }, [
      ['login_id', /Enter your login ID/, true],
    ]);
  });

  it('change password: current, new, confirm', async () => {
    await eachMissing('post', '/auth/change-password', f.mgmt,
      { current_password: 'x-current', new_password: 'x-new', confirm_password: 'x-new' }, [
        ['current_password', /Current password is required/, true],
        ['new_password', /New password is required/, true],
        ['confirm_password', /Confirm password is required/, true],
      ]);
  });

  // ---------------------------------------------------------------- admin settings (SYSTEM_ADMIN)

  it('holiday: date + description (admin settings and calendar endpoints)', async () => {
    const base = { holiday_date: '2099-12-25', description: 'IT holiday' };
    await eachMissing('post', `/admin/settings/companies/${rid()}/holidays`, f.admin, base, [
      ['holiday_date', /Holiday date is required/],
      ['description', /Description is required/, true],
    ]);
    await eachMissing('post', '/calendars/holidays', f.admin, base, [
      ['holiday_date', /Holiday date is required/],
      ['description', /Description is required/, true],
    ]);
  });

  it('working hours: days, and a start / end time on each working day', async () => {
    const path = `/admin/settings/companies/${rid()}/working-hours`;
    fails(await api('put', path, f.admin, {}), 400, /Days is required/);
    const day = { iso_dow: 1, start_local: '09:30', end_local: '18:30' };
    fails(await api('put', path, f.admin, { days: [{ ...day, start_local: undefined }] }), 400, /needs a start time/);
    fails(await api('put', path, f.admin, { days: [{ ...day, end_local: '  ' }] }), 400, /needs an end time/);
    fails(await api('put', path, f.admin, { days: [{ end_local: '18:30', start_local: '09:30' }] }), 400, /Day 1: Iso dow is required/);
  });

  it('company profile: legal name may be omitted but not blank', async () => {
    fails(await api('put', `/admin/settings/companies/${rid()}/profile`, f.admin, { legal_name: '   ' }), 400,
      /Legal name cannot be blank/);
  });

  it('GST rate: line type key + IGST rate; service rows never ask for a SAC (fixed 998732, 061)', async () => {
    const saved = (await c.query(`SELECT id, is_active FROM br08_gst_rate_config WHERE quote_line_type='FREIGHT'`)).rows;
    try {
    await eachMissing('put', '/admin/settings/gst-rates', f.admin, { quote_line_type: 'FREIGHT', hsn_sac: '998732', igst_rate: 18 }, [
      ['quote_line_type', /Quote line type is required/],
      ['igst_rate', /Igst rate is required/],
    ]);
    // no SAC needed for a service row: it is always 998732
    const rows = ok<any[]>(await api('put', '/admin/settings/gst-rates', f.admin, { quote_line_type: 'FREIGHT', hsn_sac: null, igst_rate: 18 }));
    expect(rows.find((r) => r.quote_line_type === 'FREIGHT').hsn_sac).toBe('998732');
    fails(await api('put', '/admin/settings/gst-rates', f.admin, { quote_line_type: 'PRODUCT_SALE', hsn_sac: '85A4', igst_rate: 18 }), 400,
      /HSN code must be 4 to 8 digits/);
    expect(ok<any[]>(await api('put', '/admin/settings/gst-rates', f.admin, { quote_line_type: 'FREIGHT', hsn_sac: '  ', igst_rate: 18 }))
      .find((r) => r.quote_line_type === 'FREIGHT').hsn_sac).toBe('998732');
    } finally {
      // drop the FREIGHT rows this test created, restore any earlier ones' active flag
      await c.query(`DELETE FROM br08_gst_rate_config WHERE quote_line_type='FREIGHT' AND NOT (id = ANY($1::uuid[]))`, [saved.map((r) => r.id)]);
      for (const r of saved) await c.query(`UPDATE br08_gst_rate_config SET is_active=$2 WHERE id=$1`, [r.id, r.is_active]);
    }
  });

  it('test-start SLA target: priority, amount, unit', async () => {
    await eachMissing('put', '/admin/settings/test-sla-targets', f.admin, { priority: 'URGENT', target_amount: 4, target_unit: 'WORKING_HOUR' }, [
      ['priority', /Priority is required/],
      ['target_amount', /Target amount is required/],
      ['target_unit', /Target unit is required/],
    ]);
  });

  it('warranty term: the months key must be sent (null = default)', async () => {
    fails(await api('put', `/admin/settings/warranty-terms/${rid()}`, f.admin, {}), 400, /Warranty months is required/);
  });

  it('authorisers: each authority row names its kind', async () => {
    fails(await api('put', `/admin/settings/companies/${rid()}/authorisers`, f.admin, { support: [{ approver_role_code: 'PURCHASE' }] }), 400,
      /Support 1: Decision kind is required/);
    fails(await api('put', `/admin/settings/companies/${rid()}/authorisers`, f.admin, { mis: [{ approver_role_code: 'MANAGEMENT' }] }), 400,
      /Authority kind is required/);
    fails(await api('put', '/support-config/authorities', f.admin, { approver_role_code: 'PURCHASE' }), 400, /Decision kind is required/);
    fails(await api('put', '/mis/authorities', f.admin, { approver_role_code: 'MANAGEMENT' }), 400, /Authority kind is required/);
  });

  it('BR-09 case SLA target: priority, event, amount, unit', async () => {
    await eachMissing('put', '/support-config/sla-targets', f.admin,
      { priority: 'NORMAL', event_code: 'ACKNOWLEDGEMENT', target_amount: 4, target_unit: 'WORKING_HOUR' }, [
        ['priority', /Priority is required/],
        ['event_code', /Event code is required/],
        ['target_amount', /Target amount is required/],
        ['target_unit', /Target unit is required/],
      ]);
  });

  // ---------------------------------------------------------------- BR-10 governance

  it('role binding: employee + MIS role (note optional)', async () => {
    await eachMissing('post', '/mis/role-bindings', f.admin, { employee_id: rid(), role_code: 'R_PURCHASE_EXEC' }, [
      ['employee_id', /Employee is required/],
      ['role_code', /Role code is required/],
    ]);
  });

  it('report grant: employee, report, action (note + company optional)', async () => {
    await eachMissing('post', '/mis/report-grants', f.admin, { employee_id: rid(), report_code: 'SERVICE_PIPELINE', action: 'VIEW' }, [
      ['employee_id', /Employee is required/],
      ['report_code', /Report code is required/],
      ['action', /Action is required/],
    ]);
  });

  it('grant approval: approval kind', async () => {
    fails(await api('post', `/mis/report-grants/${rid()}/approve`, f.admin, {}), 400, /Approval kind is required/);
  });

  // ---------------------------------------------------------------- BR-09 case DTOs (required text cannot be blank)

  it('support case register: contact, detail, fault, type, channel, customer', async () => {
    await eachMissing('post', '/support-cases', f.sales, {
      customer_id: rid(), complaint_type: 'REPEAT_FAILURE', channel: 'PHONE', contact_name: 'IT Contact',
      contact_detail: '9800000000', fault_description: 'Drive trips on overload again after repair',
    }, [
      ['customer_id', /Customer is required/],
      ['complaint_type', /Complaint type is required/],
      ['channel', /Channel is required/],
      ['contact_name', /Contact name is required/, true],
      ['contact_detail', /Contact detail is required/, true],
      ['fault_description', /Fault description is required/, true],
    ]);
  });

  it('support case writes: reason / summary / findings / note cannot be blank', async () => {
    const id = rid();
    await eachMissing('post', `/support-cases/${id}/communications`, f.sales, { comm_type: 'ACKNOWLEDGEMENT', channel: 'PHONE', summary: 'Called' }, [
      ['summary', /Summary is required/, true],
    ]);
    await eachMissing('post', `/support-cases/${id}/technical-assessments`, f.engineer, { repeat_job_id: rid(), outcome: 'REPEAT_FAULT', findings: 'IGBT failed' }, [
      ['findings', /Findings is required/, true],
    ]);
    await eachMissing('post', `/support-cases/${id}/decision`, f.purchase, { resolution: 'PAID_REPAIR', decision_reason: 'Out of warranty' }, [
      ['decision_reason', /Decision reason is required/, true],
    ]);
    await eachMissing('post', `/support-cases/${id}/goodwill-approval`, f.purchase, { outcome: 'APPROVED', note: 'OK' }, [
      ['note', /Note is required/, true],
    ]);
    await eachMissing('post', `/support-cases/${id}/refund-replacement-review`, f.finance, { outcome: 'APPROVED', note: 'OK' }, [
      ['note', /Note is required/, true],
    ]);
    await eachMissing('post', `/support-cases/${id}/hold`, f.purchase, { reason: 'Waiting for customer' }, [['reason', /Reason is required/, true]]);
    await eachMissing('post', `/support-cases/${id}/close`, f.purchase, { closure_reason: 'Resolved' }, [
      ['closure_reason', /Closure reason is required/, true],
    ]);
    await eachMissing('post', `/credit-note-requests/${id}/decline`, f.finance, { reason: 'No' }, [['reason', /Reason is required/, true]]);
    await eachMissing('post', `/support-cases/${id}/evidence`, f.sales,
      { evidence_type: 'CUSTOMER_PHOTO', file_uri: '/api/uploads/x', file_name: 'p.jpg', submitted_by_kind: 'CUSTOMER' }, [
        ['file_uri', /File document is required/, true],
        ['file_name', /File name is required/, true],
      ]);
  });
});
