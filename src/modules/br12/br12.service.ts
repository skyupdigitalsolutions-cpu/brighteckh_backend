import { listOrder } from '../../common/list-sort';
import {
  BadRequestException, ConflictException, ForbiddenException, HttpException, Injectable, NotFoundException,
} from '@nestjs/common';
import { PoolClient } from 'pg';
import { PgService } from '../../common/database/pg.service';
import { employeeNames } from '../../common/database/employee-names';
import { likeTerm } from '../purchase-desk/purchase-desk.service';
import {
  AdvanceReplacementDto, ApproveRejectDto, CaseDecisionDto, ReturnCommunicationDto, CreateReplacementOutwardDto, CustodyExceptionDto,
  CustomerRefundDto, DispatchReplacementDto, DispositionDto, EvidenceDto, InspectionDto, IssueCreditNoteDto, LinkRepairJobDto,
  ListReturnCasesQueryDto, ReasonDto, RecordReceiptDto, RegisterReturnDto, ReplacementDeliveryDto,
} from './dto/br12.dto';

interface Actor { id: string; role: string; companyId: string }

/**
 * BR-12 customer returns / RMA (migration 029). Every rule lives in the DB functions br12_* / br11_*replacement* /
 * br08_*: company + customer + quantity guards, configured authority roles, the photo gate, idempotent ledger postings,
 * the BR-08 SALES_RETURN credit note and refund caps, closure conditions. This service passes the caller's company and
 * id (from the token), runs one transaction per write, writes the activity_audit_log row and returns the refreshed case.
 * BR-12 never creates a Job ID, never writes stock balances, invoices, credit notes or refunds of its own.
 */
@Injectable()
export class Br12Service {
  constructor(private readonly pg: PgService) {}

  private rethrow(e: unknown): never {
    if (e instanceof HttpException) throw e;
    const m = (e as Error).message || 'request failed';
    if (/INSUFFICIENT_STOCK/.test(m)) throw new ConflictException('Not enough free stock for the replacement: the main store has no confirmed stock of this item to ship.');
    if (/not found in this company|not found$/.test(m)) throw new NotFoundException(m);
    if (/requires the configured role|only an active|only Finance|only Purchase|cannot approve their own|maker-checker/.test(m)) {
      throw new ForbiddenException(m);
    }
    throw new BadRequestException(m);
  }

  private async audit(client: PoolClient, actor: Actor, table: string, id: string, action: string, after: unknown) {
    await client.query(
      `INSERT INTO activity_audit_log(company_id,actor_id,entity_table,entity_id,action,before_state,after_state)
       VALUES ($1,$2,$3,$4,$5,NULL,$6)`,
      [actor.companyId, actor.id, table, id, action, after ?? null],
    );
  }

  /** Case id of a child row (scoped to the caller's company); 404 otherwise. */
  private async caseOf(table: string, id: string, actor: Actor): Promise<string> {
    const sql: Record<string, string> = {
      br12_return_cases: `SELECT id AS case_id, company_id FROM br12_return_cases WHERE id=$1`,
      br12_return_lines: `SELECT return_case_id AS case_id, company_id FROM br12_return_lines WHERE id=$1`,
      br12_return_receipts: `SELECT return_case_id AS case_id, company_id FROM br12_return_receipts WHERE id=$1`,
      br12_receipt_lines: `SELECT r.return_case_id AS case_id, rl.company_id FROM br12_receipt_lines rl
                             JOIN br12_return_receipts r ON r.id = rl.receipt_id WHERE rl.id=$1`,
      br12_return_evidence: `SELECT return_case_id AS case_id, company_id FROM br12_return_evidence WHERE id=$1`,
      br12_custody_exceptions: `SELECT return_case_id AS case_id, company_id FROM br12_custody_exceptions WHERE id=$1`,
      br12_advance_replacement_exceptions: `SELECT l.return_case_id AS case_id, x.company_id FROM br12_advance_replacement_exceptions x
                             JOIN br12_return_lines l ON l.id = x.return_line_id WHERE x.id=$1`,
      br12_credit_requests: `SELECT r.return_case_id AS case_id, cr.company_id FROM br12_credit_requests cr
                             JOIN br12_dispositions d ON d.id = cr.disposition_id JOIN br12_receipt_lines rl ON rl.id = d.receipt_line_id
                             JOIN br12_return_receipts r ON r.id = rl.receipt_id WHERE cr.id=$1`,
      br12_repair_links: `SELECT r.return_case_id AS case_id, k.company_id FROM br12_repair_links k
                             JOIN br12_dispositions d ON d.id = k.disposition_id JOIN br12_receipt_lines rl ON rl.id = d.receipt_line_id
                             JOIN br12_return_receipts r ON r.id = rl.receipt_id WHERE k.id=$1`,
    };
    const r = (await this.pg.query(sql[table], [id])).rows[0];
    if (!r || r.company_id !== actor.companyId) throw new NotFoundException(`${table.replace(/^br12_/, '').replace(/_/g, ' ')} not found`);
    return r.case_id;
  }

