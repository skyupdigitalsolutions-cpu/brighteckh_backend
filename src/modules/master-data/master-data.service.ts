import {
  BadRequestException, ConflictException, ForbiddenException, HttpException, Injectable, NotFoundException,
} from '@nestjs/common';
import { PoolClient } from 'pg';
import { PgService } from '../../common/database/pg.service';
/** A pool or a transaction client: anything with query(). */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Queryable = { query: (text: string, params?: unknown[]) => Promise<{ rows: any[]; rowCount: number | null }> };
import { Actor, likeTerm, paging } from '../purchase-desk/purchase-desk.service';
import {
  CreateCustomerDto, CreateEquipmentModelDto, CreateSupplierDto, CustomerDuplicateCheckDto, CustomerListQueryDto,
  CUSTOMER_STATUSES, EQUIPMENT_STATUSES, EquipmentModelListQueryDto, NameDuplicateCheckDto, SUPPLIER_STATUSES,
  SupplierDuplicateCheckDto, SupplierListQueryDto, UpdateCustomerDto, UpdateSupplierDto,
} from './dto/master-data.dto';

/** Fixed creators (BR-01C chart, product owner 8 Dec 2026) and the fixed Item / Assembly Master approver (19 Nov 2026). */
export const CUSTOMER_CREATOR = 'SALES';
export const SUPPLIER_CREATOR = 'PURCHASE';
export const ITEM_APPROVER = 'PURCHASE';

/** Name key for duplicate matching: lower case, letters + digits only ("Bright-Tech Pvt. Ltd." = "brighttechpvtltd"). */
export const nameKey = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '');
const digits = (s?: string | null) => (s ? s.replace(/[^0-9]/g, '').slice(-10) : null);

type Match = { id: string; code: string; name: string; status: string; reasons: string[]; blocking: boolean };

const CUSTOMER_EDITABLE = ['customer_name', 'trade_name', 'contact_person', 'mobile', 'whatsapp', 'primary_email', 'billing_address',
  'gstin', 'state_code', 'pan', 'credit_days', 'duplicate_review_note'] as const;
const SUPPLIER_EDITABLE = ['legal_name', 'display_name', 'supplier_role', 'gstin', 'state_code', 'pan', 'payment_terms',
  'contact_person', 'mobile', 'whatsapp', 'email', 'address', 'material_scope', 'lead_time_days', 'duplicate_review_note'] as const;

/**
 * Master data onboarding (BR-01C customers + suppliers, BR-02 equipment models; migration 036, CLAUDE.md §4o).
 * create -> pending -> approve / reject. Creators are fixed roles; customer + supplier approvers are the company's
 * configured roles (unset = BLOCKED, never defaulted). Every write is one transaction + one activity_audit_log row.
 */
@Injectable()
export class MasterDataService {
  constructor(private readonly pg: PgService) {}

  // ================================================================== config

  private async approverRoles(c: Queryable, companyId: string) {
    const r = await c.query(
      `SELECT customer_approval_authority_role AS customer, supplier_approval_authority_role AS supplier
         FROM company_policy_config WHERE company_id=$1`, [companyId]);
    return { customer: (r.rows[0]?.customer ?? null) as string | null, supplier: (r.rows[0]?.supplier ?? null) as string | null };
  }

  async config(actor: Actor) {
    const roles = await this.approverRoles(this.pg, actor.companyId);
    return {
      customer_approver_role: roles.customer,
      supplier_approver_role: roles.supplier,
      item_approver_role: ITEM_APPROVER,
      can_create_customers: actor.role === CUSTOMER_CREATOR,
      can_approve_customers: !!roles.customer && roles.customer === actor.role,
      can_create_suppliers: actor.role === SUPPLIER_CREATOR,
      can_approve_suppliers: !!roles.supplier && roles.supplier === actor.role,
      can_create_items: actor.role === ITEM_APPROVER,
      can_edit_hsn: actor.role === 'PURCHASE' || actor.role === 'FINANCE',
    };
  }

  private async assertApprover(c: PoolClient, actor: Actor, kind: 'customer' | 'supplier') {
    const role = (await this.approverRoles(c, actor.companyId))[kind];
    if (!role) {
      throw new ForbiddenException(`${kind === 'customer' ? 'Customer' : 'Supplier'} approval is not set up yet: a System Admin must `
        + `choose who approves ${kind}s (Settings > Authorisers). Until then new ${kind}s stay pending.`);
    }
    if (role !== actor.role) {
      throw new ForbiddenException(`Only the configured ${kind} approver (${role.replace('_', ' ').toLowerCase()}) can approve or reject ${kind}s.`);
    }
  }

