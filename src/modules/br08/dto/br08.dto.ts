import { SortParam, type ListSort } from '../../../common/list-sort';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  ArrayMaxSize, ArrayMinSize, ArrayUnique, IsArray, IsIn, IsInt, IsISO8601, IsOptional, IsString, IsUUID,
  Matches, Max, MaxLength, Min, MinLength, ValidateIf, ValidateNested,
} from 'class-validator';
import { IsNotBlank } from '../../../common/validation/is-not-blank';
import { NotFuture, NotPast } from '../../../common/validation/date-bounds';

// NOTE: no DTO accepts a document number, tax type/regime, tax amount, invoice
// date, due date or price. The DB computes all of them; forbidNonWhitelisted
// rejects any attempt to send them.

export class CreateDispatchBatchDto {
  @ApiProperty() @IsUUID() customer_id!: string;
  @ApiProperty({ example: 'Blue Dart' }) @IsNotBlank() @IsString() @MaxLength(120) carrier_name!: string;
  @ApiPropertyOptional({ description: 'AWB / LR / vehicle number (can also be given at dispatch)' })
  @IsOptional() @IsString() @MaxLength(120) carrier_reference?: string;
  @ApiProperty() @IsNotBlank() @IsString() destination_address!: string;
  @ApiProperty({ type: [String], description: 'Jobs with a BR-07 dispatch release, all of this customer' })
  @IsArray() @ArrayMinSize(1) @ArrayMaxSize(200) @ArrayUnique() @IsUUID('all', { each: true }) job_ids!: string[];
}

export class DispatchBatchDto {
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(120) carrier_reference?: string;
}

export class ProofOfDeliveryDto {
  @ApiProperty() @IsNotBlank() @IsString() @MaxLength(150) received_by_name!: string;
  @ApiProperty({ example: '2026-11-07T15:20:00+05:30' }) @IsISO8601() @NotFuture('Delivery received at') received_at!: string;
  @ApiPropertyOptional() @IsOptional() @IsString() pod_document_uri?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() remarks?: string;
}

/** 028: TAX_INVOICE (customer GSTIN required) or CASH_BILL (non-GST, customer WITHOUT a GSTIN). */
export const BILL_KINDS = ['TAX_INVOICE', 'CASH_BILL'];
const BILL_KIND_DOC = 'Preview: omitted = picked from the customer GSTIN (none -> CASH_BILL). Issue: omitted = TAX_INVOICE (a cash bill is '
  + 'always explicit). CASH_BILL = non-GST bill on the CB/<PREFIX>/<seq>/<YY-YY> series, refused for a customer that has a GSTIN.';

export class InvoiceRequestDto {
  @ApiProperty({ type: [String], description: 'Dispatched jobs of ONE customer; each job on at most one live invoice' })
  @IsArray() @ArrayMinSize(1) @ArrayMaxSize(200) @ArrayUnique() @IsUUID('all', { each: true }) job_ids!: string[];
  @ApiPropertyOptional({ description: "Payment terms for THIS invoice (days). Defaults to the customer's credit_days." })
  @IsOptional() @IsInt() @Min(0) @Max(3650) credit_days?: number;
  @ApiPropertyOptional({ enum: BILL_KINDS, description: BILL_KIND_DOC })
  @IsOptional() @IsIn(BILL_KINDS) bill_kind?: string;
}

export class AllocationLineDto {
  @ApiProperty() @IsUUID() invoice_id!: string;
  @ApiProperty({ description: 'Integer paise', example: 50000 }) @IsInt() @Min(1) amount_paise!: number;
}

export class RecordPaymentDto {
  @ApiProperty() @IsUUID() customer_id!: string;
  @ApiProperty({ description: 'Integer paise received', example: 106200 }) @IsInt() @Min(1) amount_paise!: number;
  @ApiProperty({ example: '2026-11-05' }) @Matches(/^\d{4}-\d{2}-\d{2}$/) @NotFuture('Payment received date') received_on!: string;
  @ApiProperty({ example: 'NEFT' }) @IsNotBlank() @IsString() @MaxLength(30) payment_mode!: string;
  @ApiPropertyOptional({ example: 'UTR123456' }) @IsOptional() @IsString() @MaxLength(120) payment_reference?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() remarks?: string;
  @ApiPropertyOptional({ type: [AllocationLineDto], description: 'Allocate now (optional; can allocate later)' })
  @IsOptional() @IsArray() @ArrayMaxSize(200) @ValidateNested({ each: true }) @Type(() => AllocationLineDto)
  allocations?: AllocationLineDto[];
}

export class AllocatePaymentDto extends AllocationLineDto {}

