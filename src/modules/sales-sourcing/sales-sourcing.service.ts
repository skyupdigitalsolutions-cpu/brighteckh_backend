import { listOrder } from '../../common/list-sort';
import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import type { PoolClient } from 'pg';
import { PgService } from '../../common/database/pg.service';
import { likeTerm, paging } from '../purchase-desk/purchase-desk.service';
import { CostedLinesDto, FormaliseLineDto, SOURCING_STAGES, SourcingListQueryDto, SupplierRfqDto } from './dto/sales-sourcing.dto';
import { NotificationsService } from '../notifications/notifications.service';
import { QUOTE_REQUEST_LATERAL, rfqItemsText } from '../../common/context/rfq-quote-requests';

interface Actor { id: string; role: string; companyId: string }

/**
 * One row per customer enquiry with its sourcing state (`e` = the enquiry). Stage (derived, not stored):
 * CANCELLED > QUOTED (an issued revision exists) > PRICING (a quotation exists, latest revision not issued) > NEW_PARTS (a line is
 * not linked to the Item Master and no RFQ is out) > TO_SEND (no RFQ / no supplier asked) > AWAITING_QUOTES (no supplier quote
 * recorded) > READY_TO_PRICE. `overdue` = the 2-day reminder rule (not quoted 48 h after registration).
 */
export const ENQUIRY_ROW_SQL = `
  SELECT b.*,
         CASE WHEN b.status = 'CANCELLED' THEN 'CANCELLED'
              WHEN b.quoted THEN 'QUOTED'
              WHEN b.quote_id IS NOT NULL THEN 'PRICING'
              WHEN b.new_parts > 0 AND b.rfq_id IS NULL THEN 'NEW_PARTS'
              WHEN b.rfq_id IS NULL OR b.suppliers_invited = 0 THEN 'TO_SEND'
              WHEN b.supplier_quotes = 0 THEN 'AWAITING_QUOTES'
              ELSE 'READY_TO_PRICE' END AS stage,
         (b.status <> 'CANCELLED' AND NOT b.quoted AND b.created_at <= now() - interval '2 days') AS overdue
    FROM (
      SELECT e.id, e.enquiry_number, e.status, e.created_at, e.enquiry_channel, e.enquiry_details, e.customer_id,
             c.customer_name, c.customer_code, so.full_name AS sales_owner_name,
             (SELECT count(*)::int FROM br11_enquiry_lines l WHERE l.enquiry_id = e.id) AS lines_count,
             (SELECT count(*)::int FROM br11_enquiry_lines l LEFT JOIN br11_enquiry_line_items li ON li.enquiry_line_id = l.id
               WHERE l.enquiry_id = e.id AND l.item_id IS NULL AND li.item_id IS NULL) AS new_parts,
             er.rfq_id, r.rfq_number,
             (SELECT count(*)::int FROM br04_rfq_supplier_invites i WHERE i.rfq_id = er.rfq_id) AS suppliers_invited,
             (SELECT count(DISTINCT h.supplier_invite_id)::int FROM br04_supplier_offer_headers h
               WHERE h.rfq_id = er.rfq_id AND h.status = 'RECEIVED') AS supplier_quotes,
             (SELECT count(DISTINCT o.enquiry_line_id)::int FROM br11_v_sales_rfq_offers o WHERE o.enquiry_id = e.id AND o.eligible) AS lines_with_price,
             lq.quote_id, lq.quote_number, lq.revision_status AS latest_revision_status,
             EXISTS (SELECT 1 FROM br11_sale_quotations q JOIN br11_quote_revisions qr ON qr.quote_id = q.id
                      WHERE q.enquiry_id = e.id AND qr.revision_status = 'ISSUED') AS quoted
        FROM br11_sales_enquiries e
        JOIN customers c ON c.id = e.customer_id
        LEFT JOIN employees so ON so.id = e.sales_owner_id
        LEFT JOIN br11_enquiry_rfqs er ON er.enquiry_id = e.id
        LEFT JOIN br04_rfqs r ON r.id = er.rfq_id
        LEFT JOIN LATERAL (
          SELECT q.id AS quote_id, q.quote_number,
                 (SELECT qr.revision_status FROM br11_quote_revisions qr WHERE qr.quote_id = q.id ORDER BY qr.revision_no DESC LIMIT 1) AS revision_status
            FROM br11_sale_quotations q WHERE q.enquiry_id = e.id ORDER BY q.created_at DESC LIMIT 1) lq ON true
       WHERE e.company_id = $1) b`;

