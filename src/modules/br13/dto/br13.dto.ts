import { SortParam, type ListSort } from '../../../common/list-sort';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  ArrayMaxSize, ArrayMinSize, IsArray, IsIn, IsInt, IsISO8601, IsNumber, IsOptional, IsString, IsUUID, Length, Max, MaxLength, Min,
  ValidateBy, ValidateIf, ValidateNested,
} from 'class-validator';
import { IsNotBlank } from '../../../common/validation/is-not-blank';
import { NotFuture, NotPast } from '../../../common/validation/date-bounds';

// Values mirror the CHECK constraints of migration 032 (the DB is the authority; these give early 400s + OpenAPI enums).
export const SOURCE_LOCATIONS = ['MAIN_STORE', 'QUARANTINE', 'UNPOSTED', 'NOT_RECEIVED'];
export const REASON_CODES = ['WRONG_ITEM', 'EXCESS', 'SHORTAGE_CORRECTION', 'DAMAGED', 'FAILED_INSPECTION', 'WARRANTY_DEFECT', 'OTHER'];
export const CASE_STATUSES = ['REGISTERED', 'ON_HOLD', 'AUTHORISED', 'REJECTED', 'CANCELLED', 'CLOSED'];
export const DECISIONS = ['APPROVED', 'REJECTED', 'HOLD'];
export const EVIDENCE_KINDS = ['DEFECT_PHOTO', 'PACKING_PHOTO', 'SUPPLIER_TERMS', 'SUPPLIER_INVOICE', 'TEST_REPORT', 'CORRESPONDENCE', 'OTHER'];
export const OPINIONS = ['SUPPLIER_DEFECT', 'NO_FAULT_FOUND', 'HANDLING_DAMAGE', 'INCONCLUSIVE'];
export const DISPATCH_MODES = ['COURIER', 'SUPPLIER_PICKUP', 'OWN_TRANSPORT', 'OTHER'];
export const REMEDY_KINDS = ['REPLACEMENT', 'ALTERNATE_PRODUCT', 'SUPPLIER_REPAIR', 'VENDOR_CREDIT', 'SUPPLIER_REFUND', 'REJECTION', 'PARTIAL_SETTLEMENT'];
export const COMM_KINDS = ['CLAIM_NOTICE', 'OUTWARD_NOTICE', 'FOLLOW_UP', 'SUPPLIER_RESPONSE', 'SETTLEMENT', 'CLOSURE', 'OTHER'];
export const COMM_CHANNELS = ['EMAIL', 'WHATSAPP', 'PHONE', 'PORTAL', 'LETTER', 'OTHER'];
export const AP_STATUSES = ['REQUESTED', 'POSTED'];

const QTY = { example: 1, description: 'Quantity in the GRN line UoM (> 0)' };
const qty = () => (t: object, k: string) => { IsNumber({ maxDecimalPlaces: 4 })(t, k); Min(0.0001)(t, k); };
const qty0 = () => (t: object, k: string) => { IsOptional()(t, k); IsNumber({ maxDecimalPlaces: 4 })(t, k); Min(0)(t, k); };
/** Required text: "<Field> is required." when absent / blank (IsNotBlank); `message` overrides it for conditional rules. */
const text = (max: number, message?: string) => (t: object, k: string) => {
  IsNotBlank(message ? { message } : undefined)(t, k); IsString()(t, k); MaxLength(max)(t, k);
};
/** A value was sent (non-blank): validate its shape even when the field is optional for this case. */
const filled = (v: unknown) => v !== undefined && v !== null && !(typeof v === 'string' && v.trim() === '');
const optText = (max: number) => (t: object, k: string) => { IsOptional()(t, k); IsString()(t, k); MaxLength(max)(t, k); };

export class Br13PhotoDto {
  @ApiProperty({ example: '/api/uploads/<id>' }) @text(1000, 'Photo file is required.') file_uri!: string;
  @ApiPropertyOptional() @optText(255) file_name?: string;
}

