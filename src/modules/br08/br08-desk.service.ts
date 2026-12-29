import { listOrder } from '../../common/list-sort';
import { Injectable } from '@nestjs/common';
import { PgService } from '../../common/database/pg.service';
import { Actor, likeTerm, paging } from '../purchase-desk/purchase-desk.service';
import {
  BATCH_STAGES, BatchListPage, BatchListQueryDto, INVOICE_STATUSES, InvoiceQueueQueryDto, InvoiceRegisterPage, InvoiceRegisterQueryDto,
  ReadyJobsPage, ReadyJobsQueryDto, RepairInvoiceQueuePage,
} from './dto/br08-desk.dto';

const arr = (v?: string[]) => (v && v.length ? v : null);

/**
 * Every dispatch batch of a company with its derived stage, challan, POD and per-job invoice / waiver state.
 * $1 = company id. Used by the batch register and the Finance repair invoice queue.
 */
const BATCHES = `
  SELECT b.id, b.batch_status,
         CASE WHEN b.batch_status = 'DRAFT' THEN 'DRAFT' WHEN pod.id IS NULL THEN 'DISPATCHED' ELSE 'DELIVERED' END AS stage,
         b.customer_id, c.customer_name, c.customer_code, (NULLIF(btrim(c.gstin), '') IS NOT NULL) AS customer_has_gstin,
         c.credit_days AS customer_credit_days,
         b.carrier_name, b.carrier_reference, b.destination_address, b.created_at, cb.full_name AS created_by_name,
         to_char(b.dispatch_date, 'YYYY-MM-DD') AS dispatch_date, b.dispatched_at, db.full_name AS dispatched_by_name,
         dc.id AS challan_id, dc.challan_number, to_char(pod.delivered_on, 'YYYY-MM-DD') AS delivered_on, pod.received_by_name,
         j.jobs_count, j.invoiced_jobs, j.waived_jobs, j.jobs, j.job_ids
    FROM br08_dispatch_batches b
    JOIN customers c ON c.id = b.customer_id
    LEFT JOIN employees cb ON cb.id = b.created_by_id
    LEFT JOIN employees db ON db.id = b.dispatched_by_id
    LEFT JOIN br08_delivery_challans dc ON dc.batch_id = b.id
    LEFT JOIN br08_delivery_acknowledgements pod ON pod.batch_id = b.id
    JOIN LATERAL (
      SELECT count(*)::int AS jobs_count,
             count(ij.id)::int AS invoiced_jobs,
             count(w.id)::int AS waived_jobs,
             array_agg(bj.job_id) AS job_ids,
             COALESCE(jsonb_agg(jsonb_build_object(
               'job_id', bj.job_id, 'job_number', sj.job_number, 'invoice_id', ij.invoice_id,
               'invoice_number', inv.invoice_number, 'waived', w.id IS NOT NULL) ORDER BY sj.job_number), '[]'::jsonb) AS jobs
        FROM br08_dispatch_batch_jobs bj
        JOIN service_jobs sj ON sj.id = bj.job_id
        LEFT JOIN br08_invoice_jobs ij ON ij.job_id = bj.job_id AND ij.is_live
        LEFT JOIN br08_invoices inv ON inv.id = ij.invoice_id
        LEFT JOIN br08_job_waivers w ON w.job_id = bj.job_id
       WHERE bj.batch_id = b.id) j ON true
   WHERE b.company_id = $1`;

/** Search over a BATCHES row (x): challan, customer, carrier, job numbers. Uses $2. */
const BATCH_SEARCH = `($2::text IS NULL OR x.challan_number ILIKE $2 OR x.customer_name ILIKE $2 OR x.customer_code ILIKE $2
  OR x.carrier_name ILIKE $2 OR x.carrier_reference ILIKE $2
  OR EXISTS (SELECT 1 FROM jsonb_array_elements(x.jobs) e WHERE e->>'job_number' ILIKE $2))`;

/** BR-08 desk reads (read-only). Rules for each list are on the DTO / controller. */
@Injectable()
export class Br08DeskService {
  constructor(private readonly pg: PgService) {}

