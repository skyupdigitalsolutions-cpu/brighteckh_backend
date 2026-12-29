import { JobCustomerRef } from '../../../common/context/reference-fields';
import { PART_NUMBER_DOC, PART_SOURCE_DOC, PART_SOURCES } from '../../../common/context/reference-fields';
import { ApiProperty } from '@nestjs/swagger';
import {
  Br08CreditNotesRow, Br08DeliveryAcknowledgementsRow, Br08DeliveryChallansRow, Br08DispatchBatchesRow,
  Br08DispatchBatchJobsRow, Br08InvoiceJobsRow, Br08InvoiceLinesRow, Br08InvoicesRow, Br08JobWaiversRow,
  Br08InvoiceSalesLinesRow, Br08PaymentAllocationsRow, Br08PaymentReceiptsRow, Br08SalesInvoiceSourcesRow, ServiceJobsRow,
} from '../../../common/swagger/rows.generated';

const PAISE = 'Integer paise, returned as a decimal string (bigint)';

export class EntityProfileResponse {
  @ApiProperty({ format: 'uuid' }) id!: string;
  @ApiProperty() entity_code!: string;
  @ApiProperty() name!: string;
  @ApiProperty({ type: 'string', nullable: true }) legal_name!: string | null;
  @ApiProperty({ type: 'string', nullable: true, example: 'BIAPL' }) doc_prefix!: string | null;
  @ApiProperty({ type: 'string', nullable: true }) gstin!: string | null;
  @ApiProperty({ type: 'string', nullable: true, example: '29' }) state_code!: string | null;
  @ApiProperty({ type: 'string', nullable: true, example: 'Karnataka' }) state_name!: string | null;
  @ApiProperty({ type: 'string', nullable: true }) registered_address!: string | null;
  @ApiProperty({ type: 'string', nullable: true }) bank_account_name!: string | null;
  @ApiProperty({ type: 'string', nullable: true }) bank_name!: string | null;
  @ApiProperty({ type: 'string', nullable: true }) bank_account_no!: string | null;
  @ApiProperty({ type: 'string', nullable: true }) bank_ifsc!: string | null;
  @ApiProperty({ type: 'string', nullable: true }) bank_branch!: string | null;
  @ApiProperty({ type: 'string', nullable: true, example: 'UDYAM-KR-03-0012345', description: 'MSME Udyam registration (027). Stored only.' }) udyam_number!: string | null;
}

export class DispatchBatchCreated extends Br08DispatchBatchesRow {
  @ApiProperty({ type: [Br08DispatchBatchJobsRow] }) jobs!: Br08DispatchBatchJobsRow[];
}

export class DispatchBatchJob extends Br08DispatchBatchJobsRow {
  @ApiProperty() job_number!: string;
  @ApiProperty() job_status!: string;
  @ApiProperty() assembly_name!: string;
  @ApiProperty({ type: 'string', nullable: true }) serial_number!: string | null;
  @ApiProperty({ type: 'string', format: 'uuid', nullable: true, description: 'Live invoice holding the job' }) invoice_id!: string | null;
  @ApiProperty({ type: 'string', nullable: true }) invoice_number!: string | null;
  @ApiProperty({ description: 'Closed by a Sales no-charge waiver' }) waived!: boolean;
  @ApiProperty({ type: 'string', nullable: true, description: "057: customer's DC number (inward receipt, live)" }) customer_dc_number!: string | null;
  @ApiProperty({ type: 'string', nullable: true, description: "057: customer's PO / job order reference (job's customer order, live)" })
  customer_order_ref!: string | null;
  @ApiProperty({ type: 'string', nullable: true }) customer_order_type!: string | null;
}

export class DispatchBatchDetail extends Br08DispatchBatchesRow {
  @ApiProperty() customer_name!: string;
  @ApiProperty() customer_code!: string;
  @ApiProperty({ type: 'string', nullable: true }) created_by_name!: string | null;
  @ApiProperty({ type: 'string', nullable: true }) dispatched_by_name!: string | null;
  @ApiProperty({ type: [DispatchBatchJob] }) jobs!: DispatchBatchJob[];
  @ApiProperty({ type: Br08DeliveryChallansRow, nullable: true }) delivery_challan!: Br08DeliveryChallansRow | null;
  @ApiProperty({ type: Br08DeliveryAcknowledgementsRow, nullable: true }) proof_of_delivery!: Br08DeliveryAcknowledgementsRow | null;
}

export class ChallanDetail extends Br08DeliveryChallansRow {
  @ApiProperty({ type: [JobCustomerRef], description: "057: per job on the challan, the customer's DC / PO numbers (live)" })
  customer_refs!: JobCustomerRef[];
}

export class Dispatched {
  @ApiProperty({ type: Br08DispatchBatchesRow }) batch!: Br08DispatchBatchesRow;
  @ApiProperty({ type: Br08DeliveryChallansRow, description: 'Job Work challan, number <seq>/<PREFIX>/NA/<YYYY-YY>' })
  delivery_challan!: Br08DeliveryChallansRow;
}