  /** One case mutation in a transaction: run the DB function, audit, return the refreshed case. */
  private async write(caseId: string, actor: Actor, action: string, fn: (c: PoolClient) => Promise<unknown>) {
    try {
      await this.pg.tx(async (client) => {
        const result = await fn(client);
        await this.audit(client, actor, 'br12_return_cases', caseId, action, { result });
      });
    } catch (e) { this.rethrow(e); }
    return this.getCase(caseId, actor);
  }

  // ================================================================ 12A

  async register(dto: RegisterReturnDto, actor: Actor) {
    let id = '';
    try {
      await this.pg.tx(async (c) => {
        id = (await c.query(`SELECT br12_register_case($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb) AS id`, [
          actor.companyId, actor.id, dto.customer_id, dto.sales_order_id, dto.case_type, dto.source_channel,
          dto.source_evidence_uri ?? null, dto.complaint_summary, JSON.stringify(dto.lines),
        ])).rows[0].id;
        await this.audit(c, actor, 'br12_return_cases', id, 'BR12_RETURN_REGISTERED', dto);
      });
    } catch (e) { this.rethrow(e); }
    return this.getCase(id, actor);
  }

  async decide(caseId: string, dto: CaseDecisionDto, actor: Actor) {
    await this.caseOf('br12_return_cases', caseId, actor);
    return this.write(caseId, actor, `BR12_RMA_${dto.decision}`, (c) =>
      c.query(`SELECT br12_decide_case($1,$2,$3,$4,$5)`, [actor.companyId, actor.id, caseId, dto.decision, dto.reason]));
  }

  async cancel(caseId: string, dto: ReasonDto, actor: Actor) {
    await this.caseOf('br12_return_cases', caseId, actor);
    return this.write(caseId, actor, 'BR12_RETURN_CANCELLED', (c) =>
      c.query(`SELECT br12_cancel_case($1,$2,$3,$4)`, [actor.companyId, actor.id, caseId, dto.reason]));
  }

  // ================================================================ 12B

  async requestCustody(caseId: string, dto: CustodyExceptionDto, actor: Actor) {
    await this.caseOf('br12_return_cases', caseId, actor);
    return this.write(caseId, actor, 'BR12_CUSTODY_EXCEPTION_REQUESTED', (c) =>
      c.query(`SELECT br12_request_custody_exception($1,$2,$3,$4,$5)`,
        [actor.companyId, actor.id, caseId, dto.receiving_company_id, dto.custody_evidence_uri]));
  }

  async decideCustody(id: string, dto: ApproveRejectDto, actor: Actor) {
    const caseId = await this.caseOf('br12_custody_exceptions', id, actor);
    return this.write(caseId, actor, `BR12_CUSTODY_EXCEPTION_${dto.decision}`, (c) =>
      c.query(`SELECT br12_decide_custody_exception($1,$2,$3,$4,$5)`, [actor.companyId, actor.id, id, dto.decision, dto.reason]));
  }

