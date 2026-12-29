import { ApiProperty } from '@nestjs/swagger';

/**
 * Carry-forward of reference numbers (057, 29 Dec 2026): a reference is entered once at its source step and read live by
 * every later step (db functions br11_quote_line_part_number / br11_order_line_part_number / br06_po_line_part_number /
 * br08_invoice_line_part_number / br06_po_supplier_refs / br02_job_customer_refs / br11_order_customer_ref).
 */
export const PART_SOURCES = ['QUOTE', 'ENQUIRY', 'SUPPLIER_QUOTE', 'ENGINEER_REQUEST', 'ITEM_MASTER'] as const;

export const PART_NUMBER_DOC = 'Part number, read live from where it was entered (see part_source); null = none recorded anywhere';
export const PART_SOURCE_DOC = 'Where the part number comes from: QUOTE (quote line), ENQUIRY (Sales enquiry line), SUPPLIER_QUOTE '
  + "(supplier offer line), ENGINEER_REQUEST (engineer's material request), ITEM_MASTER (Item Master part number)";

export class PartNumberFields {
  @ApiProperty({ type: String, nullable: true, description: PART_NUMBER_DOC }) part_number!: string | null;
  @ApiProperty({ type: String, nullable: true, enum: PART_SOURCES, description: PART_SOURCE_DOC }) part_source!: string | null;
}

export class SupplierRefFields {
  @ApiProperty({ type: String, nullable: true, description: "Supplier's own reference from the latest PO acknowledgement (Purchase records it)" })
  supplier_reference!: string | null;
  @ApiProperty({ type: [String], description: 'Supplier quote number(s) the PO was raised from' }) supplier_quote_refs!: string[];
}

export class JobCustomerRef {
  @ApiProperty({ format: 'uuid' }) job_id!: string;
  @ApiProperty() job_number!: string;
  @ApiProperty({ type: String, nullable: true, description: "Customer's DC number (inward receipt)" }) customer_dc_number!: string | null;
  @ApiProperty({ type: String, nullable: true, description: "Customer's PO / job order reference (the job's customer order)" })
  customer_order_ref!: string | null;
  @ApiProperty({ type: String, nullable: true, enum: ['CUSTOMER_PO', 'JOB_ORDER', 'EMAIL_AUTHORISATION'] }) customer_order_type!: string | null;
}

export class OrderCustomerRef {
  @ApiProperty({ format: 'uuid' }) sales_order_id!: string;
  @ApiProperty() sales_order_number!: string;
  @ApiProperty({ type: String, nullable: true, description: "Customer's PO number (typed on the order, else its CUSTOMER_PO evidence)" })
  customer_reference!: string | null;
}

/** SQL fragment: br02_job_customer_refs columns for job alias `j` (needs `j.id`). */
export const JOB_CUSTOMER_REFS_SQL = (jobId: string) =>
  `(SELECT row_to_json(r) FROM br02_job_customer_refs(${jobId}) r)`;
