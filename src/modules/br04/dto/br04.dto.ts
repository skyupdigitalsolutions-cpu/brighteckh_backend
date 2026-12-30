import {
  ArrayMaxSize, ArrayMinSize, IsArray, IsBoolean, IsIn, IsNumber, IsOptional, IsPositive, IsString, IsUUID, Min, ValidateIf, ValidateNested,
} from 'class-validator';
import { Type } from 'class-transformer';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsNotBlank } from '../../../common/validation/is-not-blank';
import { NotFuture, NotPast } from '../../../common/validation/date-bounds';

export class StockCheckDto {
  @IsUUID() material_request_id!: string;
  @IsOptional() @IsIn(['MR_RECEIVED', 'ESTIMATE_PREPARATION', 'CUSTOMER_ORDER_RECHECK', 'ISSUE_RECHECK'])
  check_context?: string;
  @IsOptional() @IsString() notes?: string;
}

class RfqLineDto {
  @IsUUID() shortage_source_id!: string;
  @IsNotBlank() @IsString() technical_specification!: string;
  @IsOptional() @IsString() manufacturer_preference?: string;
  /** Mandatory when a preferred make / part is given -- same rule as the DB (br04_rfq_lines CHECK). */
  @ValidateIf((o) => typeof o.manufacturer_preference === 'string' && o.manufacturer_preference.trim() !== '')
  @IsNotBlank({ message: 'Preference reason is required when a preferred make / part is given.' }) @IsString()
  preference_reason?: string;
  @IsOptional() @IsString() @NotPast('Needed by date') desired_delivery_by?: string;
}

export class CreateRfqDto {
  @IsOptional() @IsString() notes?: string;
  @IsArray() @ArrayMinSize(1, { message: 'Add at least one RFQ line.' }) @ValidateNested({ each: true }) @Type(() => RfqLineDto)
  lines!: RfqLineDto[];
}

/**
 * "Send to supplier" (058, 29 Dec 2026): pick suppliers from the Supplier Master (no free-typed name) and ask each for a quotation
 * by Email / WhatsApp. The request is logged to the notification outbox (nothing is sent until the client switches messages on);
 * Purchase then records the supplier's quotation by hand. Same body as the sales buy-to-order "Send to suppliers".
 */
export class SupplierInviteDto {
  @ApiProperty({ type: [String], description: 'ACTIVE Supplier Master ids to ask (suppliers already on this RFQ are skipped)' })
  @IsArray() @ArrayMinSize(1, { message: 'Choose at least one supplier from the Supplier Master.' }) @ArrayMaxSize(30)
  @IsUUID('4', { each: true, message: 'Choose the supplier from the Supplier Master.' }) supplier_ids!: string[];
  @ApiPropertyOptional({ enum: ['EMAIL', 'WHATSAPP'], default: 'EMAIL', description: 'How the quotation request goes out (logged only)' })
  @IsOptional() @IsIn(['EMAIL', 'WHATSAPP']) channel?: 'EMAIL' | 'WHATSAPP';
}

class OfferLineDto {
  @IsUUID() rfq_line_id!: string;
  @IsOptional() @IsString() offered_make?: string;
  @IsOptional() @IsString() offered_part_number?: string;
  @IsOptional() @IsIn(['NEW', 'REFURBISHED', 'OTHER']) product_condition?: string;
  @IsNumber() @IsPositive() offered_quantity!: number;
  @IsNumber() @Min(0) quoted_unit_price!: number;
  @IsOptional() @IsNumber() @Min(0) quoted_discount?: number;
  @IsOptional() @IsNumber() @Min(0) freight_packing_nonrecoverable?: number;
  @IsOptional() @IsNumber() @Min(0) nonrecoverable_tax?: number;
  @IsOptional() @IsNumber() @Min(0) recoverable_tax?: number;
  @IsOptional() @IsNumber() @Min(0) delivery_days?: number;
  @IsOptional() @IsNumber() @IsPositive() comparable_quantity?: number;
}

export class RecordOfferDto {
  @IsUUID() supplier_invite_id!: string;
  @IsOptional() @IsString() supplier_quote_number?: string;
  @IsOptional() @IsString() currency_code?: string;
  @IsOptional() @IsString() payment_terms?: string;
  @IsOptional() @IsString() @NotPast('Supplier quote valid until') validity_until?: string;
  @IsOptional() @IsString() @NotFuture('Supplier quote date') quote_date?: string;
  @IsOptional() @IsString() attachment_uri?: string;
  @IsOptional() @IsString() delivery_terms?: string;
  @IsOptional() @IsString() warranty_terms?: string;
  @IsOptional() @IsString() comments?: string;
  @IsArray() @ArrayMinSize(1, { message: 'Add at least one offer line.' }) @ValidateNested({ each: true }) @Type(() => OfferLineDto)
  lines!: OfferLineDto[];
}

