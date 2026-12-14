import { randomUUID } from 'crypto';
import { Client } from 'pg';
import { Fixtures, RUN, api, db, fails, ok, setupFixtures } from './helpers';

/**
 * Mandatory fields — Service: intake, inspection, material (BR-02 inward / groups / units / assignment / repeat link,
 * BR-03 custody / sessions / inspection report + review / material request + lines / change requests, Masters).
 * The first block is refused by DTO validation (Nest validates the body before the handler), so random uuids stand in
 * for path ids and nothing is written. The last block drives one real job for the rules that need data
 * (reassignment reason, amendment reason on a later report version).
 */
describe('Mandatory fields: service intake, inspection, material', () => {
  let c: Client;
  let f: Fixtures;
  const rid = () => randomUUID();

  beforeAll(async () => {
    c = await db();
    f = await setupFixtures(c);
  });
  afterAll(async () => { await c.end(); });

  /** Each listed field: omitted -> 400 `re`; text fields (3rd entry true) also sent as "   " -> 400 `re`. */
  async function eachMissing(
    path: string, actor: string, base: Record<string, unknown>, fields: Array<[string, RegExp, boolean?]>,
  ) {
    for (const [field, re, text] of fields) {
      const without = { ...base };
      delete without[field];
      fails(await api('post', path, actor, without), 400, re);
      if (text) fails(await api('post', path, actor, { ...base, [field]: '   ' }), 400, re);
    }
  }

  // ---------------------------------------------------------------- BR-02

  describe('BR-02 intake (DTO level)', () => {
    const receipt = () => ({
      customer_id: f.customerId, receipt_at: new Date().toISOString(), receipt_channel: 'WALK_IN', customer_dc_number: `DC-${RUN}`,
    });

    it('inward receipt: customer, received at, channel, customer DC number', async () => {
      await eachMissing('/inward-receipts', f.purchase, receipt(), [
        ['customer_id', /Customer is required/],
        ['receipt_at', /Receipt at is required/, true],
        ['receipt_channel', /Receipt channel is required/],
        ['customer_dc_number', /Customer DC number is required/, true],
      ]);
    });

    it('inward receipt: a COURIER receipt needs the docket / AWB number (P1, 14 Dec 2026)', async () => {
      const courier = { ...receipt(), receipt_channel: 'COURIER' };
      fails(await api('post', '/inward-receipts', f.purchase, courier), 400, /Courier docket \/ AWB number is required/);
      fails(await api('post', '/inward-receipts', f.purchase, { ...courier, courier_awb: '   ' }), 400, /Courier docket \/ AWB number is required/);
      fails(await api('post', '/inward-receipts', f.purchase, { ...receipt(), receipt_channel: 'BY_HAND' }), 400, /Channel must be WALK_IN or COURIER/);
    });

    it('inward receipt: priority reason for URGENT / CRITICAL', async () => {
      for (const priority of ['URGENT', 'CRITICAL']) {
        fails(await api('post', '/inward-receipts', f.purchase, { ...receipt(), priority }), 400, /Priority reason is required/);
        fails(await api('post', '/inward-receipts', f.purchase, { ...receipt(), priority, priority_reason: '  ' }), 400, /Priority reason is required/);
      }
    });

    it('equipment group: assembly + quantity received (>= 1)', async () => {
      const path = `/inward-receipts/${rid()}/equipment-groups`;
      await eachMissing(path, f.purchase, { assembly_id: f.assemblyId, quantity_received: 1 }, [
        ['assembly_id', /Assembly is required/],
        ['quantity_received', /Quantity received is required/],
      ]);
      fails(await api('post', path, f.purchase, { assembly_id: f.assemblyId, quantity_received: 0 }), 400, /quantity_received/i);
    });

    it('expand group: store location + custodian', async () => {
      await eachMissing(`/equipment-groups/${rid()}/expand`, f.purchase, { location_id: f.custodyLocationId, custodian_id: f.purchase }, [
        ['location_id', /Location is required/],
        ['custodian_id', /Custodian is required/],
      ]);
    });

    it('unit photo: file + file name', async () => {
      await eachMissing(`/equipment-units/${rid()}/photos`, f.purchase, { file_uri: '/api/uploads/x', file_name: 'unit.jpg' }, [
        ['file_uri', /File document is required/, true],
        ['file_name', /File name is required/, true],
      ]);
    });

    it('assign engineer: engineer', async () => {
      await eachMissing(`/jobs/${rid()}/assign`, f.purchase, { engineer_id: f.engineer }, [
        ['engineer_id', /Engineer is required/],
      ]);
    });

    it('repeat link: original job + return reason', async () => {
      await eachMissing(`/jobs/${rid()}/repeat-link`, f.purchase, { repeat_of_job_id: rid(), return_reason: 'failed again' }, [
        ['repeat_of_job_id', /Repeat of job is required/],
        ['return_reason', /Return reason is required/, true],
      ]);
    });
  });

  // ---------------------------------------------------------------- BR-03

  describe('BR-03 inspection + material (DTO level)', () => {
    it('pause inspection: pause reason', async () => {
      await eachMissing(`/inspection-sessions/${rid()}/pause`, f.engineer, { pause_reason: 'waiting for a part' }, [
        ['pause_reason', /Pause reason is required/, true],
      ]);
    });

    it('inspection media: type, file, file name', async () => {
      await eachMissing(`/inspection-reports/${rid()}/media`, f.engineer, { media_type: 'PHOTO', file_uri: '/api/uploads/x', file_name: 'a.jpg' }, [
        ['media_type', /Media type is required/],
        ['file_uri', /File document is required/, true],
        ['file_name', /File name is required/, true],
      ]);
    });

    it('submit inspection report: description + outcome', async () => {
      await eachMissing(`/inspection-reports/${rid()}/submit`, f.engineer, { inspection_description: 'IGBT shorted', outcome: 'REPAIR_REQUIRED' }, [
        ['inspection_description', /Inspection description is required/, true],
        ['outcome', /Outcome is required/],
      ]);
    });

    it('review inspection report: decision; a comment to RETURN (not to ACCEPT)', async () => {
      const path = `/inspection-reports/${rid()}/review`;
      fails(await api('post', path, f.purchase, {}), 400, /Decision is required/);
      fails(await api('post', path, f.purchase, { decision: 'RETURN' }), 400, /comment is required to return/);
      fails(await api('post', path, f.purchase, { decision: 'RETURN', comment: '   ' }), 400, /comment is required to return/);
      // ACCEPT without a comment passes validation (it fails later only because the report does not exist).
      expect((await api('post', path, f.purchase, { decision: 'ACCEPT' })).status).not.toBe(400);
    });

    it('material request: priority; a reason when a required-by date is given', async () => {
      const path = `/jobs/${rid()}/material-requests`;
      fails(await api('post', path, f.engineer, {}), 400, /Priority is required/);
      fails(await api('post', path, f.engineer, { priority: 'NORMAL', required_by_date: '2026-12-31' }), 400, /Required-by reason is required/);
      fails(await api('post', path, f.engineer, { priority: 'NORMAL', required_by_date: '2026-12-31', required_by_reason: ' ' }), 400, /Required-by reason is required/);
    });

    it('material line: item + quantity (> 0); a preference reason with a preferred make / part number', async () => {
      const path = `/material-requests/${rid()}/lines`;
      await eachMissing(path, f.engineer, { item_bridge_id: rid(), quantity: 2 }, [
        ['item_bridge_id', /Item bridge is required/],
        ['quantity', /Quantity is required/],
      ]);
      fails(await api('post', path, f.engineer, { item_bridge_id: rid(), quantity: 0 }), 400, /quantity must be a positive number/);
      for (const pref of [{ preferred_manufacturer: 'Semikron' }, { preferred_part_number: 'SKM100' }]) {
        fails(await api('post', path, f.engineer, { item_bridge_id: rid(), quantity: 1, ...pref }), 400, /Preference reason is required/);
        fails(await api('post', path, f.engineer, { item_bridge_id: rid(), quantity: 1, ...pref, preference_reason: '  ' }), 400, /Preference reason is required/);
      }
    });

    it('change request: reason + proposed change; review: decision', async () => {
      await eachMissing(`/material-requests/${rid()}/change-requests`, f.engineer, { change_reason: 'need 2 more', proposed_change: { kind: 'QUANTITY' } }, [
        ['change_reason', /Change reason is required/, true],
        ['proposed_change', /Proposed change is required/],
      ]);
      fails(await api('post', `/material-requests/${rid()}/change-requests/${rid()}/review`, f.purchase, {}), 400, /Decision is required/);
    });
  });

  // ---------------------------------------------------------------- Masters

  describe('Masters (DTO level)', () => {
    it('item: name, UOM, use case, duplicate review note (+ type / class / stock flag)', async () => {
      await eachMissing('/masters/items', f.purchase, {
        item_code: '999999999999', record_type: 'ITEM', standard_name: 'Capacitor', cc: '01', ss: '01', tt: '01',
        base_uom: 'NOS', use_case: 'DC bus', stock_flag: 'STOCK', duplicate_review_note: 'checked',
      }, [
        ['record_type', /Record type is required/],
        ['standard_name', /Standard name is required/, true],
        ['base_uom', /Base UOM is required/, true],
        ['use_case', /Use case is required/, true],
        ['stock_flag', /Stock flag is required/],
        ['duplicate_review_note', /Duplicate review note is required/, true],
      ]);
    });

    it('assembly: name, type, core function, BOM status, repairable / saleable, duplicate review note', async () => {
      await eachMissing('/masters/assemblies', f.purchase, {
        assembly_code: '999999999999', standard_name: 'Drive card', cc: '01', ss: '01', tt: '01', assembly_type: 'DRIVE',
        core_function: 'motor control', bom_status: 'UNKNOWN', repairable: true, saleable: false, duplicate_review_note: 'checked',
      }, [
        ['standard_name', /Standard name is required/, true],
        ['assembly_type', /Assembly type is required/],
        ['core_function', /Core function is required/, true],
        ['bom_status', /Bom status is required/i],
        ['repairable', /Repairable is required/],
        ['saleable', /Saleable is required/],
        ['duplicate_review_note', /Duplicate review note is required/, true],
      ]);
    });

    it('BOM line: item, quantity per (> 0), UOM', async () => {
      const path = `/masters/assemblies/${rid()}/bom`;
      await eachMissing(path, f.purchase, { item_id: rid(), qty_per: 2, uom: 'NOS' }, [
        ['item_id', /Item is required/],
        ['qty_per', /Qty per is required/],
        ['uom', /UOM is required/, true],
      ]);
      fails(await api('post', path, f.purchase, { item_id: rid(), qty_per: 0, uom: 'NOS' }), 400, /Quantity per assembly must be more than 0/);
    });
  });

  // ---------------------------------------------------------------- rules that need a real job

  describe('service-level rules (one real job)', () => {
    const s: Record<string, any> = {};

    beforeAll(async () => {
      const jin = ok(await api('post', '/inward-receipts', f.purchase, {
        customer_id: f.customerId, receipt_at: new Date().toISOString(), receipt_channel: 'WALK_IN', customer_dc_number: `DC-MSI-${RUN}`,
      }));
      const g = ok(await api('post', `/inward-receipts/${jin.id}/equipment-groups`, f.purchase, { assembly_id: f.assemblyId, quantity_received: 1 }));
      const ex = ok(await api('post', `/equipment-groups/${g.id}/expand`, f.purchase, { location_id: f.custodyLocationId, custodian_id: f.purchase }));
      const unit = ex.units[0].id;
      ok(await api('post', `/equipment-units/${unit}/photos`, f.purchase, { file_uri: `s3://it/msi-${unit}.jpg`, file_name: 'unit.jpg' }));
      s.job = ok(await api('post', `/equipment-units/${unit}/verify`, f.purchase)).job;
      ok(await api('post', `/jobs/${s.job.id}/assign`, f.purchase, { engineer_id: f.engineer }));
    });

    it('reassigning a job needs a reassignment reason (missing or blank)', async () => {
      fails(await api('post', `/jobs/${s.job.id}/assign`, f.purchase, { engineer_id: f.engineer }), 400, /Reassignment reason is required/);
      fails(await api('post', `/jobs/${s.job.id}/assign`, f.purchase, { engineer_id: f.engineer, reassignment_reason: '   ' }), 400, /Reassignment reason is required/);
    });

    it('a returned report resubmitted as a new version needs an amendment reason', async () => {
      ok(await api('post', `/jobs/${s.job.id}/custody-ack`, f.engineer, {}));
      const report = ok(await api('post', `/jobs/${s.job.id}/inspection-reports`, f.engineer));
      ok(await api('post', `/inspection-reports/${report.id}/media`, f.engineer, { media_type: 'PHOTO', file_uri: `s3://it/msi-r-${report.id}.jpg`, file_name: 'r.jpg' }));
      // E1 (14 Dec 2026): no inspection timer started on this assignment = the report can't be submitted.
      fails(await api('post', `/inspection-reports/${report.id}/submit`, f.engineer, { inspection_description: 'IGBT shorted', outcome: 'REPAIR_REQUIRED' }),
        400, /Start the inspection timer before submitting the inspection report/);
      const sess = ok(await api('post', `/jobs/${s.job.id}/inspection-sessions`, f.engineer));
      ok(await api('post', `/inspection-sessions/${sess.id}/stop`, f.engineer));
      // v0 needs no amendment reason.
      ok(await api('post', `/inspection-reports/${report.id}/submit`, f.engineer, { inspection_description: 'IGBT shorted', outcome: 'REPAIR_REQUIRED' }));
      ok(await api('post', `/inspection-reports/${report.id}/review`, f.purchase, { decision: 'RETURN', comment: 'add the gate driver reading' }));
      const v1 = { inspection_description: 'IGBT shorted; gate driver reading added', outcome: 'REPAIR_REQUIRED' };
      fails(await api('post', `/inspection-reports/${report.id}/submit`, f.engineer, v1), 400, /Amendment reason is required/);
      fails(await api('post', `/inspection-reports/${report.id}/submit`, f.engineer, { ...v1, amendment_reason: '  ' }), 400, /Amendment reason is required/);
      ok(await api('post', `/inspection-reports/${report.id}/submit`, f.engineer, { ...v1, amendment_reason: 'gate driver reading' }));
    });
  });
});
