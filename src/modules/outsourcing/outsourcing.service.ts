import { listOrder } from '../../common/list-sort';
import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import type { PoolClient } from 'pg';
import { PgService } from '../../common/database/pg.service';
import { Br07Service } from '../br07/br07.service';
import { likeTerm, paging } from '../purchase-desk/purchase-desk.service';
import {
  CancelOutsourcingDto, CreateExternalEngineerDto, ExternalInspectionDto, ExternalPartsDto, CreateExternalWorkDto, CreateOutsourcingDto, EngineerWorkQueryDto,
  ExternalEngineerListQueryDto, OUTSOURCE_STATUSES,
  OutsourcingListQueryDto, OutsourcingProgressDto, ReceiveOutsourcingDto, ShipOutsourcingDto, UpdateExternalEngineerDto, VendorInvoiceDto,
} from './dto/outsourcing.dto';

interface Actor { id: string; role: string; companyId: string }

const MONEY = ['agreed_cost_paise', 'vendor_invoice_amount_paise', 'external_cost_paise'] as const;

/** One row per send-out with job / customer / equipment / vendor and actor names. `o` = br02_job_outsourcings. */
const ROW_SQL = `
  SELECT o.id, o.job_id, sj.job_number, sj.status AS job_status, c.customer_name, a.assembly_name, u.serial_number,
         o.vendor_id, o.vendor_name_snapshot AS vendor_name, s.supplier_code AS vendor_code,
         o.external_engineer_id, xe.full_name AS external_engineer_name, o.reason,
         to_char(o.expected_return_date, 'YYYY-MM-DD') AS expected_return_date, o.status,
         (o.status IN ('SENT','IN_PROGRESS') AND o.expected_return_date < br08_local_today(o.company_id)) AS overdue,
         o.challan_number, to_char(o.challan_date, 'YYYY-MM-DD') AS challan_date, o.carrier_name, o.carrier_reference,
         o.created_at, cb.full_name AS created_by_name, o.dispatched_at, db.full_name AS dispatched_by_name,
         o.in_progress_at, o.progress_note, o.received_at, rb.full_name AS received_by_name, o.received_condition,
         o.vendor_return_reference, o.vendor_invoice_number, to_char(o.vendor_invoice_date, 'YYYY-MM-DD') AS vendor_invoice_date,
         o.cancelled_at, o.cancel_reason,
         o.agreed_cost_paise::text AS agreed_cost_paise, o.vendor_invoice_amount_paise::text AS vendor_invoice_amount_paise,
         CASE WHEN o.status IN ('SENT','IN_PROGRESS','RECEIVED_BACK')
              THEN COALESCE(o.vendor_invoice_amount_paise, o.agreed_cost_paise)::text END AS external_cost_paise`;
const FROM_SQL = `
    FROM br02_job_outsourcings o
    JOIN service_jobs sj ON sj.id = o.job_id
    LEFT JOIN inward_receipts ir ON ir.id = sj.inward_id
    LEFT JOIN customers c ON c.id = ir.customer_id
    LEFT JOIN inward_equipment_units u ON u.id = sj.unit_id
    LEFT JOIN inward_equipment_groups g ON g.id = u.group_id
    LEFT JOIN assemblies a ON a.id = g.assembly_id
    LEFT JOIN fdn_suppliers s ON s.id = o.vendor_id
    LEFT JOIN br02_external_engineers xe ON xe.id = o.external_engineer_id
    LEFT JOIN employees cb ON cb.id = o.created_by_id
    LEFT JOIN employees db ON db.id = o.dispatched_by_id
    LEFT JOIN employees rb ON rb.id = o.received_by_id`;

/**
 * External vendor (outsourcing) flow, migration 052. PURCHASE does every step; MANAGEMENT reads without money (the product-owner
 * rule for supplier cost, 28 Nov 2026). The DB functions / guard trigger own the rules (status moves, challan numbering,
 * immutability); this service checks the company, runs them in one transaction and writes the audit row (which raises alerts).
 */
@Injectable()
export class OutsourcingService {
  constructor(private readonly pg: PgService, private readonly br07: Br07Service) {}

  private moneyVisible(actor: Actor) { return actor.role === 'PURCHASE'; }

  private strip<T extends Record<string, unknown>>(row: T, actor: Actor): T {
    if (this.moneyVisible(actor)) return row;
    const out: Record<string, unknown> = { ...row };
    for (const k of MONEY) out[k] = null;
    return out as T;
  }

  private async tx<T>(fn: (c: PoolClient) => Promise<T>): Promise<T> {
    try { return await this.pg.tx(fn); } catch (e) {
      if (e instanceof NotFoundException || e instanceof ForbiddenException || e instanceof BadRequestException) throw e;
      const m = (e as Error).message || 'The change could not be saved.';
      throw new BadRequestException(m);
    }
  }

  private async audit(c: PoolClient, actor: Actor, id: string, action: string, before: unknown, after: unknown) {
    await c.query(
      `INSERT INTO activity_audit_log(company_id,actor_id,entity_table,entity_id,action,before_state,after_state)
       VALUES ($1,$2,'br02_job_outsourcings',$3,$4,$5,$6)`, [actor.companyId, actor.id, id, action, before ?? null, after ?? null]);
  }

  private async lock(c: PoolClient, id: string, actor: Actor) {
    const r = (await c.query(`SELECT * FROM br02_job_outsourcings WHERE id=$1 FOR UPDATE`, [id])).rows[0];
    if (!r) throw new NotFoundException('Send-out not found.');
    if (r.company_id !== actor.companyId) throw new ForbiddenException('This send-out belongs to another company.');
    return r;
  }

  private async jobOf(c: { query: (sql: string, args: unknown[]) => Promise<{ rows: any[] }> }, jobId: string, actor: Actor) {
    const j = (await c.query(`SELECT id, company_id, job_number, status FROM service_jobs WHERE id=$1`, [jobId])).rows[0];
    if (!j) throw new NotFoundException('Job not found.');
    if (j.company_id !== actor.companyId) throw new ForbiddenException('This job belongs to another company.');
    return j;
  }

  /** Small state snapshot for the audit row (job_id lets the job's last-activity read find it). */
  private snap(r: Record<string, unknown>) {
    return {
      job_id: r.job_id, vendor_id: r.vendor_id, status: r.status, challan_number: r.challan_number ?? null,
      expected_return_date: r.expected_return_date, agreed_cost_paise: r.agreed_cost_paise != null ? String(r.agreed_cost_paise) : null,
      vendor_invoice_number: r.vendor_invoice_number ?? null,
      vendor_invoice_amount_paise: r.vendor_invoice_amount_paise != null ? String(r.vendor_invoice_amount_paise) : null,
    };
  }