  private async tx<T>(fn: (c: PoolClient) => Promise<T>): Promise<T> {
    try {
      return await this.pg.tx(fn);
    } catch (e) {
      if (e instanceof HttpException) throw e;
      const err = e as { code?: string; constraint?: string; message: string };
      if (err.code === '23505') throw new ConflictException('That code or name is already used by another record.');
      if (err.constraint === 'customers_gstin_check') {
        throw new BadRequestException('GSTIN and state do not match: the first two digits of the GSTIN are the state code.');
      }
      throw new BadRequestException(err.message || 'request failed');
    }
  }

  private audit(c: PoolClient, actor: Actor, table: string, id: string, action: string, before: unknown, after: unknown) {
    return c.query(
      `INSERT INTO activity_audit_log(company_id,actor_id,entity_table,entity_id,action,before_state,after_state)
       VALUES ($1,$2,$3,$4,$5,$6,$7)`, [actor.companyId, actor.id, table, id, action, before ?? null, after ?? null]);
  }

  /** GSTIN present: state = its first two digits (given state must agree). */
  private resolveState(gstin: string | null | undefined, state: string | null | undefined) {
    if (!gstin) return state ?? null;
    const fromGstin = gstin.slice(0, 2);
    if (state && state !== fromGstin) {
      throw new BadRequestException(`GSTIN ${gstin} is registered in state ${fromGstin}, so the state must be ${fromGstin} (not ${state}).`);
    }
    return fromGstin;
  }

  private async assertState(c: PoolClient, state: string | null) {
    if (!state) return;
    const ok = (await c.query(`SELECT 1 FROM gst_states WHERE state_code=$1`, [state])).rowCount;
    if (!ok) throw new BadRequestException(`State ${state} is not a GST state code.`);
  }

  private dupError(kind: string, matches: Match[]) {
    const block = matches.find((m) => m.blocking);
    if (block) {
      return new ConflictException({
        statusCode: 409, error: 'DUPLICATE',
        message: `This GSTIN is already registered to ${kind} ${block.code} (${block.name}). Use that ${kind} instead of creating a duplicate.`,
        duplicates: matches,
      });
    }
    const same = matches.filter((m) => m.reasons.includes('SAME_NAME'));
    return new ConflictException({
      statusCode: 409, error: 'DUPLICATE_SUSPECTED',
      message: `A ${kind} with the same name already exists (${same.map((m) => m.code).join(', ')}). `
        + `Check it is not the same ${kind}; if it is different, confirm and save again.`,
      duplicates: matches,
    });
  }

  /** Refuse a blocking match always; a same-name match unless the caller confirmed it is different. */
  private enforceDuplicates(kind: string, matches: Match[], confirmed?: boolean) {
    if (matches.some((m) => m.blocking)) throw this.dupError(kind, matches);
    if (!confirmed && matches.some((m) => m.reasons.includes('SAME_NAME'))) throw this.dupError(kind, matches);
  }

  // ================================================================== customers

  async customerDuplicates(companyId: string, d: CustomerDuplicateCheckDto, c: Queryable = this.pg): Promise<Match[]> {
    const key = d.customer_name ? nameKey(d.customer_name) : null;
    const like = d.customer_name && d.customer_name.trim().length >= 3 ? likeTerm(d.customer_name) : null;
    const mob = [digits(d.mobile), digits(d.whatsapp)].filter((x): x is string => !!x && x.length >= 7);
    const r = await c.query(
      `SELECT id, customer_code AS code, customer_name AS name, status, gstin, mobile, whatsapp, primary_email,
              regexp_replace(lower(customer_name), '[^a-z0-9]', '', 'g') AS k
         FROM customers
        WHERE company_id=$1 AND ($2::uuid IS NULL OR id <> $2)
          AND ( ($3::text IS NOT NULL AND regexp_replace(lower(customer_name), '[^a-z0-9]', '', 'g') = $3)
             OR ($4::text IS NOT NULL AND (customer_name ILIKE $4 OR trade_name ILIKE $4))
             OR ($5::text IS NOT NULL AND gstin = $5)
             OR (cardinality($6::text[]) > 0 AND (right(regexp_replace(COALESCE(mobile,''), '[^0-9]', '', 'g'), 10) = ANY($6)
                                                OR right(regexp_replace(COALESCE(whatsapp,''), '[^0-9]', '', 'g'), 10) = ANY($6)))
             OR ($7::text IS NOT NULL AND lower(primary_email) = lower($7)) )
        ORDER BY customer_name LIMIT 20`,
      [companyId, d.exclude_id ?? null, key || null, like, d.gstin ?? null, mob, d.primary_email ?? null]);
    return r.rows.map((x) => {
      const reasons: string[] = [];
      if (d.gstin && x.gstin === d.gstin) reasons.push('SAME_GSTIN');
      if (key && x.k === key) reasons.push('SAME_NAME');
      else if (like) reasons.push('SIMILAR_NAME');
      if (mob.length && (mob.includes(digits(x.mobile) ?? '') || mob.includes(digits(x.whatsapp) ?? ''))) reasons.push('SAME_MOBILE');
      if (d.primary_email && x.primary_email?.toLowerCase() === d.primary_email.toLowerCase()) reasons.push('SAME_EMAIL');
      return { id: x.id, code: x.code, name: x.name, status: x.status, reasons, blocking: reasons.includes('SAME_GSTIN') };
    }).filter((m) => m.reasons.length);
  }