  async recordReceipt(caseId: string, dto: RecordReceiptDto, actor: Actor) {
    await this.caseOf('br12_return_cases', caseId, actor);
    const lines = dto.lines.map((l) => ({
      return_line_id: l.return_line_id, qty: l.qty, condition: l.condition, serial: l.serial ?? null,
      accessories: l.accessories ?? [], discrepancy: l.discrepancy ?? null,
    }));
    return this.write(caseId, actor, 'BR12_RETURN_RECEIVED', async (c) => {
      const id = (await c.query(`SELECT br12_record_receipt($1,$2,$3,$4,$5,$6::jsonb,$7,$8) AS id`, [
        actor.companyId, actor.id, caseId, dto.receiving_company_id ?? null, dto.custody_exception_id ?? null,
        JSON.stringify(lines), dto.source_document_uri ?? null, dto.notes ?? null,
      ])).rows[0].id as string;
      // Mandatory upfront: the condition photos verification needs (12B-03) are saved with the receipt (one receipt line per
      // return line: UNIQUE (receipt_id, return_line_id)).
      const byLine = new Map<string, string>((await c.query(
        `SELECT id, return_line_id FROM br12_receipt_lines WHERE receipt_id = $1`, [id])).rows.map((r) => [r.return_line_id, r.id]));
      for (const l of dto.lines) {
        for (const p of l.photos) {
          await c.query(`SELECT br12_add_evidence($1,$2,$3,$4,'RECEIPT_PHOTO',$5,$6)`,
            [actor.companyId, actor.id, caseId, byLine.get(l.return_line_id), p.file_uri, p.file_name ?? null]);
        }
      }
      return { id };
    });
  }

  async addEvidence(caseId: string, dto: EvidenceDto, actor: Actor) {
    await this.caseOf('br12_return_cases', caseId, actor);
    return this.write(caseId, actor, 'BR12_EVIDENCE_ADDED', (c) =>
      c.query(`SELECT br12_add_evidence($1,$2,$3,$4,$5,$6,$7) AS id`, [
        actor.companyId, actor.id, caseId, dto.receipt_line_id ?? null, dto.evidence_kind, dto.file_uri, dto.file_name ?? null,
      ]).then((r) => r.rows[0]));
  }

  async removeEvidence(id: string, actor: Actor) {
    const caseId = await this.caseOf('br12_return_evidence', id, actor);
    return this.write(caseId, actor, 'BR12_EVIDENCE_REMOVED', (c) =>
      c.query(`SELECT br12_remove_evidence($1,$2,$3)`, [actor.companyId, actor.id, id]));
  }

  async verifyReceipt(id: string, actor: Actor) {
    const caseId = await this.caseOf('br12_return_receipts', id, actor);
    return this.write(caseId, actor, 'BR12_RETURN_RECEIPT_VERIFIED', (c) =>
      c.query(`SELECT br12_verify_receipt($1,$2,$3)`, [actor.companyId, actor.id, id]));
  }

  async inspect(receiptLineId: string, dto: InspectionDto, actor: Actor) {
    const caseId = await this.caseOf('br12_receipt_lines', receiptLineId, actor);
    return this.write(caseId, actor, 'BR12_INSPECTION_RECORDED', (c) =>
      c.query(`SELECT br12_record_inspection($1,$2,$3,$4,$5,$6) AS id`, [
        actor.companyId, actor.id, receiptLineId, dto.outcome, dto.observed_fault, dto.evidence_uri ?? null,
      ]).then((r) => r.rows[0]));
  }

  async closeRemainder(lineId: string, dto: ReasonDto, actor: Actor) {
    const caseId = await this.caseOf('br12_return_lines', lineId, actor);
    return this.write(caseId, actor, 'BR12_LINE_REMAINDER_CLOSED', (c) =>
      c.query(`SELECT br12_close_line_remainder($1,$2,$3,$4)`, [actor.companyId, actor.id, lineId, dto.reason]));
  }

  // ================================================================ 12C

  async dispose(receiptLineId: string, dto: DispositionDto, actor: Actor) {
    const caseId = await this.caseOf('br12_receipt_lines', receiptLineId, actor);
    return this.write(caseId, actor, `BR12_DISPOSITION_${dto.disposition}`, (c) =>
      c.query(`SELECT br12_decide_disposition($1,$2,$3,$4,$5,$6,$7,$8) AS id`, [
        actor.companyId, actor.id, receiptLineId, dto.disposition, dto.qty, dto.reason, dto.replacement_request_id ?? null,
        dto.return_to_customer_ref ?? null,
      ]).then((r) => r.rows[0]));
  }

  async requestAdvanceReplacement(lineId: string, dto: AdvanceReplacementDto, actor: Actor) {
    const caseId = await this.caseOf('br12_return_lines', lineId, actor);
    return this.write(caseId, actor, 'BR12_ADVANCE_REPLACEMENT_REQUESTED', (c) =>
      c.query(`SELECT br12_request_advance_replacement($1,$2,$3,$4,$5,$6,$7) AS id`, [
        actor.companyId, actor.id, lineId, dto.qty, dto.explanation, dto.customer_consent_uri, dto.commercial_risk_reference,
      ]).then((r) => r.rows[0]));
  }

