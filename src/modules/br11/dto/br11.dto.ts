import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  ArrayMaxSize, ArrayMinSize, ArrayUnique, IsArray, IsBoolean, IsIn, IsInt, IsISO8601, IsNumber, IsOptional, IsString,
  IsUUID, Matches, Max, MaxLength, Min, ValidateBy, ValidateIf, ValidateNested,
} from 'class-validator';
import { IsNotBlank } from '../../../common/validation/is-not-blank';
import { NotFuture, NotPast } from '../../../common/validation/date-bounds';

/** Conditional required value (number / date): named isNotBlank so the validation factory keeps this wording when it is missing. */
function RequiredValue(message: string): PropertyDecorator {
  return ValidateBy({
    name: 'isNotBlank',
    validator: {
      validate: (v: unknown) => v !== undefined && v !== null && !(typeof v === 'string' && v.trim() === ''),
      defaultMessage: () => message,
    },
  });
}
/** A DB rule that depends on another field of the same request, with a plain-English message. */
function Rule(name: string, check: (v: unknown, o: Record<string, unknown>) => boolean, message: string): PropertyDecorator {
  return ValidateBy({
    name,
    validator: {
      validate: (v: unknown, a) => check(v, (a?.object ?? {}) as Record<string, unknown>),
      defaultMessage: () => message,
    },
  });
}

// NOTE: no DTO accepts a document number (SE/SQ/SO/SOUT/INV), a status, a tax
// figure or an order-line price. The DB assigns numbers, derives statuses from
// evidence and snapshots prices from the issued quote line; forbidNonWhitelisted
// rejects any attempt to send them.

const CONDITIONS = ['NEW', 'REFURBISHED', 'REPAIRED', 'OTHER'];

// ---------------------------------------------------------------- config (CLIENT-UNCONFIRMED)

export class SalesPolicyDto {
  @ApiPropertyOptional({ enum: ['ADVANCE', 'DISPATCH', 'DELIVERY', 'MILESTONE'], nullable: true,
    description: '11C-07 product invoice trigger. null = unconfigured = product invoicing BLOCKED. MILESTONE has no schedule model and stays blocked.' })
  @IsOptional() @ValidateIf((_, v) => v !== null) @IsIn(['ADVANCE', 'DISPATCH', 'DELIVERY', 'MILESTONE'])
  invoice_trigger?: string | null;
  @ApiPropertyOptional({ nullable: true, description: '11C-09 full payment before closure. null = unconfigured = closure BLOCKED.' })
  @IsOptional() @ValidateIf((_, v) => v !== null) @IsBoolean() requires_full_payment_for_closure?: boolean | null;
  @ApiPropertyOptional({ enum: ['NONE', 'PER_ORDER'], nullable: true,
    description: '11B-02 company advance policy (026). NONE = an order with no recorded payment terms needs no advance; terms recorded on an order still apply. null / PER_ORDER = terms must be recorded before reservation / sourcing.' })
  @IsOptional() @ValidateIf((_, v) => v !== null) @IsIn(['NONE', 'PER_ORDER'])
  advance_policy?: string | null;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(500) note?: string;
}

// ---------------------------------------------------------------- 11A enquiry

export class EnquiryLineDto {
  @ApiProperty() @IsNotBlank() @IsString() @MaxLength(500) product_description!: string;
  @ApiPropertyOptional({ description: 'Item Master id if already identified. Leave it out for a NEW PART: Purchase links it to the Item Master later.' })
  @IsOptional() @IsUUID() item_id?: string;
  @ApiPropertyOptional({ maxLength: 140, description: 'Part number as the customer gave it (new parts)' })
  @IsOptional() @IsString() @MaxLength(140) part_number?: string;
  @ApiPropertyOptional({ maxLength: 140, description: 'Make / manufacturer (new parts)' })
  @IsOptional() @IsString() @MaxLength(140) manufacturer?: string;
  @ApiProperty({ example: 5 }) @IsNumber() @Min(0.0001) requested_qty!: number;
  @ApiProperty({ example: 'NOS' }) @IsNotBlank({ message: 'Unit (UOM) is required.' }) @IsString() @MaxLength(16) uom!: string;
  @ApiPropertyOptional({ enum: CONDITIONS }) @IsOptional() @IsIn(CONDITIONS) desired_condition?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() notes?: string;
}

