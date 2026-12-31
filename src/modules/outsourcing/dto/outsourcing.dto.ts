import { SortParam, type ListSort } from '../../../common/list-sort';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import { ArrayMaxSize, IsArray, IsBoolean, IsEmail, IsIn, IsInt, IsOptional, IsString, IsUUID, Matches, Max, MaxLength, Min, ValidateIf } from 'class-validator';
import { IsIndianMobile } from '../../../common/validation/indian-mobile';
import { IsNotBlank } from '../../../common/validation/is-not-blank';
import { PageQueryDto } from '../../purchase-desk/dto/purchase-desk.dto';
import { NotFuture, NotPast } from '../../../common/validation/date-bounds';

export const OUTSOURCE_STATUSES = ['PLANNED', 'SENT', 'IN_PROGRESS', 'RECEIVED_BACK', 'CANCELLED'];
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const csv = () => Transform(({ value }) => {
  if (value === undefined || value === null) return undefined;
  return (Array.isArray(value) ? value : [value]).flatMap((v) => String(v).split(',')).map((s) => s.trim()).filter(Boolean);
});
const bool = () => Transform(({ value }) => (value === 'true' || value === true ? true : value === 'false' || value === false ? false : value));

// ------------------------------------------------------------------ inputs
export class CreateOutsourcingDto {
  @ApiPropertyOptional({ format: 'uuid', description: 'External engineer (053): the send-out goes to their linked vendor' })
  @IsOptional() @IsUUID('4', { message: 'External engineer is not valid.' }) external_engineer_id?: string;
  @ApiPropertyOptional({ format: 'uuid', description: "External vendor: an ACTIVE supplier marked as a service subcontractor. Required unless external_engineer_id is given (then it defaults to, and must equal, that engineer's vendor)." })
  @ValidateIf((o) => !o.external_engineer_id)
  @IsNotBlank({ message: 'External vendor is required.' }) @IsUUID('4', { message: 'External vendor is required.' }) vendor_id?: string;
  @ApiProperty({ maxLength: 1000, example: 'In-house workload exceeded: two engineers on leave this week' })
  @IsNotBlank({ message: 'Reason is required.' }) @IsString() @MaxLength(1000) reason!: string;
  @ApiProperty({ example: '2027-01-10', description: 'Expected return date (YYYY-MM-DD), today or later' })
  @IsNotBlank({ message: 'Expected return date is required.' }) @Matches(DATE_RE, { message: 'Expected return date must be a date (YYYY-MM-DD).' })
  @NotPast('Expected return date') expected_return_date!: string;
  @ApiProperty({ type: 'integer', minimum: 0, description: 'Agreed external cost in paise (pre-tax)' })
  @Type(() => Number) @IsInt({ message: 'Agreed external cost is required.' }) @Min(0) @Max(100_000_000_000) agreed_cost_paise!: number;
}

export class ShipOutsourcingDto {
  @ApiProperty({ maxLength: 120, example: 'Own vehicle / courier name' })
  @IsNotBlank({ message: 'Carrier is required.' }) @IsString() @MaxLength(120) carrier_name!: string;
  @ApiPropertyOptional({ maxLength: 120, description: 'Vehicle no. / AWB / LR' })
  @IsOptional() @IsString() @MaxLength(120) carrier_reference?: string;
}

export class OutsourcingProgressDto {
  @ApiPropertyOptional({ maxLength: 1000, description: 'What the vendor said (e.g. diagnosed, parts on order)' })
  @IsOptional() @IsString() @MaxLength(1000) note?: string;
}

export class ReceiveOutsourcingDto {
  @ApiProperty({ maxLength: 1000, example: 'Received repaired, vendor test report attached to the vendor DC' })
  @IsNotBlank({ message: 'Condition on receipt is required.' }) @IsString() @MaxLength(1000) condition!: string;
  @ApiPropertyOptional({ maxLength: 120, description: "Vendor's return challan / reference" })
  @IsOptional() @IsString() @MaxLength(120) vendor_return_reference?: string;
}

