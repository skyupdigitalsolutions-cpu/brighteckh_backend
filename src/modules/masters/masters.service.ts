import { listOrder } from '../../common/list-sort';
import {
  BadRequestException, ConflictException, ForbiddenException, HttpException, Injectable, NotFoundException,
} from '@nestjs/common';
import { PoolClient } from 'pg';
import { PgService } from '../../common/database/pg.service';
/** A pool or a transaction client: anything with query(). */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Queryable = { query: (text: string, params?: unknown[]) => Promise<{ rows: any[]; rowCount: number | null }> };
import {
  CreateItemDto, CreateAssemblyDto, AddBomLineDto, ITEM_EDITABLE, ItemHsnListQueryDto, UpdateItemDto,
} from './dto/masters.dto';
import { likeTerm, paging } from '../purchase-desk/purchase-desk.service';
import { ITEM_HSN_MISSING, OPEN_SALE_ITEM_USES, OPEN_SALE_ITEMS_MISSING_HSN } from '../../common/item-hsn';

interface Actor { id: string; role: string; companyId: string }
const key = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '');
type Match = { id: string; code: string; name: string; status: string; reasons: string[]; blocking: boolean };

/**
 * Item + Assembly Master (BR-01B field spec). Purchase/Data-Steward owned.
 * Code + class are immutable after insert (DB trigger enforces). Approval moves
 * status to ACTIVE and stamps the audit trio.
 */
@Injectable()
export class MastersService {
  constructor(private readonly pg: PgService) {}

  /**
   * Duplicate / equivalence review (BR-01B IM-030 / AM-024): exact name (letters + digits, any case), alias (IM-029) and
   * similar-name matches. Retired rows (INACTIVE / SUPERSEDED) are shown but never count as SAME_NAME.
   */
  async duplicates(kind: 'ITEM' | 'ASSEMBLY', name: string, c: Queryable = this.pg): Promise<Match[]> {
    const k = key(name);
    const like = name.trim().length >= 3 ? likeTerm(name) : null;
    const t = kind === 'ITEM'
      ? { table: 'fdn_item_master', code: 'item_code', extra: `OR id IN (SELECT item_id FROM fdn_item_aliases WHERE lower(alias) = lower($3))` }
      : { table: 'fdn_assembly_master', code: 'assembly_code', extra: '' };
    const r = await c.query(
      `SELECT id, ${t.code} AS code, standard_name AS name, status,
              regexp_replace(lower(standard_name), '[^a-z0-9]', '', 'g') AS k
         FROM ${t.table}
        WHERE regexp_replace(lower(standard_name), '[^a-z0-9]', '', 'g') = $1
           OR ($2::text IS NOT NULL AND (standard_name ILIKE $2 ${kind === 'ITEM' ? 'OR short_description ILIKE $2' : ''}))
           ${t.extra}
        ORDER BY standard_name LIMIT 20`, kind === 'ITEM' ? [k, like, name.trim()] : [k, like]);
    return r.rows.map((x) => {
      const live = !['INACTIVE', 'SUPERSEDED'].includes(x.status);
      const reasons = [x.k === k ? (live ? 'SAME_NAME' : 'SAME_NAME_RETIRED') : 'SIMILAR_NAME'];
      return { id: x.id, code: x.code, name: x.name, status: x.status, reasons, blocking: false };
    });
  }

  private refuseDuplicate(kind: string, matches: Match[], confirmed?: boolean) {
    const same = matches.filter((m) => m.reasons.includes('SAME_NAME'));
    if (!same.length || confirmed) return;
    throw new ConflictException({
      statusCode: 409, error: 'DUPLICATE_SUSPECTED', duplicates: matches,
      message: `An ${kind} with the same name already exists (${same.map((m) => m.code).join(', ')}). Reuse it, or confirm this is a `
        + `technically different ${kind} and save again.`,
    });
  }

