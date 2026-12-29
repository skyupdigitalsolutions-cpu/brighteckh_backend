import { listOrder } from '../../common/list-sort';
import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { PgService } from '../../common/database/pg.service';
import { Actor, likeTerm, paging } from '../purchase-desk/purchase-desk.service';
import { CASE_STATUSES } from './dto/br09.dto';
import {
  CN_REQUEST_STATUSES, CnRequestListQueryDto, CnRequestPage, CustomerJobsPage, CustomerJobsQueryDto, EngineerAssessmentsPage,
  EngineerAssessmentsQueryDto, RepeatCandidatesPage, RepeatCandidatesQueryDto, SupportCaseListPage, SupportCaseListQueryDto,
} from './dto/br09-desk.dto';

const arr = (v?: string[]) => (v && v.length ? v : null);
const EQUIPMENT_JOINS = `
  JOIN inward_equipment_units u ON u.id = sj.unit_id
  JOIN inward_equipment_groups g ON g.id = u.group_id
  JOIN assemblies a ON a.id = g.assembly_id`;

/** BR-09 desk reads (read-only). Rules for each list are on the DTO / controller. */
@Injectable()
export class Br09DeskService {
  constructor(private readonly pg: PgService) {}

  private async ownedCase(caseId: string, actor: Actor) {
    const r = await this.pg.query(`SELECT * FROM br09_support_cases WHERE id=$1`, [caseId]);
    if (!r.rows[0]) throw new NotFoundException('Support case not found.');
    if (r.rows[0].company_id !== actor.companyId) throw new ForbiddenException('record belongs to another company');
    return r.rows[0];
  }

  async cases(q: SupportCaseListQueryDto, actor: Actor): Promise<SupportCaseListPage> {
    const { page, pageSize, offset } = paging(q);
    const base = `
      SELECT c.id, c.case_number, c.case_status, c.complaint_type, c.channel, c.priority, c.customer_id, cu.customer_name, cu.customer_code,
             c.contact_name, c.fault_description, c.customer_reference, c.original_job_id, oj.job_number AS original_job_number,
             c.warranty_status, to_char(c.warranty_end_date, 'YYYY-MM-DD') AS warranty_end_date, c.registered_at,
             GREATEST(c.registered_at, c.matched_at, c.review_started_at, c.held_at, c.last_resumed_at, c.closed_at, c.cancelled_at)
               AS last_activity_at,
             rb.full_name AS registered_by_name, ab.full_name AS assigned_to_name,
             (SELECT count(*)::int FROM br09_case_repeat_jobs rj WHERE rj.case_id = c.id) AS repeat_jobs,
             (SELECT d.resolution FROM br09_claim_decisions d WHERE d.case_id = c.id AND d.is_current) AS current_resolution,
             (SELECT count(*)::int FROM br09_credit_note_requests r WHERE r.case_id = c.id AND r.request_status = 'REQUESTED')
               AS open_credit_note_requests
        FROM br09_support_cases c
        JOIN customers cu ON cu.id = c.customer_id
        LEFT JOIN service_jobs oj ON oj.id = c.original_job_id
        LEFT JOIN employees rb ON rb.id = c.registered_by_id
        LEFT JOIN employees ab ON ab.id = c.assigned_to_id
       WHERE c.company_id = $1
         AND ($2::text IS NULL OR c.case_number ILIKE $2 OR cu.customer_name ILIKE $2 OR cu.customer_code ILIKE $2
              OR c.contact_name ILIKE $2 OR oj.job_number ILIKE $2 OR c.customer_reference ILIKE $2)`;
    const params = [actor.companyId, likeTerm(q.search)];
    const filtered = `SELECT x.* FROM (${base}) x
      WHERE ($3::text[] IS NULL OR x.case_status = ANY($3)) AND ($4::text[] IS NULL OR x.warranty_status = ANY($4))
        AND ($5::text IS NULL OR ($5 = 'true') = (x.original_job_id IS NULL))`;
    const fParams = [...params, arr(q.status), arr(q.warranty_status), q.unmatched ?? null];
    const [rows, total, counts] = await Promise.all([
      this.pg.query(`
        SELECT f.*, CASE WHEN f.case_status IN ('CLOSED', 'CANCELLED') THEN NULL ELSE br09_closure_blocker(f.id) END AS closure_blocker
          FROM (${filtered}) f
         ORDER BY ${listOrder(q.sort, { at: 'f.last_activity_at', id: 'f.id', priority: 'f.priority' })}
         LIMIT $6 OFFSET $7`, [...fParams, pageSize, offset]),
      this.pg.query<{ n: number }>(`SELECT count(*)::int AS n FROM (${filtered}) f`, fParams),
      this.pg.query<{ case_status: string; n: number }>(`SELECT case_status, count(*)::int AS n FROM (${base}) b GROUP BY case_status`, params),
    ]);
    const counts_by_status: Record<string, number> = Object.fromEntries(CASE_STATUSES.map((k) => [k, 0]));
    for (const r of counts.rows) counts_by_status[r.case_status] = r.n;
    return { rows: rows.rows, total: total.rows[0].n, page, page_size: pageSize, counts_by_status };
  }

