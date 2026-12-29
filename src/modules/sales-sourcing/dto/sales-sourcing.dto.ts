import { SortParam, type ListSort } from '../../../common/list-sort';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize, ArrayMinSize, IsArray, IsIn, IsInt, IsNumber, IsOptional, IsString, IsUUID, Max, MaxLength, Min, ValidateIf, ValidateNested,
} from 'class-validator';
import { IsNotBlank } from '../../../common/validation/is-not-blank';
import { PageQueryDto } from '../../purchase-desk/dto/purchase-desk.dto';
import { QuoteRequestRow, SupplierQuoteRequestResult } from '../../../common/context/rfq-quote-requests';

export const SOURCING_STAGES = ['NEW_PARTS', 'TO_SEND', 'AWAITING_QUOTES', 'READY_TO_PRICE', 'PRICING', 'QUOTED', 'CANCELLED'] as const;
const CONDITIONS = ['NEW', 'REFURBISHED', 'REPAIRED', 'OTHER'];
const csv = () => Transform(({ value }) => {
  if (value === undefined || value === null) return undefined;
  return (Array.isArray(value) ? value : [value]).flatMap((v) => String(v).split(',')).map((s) => s.trim()).filter(Boolean);
});

// ------------------------------------------------------------------ inputs
export class SourcingListQueryDto extends PageQueryDto {
  @ApiPropertyOptional({ description: `Comma-separated: ${SOURCING_STAGES.join(', ')}` })
  @IsOptional() @csv() @IsArray() @IsIn(SOURCING_STAGES as unknown as string[], { each: true }) stage?: string[];

  @SortParam() sort?: ListSort;
}

export class FormaliseLineDto {
  @ApiProperty({ format: 'uuid', description: 'Item Master item (existing, or one Purchase just created) for this new part' })
  @IsNotBlank({ message: 'Item is required.' }) @IsUUID('4', { message: 'Item is required.' }) item_id!: string;
}

export class SupplierRfqDto {
  @ApiProperty({ type: [String], description: 'ACTIVE Supplier Master ids to ask (typically 4-5; suppliers already asked are skipped)' })
  @IsArray() @ArrayMaxSize(30) @IsUUID('4', { each: true }) supplier_ids!: string[];
  @ApiPropertyOptional({ maxLength: 1000 }) @IsOptional() @IsString() @MaxLength(1000) notes?: string;
  @ApiPropertyOptional({ enum: ['EMAIL', 'WHATSAPP'], default: 'EMAIL', description: '058: how the quotation request goes out (logged to the outbox only)' })
  @IsOptional() @IsIn(['EMAIL', 'WHATSAPP']) channel?: 'EMAIL' | 'WHATSAPP';
}

export class CostedLineDto {
  @ApiProperty({ format: 'uuid' }) @IsUUID('4', { message: 'Enquiry line is required.' }) enquiry_line_id!: string;
  @ApiPropertyOptional({ format: 'uuid', description: 'Supplier offer line to price from; omitted = the LOWEST supplier quote for the line' })
  @IsOptional() @IsUUID() offer_line_id?: string;
  @ApiProperty({ enum: ['PERCENT', 'AMOUNT'], description: 'Margin on top of the supplier price: a percent, or a fixed amount per unit' })
  @IsIn(['PERCENT', 'AMOUNT'], { message: 'Margin type must be percent or amount.' }) margin_kind!: 'PERCENT' | 'AMOUNT';
  @ApiPropertyOptional({ example: 18, description: 'Required for PERCENT (0-1000)' })
  @ValidateIf((o) => o.margin_kind === 'PERCENT') @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 3 }, { message: 'Margin % is required.' }) @Min(0) @Max(1000) margin_percent?: number;
  @ApiPropertyOptional({ example: 25000, description: 'Required for AMOUNT: paise added per unit' })
  @ValidateIf((o) => o.margin_kind === 'AMOUNT') @Type(() => Number)
  @IsInt({ message: 'Margin amount is required.' }) @Min(0) @Max(100_000_000_000) margin_amount_paise?: number;
  @ApiPropertyOptional({ description: 'Required when the chosen supplier quote is not the lowest' })
  @IsOptional() @IsString() @MaxLength(1000) not_lowest_reason?: string;
  @ApiPropertyOptional({ enum: CONDITIONS, description: "Defaults to the enquiry line's desired condition, else NEW" })
  @IsOptional() @IsIn(CONDITIONS) product_condition?: string;
  @ApiPropertyOptional({ description: "Defaults to the enquiry line's requested quantity" })
  @IsOptional() @Type(() => Number) @IsNumber() @Min(0.0001) qty?: number;
  @ApiPropertyOptional({ maxLength: 300, description: 'Defaults to the Item Master standard name' })
  @IsOptional() @IsString() @MaxLength(300) description?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() warranty?: string;
}