  private async run<T>(fn: (c: PoolClient) => Promise<T>): Promise<T> {
    try {
      return await this.pg.tx(fn);
    } catch (e) {
      if (e instanceof HttpException) throw e;
      if ((e as { code?: string }).code === '23505') throw new ConflictException('That code is already used. Leave the code empty and the system issues the next one.');
      throw new BadRequestException((e as Error).message);
    }
  }

  async createItem(dto: CreateItemDto, actorId: string, companyId?: string) {
    return this.run(async (c) => {
      await c.query(`SELECT pg_advisory_xact_lock(hashtext('fdn_item_create'))`);
      this.refuseDuplicate('item', await this.duplicates('ITEM', dto.standard_name, c), dto.confirm_not_duplicate);
      const code = dto.item_code
        ?? (await c.query(`SELECT fdn_next_master_code('ITEM',$1,$2,$3) AS v`, [dto.cc, dto.ss, dto.tt])).rows[0].v;
      const r = await c.query(
        `INSERT INTO fdn_item_master
          (item_code,record_type,standard_name,short_description,cc,ss,tt,detailed_spec,
           base_uom,use_case,package_footprint,electrical_ratings,material_grade,stock_flag,
           batch_tracking,serial_tracking,duplicate_review_note,created_by_id,status,hsn_tax)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,
                 COALESCE($15,false),COALESCE($16,false),$17,$18,'DRAFT',$19)
         RETURNING *`,
        [code, dto.record_type, dto.standard_name, dto.short_description ?? null,
         dto.cc, dto.ss, dto.tt, dto.detailed_spec ?? {}, dto.base_uom, dto.use_case,
         dto.package_footprint ?? null, dto.electrical_ratings ?? null, dto.material_grade ?? null,
         dto.stock_flag, dto.batch_tracking ?? null, dto.serial_tracking ?? null,
         dto.duplicate_review_note?.trim() || null, actorId, dto.hsn_tax ?? null],
      );
      const part = dto.part_number?.trim()
        ? await this.setItemPart(c, r.rows[0].id, dto.part_number.trim(), dto.manufacturer!.trim()) : null;
      if (companyId) await this.audit(c, companyId, actorId, 'fdn_item_master', r.rows[0].id, 'FDN_ITEM_CREATED', null, { ...r.rows[0], ...part });
      return { ...r.rows[0], part_number: part?.part_number ?? null, manufacturer: part?.manufacturer ?? null };
    });
  }

  private audit(c: PoolClient, companyId: string, actorId: string, table: string, id: string, action: string, before: unknown, after: unknown) {
    return c.query(
      `INSERT INTO activity_audit_log(company_id,actor_id,entity_table,entity_id,action,before_state,after_state)
       VALUES ($1,$2,$3,$4,$5,$6,$7)`, [companyId, actorId, table, id, action, before ?? null, after ?? null]);
  }

  /**
   * 057: the item's Item Master part number = its first fdn_item_manufacturer_parts row (003 table, unused until now).
   * Set = update that row (a correction shows everywhere at once: every later step reads it live), else insert one;
   * null = remove it. The manufacturer row is found by name (case-insensitive) or created.
   */
  private async setItemPart(c: PoolClient, itemId: string, partNumber: string | null, manufacturer: string | null) {
    const first = (await c.query(`SELECT id FROM fdn_item_manufacturer_parts WHERE item_id=$1 ORDER BY created_at, id LIMIT 1`, [itemId])).rows[0];
    if (!partNumber) {
      if (first) await c.query(`DELETE FROM fdn_item_manufacturer_parts WHERE id=$1`, [first.id]);
      return { part_number: null, manufacturer: null };
    }
    const name = manufacturer!.slice(0, 200);
    const m = (await c.query(`SELECT id, name FROM fdn_manufacturers WHERE lower(name)=lower($1) LIMIT 1`, [name])).rows[0]
      ?? (await c.query(`INSERT INTO fdn_manufacturers(name) VALUES ($1) RETURNING id, name`, [name])).rows[0];
    const clash = (await c.query(
      `SELECT i.item_code FROM fdn_item_manufacturer_parts p JOIN fdn_item_master i ON i.id = p.item_id
        WHERE p.manufacturer_id=$1 AND lower(p.mpn)=lower($2) AND p.item_id<>$3 LIMIT 1`, [m.id, partNumber, itemId])).rows[0];
    if (clash) throw new ConflictException(`Part number ${partNumber} of ${m.name} is already on item ${clash.item_code}.`);
    if (first) await c.query(`UPDATE fdn_item_manufacturer_parts SET mpn=$2, manufacturer_id=$3, mpn_revision=NULL WHERE id=$1`, [first.id, partNumber, m.id]);
    else await c.query(`INSERT INTO fdn_item_manufacturer_parts(item_id, manufacturer_id, mpn) VALUES ($1,$2,$3)`, [itemId, m.id, partNumber]);
    return { part_number: partNumber, manufacturer: m.name as string };
  }

