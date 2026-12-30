import { SortParam, type ListSort } from '../../../common/list-sort';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  ArrayMaxSize, ArrayMinSize, IsArray, IsIn, IsInt, IsISO8601, IsNumber, IsOptional, IsString, IsUUID, Max, MaxLength, Min,
  ValidateIf, ValidateNested,
} from 'class-validator';
import { IsNotBlank } from '../../../common/validation/is-not-blank';
import { NotFuture, NotPast } from '../../../common/validation/date-bounds';

// Values mirror the CHECK constraints of migration 029 (the DB is the authority; these give early 400s + OpenAPI enums).
export const CASE_TYPES = ['CUSTOMER_RETURN', 'WRONG_SUPPLY', 'DAMAGED_DELIVERY', 'DEFECTIVE', 'DELIVERY_REFUSAL', 'OTHER'];
export const CHANNELS = ['EMAIL', 'WHATSAPP', 'PHONE', 'WEB', 'WALK_IN', 'OTHER'];
export const CASE_STATUSES = ['REGISTERED', 'ON_HOLD', 'AUTHORISED', 'REJECTED', 'CANCELLED', 'CLOSED'];
export const DECISIONS = ['APPROVED', 'REJECTED', 'HOLD'];
export const CONDITIONS = ['SEALED', 'GOOD', 'DAMAGED', 'INCOMPLETE', 'UNKNOWN'];
export const EVIDENCE_KINDS = ['CUSTOMER_PHOTO', 'RECEIPT_PHOTO', 'PART_LABEL', 'DELIVERY_POD', 'INVOICE', 'TEST_REPORT', 'OTHER'];
export const INSPECTION_OUTCOMES = ['NO_FAULT', 'RETURNABLE', 'REFURBISH', 'REPAIR_REQUIRED', 'CUSTOMER_DAMAGE', 'UNFIT'];
export const DISPOSITIONS = ['RESTOCK', 'QUARANTINE', 'REFURBISH', 'REPLACE', 'CREDIT', 'REFUND', 'REJECT', 'REPAIR_INWARD'];
export const COMM_KINDS = ['ACKNOWLEDGEMENT', 'RETURN_INSTRUCTIONS', 'REJECTION', 'OUTCOME', 'REFUND_STATUS', 'REPLACEMENT_TRACKING', 'CLOSURE', 'OTHER'];
export const COMM_CHANNELS = ['EMAIL', 'WHATSAPP', 'PHONE', 'WEB', 'OTHER'];
export const DISPATCH_MODES = ['COURIER', 'CUSTOMER_PICKUP', 'OWN_TRANSPORT', 'OTHER'];

/** A value was sent (non-blank): validate its shape even when the field is optional for this case. */
const filled = (v: unknown) => v !== undefined && v !== null && !(typeof v === 'string' && v.trim() === '');

const QTY = { example: 1, description: 'Quantity in the sales-order line UoM (> 0)' };

export class ReturnLineInputDto {
  @ApiProperty({ format: 'uuid', description: 'Line of the ORIGINAL BR-11 sales order' }) @IsUUID() sales_order_line_id!: string;
  @ApiProperty(QTY) @IsNumber({ maxDecimalPlaces: 4 }) @Min(0.0001) qty!: number;
  @ApiProperty({ example: 'Bulged can on arrival' }) @IsNotBlank() @IsString() @MaxLength(1000) reason!: string;
  @ApiPropertyOptional({ description: 'Serial / batch the customer quotes' }) @IsOptional() @IsString() @MaxLength(200) serial?: string;
}

export class RegisterReturnDto {
  @ApiProperty({ format: 'uuid', description: 'Must equal the original sales order customer' }) @IsUUID() customer_id!: string;
  @ApiProperty({ format: 'uuid' }) @IsUUID() sales_order_id!: string;
  @ApiProperty({ enum: CASE_TYPES }) @IsIn(CASE_TYPES) case_type!: string;
  @ApiProperty({ enum: CHANNELS }) @IsIn(CHANNELS) source_channel!: string;
  @ApiPropertyOptional({ description: 'Request evidence (email / chat export)' }) @IsOptional() @IsString() @MaxLength(1000) source_evidence_uri?: string;
  @ApiProperty() @IsNotBlank() @IsString() @MaxLength(4000) complaint_summary!: string;
  @ApiProperty({ type: [ReturnLineInputDto] })
  @IsArray() @ArrayMinSize(1) @ArrayMaxSize(100) @ValidateNested({ each: true }) @Type(() => ReturnLineInputDto)
  lines!: ReturnLineInputDto[];
}

export class ListReturnCasesQueryDto {
  @ApiPropertyOptional({ type: 'integer', minimum: 1, default: 1 }) @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(100000) page?: number;
  @ApiPropertyOptional({ type: 'integer', minimum: 1, maximum: 100, default: 25 }) @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(100) page_size?: number;
  @ApiPropertyOptional({ enum: CASE_STATUSES }) @IsOptional() @IsIn(CASE_STATUSES) status?: string;
  @ApiPropertyOptional({ maxLength: 100, description: 'RMA no., sales order no., customer name / code' })
  @IsOptional() @IsString() @MaxLength(100) search?: string;

