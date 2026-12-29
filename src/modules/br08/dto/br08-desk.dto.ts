import { SortParam, type ListSort } from '../../../common/list-sort';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsIn, IsOptional, IsUUID } from 'class-validator';
import { PageQueryDto } from '../../purchase-desk/dto/purchase-desk.dto';
import { apply, csvArray } from '../../purchase-desk/dto/stores-desk.dto';

/**
 * BR-08 desk reads (9 Dec 2026, no migration) for the repair dispatch / invoice / receipt screens. Purchase-desk conventions:
 * company from the token, `page` / `page_size` (<= 100), csv enum filters, `search`, unknown params 400. Money = paise as decimal
 * strings (bigint). Read-only: nothing here writes.
 */

const PAISE = 'Integer paise as a decimal string (bigint)';

// ------------------------------------------------------------------ GET /dispatch/ready-jobs

export class ReadyJobsQueryDto extends PageQueryDto {
  @ApiPropertyOptional({ format: 'uuid', description: 'Only this customer' })
  @IsOptional() @IsUUID() customer_id?: string;

  @ApiPropertyOptional({ format: 'uuid', description: 'Only this job (e.g. a link from the job workspace)' })
  @IsOptional() @IsUUID() job_id?: string;

  @SortParam({ priority: true }) sort?: ListSort;
}

export class ReadyJobRow {
  @ApiProperty({ format: 'uuid' }) job_id!: string;
  @ApiProperty() job_number!: string;
  @ApiProperty() job_status!: string;
  @ApiProperty({ enum: ['NORMAL', 'URGENT', 'CRITICAL'] }) priority!: string;
  @ApiProperty({ format: 'uuid' }) customer_id!: string;
  @ApiProperty() customer_name!: string;
  @ApiProperty() customer_code!: string;
  @ApiProperty({ type: 'string', nullable: true, description: 'Customer billing address (prefills the batch destination)' })
  billing_address!: string | null;
  @ApiProperty() jin_number!: string;
  @ApiProperty() assembly_name!: string;
  @ApiProperty({ type: 'string', nullable: true }) serial_number!: string | null;
  @ApiProperty({ type: 'string', nullable: true }) observed_make!: string | null;
  @ApiProperty({ type: 'string', nullable: true }) observed_model!: string | null;
  @ApiProperty({ format: 'date-time', description: 'BR-07 dispatch release time' }) released_at!: string;
  @ApiProperty({ type: 'string', nullable: true }) release_note!: string | null;
  @ApiProperty({ type: 'string', nullable: true }) released_by_name!: string | null;
  @ApiProperty({ description: 'A Sales no-charge waiver exists (the job is already CLOSED)' }) waived!: boolean;
  @ApiProperty({ type: String, nullable: true, description: "057: customer's DC number (inward receipt, live)" }) customer_dc_number!: string | null;
  @ApiProperty({ type: String, nullable: true, description: "057: customer's PO / job order reference (job's customer order, live)" })
  customer_order_ref!: string | null;
}

export class ReadyJobsPage {
  @ApiProperty({ type: [ReadyJobRow], description: 'Customer name, then release time (oldest first)' }) rows!: ReadyJobRow[];
  @ApiProperty({ type: 'integer' }) total!: number;
  @ApiProperty({ type: 'integer' }) page!: number;
  @ApiProperty({ type: 'integer' }) page_size!: number;
}

// ------------------------------------------------------------------ GET /dispatch-batches

export const BATCH_STAGES = ['DRAFT', 'DISPATCHED', 'DELIVERED'] as const;

export class BatchListQueryDto extends PageQueryDto {
  @ApiPropertyOptional({
    type: String, example: 'DRAFT,DISPATCHED',
    description: 'Derived stage (comma-separated): DRAFT (not dispatched), DISPATCHED (challan issued, no proof of delivery), DELIVERED (POD recorded)',
  })
  @apply(csvArray(BATCH_STAGES))
  stage?: string[];

  @ApiPropertyOptional({ format: 'uuid' }) @IsOptional() @IsUUID() customer_id?: string;

  @ApiPropertyOptional({ format: 'uuid', description: 'Only the batch holding this job' })
  @IsOptional() @IsUUID() job_id?: string;

  @SortParam() sort?: ListSort;
}