  async decideAdvanceReplacement(id: string, dto: ApproveRejectDto, actor: Actor) {
    const caseId = await this.caseOf('br12_advance_replacement_exceptions', id, actor);
    return this.write(caseId, actor, `BR12_ADVANCE_REPLACEMENT_${dto.decision}`, (c) =>
      c.query(`SELECT br12_decide_advance_replacement($1,$2,$3,$4,$5) AS replacement_request_id`,
        [actor.companyId, actor.id, id, dto.decision, dto.reason]).then((r) => r.rows[0]));
  }

  async issueCreditNote(requestId: string, dto: IssueCreditNoteDto, actor: Actor) {
    const caseId = await this.caseOf('br12_credit_requests', requestId, actor);
    return this.write(caseId, actor, 'BR12_CREDIT_NOTE_ISSUED', async (c) => {
      const cn = (await c.query(`SELECT br12_fulfil_credit_request($1,$2,$3,$4) AS id`,
        [actor.companyId, actor.id, requestId, dto.reason ?? null])).rows[0].id;
      const row = (await c.query(`SELECT * FROM br08_credit_notes WHERE id=$1`, [cn])).rows[0];
      await this.audit(c, actor, 'br08_credit_notes', cn, 'BR08_SALES_RETURN_CREDIT_NOTE_ISSUED', row);
      return { credit_note_id: cn };
    });
  }

  async linkRepairJob(linkId: string, dto: LinkRepairJobDto, actor: Actor) {
    const caseId = await this.caseOf('br12_repair_links', linkId, actor);
    return this.write(caseId, actor, 'BR12_REPAIR_JOB_LINKED', (c) =>
      c.query(`SELECT br12_link_repair_job($1,$2,$3,$4)`, [actor.companyId, actor.id, linkId, dto.service_job_id]));
  }

  async communicate(caseId: string, dto: ReturnCommunicationDto, actor: Actor) {
    await this.caseOf('br12_return_cases', caseId, actor);
    return this.write(caseId, actor, 'BR12_COMMUNICATION_RECORDED', (c) =>
      c.query(`SELECT br12_record_communication($1,$2,$3,$4,$5,$6,$7,$8) AS id`, [
        actor.companyId, actor.id, caseId, dto.kind, dto.channel, dto.recipient, dto.summary, dto.evidence_uri ?? null,
      ]).then((r) => r.rows[0]));
  }

  async close(caseId: string, dto: ReasonDto, actor: Actor) {
    await this.caseOf('br12_return_cases', caseId, actor);
    return this.write(caseId, actor, 'BR12_RETURN_CLOSED', (c) =>
      c.query(`SELECT br12_close_case($1,$2,$3,$4)`, [actor.companyId, actor.id, caseId, dto.reason]));
  }

  // ================================================================ BR-11 adapter: replacement outwards

  async createReplacementOutward(dto: CreateReplacementOutwardDto, actor: Actor) {
    let id = '';
    try {
      await this.pg.tx(async (c) => {
        id = (await c.query(`SELECT br11_create_replacement_outward($1,$2,$3,$4,$5,$6,$7,$8) AS id`, [
          actor.companyId, actor.id, dto.replacement_request_id, dto.dispatch_mode, dto.dispatch_mode_note ?? null,
          dto.recipient_name, dto.destination_address, dto.carrier_name ?? null,
        ])).rows[0].id;
        await this.audit(c, actor, 'br11_replacement_outwards', id, 'BR11_REPLACEMENT_OUTWARD_CREATED', dto);
      });
    } catch (e) { this.rethrow(e); }
    return this.getReplacementOutward(id, actor);
  }

  async dispatchReplacementOutward(id: string, dto: DispatchReplacementDto, actor: Actor) {
    try {
      await this.pg.tx(async (c) => {
        await c.query(`SELECT br11_dispatch_replacement_outward($1,$2,$3,$4,$5,$6)`, [
          actor.companyId, actor.id, id, dto.packing_photo_uri, dto.custody_handover_evidence_uri, dto.tracking_reference ?? null,
        ]);
        const row = (await c.query(`SELECT * FROM br11_replacement_outwards WHERE id=$1`, [id])).rows[0];
        await this.audit(c, actor, 'br11_replacement_outwards', id, 'BR11_REPLACEMENT_DISPATCHED', row);
      });
    } catch (e) { this.rethrow(e); }
    return this.getReplacementOutward(id, actor);
  }