  // ---------------------------------------------------------------- writes
  async plan(jobId: string, dto: CreateOutsourcingDto, actor: Actor) {
    const id = await this.tx(async (c) => {
      const job = await this.jobOf(c, jobId, actor);
      await c.query(`SELECT 1 FROM service_jobs WHERE id=$1 FOR UPDATE`, [jobId]);
      const today = (await c.query(`SELECT br08_local_today($1)::text AS d`, [actor.companyId])).rows[0].d;
      if (dto.expected_return_date < today) throw new BadRequestException('Expected return date cannot be in the past.');
      // 053: assigning the job to an external engineer = a send-out to that engineer's vendor.
      let engineer: { id: string; vendor_id: string; full_name: string; is_active: boolean } | undefined;
      if (dto.external_engineer_id) {
        engineer = (await c.query(`SELECT id, vendor_id, full_name, is_active FROM br02_external_engineers WHERE id=$1 AND company_id=$2`,
          [dto.external_engineer_id, actor.companyId])).rows[0];
        if (!engineer) throw new BadRequestException('External engineer not found.');
        if (!engineer.is_active) throw new BadRequestException('This external engineer is inactive.');
        if (dto.vendor_id && dto.vendor_id !== engineer.vendor_id) {
          throw new BadRequestException("The send-out must go to the external engineer's own vendor.");
        }
      }
      const vendorId = engineer?.vendor_id ?? dto.vendor_id;
      const vendor = (await c.query(`SELECT id, legal_name, status, is_service_subcontractor FROM fdn_suppliers WHERE id=$1`, [vendorId])).rows[0];
      if (!vendor) throw new BadRequestException('External vendor not found.');
      if (vendor.status !== 'ACTIVE' || !vendor.is_service_subcontractor) {
        throw new BadRequestException('The vendor must be an active supplier marked as a service subcontractor.');
      }
      const blocker = (await c.query(`SELECT br02_job_outsource_blocker($1) AS b`, [jobId])).rows[0].b;
      if (blocker) throw new BadRequestException(blocker);
      const row = (await c.query(
        `INSERT INTO br02_job_outsourcings(company_id, job_id, vendor_id, vendor_name_snapshot, reason, expected_return_date,
                                           agreed_cost_paise, created_by_id, external_engineer_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *`,
        [actor.companyId, job.id, vendor.id, vendor.legal_name, dto.reason.trim(), dto.expected_return_date, dto.agreed_cost_paise, actor.id,
          engineer?.id ?? null])).rows[0];
      await this.audit(c, actor, row.id, 'BR02_OUTSOURCE_PLANNED', null, {
        ...this.snap(row), reason: row.reason,
        ...(engineer ? { external_engineer_id: engineer.id, external_engineer_name: engineer.full_name } : {}),
      });
      // 063: the external engineer becomes the job's engineer (an EXTERNAL assignment; Purchase acts for them on every step)
      if (engineer) await this.assignExternal(c, job.id, engineer, dto.reason.trim(), actor);
      return row.id as string;
    });
    return this.get(id, actor);
  }

  async ship(id: string, dto: ShipOutsourcingDto, actor: Actor) {
    await this.tx(async (c) => {
      const before = await this.lock(c, id, actor);
      await c.query(`SELECT br02_outsource_ship($1,$2,$3,$4)`, [id, actor.id, dto.carrier_name.trim(), dto.carrier_reference ?? null]);
      const after = (await c.query(`SELECT * FROM br02_job_outsourcings WHERE id=$1`, [id])).rows[0];
      await this.audit(c, actor, id, 'BR02_OUTSOURCE_SENT', this.snap(before),
        { ...this.snap(after), job_status: 'OUTSOURCED', previous_job_status: after.previous_job_status });
    });
    return this.get(id, actor);
  }

  async markInProgress(id: string, dto: OutsourcingProgressDto, actor: Actor) {
    await this.tx(async (c) => {
      const before = await this.lock(c, id, actor);
      if (before.status !== 'SENT') throw new BadRequestException('Only a job sent to the vendor can be marked in progress.');
      const after = (await c.query(
        `UPDATE br02_job_outsourcings SET status='IN_PROGRESS', in_progress_at=now(), in_progress_by_id=$2, progress_note=$3
          WHERE id=$1 RETURNING *`, [id, actor.id, dto.note?.trim() || null])).rows[0];
      await this.audit(c, actor, id, 'BR02_OUTSOURCE_IN_PROGRESS', this.snap(before), { ...this.snap(after), note: after.progress_note });
    });
    return this.get(id, actor);
  }

  async receive(id: string, dto: ReceiveOutsourcingDto, actor: Actor) {
    await this.tx(async (c) => {
      const before = await this.lock(c, id, actor);
      await c.query(`SELECT br02_outsource_receive($1,$2,$3,$4)`, [id, actor.id, dto.condition.trim(), dto.vendor_return_reference ?? null]);
      const after = (await c.query(`SELECT * FROM br02_job_outsourcings WHERE id=$1`, [id])).rows[0];
      await this.audit(c, actor, id, 'BR02_OUTSOURCE_RECEIVED', this.snap(before),
        { ...this.snap(after), condition: after.received_condition, job_status: after.previous_job_status });
    });
    return this.get(id, actor);
  }

  async recordVendorInvoice(id: string, dto: VendorInvoiceDto, actor: Actor) {
    await this.tx(async (c) => {
      const before = await this.lock(c, id, actor);
      if (before.vendor_invoice_number) throw new BadRequestException('The vendor invoice is already recorded for this send-out.');
      const after = (await c.query(
        `UPDATE br02_job_outsourcings SET vendor_invoice_number=$2, vendor_invoice_date=$3, vendor_invoice_amount_paise=$4,
                vendor_invoice_recorded_by_id=$5, vendor_invoice_recorded_at=now()
          WHERE id=$1 RETURNING *`, [id, dto.invoice_number.trim(), dto.invoice_date, dto.amount_paise, actor.id])).rows[0];
      await this.audit(c, actor, id, 'BR02_OUTSOURCE_VENDOR_INVOICE', this.snap(before), this.snap(after));
    });
    return this.get(id, actor);
  }

  async cancel(id: string, dto: CancelOutsourcingDto, actor: Actor) {
    await this.tx(async (c) => {
      const before = await this.lock(c, id, actor);
      if (before.status !== 'PLANNED') throw new BadRequestException('Only a send-out that has not been shipped can be cancelled.');
      if (before.external_engineer_id) {
        // 063: cancelling the external engineer's send-out ends their assignment (the job is then assigned again)
        const a = (await c.query(
          `SELECT id FROM job_assignments WHERE job_id=$1 AND is_current AND external_engineer_id=$2 FOR UPDATE`,
          [before.job_id, before.external_engineer_id])).rows[0];
        if (a) {
          if (await this.partsHeld(c, a.id)) {
            throw new BadRequestException('The external engineer still holds parts issued on this job: record them used or return them to stock first.');
          }
          await c.query(`UPDATE job_assignments SET is_current=false WHERE id=$1`, [a.id]);
        }
      }
      const after = (await c.query(
        `UPDATE br02_job_outsourcings SET status='CANCELLED', cancelled_at=now(), cancelled_by_id=$2, cancel_reason=$3
          WHERE id=$1 RETURNING *`, [id, actor.id, dto.reason.trim()])).rows[0];
      await this.audit(c, actor, id, 'BR02_OUTSOURCE_CANCELLED', this.snap(before), { ...this.snap(after), reason: after.cancel_reason });
    });
    return this.get(id, actor);
  }

  // ---------------------------------------------------------------- external engineers (053)
  private engineerSelect = `
    SELECT x.id, x.engineer_code, x.full_name, x.mobile, x.email, x.vendor_id, s.legal_name AS vendor_name, s.supplier_code AS vendor_code,
           (s.status = 'ACTIVE' AND s.is_service_subcontractor) AS vendor_ok, x.skills, x.is_active,
           (SELECT count(*)::int FROM br02_job_outsourcings o WHERE o.external_engineer_id = x.id
             AND o.status IN ('PLANNED','SENT','IN_PROGRESS')) AS open_jobs,
           x.created_at, cb.full_name AS created_by_name, x.updated_at
      FROM br02_external_engineers x
      JOIN fdn_suppliers s ON s.id = x.vendor_id
      LEFT JOIN employees cb ON cb.id = x.created_by_id`;