export class VendorInvoiceDto {
  @ApiProperty({ maxLength: 60 }) @IsNotBlank({ message: 'Vendor invoice number is required.' }) @IsString() @MaxLength(60) invoice_number!: string;
  @ApiProperty({ example: '2027-01-12' })
  @IsNotBlank({ message: 'Vendor invoice date is required.' }) @Matches(DATE_RE, { message: 'Vendor invoice date must be a date (YYYY-MM-DD).' })
  @NotFuture('Vendor invoice date') invoice_date!: string;
  @ApiProperty({ type: 'integer', minimum: 0, description: 'Invoice amount in paise (pre-tax): becomes the external cost of the job' })
  @Type(() => Number) @IsInt({ message: 'Vendor invoice amount is required.' }) @Min(0) @Max(100_000_000_000) amount_paise!: number;
}

export class CancelOutsourcingDto {
  @ApiProperty({ maxLength: 1000 }) @IsNotBlank({ message: 'Reason is required.' }) @IsString() @MaxLength(1000) reason!: string;
}

export class OutsourcingListQueryDto extends PageQueryDto {
  @ApiPropertyOptional({ type: String, description: `csv of ${OUTSOURCE_STATUSES.join(', ')}` })
  @IsOptional() @csv() @IsArray() @ArrayMaxSize(5) @IsIn(OUTSOURCE_STATUSES, { each: true }) status?: string[];
  @ApiPropertyOptional({ description: 'true = at the vendor past the expected return date' })
  @IsOptional() @bool() @IsBoolean() overdue?: boolean;
  @ApiPropertyOptional({ format: 'uuid' }) @IsOptional() @IsUUID() vendor_id?: string;
  @ApiPropertyOptional({ format: 'uuid' }) @IsOptional() @IsUUID() job_id?: string;

  @SortParam() sort?: ListSort;
}

// ------------------------------------------------------------------ responses
export class OutsourcingRow {
  @ApiProperty({ format: 'uuid' }) id!: string;
  @ApiProperty({ format: 'uuid' }) job_id!: string;
  @ApiProperty() job_number!: string;
  @ApiProperty() job_status!: string;
  @ApiPropertyOptional({ nullable: true, type: String }) customer_name!: string | null;
  @ApiPropertyOptional({ nullable: true, type: String }) assembly_name!: string | null;
  @ApiPropertyOptional({ nullable: true, type: String }) serial_number!: string | null;
  @ApiProperty({ format: 'uuid' }) vendor_id!: string;
  @ApiProperty() vendor_name!: string;
  @ApiPropertyOptional({ nullable: true, type: String, format: 'uuid', description: 'External engineer the job was assigned to (053)' })
  external_engineer_id!: string | null;
  @ApiPropertyOptional({ nullable: true, type: String }) external_engineer_name!: string | null;
  @ApiPropertyOptional({ nullable: true, type: String }) vendor_code!: string | null;
  @ApiProperty() reason!: string;
  @ApiProperty({ example: '2027-01-10' }) expected_return_date!: string;
  @ApiProperty({ enum: OUTSOURCE_STATUSES }) status!: string;
  @ApiProperty({ description: 'At the vendor (sent / in progress) and past the expected return date' }) overdue!: boolean;
  @ApiPropertyOptional({ nullable: true, type: String }) challan_number!: string | null;
  @ApiPropertyOptional({ nullable: true, type: String }) challan_date!: string | null;
  @ApiPropertyOptional({ nullable: true, type: String }) carrier_name!: string | null;
  @ApiPropertyOptional({ nullable: true, type: String }) carrier_reference!: string | null;
  @ApiProperty() created_at!: string;
  @ApiPropertyOptional({ nullable: true, type: String }) created_by_name!: string | null;
  @ApiPropertyOptional({ nullable: true, type: String }) dispatched_at!: string | null;
  @ApiPropertyOptional({ nullable: true, type: String }) dispatched_by_name!: string | null;
  @ApiPropertyOptional({ nullable: true, type: String }) in_progress_at!: string | null;
  @ApiPropertyOptional({ nullable: true, type: String }) progress_note!: string | null;
  @ApiPropertyOptional({ nullable: true, type: String }) received_at!: string | null;
  @ApiPropertyOptional({ nullable: true, type: String }) received_by_name!: string | null;
  @ApiPropertyOptional({ nullable: true, type: String }) received_condition!: string | null;
  @ApiPropertyOptional({ nullable: true, type: String }) vendor_return_reference!: string | null;
  @ApiPropertyOptional({ nullable: true, type: String }) vendor_invoice_number!: string | null;
  @ApiPropertyOptional({ nullable: true, type: String }) vendor_invoice_date!: string | null;
  @ApiPropertyOptional({ nullable: true, type: String }) cancelled_at!: string | null;
  @ApiPropertyOptional({ nullable: true, type: String }) cancel_reason!: string | null;
  @ApiPropertyOptional({ nullable: true, type: String, description: 'Paise (PURCHASE only; null for MANAGEMENT)' }) agreed_cost_paise!: string | null;
  @ApiPropertyOptional({ nullable: true, type: String, description: 'Paise (PURCHASE only)' }) vendor_invoice_amount_paise!: string | null;
  @ApiPropertyOptional({ nullable: true, type: String, description: 'Paise: vendor invoice amount when recorded, else the agreed cost, once shipped (PURCHASE only)' })
  external_cost_paise!: string | null;
}