  async readyJobs(q: ReadyJobsQueryDto, actor: Actor): Promise<ReadyJobsPage> {
    const { page, pageSize, offset } = paging(q);
    const base = `
      SELECT sj.id AS job_id, sj.job_number, sj.status AS job_status, sj.priority,
             c.id AS customer_id, c.customer_name, c.customer_code, c.billing_address,
             ir.jin_number, a.assembly_name, u.serial_number, u.observed_make, u.observed_model,
             r.released_at, r.release_note, e.full_name AS released_by_name, (w.id IS NOT NULL) AS waived,
             cr.customer_dc_number, cr.customer_order_ref
        FROM br07_dispatch_releases r
        JOIN service_jobs sj ON sj.id = r.job_id
        LEFT JOIN LATERAL br02_job_customer_refs(sj.id) cr ON true
        JOIN inward_receipts ir ON ir.id = sj.inward_id
        JOIN customers c ON c.id = br08_job_customer(sj.id)
        JOIN inward_equipment_units u ON u.id = sj.unit_id
        JOIN inward_equipment_groups g ON g.id = u.group_id
        JOIN assemblies a ON a.id = g.assembly_id
        LEFT JOIN employees e ON e.id = r.released_by_id
        LEFT JOIN br08_job_waivers w ON w.job_id = sj.id
       WHERE r.company_id = $1 AND sj.company_id = $1 AND sj.status <> 'CANCELLED'
         AND NOT EXISTS (SELECT 1 FROM br08_dispatch_batch_jobs bj WHERE bj.job_id = sj.id)
         AND ($2::text IS NULL OR sj.job_number ILIKE $2 OR c.customer_name ILIKE $2 OR c.customer_code ILIKE $2
              OR ir.jin_number ILIKE $2 OR a.assembly_name ILIKE $2 OR u.serial_number ILIKE $2)
         AND ($3::uuid IS NULL OR c.id = $3) AND ($4::uuid IS NULL OR sj.id = $4)`;
    const params = [actor.companyId, likeTerm(q.search), q.customer_id ?? null, q.job_id ?? null];
    const [rows, total] = await Promise.all([
      this.pg.query(`${base} ORDER BY ${listOrder(q.sort, { at: 'GREATEST(sj.created_at, r.released_at)', id: 'sj.id', priority: 'sj.priority' })} LIMIT $5 OFFSET $6`, [...params, pageSize, offset]),
      this.pg.query<{ n: number }>(`SELECT count(*)::int AS n FROM (${base}) x`, params),
    ]);
    return { rows: rows.rows, total: total.rows[0].n, page, page_size: pageSize };
  }

  async batches(q: BatchListQueryDto, actor: Actor): Promise<BatchListPage> {
    const { page, pageSize, offset } = paging(q);
    const scoped = `SELECT x.* FROM (${BATCHES}) x WHERE ${BATCH_SEARCH}
      AND ($3::uuid IS NULL OR x.customer_id = $3) AND ($4::uuid IS NULL OR $4 = ANY(x.job_ids))`;
    const params = [actor.companyId, likeTerm(q.search), q.customer_id ?? null, q.job_id ?? null];
    const stages = arr(q.stage);
    const [rows, total, counts] = await Promise.all([
      this.pg.query(`SELECT s.* FROM (${scoped}) s WHERE ($5::text[] IS NULL OR s.stage = ANY($5))
                      ORDER BY ${listOrder(q.sort, { at: 'GREATEST(s.created_at, s.dispatched_at)', id: 's.id' })} LIMIT $6 OFFSET $7`, [...params, stages, pageSize, offset]),
      this.pg.query<{ n: number }>(`SELECT count(*)::int AS n FROM (${scoped}) s WHERE ($5::text[] IS NULL OR s.stage = ANY($5))`, [...params, stages]),
      this.pg.query<{ stage: string; n: number }>(`SELECT stage, count(*)::int AS n FROM (${scoped}) s GROUP BY stage`, params),
    ]);
    const counts_by_stage: Record<string, number> = Object.fromEntries(BATCH_STAGES.map((k) => [k, 0]));
    for (const r of counts.rows) counts_by_stage[r.stage] = r.n;
    return { rows: rows.rows.map(stripJobIds) as unknown as BatchListPage['rows'], total: total.rows[0].n, page, page_size: pageSize, counts_by_stage };
  }

  async invoiceQueue(q: InvoiceQueueQueryDto, actor: Actor): Promise<RepairInvoiceQueuePage> {
    const { page, pageSize, offset } = paging(q);
    const scoped = `SELECT x.*, (x.jobs_count - x.invoiced_jobs - x.waived_jobs)::int AS jobs_to_invoice,
                           CASE WHEN x.customer_has_gstin THEN 'TAX_INVOICE' ELSE 'CASH_BILL' END AS suggested_bill_kind
                      FROM (${BATCHES}) x
                     WHERE x.batch_status = 'DISPATCHED' AND x.jobs_count - x.invoiced_jobs - x.waived_jobs > 0 AND ${BATCH_SEARCH}`;
    const params = [actor.companyId, likeTerm(q.search)];
    const [rows, total] = await Promise.all([
      this.pg.query(`SELECT y.*, y.id AS batch_id FROM (${scoped}) y ORDER BY ${listOrder(q.sort, { at: 'GREATEST(y.created_at, y.dispatched_at)', id: 'y.id' })} LIMIT $3 OFFSET $4`,
        [...params, pageSize, offset]),
      this.pg.query<{ n: number }>(`SELECT count(*)::int AS n FROM (${scoped}) s`, params),
    ]);
    const out = rows.rows.map((r) => {
      const {
        batch_id, stage, challan_number, dispatch_date, delivered_on, customer_id, customer_name, customer_code, customer_has_gstin,
        suggested_bill_kind, customer_credit_days, jobs_count, jobs_to_invoice, jobs,
      } = r;
      return {
        batch_id, stage, challan_number, dispatch_date, delivered_on, customer_id, customer_name, customer_code, customer_has_gstin,
        suggested_bill_kind, customer_credit_days, jobs_count, jobs_to_invoice, jobs,
      };
    });
    return { rows: out as RepairInvoiceQueuePage['rows'], total: total.rows[0].n, page, page_size: pageSize };
  }