  private engineerAudit(c: PoolClient, actor: Actor, id: string, action: string, before: unknown, after: unknown) {
    return c.query(
      `INSERT INTO activity_audit_log(company_id,actor_id,entity_table,entity_id,action,before_state,after_state)
       VALUES ($1,$2,'br02_external_engineers',$3,$4,$5,$6)`, [actor.companyId, actor.id, id, action, before ?? null, after ?? null]);
  }

  private mapEngineerErr(e: unknown): never {
    if ((e as { code?: string }).code === '23505') {
      throw new BadRequestException('An external engineer with this mobile number already exists.');
    }
    throw e;
  }

  async listEngineers(q: ExternalEngineerListQueryDto, actor: Actor) {
    const { page, pageSize, offset } = paging(q);
    const where = `x.company_id=$1 AND ($2::text IS NULL OR x.full_name ILIKE $2 OR x.engineer_code ILIKE $2 OR x.mobile ILIKE $2
                     OR s.legal_name ILIKE $2 OR x.skills ILIKE $2)
                   AND ($3::boolean IS NULL OR x.is_active = $3) AND ($4::uuid IS NULL OR x.vendor_id = $4)`;
    const args = [actor.companyId, likeTerm(q.search), q.active ?? null, q.vendor_id ?? null];
    const [rows, total] = await Promise.all([
      this.pg.query(`${this.engineerSelect} WHERE ${where} ORDER BY ${listOrder(q.sort, { at: 'GREATEST(x.created_at, x.updated_at)', id: 'x.id' })} LIMIT $5 OFFSET $6`,
        [...args, pageSize, offset]),
      this.pg.query(`SELECT count(*)::int AS n FROM br02_external_engineers x JOIN fdn_suppliers s ON s.id = x.vendor_id WHERE ${where}`, args),
    ]);
    return { rows: rows.rows, total: total.rows[0].n, page, page_size: pageSize };
  }

  async getEngineer(id: string, actor: Actor) {
    const r = (await this.pg.query(`${this.engineerSelect} WHERE x.id=$1 AND x.company_id=$2`, [id, actor.companyId])).rows[0];
    if (!r) throw new NotFoundException('External engineer not found.');
    return r;
  }

  async createEngineer(dto: CreateExternalEngineerDto, actor: Actor) {
    const id = await this.tx(async (c) => {
      try {
        const row = (await c.query(
          `INSERT INTO br02_external_engineers(company_id, engineer_code, full_name, mobile, email, vendor_id, skills, created_by_id)
           VALUES ($1,'pending',$2,$3,$4,$5,$6,$7) RETURNING *`,
          [actor.companyId, dto.full_name.trim(), dto.mobile.trim(), dto.email?.trim() || null, dto.vendor_id, dto.skills?.trim() || null, actor.id])).rows[0];
        await this.engineerAudit(c, actor, row.id, 'BR02_EXTERNAL_ENGINEER_CREATED', null, row);
        return row.id as string;
      } catch (e) { this.mapEngineerErr(e); }
    });
    return this.getEngineer(id, actor);
  }

  async updateEngineer(id: string, dto: UpdateExternalEngineerDto, actor: Actor) {
    await this.tx(async (c) => {
      const before = (await c.query(`SELECT * FROM br02_external_engineers WHERE id=$1 FOR UPDATE`, [id])).rows[0];
      if (!before || before.company_id !== actor.companyId) throw new NotFoundException('External engineer not found.');
      const next = {
        full_name: dto.full_name !== undefined ? dto.full_name.trim() : before.full_name,
        mobile: dto.mobile !== undefined ? dto.mobile.trim() : before.mobile,
        email: dto.email !== undefined ? (dto.email?.trim() || null) : before.email,
        vendor_id: dto.vendor_id ?? before.vendor_id,
        skills: dto.skills !== undefined ? (dto.skills?.trim() || null) : before.skills,
        is_active: dto.is_active ?? before.is_active,
      };
      try {
        const after = (await c.query(
          `UPDATE br02_external_engineers SET full_name=$2, mobile=$3, email=$4, vendor_id=$5, skills=$6, is_active=$7, updated_by_id=$8
            WHERE id=$1 RETURNING *`,
          [id, next.full_name, next.mobile, next.email, next.vendor_id, next.skills, next.is_active, actor.id])).rows[0];
        const changed = Object.keys(next).filter((k) => String((before as any)[k]) !== String((after as any)[k]));
        if (changed.length) {
          await this.engineerAudit(c, actor, id, 'BR02_EXTERNAL_ENGINEER_UPDATED',
            Object.fromEntries(changed.map((k) => [k, (before as any)[k]])), Object.fromEntries(changed.map((k) => [k, (after as any)[k]])));
        }
      } catch (e) { this.mapEngineerErr(e); }
    });
    return this.getEngineer(id, actor);
  }



  // ---------------------------------------------------------------- the external engineer's official path (063)
  /** Parts issued on an assignment and not yet used / returned (a reassignment would strand them). */
  private async partsHeld(c: PoolClient, assignmentId: string): Promise<boolean> {
    const r = (await c.query(
      `SELECT COALESCE(sum(issued_quantity - consumed_quantity - returned_quantity - return_pending_quantity), 0) > 0 AS held
         FROM br07_material_issues WHERE assignment_id=$1 AND issue_status <> 'PENDING_POST'`, [assignmentId])).rows[0];
    return !!r.held;
  }

  /** The external engineer becomes the job's current engineer: an EXTERNAL job_assignments row (accepted at once, engineer_id = the
   *  Purchase user, who acts for them). The previous engineer's assignment ends (refused while they still hold parts). */
  private async assignExternal(c: PoolClient, jobId: string, engineer: { id: string; full_name: string }, reason: string, actor: Actor) {
    const cur = (await c.query(`SELECT id, engineer_id, external_engineer_id FROM job_assignments WHERE job_id=$1 AND is_current FOR UPDATE`, [jobId])).rows[0];
    if (cur) {
      if (await this.partsHeld(c, cur.id)) {
        throw new BadRequestException('The current engineer still holds parts issued on this job: record them used or return them to stock first.');
      }
      await c.query(`UPDATE job_assignments SET is_current=false WHERE id=$1`, [cur.id]);
    }
    const a = (await c.query(
      `INSERT INTO job_assignments (company_id, job_id, assigned_by_id, engineer_id, response, responded_at, reassignment_reason, external_engineer_id)
       VALUES ($1,$2,$3,$3,'ACCEPTED',now(),$4,$5) RETURNING *`,
      [actor.companyId, jobId, actor.id, cur ? `Assigned to external engineer ${engineer.full_name}: ${reason}` : null, engineer.id])).rows[0];
    await c.query(`UPDATE service_jobs SET status='ASSIGNED' WHERE id=$1 AND status NOT IN ('OUTSOURCED','ON_HOLD','CLOSED','CANCELLED')`, [jobId]);
    await c.query(
      `INSERT INTO activity_audit_log(company_id,actor_id,entity_table,entity_id,action,before_state,after_state)
       VALUES ($1,$2,'job_assignments',$3,'BR02_JOB_ASSIGNED_EXTERNAL',$4,$5)`,
      [actor.companyId, actor.id, a.id, cur ? { assignment_id: cur.id, engineer_id: cur.engineer_id, external_engineer_id: cur.external_engineer_id } : null,
        { ...a, job_id: jobId, external_engineer_name: engineer.full_name }]);
  }