  /** IM-026 HSN + operational fields (IM-004/019/023/024/025) + 057 part number. PURCHASE: all of them; FINANCE: HSN only. Audit FDN_ITEM_UPDATED. */
  async updateItem(id: string, dto: UpdateItemDto, actor: Actor) {
    const d = dto as Record<string, unknown>;
    const fields = ITEM_EDITABLE.filter((f) => d[f] !== undefined);
    const partChange = dto.part_number !== undefined || dto.manufacturer !== undefined;
    if (!fields.length && !partChange) throw new BadRequestException('Nothing to change: send at least one field.');
    if (actor.role === 'FINANCE' && (partChange || fields.some((f) => f !== 'hsn_tax'))) {
      throw new ForbiddenException('Finance can change the HSN code only; ask Purchase for the other item fields.');
    }
    return this.run(async (c) => {
      const before = (await c.query(`SELECT * FROM fdn_item_master WHERE id=$1 FOR UPDATE`, [id])).rows[0];
      if (!before) throw new NotFoundException('Item not found.');
      let after = before;
      if (fields.length) {
        const sets = fields.map((f, i) => `${f}=$${i + 2}`).join(', ');
        const vals = fields.map((f) => (typeof d[f] === 'string' ? (d[f] as string).trim() || null : d[f]));
        after = (await c.query(`UPDATE fdn_item_master SET ${sets} WHERE id=$1 RETURNING *`, [id, ...vals])).rows[0];
      }
      const changed: Record<string, unknown> = Object.fromEntries(fields.map((f) => [f, { from: before[f], to: after[f] }]));
      const partBefore = (await c.query(`SELECT * FROM ref_item_part_number($1)`, [id])).rows[0] ?? { part_number: null, manufacturer: null };
      let part = partBefore;
      if (partChange) {
        const pn = typeof dto.part_number === 'string' ? dto.part_number.trim() || null : dto.part_number === undefined ? partBefore.part_number : null;
        const mf = typeof dto.manufacturer === 'string' ? dto.manufacturer.trim() || null : dto.manufacturer === undefined ? partBefore.manufacturer : null;
        if (pn && !mf) throw new BadRequestException('Manufacturer is required with a part number.');
        part = await this.setItemPart(c, id, pn, mf);
        changed.part_number = { from: partBefore.part_number, to: part.part_number };
        changed.manufacturer = { from: partBefore.manufacturer, to: part.manufacturer };
      }
      await this.audit(c, actor.companyId, actor.id, 'fdn_item_master', id, 'FDN_ITEM_UPDATED', { item_code: before.item_code },
        { item_code: after.item_code, changed });
      return { ...after, part_number: part.part_number ?? null, manufacturer: part.manufacturer ?? null };
    });
  }