  async listCustomers(q: CustomerListQueryDto, actor: Actor) {
    const { page, pageSize, offset } = paging(q);
    const like = likeTerm(q.search);
    const scope = `FROM customers c WHERE c.company_id=$1
      AND ($2::text IS NULL OR c.customer_name ILIKE $2 OR c.customer_code ILIKE $2 OR c.trade_name ILIKE $2 OR c.gstin ILIKE $2
           OR c.mobile ILIKE $2 OR c.whatsapp ILIKE $2 OR c.primary_email ILIKE $2)`;
    const st = q.status?.length ? q.status : null;
    const [rows, total, counts] = await Promise.all([
      this.pg.query(
        `SELECT c.id, c.customer_code, c.customer_name, c.trade_name, c.contact_person, c.mobile, c.whatsapp, c.primary_email,
                c.gstin, c.state_code, c.status, c.created_at, c.decided_at, c.decision_note,
                cb.full_name AS created_by_name, db.full_name AS decided_by_name
           ${scope.replace('FROM customers c', `FROM customers c
           LEFT JOIN employees cb ON cb.id = c.created_by_id
           LEFT JOIN employees db ON db.id = c.decided_by_id`)}
            AND ($3::text[] IS NULL OR c.status = ANY($3))
          ORDER BY (c.status = 'PENDING_APPROVAL') DESC, c.created_at DESC, c.id
          LIMIT $4 OFFSET $5`, [actor.companyId, like, st, pageSize, offset]),
      this.pg.query(`SELECT count(*)::int AS n ${scope} AND ($3::text[] IS NULL OR c.status = ANY($3))`, [actor.companyId, like, st]),
      this.pg.query(`SELECT c.status, count(*)::int AS n ${scope} GROUP BY c.status`, [actor.companyId, like]),
    ]);
    const by = Object.fromEntries(CUSTOMER_STATUSES.map((s) => [s, 0]));
    for (const r of counts.rows) by[r.status] = r.n;
    return { rows: rows.rows, total: total.rows[0].n, page, page_size: pageSize, counts_by_status: by };
  }

  async getCustomer(id: string, actor: Actor) {
    const r = await this.pg.query(
      `SELECT c.*, s.state_name, cb.full_name AS created_by_name, db.full_name AS decided_by_name
         FROM customers c
         LEFT JOIN gst_states s ON s.state_code = c.state_code
         LEFT JOIN employees cb ON cb.id = c.created_by_id
         LEFT JOIN employees db ON db.id = c.decided_by_id
        WHERE c.id=$1`, [id]);
    const row = r.rows[0];
    if (!row) throw new NotFoundException('Customer not found.');
    if (row.company_id !== actor.companyId) throw new ForbiddenException('This customer belongs to another company.');
    return row;
  }

