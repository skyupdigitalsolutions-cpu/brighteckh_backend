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