export class OutsourcingCounts {
  @ApiProperty() PLANNED!: number;
  @ApiProperty() SENT!: number;
  @ApiProperty() IN_PROGRESS!: number;
  @ApiProperty() RECEIVED_BACK!: number;
  @ApiProperty() CANCELLED!: number;
  @ApiProperty({ description: 'At the vendor past the expected return date' }) OVERDUE!: number;
}

export class OutsourcingPage {
  @ApiProperty({ type: [OutsourcingRow] }) rows!: OutsourcingRow[];
  @ApiProperty() total!: number;
  @ApiProperty() page!: number;
  @ApiProperty() page_size!: number;
  @ApiProperty({ type: OutsourcingCounts, description: 'Over company + search only' }) counts_by_status!: OutsourcingCounts;
  @ApiProperty({ description: 'false = the caller sees no money (MANAGEMENT)' }) money_visible!: boolean;
}

export class OutsourcingDetail extends OutsourcingRow {
  @ApiPropertyOptional({ nullable: true, type: Object }) consignor_snapshot!: Record<string, unknown> | null;
  @ApiPropertyOptional({ nullable: true, type: Object }) consignee_snapshot!: Record<string, unknown> | null;
  @ApiPropertyOptional({ nullable: true, type: [Object] }) lines_snapshot!: Record<string, unknown>[] | null;
  @ApiPropertyOptional({ nullable: true, type: String }) fiscal_year!: string | null;
}

export class JobOutsourcingState {
  @ApiProperty({ type: [OutsourcingRow], description: 'Newest first' }) rows!: OutsourcingRow[];
  @ApiPropertyOptional({ nullable: true, type: String, description: 'Why a new send-out cannot be planned now (null = it can)' })
  outsource_blocker!: string | null;
  @ApiProperty() money_visible!: boolean;
  @ApiProperty({ description: "The job's current customer authorisation is AUTHORISED (the UI shows \"Send to external vendor\" only then)" })
  authorised!: boolean;
}

export class JobCostSummary {
  @ApiProperty({ format: 'uuid' }) job_id!: string;
  @ApiProperty() job_number!: string;
  @ApiPropertyOptional({ nullable: true, type: String, description: 'Current authorised amount before tax (paise)' }) authorised_value_paise!: string | null;
  @ApiPropertyOptional({ nullable: true, type: String, description: 'Live invoice lines before tax (paise)' }) invoiced_taxable_paise!: string | null;
  @ApiProperty({ description: 'Quantity x unit price on released job POs (paise)' }) supplier_po_cost_paise!: string;
  @ApiProperty({ description: 'External vendor cost (paise): vendor invoice amount, else the agreed cost, per shipped send-out' })
  external_vendor_cost_paise!: string;
  @ApiProperty({ description: 'supplier PO cost + external vendor cost (paise)' }) total_cost_paise!: string;
  @ApiPropertyOptional({ nullable: true, type: String, description: 'Invoiced (else authorised) value - total cost (paise); null when neither exists' })
  provisional_margin_paise!: string | null;
  @ApiProperty({ enum: ['INVOICED', 'AUTHORISED', 'NONE'] }) margin_basis!: string;
  @ApiProperty() formula!: string;
}