export class InvoiceCustomerDcRef {
  @ApiProperty({ format: 'uuid' }) job_id!: string;
  @ApiProperty() job_number!: string;
  @ApiProperty({ type: 'string', nullable: true, description: "Customer's DC number from the job's inward receipt (live)" })
  customer_dc_number!: string | null;
}
const DC_REFS_DOC = "057 (REPAIR; empty for PRODUCT_SALES): per job the customer's DC number, read live from the inward receipt";

export class InvoiceLineWithPart extends Br08InvoiceLinesRow {
  @ApiProperty({ type: String, nullable: true, description: PART_NUMBER_DOC }) part_number!: string | null;
  @ApiProperty({ type: String, nullable: true, enum: PART_SOURCES, description: PART_SOURCE_DOC }) part_source!: string | null;
}

export class InvoiceSalesLineWithPart extends Br08InvoiceSalesLinesRow {
  @ApiProperty({ type: String, nullable: true, description: PART_NUMBER_DOC }) part_number!: string | null;
  @ApiProperty({ type: String, nullable: true, enum: PART_SOURCES, description: PART_SOURCE_DOC }) part_source!: string | null;
}

export class InvoicePreview {
  @ApiProperty({ type: 'string', nullable: true, description: 'Always null in a preview (no number is consumed)' })
  invoice_number!: null;
  @ApiProperty() preview!: boolean;
  @ApiProperty({ enum: ['TAX_INVOICE', 'CASH_BILL'], description: 'TAX_INVOICE (customer has a GSTIN) or CASH_BILL (non-GST: no GSTIN, no place of supply / tax regime, every tax amount 0, total = taxable value). A preview without `bill_kind` picks it from the customer GSTIN.' })
  bill_kind!: string;
  @ApiProperty({ enum: ['INTRA_STATE', 'INTER_STATE'], nullable: true, description: 'Server-derived from place of supply vs entity state; null on a CASH_BILL' })
  tax_regime!: string | null;
  @ApiProperty({ type: 'string', format: 'date' }) invoice_date!: string;
  @ApiProperty({ type: 'integer' }) credit_days!: number;
  @ApiProperty({ type: 'string', format: 'date' }) due_date!: string;
  @ApiProperty({ type: 'object', additionalProperties: true }) supplier!: Record<string, unknown>;
  @ApiProperty({ type: 'object', additionalProperties: true }) customer!: Record<string, unknown>;
  @ApiProperty({ type: 'object', additionalProperties: true }) place_of_supply!: Record<string, unknown>;
  @ApiProperty({ type: 'object', additionalProperties: true }) bank!: Record<string, unknown>;
  @ApiProperty({ type: 'array', items: { type: 'object' }, description: 'Customer PO / job order references (frozen on the issued invoice)' })
  customer_order_refs!: unknown[];
  @ApiProperty({ type: [InvoiceCustomerDcRef], description: DC_REFS_DOC }) customer_dc_refs!: InvoiceCustomerDcRef[];
  @ApiProperty({ type: 'array', items: { type: 'object' } }) jobs!: unknown[];
  @ApiProperty({ type: 'array', items: { type: 'object' }, description: 'Same shape as br08_invoice_lines (+ part_number / part_source, 057)' }) lines!: unknown[];
  @ApiProperty({ type: 'integer' }) sub_total_paise!: number;
  @ApiProperty({ type: 'integer' }) cgst_paise!: number;
  @ApiProperty({ type: 'integer' }) sgst_paise!: number;
  @ApiProperty({ type: 'integer' }) igst_paise!: number;
  @ApiProperty({ type: 'integer' }) total_paise!: number;
  @ApiProperty({ example: 'Rupees One Thousand Sixty Two Only' }) total_in_words!: string;
}

export class InvoiceJob extends Br08InvoiceJobsRow {
  @ApiProperty() job_number!: string;
  @ApiProperty({ nullable: true }) challan_number!: string | null;
}

export class InvoiceDetail extends Br08InvoicesRow {
  @ApiProperty({ description: PAISE }) balance_paise!: string;
  @ApiProperty({ type: [InvoiceJob] }) jobs!: InvoiceJob[];
  @ApiProperty({ type: [InvoiceLineWithPart], description: 'REPAIR invoices; empty for PRODUCT_SALES' }) lines!: InvoiceLineWithPart[];
  @ApiProperty({ type: [InvoiceSalesLineWithPart], description: 'PRODUCT_SALES invoices (BR-11 Sales Order lines); empty for REPAIR' })
  sales_lines!: InvoiceSalesLineWithPart[];
  @ApiProperty({ type: [InvoiceCustomerDcRef], description: DC_REFS_DOC }) customer_dc_refs!: InvoiceCustomerDcRef[];
  @ApiProperty({ type: () => SalesInvoiceSource, nullable: true }) sales_source!: SalesInvoiceSource | null;
  @ApiProperty({ type: [Br08PaymentAllocationsRow] }) allocations!: Br08PaymentAllocationsRow[];
  @ApiProperty({ type: Br08CreditNotesRow, nullable: true }) credit_note!: Br08CreditNotesRow | null;
}