  async createCustomer(dto: CreateCustomerDto, actor: Actor) {
    const state = this.resolveState(dto.gstin, dto.state_code);
    const id = await this.tx(async (c) => {
      await this.assertState(c, state);
      // Serialise creates per company so two people can't add the same customer at the same moment.
      await c.query(`SELECT pg_advisory_xact_lock(hashtext('mdm_customer:' || $1))`, [actor.companyId]);
      this.enforceDuplicates('customer', await this.customerDuplicates(actor.companyId, dto, c), dto.confirm_not_duplicate);
      const code = (await c.query(`SELECT mdm_next_customer_code($1) AS v`, [actor.companyId])).rows[0].v;
      const row = (await c.query(
        `INSERT INTO customers(company_id,customer_code,customer_name,trade_name,contact_person,mobile,whatsapp,primary_email,
            billing_address,gstin,state_code,pan,credit_days,duplicate_review_note,created_by_id,status)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,COALESCE($13,30),$14,$15,'PENDING_APPROVAL') RETURNING *`,
        [actor.companyId, code, dto.customer_name.trim(), dto.trade_name ?? null, dto.contact_person ?? null, dto.mobile ?? null,
          dto.whatsapp ?? null, dto.primary_email ?? null, dto.billing_address ?? null, dto.gstin ?? null, state, dto.pan ?? null,
          dto.credit_days ?? null, dto.duplicate_review_note.trim(), actor.id])).rows[0];
      await this.audit(c, actor, 'customers', row.id, 'MDM_CUSTOMER_CREATED', null, row);
      return row.id as string;
    });
    return this.getCustomer(id, actor);
  }

  async updateCustomer(id: string, dto: UpdateCustomerDto, actor: Actor) {
    await this.tx(async (c) => {
      const before = (await c.query(`SELECT * FROM customers WHERE id=$1 FOR UPDATE`, [id])).rows[0];
      if (!before) throw new NotFoundException('Customer not found.');
      if (before.company_id !== actor.companyId) throw new ForbiddenException('This customer belongs to another company.');
      if (!['PENDING_APPROVAL', 'REJECTED'].includes(before.status)) {
        throw new BadRequestException(`An ${before.status.toLowerCase()} customer can't be edited here: only pending or rejected customers can be changed.`);
      }
      const d = dto as Record<string, unknown>;
      const next: Record<string, unknown> = {};
      for (const f of CUSTOMER_EDITABLE) next[f] = d[f] !== undefined ? d[f] : before[f];
      if (dto.clear_gstin) next.gstin = null;
      next.state_code = this.resolveState(next.gstin as string | null, (d.state_code !== undefined ? d.state_code : (dto.gstin || dto.clear_gstin ? null : before.state_code)) as string | null);
      await this.assertState(c, next.state_code as string | null);
      const nameChanged = nameKey(String(next.customer_name)) !== nameKey(before.customer_name);
      const gstChanged = (next.gstin ?? null) !== (before.gstin ?? null);
      if (nameChanged || gstChanged) {
        const m = await this.customerDuplicates(actor.companyId, {
          customer_name: nameChanged ? String(next.customer_name) : undefined,
          gstin: gstChanged ? (next.gstin as string | undefined) ?? undefined : undefined, exclude_id: id,
        }, c);
        this.enforceDuplicates('customer', m, dto.confirm_not_duplicate);
      }
      const resubmit = before.status === 'REJECTED';
      const after = (await c.query(
        `UPDATE customers SET customer_name=$2, trade_name=$3, contact_person=$4, mobile=$5, whatsapp=$6, primary_email=$7,
            billing_address=$8, gstin=$9, state_code=$10, pan=$11, credit_days=COALESCE($12,30), duplicate_review_note=$13,
            status='PENDING_APPROVAL',
            decided_by_id=CASE WHEN $14 THEN NULL ELSE decided_by_id END,
            decided_at=CASE WHEN $14 THEN NULL ELSE decided_at END,
            decision_note=CASE WHEN $14 THEN NULL ELSE decision_note END, updated_at=now()
          WHERE id=$1 RETURNING *`,
        [id, String(next.customer_name).trim(), next.trade_name ?? null, next.contact_person ?? null, next.mobile ?? null,
          next.whatsapp ?? null, next.primary_email ?? null, next.billing_address ?? null, next.gstin ?? null, next.state_code ?? null,
          next.pan ?? null, next.credit_days ?? null, String(next.duplicate_review_note ?? '').trim() || null, resubmit])).rows[0];
      await this.audit(c, actor, 'customers', id, resubmit ? 'MDM_CUSTOMER_RESUBMITTED' : 'MDM_CUSTOMER_UPDATED', before, after);
    });
    return this.getCustomer(id, actor);
  }