export class CreateEnquiryDto {
  @ApiProperty() @IsUUID() customer_id!: string;
  @ApiProperty({ enum: ['EMAIL', 'WHATSAPP', 'PHONE', 'WEBSITE', 'WALK_IN', 'REFERRAL', 'OTHER'] })
  @IsIn(['EMAIL', 'WHATSAPP', 'PHONE', 'WEBSITE', 'WALK_IN', 'REFERRAL', 'OTHER']) enquiry_channel!: string;
  @ApiProperty() @IsNotBlank() @IsString() enquiry_details!: string;
  @ApiPropertyOptional({ description: 'Email / chat export / call note (11A-02: retain source evidence)' })
  @IsOptional() @IsString() source_evidence_uri?: string;
  @ApiProperty({ type: [EnquiryLineDto] })
  @IsArray() @ArrayMinSize(1) @ArrayMaxSize(100) @ValidateNested({ each: true }) @Type(() => EnquiryLineDto)
  lines!: EnquiryLineDto[];
}

export class ReasonDto {
  @ApiProperty() @IsNotBlank() @IsString() @MaxLength(1000) reason!: string;
}

export class ListQueryDto {
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(20) status?: string;
  @ApiPropertyOptional() @IsOptional() @IsUUID() customer_id?: string;
}

// ---------------------------------------------------------------- 11A quotation (PURCHASE prices, SALES sends)

export class RevisionTermsDto {
  @ApiProperty({ example: '2026-12-15', description: 'Quote valid until (company-local date)' })
  @IsNotBlank({ message: 'Valid until is required.' }) @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: 'Valid until must be a date (YYYY-MM-DD).' })
  validity_until!: string;
  @ApiPropertyOptional({ description: 'Accepted payment terms text, e.g. "30 days credit" or "50% advance"' })
  @IsOptional() @IsString() payment_terms?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() delivery_terms?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() warranty_terms?: string;
  @ApiPropertyOptional({ description: 'Tax declaration text (11A-07); the tax invoice computes GST server-side' })
  @IsOptional() @IsString() tax_terms?: string;
  @ApiPropertyOptional({ enum: ['INR'] }) @IsOptional() @IsIn(['INR']) currency_code?: string;
}

export class CreateSalesQuoteDto extends RevisionTermsDto {
  @ApiProperty() @IsUUID() enquiry_id!: string;
}

export class CreateRevisionDto extends RevisionTermsDto {
  @ApiProperty({ description: 'Required for every revision after the first' }) @IsNotBlank() @IsString() revision_reason!: string;
}

export class QuoteLineDto {
  @ApiProperty({ description: 'Saleable product from the Item Master (APPROVED/ACTIVE required at issue, 11A-04)' })
  @IsUUID() item_id!: string;
  @ApiPropertyOptional({ description: 'Defaults to the Item Master standard name' }) @IsOptional() @IsString() @MaxLength(300) description?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(140) manufacturer?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(140) part_number?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() specification?: string;
  @ApiProperty({ enum: CONDITIONS }) @IsIn(CONDITIONS) product_condition!: string;
  @ApiPropertyOptional() @IsOptional() @IsString() warranty?: string;
  @ApiPropertyOptional({ description: '11A-10: clearly-labelled alternative offer, e.g. "Alt A"' })
  @IsOptional() @IsString() @MaxLength(80) alternative_label?: string;
  @ApiProperty({ example: 4 }) @IsNumber() @Min(0.0001) qty!: number;
  @ApiProperty({ description: 'Final customer unit price, pre-tax, integer paise (typed by Purchase)', example: 125000 })
  @IsInt() @Min(0) unit_price_paise!: number;
  @ApiPropertyOptional({ description: 'Optional list price (paise) to show a discount; >= unit price. No discount band is enforced (11A-05 pending).' })
  @IsOptional() @IsInt() @Min(0) list_unit_price_paise?: number;
}

export class QuoteDispatchDto {
  @ApiProperty({ enum: ['EMAIL', 'WHATSAPP', 'PDF_PRINT', 'OTHER'] }) @IsIn(['EMAIL', 'WHATSAPP', 'PDF_PRINT', 'OTHER']) channel!: string;
  @ApiProperty({ example: 'buyer@customer.example' }) @IsNotBlank() @IsString() recipient!: string;
  @ApiPropertyOptional() @IsOptional() @IsString() document_evidence_uri?: string;
}

export class QuoteResponseDto {
  @ApiProperty({ enum: ['ENQUIRY', 'NEGOTIATING', 'ACCEPTED', 'PART_ACCEPTED', 'REJECTED', 'NO_RESPONSE'] })
  @IsIn(['ENQUIRY', 'NEGOTIATING', 'ACCEPTED', 'PART_ACCEPTED', 'REJECTED', 'NO_RESPONSE']) response_kind!: string;
  @ApiPropertyOptional() @IsOptional() @IsString() notes?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() response_evidence_uri?: string;
}

