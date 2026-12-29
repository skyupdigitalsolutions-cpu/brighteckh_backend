import { listOrder } from '../../common/list-sort';
import { Injectable } from '@nestjs/common';
import { PgService } from '../../common/database/pg.service';
import { Actor, likeTerm, paging } from './purchase-desk.service';
import { EngineerReturnRow, EngineerReturnsPage, EngineerReturnsQueryDto, WORK_KINDS } from './dto/engineer-returns-desk.dto';

/** Engineer returns worklist (read-only). See dto/engineer-returns-desk.dto.ts for the exact rules. */
@Injectable()
export class EngineerReturnsDeskService {
  constructor(private readonly pg: PgService) {}

  async list(q: EngineerReturnsQueryDto, actor: Actor): Promise<EngineerReturnsPage> {
    const { page, pageSize, offset } = paging(q);
    const work = `
      SELECT 'BR12_INSPECTION'::text AS kind, rl.id AS target_id, c.id AS case_id, c.rma_number AS case_number, c.status::text AS case_status,
             cu.customer_name AS counterparty, i.item_code, i.standard_name AS item_name, trim_scale(rl.received_qty)::text AS qty,
             l.uom, l.reason, rl.receipt_condition::text AS detail,
             (SELECT count(*)::int FROM br12_return_evidence e WHERE e.receipt_line_id = rl.id AND e.evidence_kind = 'RECEIPT_PHOTO') AS photos,
             COALESCE(r.verified_at, r.received_at) AS waiting_since
        FROM br12_receipt_lines rl
        JOIN br12_return_receipts r ON r.id = rl.receipt_id
        JOIN br12_return_lines l ON l.id = rl.return_line_id
        JOIN br12_return_cases c ON c.id = r.return_case_id
        JOIN customers cu ON cu.id = c.customer_id
        JOIN fdn_item_master i ON i.id = l.item_id
       WHERE rl.company_id = $1 AND rl.status = 'QUARANTINED' AND c.status = 'AUTHORISED'
         AND NOT EXISTS (SELECT 1 FROM br12_technical_inspections ti WHERE ti.receipt_line_id = rl.id)
      UNION ALL
      SELECT 'BR13_OPINION', cl.id, c.id, c.case_number, c.status::text, c.supplier_name_snapshot, i.item_code, i.standard_name,
             trim_scale(l.qty)::text, l.uom, cl.narrative, cl.reason_code::text,
             (SELECT count(*)::int FROM br13_evidence e WHERE e.case_line_id = cl.id AND e.evidence_kind = 'DEFECT_PHOTO'),
             c.registered_at
        FROM br13_case_lines cl
        JOIN br13_cases c ON c.id = cl.case_id
        JOIN br06_supplier_return_lines l ON l.id = cl.br06_return_line_id
        JOIN fdn_item_master i ON i.id = l.item_id
       WHERE cl.company_id = $1 AND cl.reason_code = 'WARRANTY_DEFECT' AND c.status IN ('REGISTERED','ON_HOLD','AUTHORISED')
         AND NOT EXISTS (SELECT 1 FROM br13_engineer_opinions o WHERE o.case_line_id = cl.id)`;
    const searched = `SELECT * FROM (${work}) w
      WHERE ($2::text IS NULL OR w.case_number ILIKE $2 OR w.counterparty ILIKE $2 OR w.item_code ILIKE $2 OR w.item_name ILIKE $2)`;
    const params = [actor.companyId, likeTerm(q.search)];
    const kinds = q.kind && q.kind.length ? q.kind : null;
    const [rows, total, counts] = await Promise.all([
      this.pg.query<EngineerReturnRow>(`SELECT * FROM (${searched}) s WHERE ($3::text[] IS NULL OR s.kind = ANY($3))
                      ORDER BY ${listOrder(q.sort, { at: 's.waiting_since', id: 's.target_id' })} LIMIT $4 OFFSET $5`, [...params, kinds, pageSize, offset]),
      this.pg.query<{ n: number }>(`SELECT count(*)::int AS n FROM (${searched}) s WHERE ($3::text[] IS NULL OR s.kind = ANY($3))`, [...params, kinds]),
      this.pg.query<{ kind: string; n: number }>(`SELECT kind, count(*)::int AS n FROM (${searched}) s GROUP BY kind`, params),
    ]);
    const counts_by_kind: Record<string, number> = Object.fromEntries(WORK_KINDS.map((k) => [k, 0]));
    for (const r of counts.rows) counts_by_kind[r.kind] = r.n;
    return { rows: rows.rows, total: total.rows[0].n, page, page_size: pageSize, counts_by_kind };
  }
}
