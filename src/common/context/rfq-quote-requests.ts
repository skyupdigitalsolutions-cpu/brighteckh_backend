// Supplier invitations of an RFQ with their latest "Send to supplier" quotation request (058, 29 Dec 2026).
//
// One read for the repair RFQ (GET /rfqs/:id) and the sales buy-to-order enquiry (GET /sales-sourcing/enquiries/:id), so both
// screens say the same thing: "Sent to <supplier> · Email · <when>" and whether it really went out (outbox status). The request
// rows live in notification_outbox (event RFQ_QUOTE_REQUEST, entity br04_rfqs, recipient = the Supplier Master supplier).
import { ApiProperty } from '@nestjs/swagger';
import { Br04RfqSupplierInvitesRow } from '../swagger/rows.generated';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Db = { query: (text: string, params?: any[]) => Promise<{ rows: any[] }> };

export interface QuoteRequestInfo {
  outbox_id: string; channel: string | null; status: string; status_reason: string | null; requested_at: string;
  requested_by_id: string | null; requested_by_name: string | null; requests_count: number;
}

/** LEFT JOIN LATERAL giving `q.quote_request` (json, latest request) for the invitation aliased `i`. */
export const QUOTE_REQUEST_LATERAL = `LEFT JOIN LATERAL (
         SELECT json_build_object('outbox_id', o.id, 'channel', o.channel, 'status', o.status, 'status_reason', o.status_reason,
                  'requested_at', o.created_at, 'requested_by_id', e.id, 'requested_by_name', e.full_name,
                  'requests_count', count(*) OVER ()) AS quote_request
           FROM notification_outbox o
           LEFT JOIN employees e ON e.id = NULLIF(o.payload->>'requested_by_id', '')::uuid
          WHERE o.event_code = 'RFQ_QUOTE_REQUEST' AND o.entity_table = 'br04_rfqs' AND o.entity_id = i.rfq_id
            AND o.recipient_id = i.supplier_master_id
          ORDER BY o.created_at DESC, o.id DESC LIMIT 1) q ON true`;

export async function rfqInvitesWithRequests(db: Db, rfqId: string) {
  const r = await db.query(
    `SELECT i.*, s.supplier_code, s.status AS supplier_status, s.email AS supplier_email,
            COALESCE(NULLIF(btrim(s.whatsapp), ''), NULLIF(btrim(s.mobile), '')) AS supplier_whatsapp,
            q.quote_request
       FROM br04_rfq_supplier_invites i
       LEFT JOIN fdn_suppliers s ON s.id = i.supplier_master_id
       ${QUOTE_REQUEST_LATERAL}
      WHERE i.rfq_id = $1
      ORDER BY i.created_at, i.id`, [rfqId]);
  return r.rows as Array<Record<string, unknown> & { quote_request: QuoteRequestInfo | null }>;
}

/** "<qty> <uom> <item / spec>" per RFQ line, for the quotation request text. */
export async function rfqItemsText(db: Db, rfqId: string): Promise<string> {
  const r = await db.query(
    `SELECT l.line_no, trim_scale(l.quantity)::text AS qty, l.uom,
            concat_ws(' · ', COALESCE(NULLIF(btrim(b.item_name), ''), b.item_code), NULLIF(btrim(l.technical_specification), '')) AS item
       FROM br04_rfq_lines l LEFT JOIN br03_item_catalog_bridge b ON b.id = l.item_bridge_id
      WHERE l.rfq_id = $1 ORDER BY l.line_no`, [rfqId]);
  return r.rows.map((x) => `${x.line_no}. ${x.qty} ${x.uom ?? ''} ${x.item ?? ''}`.replace(/\s+/g, ' ').trim()).join('; ');
}

// ---------------------------------------------------------------- response schemas (shared by BR-04 and sales sourcing)

export class QuoteRequestRow {
  @ApiProperty({ format: 'uuid', description: 'notification_outbox.id' }) outbox_id!: string;
  @ApiProperty({ type: String, nullable: true, enum: ['EMAIL', 'WHATSAPP'] }) channel!: string | null;
  @ApiProperty({ description: 'Outbox status: SUPPRESSED (messages switched off = logged only), QUEUED, SENT, SKIPPED, FAILED' }) status!: string;
  @ApiProperty({ type: String, nullable: true }) status_reason!: string | null;
  @ApiProperty({ format: 'date-time' }) requested_at!: string;
  @ApiProperty({ type: String, format: 'uuid', nullable: true }) requested_by_id!: string | null;
  @ApiProperty({ type: String, nullable: true }) requested_by_name!: string | null;
  @ApiProperty({ type: 'integer', description: 'How many quotation requests this supplier has had for this RFQ' }) requests_count!: number;
}

/** A supplier invitation + its Supplier Master card + the latest quotation request. */
export class RfqInviteWithRequest extends Br04RfqSupplierInvitesRow {
  @ApiProperty({ type: String, nullable: true, description: 'Supplier Master code (null on a pre-058 free-typed invitation)' }) supplier_code!: string | null;
  @ApiProperty({ type: String, nullable: true }) supplier_status!: string | null;
  @ApiProperty({ type: String, nullable: true }) supplier_email!: string | null;
  @ApiProperty({ type: String, nullable: true }) supplier_whatsapp!: string | null;
  @ApiProperty({ type: QuoteRequestRow, nullable: true, description: 'Latest "Send to supplier" request (null = never requested through the system)' })
  quote_request!: QuoteRequestRow | null;
}

/** One quotation request logged by "Send to supplier". Nothing goes out while `will_send` is false. */
export class SupplierQuoteRequestResult {
  @ApiProperty({ format: 'uuid' }) supplier_id!: string;
  @ApiProperty() supplier_name!: string;
  @ApiProperty({ format: 'uuid' }) outbox_id!: string;
  @ApiProperty({ enum: ['EMAIL', 'WHATSAPP'] }) channel!: string;
  @ApiProperty({ description: 'SUPPRESSED while external messages are switched off (logged only), else QUEUED' }) status!: string;
  @ApiProperty({ type: String, nullable: true }) recipient_address!: string | null;
  @ApiProperty({ description: 'false = logged only; `blockers` says what still stops real delivery' }) will_send!: boolean;
  @ApiProperty({ type: [String] }) blockers!: string[];
  @ApiProperty({ format: 'date-time' }) requested_at!: string;
}

/** POST /rfqs/:id/supplier-invites */
export class SupplierInvitesSent {
  @ApiProperty({ format: 'uuid' }) rfq_id!: string;
  @ApiProperty() rfq_number!: string;
  @ApiProperty({ type: [Br04RfqSupplierInvitesRow], description: 'The new invitations (suppliers already on the RFQ are skipped)' })
  invites!: Br04RfqSupplierInvitesRow[];
  @ApiProperty({ type: [SupplierQuoteRequestResult] }) requests!: SupplierQuoteRequestResult[];
}
