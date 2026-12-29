import { SortParam, type ListSort } from '../../../common/list-sort';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { PageQueryDto } from './purchase-desk.dto';
import { apply, csvArray } from './stores-desk.dto';

/**
 * Engineer returns worklist (CLAUDE.md §4m "Engineer returns worklist"): the BR-12 / BR-13 lines waiting for an ENGINEER.
 *   BR12_INSPECTION  a BR-12 receipt line in QUARANTINE (verified receipt) with no technical inspection, on an AUTHORISED RMA
 *   BR13_OPINION     a BR-13 WARRANTY_DEFECT case line with no engineer opinion, on a REGISTERED / ON_HOLD / AUTHORISED case
 * Both actions are open to any active ENGINEER of the company (no assignment exists for returns), so the list is company-wide.
 * No money, no supplier cost.
 */
export const WORK_KINDS = ['BR12_INSPECTION', 'BR13_OPINION'] as const;

export class EngineerReturnsQueryDto extends PageQueryDto {
  @ApiPropertyOptional({ type: String, example: 'BR12_INSPECTION', description: `Kind (comma-separated; ${WORK_KINDS.join(', ')}). Omitted = both.` })
  @apply(csvArray(WORK_KINDS))
  kind?: string[];

  @SortParam() sort?: ListSort;
}

export class EngineerReturnRow {
  @ApiProperty({ enum: WORK_KINDS }) kind!: string;
  @ApiProperty({ format: 'uuid', description: 'BR12: receipt line id (POST /return-receipt-lines/:id/inspection); BR13: case line id (POST /supplier-return-lines/:id/engineer-opinion)' })
  target_id!: string;
  @ApiProperty({ format: 'uuid', description: 'BR12: return case id (GET /return-cases/:id); BR13: supplier return case id (GET /supplier-returns/:id)' })
  case_id!: string;
  @ApiProperty({ type: 'string', nullable: true, description: 'RMA- / SRN- number (null for an undecided BR-13 case)' }) case_number!: string | null;
  @ApiProperty({ enum: ['REGISTERED', 'ON_HOLD', 'AUTHORISED'] }) case_status!: string;
  @ApiProperty({ description: 'Customer (BR-12) or supplier snapshot (BR-13)' }) counterparty!: string;
  @ApiProperty() item_code!: string;
  @ApiProperty() item_name!: string;
  @ApiProperty({ type: 'string', format: 'decimal' }) qty!: string;
  @ApiProperty() uom!: string;
  @ApiProperty({ description: 'BR12: customer return reason; BR13: line narrative' }) reason!: string;
  @ApiProperty({ type: 'string', nullable: true, description: 'BR12: receipt condition; BR13: reason code' }) detail!: string | null;
  @ApiProperty({ type: 'integer', description: 'BR12: receipt photos of the line; BR13: defect photos of the line' }) photos!: number;
  @ApiProperty({ format: 'date-time', description: 'BR12: receipt verified at; BR13: case registered at' }) waiting_since!: string;
}

export class EngineerReturnsPage {
  @ApiProperty({ type: [EngineerReturnRow] }) rows!: EngineerReturnRow[];
  @ApiProperty({ type: 'integer' }) total!: number;
  @ApiProperty({ type: 'integer' }) page!: number;
  @ApiProperty({ type: 'integer' }) page_size!: number;
  @ApiProperty({ type: 'object', additionalProperties: { type: 'integer' }, description: 'Rows per kind over company + search only (both kinds, zeros included)' })
  counts_by_kind!: Record<string, number>;
}