// ---------------------------------------------------------------- 11B Sales Order

export class OrderLineDto {
  @ApiProperty() @IsUUID() quote_line_id!: string;
  @ApiProperty({ description: '<= quoted qty (11B-03: only accepted lines/quantities)', example: 4 })
  @IsNumber() @Min(0.0001) accepted_qty!: number;
}

export class CreateSalesOrderDto {
  @ApiProperty({ description: 'The ISSUED, current, unexpired quote revision the customer accepted' }) @IsUUID() quote_revision_id!: string;
  @ApiPropertyOptional({ example: 'PO-4471' }) @IsOptional() @IsString() @MaxLength(160) customer_order_reference?: string;
  @ApiProperty({ type: [OrderLineDto] })
  @IsArray() @ArrayMinSize(1) @ArrayMaxSize(200) @ValidateNested({ each: true }) @Type(() => OrderLineDto)
  lines!: OrderLineDto[];
}

export class OrderAuthorisationDto {
  @ApiProperty({ enum: ['CUSTOMER_PO', 'ORDER_CONFIRMATION', 'EMAIL_AUTHORISATION'] })
  @IsIn(['CUSTOMER_PO', 'ORDER_CONFIRMATION', 'EMAIL_AUTHORISATION']) source_kind!: string;
  @ApiPropertyOptional({ description: 'Required for CUSTOMER_PO (the PO number)' })
  @ValidateIf((o) => o.source_kind === 'CUSTOMER_PO' || (o.source_reference != null && String(o.source_reference).trim() !== ''))
  @IsNotBlank({ message: 'Customer PO number is required for a customer PO.' }) @IsString() @MaxLength(160) source_reference?: string;
  @ApiPropertyOptional({ description: 'Required for EMAIL_AUTHORISATION' })
  @ValidateIf((o) => o.source_kind === 'EMAIL_AUTHORISATION' || (o.customer_email_sender != null && String(o.customer_email_sender).trim() !== ''))
  @IsNotBlank({ message: 'Customer email sender is required for an email authorisation.' }) @IsString() @MaxLength(254)
  customer_email_sender?: string;
  @ApiProperty({ example: '2026-11-12T10:30:00+05:30' }) @IsISO8601() @NotFuture('Authorisation received at') received_at!: string;
  @ApiProperty() @IsNotBlank({ message: 'Evidence document is required.' }) @IsString() evidence_uri!: string;
}

export class PaymentTermsDto {
  @ApiProperty({ enum: ['NOT_REQUIRED', 'FIXED_AMOUNT', 'PERCENTAGE', 'FULL'],
    description: '11B-02 (NOT APPROVED as a policy): the terms THIS order was accepted on. No blanket advance.' })
  @IsIn(['NOT_REQUIRED', 'FIXED_AMOUNT', 'PERCENTAGE', 'FULL']) advance_kind!: string;
  // DB CHECKs: amount present <=> kind is not NOT_REQUIRED; percent present <=> kind is PERCENTAGE.
  @ApiPropertyOptional({ description: 'Advance amount the accepted terms require (integer paise). Required unless NOT_REQUIRED (then omit it).' })
  @ValidateIf((o) => o.advance_kind !== 'NOT_REQUIRED' || o.required_amount_paise != null)
  @Rule('advanceAmountNotAllowed', (_v, o) => o.advance_kind !== 'NOT_REQUIRED', 'Advance amount must be left empty when no advance is required.')
  @RequiredValue('Advance amount is required for these terms.') @IsInt() @Min(1)
  required_amount_paise?: number;
  @ApiPropertyOptional({ description: 'PERCENTAGE only (required then): the % stated in the terms (recorded, not used to compute)' })
  @ValidateIf((o) => o.advance_kind === 'PERCENTAGE' || o.required_percent != null)
  @Rule('advancePercentNotAllowed', (_v, o) => o.advance_kind === 'PERCENTAGE', 'Advance percent is only entered for percentage terms.')
  @RequiredValue('Advance percent is required for percentage terms.') @IsNumber() @Min(0.0001) @Max(100)
  required_percent?: number;
  @ApiProperty() @IsNotBlank({ message: 'Accepted terms evidence is required.' }) @IsString() accepted_terms_evidence_uri!: string;
}

export class VerifyOrderDto {
  @ApiProperty({ description: 'The PENDING authorisation evidence Purchase checked against the quote + customer' })
  @IsUUID() authorisation_event_id!: string;
  @ApiPropertyOptional({ type: () => PaymentTermsDto, description: 'Mandatory upfront (29 Dec 2026): REQUIRED when the company advance '
    + 'policy is not NONE and the order has no recorded terms yet (reservation / sourcing refuse without them, '
    + 'br11_assert_advance_cleared). Recorded in the same transaction as the verification.' })
  @IsOptional() @ValidateNested() @Type(() => PaymentTermsDto)
  payment_terms?: PaymentTermsDto;
}