export class CostedLinesDto {
  @ApiProperty({ type: [CostedLineDto] })
  @IsArray() @ArrayMinSize(1) @ArrayMaxSize(100) @ValidateNested({ each: true }) @Type(() => CostedLineDto) lines!: CostedLineDto[];
}

// ------------------------------------------------------------------ outputs
export class SourcingEnquiryRow {
  @ApiProperty({ format: 'uuid' }) id!: string;
  @ApiProperty() enquiry_number!: string;
  @ApiProperty() status!: string;
  @ApiProperty() created_at!: string;
  @ApiProperty({ format: 'uuid' }) customer_id!: string;
  @ApiProperty() customer_name!: string;
  @ApiPropertyOptional({ nullable: true, type: String }) customer_code!: string | null;
  @ApiPropertyOptional({ nullable: true, type: String }) sales_owner_name!: string | null;
  @ApiProperty() lines_count!: number;
  @ApiProperty({ description: 'Lines that are new parts not linked to the Item Master yet' }) new_parts!: number;
  @ApiPropertyOptional({ nullable: true, type: String, format: 'uuid' }) rfq_id!: string | null;
  @ApiPropertyOptional({ nullable: true, type: String }) rfq_number!: string | null;
  @ApiProperty() suppliers_invited!: number;
  @ApiProperty({ description: 'Suppliers whose quote is recorded' }) supplier_quotes!: number;
  @ApiProperty({ description: 'Enquiry lines with at least one usable supplier price' }) lines_with_price!: number;
  @ApiPropertyOptional({ nullable: true, type: String, format: 'uuid' }) quote_id!: string | null;
  @ApiPropertyOptional({ nullable: true, type: String }) quote_number!: string | null;
  @ApiPropertyOptional({ nullable: true, type: String }) latest_revision_status!: string | null;
  @ApiProperty({ enum: SOURCING_STAGES }) stage!: string;
  @ApiProperty({ description: 'Not quoted 2 days (48 h) after it was registered: Purchase is reminded daily' }) overdue!: boolean;
}

export class SourcingEnquiryPage {
  @ApiProperty({ type: [SourcingEnquiryRow] }) rows!: SourcingEnquiryRow[];
  @ApiProperty() total!: number;
  @ApiProperty() page!: number;
  @ApiProperty() page_size!: number;
  @ApiProperty({ type: 'object', additionalProperties: { type: 'number' }, description: 'Every stage, over search only' })
  counts_by_stage!: Record<string, number>;
}

export class SupplierOfferLine {
  @ApiProperty({ format: 'uuid' }) offer_line_id!: string;
  @ApiProperty({ format: 'uuid' }) offer_header_id!: string;
  @ApiProperty({ format: 'uuid' }) supplier_invite_id!: string;
  @ApiPropertyOptional({ nullable: true, type: String, format: 'uuid' }) supplier_id!: string | null;
  @ApiProperty() supplier_name!: string;
  @ApiProperty() currency_code!: string;
  @ApiPropertyOptional({ nullable: true, type: String }) supplier_quote_number!: string | null;
  @ApiPropertyOptional({ nullable: true, type: String }) validity_until!: string | null;
  @ApiPropertyOptional({ nullable: true, type: String }) offered_make!: string | null;
  @ApiPropertyOptional({ nullable: true, type: String }) offered_part_number!: string | null;
  @ApiProperty() product_condition!: string;
  @ApiProperty({ description: 'decimal string' }) offered_quantity!: string;
  @ApiProperty({ description: 'Supplier unit price (rupees, decimal string)' }) quoted_unit_price!: string;
  @ApiPropertyOptional({ nullable: true, type: Number }) delivery_days!: number | null;
  @ApiProperty() technical_status!: string;
  @ApiProperty({ description: 'Landed unit cost in paise (price less discount plus non-recoverable freight / tax, per unit)' }) unit_cost_paise!: string;
  @ApiProperty({ description: 'INR and not marked non-compliant' }) eligible!: boolean;
  @ApiPropertyOptional({ nullable: true, type: Number, description: '1 = lowest among eligible quotes for the line' }) price_rank!: number | null;
  @ApiProperty() is_lowest!: boolean;
}

