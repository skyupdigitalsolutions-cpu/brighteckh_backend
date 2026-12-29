import { listOrder } from '../../common/list-sort';
import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import type { PoolClient } from 'pg';
import { PgService } from '../../common/database/pg.service';
import { likeTerm, paging } from '../purchase-desk/purchase-desk.service';
import {
  CancelOutsourcingDto, CreateExternalEngineerDto, CreateOutsourcingDto, ExternalEngineerListQueryDto, OUTSOURCE_STATUSES,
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
  constructor(private readonly pg: PgService) {}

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