  async customerJobs(q: CustomerJobsQueryDto, actor: Actor): Promise<CustomerJobsPage> {
    let customerId = q.customer_id ?? null;
    if (q.case_id) {
      const c = await this.ownedCase(q.case_id, actor);
      if (customerId && customerId !== c.customer_id) throw new BadRequestException('The customer does not match the case.');
      customerId = c.customer_id;
    }
    if (!customerId) throw new BadRequestException('Customer is required.');
    const { page, pageSize, offset } = paging(q);
    const base = `
      SELECT sj.id AS job_id, sj.job_number, sj.status AS job_status, a.assembly_name, u.serial_number,
             dc.challan_number, to_char(b.dispatch_date, 'YYYY-MM-DD') AS dispatch_date,
             to_char(pod.delivered_on, 'YYYY-MM-DD') AS delivered_on, wm.m AS warranty_months,
             to_char(we.d, 'YYYY-MM-DD') AS warranty_end_date,
             CASE WHEN we.d IS NULL THEN 'UNKNOWN' WHEN br08_local_today($1) <= we.d THEN 'IN_WARRANTY' ELSE 'OUT_OF_WARRANTY' END
               AS warranty_status,
             l.repeat_ref
        FROM br08_dispatch_batch_jobs bj
        JOIN br08_dispatch_batches b ON b.id = bj.batch_id AND b.batch_status = 'DISPATCHED'
        JOIN br08_delivery_challans dc ON dc.batch_id = b.id
        LEFT JOIN br08_delivery_acknowledgements pod ON pod.batch_id = b.id
        JOIN service_jobs sj ON sj.id = bj.job_id
        ${EQUIPMENT_JOINS}
        LEFT JOIN job_repeat_links l ON l.job_id = sj.id
        CROSS JOIN LATERAL (SELECT br08_job_warranty_months(sj.id) AS m) wm
        CROSS JOIN LATERAL (SELECT (pod.delivered_on + make_interval(months => wm.m))::date AS d) we
       WHERE b.company_id = $1 AND b.customer_id = $2
         AND ($3::text IS NULL OR sj.job_number ILIKE $3 OR dc.challan_number ILIKE $3 OR a.assembly_name ILIKE $3
              OR u.serial_number ILIKE $3)`;
    const params = [actor.companyId, customerId, likeTerm(q.search)];
    const [rows, total] = await Promise.all([
      this.pg.query(`SELECT x.* FROM (${base}) x ORDER BY ${listOrder(q.sort, { at: 'x.dispatch_date', id: 'x.job_id' })} LIMIT $4 OFFSET $5`, [...params, pageSize, offset]),
      this.pg.query<{ n: number }>(`SELECT count(*)::int AS n FROM (${base}) x`, params),
    ]);
    return { rows: rows.rows, total: total.rows[0].n, page, page_size: pageSize };
  }