export class CreditNoteDto {
  @ApiProperty({ enum: ['WARRANTY_FAILURE', 'INVOICE_CORRECTION'] })
  @IsIn(['WARRANTY_FAILURE', 'INVOICE_CORRECTION']) reason_code!: string;
  @ApiProperty() @IsNotBlank() @IsString() reason!: string;
  @ApiPropertyOptional({ description: 'WARRANTY_FAILURE: the job on this invoice that failed (3 months from its POD date)' })
  /** Mandatory for WARRANTY_FAILURE (DB CHECK on br08_credit_notes); validated as a uuid whenever it is sent. */
  @ValidateIf((o) => o.reason_code === 'WARRANTY_FAILURE' || o.failed_job_id != null)
  @IsNotBlank({ message: 'Failed job is required for a warranty-failure credit note.' }) @IsUUID() failed_job_id?: string;
  @ApiPropertyOptional({ description: 'BR-09 hook: the NEW warranty-return Job (BR-02 repeat link to the failed job)' })
  @IsOptional() @IsUUID() warranty_return_job_id?: string;
}

export class WaiverDto {
  @ApiProperty() @IsNotBlank() @IsString() reason!: string;
}

export class ListInvoicesQueryDto {
  @ApiPropertyOptional({ enum: ['ISSUED', 'PARTIALLY_PAID', 'PAID', 'CANCELLED'] })
  @IsOptional() @IsIn(['ISSUED', 'PARTIALLY_PAID', 'PAID', 'CANCELLED']) status?: string;
  @ApiPropertyOptional() @IsOptional() @IsUUID() customer_id?: string;

  @SortParam() sort?: ListSort;
}

/** Company invoicing profile. Prefix/state/GSTIN freeze once documents exist (DB trigger). */
export class EntityProfileDto {
  @ApiPropertyOptional({ example: 'BIAPL' }) @IsOptional() @Matches(/^[A-Z0-9]{1,12}$/) doc_prefix?: string;
  @ApiPropertyOptional({ example: '29' }) @IsOptional() @Matches(/^[0-9]{2}$/) state_code?: string;
  @ApiPropertyOptional({ example: '29ABCDE1234F1Z5' })
  @IsOptional() @Matches(/^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/) gstin?: string;
  @ApiPropertyOptional() @IsOptional() @IsNotBlank({ message: 'Registered address cannot be blank. Leave it out to keep the current one.' }) @IsString() registered_address?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(150) bank_account_name?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(120) bank_name?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(40) bank_account_no?: string;
  @ApiPropertyOptional({ example: 'HDFC0001234' }) @IsOptional() @Matches(/^[A-Z]{4}0[A-Z0-9]{6}$/) bank_ifsc?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(120) bank_branch?: string;
}

// ---------------------------------------------------------------- PRODUCT_SALES (BR-11 Sales Order source)
export class SalesInvoiceLineDto {
  @ApiProperty() @IsUUID() sales_order_line_id!: string;
  @ApiProperty({ description: 'Quantity to bill on this invoice (<= invoiceable under the configured trigger)', example: 2 })
  @Type(() => Number) @Min(0.0001) quantity!: number;
}

export class SalesInvoiceRequestDto {
  @ApiProperty() @IsUUID() sales_order_id!: string;
  @ApiPropertyOptional({ type: [SalesInvoiceLineDto], description: 'Omit = every line\'s remaining invoiceable quantity. Prices/tax are never accepted.' })
  @IsOptional() @IsArray() @ArrayMinSize(1) @ArrayMaxSize(200) @ValidateNested({ each: true }) @Type(() => SalesInvoiceLineDto)
  lines?: SalesInvoiceLineDto[];
  @ApiPropertyOptional({ description: "Payment terms for THIS invoice (days). Defaults to the customer's credit_days." })
  @IsOptional() @IsInt() @Min(0) @Max(3650) credit_days?: number;
  @ApiPropertyOptional({ enum: BILL_KINDS, description: BILL_KIND_DOC })
  @IsOptional() @IsIn(BILL_KINDS) bill_kind?: string;
}

/** GET /payments: receipt list (Finance advance picker, receipts register). Purchase-desk paging conventions. */
export class ListReceiptsQueryDto {
  @ApiPropertyOptional({ format: 'uuid', description: 'Only this customer (the advance picker passes the customer of the order)' })
  @IsOptional() @IsUUID() customer_id?: string;
  @ApiPropertyOptional({ type: 'integer', minimum: 1, default: 1 })
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(100000) page?: number;
  @ApiPropertyOptional({ type: 'integer', minimum: 1, maximum: 100, default: 25 })
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(100) page_size?: number;
  @ApiPropertyOptional({ maxLength: 100, description: 'payment_reference, customer name / code, payment mode' })
  @IsOptional() @IsString() @MaxLength(100) search?: string;

  @SortParam() sort?: ListSort;
}