const CONDITION_FROM_OFFER: Record<string, string> = { NEW: 'NEW', REFURBISHED: 'REFURBISHED', OTHER: 'OTHER' };

/**
 * Buy-to-order sourcing for product sales (migration 053), PURCHASE only (supplier prices never reach Sales or Management).
 * Reuses the BR-04 RFQ tables: one RFQ per customer enquiry (br11_enquiry_rfqs), RFQ lines linked to enquiry lines, invitations
 * to ACTIVE Supplier Master rows; supplier quotes are recorded with the existing POST /rfqs/:id/offers. The quote builder adds
 * customer quote lines priced from a supplier quote + margin (br11_quote_line_costings; the DB checks the price).
 */
@Injectable()
export class SalesSourcingService {
  constructor(private readonly pg: PgService, private readonly notifications: NotificationsService) {}

  private async tx<T>(fn: (c: PoolClient) => Promise<T>): Promise<T> {
    try { return await this.pg.tx(fn); } catch (e) {
      if (e instanceof NotFoundException || e instanceof ForbiddenException || e instanceof BadRequestException) throw e;
      throw new BadRequestException((e as Error).message || 'The change could not be saved.');
    }
  }

  private audit(c: PoolClient, actor: Actor, table: string, id: string, action: string, before: unknown, after: unknown) {
    return c.query(
      `INSERT INTO activity_audit_log(company_id,actor_id,entity_table,entity_id,action,before_state,after_state)
       VALUES ($1,$2,$3,$4,$5,$6,$7)`, [actor.companyId, actor.id, table, id, action, before ?? null, after ?? null]);
  }

  private async enquiryOf(c: { query: PgService['query'] } | PoolClient, id: string, actor: Actor, lock = false) {
    const e = (await (c as PoolClient).query(`SELECT * FROM br11_sales_enquiries WHERE id=$1 ${lock ? 'FOR UPDATE' : ''}`, [id])).rows[0];
    if (!e) throw new NotFoundException('Enquiry not found.');
    if (e.company_id !== actor.companyId) throw new ForbiddenException('This enquiry belongs to another company.');
    return e;
  }

  // ================================================================ reads
  async list(q: SourcingListQueryDto, actor: Actor) {
    const { page, pageSize, offset } = paging(q);
    const like = likeTerm(q.search);
    const search = `($2::text IS NULL OR x.enquiry_number ILIKE $2 OR x.customer_name ILIKE $2 OR x.customer_code ILIKE $2
                     OR x.rfq_number ILIKE $2 OR x.quote_number ILIKE $2)`;
    const filt = `${search} AND ($3::text[] IS NULL OR x.stage = ANY($3))`;
    const args = [actor.companyId, like, q.stage?.length ? q.stage : null];
    const [rows, total, counts] = await Promise.all([
      this.pg.query(
        `SELECT x.* FROM (${ENQUIRY_ROW_SQL}) x WHERE ${filt}
          ORDER BY ${listOrder(q.sort, {
            // last activity = enquiry registered / supplier quote recorded / customer quotation started
            at: `GREATEST(x.created_at,
                  (SELECT max(h.created_at) FROM br04_supplier_offer_headers h JOIN br11_enquiry_rfqs er ON er.rfq_id = h.rfq_id
                    WHERE er.enquiry_id = x.id),
                  (SELECT max(sq.created_at) FROM br11_sale_quotations sq WHERE sq.enquiry_id = x.id))`,
            id: 'x.id' })}
          LIMIT $4 OFFSET $5`, [...args, pageSize, offset]),
      this.pg.query(`SELECT count(*)::int AS n FROM (${ENQUIRY_ROW_SQL}) x WHERE ${filt}`, args),
      this.pg.query(`SELECT x.stage, count(*)::int AS n FROM (${ENQUIRY_ROW_SQL}) x WHERE ${search} GROUP BY x.stage`, [actor.companyId, like]),
    ]);
    const by: Record<string, number> = Object.fromEntries(SOURCING_STAGES.map((s) => [s, 0]));
    for (const r of counts.rows) by[r.stage] = r.n;
    return { rows: rows.rows.map(this.clean), total: total.rows[0].n, page, page_size: pageSize, counts_by_stage: by };
  }