export class InvoicePrint {
  @ApiProperty({ example: ['ORIGINAL', 'DUPLICATE', 'TRIPLICATE'], description: 'Render `document` once per label' })
  copies!: string[];
  @ApiProperty({ enum: ['TAX INVOICE', 'CASH BILL'], description: 'Heading to print: TAX INVOICE, or CASH BILL for a non-GST bill' })
  document_title!: string;
  @ApiProperty({ description: 'false for a CASH BILL: print no GSTIN / place-of-supply / CGST / SGST / IGST rows or columns (amount only)' })
  show_tax!: boolean;
  @ApiProperty({ type: InvoiceDetail }) document!: InvoiceDetail;
}

export class ReceiptAllocation extends Br08PaymentAllocationsRow {
  @ApiProperty() invoice_number!: string;
  @ApiProperty() invoice_status!: string;
  @ApiProperty({ description: PAISE }) total_paise!: string;
  @ApiProperty({ description: PAISE }) amount_paid_paise!: string;
  @ApiProperty({ enum: ['REPAIR', 'PRODUCT_SALES'] }) invoice_type!: string;
  @ApiProperty({ type: 'string', nullable: true }) allocated_by_name!: string | null;
}

export class ReceiptDetail extends Br08PaymentReceiptsRow {
  @ApiProperty() customer_name!: string;
  @ApiProperty() customer_code!: string;
  @ApiProperty({ type: 'string', nullable: true }) recorded_by_name!: string | null;
  @ApiProperty({ description: PAISE }) unallocated_paise!: string;
  @ApiProperty({ type: [ReceiptAllocation] }) allocations!: ReceiptAllocation[];
}

export class CreditNoteDetail extends Br08CreditNotesRow {
  @ApiProperty() invoice_number!: string;
  @ApiProperty({ enum: ['REPAIR', 'PRODUCT_SALES'] }) invoice_type!: string;
  @ApiProperty({ description: 'Customer name as printed on the invoice' }) customer_name!: string;
  @ApiProperty({ type: 'string', nullable: true }) failed_job_number!: string | null;
  @ApiProperty({ type: 'string', nullable: true }) warranty_return_job_number!: string | null;
  @ApiProperty({ type: 'string', nullable: true }) issued_by_name!: string | null;
  @ApiProperty({ type: [Br08PaymentAllocationsRow], description: 'Negative allocations returning paid amounts to their receipts' })
  payment_reversals!: Br08PaymentAllocationsRow[];
}

export class WaiverResult {
  @ApiProperty({ type: Br08JobWaiversRow }) waiver!: Br08JobWaiversRow;
  @ApiProperty({ type: ServiceJobsRow }) job!: ServiceJobsRow;
}

export class SalesInvoicePreview extends InvoicePreview {
  @ApiProperty({ enum: ['PRODUCT_SALES'] }) invoice_type!: string;
  @ApiProperty({ enum: ['ADVANCE', 'DISPATCH', 'DELIVERY'], description: 'Company invoice trigger (CLIENT-UNCONFIRMED config, 11C-07)' })
  invoice_trigger!: string;
  @ApiProperty({ format: 'uuid' }) sales_order_id!: string;
  @ApiProperty() sales_order_number!: string;
}

export class SalesInvoiceSource extends Br08SalesInvoiceSourcesRow {
  @ApiProperty() sales_order_number!: string;
}

// ---------------------------------------------------------------- GET /payments (receipt list)

export class PaymentReceiptListRow extends Br08PaymentReceiptsRow {
  @ApiProperty() customer_name!: string;
  @ApiProperty() customer_code!: string;
  @ApiProperty({ type: 'string', nullable: true, description: 'employees.full_name of recorded_by_id' }) recorded_by_name!: string | null;
  @ApiProperty({ type: 'string', format: 'int64', description: 'amount_paise - allocated_paise (not yet allocated to invoices)' })
  unallocated_paise!: string;
  @ApiProperty({ type: 'string', format: 'int64', description: 'sum of BR-11 advances (required_amount_paise) already confirmed against this receipt' })
  advance_backed_paise!: string;
  @ApiProperty({ type: 'string', format: 'int64', description: 'amount_paise - advance_backed_paise: what a further BR-11 advance confirmation can still count (br11_guard_payment_condition rule)' })
  available_for_advance_paise!: string;
}

export class PaymentReceiptListPage {
  @ApiProperty({ type: [PaymentReceiptListRow], description: 'received_on descending, newest recorded first' }) rows!: PaymentReceiptListRow[];
  @ApiProperty({ type: 'integer' }) total!: number;
  @ApiProperty({ type: 'integer' }) page!: number;
  @ApiProperty({ type: 'integer' }) page_size!: number;
}
