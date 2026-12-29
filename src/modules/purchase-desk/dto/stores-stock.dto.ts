import { SortParam, type ListSort } from '../../../common/list-sort';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { ArrayMaxSize, IsArray, IsOptional, IsUUID } from 'class-validator';
import { PageQueryDto } from './purchase-desk.dto';
import { apply, csvArray } from './stores-desk.dto';

/**
 * Stores / Quality stock reads (SQ0 Quarantine, SI0 Inventory). See CLAUDE.md §4i "Stores stock reads".
 * Quantities only: no price / cost field is selected anywhere.
 */

export const QUARANTINE_STATUSES = ['IN_QUARANTINE', 'RETURNED_TO_SUPPLIER'] as const;
export type QuarantineStatus = (typeof QUARANTINE_STATUSES)[number];
export const HOLD_TYPES = ['HELD', 'REJECTED'] as const;
export const LOCATION_ROLES = ['MAIN_STORE', 'ENGINEER_HELD', 'QUARANTINE', 'IN_TRANSIT', 'RETURNED', 'CONSUMED', 'SUPPLIER_RETURN'] as const;

export class StoresQuarantineQueryDto extends PageQueryDto {
  @ApiPropertyOptional({
    type: String, example: 'IN_QUARANTINE',
    description: `Status (comma-separated; ${QUARANTINE_STATUSES.join(', ')}). Omitted = both.`,
  })
  @apply(csvArray(QUARANTINE_STATUSES))
  status?: string[];

  @ApiPropertyOptional({ type: String, example: 'HELD', description: `Hold type (comma-separated; ${HOLD_TYPES.join(', ')}). Omitted = both.` })
  @apply(csvArray(HOLD_TYPES))
  hold_type?: string[];

  @SortParam() sort?: ListSort;
}

export class StoresInventoryItemsQueryDto extends PageQueryDto {
  @ApiPropertyOptional({ type: String, description: 'Resolve these Item Master ids (comma-separated, max 100), any status' })
  @Transform(({ value }) => (value === undefined || value === null ? undefined
    : (Array.isArray(value) ? value : [value]).flatMap((v) => String(v).split(',')).map((s) => s.trim()).filter(Boolean)))
  @IsOptional() @IsArray() @ArrayMaxSize(100) @IsUUID('all', { each: true })
  ids?: string[];
}

const dec = (description: string) => ApiProperty({ type: 'string', format: 'decimal', description: `${description} (decimal string)` });
const nullableStr = (description?: string, format?: string) =>
  ApiProperty({ type: 'string', nullable: true, description, ...(format ? { format } : {}) });

export class StoresQuarantineRow {
  @ApiProperty({ format: 'uuid' }) grn_line_id!: string;
  @ApiProperty({ enum: HOLD_TYPES, description: 'HELD = held_quantity, REJECTED = rejected_quantity of the posted GRN line' }) hold_type!: string;
  @dec('Quantity put into quarantine for this hold type') qty!: string;
  @ApiProperty() uom!: string;
  @ApiProperty({ enum: QUARANTINE_STATUSES, description: 'RETURNED_TO_SUPPLIER once Purchase returned the line (it returns all of it at once)' }) status!: string;
  @ApiProperty({ enum: ['PURCHASE_DECIDES', 'SUPPLIER_RETURN_BY_PURCHASE', 'RETURNED'], description: 'Derived next step: HELD -> Purchase decides; REJECTED -> supplier return by Purchase' }) next_step!: string;
  @nullableStr('No hold / reject reason is captured when a GRN line is posted, so this is always null today') reason!: string | null;
  @ApiProperty({ format: 'uuid', description: 'Item Master id' }) item_id!: string;
  @ApiProperty() item_code!: string;
  @ApiProperty() item_name!: string;
  @ApiProperty({ format: 'uuid' }) grn_id!: string;
  @ApiProperty() grn_number!: string;
  @ApiProperty({ type: 'integer', description: 'PO line number (GRN lines are numbered by their PO line)' }) line_no!: number;
  @ApiProperty({ format: 'uuid' }) po_id!: string;
  @ApiProperty() po_number!: string;
  @ApiProperty() supplier_name!: string;
  @nullableStr() job_number!: string | null;
  @nullableStr() sales_order_number!: string | null;
  @ApiProperty({ type: 'string', format: 'date-time' }) posted_at!: string;
  @nullableStr('Actor of the BR06_GRN_LINE_DISPOSED audit row') posted_by_name!: string | null;
  @nullableStr('First SUPPLIER_RETURN ledger movement of the line', 'date-time') returned_at!: string | null;
}

export class QuarantineStatusCounts {
  @ApiProperty({ type: 'integer' }) IN_QUARANTINE!: number;
  @ApiProperty({ type: 'integer' }) RETURNED_TO_SUPPLIER!: number;
}

export class QuarantineLedgerMismatch {
  @ApiProperty({ format: 'uuid' }) item_id!: string;
  @ApiProperty() item_code!: string;
  @ApiProperty() item_name!: string;
  @ApiProperty() uom!: string;
  @dec('QUARANTINE ledger balance (all QUARANTINE locations)') ledger_qty!: string;
  @dec('Held + rejected - returned on posted GRN lines') grn_open_qty!: string;
}

export class StoresQuarantinePage {
  @ApiProperty({ type: [StoresQuarantineRow], description: 'IN_QUARANTINE first, then newest posted first' }) rows!: StoresQuarantineRow[];
  @ApiProperty({ type: 'integer' }) total!: number;
  @ApiProperty({ type: 'integer' }) page!: number;
  @ApiProperty({ type: 'integer' }) page_size!: number;
  @ApiProperty({ type: QuarantineStatusCounts, description: 'Company + `search` only (ignores status / hold_type)' }) counts_by_status!: QuarantineStatusCounts;
  @ApiProperty({ type: [QuarantineLedgerMismatch], description: 'Items whose QUARANTINE ledger balance differs from the open GRN quarantine quantity (e.g. stock put into quarantine without a GRN). Max 50.' })
  ledger_mismatches!: QuarantineLedgerMismatch[];
}

export class StoresInventoryItem {
  @ApiProperty({ format: 'uuid' }) id!: string;
  @ApiProperty() item_code!: string;
  @ApiProperty() standard_name!: string;
  @ApiProperty() base_uom!: string;
  @ApiProperty() status!: string;
}

export class StoresInventoryItemPage {
  @ApiProperty({ type: [StoresInventoryItem] }) rows!: StoresInventoryItem[];
  @ApiProperty({ type: 'integer' }) total!: number;
  @ApiProperty({ type: 'integer' }) page!: number;
  @ApiProperty({ type: 'integer' }) page_size!: number;
}

export class StoresLocationBalance {
  @ApiProperty({ enum: LOCATION_ROLES }) role!: string;
  @ApiProperty() code!: string;
  @dec('fdn_inventory_balances.qty_on_hand') qty_on_hand!: string;
}

export class StoresItemAvailability extends StoresInventoryItem {
  @dec('fdn_allocatable(company, item)') allocatable!: string;
  @dec('Sum of ACTIVE ledger reservations') reserved!: string;
  @ApiProperty({ type: [StoresLocationBalance], description: 'Every location balance row of the caller company' }) balances!: StoresLocationBalance[];
}