  async decideCustomer(id: string, approve: boolean, note: string | undefined, actor: Actor) {
    await this.tx(async (c) => {
      await this.assertApprover(c, actor, 'customer');
      const before = (await c.query(`SELECT * FROM customers WHERE id=$1 FOR UPDATE`, [id])).rows[0];
      if (!before) throw new NotFoundException('Customer not found.');
      if (before.company_id !== actor.companyId) throw new ForbiddenException('This customer belongs to another company.');
      if (before.status !== 'PENDING_APPROVAL') {
        throw new BadRequestException(`Only a pending customer can be ${approve ? 'approved' : 'rejected'}; this one is ${before.status.replace('_', ' ').toLowerCase()}.`);
      }
      const after = (await c.query(
        `UPDATE customers SET status=$2, decided_by_id=$3, decided_at=now(), decision_note=$4, updated_at=now() WHERE id=$1 RETURNING *`,
        [id, approve ? 'APPROVED' : 'REJECTED', actor.id, note ?? null])).rows[0];
      await this.audit(c, actor, 'customers', id, approve ? 'MDM_CUSTOMER_APPROVED' : 'MDM_CUSTOMER_REJECTED', before, after);
    });
    return this.getCustomer(id, actor);
  }

  // ================================================================== suppliers (global table; audit rows use the actor's company)

  async supplierDuplicates(d: SupplierDuplicateCheckDto, c: Queryable = this.pg): Promise<Match[]> {
    const key = d.legal_name ? nameKey(d.legal_name) : null;
    const like = d.legal_name && d.legal_name.trim().length >= 3 ? likeTerm(d.legal_name) : null;
    const mob = digits(d.mobile);
    const r = await c.query(
      `SELECT id, supplier_code AS code, legal_name AS name, status, gstin, mobile, whatsapp, email,
              regexp_replace(lower(legal_name), '[^a-z0-9]', '', 'g') AS k
         FROM fdn_suppliers
        WHERE ($1::uuid IS NULL OR id <> $1)
          AND ( ($2::text IS NOT NULL AND regexp_replace(lower(legal_name), '[^a-z0-9]', '', 'g') = $2)
             OR ($3::text IS NOT NULL AND (legal_name ILIKE $3 OR display_name ILIKE $3))
             OR ($4::text IS NOT NULL AND gstin = $4)
             OR ($5::text IS NOT NULL AND (right(regexp_replace(COALESCE(mobile,''), '[^0-9]', '', 'g'), 10) = $5
                                         OR right(regexp_replace(COALESCE(whatsapp,''), '[^0-9]', '', 'g'), 10) = $5))
             OR ($6::text IS NOT NULL AND lower(email) = lower($6)) )
        ORDER BY legal_name LIMIT 20`,
      [d.exclude_id ?? null, key || null, like, d.gstin ?? null, mob && mob.length >= 7 ? mob : null, d.email ?? null]);
    return r.rows.map((x) => {
      const reasons: string[] = [];
      if (d.gstin && x.gstin === d.gstin) reasons.push('SAME_GSTIN');
      if (key && x.k === key) reasons.push('SAME_NAME');
      else if (like) reasons.push('SIMILAR_NAME');
      if (mob && (digits(x.mobile) === mob || digits(x.whatsapp) === mob)) reasons.push('SAME_MOBILE');
      if (d.email && x.email?.toLowerCase() === d.email.toLowerCase()) reasons.push('SAME_EMAIL');
      return { id: x.id, code: x.code, name: x.name, status: x.status, reasons, blocking: reasons.includes('SAME_GSTIN') };
    }).filter((m) => m.reasons.length);
  }