export class SourcingLine {
  @ApiProperty({ format: 'uuid' }) id!: string;
  @ApiProperty() line_no!: number;
  @ApiProperty() product_description!: string;
  @ApiPropertyOptional({ nullable: true, type: String }) part_number!: string | null;
  @ApiPropertyOptional({ nullable: true, type: String }) manufacturer!: string | null;
  @ApiProperty({ description: 'decimal string' }) requested_qty!: string;
  @ApiProperty() uom!: string;
  @ApiPropertyOptional({ nullable: true, type: String }) desired_condition!: string | null;
  @ApiPropertyOptional({ nullable: true, type: String }) notes!: string | null;
  @ApiProperty({ description: 'A new part not linked to the Item Master yet' }) provisional!: boolean;
  @ApiProperty({ description: 'Sales typed a catalogue item (false = Purchase linked it, or not yet)' }) typed_by_sales!: boolean;
  @ApiPropertyOptional({ nullable: true, type: String, format: 'uuid' }) item_id!: string | null;
  @ApiPropertyOptional({ nullable: true, type: String }) item_code!: string | null;
  @ApiPropertyOptional({ nullable: true, type: String }) item_name!: string | null;
  @ApiPropertyOptional({ nullable: true, type: String }) item_status!: string | null;
  @ApiPropertyOptional({ nullable: true, type: String, format: 'uuid', description: 'On the supplier enquiry (RFQ) as this line' }) rfq_line_id!: string | null;
  @ApiProperty({ type: [SupplierOfferLine] }) offers!: SupplierOfferLine[];
  @ApiPropertyOptional({ nullable: true, type: String }) lowest_unit_cost_paise!: string | null;
}

export class SourcingInvite {
  @ApiProperty({ format: 'uuid' }) invite_id!: string;
  @ApiPropertyOptional({ nullable: true, type: String, format: 'uuid' }) supplier_id!: string | null;
  @ApiProperty() supplier_name!: string;
  @ApiPropertyOptional({ nullable: true, type: String }) supplier_code!: string | null;
  @ApiPropertyOptional({ nullable: true, type: String }) contact!: string | null;
  @ApiProperty() invited_at!: string;
  @ApiPropertyOptional({ nullable: true, type: String, format: 'uuid', description: 'Latest recorded quote from this supplier' }) offer_header_id!: string | null;
  @ApiPropertyOptional({ nullable: true, type: String }) supplier_quote_number!: string | null;
  @ApiPropertyOptional({ nullable: true, type: String }) offered_at!: string | null;
  @ApiProperty() lines_priced!: number;
  @ApiPropertyOptional({ type: QuoteRequestRow, nullable: true, description: '058: latest "Send to supplier" quotation request' })
  quote_request!: QuoteRequestRow | null;
}

export class SourcingRfq {
  @ApiProperty({ format: 'uuid' }) rfq_id!: string;
  @ApiProperty() rfq_number!: string;
  @ApiProperty() rfq_status!: string;
  @ApiPropertyOptional({ nullable: true, type: String }) sent_at!: string | null;
  @ApiProperty({ type: [SourcingInvite] }) invites!: SourcingInvite[];
}