// ------------------------------------------------------------------ external engineers (053)
export class CreateExternalEngineerDto {
  @ApiProperty({ maxLength: 160 }) @IsNotBlank({ message: 'Name is required.' }) @IsString() @MaxLength(160) full_name!: string;
  @ApiProperty({ example: '9876543210' }) @IsNotBlank({ message: 'Mobile is required.' }) @IsIndianMobile() mobile!: string;
  @ApiPropertyOptional({ maxLength: 254 }) @IsOptional() @IsEmail({}, { message: 'Email: enter a valid email address.' }) @MaxLength(254) email?: string;
  @ApiProperty({ format: 'uuid', description: 'Linked vendor: an ACTIVE supplier marked as a service subcontractor' })
  @IsNotBlank({ message: 'Linked vendor is required.' }) @IsUUID('4', { message: 'Linked vendor is required.' }) vendor_id!: string;
  @ApiPropertyOptional({ maxLength: 1000, description: 'Skills / equipment they handle' }) @IsOptional() @IsString() @MaxLength(1000) skills?: string;
}

export class UpdateExternalEngineerDto {
  @ApiPropertyOptional({ maxLength: 160 }) @IsOptional() @IsNotBlank({ message: 'Name is required.' }) @IsString() @MaxLength(160) full_name?: string;
  @ApiPropertyOptional() @IsOptional() @IsNotBlank({ message: 'Mobile is required.' }) @IsIndianMobile() mobile?: string;
  @ApiPropertyOptional({ nullable: true }) @IsOptional() @IsEmail({}, { message: 'Email: enter a valid email address.' }) @MaxLength(254) email?: string;
  @ApiPropertyOptional({ format: 'uuid' }) @IsOptional() @IsUUID('4', { message: 'Linked vendor is not valid.' }) vendor_id?: string;
  @ApiPropertyOptional({ nullable: true }) @IsOptional() @IsString() @MaxLength(1000) skills?: string;
  @ApiPropertyOptional() @IsOptional() @IsBoolean() is_active?: boolean;
}

export class ExternalEngineerListQueryDto extends PageQueryDto {
  @ApiPropertyOptional({ description: 'true = active only, false = inactive only; omitted = both' })
  @IsOptional() @bool() @IsBoolean() active?: boolean;
  @ApiPropertyOptional({ format: 'uuid' }) @IsOptional() @IsUUID() vendor_id?: string;

  @SortParam() sort?: ListSort;
}

export class ExternalEngineerRow {
  @ApiProperty({ format: 'uuid' }) id!: string;
  @ApiProperty() engineer_code!: string;
  @ApiProperty() full_name!: string;
  @ApiProperty() mobile!: string;
  @ApiPropertyOptional({ nullable: true, type: String }) email!: string | null;
  @ApiProperty({ format: 'uuid' }) vendor_id!: string;
  @ApiProperty() vendor_name!: string;
  @ApiPropertyOptional({ nullable: true, type: String }) vendor_code!: string | null;
  @ApiProperty({ description: 'The vendor is still an active service subcontractor (else the engineer cannot be assigned)' }) vendor_ok!: boolean;
  @ApiPropertyOptional({ nullable: true, type: String }) skills!: string | null;
  @ApiProperty() is_active!: boolean;
  @ApiProperty({ description: 'Send-outs to this engineer still at the vendor (planned / sent / in progress)' }) open_jobs!: number;
  @ApiProperty() created_at!: string;
  @ApiPropertyOptional({ nullable: true, type: String }) created_by_name!: string | null;
  @ApiPropertyOptional({ nullable: true, type: String }) updated_at!: string | null;
}

export class ExternalEngineerPage {
  @ApiProperty({ type: [ExternalEngineerRow] }) rows!: ExternalEngineerRow[];
  @ApiProperty() total!: number;
  @ApiProperty() page!: number;
  @ApiProperty() page_size!: number;
}

// ------------------------------------------------------------------ external engineer work entered by Purchase (062)
export const EXTERNAL_WORK_KINDS = ['INSPECTION', 'MATERIAL_NEED', 'REPAIR_RESULT', 'PHOTO'] as const;
export const INSPECTION_OUTCOMES = ['REPAIR_REQUIRED', 'NO_FAULT_FOUND', 'NOT_REPAIRABLE', 'EXTERNAL_REPAIR_REQUIRED', 'FURTHER_INSPECTION_REQUIRED'];
const isKind = (k: string) => (o: { entry_kind?: string }) => o.entry_kind === k;

export class CreateExternalWorkDto {
  @ApiProperty({ enum: EXTERNAL_WORK_KINDS })
  @IsNotBlank({ message: 'Entry type is required.' }) @IsIn([...EXTERNAL_WORK_KINDS], { message: 'Entry type is not valid.' }) entry_kind!: string;