  async listSuppliers(q: SupplierListQueryDto) {
    const { page, pageSize, offset } = paging(q);
    const like = likeTerm(q.search);
    const where = `($1::text IS NULL OR s.legal_name ILIKE $1 OR s.supplier_code ILIKE $1 OR s.display_name ILIKE $1 OR s.gstin ILIKE $1
                    OR s.mobile ILIKE $1 OR s.email ILIKE $1 OR s.material_scope ILIKE $1)`;
    const st = q.status?.length ? q.status : null;
    const [rows, total, counts] = await Promise.all([
      this.pg.query(
        `SELECT s.id, s.supplier_code, s.legal_name, s.display_name, s.supplier_role, s.gstin, s.state_code, s.contact_person,
                s.mobile, s.whatsapp, s.email, s.material_scope, s.payment_terms, s.lead_time_days, s.status, s.created_at,
                s.decided_at, s.decision_note, cb.full_name AS created_by_name, db.full_name AS decided_by_name
           FROM fdn_suppliers s
           LEFT JOIN employees cb ON cb.id = s.created_by_id
           LEFT JOIN employees db ON db.id = s.decided_by_id
          WHERE ${where} AND ($2::text[] IS NULL OR s.status = ANY($2))
          ORDER BY (s.status = 'PENDING') DESC, s.created_at DESC, s.id LIMIT $3 OFFSET $4`, [like, st, pageSize, offset]),
      this.pg.query(`SELECT count(*)::int AS n FROM fdn_suppliers s WHERE ${where} AND ($2::text[] IS NULL OR s.status = ANY($2))`, [like, st]),
      this.pg.query(`SELECT s.status, count(*)::int AS n FROM fdn_suppliers s WHERE ${where} GROUP BY s.status`, [like]),
    ]);
    const by = Object.fromEntries(SUPPLIER_STATUSES.map((s) => [s, 0]));
    for (const r of counts.rows) by[r.status] = r.n;
    return { rows: rows.rows, total: total.rows[0].n, page, page_size: pageSize, counts_by_status: by };
  }

  async getSupplier(id: string) {
    const r = await this.pg.query(
      `SELECT s.*, g.state_name, cb.full_name AS created_by_name, db.full_name AS decided_by_name
         FROM fdn_suppliers s
         LEFT JOIN gst_states g ON g.state_code = s.state_code
         LEFT JOIN employees cb ON cb.id = s.created_by_id
         LEFT JOIN employees db ON db.id = s.decided_by_id
        WHERE s.id=$1`, [id]);
    if (!r.rows[0]) throw new NotFoundException('Supplier not found.');
    return r.rows[0];
  }

  async createSupplier(dto: CreateSupplierDto, actor: Actor) {
    const state = this.resolveState(dto.gstin, dto.state_code);
    const id = await this.tx(async (c) => {
      await this.assertState(c, state);
      await c.query(`SELECT pg_advisory_xact_lock(hashtext('mdm_supplier'))`);
      this.enforceDuplicates('supplier', await this.supplierDuplicates(dto, c), dto.confirm_not_duplicate);
      const code = (await c.query(`SELECT mdm_next_global_code('SUP') AS v`)).rows[0].v;
      const row = (await c.query(
        `INSERT INTO fdn_suppliers(supplier_code,legal_name,display_name,supplier_role,gstin,state_code,pan,payment_terms,
            contact_person,mobile,whatsapp,email,address,material_scope,lead_time_days,duplicate_review_note,created_by_id,status)
         VALUES ($1,$2,$3,COALESCE($4,'SUPPLIER'),$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,'PENDING') RETURNING *`,
        [code, dto.legal_name.trim(), dto.display_name ?? null, dto.supplier_role ?? null, dto.gstin ?? null, state, dto.pan ?? null,
          dto.payment_terms ?? null, dto.contact_person ?? null, dto.mobile ?? null, dto.whatsapp ?? null, dto.email ?? null,
          dto.address ?? null, dto.material_scope ?? null, dto.lead_time_days ?? null, dto.duplicate_review_note.trim(), actor.id])).rows[0];
      await this.audit(c, actor, 'fdn_suppliers', row.id, 'MDM_SUPPLIER_CREATED', null, row);
      return row.id as string;
    });
    return this.getSupplier(id);
  }