export class BatchJobBrief {
  @ApiProperty({ format: 'uuid' }) job_id!: string;
  @ApiProperty() job_number!: string;
  @ApiProperty({ type: 'string', format: 'uuid', nullable: true, description: 'Live invoice holding the job' }) invoice_id!: string | null;
  @ApiProperty({ type: 'string', nullable: true }) invoice_number!: string | null;
  @ApiProperty() waived!: boolean;
}

export class BatchListRow {
  @ApiProperty({ format: 'uuid' }) id!: string;
  @ApiProperty({ enum: ['DRAFT', 'DISPATCHED'] }) batch_status!: string;
  @ApiProperty({ enum: BATCH_STAGES }) stage!: string;
  @ApiProperty({ format: 'uuid' }) customer_id!: string;
  @ApiProperty() customer_name!: string;
  @ApiProperty() customer_code!: string;
  @ApiProperty() carrier_name!: string;
  @ApiProperty({ type: 'string', nullable: true }) carrier_reference!: string | null;
  @ApiProperty() destination_address!: string;
  @ApiProperty({ format: 'date-time' }) created_at!: string;
  @ApiProperty({ type: 'string', nullable: true }) created_by_name!: string | null;
  @ApiProperty({ type: 'string', format: 'date', nullable: true }) dispatch_date!: string | null;
  @ApiProperty({ type: 'string', format: 'date-time', nullable: true }) dispatched_at!: string | null;
  @ApiProperty({ type: 'string', nullable: true }) dispatched_by_name!: string | null;
  @ApiProperty({ type: 'string', format: 'uuid', nullable: true }) challan_id!: string | null;
  @ApiProperty({ type: 'string', nullable: true }) challan_number!: string | null;
  @ApiProperty({ type: 'string', format: 'date', nullable: true }) delivered_on!: string | null;
  @ApiProperty({ type: 'string', nullable: true }) received_by_name!: string | null;
  @ApiProperty({ type: 'integer' }) jobs_count!: number;
  @ApiProperty({ type: 'integer', description: 'Jobs on a live invoice' }) invoiced_jobs!: number;
  @ApiProperty({ type: 'integer', description: 'Jobs closed by a no-charge waiver' }) waived_jobs!: number;
  @ApiProperty({ type: [BatchJobBrief] }) jobs!: BatchJobBrief[];
}

export class BatchListPage {
  @ApiProperty({ type: [BatchListRow], description: 'Newest created first' }) rows!: BatchListRow[];
  @ApiProperty({ type: 'integer' }) total!: number;
  @ApiProperty({ type: 'integer' }) page!: number;
  @ApiProperty({ type: 'integer' }) page_size!: number;
  @ApiProperty({ type: 'object', additionalProperties: { type: 'integer' }, description: 'Batches per stage over company + search (+ customer / job) only; zeros included' })
  counts_by_stage!: Record<string, number>;
}

// ------------------------------------------------------------------ GET /repair-invoice-queue

export class InvoiceQueueQueryDto extends PageQueryDto {
  @SortParam() sort?: ListSort;
}

export class RepairInvoiceQueueRow {
  @ApiProperty({ format: 'uuid' }) batch_id!: string;
  @ApiProperty({ enum: ['DISPATCHED', 'DELIVERED'] }) stage!: string;
  @ApiProperty() challan_number!: string;
  @ApiProperty({ type: 'string', format: 'date' }) dispatch_date!: string;
  @ApiProperty({ type: 'string', format: 'date', nullable: true }) delivered_on!: string | null;
  @ApiProperty({ format: 'uuid' }) customer_id!: string;
  @ApiProperty() customer_name!: string;
  @ApiProperty() customer_code!: string;
  @ApiProperty({ type: 'boolean', description: 'Customer has a GSTIN (false = a non-GST cash bill)' }) customer_has_gstin!: boolean;
  @ApiProperty({ enum: ['TAX_INVOICE', 'CASH_BILL'], description: 'What the preview will pick from the customer GSTIN' }) suggested_bill_kind!: string;
  @ApiProperty({ type: 'integer' }) customer_credit_days!: number;
  @ApiProperty({ type: 'integer' }) jobs_count!: number;
  @ApiProperty({ type: 'integer', description: 'Jobs with no live invoice and no waiver' }) jobs_to_invoice!: number;
  @ApiProperty({ type: [BatchJobBrief] }) jobs!: BatchJobBrief[];
}