  @SortParam() sort?: ListSort;
}

export class ReasonDto {
  @ApiProperty() @IsNotBlank() @IsString() @MaxLength(2000) reason!: string;
}

export class CaseDecisionDto extends ReasonDto {
  @ApiProperty({ enum: DECISIONS }) @IsIn(DECISIONS) decision!: string;
}

export class ApproveRejectDto extends ReasonDto {
  @ApiProperty({ enum: ['APPROVED', 'REJECTED'] }) @IsIn(['APPROVED', 'REJECTED']) decision!: string;
}

export class CustodyExceptionDto {
  @ApiProperty({ format: 'uuid', description: 'Company that physically receives the goods (not the selling company)' })
  @IsUUID() receiving_company_id!: string;
  @ApiProperty() @IsNotBlank() @IsString() @MaxLength(1000) custody_evidence_uri!: string;
}

export class ReceiptPhotoDto {
  @ApiProperty({ example: '/api/uploads/<id>' }) @IsNotBlank({ message: 'Photo file is required.' }) @IsString() @MaxLength(1000) file_uri!: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(255) file_name?: string;
}

export class ReceiptLineInputDto {
  @ApiProperty({ format: 'uuid', description: 'Line of THIS RMA' }) @IsUUID() return_line_id!: string;
  @ApiProperty({ type: [ReceiptPhotoDto], description: 'Mandatory upfront (29 Dec 2026): at least one condition photo of the goods on this line. '
    + 'Verification refuses a line without one (12B-03); saved as RECEIPT_PHOTO evidence in the same transaction as the receipt.' })
  @IsArray() @ArrayMinSize(1, { message: 'Add at least one condition photo for each received line.' }) @ArrayMaxSize(20)
  @ValidateNested({ each: true }) @Type(() => ReceiptPhotoDto)
  photos!: ReceiptPhotoDto[];
  @ApiProperty(QTY) @IsNumber({ maxDecimalPlaces: 4 }) @Min(0.0001) qty!: number;
  @ApiProperty({ enum: CONDITIONS }) @IsIn(CONDITIONS) condition!: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(200) serial?: string;
  @ApiPropertyOptional({ type: [String] }) @IsOptional() @IsArray() @ArrayMaxSize(50) @IsString({ each: true }) accessories?: string[];
  @ApiPropertyOptional({ description: 'Identity / quantity / accessory discrepancy against the original outward' })
  @IsOptional() @IsString() @MaxLength(2000) discrepancy?: string;
}

export class RecordReceiptDto {
  @ApiPropertyOptional({ format: 'uuid', description: 'Omitted = the selling company. Another company needs an APPROVED custody exception.' })
  @IsOptional() @IsUUID() receiving_company_id?: string;
  @ApiPropertyOptional({ format: 'uuid' }) @IsOptional() @IsUUID() custody_exception_id?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(1000) source_document_uri?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(2000) notes?: string;
  @ApiProperty({ type: [ReceiptLineInputDto] })
  @IsArray() @ArrayMinSize(1) @ArrayMaxSize(100) @ValidateNested({ each: true }) @Type(() => ReceiptLineInputDto)
  lines!: ReceiptLineInputDto[];
}

export class EvidenceDto {
  @ApiProperty({ enum: EVIDENCE_KINDS }) @IsIn(EVIDENCE_KINDS) evidence_kind!: string;
  @ApiProperty({ example: '/api/uploads/<id>' }) @IsNotBlank() @IsString() @MaxLength(1000) file_uri!: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(255) file_name?: string;
  /** Mandatory for RECEIPT_PHOTO -- same rule as the DB (receipt photos belong to a receipt line). */
  @ApiPropertyOptional({ format: 'uuid', description: 'Required for RECEIPT_PHOTO (the receipt line it shows)' })
  @ValidateIf((o) => o.evidence_kind === 'RECEIPT_PHOTO' || filled(o.receipt_line_id))
  @IsNotBlank({ message: 'Receipt line is required for a receipt photo.' }) @IsUUID() receipt_line_id?: string;
}

export class InspectionDto {
  @ApiProperty({ enum: INSPECTION_OUTCOMES }) @IsIn(INSPECTION_OUTCOMES) outcome!: string;
  @ApiProperty() @IsNotBlank() @IsString() @MaxLength(4000) observed_fault!: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(1000) evidence_uri?: string;
}

