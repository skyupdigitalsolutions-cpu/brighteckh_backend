import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  ArrayMaxSize, ArrayMinSize, ArrayUnique, IsArray, IsInt, IsNumber, IsOptional, IsPositive, IsString, IsUUID, Max,
  MaxLength, Min, MinLength, ValidateBy, ValidateIf, ValidateNested,
} from 'class-validator';
import { Type } from 'class-transformer';
import { IsNotBlank } from '../../../common/validation/is-not-blank';
import { NotFuture, NotPast } from '../../../common/validation/date-bounds';

export class CreatePoDto {
  @IsArray() @ArrayMinSize(1, { message: 'Choose at least one supplier offer line.' }) @IsUUID('4', { each: true })
  offer_line_ids!: string[];
  @IsOptional() @IsString() currency_code?: string;
  @IsOptional() @IsString() payment_terms?: string;
}

export class AcknowledgePoDto {
  @IsOptional() @IsString() supplier_reference?: string;
  @IsOptional() @IsString() @NotPast('Expected delivery date') expected_delivery_date?: string;
  @IsOptional() @IsString() notes?: string;
}

export class RecordShipmentDto {
  @IsOptional() @IsString() carrier?: string;
  @IsOptional() @IsString() awb_or_lr_number?: string;
  @IsOptional() @IsString() @NotPast('Expected arrival date') expected_arrival_date?: string;
  @IsOptional() @IsString() notes?: string;
}

class GrnLineInputDto {
  @IsUUID() po_line_id!: string;
  @IsNumber() @IsPositive() received_quantity!: number;
}

export class CreateGrnDto {
  @IsArray() @ArrayMinSize(1, { message: 'Enter the received quantity on at least one line.' })
  @ValidateNested({ each: true }) @Type(() => GrnLineInputDto) lines!: GrnLineInputDto[];
  @IsOptional() @IsString() notes?: string;
}

export class AddGrnLineMediaDto {
  @IsNotBlank() @IsString() file_uri!: string;
  @IsNotBlank() @IsString() file_name!: string;
}

/** The accept / reject / hold decision is mandatory: at least one of the three quantities must be above 0. */
function GrnDecisionRecorded(): PropertyDecorator {
  return ValidateBy({
    name: 'grnDecisionRecorded',
    validator: {
      validate: (_v: unknown, args) => {
        const o = (args?.object ?? {}) as Record<string, unknown>;
        return ['accepted_quantity', 'rejected_quantity', 'held_quantity'].some((k) => typeof o[k] === 'number' && (o[k] as number) > 0);
      },
      defaultMessage: () => 'Record the decision: enter an accepted, rejected or held quantity above 0.',
    },
  });
}

export class PostGrnLineDto {
  @IsNumber() @Min(0) @GrnDecisionRecorded() accepted_quantity!: number;
  @IsNumber() @Min(0) rejected_quantity!: number;
  @IsNumber() @Min(0) held_quantity!: number;
}

// ---------------------------------------------------------------- SALES_ORDER purpose (BR-11 shortages, 11B-06)
export class CreateSalesSourcingDto {
  @ApiProperty({ example: 4 }) @IsNumber() @IsPositive() quantity!: number;
  @ApiPropertyOptional({ description: 'fdn_suppliers id (optional: the canonical supplier master has no approval flow yet)' })
  @IsOptional() @IsUUID() supplier_id?: string;
  @ApiProperty({ example: 'Acme Electronics' }) @IsNotBlank() @IsString() @MaxLength(200) supplier_name!: string;
  @ApiProperty({ description: 'Supplier unit price for the PO (internal; never shown to Sales / customer)', example: 812.5 })
  @IsNumber() @Min(0) supplier_unit_price!: number;
  @ApiProperty() @IsNotBlank({ message: 'Supplier offer evidence is required.' }) @IsString() supplier_offer_evidence_uri!: string;
  @ApiProperty() @IsNotBlank({ message: 'Comparison evidence is required.' }) @IsString() comparison_evidence_uri!: string;
  @ApiProperty({ description: '1 = L1 (lowest). >1 requires MD approval evidence', example: 1 })
  @IsInt() @Min(1) @Max(99) selected_rank!: number;
  @ApiPropertyOptional({ description: 'Employee who gave MD approval (required when selected_rank > 1)' })
  // DB CHECK: rank > 1 needs MD approver + approved at + approval evidence.
  @ValidateIf((o) => o.selected_rank > 1 || (o.md_approved_by_id != null && String(o.md_approved_by_id).trim() !== ''))
  @IsNotBlank({ message: 'MD approver is required when the selected supplier is not L1.' }) @IsUUID() md_approved_by_id?: string;
  @ApiPropertyOptional({ description: 'Required when selected_rank > 1' })
  @ValidateIf((o) => o.selected_rank > 1 || (o.md_approved_at != null && String(o.md_approved_at).trim() !== ''))
  @IsNotBlank({ message: 'MD approval date is required when the selected supplier is not L1.' }) @IsString() @NotFuture('MD approval date') md_approved_at?: string;
  @ApiPropertyOptional({ description: 'Required when selected_rank > 1' })
  @ValidateIf((o) => o.selected_rank > 1 || (o.md_approval_evidence_uri != null && String(o.md_approval_evidence_uri).trim() !== ''))
  @IsNotBlank({ message: 'MD approval evidence is required when the selected supplier is not L1.' }) @IsString()
  md_approval_evidence_uri?: string;
}

export class CreateSalesOrderPoDto {
  @ApiProperty({ type: [String], description: 'APPROVED sourcing authorisations of ONE Sales Order and ONE supplier' })
  @IsArray() @ArrayMinSize(1) @ArrayMaxSize(100) @ArrayUnique() @IsUUID('all', { each: true }) sourcing_authorisation_ids!: string[];
  @ApiPropertyOptional() @IsOptional() @IsString() currency_code?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() payment_terms?: string;
}