  async repeatCandidates(q: RepeatCandidatesQueryDto, actor: Actor): Promise<RepeatCandidatesPage> {
    const c = await this.ownedCase(q.case_id, actor);
    const { page, pageSize, offset } = paging(q);
    const base = `
      WITH orig AS (
        SELECT COALESCE((SELECT original_job_id FROM job_repeat_links WHERE job_id = $3::uuid), $3::uuid) AS id,
               (SELECT b.dispatched_at FROM br08_dispatch_batch_jobs bj JOIN br08_dispatch_batches b ON b.id = bj.batch_id
                 WHERE bj.job_id = $3::uuid) AS dispatched_at)
      SELECT sj.id AS job_id, sj.job_number, sj.status AS job_status, ir.jin_number, a.assembly_name, u.serial_number, sj.created_at,
             l.repeat_ref, oj.job_number AS repeat_of_job_number,
             CASE WHEN l.job_id IS NULL THEN 'LINK_AND_ATTACH' WHEN l.original_job_id = (SELECT id FROM orig) THEN 'ATTACH'
                  ELSE 'OTHER_ORIGINAL' END AS action
        FROM service_jobs sj
        JOIN inward_receipts ir ON ir.id = sj.inward_id
        ${EQUIPMENT_JOINS}
        LEFT JOIN job_repeat_links l ON l.job_id = sj.id
        LEFT JOIN service_jobs oj ON oj.id = l.original_job_id
       WHERE sj.company_id = $1 AND ir.customer_id = $2 AND sj.status <> 'CANCELLED'
         AND ($3::uuid IS NULL OR sj.id <> $3::uuid)
         AND NOT EXISTS (SELECT 1 FROM br09_case_repeat_jobs rj WHERE rj.repeat_job_id = sj.id)
         AND ((SELECT dispatched_at FROM orig) IS NULL OR sj.created_at > (SELECT dispatched_at FROM orig))
         AND ($4::text IS NULL OR sj.job_number ILIKE $4 OR ir.jin_number ILIKE $4 OR a.assembly_name ILIKE $4 OR u.serial_number ILIKE $4)`;
    const params = [actor.companyId, c.customer_id, c.original_job_id, likeTerm(q.search)];
    const [rows, total] = await Promise.all([
      this.pg.query(`SELECT x.* FROM (${base}) x ORDER BY ${listOrder(q.sort, { at: 'x.created_at', id: 'x.job_id' })} LIMIT $5 OFFSET $6`, [...params, pageSize, offset]),
      this.pg.query<{ n: number }>(`SELECT count(*)::int AS n FROM (${base}) x`, params),
    ]);
    return { rows: rows.rows, total: total.rows[0].n, page, page_size: pageSize };
  }

  async creditNoteRequests(q: CnRequestListQueryDto, actor: Actor): Promise<CnRequestPage> {
    const { page, pageSize, offset } = paging(q);
    const base = `
      SELECT r.id, r.request_status, r.requested_at, rb.full_name AS requested_by_name, r.resolved_at, sb.full_name AS resolved_by_name,
             r.decline_reason, c.id AS case_id, c.case_number, cu.customer_name, d.resolution,
             i.id AS invoice_id, i.invoice_number, i.invoice_status, i.total_paise::text AS invoice_total_paise,
             fj.job_number AS failed_job_number, cn.id AS credit_note_id, cn.credit_note_number
        FROM br09_credit_note_requests r
        JOIN br09_support_cases c ON c.id = r.case_id
        JOIN customers cu ON cu.id = c.customer_id
        JOIN br08_invoices i ON i.id = r.invoice_id
        JOIN service_jobs fj ON fj.id = r.failed_job_id
        LEFT JOIN br09_claim_decisions d ON d.id = r.decision_id
        LEFT JOIN br08_credit_notes cn ON cn.id = r.br08_credit_note_id
        LEFT JOIN employees rb ON rb.id = r.requested_by_id
        LEFT JOIN employees sb ON sb.id = r.resolved_by_id
       WHERE r.company_id = $1
         AND ($2::text IS NULL OR c.case_number ILIKE $2 OR cu.customer_name ILIKE $2 OR i.invoice_number ILIKE $2
              OR fj.job_number ILIKE $2 OR cn.credit_note_number ILIKE $2)`;
    const params = [actor.companyId, likeTerm(q.search)];
    const filtered = `SELECT x.* FROM (${base}) x WHERE ($3::text[] IS NULL OR x.request_status = ANY($3))`;
    const fParams = [...params, arr(q.status)];
    const [rows, total, counts] = await Promise.all([
      this.pg.query(`${filtered} ORDER BY ${listOrder(q.sort, { at: 'GREATEST(x.requested_at, x.resolved_at)', id: 'x.id' })} LIMIT $4 OFFSET $5`,
        [...fParams, pageSize, offset]),
      this.pg.query<{ n: number }>(`SELECT count(*)::int AS n FROM (${filtered}) f`, fParams),
      this.pg.query<{ request_status: string; n: number }>(`SELECT request_status, count(*)::int AS n FROM (${base}) b GROUP BY request_status`, params),
    ]);
    const counts_by_status: Record<string, number> = Object.fromEntries(CN_REQUEST_STATUSES.map((k) => [k, 0]));
    for (const r of counts.rows) counts_by_status[r.request_status] = r.n;
    return { rows: rows.rows, total: total.rows[0].n, page, page_size: pageSize, counts_by_status };
  }