  async recordReplacementDelivery(id: string, dto: ReplacementDeliveryDto, actor: Actor) {
    try {
      await this.pg.tx(async (c) => {
        await c.query(`SELECT br11_record_replacement_delivery($1,$2,$3,$4,$5,$6)`, [
          actor.companyId, actor.id, id, dto.delivered_at, dto.received_by_name, dto.pod_uri,
        ]);
        await this.audit(c, actor, 'br11_replacement_outwards', id, 'BR11_REPLACEMENT_DELIVERED', dto);
      });
    } catch (e) { this.rethrow(e); }
    return this.getReplacementOutward(id, actor);
  }

  async getReplacementOutward(id: string, actor: Actor) {
    const r = (await this.pg.query(`
      SELECT o.*, so.sales_order_number, cu.customer_name, c.rma_number
        FROM br11_replacement_outwards o
        JOIN br11_sales_order_lines sl ON sl.id = o.original_sales_order_line_id
        JOIN br11_sales_orders so ON so.id = sl.sales_order_id
        JOIN customers cu ON cu.id = o.customer_id
        JOIN br12_replacement_requests rr ON rr.id = o.br12_replacement_request_id
        JOIN br12_return_lines l ON l.id = rr.return_line_id
        JOIN br12_return_cases c ON c.id = l.return_case_id
       WHERE o.id = $1`, [id])).rows[0];
    if (!r || r.company_id !== actor.companyId) throw new NotFoundException('replacement outward not found');
    return r;
  }

  // ================================================================ BR-08 adapter: customer refunds

  async postRefund(creditNoteId: string, dto: CustomerRefundDto, idem: string, actor: Actor) {
    if (!idem) throw new BadRequestException('Idempotency-Key header required');
    const existing = (await this.pg.query(`SELECT * FROM br08_customer_refunds WHERE company_id=$1 AND idempotency_key=$2`,
      [actor.companyId, idem])).rows[0];
    if (existing) {
      const same = existing.credit_note_id === creditNoteId && existing.customer_id === dto.customer_id
        && String(existing.amount_paise) === String(dto.amount_paise);
      if (!same) throw new ConflictException('Idempotency-Key already used for a different refund');
      return this.getSalesReturnCreditNote(creditNoteId, actor);
    }
    try {
      await this.pg.tx(async (c) => {
        const cn = (await c.query(`SELECT company_id FROM br08_credit_notes WHERE id=$1`, [creditNoteId])).rows[0];
        if (!cn || cn.company_id !== actor.companyId) throw new NotFoundException('credit note not found');
        const row = (await c.query(
          `INSERT INTO br08_customer_refunds(company_id,credit_note_id,customer_id,amount_paise,payment_mode,payment_reference,
             refunded_on,idempotency_key,posted_by_id)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *`,
          [actor.companyId, creditNoteId, dto.customer_id, dto.amount_paise, dto.payment_mode, dto.payment_reference,
            dto.refunded_on, idem, actor.id])).rows[0];
        await this.audit(c, actor, 'br08_customer_refunds', row.id, 'BR08_CUSTOMER_REFUND_POSTED', row);
      });
    } catch (e) {
      // a concurrent duplicate of the same key lands on the unique constraint
      if ((e as any)?.constraint === 'br08_customer_refunds_company_id_idempotency_key_key') {
        throw new ConflictException('Idempotency-Key already used');
      }
      this.rethrow(e);
    }
    return this.getSalesReturnCreditNote(creditNoteId, actor);
  }