  /** Locks the send-out and checks it is the external engineer's live path on the job (else a plain reason). */
  private async externalPath(c: PoolClient, id: string, actor: Actor) {
    const o = await this.lock(c, id, actor);
    const job = (await c.query(`SELECT id, status FROM service_jobs WHERE id=$1 FOR UPDATE`, [o.job_id])).rows[0];
    const a = (await c.query(
      `SELECT a.id, a.external_engineer_id, xe.full_name FROM job_assignments a
         LEFT JOIN br02_external_engineers xe ON xe.id = a.external_engineer_id
        WHERE a.job_id=$1 AND a.is_current AND a.response='ACCEPTED'`, [o.job_id])).rows[0];
    const why = this.pathBlocker(o, job.status, a?.external_engineer_id ?? null);
    if (why) throw new BadRequestException(why);
    return { o, job, assignmentId: a.id as string, engineerName: a.full_name as string };
  }

  private pathBlocker(o: { external_engineer_id: string | null; status: string }, jobStatus: string, currentExternal: string | null): string | null {
    if (!o.external_engineer_id) return 'This send-out has no named external engineer: their work is recorded only on an external engineer\'s send-out.';
    if (o.status === 'CANCELLED') return 'This send-out was cancelled.';
    if (jobStatus === 'CLOSED' || jobStatus === 'CANCELLED') return `This job is ${jobStatus.toLowerCase()}.`;
    if (jobStatus === 'ON_HOLD') return 'This job is on hold: resume it first.';
    if (currentExternal !== o.external_engineer_id) return 'This external engineer is no longer the job\'s engineer.';
    return null;
  }

  /** Bridge rows (requestable catalogue) for the Item Master items, in the order given. */
  private async bridgeFor(c: PoolClient, itemIds: string[]) {
    const r = (await c.query(
      `SELECT b.id, b.br01_item_id, b.uom, b.approval_status, b.is_active, im.standard_name
         FROM br03_item_catalog_bridge b JOIN fdn_item_master im ON im.id = b.br01_item_id WHERE b.br01_item_id = ANY($1::uuid[])`, [itemIds])).rows;
    const by = new Map(r.map((x) => [x.br01_item_id, x]));
    return itemIds.map((id, n) => {
      const b = by.get(id);
      if (!b) throw new BadRequestException(`Part ${n + 1}: not found in the Item Master.`);
      if (b.approval_status !== 'APPROVED' || !b.is_active) {
        throw new BadRequestException(`Part ${n + 1} (${b.standard_name}) is not approved in the Item Master yet: approve it first (Stock › Items).`);
      }
      return b;
    });
  }

  /** A material request in the external engineer's name, sent and already in processing (Purchase entered it). */
  private async createParts(c: PoolClient, jobId: string, versionId: string, dto: ExternalPartsDto, engineerName: string, actor: Actor) {
    const bridges = await this.bridgeFor(c, dto.lines.map((l) => l.item_id));
    const num = (await c.query(`SELECT br03_next_request_number($1) AS n`, [actor.companyId])).rows[0].n;
    const mr = (await c.query(
      `INSERT INTO br03_material_requests (company_id, job_id, inspection_version_id, responsible_engineer_id, request_number, priority,
         required_by_date, required_by_reason) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`,
      [actor.companyId, jobId, versionId, actor.id, num, dto.priority ?? 'NORMAL', dto.required_by_date || null,
        dto.required_by_date ? dto.required_by_reason?.trim() || null : null])).rows[0];
    const lines: any[] = [];
    for (const [n, l] of dto.lines.entries()) {
      lines.push((await c.query(
        `INSERT INTO br03_material_request_lines (request_id, item_bridge_id, quantity, uom_snapshot, preferred_manufacturer,
           preferred_part_number, preference_reason, technical_note) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`,
        [mr.id, bridges[n].id, l.quantity, bridges[n].uom, l.preferred_manufacturer?.trim() || null, l.preferred_part_number?.trim() || null,
          l.preference_reason?.trim() || null, l.technical_note?.trim() || null])).rows[0]);
    }
    await c.query(
      `INSERT INTO br03_material_request_versions (request_id, version_no, change_action, changed_by_id, lines_snapshot) VALUES ($1,1,'SUBMIT',$2,$3)`,
      [mr.id, actor.id, JSON.stringify(lines)]);
    const after = (await c.query(
      `UPDATE br03_material_requests SET status='PROCESSING', submitted_at=now(), current_version_no=1,
              self_edit_deadline_at=now(), purchase_processing_started_at=now(), purchase_started_by_id=$2
        WHERE id=$1 RETURNING *`, [mr.id, actor.id])).rows[0];
    await c.query(
      `INSERT INTO activity_audit_log(company_id,actor_id,entity_table,entity_id,action,before_state,after_state)
       VALUES ($1,$2,'br03_material_requests',$3,'BR03_EXTERNAL_MATERIAL_REQUEST_RECORDED',NULL,$4)`,
      [actor.companyId, actor.id, mr.id, { ...after, lines: lines.length, external_engineer_name: engineerName }]);
    return after;
  }