  private clean = (r: Record<string, unknown>) => { const { quoted: _q, ...rest } = r; return rest; };

  async detail(id: string, actor: Actor) {
    await this.enquiryOf(this.pg as any, id, actor);
    const head = (await this.pg.query(`SELECT x.* FROM (${ENQUIRY_ROW_SQL}) x WHERE x.id = $2`, [actor.companyId, id])).rows[0];
    const [lines, offers, invites, quotes] = await Promise.all([
      this.pg.query(
        `SELECT l.id, l.line_no, l.product_description, l.part_number, l.manufacturer, l.requested_qty::text AS requested_qty, l.uom,
                l.desired_condition, l.notes, (l.item_id IS NOT NULL) AS typed_by_sales,
                COALESCE(l.item_id, li.item_id) AS item_id, (COALESCE(l.item_id, li.item_id) IS NULL) AS provisional,
                i.item_code, i.standard_name AS item_name, i.status AS item_status, erl.rfq_line_id
           FROM br11_enquiry_lines l
           LEFT JOIN br11_enquiry_line_items li ON li.enquiry_line_id = l.id
           LEFT JOIN fdn_item_master i ON i.id = COALESCE(l.item_id, li.item_id)
           LEFT JOIN br11_enquiry_rfq_lines erl ON erl.enquiry_line_id = l.id
          WHERE l.enquiry_id = $1 ORDER BY l.line_no`, [id]),
      this.pg.query(
        `SELECT o.enquiry_line_id, o.offer_line_id, o.offer_header_id, o.supplier_invite_id, o.supplier_id, o.supplier_name, o.currency_code,
                o.supplier_quote_number, to_char(o.validity_until, 'YYYY-MM-DD') AS validity_until, o.offered_make, o.offered_part_number,
                o.product_condition, o.offered_quantity::text AS offered_quantity, o.quoted_unit_price::text AS quoted_unit_price,
                o.delivery_days, o.technical_status, o.unit_cost_paise::text AS unit_cost_paise, o.eligible, o.price_rank,
                COALESCE(o.price_rank = 1, false) AS is_lowest
           FROM br11_v_sales_rfq_offers o WHERE o.enquiry_id = $1
          ORDER BY o.enquiry_line_id, o.price_rank NULLS LAST, o.unit_cost_paise`, [id]),
      this.pg.query(
        `SELECT i.id AS invite_id, i.supplier_master_id AS supplier_id, i.supplier_name_snapshot AS supplier_name, s.supplier_code,
                i.supplier_contact_snapshot AS contact, i.created_at AS invited_at,
                lo.id AS offer_header_id, lo.supplier_quote_number, lo.created_at AS offered_at, q.quote_request,
                COALESCE((SELECT count(*)::int FROM br11_v_sales_rfq_offers o WHERE o.offer_header_id = lo.id), 0) AS lines_priced
           FROM br11_enquiry_rfqs er
           JOIN br04_rfq_supplier_invites i ON i.rfq_id = er.rfq_id
           LEFT JOIN fdn_suppliers s ON s.id = i.supplier_master_id
           ${QUOTE_REQUEST_LATERAL}
           LEFT JOIN LATERAL (SELECT h.* FROM br04_supplier_offer_headers h WHERE h.supplier_invite_id = i.id AND h.status = 'RECEIVED'
                               ORDER BY h.created_at DESC, h.id DESC LIMIT 1) lo ON true
          WHERE er.enquiry_id = $1 ORDER BY i.created_at, i.id`, [id]),
      this.pg.query(
        `SELECT q.id AS quote_id, q.quote_number, lr.id AS latest_revision_id, lr.revision_no, lr.revision_status
           FROM br11_sale_quotations q
           JOIN LATERAL (SELECT * FROM br11_quote_revisions r WHERE r.quote_id = q.id ORDER BY r.revision_no DESC LIMIT 1) lr ON true
          WHERE q.enquiry_id = $1 ORDER BY q.created_at`, [id]),
    ]);
    const revIds = quotes.rows.map((q) => q.latest_revision_id);
    const costings = revIds.length ? (await this.pg.query(
      `SELECT ql.revision_id, ql.id AS quote_line_id, ql.line_no, ql.item_id, ql.description_snapshot, ql.qty::text AS qty,
              ql.unit_price_paise::text AS unit_price_paise, k.enquiry_line_id, k.supplier_name_snapshot AS supplier_name,
              k.supplier_unit_cost_paise::text AS supplier_unit_cost_paise, k.is_lowest, k.not_lowest_reason, k.margin_kind,
              k.margin_percent::text AS margin_percent, k.margin_amount_paise::text AS margin_amount_paise
         FROM br11_quote_lines ql LEFT JOIN br11_quote_line_costings k ON k.quote_line_id = ql.id
        WHERE ql.revision_id = ANY($1::uuid[]) ORDER BY ql.line_no`, [revIds])).rows : [];
    const rfq = head.rfq_id ? (await this.pg.query(
      `SELECT id AS rfq_id, rfq_number, rfq_status, sent_at FROM br04_rfqs WHERE id = $1`, [head.rfq_id])).rows[0] : null;
    return {
      ...this.clean(head),
      lines: lines.rows.map((l) => {
        const offs = offers.rows.filter((o) => o.enquiry_line_id === l.id).map(({ enquiry_line_id: _e, ...o }) => o);
        const low = offs.find((o) => o.is_lowest);
        return { ...l, offers: offs, lowest_unit_cost_paise: low?.unit_cost_paise ?? null };
      }),
      rfq: rfq ? { ...rfq, invites: invites.rows } : null,
      quotes: quotes.rows.map((q) => ({
        ...q,
        lines: costings.filter((k) => k.revision_id === q.latest_revision_id).map(({ revision_id: _r, ...k }) => k),
      })),
    };
  }