  async invoiceRegister(q: InvoiceRegisterQueryDto, actor: Actor): Promise<InvoiceRegisterPage> {
    const { page, pageSize, offset } = paging(q);
    const base = `
      SELECT i.id, i.invoice_number, i.invoice_type, i.bill_kind, i.invoice_status,
             to_char(i.invoice_date, 'YYYY-MM-DD') AS invoice_date, to_char(i.due_date, 'YYYY-MM-DD') AS due_date, i.credit_days,
             i.issued_at, GREATEST(i.issued_at, i.cancelled_at) AS last_activity_at, i.customer_id, i.customer_name, c.customer_code,
             i.total_paise::text AS total_paise, i.amount_paid_paise::text AS amount_paid_paise,
             (CASE WHEN i.invoice_status = 'CANCELLED' THEN 0 ELSE i.total_paise - i.amount_paid_paise END)::text AS balance_paise,
             (i.invoice_status IN ('ISSUED', 'PARTIALLY_PAID') AND i.due_date < br08_local_today(i.company_id)) AS overdue,
             COALESCE(jb.job_numbers, '{}') AS job_numbers, COALESCE(jb.challan_numbers, '{}') AS challan_numbers,
             so.sales_order_number, cn.id AS credit_note_id, cn.credit_note_number
        FROM br08_invoices i
        JOIN customers c ON c.id = i.customer_id
        LEFT JOIN LATERAL (
          SELECT array_agg(DISTINCT sj.job_number ORDER BY sj.job_number) AS job_numbers,
                 array_remove(array_agg(DISTINCT dc.challan_number), NULL) AS challan_numbers
            FROM br08_invoice_jobs ij
            JOIN service_jobs sj ON sj.id = ij.job_id
            LEFT JOIN br08_delivery_challans dc ON dc.batch_id = ij.dispatch_batch_id
           WHERE ij.invoice_id = i.id) jb ON true
        LEFT JOIN LATERAL (
          SELECT so.sales_order_number FROM br08_sales_invoice_sources s JOIN br11_sales_orders so ON so.id = s.sales_order_id
           WHERE s.invoice_id = i.id LIMIT 1) so ON true
        LEFT JOIN br08_credit_notes cn ON cn.id = i.cancelled_by_credit_note_id
       WHERE i.company_id = $1
         AND ($2::text IS NULL OR i.invoice_number ILIKE $2 OR i.customer_name ILIKE $2 OR c.customer_code ILIKE $2
              OR so.sales_order_number ILIKE $2 OR array_to_string(jb.job_numbers, ' ') ILIKE $2
              OR array_to_string(jb.challan_numbers, ' ') ILIKE $2)
         AND ($3::text[] IS NULL OR i.invoice_type = ANY($3))
         AND ($4::text[] IS NULL OR i.bill_kind = ANY($4))
         AND ($5::uuid IS NULL OR i.customer_id = $5)`;
    const params = [actor.companyId, likeTerm(q.search), arr(q.invoice_type), arr(q.bill_kind), q.customer_id ?? null];
    const filtered = `SELECT x.* FROM (${base}) x
      WHERE ($6::text[] IS NULL OR x.invoice_status = ANY($6))
        AND ($7::text IS NULL OR ($7 = 'true') = (x.invoice_status IN ('ISSUED', 'PARTIALLY_PAID')))`;
    const fParams = [...params, arr(q.status), q.open ?? null];
    const [rows, total, counts] = await Promise.all([
      this.pg.query(`${filtered} ORDER BY ${listOrder(q.sort, { at: 'x.last_activity_at', id: 'x.id' })} LIMIT $8 OFFSET $9`, [...fParams, pageSize, offset]),
      this.pg.query<{ n: number }>(`SELECT count(*)::int AS n FROM (${filtered}) f`, fParams),
      this.pg.query<{ invoice_status: string; n: number }>(`SELECT invoice_status, count(*)::int AS n FROM (${base}) b GROUP BY invoice_status`, params),
    ]);
    const counts_by_status: Record<string, number> = Object.fromEntries(INVOICE_STATUSES.map((k) => [k, 0]));
    for (const r of counts.rows) counts_by_status[r.invoice_status] = r.n;
    return { rows: rows.rows, total: total.rows[0].n, page, page_size: pageSize, counts_by_status };
  }
}

function stripJobIds(r: Record<string, unknown>) {
  const out = { ...r };
  delete out.job_ids;
  delete out.customer_has_gstin;
  delete out.customer_credit_days;
  return out;
}