  /** Purchase records the external engineer's inspection: a real inspection report version, accepted at once (Purchase entered it),
   *  so the job goes on to the quote with no in-house inspection; optional parts = a material request that drives sourcing. */
  async recordInspection(id: string, dto: ExternalInspectionDto, actor: Actor) {
    await this.tx(async (c) => {
      const { o, assignmentId, engineerName } = await this.externalPath(c, id, actor);
      let report = (await c.query(`SELECT * FROM br03_inspection_reports WHERE job_id=$1 FOR UPDATE`, [o.job_id])).rows[0];
      if (!report) {
        report = (await c.query(`INSERT INTO br03_inspection_reports (company_id, job_id, engineer_id) VALUES ($1,$2,$3) RETURNING *`,
          [actor.companyId, o.job_id, actor.id])).rows[0];
      }
      if (report.status === 'SUBMITTED') {
        throw new BadRequestException('An inspection report from the previous engineer is waiting for review: review it first (Inspection tab).');
      }
      for (const p of dto.photos) {
        await c.query(
          `INSERT INTO br03_inspection_media (report_id, version_id, job_id, media_type, file_uri, file_name, uploaded_by_id, customer_visible)
           VALUES ($1,NULL,$2,'PHOTO',$3,$4,$5,false)`, [report.id, o.job_id, p.file_uri, p.file_name.trim(), actor.id]);
      }
      const versionNo = report.status === 'DRAFT' ? 0 : report.current_version_no + 1;
      const v = (await c.query(
        `INSERT INTO br03_inspection_report_versions (report_id, version_no, assignment_id, engineer_id, inspection_description, outcome, amendment_reason)
         VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
        [report.id, versionNo, assignmentId, actor.id, dto.inspection_description.trim(), dto.outcome,
          versionNo === 0 ? null : (dto.amendment_reason?.trim() || `Inspected by external engineer ${engineerName}`)])).rows[0];
      await c.query(`UPDATE br03_inspection_report_versions SET version_status='ACCEPTED' WHERE id=$1`, [v.id]);
      await c.query(`INSERT INTO br03_inspection_reviews (version_id, reviewer_id, review_decision, review_comment) VALUES ($1,$2,'ACCEPT',$3)`,
        [v.id, actor.id, `Entered by Purchase for external engineer ${engineerName}`]);
      await c.query(
        `UPDATE br03_inspection_reports SET current_version_no=$2, status='ACCEPTED', latest_outcome=$3, updated_at=now() WHERE id=$1`,
        [report.id, versionNo, dto.outcome]);
      let mr: any = null;
      if (dto.parts) mr = await this.createParts(c, o.job_id, v.id, dto.parts, engineerName, actor);
      await c.query(
        `INSERT INTO activity_audit_log(company_id,actor_id,entity_table,entity_id,action,before_state,after_state)
         VALUES ($1,$2,'br03_inspection_report_versions',$3,'BR03_EXTERNAL_INSPECTION_RECORDED',NULL,$4)`,
        [actor.companyId, actor.id, v.id, { job_id: o.job_id, outsourcing_id: o.id, version_no: versionNo, outcome: dto.outcome,
          photos: dto.photos.length, material_request_id: mr?.id ?? null, external_engineer_id: o.external_engineer_id, external_engineer_name: engineerName }]);
    });
    return this.listWork(id, actor);
  }

  /** More parts the external engineer said are needed, after the inspection: another material request on the accepted inspection. */
  async recordParts(id: string, dto: ExternalPartsDto, actor: Actor) {
    await this.tx(async (c) => {
      const { o, engineerName } = await this.externalPath(c, id, actor);
      const v = (await c.query(
        `SELECT v.id FROM br03_inspection_report_versions v JOIN br03_inspection_reports r ON r.id = v.report_id
          JOIN job_assignments a ON a.id = v.assignment_id
          WHERE r.job_id=$1 AND v.version_status='ACCEPTED' AND a.external_engineer_id=$2 ORDER BY v.version_no DESC LIMIT 1`,
        [o.job_id, o.external_engineer_id])).rows[0];
      if (!v) throw new BadRequestException('Record the external engineer\'s inspection first.');
      await this.createParts(c, o.job_id, v.id, dto, engineerName, actor);
    });
    return this.listWork(id, actor);
  }

  private async externalJob(id: string, actor: Actor) {
    const o = (await this.pg.query(`SELECT * FROM br02_job_outsourcings WHERE id=$1`, [id])).rows[0];
    if (!o) throw new NotFoundException('Send-out not found.');
    if (o.company_id !== actor.companyId) throw new ForbiddenException('This send-out belongs to another company.');
    const st = (await this.pg.query(
      `SELECT sj.status, br02_job_external_engineer(sj.id) AS cur FROM service_jobs sj WHERE sj.id=$1`, [o.job_id])).rows[0];
    const why = this.pathBlocker(o, st.status, st.cur);
    if (why) throw new BadRequestException(why);
    return o;
  }

  async recordRepair(id: string, dto: import('../br07/dto/br07.dto').ExternalRepairDto, actor: Actor) {
    const o = await this.externalJob(id, actor);
    const why = await this.repairBlocker(o.job_id, o.external_engineer_id);
    if (why) throw new BadRequestException(why);
    await this.br07.recordExternalRepair(o.job_id, dto, actor);
    return this.listWork(id, actor);
  }

  async returnParts(id: string, issueId: string, dto: import('../br07/dto/br07.dto').RequestReturnDto, actor: Actor) {
    const o = await this.externalJob(id, actor);
    const i = (await this.pg.query(`SELECT job_id FROM br07_material_issues WHERE id=$1`, [issueId])).rows[0];
    if (!i || i.job_id !== o.job_id) throw new BadRequestException('Those parts were not issued on this job.');
    await this.br07.returnExternalParts(issueId, dto, actor);
    return this.listWork(id, actor);
  }

  async releaseForDispatch(id: string, dto: { note?: string }, actor: Actor) {
    const o = await this.externalJob(id, actor);
    await this.br07.dispatchRelease(o.job_id, dto, actor);
    return this.listWork(id, actor);
  }

  /** Why the external engineer's repair result can't be recorded now (inspection first; reserved parts handed over first). */
  private async repairBlocker(jobId: string, engineerId: string): Promise<string | null> {
    const r = (await this.pg.query(
      `SELECT EXISTS (SELECT 1 FROM br03_inspection_report_versions v JOIN br03_inspection_reports rr ON rr.id = v.report_id
                       JOIN job_assignments a ON a.id = v.assignment_id
                      WHERE rr.job_id=$1 AND v.version_status='ACCEPTED' AND a.external_engineer_id=$2) AS inspected,
              (SELECT count(*)::int FROM br05_material_reservations m WHERE m.job_id=$1 AND m.reservation_status='COMMITTED'
                 AND NOT EXISTS (SELECT 1 FROM br07_material_issues i WHERE i.br05_material_reservation_id = m.id)) AS to_issue,
              EXISTS (SELECT 1 FROM br07_dispatch_releases d WHERE d.job_id=$1) AS released`, [jobId, engineerId])).rows[0];
    if (r.released) return 'This job is already released for dispatch.';
    if (!r.inspected) return 'Record the external engineer\'s inspection first.';
    if (r.to_issue > 0) return `Issue the ${r.to_issue === 1 ? 'reserved part' : `${r.to_issue} reserved parts`} to the external engineer first.`;
    return null;
  }

  // ---------------------------------------------------------------- external engineer work entered by Purchase (062)
  private workSelect = `
    SELECT w.id, w.outsourcing_id, w.job_id, w.external_engineer_id, xe.full_name AS external_engineer_name,
           xe.engineer_code AS external_engineer_code, w.entry_kind, w.description, w.inspection_outcome, w.root_cause,
           w.parts_replaced_summary, w.item_id, im.item_code, im.standard_name AS item_name,
           CASE WHEN w.quantity IS NULL THEN NULL ELSE trim_scale(w.quantity)::text END AS quantity, w.uom,
           w.file_uri, w.file_name, w.media_type, w.recorded_by_id, e.full_name AS recorded_by_name, w.recorded_at
      FROM br02_external_work_entries w
      JOIN br02_external_engineers xe ON xe.id = w.external_engineer_id
      LEFT JOIN fdn_item_master im ON im.id = w.item_id
      LEFT JOIN employees e ON e.id = w.recorded_by_id`;

  /** Plain reason no work can be added to this send-out (same order as the 062 guard), else null. */
  private workBlocker(o: { external_engineer_id: string | null; status: string; job_status: string }): string | null {
    if (!o.external_engineer_id) return 'This send-out has no named external engineer, so there is no one to record work for.';
    if (o.status === 'CANCELLED') return 'This send-out was cancelled, so no work can be recorded on it.';
    if (o.job_status === 'CLOSED' || o.job_status === 'CANCELLED') return `This job is ${o.job_status.toLowerCase()}, so no work can be recorded on it.`;
    return null;
  }

  async listWork(id: string, actor: Actor) {
    const o = (await this.pg.query(
      `SELECT o.id, o.company_id, o.job_id, o.external_engineer_id, o.status, sj.status AS job_status, xe.full_name AS external_engineer_name
         FROM br02_job_outsourcings o JOIN service_jobs sj ON sj.id = o.job_id
         LEFT JOIN br02_external_engineers xe ON xe.id = o.external_engineer_id WHERE o.id=$1`, [id])).rows[0];
    if (!o) throw new NotFoundException('Send-out not found.');
    if (o.company_id !== actor.companyId) throw new ForbiddenException('This send-out belongs to another company.');
    const rows = (await this.pg.query(`${this.workSelect} WHERE w.outsourcing_id=$1 ORDER BY w.recorded_at, w.id`, [id])).rows;
    const blocker = actor.role === 'PURCHASE' ? this.workBlocker(o) : 'Only Purchase records an external engineer\'s work.';
    return {
      outsourcing_id: o.id, external_engineer_id: o.external_engineer_id, external_engineer_name: o.external_engineer_name ?? null,
      can_record: blocker == null, record_blocker: blocker, entries: rows,
      official: o.external_engineer_id ? await this.officialPath(o, actor) : null,
    };
  }


  /** The external engineer's official records on the job (063): inspection, parts requested / reserved / issued, repair result,
   *  release, and what Purchase can record next (each with the plain reason when it can't). */
  private async officialPath(o: { id: string; job_id: string; external_engineer_id: string; status: string; job_status: string }, actor: Actor) {
    const job = o.job_id;
    const [cur, insp, mrs, toIssue, issues, repair, rel] = await Promise.all([
      this.pg.query(`SELECT br02_job_external_engineer($1) AS x`, [job]),
      this.pg.query(
        `SELECT v.id, v.version_no, v.outcome, v.inspection_description, v.submitted_at, e.full_name AS recorded_by_name,
                (a.external_engineer_id = $2) AS by_this_engineer
           FROM br03_inspection_report_versions v JOIN br03_inspection_reports r ON r.id = v.report_id
           JOIN job_assignments a ON a.id = v.assignment_id LEFT JOIN employees e ON e.id = v.engineer_id
          WHERE r.job_id=$1 AND a.external_engineer_id IS NOT NULL ORDER BY v.version_no DESC LIMIT 1`, [job, o.external_engineer_id]),
      this.pg.query(
        `SELECT m.id, m.request_number, m.status, m.submitted_at,
                COALESCE((SELECT json_agg(json_build_object('item_code', b.item_code, 'item_name', b.item_name,
                          'quantity', trim_scale(l.quantity)::text, 'uom', l.uom_snapshot) ORDER BY l.created_at)
                            FROM br03_material_request_lines l JOIN br03_item_catalog_bridge b ON b.id = l.item_bridge_id
                           WHERE l.request_id = m.id), '[]'::json) AS lines
           FROM br03_material_requests m JOIN br03_inspection_report_versions v ON v.id = m.inspection_version_id
           JOIN job_assignments a ON a.id = v.assignment_id
          WHERE m.job_id=$1 AND a.external_engineer_id IS NOT NULL AND m.status <> 'WITHDRAWN' ORDER BY m.created_at`, [job]),
      this.pg.query(
        `SELECT m.id AS reservation_id, b.item_code, b.item_name, trim_scale(m.reserved_quantity)::text AS quantity, b.uom
           FROM br05_material_reservations m
           LEFT JOIN br05_stock_recheck_lines l ON l.id = m.stock_recheck_line_id
           LEFT JOIN br03_item_catalog_bridge b ON b.id = l.item_bridge_id
          WHERE m.job_id=$1 AND m.reservation_status='COMMITTED'
            AND NOT EXISTS (SELECT 1 FROM br07_material_issues i WHERE i.br05_material_reservation_id = m.id) ORDER BY m.created_at`, [job]),
      this.pg.query(
        `SELECT i.id, b.item_code, b.item_name, i.uom, trim_scale(i.issued_quantity)::text AS issued, trim_scale(i.consumed_quantity)::text AS used,
                trim_scale(i.returned_quantity)::text AS returned,
                trim_scale(i.issued_quantity - i.consumed_quantity - i.returned_quantity - i.return_pending_quantity)::text AS held,
                i.issue_status, i.posted_at AS issued_at
           FROM br07_material_issues i JOIN job_assignments a ON a.id = i.assignment_id
           LEFT JOIN br03_item_catalog_bridge b ON b.id = i.item_bridge_id
          WHERE i.job_id=$1 AND a.external_engineer_id IS NOT NULL ORDER BY i.created_at`, [job]),
      this.pg.query(
        `SELECT v.id, v.version_no, v.work_performed, v.root_cause, v.parts_replaced_summary, v.submitted_at, e.full_name AS recorded_by_name
           FROM br07_repair_report_versions v JOIN br07_repair_reports r ON r.id = v.report_id
           JOIN job_assignments a ON a.id = v.assignment_id LEFT JOIN employees e ON e.id = v.engineer_id
          WHERE r.job_id=$1 AND a.external_engineer_id IS NOT NULL ORDER BY v.version_no DESC LIMIT 1`, [job]),
      this.pg.query(`SELECT released_at FROM br07_dispatch_releases WHERE job_id=$1 LIMIT 1`, [job]),
    ]);
    const purchase = actor.role === 'PURCHASE';
    const path = this.pathBlocker(o, o.job_status, cur.rows[0].x);
    const only = purchase ? null : 'Only Purchase records an external engineer\'s work.';
    const inspected = !!insp.rows[0]?.by_this_engineer;
    const released = !!rel.rows[0];
    const inspectionBlocker = only ?? path ?? (released ? 'This job is already released for dispatch.' : null);
    const partsBlocker = only ?? path ?? (released ? 'This job is already released for dispatch.' : !inspected ? 'Record the external engineer\'s inspection first.' : null);
    const repairBlocker = only ?? path ?? (await this.repairBlocker(job, o.external_engineer_id));
    const returnBlocker = only ?? path;
    const releaseBlocker = only ?? (released ? 'This job is already released for dispatch.' : path ?? (await this.br07.externalReleaseBlocker(this.pg, job)));
    return {
      is_current_engineer: cur.rows[0].x === o.external_engineer_id,
      inspection: insp.rows[0] ? { ...insp.rows[0], by_this_engineer: undefined } : null,
      material_requests: mrs.rows,
      parts_to_issue: toIssue.rows,
      issues: issues.rows,
      repair: repair.rows[0] ?? null,
      dispatch_released_at: rel.rows[0]?.released_at ?? null,
      can_record_inspection: !inspectionBlocker, inspection_blocker: inspectionBlocker,
      can_add_parts: !partsBlocker, parts_blocker: partsBlocker,
      can_issue_parts: !only && !path && toIssue.rows.length > 0,
      can_record_repair: !repairBlocker, repair_blocker: repairBlocker,
      can_return_parts: !returnBlocker, return_blocker: returnBlocker,
      can_release: !releaseBlocker, release_blocker: releaseBlocker,
    };
  }

  async recordWork(id: string, dto: CreateExternalWorkDto, actor: Actor) {
    // 063: inspection, parts and the repair result are the job's OFFICIAL records now (they advance the job); notes of those kinds
    // would sit beside them and advance nothing, so only photos are added here (entries recorded before 063 stay listed).
    if (dto.entry_kind !== 'PHOTO') {
      throw new BadRequestException({
        INSPECTION: 'Record the inspection with "Record inspection & parts": it becomes the job\'s inspection report.',
        MATERIAL_NEED: 'Add parts with "Add parts needed": they become a material request that Purchase sources.',
        REPAIR_RESULT: 'Record the repair with "Record repair result": it becomes the job\'s repair report.',
      }[dto.entry_kind] ?? 'Only photos can be added here.');
    }
    await this.tx(async (c) => {
      const o = await this.lock(c, id, actor);
      const job = (await c.query(`SELECT status FROM service_jobs WHERE id=$1`, [o.job_id])).rows[0];
      const blocker = this.workBlocker({ external_engineer_id: o.external_engineer_id, status: o.status, job_status: job?.status });
      if (blocker) throw new BadRequestException(blocker);
      const k = dto.entry_kind;
      if (dto.item_id) {
        const it = (await c.query(`SELECT id FROM fdn_item_master WHERE id=$1`, [dto.item_id])).rows[0];
        if (!it) throw new BadRequestException('Item not found.');
      }
      const row = (await c.query(
        `INSERT INTO br02_external_work_entries(company_id, outsourcing_id, job_id, external_engineer_id, entry_kind, description,
           inspection_outcome, root_cause, parts_replaced_summary, item_id, quantity, uom, file_uri, file_name, media_type, recorded_by_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16) RETURNING *`,
        [actor.companyId, o.id, o.job_id, o.external_engineer_id, k, dto.description?.trim() || null,
          k === 'INSPECTION' ? dto.inspection_outcome : null,
          k === 'REPAIR_RESULT' ? dto.root_cause?.trim() || null : null,
          k === 'REPAIR_RESULT' ? dto.parts_replaced_summary?.trim() || null : null,
          k === 'MATERIAL_NEED' ? dto.item_id ?? null : null,
          k === 'MATERIAL_NEED' ? dto.quantity : null,
          k === 'MATERIAL_NEED' ? dto.uom?.trim() : null,
          k === 'PHOTO' ? dto.file_uri : null, k === 'PHOTO' ? dto.file_name?.trim() : null,
          k === 'PHOTO' ? (dto.media_type ?? 'PHOTO') : null, actor.id])).rows[0];
      await c.query(
        `INSERT INTO activity_audit_log(company_id,actor_id,entity_table,entity_id,action,before_state,after_state)
         VALUES ($1,$2,'br02_external_work_entries',$3,'BR02_EXTERNAL_WORK_RECORDED',NULL,$4)`,
        [actor.companyId, actor.id, row.id, { ...row, job_id: o.job_id, outsourcing_id: o.id }]);
    });
    return this.listWork(id, actor);
  }

  // ---------------------------------------------------------------- Management: work done, internal vs external (062)
  /**
   * Completed repair work per engineer in a date range (company timezone, inclusive). One count per job, never twice:
   *  - EXTERNAL = the job came back from an external send-out (status RECEIVED_BACK, latest one per job), dated by received_at,
   *    attributed to the send-out's named external engineer (no name = the vendor, engineer_id null).
   *  - INTERNAL = any other job with a BR-07 technical handoff (test passed + handed off by the engineer), dated by the job's
   *    first handoff, attributed to the engineer who handed it off.
   */
  async engineerWork(q: EngineerWorkQueryDto, actor: Actor) {
    const d = (await this.pg.query(
      `SELECT br08_local_today($1)::text AS today, date_trunc('month', br08_local_today($1))::date::text AS month_start,
              br08_company_tz($1) AS tz`, [actor.companyId])).rows[0];
    const from = q.from ?? d.month_start, to = q.to ?? d.today;
    if (from > to) throw new BadRequestException('From must be on or before To.');
    const done = `
      WITH xrep AS (
        -- 063: the external engineer's repair result recorded by Purchase = the job's official repair report (first one)
        SELECT DISTINCT ON (r.job_id) r.job_id, 'EXTERNAL'::text AS kind, a.external_engineer_id AS engineer_id, xe.full_name AS engineer_name,
               v.submitted_at AS completed_at
          FROM br07_repair_report_versions v JOIN br07_repair_reports r ON r.id = v.report_id
          JOIN job_assignments a ON a.id = v.assignment_id JOIN br02_external_engineers xe ON xe.id = a.external_engineer_id
         WHERE r.company_id = $1
         ORDER BY r.job_id, v.submitted_at),
      ext AS (
        SELECT * FROM xrep
        UNION ALL
        (SELECT DISTINCT ON (o.job_id) o.job_id, 'EXTERNAL'::text AS kind, o.external_engineer_id AS engineer_id,
               COALESCE(xe.full_name, o.vendor_name_snapshot || ' (no named engineer)') AS engineer_name, o.received_at AS completed_at
          FROM br02_job_outsourcings o LEFT JOIN br02_external_engineers xe ON xe.id = o.external_engineer_id
         WHERE o.company_id = $1 AND o.status = 'RECEIVED_BACK' AND NOT EXISTS (SELECT 1 FROM xrep WHERE xrep.job_id = o.job_id)
         ORDER BY o.job_id, o.received_at DESC)),
      int AS (
        SELECT DISTINCT ON (h.job_id) h.job_id, 'INTERNAL'::text AS kind, h.engineer_id, e.full_name AS engineer_name,
               h.handed_off_at AS completed_at
          FROM br07_technical_handoffs h JOIN employees e ON e.id = h.engineer_id
         WHERE h.company_id = $1 AND NOT EXISTS (SELECT 1 FROM ext WHERE ext.job_id = h.job_id)
         ORDER BY h.job_id, h.handed_off_at),
      done AS (
        SELECT * FROM (SELECT * FROM ext UNION ALL SELECT * FROM int) x
         WHERE (x.completed_at AT TIME ZONE $4)::date BETWEEN $2::date AND $3::date)`;
    const args = [actor.companyId, from, to, d.tz];
    const [counts, jobs, roster] = await Promise.all([
      this.pg.query(`${done} SELECT kind, engineer_id, engineer_name, count(*)::int AS n FROM done GROUP BY 1,2,3`, args),
      this.pg.query(
        `${done} SELECT done.job_id, sj.job_number, c.customer_name, done.kind, done.engineer_id, done.engineer_name, done.completed_at
           FROM done JOIN service_jobs sj ON sj.id = done.job_id
           LEFT JOIN inward_receipts ir ON ir.id = sj.inward_id LEFT JOIN customers c ON c.id = ir.customer_id
          ORDER BY done.completed_at DESC, done.job_id LIMIT 501`, args),
      this.pg.query(
        `SELECT 'INTERNAL' AS kind, e.id AS engineer_id, e.employee_code AS engineer_code, e.full_name AS engineer_name,
                NULL::text AS vendor_name, e.is_active
           FROM employees e WHERE e.company_id = $1 AND e.role_code = 'ENGINEER'
         UNION ALL
         SELECT 'EXTERNAL', x.id, x.engineer_code, x.full_name, s.legal_name, x.is_active
           FROM br02_external_engineers x JOIN fdn_suppliers s ON s.id = x.vendor_id WHERE x.company_id = $1`, [actor.companyId]),
    ]);
    const key = (k: string, id: string | null, name: string) => `${k}:${id ?? 'vendor:' + name}`;
    const n = new Map(counts.rows.map((r) => [key(r.kind, r.engineer_id, r.engineer_name), r]));
    const rows: Array<Record<string, unknown> & { kind: string; completed_jobs: number; engineer_name: string }> = [];
    for (const r of roster.rows) {
      const k = key(r.kind, r.engineer_id, r.engineer_name);
      const hit = n.get(k);
      if (!hit && !r.is_active) continue;
      rows.push({ ...r, completed_jobs: hit?.n ?? 0 });
      n.delete(k);
    }
    for (const r of n.values()) {   // vendor send-outs with no named engineer
      rows.push({ kind: r.kind, engineer_id: r.engineer_id, engineer_code: null, engineer_name: r.engineer_name, vendor_name: null,
        is_active: true, completed_jobs: r.n });
    }
    rows.sort((a, b) => (a.kind === b.kind ? b.completed_jobs - a.completed_jobs || a.engineer_name.localeCompare(b.engineer_name)
      : a.kind === 'INTERNAL' ? -1 : 1));
    const internal = counts.rows.filter((r) => r.kind === 'INTERNAL').reduce((t, r) => t + r.n, 0);
    const external = counts.rows.filter((r) => r.kind === 'EXTERNAL').reduce((t, r) => t + r.n, 0);
    return {
      from, to,
      basis: 'One count per completed job. External = the external engineer\'s repair result was recorded in the period (else, for a '
        + 'vendor send-out, the unit was received back in the period). '
        + 'Internal = every other job whose repair was tested and handed off by an internal engineer in the period (first handoff).',
      totals: { internal, external, all: internal + external },
      rows, jobs: jobs.rows.slice(0, 500), jobs_truncated: jobs.rows.length > 500,
    };
  }

  // ---------------------------------------------------------------- reads
  async get(id: string, actor: Actor) {
    const r = (await this.pg.query(
      `${ROW_SQL}, o.company_id, o.consignor_snapshot, o.consignee_snapshot, o.lines_snapshot, o.fiscal_year ${FROM_SQL} WHERE o.id=$1`, [id])).rows[0];
    if (!r) throw new NotFoundException('Send-out not found.');
    if (r.company_id !== actor.companyId) throw new ForbiddenException('This send-out belongs to another company.');
    delete r.company_id;
    return this.strip(r, actor);
  }

  async list(q: OutsourcingListQueryDto, actor: Actor) {
    const { page, pageSize, offset } = paging(q);
    const like = likeTerm(q.search);
    const base = `o.company_id=$1 AND ($2::text IS NULL OR sj.job_number ILIKE $2 OR o.vendor_name_snapshot ILIKE $2
                   OR c.customer_name ILIKE $2 OR o.challan_number ILIKE $2 OR u.serial_number ILIKE $2)`;
    const filt = `${base} AND ($3::text[] IS NULL OR o.status = ANY($3)) AND ($4::uuid IS NULL OR o.vendor_id=$4)
                  AND ($5::uuid IS NULL OR o.job_id=$5)
                  AND ($6::boolean IS NULL OR (o.status IN ('SENT','IN_PROGRESS') AND o.expected_return_date < br08_local_today(o.company_id)) = $6)`;
    const args = [actor.companyId, like, q.status?.length ? q.status : null, q.vendor_id ?? null, q.job_id ?? null, q.overdue ?? null];
    const [rows, total, counts] = await Promise.all([
      this.pg.query(
        `${ROW_SQL} ${FROM_SQL} WHERE ${filt}
          ORDER BY ${listOrder(q.sort, {
            at: 'GREATEST(o.created_at, o.dispatched_at, o.in_progress_at, o.received_at, o.vendor_invoice_recorded_at, o.cancelled_at)',
            id: 'o.id' })}
          LIMIT $7 OFFSET $8`, [...args, pageSize, offset]),
      this.pg.query(`SELECT count(*)::int AS n ${FROM_SQL} WHERE ${filt}`, args),
      this.pg.query(
        `SELECT o.status, count(*)::int AS n,
                count(*) FILTER (WHERE o.status IN ('SENT','IN_PROGRESS') AND o.expected_return_date < br08_local_today(o.company_id))::int AS late
           ${FROM_SQL} WHERE ${base} GROUP BY o.status`, [actor.companyId, like]),
    ]);
    const by: Record<string, number> = Object.fromEntries([...OUTSOURCE_STATUSES, 'OVERDUE'].map((s) => [s, 0]));
    for (const r of counts.rows) { by[r.status] = r.n; by.OVERDUE += r.late; }
    return {
      rows: rows.rows.map((r) => this.strip(r, actor)), total: total.rows[0].n, page, page_size: pageSize,
      counts_by_status: by, money_visible: this.moneyVisible(actor),
    };
  }

  async forJob(jobId: string, actor: Actor) {
    await this.jobOf(this.pg, jobId, actor);
    const [rows, blocker, auth] = await Promise.all([
      this.pg.query(`${ROW_SQL} ${FROM_SQL} WHERE o.job_id=$1 ORDER BY o.created_at DESC, o.id`, [jobId]),
      this.pg.query(`SELECT br02_job_outsource_blocker($1) AS b`, [jobId]),
      // Same rule as the job progress AUTHORISATION stage: the current BR-05 authorisation is AUTHORISED.
      this.pg.query(`SELECT EXISTS (SELECT 1 FROM br05_job_authorisations WHERE job_id=$1 AND is_current
                       AND authorisation_status='AUTHORISED') AS a`, [jobId]),
    ]);
    return {
      rows: rows.rows.map((r) => this.strip(r, actor)), outsource_blocker: blocker.rows[0].b, money_visible: this.moneyVisible(actor),
      authorised: auth.rows[0].a as boolean,
    };
  }

  /** Job cost incl. the external vendor cost (PURCHASE). Same basis as the BR-10 JOB_PROFITABILITY report (provisional). */
  async jobCost(jobId: string, actor: Actor) {
    const job = await this.jobOf(this.pg, jobId, actor);
    const r = (await this.pg.query(
      `SELECT (SELECT round(a.authorised_amount_pre_tax * 100)::bigint FROM br05_job_authorisations a
                WHERE a.job_id=$1 AND a.is_current AND a.authorisation_status='AUTHORISED') AS authorised,
              (SELECT sum(l.taxable_paise) FROM br08_invoice_lines l JOIN br08_invoice_jobs ij
                  ON ij.invoice_id=l.invoice_id AND ij.job_id=l.job_id AND ij.is_live WHERE l.job_id=$1)::bigint AS invoiced,
              COALESCE((SELECT round(sum(pl.quantity * pl.unit_price) * 100) FROM br06_po_lines pl
                  JOIN br06_supplier_purchase_orders po ON po.id=pl.po_id
                 WHERE po.job_id=$1 AND po.po_status NOT IN ('DRAFT','CANCELLED')), 0)::bigint AS po_cost,
              br02_job_external_cost_paise($1) AS external`, [jobId])).rows[0];
    const po = BigInt(r.po_cost), ext = BigInt(r.external), total = po + ext;
    const value = r.invoiced != null ? BigInt(r.invoiced) : r.authorised != null ? BigInt(r.authorised) : null;
    return {
      job_id: job.id, job_number: job.job_number,
      authorised_value_paise: r.authorised != null ? String(r.authorised) : null,
      invoiced_taxable_paise: r.invoiced != null ? String(r.invoiced) : null,
      supplier_po_cost_paise: po.toString(), external_vendor_cost_paise: ext.toString(), total_cost_paise: total.toString(),
      provisional_margin_paise: value != null ? (value - total).toString() : null,
      margin_basis: r.invoiced != null ? 'INVOICED' : r.authorised != null ? 'AUTHORISED' : 'NONE',
      formula: 'Provisional margin = invoiced value before tax (else the authorised value) - (supplier PO cost + external vendor cost). '
        + 'External vendor cost = the vendor invoice amount when recorded, else the agreed cost, for each send-out shipped. Labour, stock issued and freight are not included.',
    };
  }
}