  async getSalesReturnCreditNote(id: string, actor: Actor) {
    const cn = (await this.pg.query(
      `SELECT cn.*, i.invoice_number FROM br08_credit_notes cn JOIN br08_invoices i ON i.id = cn.invoice_id WHERE cn.id=$1`,
      [id])).rows[0];
    if (!cn || cn.company_id !== actor.companyId) throw new NotFoundException('credit note not found');
    const [lines, refunds] = await Promise.all([
      this.pg.query(`SELECT * FROM br08_credit_note_lines WHERE credit_note_id=$1 ORDER BY line_no`, [id]),
      this.pg.query(`SELECT * FROM br08_customer_refunds WHERE credit_note_id=$1 ORDER BY posted_at`, [id]),
    ]);
    const refunded = refunds.rows.reduce((a, r) => a + BigInt(r.amount_paise), 0n);
    // Refundable now = what br08_guard_customer_refund (031) will accept: the credit note's remainder AND the money actually
    // received on its invoice (amount_paid_paise) less refunds already posted against ANY credit note of that invoice.
    const inv = (await this.pg.query(
      `SELECT i.amount_paid_paise,
              (SELECT COALESCE(sum(r.amount_paise), 0) FROM br08_customer_refunds r JOIN br08_credit_notes x ON x.id = r.credit_note_id
                WHERE x.invoice_id = i.id) AS refunded_on_invoice
         FROM br08_invoices i WHERE i.id = $1`, [cn.invoice_id])).rows[0];
    const cnRemaining = BigInt(cn.total_paise) - refunded;
    const paidLeft = BigInt(inv.amount_paid_paise) - BigInt(inv.refunded_on_invoice);
    const lower = cnRemaining < paidLeft ? cnRemaining : paidLeft;
    const refundable = lower > 0n ? lower : 0n;
    return {
      id: cn.id, credit_note_number: cn.credit_note_number, reason_code: cn.reason_code, invoice_id: cn.invoice_id,
      invoice_number: cn.invoice_number, customer_id: cn.customer_id, total_paise: String(cn.total_paise),
      refunded_paise: String(refunded), credit_note_remaining_paise: String(cnRemaining),
      invoice_paid_paise: String(inv.amount_paid_paise), invoice_refunded_paise: String(inv.refunded_on_invoice),
      refundable_paise: String(refundable),
      lines: lines.rows, refunds: refunds.rows,
      employee_names: await employeeNames(this.pg, actor.companyId, refunds.rows),
    };
  }

  // ================================================================ reads

  async listCases(q: ListReturnCasesQueryDto, actor: Actor) {
    const page = q.page ?? 1;
    const pageSize = q.page_size ?? 25;
    const where = `c.company_id = $1 AND ($2::text IS NULL OR c.status = $2)
      AND ($3::text IS NULL OR c.rma_number ILIKE $3 OR so.sales_order_number ILIKE $3 OR cu.customer_name ILIKE $3
           OR cu.customer_code ILIKE $3)`;
    const params = [actor.companyId, q.status ?? null, likeTerm(q.search)];
    const from = `FROM br12_return_cases c JOIN br11_sales_orders so ON so.id = c.sales_order_id JOIN customers cu ON cu.id = c.customer_id
      LEFT JOIN employees reg ON reg.id = c.registered_by_id`;
    const [total, rows] = await Promise.all([
      this.pg.query<{ n: number }>(`SELECT count(*)::int AS n ${from} WHERE ${where}`, params),
      this.pg.query(`
        SELECT c.id, c.rma_number, c.status, c.case_type, c.customer_id, cu.customer_name, c.sales_order_id, so.sales_order_number,
               c.registered_at, reg.full_name AS registered_by_name,
               (SELECT count(*)::int FROM br12_return_lines l WHERE l.return_case_id = c.id) AS lines_count,
               (SELECT trim_scale(COALESCE(sum(l.requested_qty),0))::text FROM br12_return_lines l WHERE l.return_case_id = c.id) AS requested_qty,
               CASE WHEN c.status IN ('CLOSED','CANCELLED') THEN NULL ELSE br12_closure_blocker(c.id) END AS closure_blocker
          ${from} WHERE ${where}
         ORDER BY ${listOrder(q.sort, { at: 'GREATEST(c.registered_at, c.decided_at, c.last_delivered_at, c.closed_at)', id: 'c.id' })}
         LIMIT $4 OFFSET $5`,
      [...params, pageSize, (page - 1) * pageSize]),
    ]);
    return { rows: rows.rows, total: total.rows[0].n, page, page_size: pageSize };
  }