export class ConfirmAdvanceDto {
  @ApiProperty({ description: 'BR-08 payment receipt (same customer) that satisfies the advance' }) @IsUUID() br08_receipt_id!: string;
  @ApiProperty() @IsNotBlank({ message: 'Finance confirmation reference is required.' }) @IsString()
  finance_confirmation_reference!: string;
}

// ---------------------------------------------------------------- 11B reservation

export class ReserveDto {
  @ApiProperty({ example: 4, description: 'Reserved against the real ledger (fdn_reserve). One outward line later ships this whole reservation.' })
  @IsNumber() @Min(0.0001) qty!: number;
}

// ---------------------------------------------------------------- 11C outward / delivery

export class OutwardLineDto {
  @ApiProperty({ description: 'A ledger-CONFIRMED BR-11 reservation (its whole quantity ships on this line)' })
  @IsUUID() reservation_request_id!: string;
}

export class CreateOutwardDto {
  @ApiProperty() @IsUUID() customer_id!: string;
  @ApiProperty({ enum: ['COURIER', 'CUSTOMER_PICKUP', 'OWN_TRANSPORT', 'OTHER'] })
  @IsIn(['COURIER', 'CUSTOMER_PICKUP', 'OWN_TRANSPORT', 'OTHER']) dispatch_mode!: string;
  @ApiPropertyOptional({ description: 'Required for OTHER (controlled Other, 11C-03)' })
  @ValidateIf((o) => o.dispatch_mode === 'OTHER' || (o.dispatch_mode_note != null && String(o.dispatch_mode_note).trim() !== ''))
  @IsNotBlank({ message: 'Dispatch mode note is required when the mode is Other.' }) @IsString() dispatch_mode_note?: string;
  @ApiProperty() @IsNotBlank() @IsString() @MaxLength(150) recipient_name!: string;
  @ApiProperty() @IsNotBlank() @IsString() destination_address!: string;
  @ApiPropertyOptional({ description: 'Required for COURIER' })
  @ValidateIf((o) => o.dispatch_mode === 'COURIER' || (o.carrier_name != null && String(o.carrier_name).trim() !== ''))
  @IsNotBlank({ message: 'Carrier name is required for a courier dispatch.' }) @IsString() @MaxLength(180) carrier_name?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(180) tracking_reference?: string;
  @ApiProperty({ type: [OutwardLineDto] })
  @IsArray() @ArrayMinSize(1) @ArrayMaxSize(200) @ValidateNested({ each: true }) @Type(() => OutwardLineDto)
  lines!: OutwardLineDto[];
}

export class PackingEvidenceDto {
  @ApiProperty({ enum: ['PHOTO', 'VIDEO', 'PACKING_LIST', 'SERIAL_LABEL', 'OTHER'] })
  @IsIn(['PHOTO', 'VIDEO', 'PACKING_LIST', 'SERIAL_LABEL', 'OTHER']) evidence_kind!: string;
  @ApiProperty() @IsNotBlank({ message: 'File is required.' }) @IsString() file_uri!: string;
  @ApiProperty() @IsNotBlank() @IsString() @MaxLength(255) file_name!: string;
}

export class PickDto {
  @ApiProperty({ description: 'Item / part / quantity verification performed (11C-02)' }) @IsNotBlank() @IsString() verification_note!: string;
  @ApiPropertyOptional({ type: [String], description: 'Required (one per unit) when the item is serial-tracked' })
  @IsOptional() @IsArray() @ArrayMaxSize(1000) @ArrayUnique() @IsString({ each: true }) serial_numbers?: string[];
  @ApiPropertyOptional({ description: 'Mandatory upfront (29 Dec 2026): a packing PHOTO of this line (an /api/uploads file). REQUIRED '
    + 'unless the line already has one: dispatch refuses a line without a packing photo (11C-02). Saved as PHOTO packing evidence '
    + 'in the same transaction as the pick.' })
  @IsOptional() @IsString() @MaxLength(1000) packing_photo_uri?: string;
  @ApiPropertyOptional({ description: 'File name of the packing photo (default "packing-photo").' })
  @IsOptional() @IsString() @MaxLength(255) packing_photo_name?: string;
}

export class DispatchOutwardDto {
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(180) tracking_reference?: string;
}