  async engineerAssessments(q: EngineerAssessmentsQueryDto, actor: Actor): Promise<EngineerAssessmentsPage> {
    const { page, pageSize, offset } = paging(q);
    const base = `
      SELECT c.id AS case_id, c.case_number, c.case_status, c.priority, c.complaint_type, c.fault_description, cu.customer_name,
             rj.repeat_job_id, sj.job_number, l.repeat_ref, oj.job_number AS original_job_number, a.assembly_name, u.serial_number,
             (SELECT count(*)::int FROM br09_technical_assessments t WHERE t.case_id = c.id AND t.repeat_job_id = rj.repeat_job_id)
               AS assessments,
             (SELECT t.outcome FROM br09_technical_assessments t WHERE t.case_id = c.id AND t.repeat_job_id = rj.repeat_job_id
               ORDER BY t.assessed_at DESC LIMIT 1) AS latest_outcome,
             rj.linked_at,
             GREATEST(rj.linked_at, (SELECT max(t.assessed_at) FROM br09_technical_assessments t
                                      WHERE t.case_id = c.id AND t.repeat_job_id = rj.repeat_job_id)) AS last_activity_at
        FROM br09_case_repeat_jobs rj
        JOIN br09_support_cases c ON c.id = rj.case_id
        JOIN customers cu ON cu.id = c.customer_id
        JOIN service_jobs sj ON sj.id = rj.repeat_job_id
        ${EQUIPMENT_JOINS}
        LEFT JOIN job_repeat_links l ON l.job_id = sj.id
        LEFT JOIN service_jobs oj ON oj.id = c.original_job_id
       WHERE rj.company_id = $1 AND c.case_status NOT IN ('CLOSED', 'CANCELLED')
         AND br03_is_current_accepted_engineer(rj.repeat_job_id, $2)
         AND ($3::text IS NULL OR c.case_number ILIKE $3 OR cu.customer_name ILIKE $3 OR sj.job_number ILIKE $3)`;
    const params = [actor.companyId, actor.id, likeTerm(q.search)];
    const filtered = `SELECT x.* FROM (${base}) x WHERE ($4::text IS NULL OR ($4 = 'true') = (x.assessments = 0))`;
    const fParams = [...params, q.pending ?? null];
    const [rows, total] = await Promise.all([
      this.pg.query(`${filtered} ORDER BY ${listOrder(q.sort, { at: 'x.last_activity_at', id: 'x.case_id', priority: 'x.priority' })}, x.repeat_job_id LIMIT $5 OFFSET $6`, [...fParams, pageSize, offset]),
      this.pg.query<{ n: number }>(`SELECT count(*)::int AS n FROM (${filtered}) f`, fParams),
    ]);
    return { rows: rows.rows, total: total.rows[0].n, page, page_size: pageSize };
  }
}