  async getCase(caseId: string, actor: Actor) {
    const c = (await this.pg.query(`
      SELECT c.*, cu.customer_name, so.sales_order_number FROM br12_return_cases c
        JOIN customers cu ON cu.id = c.customer_id JOIN br11_sales_orders so ON so.id = c.sales_order_id WHERE c.id = $1`,
    [caseId])).rows[0];
    if (!c || c.company_id !== actor.companyId) throw new NotFoundException('return case not found');
    const q = (sql: string) => this.pg.query(sql, [caseId]).then((r) => r.rows);
    const [lines, events, receipts, rlines, evidence, inspections, postings, dispositions, credits, replReqs, outwards, repairs,
      custody, advance, comms, blocker, cfg] = await Promise.all([
      q(`SELECT l.*, sol.line_no, i.item_code, sol.description_snapshot AS description,
                trim_scale(br11_line_delivered_qty(l.sales_order_line_id))::text AS delivered_qty,
                trim_scale(COALESCE((SELECT sum(received_qty) FROM br12_receipt_lines x WHERE x.return_line_id = l.id), 0))::text AS received_qty,
                trim_scale(CASE WHEN l.status = 'AUTHORISED' THEN GREATEST(l.authorised_qty - l.closed_short_qty
                  - COALESCE((SELECT sum(received_qty) FROM br12_receipt_lines x WHERE x.return_line_id = l.id), 0), 0) ELSE 0 END)::text AS open_qty
           FROM br12_return_lines l JOIN br11_sales_order_lines sol ON sol.id = l.sales_order_line_id
           JOIN fdn_item_master i ON i.id = l.item_id WHERE l.return_case_id = $1 ORDER BY sol.line_no`),
      q(`SELECT * FROM br12_authorisation_events WHERE return_case_id = $1 ORDER BY decided_at`),
      q(`SELECT * FROM br12_return_receipts WHERE return_case_id = $1 ORDER BY received_at`),
      q(`SELECT rl.* FROM br12_receipt_lines rl JOIN br12_return_receipts r ON r.id = rl.receipt_id WHERE r.return_case_id = $1`),
      q(`SELECT * FROM br12_return_evidence WHERE return_case_id = $1 ORDER BY recorded_at, id`),
      q(`SELECT ti.* FROM br12_technical_inspections ti JOIN br12_receipt_lines rl ON rl.id = ti.receipt_line_id
           JOIN br12_return_receipts r ON r.id = rl.receipt_id WHERE r.return_case_id = $1`),
      q(`SELECT p.* FROM br12_inventory_postings p JOIN br12_receipt_lines rl ON rl.id = p.receipt_line_id
           JOIN br12_return_receipts r ON r.id = rl.receipt_id WHERE r.return_case_id = $1 ORDER BY p.requested_at`),
      q(`SELECT d.*, br12_disposition_done(d.id) AS done FROM br12_dispositions d JOIN br12_receipt_lines rl ON rl.id = d.receipt_line_id
           JOIN br12_return_receipts r ON r.id = rl.receipt_id WHERE r.return_case_id = $1 ORDER BY d.decided_at`),
      q(`SELECT cr.*, i.invoice_number, cn.credit_note_number, cn.total_paise::text AS credit_note_total_paise,
                COALESCE((SELECT sum(amount_paise) FROM br08_customer_refunds f WHERE f.credit_note_id = cr.br08_credit_note_id), 0)::text AS refunded_paise
           FROM br12_credit_requests cr JOIN br08_invoices i ON i.id = cr.invoice_id
           LEFT JOIN br08_credit_notes cn ON cn.id = cr.br08_credit_note_id
           JOIN br12_dispositions d ON d.id = cr.disposition_id JOIN br12_receipt_lines rl ON rl.id = d.receipt_line_id
           JOIN br12_return_receipts r ON r.id = rl.receipt_id WHERE r.return_case_id = $1`),
      q(`SELECT rr.* FROM br12_replacement_requests rr JOIN br12_return_lines l ON l.id = rr.return_line_id WHERE l.return_case_id = $1`),
      q(`SELECT o.* FROM br11_replacement_outwards o JOIN br12_replacement_requests rr ON rr.id = o.br12_replacement_request_id
           JOIN br12_return_lines l ON l.id = rr.return_line_id WHERE l.return_case_id = $1`),
      q(`SELECT k.* FROM br12_repair_links k JOIN br12_dispositions d ON d.id = k.disposition_id
           JOIN br12_receipt_lines rl ON rl.id = d.receipt_line_id JOIN br12_return_receipts r ON r.id = rl.receipt_id
          WHERE r.return_case_id = $1`),
      q(`SELECT * FROM br12_custody_exceptions WHERE return_case_id = $1 ORDER BY requested_at`),
      q(`SELECT x.* FROM br12_advance_replacement_exceptions x JOIN br12_return_lines l ON l.id = x.return_line_id
          WHERE l.return_case_id = $1 ORDER BY x.requested_at`),
      q(`SELECT * FROM br12_communications WHERE return_case_id = $1 ORDER BY sent_at`),
      q(`SELECT CASE WHEN status IN ('CLOSED','CANCELLED') THEN NULL ELSE br12_closure_blocker(id) END AS b FROM br12_return_cases WHERE id = $1`),
      this.pg.query(`SELECT br12_configured_role($1,'RMA') AS rma, br12_configured_role($1,'CUSTODY') AS custody,
                            br12_configured_role($1,'ADVANCE_REPLACEMENT') AS adv,
                            (SELECT customer_return_window_days FROM company_policy_config WHERE company_id = $1) AS window,
                            (SELECT return_freight_payer FROM company_policy_config WHERE company_id = $1) AS freight`,
      [actor.companyId]).then((r) => r.rows),
    ]);
    const by = <T extends Record<string, any>>(rows: T[], key: string) => {
      const m = new Map<string, T[]>();
      for (const r of rows) m.set(r[key], [...(m.get(r[key]) ?? []), r]);
      return m;
    };
    const one = <T extends Record<string, any>>(rows: T[], key: string) => new Map(rows.map((r) => [r[key], r]));
    const creditBy = one(credits, 'disposition_id');
    const replById = one(replReqs, 'id');
    const outwardByReq = one(outwards, 'br12_replacement_request_id');
    const repairBy = one(repairs, 'disposition_id');
    const postBy = by(postings, 'disposition_id');
    const dispView = (d: any) => ({
      ...d,
      postings: postBy.get(d.id) ?? [],
      credit_request: creditBy.get(d.id) ?? null,
      replacement_request: d.replacement_request_id ? replById.get(d.replacement_request_id) ?? null : null,
      replacement_outward: d.replacement_request_id ? outwardByReq.get(d.replacement_request_id) ?? null : null,
      repair_link: repairBy.get(d.id) ?? null,
    });
    const evidenceBy = by(evidence.filter((e) => e.receipt_line_id), 'receipt_line_id');
    const inspectionBy = one(inspections, 'receipt_line_id');
    const quarantinePosts = by(postings.filter((p) => !p.disposition_id), 'receipt_line_id');
    const dispBy = by(dispositions, 'receipt_line_id');
    const rlinesBy = by(rlines, 'receipt_id');
    const conf = cfg[0];
    const view = {
      ...c,
      lines,
      authorisation_events: events,
      receipts: receipts.map((r) => ({
        ...r,
        lines: (rlinesBy.get(r.id) ?? []).map((rl) => ({
          ...rl,
          evidence: evidenceBy.get(rl.id) ?? [],
          inspection: inspectionBy.get(rl.id) ?? null,
          postings: quarantinePosts.get(rl.id) ?? [],
          dispositions: (dispBy.get(rl.id) ?? []).map(dispView),
        })),
      })),
      evidence: evidence.filter((e) => !e.receipt_line_id),
      custody_exceptions: custody,
      advance_replacements: advance.map((x) => {
        const req = replReqs.find((r) => r.advance_exception_id === x.id) ?? null;
        return { ...x, replacement_request: req, replacement_outward: req ? outwardByReq.get(req.id) ?? null : null };
      }),
      communications: comms,
      closure_blocker: blocker[0]?.b ?? null,
      sla: {
        status: 'PENDING_CONFIG',
        reason: 'RMA SLA targets are not configured (12C-10 / D05): no due dates, no breach is ever reported',
      },
      config: {
        rma_authority_role: conf.rma, return_window_days: conf.window, freight_payer: conf.freight,
        advance_replacement_role: conf.adv, custody_authority_role: conf.custody,
      },
    };
    const employee_names = await employeeNames(this.pg, actor.companyId, view);
    const nameOf = (id: string | null | undefined) => (id ? employee_names[id] ?? null : null);
    return {
      ...view,
      registered_by_name: nameOf(c.registered_by_id),
      decided_by_name: nameOf(c.decided_by_id),
      closed_by_name: nameOf(c.closed_by_id),
      employee_names,
    };
  }
}