  /** Items for the HSN screen (Purchase / Finance / Management): code, name, status, UOM, HSN + whether it is invoice-ready. */
  async hsnList(q: ItemHsnListQueryDto, companyId: string) {
    const { page, pageSize, offset } = paging(q);
    const like = likeTerm(q.search);
    // $1 = company (the open-sales uses are company-scoped; items are global); `uses` = open product sales per item (common/item-hsn.ts)
    const withUses = `WITH uses AS (SELECT item_id, count(DISTINCT record_id)::int AS n FROM (${OPEN_SALE_ITEM_USES}) u GROUP BY item_id)`;
    const where = `($2::text IS NULL OR i.item_code ILIKE $2 OR i.standard_name ILIKE $2 OR i.short_description ILIKE $2 OR i.hsn_tax ILIKE $2)
      AND ($3::text IS NULL OR i.status = $3)
      AND (NOT $4 OR i.hsn_tax IS NULL OR i.hsn_tax !~ '^[0-9]{4,8}$')
      AND (NOT $5 OR (us.n > 0 AND ${ITEM_HSN_MISSING('i')}))`;
    const p = [companyId, like, q.status ?? null, !!q.missing_hsn, !!q.needed_for_sales];
    const [rows, total, missing, needed] = await Promise.all([
      this.pg.query(
        `${withUses}
         SELECT i.id, i.item_code, i.standard_name, i.short_description, i.record_type, i.base_uom, i.status, i.hsn_tax,
                (i.hsn_tax ~ '^[0-9]{4,8}$') IS TRUE AS hsn_valid, i.updated_at,
                COALESCE(us.n, 0) AS open_sales, (COALESCE(us.n, 0) > 0 AND ${ITEM_HSN_MISSING('i')}) AS hsn_needed
           FROM fdn_item_master i LEFT JOIN uses us ON us.item_id = i.id WHERE ${where}
          ORDER BY ${listOrder(q.sort, { at: 'GREATEST(i.created_at, i.updated_at, i.tech_approved_at, i.released_at)', id: 'i.id' })}
          LIMIT $6 OFFSET $7`, [...p, pageSize, offset]),
      this.pg.query(`${withUses} SELECT count(*)::int AS n FROM fdn_item_master i LEFT JOIN uses us ON us.item_id = i.id WHERE ${where}`, p),
      this.pg.query(`SELECT count(*)::int AS n FROM fdn_item_master i
                      WHERE i.status IN ('APPROVED','ACTIVE') AND (i.hsn_tax IS NULL OR i.hsn_tax !~ '^[0-9]{4,8}$')`),
      this.pg.query(`SELECT count(*)::int AS n FROM (${OPEN_SALE_ITEMS_MISSING_HSN}) h`, [companyId]),
    ]);
    return { rows: rows.rows, total: total.rows[0].n, page, page_size: pageSize, live_items_missing_hsn: missing.rows[0].n,
      open_sales_missing_hsn: needed.rows[0].n };
  }

  /** Active BR-01A classes for the create pickers. */
  codeDictionary(kind: string) {
    return this.pg.query(
      `SELECT kind, cc, ss, tt, label FROM fdn_code_dictionary WHERE kind=$1 AND is_active ORDER BY cc, ss, tt`, [kind]).then((r) => r.rows);
  }

  /** Approve = technical approval + steward release + ACTIVE (split later if needed). */
  async approveItem(id: string, actorId: string) {
    const r = await this.pg.query(
      `UPDATE fdn_item_master
          SET status='ACTIVE', tech_approved_by_id=$2, tech_approved_at=now(),
              released_by_id=$2, released_at=now()
        WHERE id=$1 AND status IN ('DRAFT','UNDER_REVIEW','APPROVED','ON_HOLD')
        RETURNING *`,
      [id, actorId],
    );
    if (!r.rows[0]) throw new NotFoundException('item not found or not approvable');
    return r.rows[0];
  }