export class QuoteLineCosting {
  @ApiProperty({ format: 'uuid' }) quote_line_id!: string;
  @ApiProperty() line_no!: number;
  @ApiProperty({ format: 'uuid' }) item_id!: string;
  @ApiProperty() description_snapshot!: string;
  @ApiProperty() qty!: string;
  @ApiProperty() unit_price_paise!: string;
  @ApiPropertyOptional({ nullable: true, type: String, format: 'uuid', description: 'null = priced by hand (no supplier quote)' }) enquiry_line_id!: string | null;
  @ApiPropertyOptional({ nullable: true, type: String }) supplier_name!: string | null;
  @ApiPropertyOptional({ nullable: true, type: String }) supplier_unit_cost_paise!: string | null;
  @ApiPropertyOptional({ nullable: true, type: Boolean }) is_lowest!: boolean | null;
  @ApiPropertyOptional({ nullable: true, type: String }) not_lowest_reason!: string | null;
  @ApiPropertyOptional({ nullable: true, type: String }) margin_kind!: string | null;
  @ApiPropertyOptional({ nullable: true, type: String }) margin_percent!: string | null;
  @ApiPropertyOptional({ nullable: true, type: String }) margin_amount_paise!: string | null;
}

export class SourcingQuote {
  @ApiProperty({ format: 'uuid' }) quote_id!: string;
  @ApiProperty() quote_number!: string;
  @ApiProperty({ format: 'uuid' }) latest_revision_id!: string;
  @ApiProperty() revision_no!: number;
  @ApiProperty() revision_status!: string;
  @ApiProperty({ type: [QuoteLineCosting], description: 'Lines of the latest revision with their cost record (Purchase only)' })
  lines!: QuoteLineCosting[];
}

export class SourcingDetail extends SourcingEnquiryRow {
  @ApiProperty() enquiry_channel!: string;
  @ApiProperty() enquiry_details!: string;
  @ApiProperty({ type: [SourcingLine] }) lines!: SourcingLine[];
  @ApiPropertyOptional({ type: SourcingRfq, nullable: true }) rfq!: SourcingRfq | null;
  @ApiProperty({ type: [SourcingQuote] }) quotes!: SourcingQuote[];
}

/** POST /sales-enquiries/:id/supplier-rfq: the detail + the quotation requests just logged (058). */
export class SourcingSendResult extends SourcingDetail {
  @ApiProperty({ type: [SupplierQuoteRequestResult] }) requests!: SupplierQuoteRequestResult[];
}

export class CostedLinesResult {
  @ApiProperty({ format: 'uuid' }) quote_id!: string;
  @ApiProperty({ format: 'uuid' }) revision_id!: string;
  @ApiProperty({ type: [QuoteLineCosting] }) lines!: QuoteLineCosting[];
}

export class SourcingPlanLine {
  @ApiProperty({ format: 'uuid' }) sales_order_line_id!: string;
  @ApiProperty() line_no!: number;
  @ApiProperty({ format: 'uuid' }) item_id!: string;
  @ApiProperty() description_snapshot!: string;
  @ApiProperty() accepted_qty!: string;
  @ApiPropertyOptional({ nullable: true, type: String, format: 'uuid' }) supplier_id!: string | null;
  @ApiPropertyOptional({ nullable: true, type: String }) supplier_name!: string | null;
  @ApiPropertyOptional({ nullable: true, type: String, description: 'Supplier landed unit cost (paise) the quote was priced from' }) supplier_unit_cost_paise!: string | null;
  @ApiPropertyOptional({ nullable: true, type: String, description: 'Supplier unit price (rupees decimal)' }) supplier_unit_price!: string | null;
  @ApiPropertyOptional({ nullable: true, type: Number, description: 'Rank of that quote today (1 = lowest)' }) price_rank!: number | null;
  @ApiPropertyOptional({ nullable: true, type: String }) supplier_quote_number!: string | null;
  @ApiPropertyOptional({ nullable: true, type: String }) offer_attachment_uri!: string | null;
}

export class SourcingPlan {
  @ApiProperty({ format: 'uuid' }) sales_order_id!: string;
  @ApiProperty({ description: 'The customer accepted the quotation (a supplier PO needs it)' }) customer_accepted!: boolean;
  @ApiProperty({ type: [SourcingPlanLine] }) lines!: SourcingPlanLine[];
}
