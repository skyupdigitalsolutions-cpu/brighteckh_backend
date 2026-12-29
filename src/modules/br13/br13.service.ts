import { listOrder } from '../../common/list-sort';
import {
  BadRequestException, ConflictException, ForbiddenException, HttpException, Injectable, NotFoundException,
} from '@nestjs/common';
import { PoolClient } from 'pg';
import { PgService } from '../../common/database/pg.service';
import { employeeNames } from '../../common/database/employee-names';
import { likeTerm } from '../purchase-desk/purchase-desk.service';
import {
  ApPostingDto, ApRequestDto, Br13ReasonDto, CloseSupplierReturnDto, CreateSupplierOutwardDto, EngineerOpinionDto, FormalClaimDto,
  HandoverOutwardDto, ListApRequestsQueryDto, ListSupplierInvoicesQueryDto, ListSupplierReturnsQueryDto, PackOutwardLineDto,
  RaiseDisputeDto, RegisterSupplierReturnDto, RemedyDto, ReplacementGrnDto, ResolveDisputeDto, SupplierAckDto,
  SupplierCommunicationDto, SupplierInvoiceDto, SupplierReturnDecisionDto, SupplierReturnEvidenceDto,
} from './dto/br13.dto';

interface Actor { id: string; role: string; companyId: string }

/**
 * BR-13 supplier returns & AP recovery (migration 032). Every rule lives in the DB functions br13_* / br06_* / br08_*:
 * BR-06 eligible quantity + ledger custody (ON_HOLD), configured authorities + maker-checker, the packing gate, ledger
 * postings (stored journal ids), custody release for unposted goods, partial supplier acknowledgements, disputes,
 * remedy verification against the owning rows (replacement GRN / Finance AP posting), the separate supplier-AP adapter
 * caps, closure conditions. This service passes the caller's company + id (from the token), runs one transaction per
 * write, writes the activity_audit_log row and returns the refreshed case. BR-13 never creates a Job ID and never
 * writes stock balances itself.
 */
@Injectable()
export class Br13Service {
  constructor(private readonly pg: PgService) {}