export class DispositionDto {
  @ApiProperty({ enum: DISPOSITIONS }) @IsIn(DISPOSITIONS) disposition!: string;
  @ApiProperty(QTY) @IsNumber({ maxDecimalPlaces: 4 }) @Min(0.0001) qty!: number;
  @ApiProperty() @IsNotBlank() @IsString() @MaxLength(2000) reason!: string;
  @ApiPropertyOptional({ format: 'uuid', description: 'REPLACE: the approved ADVANCE replacement request this unit settles' })
  @IsOptional() @IsUUID() replacement_request_id?: string;
  /** Mandatory for REJECT -- same rule as the DB. */
  @ApiPropertyOptional({ description: 'REJECT (required): how the goods go back to the customer (DC / courier ref)' })
  @ValidateIf((o) => o.disposition === 'REJECT' || filled(o.return_to_customer_ref))
  @IsNotBlank({ message: 'Return-to-customer reference is required to reject the goods back to the customer.' })
  @IsString() @MaxLength(300) return_to_customer_ref?: string;
}

export class AdvanceReplacementDto {
  @ApiProperty(QTY) @IsNumber({ maxDecimalPlaces: 4 }) @Min(0.0001) qty!: number;
  @ApiProperty() @IsNotBlank() @IsString() @MaxLength(2000) explanation!: string;
  @ApiProperty() @IsNotBlank() @IsString() @MaxLength(1000) customer_consent_uri!: string;
  @ApiProperty({ description: 'Commercial cover / risk reference (e.g. deposit, PO)' }) @IsNotBlank() @IsString() @MaxLength(300) commercial_risk_reference!: string;
}

export class IssueCreditNoteDto {
  @ApiPropertyOptional({ description: 'Credit-note reason text (default "Sales return <RMA>")' })
  @IsOptional() @IsString() @MaxLength(500) reason?: string;
}

export class LinkRepairJobDto {
  @ApiProperty({ format: 'uuid', description: 'A NEW BR-02 job created by the normal inward for this customer after the return was received' })
  @IsUUID() service_job_id!: string;
}

export class ReturnCommunicationDto {
  @ApiProperty({ enum: COMM_KINDS }) @IsIn(COMM_KINDS) kind!: string;
  @ApiProperty({ enum: COMM_CHANNELS }) @IsIn(COMM_CHANNELS) channel!: string;
  @ApiProperty() @IsNotBlank() @IsString() @MaxLength(300) recipient!: string;
  @ApiProperty() @IsNotBlank() @IsString() @MaxLength(4000) summary!: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(1000) evidence_uri?: string;
}

// ---------------------------------------------------------------- BR-11 adapter (replacement outwards)
export class CreateReplacementOutwardDto {
  @ApiProperty({ format: 'uuid' }) @IsUUID() replacement_request_id!: string;
  @ApiProperty({ enum: DISPATCH_MODES }) @IsIn(DISPATCH_MODES) dispatch_mode!: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(300) dispatch_mode_note?: string;
  @ApiProperty() @IsNotBlank() @IsString() @MaxLength(150) recipient_name!: string;
  @ApiProperty() @IsNotBlank() @IsString() @MaxLength(1000) destination_address!: string;
  /** Mandatory for COURIER -- same rule as the DB. */
  @ApiPropertyOptional({ description: 'Required for COURIER' })
  @ValidateIf((o) => o.dispatch_mode === 'COURIER' || filled(o.carrier_name))
  @IsNotBlank({ message: 'Carrier name is required for a courier dispatch.' }) @IsString() @MaxLength(180) carrier_name?: string;
}

export class DispatchReplacementDto {
  @ApiProperty() @IsNotBlank() @IsString() @MaxLength(1000) packing_photo_uri!: string;
  @ApiProperty() @IsNotBlank() @IsString() @MaxLength(1000) custody_handover_evidence_uri!: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(180) tracking_reference?: string;
}

export class ReplacementDeliveryDto {
  @ApiProperty({ format: 'date-time' }) @IsISO8601() @NotFuture('Delivered at') delivered_at!: string;
  @ApiProperty() @IsNotBlank() @IsString() @MaxLength(150) received_by_name!: string;
  @ApiProperty() @IsNotBlank() @IsString() @MaxLength(1000) pod_uri!: string;
}

// ---------------------------------------------------------------- BR-08 adapter (customer refund)
export class CustomerRefundDto {
  @ApiProperty({ format: 'uuid', description: 'Must equal the credit-note customer' }) @IsUUID() customer_id!: string;
  @ApiProperty({ example: 147500, description: 'Integer paise; Σ refunds <= credit-note total' }) @IsInt() @Min(1) amount_paise!: number;
  @ApiProperty({ example: 'NEFT' }) @IsNotBlank() @IsString() @MaxLength(30) payment_mode!: string;
  @ApiProperty({ description: 'Bank / UTR reference of the money actually paid out' }) @IsNotBlank() @IsString() @MaxLength(120) payment_reference!: string;
  @ApiProperty({ example: '2026-11-30', format: 'date' }) @IsISO8601({ strict: true }) @NotFuture('Refund date') refunded_on!: string;
}