export class TrackingEventDto {
  @ApiProperty() @IsNotBlank() @IsString() status_note!: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(160) provider_event_ref?: string;
  @ApiProperty() @IsISO8601() @NotFuture('Tracking update time') occurred_at!: string;
}

export class DeliveryEvidenceDto {
  @ApiProperty({ enum: ['DELIVERED', 'FAILED', 'DAMAGED'] }) @IsIn(['DELIVERED', 'FAILED', 'DAMAGED']) delivery_status!: string;
  // DB CHECKs: DELIVERED needs qty > 0 + POD document + delivered at + received by; FAILED / DAMAGED need remarks and qty 0.
  @ApiPropertyOptional({ description: 'DELIVERED (required): quantity confirmed by the POD (> 0, <= shipped). FAILED / DAMAGED: omit or 0.' })
  @ValidateIf((o) => o.delivery_status === 'DELIVERED' || o.delivered_qty != null)
  @RequiredValue('Delivered quantity is required for a delivered POD.') @IsNumber()
  @Rule('deliveredQtyPositive', (v, o) => o.delivery_status !== 'DELIVERED' || Number(v) > 0, 'Delivered quantity must be more than zero.')
  @Rule('deliveredQtyZero', (v, o) => o.delivery_status === 'DELIVERED' || Number(v) === 0,
    'Delivered quantity must be 0 for a failed / damaged delivery.')
  delivered_qty?: number;
  @ApiPropertyOptional({ description: 'DELIVERED: required' })
  @ValidateIf((o) => o.delivery_status === 'DELIVERED' || (o.received_by_name != null && String(o.received_by_name).trim() !== ''))
  @IsNotBlank({ message: 'Received by is required for a delivered POD.' }) @IsString() @MaxLength(150) received_by_name?: string;
  @ApiPropertyOptional({ description: 'DELIVERED: required' })
  @ValidateIf((o) => o.delivery_status === 'DELIVERED' || o.delivered_at != null)
  @RequiredValue('Delivery date is required for a delivered POD.') @IsISO8601() @NotFuture('Delivery date') delivered_at?: string;
  @ApiPropertyOptional({ description: 'DELIVERED (required): line-specific POD / customer receipt (11C-04)' })
  @ValidateIf((o) => o.delivery_status === 'DELIVERED' || (o.pod_uri != null && String(o.pod_uri).trim() !== ''))
  @IsNotBlank({ message: 'POD document is required for a delivered POD.' }) @IsString() pod_uri?: string;
  @ApiPropertyOptional({ description: 'Required for FAILED / DAMAGED' })
  @ValidateIf((o) => o.delivery_status === 'FAILED' || o.delivery_status === 'DAMAGED' || (o.remarks != null && String(o.remarks).trim() !== ''))
  @IsNotBlank({ message: 'Remarks are required for a failed / damaged delivery.' }) @IsString() remarks?: string;
}

// ---------------------------------------------------------------- change requests + closure

export class ChangeRequestDto {
  @ApiPropertyOptional({ description: 'Omit for a whole-order change' }) @IsOptional() @IsUUID() sales_order_line_id?: string;
  @ApiProperty({ enum: ['PRICE', 'QTY', 'CANCELLATION', 'SUBSTITUTION', 'BACKORDER_REMOVAL', 'DELIVERY_DATE', 'OTHER'] })
  @IsIn(['PRICE', 'QTY', 'CANCELLATION', 'SUBSTITUTION', 'BACKORDER_REMOVAL', 'DELIVERY_DATE', 'OTHER']) change_kind!: string;
  @ApiProperty() @IsNotBlank() @IsString() reason!: string;
  @ApiPropertyOptional() @IsOptional() @IsString() customer_evidence_uri?: string;
  @ApiPropertyOptional({ description: 'SUBSTITUTION: engineer / technical suitability evidence (11B-09)' })
  @IsOptional() @IsString() technical_approval_evidence_uri?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() financial_impact_description?: string;
}

export class DecideChangeRequestDto {
  @ApiProperty({ enum: ['APPROVED', 'REJECTED'] }) @IsIn(['APPROVED', 'REJECTED']) decision!: string;
  @ApiPropertyOptional() @IsOptional() @IsString() decision_note?: string;
}

export class CloseOrderDto {
  @ApiProperty() @IsNotBlank() @IsString() closure_reason!: string;
}

/** POST /sales-order-lines/:id/short-close (migration 039): closes the undelivered remainder of a line. */
export class ShortCloseLineDto {
  @ApiProperty({ description: 'Why the rest will not be delivered (e.g. lost in transit, customer accepted the shortfall).' })
  @IsNotBlank() @IsString() reason!: string;
}