export class SupplierReturnLineInputDto {
  @ApiProperty({ format: 'uuid', description: 'Line of the source GRN' }) @IsUUID() grn_line_id!: string;
  @ApiProperty({ enum: SOURCE_LOCATIONS, description: 'MAIN_STORE / QUARANTINE = posted stock; UNPOSTED = received but never stocked on a posted GRN line; NOT_RECEIVED = shortage correction (reason SHORTAGE_CORRECTION only)' })
  @IsIn(SOURCE_LOCATIONS) source_location!: string;
  @ApiProperty(QTY) @qty() qty!: number;
  @ApiProperty({ enum: REASON_CODES }) @IsIn(REASON_CODES) reason_code!: string;
  @ApiProperty({ example: 'Wrong part number supplied (ordered 6ES7, received 6EP1)' }) @text(2000) narrative!: string;
  @ApiPropertyOptional({ type: [Br13PhotoDto], description: 'Mandatory upfront (29 Dec 2026): REQUIRED (>= 1) for a physical line (every source '
    + 'location except NOT_RECEIVED). Authorisation refuses a physical line without a DEFECT_PHOTO; saved as DEFECT_PHOTO evidence in '
    + 'the same transaction as the registration.' })
  @ValidateIf((o) => o.source_location !== 'NOT_RECEIVED' || filled(o.defect_photos))
  @IsArray() @ArrayMinSize(1, { message: 'Add at least one defect photo for each line being sent back.' }) @ArrayMaxSize(20)
  @ValidateNested({ each: true }) @Type(() => Br13PhotoDto)
  defect_photos?: Br13PhotoDto[];
}

export class RegisterSupplierReturnDto {
  @ApiProperty({ format: 'uuid', description: 'Existing BR-06 purchase order' }) @IsUUID() po_id!: string;
  @ApiProperty({ format: 'uuid', description: 'The original GRN of that PO' }) @IsUUID() grn_id!: string;
  @ApiProperty({ description: 'Problem description (mandatory)' }) @text(4000) problem_description!: string;
  @ApiProperty({ type: [SupplierReturnLineInputDto] })
  @IsArray() @ArrayMinSize(1) @ArrayMaxSize(100) @ValidateNested({ each: true }) @Type(() => SupplierReturnLineInputDto)
  lines!: SupplierReturnLineInputDto[];
}

export class ListSupplierReturnsQueryDto {
  @ApiPropertyOptional({ type: 'integer', minimum: 1, default: 1 }) @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(100000) page?: number;
  @ApiPropertyOptional({ type: 'integer', minimum: 1, maximum: 100, default: 25 }) @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(100) page_size?: number;
  @ApiPropertyOptional({ enum: CASE_STATUSES }) @IsOptional() @IsIn(CASE_STATUSES) status?: string;
  @ApiPropertyOptional({ format: 'uuid' }) @IsOptional() @IsUUID() po_id?: string;
  @ApiPropertyOptional({ description: 'Case no., PO no., GRN no., supplier name' }) @optText(100) search?: string;

  @SortParam() sort?: ListSort;
}

export class SupplierReturnDecisionDto {
  @ApiProperty({ enum: DECISIONS }) @IsIn(DECISIONS) decision!: string;
  @ApiProperty() @text(2000) reason!: string;
}

export class Br13ReasonDto {
  @ApiProperty() @text(2000) reason!: string;
}

export class SupplierReturnEvidenceDto {
  @ApiProperty({ enum: EVIDENCE_KINDS, description: 'DEFECT_PHOTO needs case_line_id; PACKING_PHOTO needs outward_line_id (Purchase, DRAFT outward)' })
  @IsIn(EVIDENCE_KINDS) evidence_kind!: string;
  @ApiProperty({ example: '/api/uploads/…' }) @text(1000) file_uri!: string;
  @ApiPropertyOptional() @optText(255) file_name?: string;
  /** Mandatory for DEFECT_PHOTO -- same rule as the DB. */
  @ApiPropertyOptional({ format: 'uuid', description: 'Case line (lines[].id); required for DEFECT_PHOTO' })
  @ValidateIf((o) => o.evidence_kind === 'DEFECT_PHOTO' || filled(o.case_line_id))
  @IsNotBlank({ message: 'Case line is required for a defect photo.' }) @IsUUID() case_line_id?: string;
  /** Mandatory for PACKING_PHOTO -- same rule as the DB. */
  @ApiPropertyOptional({ format: 'uuid', description: 'Outward line (outwards[].lines[].id); required for PACKING_PHOTO' })
  @ValidateIf((o) => o.evidence_kind === 'PACKING_PHOTO' || filled(o.outward_line_id))
  @IsNotBlank({ message: 'Outward line is required for a packing photo.' }) @IsUUID() outward_line_id?: string;
}

export class EngineerOpinionDto {
  @ApiProperty({ enum: OPINIONS }) @IsIn(OPINIONS) opinion!: string;
  @ApiProperty() @text(4000) notes!: string;
}