  listItems(status = 'ACTIVE', limit = 50, search?: unknown) {
    if (search !== undefined && typeof search !== 'string') throw new BadRequestException('search must be a single string');
    const term = search?.trim();
    if (!term) {
      // Unchanged original query when no search is given.
      return this.pg
        .query(`SELECT * FROM fdn_item_master WHERE status=$1 ORDER BY item_code LIMIT $2`, [status, limit])
        .then((r) => r.rows);
    }
    if (term.length > 100) throw new BadRequestException('search must be at most 100 characters');
    // G5: case-insensitive substring on code / name / short description; LIKE wildcards in the term are literal.
    const like = `%${term.replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`;
    return this.pg
      .query(
        `SELECT * FROM fdn_item_master
          WHERE status=$1 AND (item_code ILIKE $3 OR standard_name ILIKE $3 OR short_description ILIKE $3)
          ORDER BY item_code LIMIT $2`,
        [status, limit, like],
      )
      .then((r) => r.rows);
  }

  getItem(id: string) {
    return this.pg.query(`SELECT * FROM fdn_item_master WHERE id=$1`, [id]).then((r) => {
      if (!r.rows[0]) throw new NotFoundException('item not found');
      return r.rows[0];
    });
  }

  async createAssembly(dto: CreateAssemblyDto, actorId: string, companyId?: string) {
    return this.run(async (c) => {
      await c.query(`SELECT pg_advisory_xact_lock(hashtext('fdn_assembly_create'))`);
      this.refuseDuplicate('assembly', await this.duplicates('ASSEMBLY', dto.standard_name, c), dto.confirm_not_duplicate);
      const code = dto.assembly_code
        ?? (await c.query(`SELECT fdn_next_master_code('ASSEMBLY',$1,$2,$3) AS v`, [dto.cc, dto.ss, dto.tt])).rows[0].v;
      const r = await c.query(
        `INSERT INTO fdn_assembly_master
          (assembly_code,standard_name,cc,ss,tt,assembly_type,core_function,specifications,
           bom_status,repairable,saleable,duplicate_review_note,created_by_id,status)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,'DRAFT')
         RETURNING *`,
        [code, dto.standard_name, dto.cc, dto.ss, dto.tt, dto.assembly_type,
         dto.core_function, dto.specifications ?? {}, dto.bom_status, dto.repairable, dto.saleable,
         dto.duplicate_review_note, actorId],
      );
      if (companyId) await this.audit(c, companyId, actorId, 'fdn_assembly_master', r.rows[0].id, 'FDN_ASSEMBLY_CREATED', null, r.rows[0]);
      return r.rows[0];
    });
  }

  async approveAssembly(id: string, actorId: string) {
    const r = await this.pg.query(
      `UPDATE fdn_assembly_master
          SET status='ACTIVE', tech_approved_by_id=$2, tech_approved_at=now(),
              released_by_id=$2, released_at=now()
        WHERE id=$1 AND status IN ('DRAFT','UNDER_REVIEW','APPROVED','ON_HOLD')
        RETURNING *`,
      [id, actorId],
    );
    if (!r.rows[0]) throw new NotFoundException('assembly not found or not approvable');
    return r.rows[0];
  }

  async addBomLine(assemblyId: string, dto: AddBomLineDto) {
    try {
      const r = await this.pg.query(
        `INSERT INTO fdn_assembly_bom (assembly_id,bom_revision,item_id,qty_per,uom)
         VALUES ($1,COALESCE($2,0),$3,$4,$5) RETURNING *`,
        [assemblyId, dto.bom_revision ?? null, dto.item_id, dto.qty_per, dto.uom],
      );
      return r.rows[0];
    } catch (e) {
      throw new BadRequestException((e as Error).message);
    }
  }

  listAssemblies(status = 'ACTIVE', limit = 50) {
    return this.pg
      .query(`SELECT * FROM fdn_assembly_master WHERE status=$1 ORDER BY assembly_code LIMIT $2`, [status, limit])
      .then((r) => r.rows);
  }
}