export class MarkOfferValidityDto {
  @IsBoolean() valid!: boolean;
  @IsOptional() @IsString() reason?: string;
}

export class RepairQuoteLineDto {
  @IsIn(['REPAIR_SERVICE', 'MATERIAL', 'LABOUR', 'INSPECTION', 'TESTING', 'EXTERNAL', 'FREIGHT', 'OTHER'])
  line_type!: string;
  @IsNotBlank() @IsString() line_description!: string;
  @IsNumber() @IsPositive() quantity!: number;
  @IsNotBlank() @IsString() uom!: string;
  @IsNumber() @Min(0) net_unit_price_pre_tax!: number;
  @IsOptional() @IsBoolean() scope_technically_indivisible?: boolean;
  @IsOptional() @IsBoolean() customer_selectable?: boolean;
}

export class CreateQuoteDto {
  @IsIn(['ITEM', 'ASSEMBLED']) quote_type!: string;
  @IsOptional() @IsUUID() reference_offer_line_id?: string;
  @IsOptional() @IsUUID() procurement_offer_line_id?: string;
  @IsOptional() @IsNumber() @Min(0) tax_total?: number;
  @IsOptional() @IsNumber() @Min(0) freight_charge?: number;
  @IsOptional() @IsString() currency_code?: string;
  @IsOptional() @IsString() valid_until?: string;
  @IsOptional() @IsString() terms_snapshot?: string;
  @IsOptional() @IsNumber() @Min(0) inspection_fee_pre_tax?: number;
  /** Mandatory when an inspection fee above 0 is charged -- same rule as the DB (br04_customer_quote_revisions CHECK). */
  @ValidateIf((o) => typeof o.inspection_fee_pre_tax === 'number' && o.inspection_fee_pre_tax > 0)
  @IsNotBlank({ message: 'Inspection fee agreement reference is required when an inspection fee is charged.' }) @IsString()
  inspection_fee_agreement_ref?: string;
  @IsArray() @ArrayMinSize(1, { message: 'Add at least one quote line.' }) @ValidateNested({ each: true }) @Type(() => RepairQuoteLineDto)
  lines!: RepairQuoteLineDto[];
}

export class ReviseQuoteDto {
  @IsNotBlank() @IsString() revision_reason!: string;
  @IsOptional() @IsUUID() reference_offer_line_id?: string;
  @IsOptional() @IsUUID() procurement_offer_line_id?: string;
  @IsOptional() @IsNumber() @Min(0) tax_total?: number;
  @IsOptional() @IsNumber() @Min(0) freight_charge?: number;
  @IsOptional() @IsString() valid_until?: string;
  @IsOptional() @IsString() terms_snapshot?: string;
  @IsOptional() @IsNumber() @Min(0) inspection_fee_pre_tax?: number;
  @ValidateIf((o) => typeof o.inspection_fee_pre_tax === 'number' && o.inspection_fee_pre_tax > 0)
  @IsNotBlank({ message: 'Inspection fee agreement reference is required when an inspection fee is charged.' }) @IsString()
  inspection_fee_agreement_ref?: string;
  // Both must be supplied explicitly by the caller to approve a revision more
  // than 10% below the originally authorised price (see br04_customer_quote_revisions_check4
  // in migration 001 -- UNCONFIRMED against CLAUDE.md section 6, see note there).
  // The API never fills these in on the caller's behalf.
  @IsOptional() @IsUUID() higher_discount_approved_by_id?: string;
  @ValidateIf((o) => !!o.higher_discount_approved_by_id)
  @IsNotBlank({ message: 'Higher discount reason is required when a higher-discount approver is named.' }) @IsString()
  higher_discount_reason?: string;
  @IsArray() @ArrayMinSize(1, { message: 'Add at least one quote line.' }) @ValidateNested({ each: true }) @Type(() => RepairQuoteLineDto)
  lines!: RepairQuoteLineDto[];
}

export class ReleaseToSalesDto {
  @IsUUID() assigned_sales_id!: string;
}