export class FormalClaimDto {
  @ApiPropertyOptional({ description: 'Supplier-side claim / RMA reference, if issued' }) @optText(120) claim_reference?: string;
  @ApiProperty({ description: 'The claim letter / email sent to the supplier' }) @text(1000) claim_evidence_uri!: string;
}

export class OutwardLineInputDto {
  @ApiProperty({ format: 'uuid', description: 'BR-06 return line (lines[].return_line_id)' }) @IsUUID() return_line_id!: string;
  @ApiProperty(QTY) @qty() qty!: number;
}

export class CreateSupplierOutwardDto {
  @ApiProperty({ enum: DISPATCH_MODES }) @IsIn(DISPATCH_MODES) dispatch_mode!: string;
  @ApiPropertyOptional() @optText(120) carrier?: string;
  @ApiPropertyOptional({ description: 'AWB / LR; required for COURIER by handover' }) @optText(120) tracking_reference?: string;
  @ApiProperty({ type: [OutwardLineInputDto] })
  @IsArray() @ArrayMinSize(1) @ArrayMaxSize(100) @ValidateNested({ each: true }) @Type(() => OutwardLineInputDto)
  lines!: OutwardLineInputDto[];
}

export class PackOutwardLineDto {
  @ApiProperty({ description: 'Must equal the returned item code' }) @text(120) part_number!: string;
  @ApiPropertyOptional({ description: 'Serial(s) packed, when the part is serialised' }) @optText(200) serial?: string;
  @ApiProperty({ ...QTY, description: 'Must equal the outward line quantity' }) @qty() qty!: number;
  @ApiPropertyOptional({ description: 'Mandatory upfront (29 Dec 2026): a PACKING_PHOTO of this line (an /api/uploads file). REQUIRED unless '
    + 'the line already has one: handover refuses a line without a packing photo. Saved in the same transaction as the pack.' })
  @optText(1000) packing_photo_uri?: string;
  @ApiPropertyOptional() @optText(255) packing_photo_name?: string;
}

export class HandoverOutwardDto {
  @ApiProperty({ description: 'Who physically collected the goods (courier / supplier person / driver)' }) @text(200) collected_by_name!: string;
  @ApiProperty({ description: 'Custody evidence (signed handover / courier receipt)' }) @text(1000) handover_evidence_uri!: string;
  @ApiPropertyOptional() @optText(120) tracking_reference?: string;
}

export class SupplierAckDto {
  @ApiPropertyOptional({ example: 1 }) @qty0() accepted_qty?: number;
  @ApiPropertyOptional({ example: 0 }) @qty0() rejected_qty?: number;
  @ApiPropertyOptional({ example: 0, description: '> 0 opens a dispute (dispute_note required)' }) @qty0() disputed_qty?: number;
  @ApiProperty({ example: '2026-11-30', format: 'date' }) @IsISO8601({ strict: true }) @NotFuture('Acknowledged on') acknowledged_on!: string;
  @ApiPropertyOptional() @optText(120) supplier_reference?: string;
  @ApiProperty() @text(1000) evidence_uri!: string;
  /** Mandatory when disputed_qty > 0 -- same rule as the DB. */
  @ApiPropertyOptional({ description: 'Required when disputed_qty > 0' })
  @ValidateIf((o) => Number(o.disputed_qty) > 0 || filled(o.dispute_note))
  @text(2000, 'Dispute note is required when a quantity is disputed.') dispute_note?: string;
}

export class RaiseDisputeDto {
  @ApiProperty() @text(2000) description!: string;
}

export class ResolveDisputeDto {
  @ApiProperty() @text(2000) resolution!: string;
}

/** Remedies that carry money -- same rule as the DB (VENDOR_CREDIT / SUPPLIER_REFUND > 0, PARTIAL_SETTLEMENT >= 0). */
const AMOUNT_KINDS = ['VENDOR_CREDIT', 'SUPPLIER_REFUND', 'PARTIAL_SETTLEMENT'];