  // ================================================================ A1 formalise a new part
  async formalise(lineId: string, dto: FormaliseLineDto, actor: Actor) {
    const enquiryId = await this.tx(async (c) => {
      const l = (await c.query(`SELECT * FROM br11_enquiry_lines WHERE id=$1`, [lineId])).rows[0];
      if (!l) throw new NotFoundException('Enquiry line not found.');
      await this.enquiryOf(c, l.enquiry_id, actor, true);
      const item = (await c.query(`SELECT id, item_code, standard_name, status FROM fdn_item_master WHERE id=$1`, [dto.item_id])).rows[0];
      if (!item) throw new BadRequestException('Item not found in the Item Master.');
      if (['ON_HOLD', 'INACTIVE', 'SUPERSEDED'].includes(item.status)) {
        throw new BadRequestException(`This item is ${String(item.status).replace('_', ' ').toLowerCase()}: pick or create another item.`);
      }
      await c.query(`INSERT INTO br11_enquiry_line_items(enquiry_line_id, company_id, item_id, linked_by_id) VALUES ($1,$2,$3,$4)`,
        [lineId, actor.companyId, item.id, actor.id]);
      await this.audit(c, actor, 'br11_enquiry_lines', lineId, 'BR11_ENQUIRY_LINE_FORMALISED',
        { item_id: null, part_number: l.part_number, product_description: l.product_description },
        { enquiry_id: l.enquiry_id, item_id: item.id, item_code: item.item_code, item_status: item.status });
      return l.enquiry_id as string;
    });
    return this.detail(enquiryId, actor);
  }