  async updateSupplier(id: string, dto: UpdateSupplierDto, actor: Actor) {
    await this.tx(async (c) => {
      const before = (await c.query(`SELECT * FROM fdn_suppliers WHERE id=$1 FOR UPDATE`, [id])).rows[0];
      if (!before) throw new NotFoundException('Supplier not found.');
      if (!['DRAFT', 'PENDING'].includes(before.status)) {
        throw new BadRequestException(`An ${before.status.toLowerCase()} supplier can't be edited here: only pending or returned suppliers can be changed.`);
      }
      const d = dto as Record<string, unknown>;
      const next: Record<string, unknown> = {};
      for (const f of SUPPLIER_EDITABLE) next[f] = d[f] !== undefined ? d[f] : before[f];
      if (dto.clear_gstin) next.gstin = null;
      next.state_code = this.resolveState(next.gstin as string | null, (d.state_code !== undefined ? d.state_code : (dto.gstin || dto.clear_gstin ? null : before.state_code)) as string | null);
      await this.assertState(c, next.state_code as string | null);
      const nameChanged = nameKey(String(next.legal_name)) !== nameKey(before.legal_name);
      const gstChanged = (next.gstin ?? null) !== (before.gstin ?? null);
      if (nameChanged || gstChanged) {
        const m = await this.supplierDuplicates({
          legal_name: nameChanged ? String(next.legal_name) : undefined,
          gstin: gstChanged ? (next.gstin as string | undefined) ?? undefined : undefined, exclude_id: id,
        }, c);
        this.enforceDuplicates('supplier', m, dto.confirm_not_duplicate);
      }
      const resubmit = before.status === 'DRAFT';
      const after = (await c.query(
        `UPDATE fdn_suppliers SET legal_name=$2, display_name=$3, supplier_role=COALESCE($4,'SUPPLIER'), gstin=$5, state_code=$6, pan=$7,
            payment_terms=$8, contact_person=$9, mobile=$10, whatsapp=$11, email=$12, address=$13, material_scope=$14,
            lead_time_days=$15, duplicate_review_note=$16, status='PENDING',
            decided_by_id=CASE WHEN $17 THEN NULL ELSE decided_by_id END,
            decided_at=CASE WHEN $17 THEN NULL ELSE decided_at END,
            decision_note=CASE WHEN $17 THEN NULL ELSE decision_note END
          WHERE id=$1 RETURNING *`,
        [id, String(next.legal_name).trim(), next.display_name ?? null, next.supplier_role ?? null, next.gstin ?? null, next.state_code ?? null,
          next.pan ?? null, next.payment_terms ?? null, next.contact_person ?? null, next.mobile ?? null, next.whatsapp ?? null,
          next.email ?? null, next.address ?? null, next.material_scope ?? null, next.lead_time_days ?? null,
          String(next.duplicate_review_note ?? '').trim() || null, resubmit])).rows[0];
      await this.audit(c, actor, 'fdn_suppliers', id, resubmit ? 'MDM_SUPPLIER_RESUBMITTED' : 'MDM_SUPPLIER_UPDATED', before, after);
    });
    return this.getSupplier(id);
  }

  /** Approve = ACTIVE (+ the existing approved_by / approved_at); reject = returned to DRAFT with the reason. */
  async decideSupplier(id: string, approve: boolean, note: string | undefined, actor: Actor) {
    await this.tx(async (c) => {
      await this.assertApprover(c, actor, 'supplier');
      const before = (await c.query(`SELECT * FROM fdn_suppliers WHERE id=$1 FOR UPDATE`, [id])).rows[0];
      if (!before) throw new NotFoundException('Supplier not found.');
      if (before.status !== 'PENDING') {
        throw new BadRequestException(`Only a pending supplier can be ${approve ? 'approved' : 'returned'}; this one is ${before.status.toLowerCase()}.`);
      }
      const after = (await c.query(
        `UPDATE fdn_suppliers SET status=$2, decided_by_id=$3, decided_at=now(), decision_note=$4,
            approved_by_id=CASE WHEN $5 THEN $3 ELSE approved_by_id END, approved_at=CASE WHEN $5 THEN now() ELSE approved_at END
          WHERE id=$1 RETURNING *`,
        [id, approve ? 'ACTIVE' : 'DRAFT', actor.id, note ?? null, approve])).rows[0];
      await this.audit(c, actor, 'fdn_suppliers', id, approve ? 'MDM_SUPPLIER_APPROVED' : 'MDM_SUPPLIER_RETURNED', before, after);
    });
    return this.getSupplier(id);
  }

  // ================================================================== equipment models (`assemblies`: what a JIN group picks)

  async equipmentDuplicates(d: NameDuplicateCheckDto, c: Queryable = this.pg): Promise<Match[]> {
    const key = nameKey(d.name);
    const like = d.name.trim().length >= 3 ? likeTerm(d.name) : null;
    const r = await c.query(
      `SELECT id, assembly_code AS code, assembly_name AS name, status,
              regexp_replace(lower(assembly_name), '[^a-z0-9]', '', 'g') AS k
         FROM assemblies
        WHERE ($1::uuid IS NULL OR id <> $1)
          AND (regexp_replace(lower(assembly_name), '[^a-z0-9]', '', 'g') = $2 OR ($3::text IS NOT NULL AND assembly_name ILIKE $3))
        ORDER BY assembly_name LIMIT 20`, [d.exclude_id ?? null, key, like]);
    return r.rows.map((x) => ({
      id: x.id, code: x.code, name: x.name, status: x.status, blocking: false,
      reasons: [x.k === key ? 'SAME_NAME' : 'SIMILAR_NAME'],
    }));
  }

