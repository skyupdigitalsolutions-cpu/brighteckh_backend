import { PART_NUMBER_DOC, PART_SOURCE_DOC, PART_SOURCES } from '../../../common/context/reference-fields';
import { ApiProperty, OmitType } from '@nestjs/swagger';
import { PurchaseOrderAcknowledgement, PurchaseOrderGrnSummary, PurchaseOrderShipment } from '../../br06/dto/br06.responses';
import { PO_PURPOSES, PO_STATUSES, PoStatus, PurchasePoRow, PurchasePoStatusCounts } from './purchase-orders-desk.dto';
import { PageMeta } from './purchase-desk.responses';

/**
 * Management (MD) supplier-PO reads: the M-D panel "Purchase orders" pill (Figma MP0 / MP1), view only.
 * Product owner 28 Nov 2026: Management monitors POs but does NOT see supplier cost, so these responses carry no money at all:
 * no value_pre_tax, unit_price or currency_code, and no offer / sourcing-authorisation ids. Payment terms (text) stay.
 */

export class MgPoRow extends OmitType(PurchasePoRow, ['value_pre_tax', 'currency_code'] as const) {}

export class MgPoPage extends PageMeta {
  @ApiProperty({ type: [MgPoRow], description: 'created_at newest first; po_number desc breaks ties' }) rows!: MgPoRow[];
  @ApiProperty({ type: PurchasePoStatusCounts, description: 'Per-status totals over the company + `search` only' })
  counts_by_status!: PurchasePoStatusCounts;
}

const nullableStr = (description?: string, format?: string) =>
  ApiProperty({ type: 'string', nullable: true, description, ...(format ? { format } : {}) });
const dec = (description: string) => ApiProperty({ type: 'string', format: 'decimal', description });

export class MgPoLine {
  @ApiProperty({ format: 'uuid' }) id!: string;
  @ApiProperty({ type: 'integer' }) line_no!: number;
  @ApiProperty() item_code!: string;
  @ApiProperty() item_name!: string;
  @nullableStr('Offered condition (CUSTOMER_JOB lines)') product_condition!: string | null;
  @nullableStr('Offered make (CUSTOMER_JOB lines)') offered_make!: string | null;
  @nullableStr('Offered part number (CUSTOMER_JOB lines)') offered_part_number!: string | null;
  @dec('Ordered quantity') quantity!: string;
  @ApiProperty() uom!: string;
  @dec('Received over every GRN of this line') received_quantity!: string;
  @dec('GREATEST(quantity - received, 0)') outstanding_quantity!: string;
  @ApiProperty({ type: String, nullable: true, description: PART_NUMBER_DOC }) part_number!: string | null;
  @ApiProperty({ type: String, nullable: true, enum: PART_SOURCES, description: PART_SOURCE_DOC }) part_source!: string | null;
}

export class MgPoDetail {
  @ApiProperty({ format: 'uuid' }) id!: string;
  @ApiProperty() po_number!: string;
  @ApiProperty({ enum: PO_STATUSES }) po_status!: PoStatus;
  @ApiProperty({ enum: PO_PURPOSES }) purchase_purpose!: string;
  @nullableStr(undefined, 'uuid') supplier_id!: string | null;
  @ApiProperty({ description: 'supplier_name_snapshot' }) supplier_name!: string;
  @nullableStr(undefined, 'uuid') job_id!: string | null;
  @nullableStr() job_number!: string | null;
  @nullableStr(undefined, 'uuid') sales_order_id!: string | null;
  @nullableStr() sales_order_number!: string | null;
  @nullableStr() customer_name!: string | null;
  @nullableStr() payment_terms!: string | null;
  @ApiProperty({ type: 'string', format: 'date-time' }) created_at!: string;
  @ApiProperty() created_by_name!: string;
  @nullableStr(undefined, 'date-time') released_at!: string | null;
  @nullableStr() released_by_name!: string | null;
  @ApiProperty({ type: String, nullable: true, description: "057: supplier's own reference from the latest PO acknowledgement" })
  supplier_reference!: string | null;
  @ApiProperty({ type: [String], description: '057: supplier quote number(s) the PO was raised from' }) supplier_quote_refs!: string[];
  @ApiProperty({ type: PurchaseOrderAcknowledgement, nullable: true }) acknowledgement!: PurchaseOrderAcknowledgement | null;
  @ApiProperty({ type: [PurchaseOrderShipment], description: 'Newest first' }) shipments!: PurchaseOrderShipment[];
  @ApiProperty({ type: [PurchaseOrderGrnSummary], description: 'Newest first' }) grns!: PurchaseOrderGrnSummary[];
  @ApiProperty({ type: [MgPoLine], description: 'Ordered by line_no' }) lines!: MgPoLine[];
}