  @ApiPropertyOptional({ maxLength: 4000, description: 'INSPECTION: findings · MATERIAL_NEED: part description · REPAIR_RESULT: work performed · PHOTO: caption (optional)' })
  @ValidateIf((o) => o.entry_kind !== 'PHOTO')
  @IsNotBlank({ message: 'Details are required.' }) @IsString() @MaxLength(4000) description?: string;

  @ApiPropertyOptional({ enum: INSPECTION_OUTCOMES, description: 'INSPECTION only (the BR-03 outcomes)' })
  @ValidateIf(isKind('INSPECTION'))
  @IsNotBlank({ message: 'Inspection outcome is required.' }) @IsIn(INSPECTION_OUTCOMES, { message: 'Inspection outcome is not valid.' })
  inspection_outcome?: string;

  @ApiPropertyOptional({ maxLength: 2000, description: 'REPAIR_RESULT only' })
  @IsOptional() @IsString() @MaxLength(2000) root_cause?: string;
  @ApiPropertyOptional({ maxLength: 2000, description: 'REPAIR_RESULT only' })
  @IsOptional() @IsString() @MaxLength(2000) parts_replaced_summary?: string;

  @ApiPropertyOptional({ format: 'uuid', description: 'MATERIAL_NEED only: the Item Master item, when the part is catalogued' })
  @IsOptional() @IsUUID('4', { message: 'Item is not valid.' }) item_id?: string;
  @ApiPropertyOptional({ example: 2, description: 'MATERIAL_NEED only' })
  @ValidateIf(isKind('MATERIAL_NEED'))
  @Type(() => Number) @Min(0.0001, { message: 'Quantity must be more than 0.' }) quantity?: number;
  @ApiPropertyOptional({ example: 'NOS', maxLength: 18, description: 'MATERIAL_NEED only' })
  @ValidateIf(isKind('MATERIAL_NEED'))
  @IsNotBlank({ message: 'UoM is required.' }) @IsString() @MaxLength(18) uom?: string;

  @ApiPropertyOptional({ example: '/api/uploads/00000000-0000-4000-8000-000000000000', description: 'PHOTO only: POST /uploads first' })
  @ValidateIf(isKind('PHOTO'))
  @IsNotBlank({ message: 'Photo is required.' }) @Matches(/^\/api\/uploads\/[0-9a-f-]{36}$/, { message: 'Upload the photo first.' }) file_uri?: string;
  @ApiPropertyOptional({ maxLength: 255, description: 'PHOTO only' })
  @ValidateIf(isKind('PHOTO'))
  @IsNotBlank({ message: 'File name is required.' }) @IsString() @MaxLength(255) file_name?: string;
  @ApiPropertyOptional({ enum: ['PHOTO', 'VIDEO'], description: 'PHOTO only (default PHOTO)' })
  @IsOptional() @IsIn(['PHOTO', 'VIDEO']) media_type?: string;
}

export class ExternalWorkEntry {
  @ApiProperty({ format: 'uuid' }) id!: string;
  @ApiProperty({ format: 'uuid' }) outsourcing_id!: string;
  @ApiProperty({ format: 'uuid' }) job_id!: string;
  @ApiProperty({ format: 'uuid' }) external_engineer_id!: string;
  @ApiProperty() external_engineer_name!: string;
  @ApiProperty() external_engineer_code!: string;
  @ApiProperty({ enum: EXTERNAL_WORK_KINDS }) entry_kind!: string;
  @ApiProperty({ nullable: true, type: String }) description!: string | null;
  @ApiProperty({ nullable: true, type: String }) inspection_outcome!: string | null;
  @ApiProperty({ nullable: true, type: String }) root_cause!: string | null;
  @ApiProperty({ nullable: true, type: String }) parts_replaced_summary!: string | null;
  @ApiProperty({ nullable: true, type: String, format: 'uuid' }) item_id!: string | null;
  @ApiProperty({ nullable: true, type: String }) item_code!: string | null;
  @ApiProperty({ nullable: true, type: String }) item_name!: string | null;
  @ApiProperty({ nullable: true, type: String, description: 'decimal string' }) quantity!: string | null;
  @ApiProperty({ nullable: true, type: String }) uom!: string | null;
  @ApiProperty({ nullable: true, type: String }) file_uri!: string | null;
  @ApiProperty({ nullable: true, type: String }) file_name!: string | null;
  @ApiProperty({ nullable: true, type: String, enum: ['PHOTO', 'VIDEO'] }) media_type!: string | null;
  @ApiProperty({ format: 'uuid' }) recorded_by_id!: string;
  @ApiProperty({ nullable: true, type: String, description: 'the Purchase user who entered it' }) recorded_by_name!: string | null;
  @ApiProperty({ format: 'date-time' }) recorded_at!: string;
}