export class RepairInvoiceQueuePage {
  @ApiProperty({ type: [RepairInvoiceQueueRow], description: 'Oldest dispatch first' }) rows!: RepairInvoiceQueueRow[];
  @ApiProperty({ type: 'integer' }) total!: number;
  @ApiProperty({ type: 'integer' }) page!: number;
  @ApiProperty({ type: 'integer' }) page_size!: number;
}

// ------------------------------------------------------------------ GET /invoice-register

export const INVOICE_STATUSES = ['ISSUED', 'PARTIALLY_PAID', 'PAID', 'CANCELLED'] as const;
export const INVOICE_TYPES = ['REPAIR', 'PRODUCT_SALES'] as const;
export const BILL_KINDS = ['TAX_INVOICE', 'CASH_BILL'] as const;

export class InvoiceRegisterQueryDto extends PageQueryDto {
  @ApiPropertyOptional({ type: String, example: 'ISSUED,PARTIALLY_PAID', description: `Status (comma-separated; ${INVOICE_STATUSES.join(', ')})` })
  @apply(csvArray(INVOICE_STATUSES))
  status?: string[];

  @ApiPropertyOptional({ type: String, example: 'REPAIR', description: `Invoice type (comma-separated; ${INVOICE_TYPES.join(', ')})` })
  @apply(csvArray(INVOICE_TYPES))
  invoice_type?: string[];

  @ApiPropertyOptional({ type: String, example: 'CASH_BILL', description: `Bill kind (comma-separated; ${BILL_KINDS.join(', ')})` })
  @apply(csvArray(BILL_KINDS))
  bill_kind?: string[];

  @ApiPropertyOptional({ format: 'uuid' }) @IsOptional() @IsUUID() customer_id?: string;

  @ApiPropertyOptional({ enum: ['true', 'false'], description: 'true = a balance is still due (ISSUED / PARTIALLY_PAID); false = PAID / CANCELLED' })
  @IsOptional() @IsIn(['true', 'false']) open?: string;

  @SortParam() sort?: ListSort;
}

export class InvoiceRegisterRow {
  @ApiProperty({ format: 'uuid' }) id!: string;
  @ApiProperty() invoice_number!: string;
  @ApiProperty({ enum: INVOICE_TYPES }) invoice_type!: string;
  @ApiProperty({ enum: BILL_KINDS }) bill_kind!: string;
  @ApiProperty({ enum: INVOICE_STATUSES }) invoice_status!: string;
  @ApiProperty({ type: 'string', format: 'date' }) invoice_date!: string;
  @ApiProperty({ type: 'string', format: 'date' }) due_date!: string;
  @ApiProperty({ type: 'integer' }) credit_days!: number;
  @ApiProperty({ format: 'date-time' }) issued_at!: string;
  @ApiProperty({ format: 'uuid' }) customer_id!: string;
  @ApiProperty({ description: 'Customer name as printed on the invoice' }) customer_name!: string;
  @ApiProperty() customer_code!: string;
  @ApiProperty({ description: PAISE }) total_paise!: string;
  @ApiProperty({ description: PAISE }) amount_paid_paise!: string;
  @ApiProperty({ description: `${PAISE}; 0 on a cancelled invoice` }) balance_paise!: string;
  @ApiProperty({ description: 'Balance due and the due date (company calendar) has passed' }) overdue!: boolean;
  @ApiProperty({ type: [String], description: 'Repair jobs on the invoice (empty for product invoices)' }) job_numbers!: string[];
  @ApiProperty({ type: [String] }) challan_numbers!: string[];
  @ApiProperty({ type: 'string', nullable: true, description: 'PRODUCT_SALES: the BR-11 sales order' }) sales_order_number!: string | null;
  @ApiProperty({ type: 'string', format: 'uuid', nullable: true, description: 'The credit note that cancelled the invoice' }) credit_note_id!: string | null;
  @ApiProperty({ type: 'string', nullable: true }) credit_note_number!: string | null;
}

export class InvoiceRegisterPage {
  @ApiProperty({ type: [InvoiceRegisterRow], description: 'Newest issued first' }) rows!: InvoiceRegisterRow[];
  @ApiProperty({ type: 'integer' }) total!: number;
  @ApiProperty({ type: 'integer' }) page!: number;
  @ApiProperty({ type: 'integer' }) page_size!: number;
  @ApiProperty({ type: 'object', additionalProperties: { type: 'integer' }, description: 'Invoices per status over company + search + type / bill kind / customer (not status / open); zeros included' })
  counts_by_status!: Record<string, number>;
}