export class RemedyDto {
  @ApiProperty({ enum: REMEDY_KINDS }) @IsIn(REMEDY_KINDS) remedy_kind!: string;
  @ApiProperty(QTY) @qty() qty!: number;
  @ApiPropertyOptional({ example: 118000, description: 'Integer paise: required (> 0) for VENDOR_CREDIT / SUPPLIER_REFUND, required (>= 0) for PARTIAL_SETTLEMENT, ignored otherwise' })
  @ValidateIf((o) => AMOUNT_KINDS.includes(o.remedy_kind) || filled(o.amount_paise))
  @IsInt() @Min(0)
  @ValidateBy({
    name: 'amountPositiveForCredit',
    validator: {
      validate: (v: unknown, a) => !['VENDOR_CREDIT', 'SUPPLIER_REFUND'].includes((a?.object as RemedyDto).remedy_kind) || Number(v) > 0,
      defaultMessage: () => 'Amount must be more than zero for a vendor credit or supplier refund.',
    },
  })
  amount_paise?: number;
  @ApiProperty() @text(2000) reason!: string;
}

export class ReplacementGrnDto {
  @ApiProperty({ ...QTY, description: '<= replacement-type remedy qty on the line - replacements already received' }) @qty() qty!: number;
  @ApiPropertyOptional({ description: 'Delivery note / vehicle / AWB' }) @optText(1000) notes?: string;
}

export class SupplierInvoiceDto {
  @ApiProperty({ format: 'uuid' }) @IsUUID() po_id!: string;
  @ApiProperty() @text(80) supplier_invoice_number!: string;
  @ApiProperty({ example: '2026-11-20', format: 'date' }) @IsISO8601({ strict: true }) @NotFuture('Supplier invoice date') invoice_date!: string;
  @ApiProperty({ example: 'INR', description: 'Must equal the PO currency' }) @IsNotBlank() @IsString() @Length(3, 3) currency_code!: string;
  @ApiProperty({ example: 500000, description: 'Integer paise' }) @IsInt() @Min(1) taxable_paise!: number;
  @ApiProperty({ example: 90000, description: 'Integer paise' }) @IsInt() @Min(0) tax_paise!: number;
  @ApiPropertyOptional({ example: 590000, description: 'Integer paise actually paid to the supplier (<= total)' }) @IsOptional() @IsInt() @Min(0) paid_paise?: number;
  @ApiProperty({ description: 'The supplier invoice document' }) @text(1000, 'Supplier invoice document is required (upload it first).') document_uri!: string;
}

export class ListSupplierInvoicesQueryDto {
  @ApiPropertyOptional({ format: 'uuid' }) @IsOptional() @IsUUID() po_id?: string;

  @SortParam() sort?: ListSort;
}

export class ApRequestDto {
  @ApiProperty({ format: 'uuid', description: 'Original supplier invoice of this PO (GET /supplier-invoices?po_id=)' }) @IsUUID() supplier_invoice_ref_id!: string;
  @ApiProperty({ example: 118000, description: 'Integer paise' }) @IsInt() @Min(1) amount_paise!: number;
}

export class ListApRequestsQueryDto {
  @ApiPropertyOptional({ enum: AP_STATUSES }) @IsOptional() @IsIn(AP_STATUSES) status?: string;
  @ApiPropertyOptional({ format: 'uuid' }) @IsOptional() @IsUUID() case_id?: string;

  @SortParam() sort?: ListSort;
}

export class ApPostingDto {
  @ApiProperty({ description: 'Posted AP document reference (vendor credit note no. / AP voucher)' }) @text(120) external_ap_document_ref!: string;
  @ApiPropertyOptional({ description: 'Posted bank / UTR reference: REQUIRED for a SUPPLIER_REFUND (correspondence is not payment)' }) @optText(120) bank_reference?: string;
  @ApiProperty({ example: '2026-11-30', format: 'date' }) @IsISO8601({ strict: true }) @NotFuture('Posted on') posted_on!: string;
}

export class SupplierCommunicationDto {
  @ApiProperty({ enum: COMM_KINDS }) @IsIn(COMM_KINDS) comm_kind!: string;
  @ApiProperty({ enum: COMM_CHANNELS }) @IsIn(COMM_CHANNELS) channel!: string;
  @ApiProperty() @text(4000) summary!: string;
  @ApiPropertyOptional() @optText(1000) evidence_uri?: string;
  @ApiPropertyOptional({ format: 'date-time', description: 'Default now' }) @IsOptional() @IsISO8601() @NotFuture('Sent at') sent_at?: string;
}

export class CloseSupplierReturnDto {
  @ApiProperty() @text(2000) reason!: string;
  @ApiProperty({ description: 'Purchase reviewer evidence (closure review note / checklist)' }) @text(1000) review_evidence_uri!: string;
}