export class ExternalWorkList {
  @ApiProperty({ format: 'uuid' }) outsourcing_id!: string;
  @ApiProperty({ nullable: true, type: String, format: 'uuid' }) external_engineer_id!: string | null;
  @ApiProperty({ nullable: true, type: String }) external_engineer_name!: string | null;
  @ApiProperty({ description: 'false = no named external engineer, or the send-out / job is closed: nothing can be added' }) can_record!: boolean;
  @ApiProperty({ nullable: true, type: String, description: 'why entries cannot be added (plain sentence)' }) record_blocker!: string | null;
  @ApiProperty({ type: [ExternalWorkEntry], description: 'oldest first' }) entries!: ExternalWorkEntry[];
}

// ------------------------------------------------------------------ Management: work done by internal vs external engineers (062)
export class EngineerWorkQueryDto {
  @ApiPropertyOptional({ example: '2026-12-01', description: 'From (YYYY-MM-DD, company timezone, inclusive). Default: first day of this month.' })
  @IsOptional() @Matches(DATE_RE, { message: 'From must be a date (YYYY-MM-DD).' }) from?: string;
  @ApiPropertyOptional({ example: '2026-12-31', description: 'To (YYYY-MM-DD, inclusive). Default: today.' })
  @IsOptional() @Matches(DATE_RE, { message: 'To must be a date (YYYY-MM-DD).' }) to?: string;
}

export class EngineerWorkRow {
  @ApiProperty({ enum: ['INTERNAL', 'EXTERNAL'] }) kind!: string;
  @ApiProperty({ nullable: true, type: String, format: 'uuid', description: 'employee id (INTERNAL) / external engineer id (EXTERNAL); null = vendor send-out with no named engineer' })
  engineer_id!: string | null;
  @ApiProperty({ nullable: true, type: String }) engineer_code!: string | null;
  @ApiProperty() engineer_name!: string;
  @ApiProperty({ nullable: true, type: String, description: 'EXTERNAL: their vendor' }) vendor_name!: string | null;
  @ApiProperty({ description: 'false = inactive / suspended now (still counted for the period)' }) is_active!: boolean;
  @ApiProperty({ type: 'integer' }) completed_jobs!: number;
}

export class EngineerWorkJob {
  @ApiProperty({ format: 'uuid' }) job_id!: string;
  @ApiProperty() job_number!: string;
  @ApiProperty({ nullable: true, type: String }) customer_name!: string | null;
  @ApiProperty({ enum: ['INTERNAL', 'EXTERNAL'] }) kind!: string;
  @ApiProperty({ nullable: true, type: String, format: 'uuid' }) engineer_id!: string | null;
  @ApiProperty() engineer_name!: string;
  @ApiProperty({ format: 'date-time', description: 'INTERNAL: first technical handoff · EXTERNAL: received back from the external engineer' })
  completed_at!: string;
}

export class EngineerWorkTotals {
  @ApiProperty({ type: 'integer' }) internal!: number;
  @ApiProperty({ type: 'integer' }) external!: number;
  @ApiProperty({ type: 'integer' }) all!: number;
}

export class EngineerWorkSummary {
  @ApiProperty({ example: '2026-12-01' }) from!: string;
  @ApiProperty({ example: '2026-12-31' }) to!: string;
  @ApiProperty() basis!: string;
  @ApiProperty({ type: EngineerWorkTotals }) totals!: EngineerWorkTotals;
  @ApiProperty({ type: [EngineerWorkRow], description: 'INTERNAL first, then EXTERNAL; most completed first; active engineers with 0 included' })
  rows!: EngineerWorkRow[];
  @ApiProperty({ type: [EngineerWorkJob], description: 'the completed jobs behind the counts, newest first (max 500)' }) jobs!: EngineerWorkJob[];
  @ApiProperty({ description: 'true = more than 500 jobs; the counts are complete, the list is not' }) jobs_truncated!: boolean;
}