  async listEquipmentModels(q: EquipmentModelListQueryDto) {
    const { page, pageSize, offset } = paging(q);
    const like = likeTerm(q.search);
    const st = q.status?.length ? q.status : null;
    const where = `($1::text IS NULL OR a.assembly_name ILIKE $1 OR a.assembly_code ILIKE $1)`;
    const [rows, total, counts] = await Promise.all([
      this.pg.query(
        `SELECT a.id, a.assembly_code, a.assembly_name, a.status, a.repairable, a.saleable, a.warranty_months, a.created_at,
                a.decided_at, a.decision_note, a.duplicate_review_note,
                cb.full_name AS created_by_name, db.full_name AS decided_by_name
           FROM assemblies a
           LEFT JOIN employees cb ON cb.id = a.created_by_id
           LEFT JOIN employees db ON db.id = a.decided_by_id
          WHERE ${where} AND ($2::text[] IS NULL OR a.status = ANY($2))
          ORDER BY (a.status = 'PENDING_APPROVAL') DESC, a.created_at DESC, a.id LIMIT $3 OFFSET $4`, [like, st, pageSize, offset]),
      this.pg.query(`SELECT count(*)::int AS n FROM assemblies a WHERE ${where} AND ($2::text[] IS NULL OR a.status = ANY($2))`, [like, st]),
      this.pg.query(`SELECT a.status, count(*)::int AS n FROM assemblies a WHERE ${where} GROUP BY a.status`, [like]),
    ]);
    const by = Object.fromEntries(EQUIPMENT_STATUSES.map((s) => [s, 0]));
    for (const r of counts.rows) by[r.status] = r.n;
    return { rows: rows.rows, total: total.rows[0].n, page, page_size: pageSize, counts_by_status: by };
  }

  async createEquipmentModel(dto: CreateEquipmentModelDto, actor: Actor) {
    return this.tx(async (c) => {
      await c.query(`SELECT pg_advisory_xact_lock(hashtext('mdm_equipment'))`);
      this.enforceDuplicates('equipment model', await this.equipmentDuplicates({ name: dto.assembly_name }, c), dto.confirm_not_duplicate);
      const code = (await c.query(`SELECT mdm_next_global_code('EQM') AS v`)).rows[0].v;
      const row = (await c.query(
        `INSERT INTO assemblies(assembly_code,assembly_name,status,repairable,saleable,duplicate_review_note,created_by_id)
         VALUES ($1,$2,'PENDING_APPROVAL',COALESCE($3,true),COALESCE($4,false),$5,$6) RETURNING *`,
        [code, dto.assembly_name.trim(), dto.repairable ?? null, dto.saleable ?? null, dto.duplicate_review_note.trim(), actor.id])).rows[0];
      await this.audit(c, actor, 'assemblies', row.id, 'MDM_EQUIPMENT_MODEL_CREATED', null, row);
      return row;
    });
  }

  async decideEquipmentModel(id: string, approve: boolean, note: string | undefined, actor: Actor) {
    return this.tx(async (c) => {
      const before = (await c.query(`SELECT * FROM assemblies WHERE id=$1 FOR UPDATE`, [id])).rows[0];
      if (!before) throw new NotFoundException('Equipment model not found.');
      if (before.status !== 'PENDING_APPROVAL') {
        throw new BadRequestException(`Only a pending equipment model can be ${approve ? 'approved' : 'rejected'}; this one is ${before.status.replace('_', ' ').toLowerCase()}.`);
      }
      if (!approve) {
        // A rejected model can't be used again; refuse while a JIN group already uses it.
        const used = (await c.query(`SELECT 1 FROM inward_equipment_groups WHERE assembly_id=$1 LIMIT 1`, [id])).rowCount;
        if (used) throw new BadRequestException('This equipment model is already on an inward receipt, so it cannot be rejected.');
      }
      const after = (await c.query(
        `UPDATE assemblies SET status=$2, decided_by_id=$3, decided_at=now(), decision_note=$4 WHERE id=$1 RETURNING *`,
        [id, approve ? 'APPROVED' : 'REJECTED', actor.id, note ?? null])).rows[0];
      await this.audit(c, actor, 'assemblies', id, approve ? 'MDM_EQUIPMENT_MODEL_APPROVED' : 'MDM_EQUIPMENT_MODEL_REJECTED', before, after);
      return after;
    });
  }
}