  // ================================================================ B1 supplier enquiry (RFQ) to several suppliers
  async sendRfq(enquiryId: string, dto: SupplierRfqDto, actor: Actor) {
    let requests: Awaited<ReturnType<NotificationsService['logSupplierQuoteRequests']>> = [];
    await this.tx(async (c) => {
      const e = await this.enquiryOf(c, enquiryId, actor, true);
      if (e.status === 'CANCELLED') throw new BadRequestException('The enquiry is cancelled.');
      let er = (await c.query(`SELECT * FROM br11_enquiry_rfqs WHERE enquiry_id=$1`, [enquiryId])).rows[0];
      const lines = (await c.query(
        `SELECT l.*, COALESCE(l.item_id, li.item_id) AS resolved_item_id, b.id AS bridge_id, erl.rfq_line_id
           FROM br11_enquiry_lines l
           LEFT JOIN br11_enquiry_line_items li ON li.enquiry_line_id = l.id
           LEFT JOIN br03_item_catalog_bridge b ON b.br01_item_id = COALESCE(l.item_id, li.item_id)
           LEFT JOIN br11_enquiry_rfq_lines erl ON erl.enquiry_line_id = l.id
          WHERE l.enquiry_id=$1 ORDER BY l.line_no`, [enquiryId])).rows;
      const toAdd = lines.filter((l) => l.resolved_item_id && !l.rfq_line_id);
      const unsynced = toAdd.filter((l) => !l.bridge_id);
      if (unsynced.length) {
        throw new BadRequestException(`Line ${unsynced.map((l) => l.line_no).join(', ')}: the item has no catalogue entry yet. Try again in a moment.`);
      }
      const ids = [...new Set(dto.supplier_ids)];
      const suppliers = ids.length ? (await c.query(
        `SELECT id, legal_name, status, COALESCE(NULLIF(btrim(email), ''), NULLIF(btrim(mobile), '')) AS contact
           FROM fdn_suppliers WHERE id = ANY($1::uuid[])`, [ids])).rows : [];
      const missing = ids.filter((id) => !suppliers.find((s) => s.id === id));
      if (missing.length) throw new BadRequestException('A selected supplier was not found in the Supplier Master.');
      const inactive = suppliers.filter((s) => s.status !== 'ACTIVE');
      if (inactive.length) throw new BadRequestException(`${inactive.map((s) => s.legal_name).join(', ')}: not an active supplier.`);

      if (!er) {
        if (!lines.some((l) => l.resolved_item_id)) {
          throw new BadRequestException('Every line is a new part: link at least one line to the Item Master before asking suppliers.');
        }
        if (!ids.length) throw new BadRequestException('Choose at least one supplier.');
        const rfq = (await c.query(`INSERT INTO br04_rfqs(company_id, created_by_id, notes) VALUES ($1,$2,$3) RETURNING *`,
          [actor.companyId, actor.id, dto.notes?.trim() || `Customer enquiry ${e.enquiry_number}`])).rows[0];
        er = (await c.query(`INSERT INTO br11_enquiry_rfqs(rfq_id, company_id, enquiry_id, created_by_id) VALUES ($1,$2,$3,$4) RETURNING *`,
          [rfq.id, actor.companyId, enquiryId, actor.id])).rows[0];
      }
      let lineNo = (await c.query(`SELECT COALESCE(max(line_no), 0) AS n FROM br04_rfq_lines WHERE rfq_id=$1`, [er.rfq_id])).rows[0].n as number;
      const added: string[] = [];
      for (const l of toAdd) {
        const spec = [l.product_description, l.part_number && `Part no. ${l.part_number}`, l.manufacturer && `Make ${l.manufacturer}`, l.notes]
          .filter(Boolean).join(' · ');
        const rl = (await c.query(
          `INSERT INTO br04_rfq_lines(rfq_id, line_no, item_bridge_id, quantity, uom, technical_specification, manufacturer_preference,
                                      preference_reason)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
          [er.rfq_id, ++lineNo, l.bridge_id, l.requested_qty, l.uom, spec, l.manufacturer || null,
            l.manufacturer ? 'Make requested by the customer' : null])).rows[0];
        await c.query(`INSERT INTO br11_enquiry_rfq_lines(rfq_line_id, rfq_id, enquiry_line_id) VALUES ($1,$2,$3)`, [rl.id, er.rfq_id, l.id]);
        added.push(l.id);
      }
      const invited = new Set((await c.query(`SELECT supplier_master_id FROM br04_rfq_supplier_invites WHERE rfq_id=$1`, [er.rfq_id]))
        .rows.map((r) => r.supplier_master_id));
      const newSuppliers = suppliers.filter((s) => !invited.has(s.id));
      for (const s of newSuppliers) {
        await c.query(
          `INSERT INTO br04_rfq_supplier_invites(rfq_id, supplier_master_id, supplier_name_snapshot, supplier_contact_snapshot, invitation_status)
           VALUES ($1,$2,$3,$4,'SENT')`, [er.rfq_id, s.id, s.legal_name, s.contact ? String(s.contact).slice(0, 254) : null]);
      }
      if (!added.length && !newSuppliers.length) {
        throw new BadRequestException('Nothing new to send: these suppliers are already asked and every linked line is on the supplier enquiry.');
      }
      await c.query(`UPDATE br04_rfqs SET rfq_status='SENT', sent_at=COALESCE(sent_at, now()) WHERE id=$1 AND rfq_status='DRAFT'
                       AND EXISTS (SELECT 1 FROM br04_rfq_supplier_invites i WHERE i.rfq_id=$1)`, [er.rfq_id]);
      // 058: ask for a quotation through the outbox (logged only while external messages are off), like the repair RFQ. New
      // suppliers always; everyone already asked too when new lines were added.
      const ask = added.length ? [...invited, ...newSuppliers.map((s) => s.id)].filter(Boolean) : newSuppliers.map((s) => s.id);
      const rfqNo = (await c.query(`SELECT rfq_number FROM br04_rfqs WHERE id=$1`, [er.rfq_id])).rows[0].rfq_number;
      requests = await this.notifications.logSupplierQuoteRequests(c, actor, {
        rfq_id: er.rfq_id, rfq_number: rfqNo, items: await rfqItemsText(c, er.rfq_id), channel: dto.channel ?? 'EMAIL', supplier_ids: ask,
      });
      await this.audit(c, actor, 'br04_rfqs', er.rfq_id, 'BR11_SUPPLIER_RFQ_SENT', null, {
        enquiry_id: enquiryId, enquiry_number: e.enquiry_number, lines_added: added,
        suppliers_added: newSuppliers.map((s) => ({ id: s.id, name: s.legal_name })),
      });
    });
    return { ...(await this.detail(enquiryId, actor)), requests };
  }

  // ================================================================ B3 quote lines priced from supplier quotes + margin
  async addCostedLines(revisionId: string, dto: CostedLinesDto, actor: Actor) {
    const rev = await this.tx(async (c) => {
      const r = (await c.query(
        `SELECT r.*, q.enquiry_id, q.id AS quote_id FROM br11_quote_revisions r JOIN br11_sale_quotations q ON q.id = r.quote_id
          WHERE r.id=$1 FOR UPDATE OF r`, [revisionId])).rows[0];
      if (!r) throw new NotFoundException('Quote revision not found.');
      if (r.company_id !== actor.companyId) throw new ForbiddenException('This quote belongs to another company.');
      if (r.revision_status !== 'DRAFT') throw new BadRequestException('Only a draft quote revision can be priced: start a new revision.');
      const created: string[] = [];
      for (const [i, d] of dto.lines.entries()) {
        const n = `Line ${i + 1}`;
        const l = (await c.query(
          `SELECT l.*, COALESCE(l.item_id, li.item_id) AS resolved_item_id, it.standard_name
             FROM br11_enquiry_lines l
             LEFT JOIN br11_enquiry_line_items li ON li.enquiry_line_id = l.id
             LEFT JOIN fdn_item_master it ON it.id = COALESCE(l.item_id, li.item_id)
            WHERE l.id=$1`, [d.enquiry_line_id])).rows[0];
        if (!l || l.enquiry_id !== r.enquiry_id) throw new BadRequestException(`${n}: the enquiry line is not on this quote's enquiry.`);
        if (!l.resolved_item_id) throw new BadRequestException(`${n}: this is a new part. Link it to the Item Master first.`);
        const offer = (await c.query(
          d.offer_line_id
            ? `SELECT * FROM br11_v_sales_rfq_offers WHERE enquiry_line_id=$1 AND offer_line_id=$2`
            : `SELECT * FROM br11_v_sales_rfq_offers WHERE enquiry_line_id=$1 AND eligible ORDER BY price_rank, offered_at LIMIT 1`,
          d.offer_line_id ? [l.id, d.offer_line_id] : [l.id])).rows[0];
        if (!offer) {
          throw new BadRequestException(d.offer_line_id ? `${n}: that supplier quote is not a current quote for this line.`
            : `${n}: no usable supplier quote is recorded for this line yet.`);
        }
        const price = (await c.query(`SELECT br11_costed_price($1::bigint, $2, $3::numeric, $4::bigint)::text AS p`,
          [offer.unit_cost_paise, d.margin_kind, d.margin_percent ?? null, d.margin_amount_paise ?? null])).rows[0].p as string;
        const condition = d.product_condition ?? l.desired_condition ?? CONDITION_FROM_OFFER[offer.product_condition] ?? 'NEW';
        const ql = (await c.query(
          `INSERT INTO br11_quote_lines(company_id,revision_id,line_no,item_id,description_snapshot,manufacturer_snapshot,
             part_number_snapshot,specification_snapshot,product_condition,warranty_snapshot,qty,uom,unit_price_paise)
           VALUES ($1,$2,1,$3,$4,$5,$6,$7,$8,$9,$10,'-',$11) RETURNING *`,
          [actor.companyId, revisionId, l.resolved_item_id, (d.description ?? l.standard_name ?? l.product_description).slice(0, 300),
            offer.offered_make ?? l.manufacturer ?? null, offer.offered_part_number ?? l.part_number ?? null, l.notes ?? null, condition,
            d.warranty ?? null, d.qty ?? l.requested_qty, price])).rows[0];
        const k = (await c.query(
          `INSERT INTO br11_quote_line_costings(quote_line_id, company_id, enquiry_line_id, offer_line_id, supplier_name_snapshot,
             supplier_unit_cost_paise, lowest_unit_cost_paise, is_lowest, not_lowest_reason, margin_kind, margin_percent,
             margin_amount_paise, unit_price_paise, created_by_id)
           VALUES ($1,$2,$3,$4,'-',0,0,true,$5,$6,$7,$8,0,$9) RETURNING *`,
          [ql.id, actor.companyId, l.id, offer.offer_line_id, d.not_lowest_reason?.trim() || null, d.margin_kind,
            d.margin_percent ?? null, d.margin_amount_paise ?? null, actor.id])).rows[0];
        await this.audit(c, actor, 'br11_quote_lines', ql.id, 'BR11_QUOTE_LINE_ADDED', null, { ...ql, costing: k });
        created.push(ql.id);
      }
      return { quote_id: r.quote_id as string, revision_id: revisionId, created };
    });
    const lines = (await this.pg.query(
      `SELECT ql.id AS quote_line_id, ql.line_no, ql.item_id, ql.description_snapshot, ql.qty::text AS qty,
              ql.unit_price_paise::text AS unit_price_paise, k.enquiry_line_id, k.supplier_name_snapshot AS supplier_name,
              k.supplier_unit_cost_paise::text AS supplier_unit_cost_paise, k.is_lowest, k.not_lowest_reason, k.margin_kind,
              k.margin_percent::text AS margin_percent, k.margin_amount_paise::text AS margin_amount_paise
         FROM br11_quote_lines ql JOIN br11_quote_line_costings k ON k.quote_line_id = ql.id
        WHERE ql.id = ANY($1::uuid[]) ORDER BY ql.line_no`, [rev.created])).rows;
    return { quote_id: rev.quote_id, revision_id: rev.revision_id, lines };
  }

  // ================================================================ B5 supplier PO: what the quote was priced from
  async sourcingPlan(orderId: string, actor: Actor) {
    const so = (await this.pg.query(`SELECT id, company_id FROM br11_sales_orders WHERE id=$1`, [orderId])).rows[0];
    if (!so) throw new NotFoundException('Sales order not found.');
    if (so.company_id !== actor.companyId) throw new ForbiddenException('This sales order belongs to another company.');
    const [accepted, lines] = await Promise.all([
      this.pg.query(`SELECT br11_order_customer_accepted($1) AS a`, [orderId]),
      this.pg.query(
        `SELECT sl.id AS sales_order_line_id, sl.line_no, sl.item_id, sl.description_snapshot, sl.accepted_qty::text AS accepted_qty,
                k.supplier_id, k.supplier_name_snapshot AS supplier_name, k.supplier_unit_cost_paise::text AS supplier_unit_cost_paise,
                ol.quoted_unit_price::text AS supplier_unit_price, o.price_rank, h.supplier_quote_number, h.attachment_uri AS offer_attachment_uri
           FROM br11_sales_order_lines sl
           LEFT JOIN br11_quote_line_costings k ON k.quote_line_id = sl.quote_line_id
           LEFT JOIN br04_supplier_offer_lines ol ON ol.id = k.offer_line_id
           LEFT JOIN br04_supplier_offer_versions v ON v.id = ol.offer_version_id
           LEFT JOIN br04_supplier_offer_headers h ON h.id = v.offer_header_id
           LEFT JOIN br11_v_sales_rfq_offers o ON o.offer_line_id = k.offer_line_id
          WHERE sl.sales_order_id = $1 ORDER BY sl.line_no`, [orderId]),
    ]);
    return { sales_order_id: orderId, customer_accepted: accepted.rows[0].a as boolean, lines: lines.rows };
  }
}