  private rethrow(e: unknown): never {
    if (e instanceof HttpException) throw e;
    const m = (e as Error).message || 'request failed';
    if (/Idempotency-Key already used/.test(m)) throw new ConflictException(m);
    if (/INSUFFICIENT_STOCK/.test(m)) throw new ConflictException('Not enough stock: the store no longer holds this quantity of the item, so it cannot be handed to the supplier.');
    if (/not found in this company|not found$/.test(m)) throw new NotFoundException(m);
    if (/requires the configured role|only an active|maker-checker/.test(m)) throw new ForbiddenException(m);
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
  private async caseOf(kind: string, id: string, actor: Actor): Promise<string> {
    const sql: Record<string, string> = {
      case: `SELECT id AS case_id, company_id FROM br13_cases WHERE id=$1`,
      case_line: `SELECT case_id, company_id FROM br13_case_lines WHERE id=$1`,
      return_line: `SELECT cl.case_id, l.company_id FROM br06_supplier_return_lines l
                      JOIN br13_case_lines cl ON cl.br06_return_line_id = l.id WHERE l.id=$1`,
      outward: `SELECT case_id, company_id FROM br13_outwards WHERE id=$1`,
      outward_line: `SELECT o.case_id, ol.company_id FROM br13_outward_lines ol JOIN br13_outwards o ON o.id = ol.outward_id WHERE ol.id=$1`,
      dispute: `SELECT case_id, company_id FROM br13_disputes WHERE id=$1`,
      remedy: `SELECT cl.case_id, m.company_id FROM br13_remedies m JOIN br13_case_lines cl ON cl.id = m.case_line_id WHERE m.id=$1`,
      ap_request: `SELECT case_id, company_id FROM br13_ap_requests WHERE id=$1`,
    };
    const r = (await this.pg.query(sql[kind], [id])).rows[0];
    if (!r || r.company_id !== actor.companyId) throw new NotFoundException(`supplier return ${kind.replace(/_/g, ' ')} not found`);
    return r.case_id;
  }

  /** One case mutation in a transaction: run the DB function, audit, return the refreshed case. */
  private async write(caseId: string, actor: Actor, action: string, fn: (c: PoolClient) => Promise<unknown>) {
    try {
      await this.pg.tx(async (client) => {
        const result = await fn(client);
        await this.audit(client, actor, 'br13_cases', caseId, action, { result });
      });
    } catch (e) { this.rethrow(e); }
    return this.getCase(caseId, actor);
  }

  private one = (sql: string, params: unknown[]) => (c: PoolClient) => c.query(sql, params).then((r) => r.rows[0]);

  // ================================================================ 13A

  async register(dto: RegisterSupplierReturnDto, actor: Actor) {
    let id = '';
    try {
      await this.pg.tx(async (c) => {
        id = (await c.query(`SELECT br13_register_case($1,$2,$3,$4,$5,$6::jsonb) AS id`, [
          actor.companyId, actor.id, dto.po_id, dto.grn_id, dto.problem_description,
          JSON.stringify(dto.lines.map(({ defect_photos: _p, ...l }) => l)),
        ])).rows[0].id;
        // Mandatory upfront: the defect photos authorisation needs are saved with the registration. br13_register_case numbers
        // the lines in input order (line_no = index + 1).
        const byNo = new Map<number, string>((await c.query(
          `SELECT rl.line_no, cl.id FROM br13_case_lines cl JOIN br06_supplier_return_lines rl ON rl.id = cl.br06_return_line_id
            WHERE cl.case_id = $1`, [id])).rows.map((r) => [Number(r.line_no), r.id]));
        for (const [i, l] of dto.lines.entries()) {
          for (const p of l.defect_photos ?? []) {
            await c.query(`SELECT br13_add_evidence($1,$2,$3,$4,NULL,'DEFECT_PHOTO',$5,$6)`,
              [actor.companyId, actor.id, id, byNo.get(i + 1), p.file_uri, p.file_name ?? null]);
          }
        }
        await this.audit(c, actor, 'br13_cases', id, 'BR13_SUPPLIER_RETURN_REGISTERED', dto);
      });
    } catch (e) { this.rethrow(e); }
    return this.getCase(id, actor);
  }

  async decide(caseId: string, dto: SupplierReturnDecisionDto, actor: Actor) {
    await this.caseOf('case', caseId, actor);
    return this.write(caseId, actor, `BR13_SUPPLIER_RETURN_${dto.decision}`, this.one(
      `SELECT br13_decide_case($1,$2,$3,$4,$5) AS outcome`, [actor.companyId, actor.id, caseId, dto.decision, dto.reason]));
  }

  async cancel(caseId: string, dto: Br13ReasonDto, actor: Actor) {
    await this.caseOf('case', caseId, actor);
    return this.write(caseId, actor, 'BR13_SUPPLIER_RETURN_CANCELLED', this.one(
      `SELECT br13_cancel_case($1,$2,$3,$4)`, [actor.companyId, actor.id, caseId, dto.reason]));
  }

  async addEvidence(caseId: string, dto: SupplierReturnEvidenceDto, actor: Actor) {
    await this.caseOf('case', caseId, actor);
    return this.write(caseId, actor, 'BR13_EVIDENCE_ADDED', this.one(
      `SELECT br13_add_evidence($1,$2,$3,$4,$5,$6,$7,$8) AS id`, [
        actor.companyId, actor.id, caseId, dto.case_line_id ?? null, dto.outward_line_id ?? null, dto.evidence_kind,
        dto.file_uri, dto.file_name ?? null,
      ]));
  }

  async engineerOpinion(caseLineId: string, dto: EngineerOpinionDto, actor: Actor) {
    const caseId = await this.caseOf('case_line', caseLineId, actor);
    return this.write(caseId, actor, 'BR13_ENGINEER_OPINION', this.one(
      `SELECT br13_record_engineer_opinion($1,$2,$3,$4,$5) AS id`, [actor.companyId, actor.id, caseLineId, dto.opinion, dto.notes]));
  }

  async formalClaim(caseId: string, dto: FormalClaimDto, actor: Actor) {
    await this.caseOf('case', caseId, actor);
    return this.write(caseId, actor, 'BR13_FORMAL_CLAIM_RAISED', this.one(
      `SELECT br13_raise_formal_claim($1,$2,$3,$4,$5) AS id`,
      [actor.companyId, actor.id, caseId, dto.claim_reference ?? null, dto.claim_evidence_uri]));
  }

  // ================================================================ 13B

  async createOutward(caseId: string, dto: CreateSupplierOutwardDto, actor: Actor) {
    await this.caseOf('case', caseId, actor);
    return this.write(caseId, actor, 'BR13_OUTWARD_CREATED', this.one(
      `SELECT br13_create_outward($1,$2,$3,$4,$5,$6,$7::jsonb) AS id`, [
        actor.companyId, actor.id, caseId, dto.dispatch_mode, dto.carrier ?? null, dto.tracking_reference ?? null,
        JSON.stringify(dto.lines),
      ]));
  }

  async pack(outwardLineId: string, dto: PackOutwardLineDto, actor: Actor) {
    const caseId = await this.caseOf('outward_line', outwardLineId, actor);
    return this.write(caseId, actor, 'BR13_OUTWARD_LINE_PACKED', async (c) => {
      // Mandatory upfront: the packing photo is taken at the pack (same Purchase user); handover refuses a line without one.
      const photo = dto.packing_photo_uri?.trim() || null;
      const has = (await c.query(`SELECT EXISTS (SELECT 1 FROM br13_evidence WHERE outward_line_id = $1 AND evidence_kind = 'PACKING_PHOTO') AS x`,
        [outwardLineId])).rows[0].x;
      if (!photo && !has) throw new BadRequestException('Packing photo is required to pack this line: handover refuses a line without one.');
      if (photo) {
        await c.query(`SELECT br13_add_evidence($1,$2,$3,NULL,$4,'PACKING_PHOTO',$5,$6)`,
          [actor.companyId, actor.id, caseId, outwardLineId, photo, dto.packing_photo_name?.trim() || 'packing-photo']);
      }
      return (await c.query(`SELECT br13_pack_outward_line($1,$2,$3,$4,$5,$6)`,
        [actor.companyId, actor.id, outwardLineId, dto.part_number, dto.serial ?? null, dto.qty])).rows[0];
    });
  }

  async handover(outwardId: string, dto: HandoverOutwardDto, actor: Actor) {
    const caseId = await this.caseOf('outward', outwardId, actor);
    return this.write(caseId, actor, 'BR13_OUTWARD_HANDED_OVER', this.one(
      `SELECT br13_handover_outward($1,$2,$3,$4,$5,$6)`,
      [actor.companyId, actor.id, outwardId, dto.collected_by_name, dto.handover_evidence_uri, dto.tracking_reference ?? null]));
  }

  async cancelOutward(outwardId: string, dto: Br13ReasonDto, actor: Actor) {
    const caseId = await this.caseOf('outward', outwardId, actor);
    return this.write(caseId, actor, 'BR13_OUTWARD_CANCELLED', this.one(
      `SELECT br13_cancel_outward($1,$2,$3,$4)`, [actor.companyId, actor.id, outwardId, dto.reason]));
  }

  async acknowledge(outwardLineId: string, dto: SupplierAckDto, actor: Actor) {
    const caseId = await this.caseOf('outward_line', outwardLineId, actor);
    return this.write(caseId, actor, 'BR13_SUPPLIER_ACKNOWLEDGEMENT', this.one(
      `SELECT br13_record_supplier_ack($1,$2,$3,$4,$5,$6,$7::date,$8,$9,$10) AS id`, [
        actor.companyId, actor.id, outwardLineId, dto.accepted_qty ?? 0, dto.rejected_qty ?? 0, dto.disputed_qty ?? 0,
        dto.acknowledged_on, dto.supplier_reference ?? null, dto.evidence_uri, dto.dispute_note ?? null,
      ]));
  }

  async raiseDispute(caseId: string, dto: RaiseDisputeDto, actor: Actor) {
    await this.caseOf('case', caseId, actor);
    return this.write(caseId, actor, 'BR13_DISPUTE_RAISED', this.one(
      `SELECT br13_raise_dispute($1,$2,$3,$4) AS id`, [actor.companyId, actor.id, caseId, dto.description]));
  }

  async resolveDispute(disputeId: string, dto: ResolveDisputeDto, actor: Actor) {
    const caseId = await this.caseOf('dispute', disputeId, actor);
    return this.write(caseId, actor, 'BR13_DISPUTE_RESOLVED', this.one(
      `SELECT br13_resolve_dispute($1,$2,$3,$4)`, [actor.companyId, actor.id, disputeId, dto.resolution]));
  }

  // ================================================================ 13C

  async remedy(caseLineId: string, dto: RemedyDto, actor: Actor) {
    const caseId = await this.caseOf('case_line', caseLineId, actor);
    return this.write(caseId, actor, `BR13_REMEDY_${dto.remedy_kind}`, this.one(
      `SELECT br13_record_remedy($1,$2,$3,$4,$5,$6,$7) AS id`,
      [actor.companyId, actor.id, caseLineId, dto.remedy_kind, dto.qty, dto.amount_paise ?? null, dto.reason]));
  }

  async approveSettlement(remedyId: string, actor: Actor) {
    const caseId = await this.caseOf('remedy', remedyId, actor);
    return this.write(caseId, actor, 'BR13_SETTLEMENT_APPROVED', this.one(
      `SELECT br13_approve_settlement($1,$2,$3)`, [actor.companyId, actor.id, remedyId]));
  }

  async requestAp(remedyId: string, dto: ApRequestDto, idem: string | undefined, actor: Actor) {
    if (!idem || !idem.trim()) throw new BadRequestException('Idempotency-Key header is required');
    const caseId = await this.caseOf('remedy', remedyId, actor);
    return this.write(caseId, actor, 'BR13_AP_REQUESTED', this.one(
      `SELECT br13_request_ap($1,$2,$3,$4,$5,$6) AS id`,
      [actor.companyId, actor.id, remedyId, dto.supplier_invoice_ref_id, dto.amount_paise, idem.trim()]));
  }

  async communication(caseId: string, dto: SupplierCommunicationDto, actor: Actor) {
    await this.caseOf('case', caseId, actor);
    return this.write(caseId, actor, 'BR13_COMMUNICATION', this.one(
      `SELECT br13_record_communication($1,$2,$3,$4,$5,$6,$7,$8) AS id`, [
        actor.companyId, actor.id, caseId, dto.comm_kind, dto.channel, dto.summary, dto.evidence_uri ?? null, dto.sent_at ?? null,
      ]));
  }

  async close(caseId: string, dto: CloseSupplierReturnDto, actor: Actor) {
    await this.caseOf('case', caseId, actor);
    return this.write(caseId, actor, 'BR13_SUPPLIER_RETURN_CLOSED', this.one(
      `SELECT br13_close_case($1,$2,$3,$4,$5)`, [actor.companyId, actor.id, caseId, dto.reason, dto.review_evidence_uri]));
  }

  // ================================================================ BR-06 replacement GRN

  async replacementGrn(returnLineId: string, dto: ReplacementGrnDto, actor: Actor) {
    const caseId = await this.caseOf('return_line', returnLineId, actor);
    let grnId = '';
    try {
      await this.pg.tx(async (c) => {
        grnId = (await c.query(`SELECT br06_create_replacement_grn($1,$2,$3,$4,$5) AS id`,
          [actor.companyId, actor.id, returnLineId, dto.qty, dto.notes ?? null])).rows[0].id;
        await this.audit(c, actor, 'br06_grns', grnId, 'BR06_REPLACEMENT_GRN_CREATED', { case_id: caseId, return_line_id: returnLineId, ...dto });
      });
    } catch (e) { this.rethrow(e); }
    const grn = (await this.pg.query(`SELECT * FROM br06_grns WHERE id=$1`, [grnId])).rows[0];
    const lines = (await this.pg.query(`SELECT * FROM br06_grn_lines WHERE grn_id=$1`, [grnId])).rows;
    return { ...grn, lines };
  }

  // ================================================================ BR-08 supplier-AP adapter

  async registerInvoice(dto: SupplierInvoiceDto, actor: Actor) {
    let id = '';
    try {
      await this.pg.tx(async (c) => {
        id = (await c.query(`SELECT br08_register_supplier_invoice($1,$2,$3,$4,$5::date,$6,$7,$8,$9,$10) AS id`, [
          actor.companyId, actor.id, dto.po_id, dto.supplier_invoice_number, dto.invoice_date, dto.currency_code.toUpperCase(),
          dto.taxable_paise, dto.tax_paise, dto.paid_paise ?? 0, dto.document_uri,
        ])).rows[0].id;
        await this.audit(c, actor, 'br08_supplier_invoice_refs', id, 'BR08_SUPPLIER_INVOICE_REGISTERED', dto);
      });
    } catch (e) {
      if ((e as any)?.code === '23505' && /supplier_invoice/.test((e as any)?.constraint ?? '')) {
        throw new ConflictException('this supplier invoice number is already registered on the PO');
      }
      this.rethrow(e);
    }
    return (await this.listInvoices({}, actor, id))[0];
  }

  async listInvoices(q: ListSupplierInvoicesQueryDto, actor: Actor, id?: string) {
    return (await this.pg.query(`
      SELECT s.id, s.company_id, s.po_id, p.po_number, s.supplier_id, p.supplier_name_snapshot, s.supplier_invoice_number,
             to_char(s.invoice_date,'YYYY-MM-DD') AS invoice_date, s.currency_code, s.taxable_paise::text, s.tax_paise::text,
             s.total_paise::text, s.paid_paise::text, s.document_uri, s.registered_by_id, re.full_name AS registered_by_name, s.registered_at,
             COALESCE((SELECT sum(amount_paise) FROM br08_supplier_ap_postings x WHERE x.supplier_invoice_ref_id = s.id
                         AND x.posting_kind = 'VENDOR_CREDIT'), 0)::text AS credited_paise,
             COALESCE((SELECT sum(amount_paise) FROM br08_supplier_ap_postings x WHERE x.supplier_invoice_ref_id = s.id
                         AND x.posting_kind = 'SUPPLIER_REFUND'), 0)::text AS refunded_paise,
             sr.supplier_reference AS po_supplier_reference, COALESCE(sr.supplier_quote_refs, ARRAY[]::varchar[]) AS po_supplier_quote_refs
        FROM br08_supplier_invoice_refs s JOIN br06_supplier_purchase_orders p ON p.id = s.po_id
        LEFT JOIN LATERAL br06_po_supplier_refs(p.id) sr ON true
        LEFT JOIN employees re ON re.id = s.registered_by_id
       WHERE s.company_id = $1 AND ($2::uuid IS NULL OR s.po_id = $2) AND ($3::uuid IS NULL OR s.id = $3)
       ORDER BY ${listOrder(q.sort, { at: `GREATEST(s.registered_at,
                   (SELECT max(x.posted_at) FROM br08_supplier_ap_postings x WHERE x.supplier_invoice_ref_id = s.id))`, id: 's.id' })}`,
      [actor.companyId, q.po_id ?? null, id ?? null])).rows;
  }

  async listApRequests(q: ListApRequestsQueryDto, actor: Actor, id?: string) {
    return (await this.pg.query(`
      SELECT r.id, r.company_id, r.case_id, c.case_number, r.remedy_id, m.remedy_kind, r.request_kind, r.supplier_invoice_ref_id,
             s.supplier_invoice_number, r.supplier_id, c.supplier_name_snapshot, r.amount_paise::text, r.currency_code,
             r.line_basis_paise::text, r.status, r.requested_by_id, e.full_name AS requested_by_name, r.requested_at,
             pe.full_name AS posted_by_name, po.po_number,
             sr.supplier_reference AS po_supplier_reference, COALESCE(sr.supplier_quote_refs, ARRAY[]::varchar[]) AS po_supplier_quote_refs,
             CASE WHEN p.id IS NULL THEN NULL ELSE (to_jsonb(p) - 'idempotency_key')
               || jsonb_build_object('amount_paise', p.amount_paise::text) END AS posting
        FROM br13_ap_requests r JOIN br13_cases c ON c.id = r.case_id JOIN br13_remedies m ON m.id = r.remedy_id
        JOIN br08_supplier_invoice_refs s ON s.id = r.supplier_invoice_ref_id
        JOIN br06_supplier_purchase_orders po ON po.id = s.po_id
        LEFT JOIN LATERAL br06_po_supplier_refs(po.id) sr ON true
        LEFT JOIN employees e ON e.id = r.requested_by_id
        LEFT JOIN br08_supplier_ap_postings p ON p.ap_request_id = r.id
        LEFT JOIN employees pe ON pe.id = p.posted_by_id
       WHERE r.company_id = $1 AND ($2::text IS NULL OR r.status = $2) AND ($3::uuid IS NULL OR r.case_id = $3)
         AND ($4::uuid IS NULL OR r.id = $4)
       ORDER BY ${listOrder(q.sort, { at: `GREATEST(r.requested_at,
                   (SELECT max(x.posted_at) FROM br08_supplier_ap_postings x WHERE x.ap_request_id = r.id))`, id: 'r.id' })}`,
    [actor.companyId, q.status ?? null, q.case_id ?? null, id ?? null])).rows;
  }

  async postAp(requestId: string, dto: ApPostingDto, idem: string | undefined, actor: Actor) {
    if (!idem || !idem.trim()) throw new BadRequestException('Idempotency-Key header is required');
    const caseId = await this.caseOf('ap_request', requestId, actor);
    try {
      await this.pg.tx(async (c) => {
        const id = (await c.query(`SELECT br08_post_supplier_ap($1,$2,$3,$4,$5,$6::date,$7) AS id`, [
          actor.companyId, actor.id, requestId, dto.external_ap_document_ref, dto.bank_reference ?? null, dto.posted_on, idem.trim(),
        ])).rows[0].id;
        await this.audit(c, actor, 'br08_supplier_ap_postings', id, 'BR08_SUPPLIER_AP_POSTED', { case_id: caseId, request_id: requestId, ...dto });
      });
    } catch (e) {
      if ((e as any)?.constraint === 'br08_supplier_ap_postings_company_id_idempotency_key_key') {
        throw new ConflictException('Idempotency-Key already used');
      }
      this.rethrow(e);
    }
    return (await this.listApRequests({}, actor, requestId))[0];
  }

  // ================================================================ reads

  async listCases(q: ListSupplierReturnsQueryDto, actor: Actor) {
    const page = q.page ?? 1;
    const pageSize = q.page_size ?? 25;
    const where = `c.company_id = $1 AND ($2::text IS NULL OR c.status = $2) AND ($3::uuid IS NULL OR c.po_id = $3)
      AND ($4::text IS NULL OR c.case_number ILIKE $4 OR p.po_number ILIKE $4 OR g.grn_number ILIKE $4
           OR c.supplier_name_snapshot ILIKE $4)`;
    const params = [actor.companyId, q.status ?? null, q.po_id ?? null, likeTerm(q.search)];
    const from = `FROM br13_cases c JOIN br06_supplier_purchase_orders p ON p.id = c.po_id JOIN br06_grns g ON g.id = c.source_grn_id
      LEFT JOIN employees reg ON reg.id = c.registered_by_id`;
    const [total, rows] = await Promise.all([
      this.pg.query<{ n: number }>(`SELECT count(*)::int AS n ${from} WHERE ${where}`, params),
      this.pg.query(`
        SELECT c.id, c.case_number, c.status, c.hold_reason, c.po_id, p.po_number, c.source_grn_id, g.grn_number, c.supplier_id,
               c.supplier_name_snapshot, c.registered_at, reg.full_name AS registered_by_name,
               (SELECT count(*)::int FROM br13_case_lines l WHERE l.case_id = c.id) AS lines_count,
               (SELECT count(*)::int FROM br13_disputes d WHERE d.case_id = c.id AND d.status = 'OPEN') AS open_disputes,
               CASE WHEN c.status = 'AUTHORISED' THEN br13_closure_blocker(c.id) END AS closure_blocker
          ${from} WHERE ${where}
         ORDER BY ${listOrder(q.sort, { at: 'GREATEST(c.registered_at, c.decided_at, c.closed_at)', id: 'c.id' })}
         LIMIT $5 OFFSET $6`,
      [...params, pageSize, (page - 1) * pageSize]),
    ]);
    return { rows: rows.rows, total: total.rows[0].n, page, page_size: pageSize };
  }

  async getCase(caseId: string, actor: Actor) {
    const c = (await this.pg.query(`
      SELECT c.*, p.po_number, p.currency_code, g.grn_number FROM br13_cases c
        JOIN br06_supplier_purchase_orders p ON p.id = c.po_id JOIN br06_grns g ON g.id = c.source_grn_id WHERE c.id = $1`,
    [caseId])).rows[0];
    if (!c || c.company_id !== actor.companyId) throw new NotFoundException('supplier return case not found');
    const q = (sql: string) => this.pg.query(sql, [caseId]).then((r) => r.rows);
    const [lines, events, evidence, opinions, claim, outwards, olines, postings, releases, acks, disputes, remedies, grns, apReqs,
      comms, blockers, cfg] = await Promise.all([
      q(`SELECT cl.id, cl.company_id, cl.case_id, cl.reason_code, cl.narrative, l.id AS return_line_id, l.line_no,
                l.source_grn_line_id, l.po_line_id, l.item_id, i.item_code, i.standard_name AS item_name, l.uom, l.source_location,
                trim_scale(l.qty)::text AS qty, l.status, l.reservation_id, l.linked_from_return_line_id,
                trim_scale(pl.unit_price)::text AS po_unit_price,
                trim_scale(br13_line_outward_qty(l.id, true))::text AS handed_over_qty,
                trim_scale(COALESCE((SELECT sum(a.accepted_qty) FROM br13_supplier_acknowledgements a JOIN br13_outward_lines ol
                  ON ol.id = a.outward_line_id WHERE ol.br06_return_line_id = l.id), 0))::text AS supplier_accepted_qty,
                trim_scale(COALESCE((SELECT sum(a.rejected_qty) FROM br13_supplier_acknowledgements a JOIN br13_outward_lines ol
                  ON ol.id = a.outward_line_id WHERE ol.br06_return_line_id = l.id), 0))::text AS supplier_rejected_qty,
                trim_scale(COALESCE((SELECT sum(a.disputed_qty) FROM br13_supplier_acknowledgements a JOIN br13_outward_lines ol
                  ON ol.id = a.outward_line_id WHERE ol.br06_return_line_id = l.id), 0))::text AS supplier_disputed_qty,
                trim_scale(COALESCE((SELECT sum(m.qty) FROM br13_remedies m WHERE m.case_line_id = cl.id), 0))::text AS remedied_qty
           FROM br13_case_lines cl JOIN br06_supplier_return_lines l ON l.id = cl.br06_return_line_id
           JOIN fdn_item_master i ON i.id = l.item_id JOIN br06_po_lines pl ON pl.id = l.po_line_id
          WHERE cl.case_id = $1 ORDER BY l.line_no`),
      q(`SELECT * FROM br13_authorisation_events WHERE case_id = $1 ORDER BY decided_at`),
      q(`SELECT * FROM br13_evidence WHERE case_id = $1 ORDER BY recorded_at, id`),
      q(`SELECT o.* FROM br13_engineer_opinions o JOIN br13_case_lines cl ON cl.id = o.case_line_id WHERE cl.case_id = $1 ORDER BY o.recorded_at`),
      q(`SELECT * FROM br13_formal_claims WHERE case_id = $1`),
      q(`SELECT * FROM br13_outwards WHERE case_id = $1 ORDER BY created_at, id`),
      q(`SELECT ol.* FROM br13_outward_lines ol JOIN br13_outwards o ON o.id = ol.outward_id WHERE o.case_id = $1`),
      q(`SELECT p.* FROM br13_inventory_postings p JOIN br13_outward_lines ol ON ol.id = p.outward_line_id
           JOIN br13_outwards o ON o.id = ol.outward_id WHERE o.case_id = $1`),
      q(`SELECT r.* FROM br13_custody_releases r JOIN br13_outward_lines ol ON ol.id = r.outward_line_id
           JOIN br13_outwards o ON o.id = ol.outward_id WHERE o.case_id = $1`),
      q(`SELECT a.* FROM br13_supplier_acknowledgements a JOIN br13_outward_lines ol ON ol.id = a.outward_line_id
           JOIN br13_outwards o ON o.id = ol.outward_id WHERE o.case_id = $1 ORDER BY a.recorded_at`),
      q(`SELECT * FROM br13_disputes WHERE case_id = $1 ORDER BY raised_at`),
      q(`SELECT m.*, m.amount_paise::text AS amount_paise, br13_remedy_done(m.id) AS done FROM br13_remedies m
           JOIN br13_case_lines cl ON cl.id = m.case_line_id WHERE cl.case_id = $1 ORDER BY m.decided_at`),
      q(`SELECT gl.replacement_of_return_line_id AS return_line_id, g.id AS grn_id, g.grn_number, g.received_at, gl.id AS grn_line_id,
                trim_scale(gl.received_quantity)::text AS received_quantity, trim_scale(gl.accepted_quantity)::text AS accepted_quantity,
                gl.posted_at, gl.main_store_movement_ref,
                (gl.posted_at IS NOT NULL AND gl.main_store_movement_ref IS NOT NULL AND gl.accepted_quantity > 0) AS available
           FROM br06_grn_lines gl JOIN br06_grns g ON g.id = gl.grn_id
           JOIN br13_case_lines cl ON cl.br06_return_line_id = gl.replacement_of_return_line_id
          WHERE cl.case_id = $1 ORDER BY g.received_at`),
      q(`SELECT r.*, r.amount_paise::text AS amount_paise, r.line_basis_paise::text AS line_basis_paise,
                CASE WHEN p.id IS NULL THEN NULL ELSE (to_jsonb(p) - 'idempotency_key')
               || jsonb_build_object('amount_paise', p.amount_paise::text) END AS posting
           FROM br13_ap_requests r LEFT JOIN br08_supplier_ap_postings p ON p.ap_request_id = r.id
          WHERE r.case_id = $1 ORDER BY r.requested_at`),
      q(`SELECT * FROM br13_communications WHERE case_id = $1 ORDER BY sent_at`),
      q(`SELECT CASE WHEN status = 'AUTHORISED' THEN br13_closure_blocker(id) END AS closure,
                br13_supplier_master_blocker(id) AS master FROM br13_cases WHERE id = $1`),
      this.pg.query(`SELECT br13_configured_role($1,'RETURN') AS ret, br13_configured_role($1,'AP') AS ap,
                            br13_configured_role($1,'WRITEOFF') AS wo,
                            (SELECT canonical_supplier_master_live FROM company_policy_config WHERE company_id = $1) AS master,
                            (SELECT supplier_return_window_min_days FROM company_policy_config WHERE company_id = $1) AS wmin,
                            (SELECT supplier_return_window_max_days FROM company_policy_config WHERE company_id = $1) AS wmax`,
      [actor.companyId]).then((r) => r.rows),
    ]);
    const by = <T extends Record<string, any>>(rows: T[], key: string) => {
      const m = new Map<string, T[]>();
      for (const r of rows) m.set(r[key], [...(m.get(r[key]) ?? []), r]);
      return m;
    };
    const one = <T extends Record<string, any>>(rows: T[], key: string) => new Map(rows.map((r) => [r[key], r]));
    const reqByRemedy = by(apReqs, 'remedy_id');
    const remediesBy = by(remedies, 'case_line_id');
    const grnsBy = by(grns, 'return_line_id');
    const evidenceByLine = by(evidence.filter((e) => e.case_line_id), 'case_line_id');
    const packingBy = by(evidence.filter((e) => e.outward_line_id), 'outward_line_id');
    const opinionsBy = by(opinions, 'case_line_id');
    const postingBy = one(postings, 'outward_line_id');
    const releaseBy = one(releases, 'outward_line_id');
    const acksBy = by(acks, 'outward_line_id');
    const olinesBy = by(olines, 'outward_id');
    const n = (v: unknown) => Number(v ?? 0);
    const lineViews = lines.map((l) => {
      const shipped = n(l.handed_over_qty);
      const acked = n(l.supplier_accepted_qty) + n(l.supplier_rejected_qty) + n(l.supplier_disputed_qty);
      return {
        ...l,
        ack_status: acked === 0 ? 'NONE' : acked < shipped || shipped < n(l.qty) ? 'PARTIAL' : 'FULL',
        evidence: evidenceByLine.get(l.id) ?? [],
        engineer_opinions: opinionsBy.get(l.id) ?? [],
        remedies: (remediesBy.get(l.id) ?? []).map((m) => ({ ...m, ap_requests: reqByRemedy.get(m.id) ?? [] })),
        replacement_grns: grnsBy.get(l.return_line_id) ?? [],
      };
    });
    const physical = lineViews.filter((l) => l.source_location !== 'NOT_RECEIVED');
    const ackStatus = physical.length === 0 || physical.every((l) => l.ack_status === 'NONE') ? 'NONE'
      : physical.every((l) => l.ack_status === 'FULL') ? 'FULL' : 'PARTIAL';
    const conf = cfg[0];
    const view = {
      ...c,
      lines: lineViews,
      authorisation_events: events,
      evidence: evidence.filter((e) => !e.case_line_id && !e.outward_line_id),
      formal_claim: claim[0] ?? null,
      outwards: outwards.map((o) => ({
        ...o,
        lines: (olinesBy.get(o.id) ?? []).map((ol) => ({
          ...ol,
          packing_photos: packingBy.get(ol.id) ?? [],
          ledger_posting: postingBy.get(ol.id) ?? null,
          custody_release: releaseBy.get(ol.id) ?? null,
          acknowledgements: acksBy.get(ol.id) ?? [],
        })),
      })),
      supplier_ack_status: ackStatus,
      disputes,
      communications: comms,
      ap_requests: apReqs,
      closure_blocker: blockers[0]?.closure ?? null,
      formal_claim_blocker: blockers[0]?.master ?? null,
      sla: { status: 'PENDING_CONFIG', reason: 'Supplier-return SLA is OFF (CLIENT-UNCONFIRMED, CAL-01): no due dates, no breach is ever reported' },
      config: {
        return_authority_role: conf.ret, ap_authority_role: conf.ap, writeoff_authority_role: conf.wo,
        canonical_supplier_master_live: conf.master,
        supplier_return_window_min_days: conf.wmin, supplier_return_window_max_days: conf.wmax,
        return_window_enforced: false,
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

  /** BR-10 supplier metrics: no approved source / KPI definition yet (BR10-01). Never zeros. */
  metrics() {
    return {
      status: 'PENDING_SOURCE',
      reason: 'Supplier return / recovery KPIs have no approved definition or canonical Supplier Master yet (BR10-01, MASTER-01)',
      metrics: null,
    };
  }
}
