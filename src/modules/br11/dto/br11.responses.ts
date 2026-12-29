import { OrderCustomerRef, PART_NUMBER_DOC, PART_SOURCE_DOC, PART_SOURCES } from '../../../common/context/reference-fields';
import { ApiProperty } from '@nestjs/swagger';
import { CustomerContext } from '../../../common/context/party-context';
import {
  Br08GstRateConfigRow, Br11CarrierTrackingEventsRow, Br11CompanyPoliciesRow, Br11CustomerQuoteResponsesRow,
  Br11DeliveryEvidenceRow, Br11EnquiryLinesRow, Br11InventoryReservationRequestsRow, Br11OrderAuthorisationEventsRow,
  Br11OrderPaymentConditionsRow, Br11OutwardBatchesRow, Br11OutwardLinesRow, Br11PackingEvidenceRow,
  Br11QuoteDispatchEventsRow, Br11QuoteLinesRow, Br11QuoteRevisionsRow, Br11SaleQuotationsRow,
  Br11SalesChangeRequestsRow, Br11SalesEnquiriesRow, Br11SalesOrderClosureReviewsRow, Br11SalesOrdersRow,
  Br11VSalesOrderLinesRow,
} from '../../../common/swagger/rows.generated';

const PAISE = 'Integer paise, returned as a decimal string (bigint)';

export class SalesConfigBlocked {
  @ApiProperty({ description: 'true until an invoice trigger (not MILESTONE) AND a PRODUCT_SALE GST rate are configured' })
  product_invoicing!: boolean;
  @ApiProperty({ description: 'true until requires_full_payment_for_closure is configured' }) order_closure!: boolean;
}

export class SalesConfigResponse {
  @ApiProperty({ type: Br11CompanyPoliciesRow, nullable: true }) policy!: Br11CompanyPoliciesRow | null;
  @ApiProperty({ type: Br08GstRateConfigRow, nullable: true }) product_gst_rate!: Br08GstRateConfigRow | null;
  @ApiProperty({ type: SalesConfigBlocked }) blocked!: SalesConfigBlocked;
  @ApiProperty() note!: string;
}

export class EnquiryLineDetail extends Br11EnquiryLinesRow {
  @ApiProperty({ type: String, nullable: true, format: 'uuid', description: 'Item Master item Purchase linked a new part to (053)' })
  formalised_item_id!: string | null;
  @ApiProperty({ type: String, nullable: true, format: 'uuid', description: 'item_id, else formalised_item_id' }) resolved_item_id!: string | null;
  @ApiProperty({ description: 'true = a new part not in the Item Master yet (Purchase links it)' }) provisional!: boolean;
  @ApiProperty({ type: String, nullable: true }) resolved_item_code!: string | null;
  @ApiProperty({ type: String, nullable: true }) resolved_item_name!: string | null;
  @ApiProperty({ type: String, nullable: true }) resolved_item_status!: string | null;
}

export class EnquiryDetail extends Br11SalesEnquiriesRow {
  @ApiProperty({ type: [EnquiryLineDetail] }) lines!: EnquiryLineDetail[];
  @ApiProperty({ type: [Br11SaleQuotationsRow] }) quotes!: Br11SaleQuotationsRow[];
}

export class QuoteLineWithAvailability extends Br11QuoteLinesRow {
  @ApiProperty({ description: 'Current ledger allocatable for the item -- indicative only, nothing is reserved (11A-06)' })
  ledger_allocatable_qty!: string;
  @ApiProperty({ type: String, nullable: true, description: PART_NUMBER_DOC + ' (part_number_snapshot is what was typed on this line)' })
  part_number!: string | null;
  @ApiProperty({ type: String, nullable: true, enum: PART_SOURCES, description: PART_SOURCE_DOC }) part_source!: string | null;
}

export class QuoteRevisionDetail extends Br11QuoteRevisionsRow {
  @ApiProperty({ type: [QuoteLineWithAvailability] }) lines!: QuoteLineWithAvailability[];
  @ApiProperty({ type: [Br11QuoteDispatchEventsRow] }) dispatch_events!: Br11QuoteDispatchEventsRow[];
  @ApiProperty({ type: [Br11CustomerQuoteResponsesRow] }) customer_responses!: Br11CustomerQuoteResponsesRow[];
}

export class QuoteEnquiryLine {
  @ApiProperty({ format: 'uuid' }) id!: string;
  @ApiProperty() line_no!: number;
  @ApiProperty() product_description!: string;
  @ApiProperty({ type: String, nullable: true, format: 'uuid' }) item_id!: string | null;
  @ApiProperty({ type: String, nullable: true }) item_code!: string | null;
  @ApiProperty({ type: String, nullable: true }) item_name!: string | null;
  @ApiProperty({ type: String, nullable: true }) item_status!: string | null;
  @ApiProperty({ type: String, nullable: true }) item_uom!: string | null;
  @ApiProperty({ description: 'decimal string' }) requested_qty!: string;
  @ApiProperty() uom!: string;
  @ApiProperty({ type: String, nullable: true, enum: ['NEW', 'REFURBISHED', 'REPAIRED', 'OTHER'] }) desired_condition!: string | null;
  @ApiProperty({ type: String, nullable: true }) notes!: string | null;
  @ApiProperty({ type: String, nullable: true, description: 'Part number Sales typed (new parts)' }) part_number!: string | null;
  @ApiProperty({ type: String, nullable: true, description: 'Make Sales typed (new parts)' }) manufacturer!: string | null;
  @ApiProperty({ description: 'true = a new part Purchase has not linked to the Item Master yet' }) provisional!: boolean;
  @ApiProperty({ description: 'the latest revision already has a line for this item' }) priced!: boolean;
}

export class QuoteEnquiryContext {
  @ApiProperty({ format: 'uuid' }) id!: string;
  @ApiProperty() enquiry_number!: string;
  @ApiProperty() enquiry_channel!: string;
  @ApiProperty() enquiry_details!: string;
  @ApiProperty({ format: 'uuid' }) sales_owner_id!: string;
  @ApiProperty({ type: 'string', format: 'date-time' }) created_at!: string;
  @ApiProperty({ type: [QuoteEnquiryLine] }) lines!: QuoteEnquiryLine[];
}

export class SalesQuoteDetail extends Br11SaleQuotationsRow {
  @ApiProperty({ type: CustomerContext, nullable: true, description: 'The customer as the master holds it now (live, not a copy)' })
  customer!: CustomerContext | null;
  @ApiProperty({ type: QuoteEnquiryContext, nullable: true, description: 'The enquiry this quote prices, with its lines' })
  enquiry!: QuoteEnquiryContext | null;
  @ApiProperty() availability_note!: string;
  @ApiProperty({ type: [QuoteRevisionDetail] }) revisions!: QuoteRevisionDetail[];
}

export class OrderInvoiceRef {
  @ApiProperty({ format: 'uuid' }) invoice_id!: string;
  @ApiProperty() invoice_number!: string;
  @ApiProperty() invoice_status!: string;
  @ApiProperty({ type: 'string', format: 'date-time' }) invoice_date!: string;
  @ApiProperty({ description: PAISE }) total_paise!: string;
  @ApiProperty({ description: PAISE }) amount_paid_paise!: string;
}

/** Order line + pre-flight facts the order screen needs before a click. */
export class SalesOrderLineDetail extends Br11VSalesOrderLinesRow {
  @ApiProperty({ description: 'A product invoice would refuse this item (no usable HSN code, common/item-hsn.ts).' }) item_hsn_missing!: boolean;
  @ApiProperty({ description: 'Free stock of the item in the main store now (fdn_allocatable: on hand minus active reservations). '
    + 'Reserve is refused beyond it.' }) allocatable_qty!: string;
  @ApiProperty({ type: String, nullable: true, description: PART_NUMBER_DOC }) part_number!: string | null;
  @ApiProperty({ type: String, nullable: true, enum: PART_SOURCES, description: PART_SOURCE_DOC }) part_source!: string | null;
}

export class SalesOrderDetail extends Br11SalesOrdersRow {
  @ApiProperty({ type: CustomerContext, nullable: true, description: 'The customer as the master holds it now (live, not a copy)' })
  customer!: CustomerContext | null;
  @ApiProperty({ description: "053: the customer's newest response on the quote revision is ACCEPTED / PART_ACCEPTED (a supplier PO needs it)" })
  customer_accepted!: boolean;
  @ApiProperty({ type: String, nullable: true, description: "057: the customer's PO number every later step shows: customer_order_reference, "
    + "else the customer PO number on the order's CUSTOMER_PO authorisation evidence" }) customer_reference!: string | null;
  @ApiProperty({ type: String, nullable: true, enum: ['SALES_ORDER', 'AUTHORISATION_EVIDENCE'] }) customer_reference_source!: string | null;
  @ApiProperty({ type: [SalesOrderLineDetail], description: 'Per line: accepted / reserved / sourced / shipped / delivered / invoiced + free stock' })
  lines!: SalesOrderLineDetail[];
  @ApiProperty({ type: [Br11OrderAuthorisationEventsRow] }) authorisations!: Br11OrderAuthorisationEventsRow[];
  @ApiProperty({ type: Br11OrderPaymentConditionsRow, nullable: true }) payment_terms!: Br11OrderPaymentConditionsRow | null;
  @ApiProperty({ type: [Br11InventoryReservationRequestsRow] }) reservations!: Br11InventoryReservationRequestsRow[];
  @ApiProperty({ type: [Br11OutwardBatchesRow] }) outward_batches!: Br11OutwardBatchesRow[];
  @ApiProperty({ type: [Br11SalesChangeRequestsRow] }) change_requests!: Br11SalesChangeRequestsRow[];
  @ApiProperty({ type: Br11SalesOrderClosureReviewsRow, nullable: true }) closure_review!: Br11SalesOrderClosureReviewsRow | null;
  @ApiProperty({ type: [OrderInvoiceRef], description: 'BR-08 PRODUCT_SALES invoices (BR-08 is the owner)' }) invoices!: OrderInvoiceRef[];
}

export class ReservationResult extends Br11InventoryReservationRequestsRow {
  @ApiProperty({ required: false, description: 'Ledger allocatable after the reservation' }) allocatable_after?: number;
}

export class OutwardLineDetail extends Br11OutwardLinesRow {
  @ApiProperty({ description: 'The item is serial-tracked: picking it needs exactly outward_qty serial numbers (pick guard).' }) serial_tracking!: boolean;
  @ApiProperty() item_code!: string;
  @ApiProperty() item_name!: string;
  @ApiProperty({ type: String, nullable: true, description: PART_NUMBER_DOC }) part_number!: string | null;
  @ApiProperty({ type: String, nullable: true, enum: PART_SOURCES, description: PART_SOURCE_DOC }) part_source!: string | null;
  @ApiProperty({ format: 'uuid' }) sales_order_id!: string;
  @ApiProperty() sales_order_number!: string;
  @ApiProperty({ type: [Br11PackingEvidenceRow] }) packing_evidence!: Br11PackingEvidenceRow[];
  @ApiProperty({ type: [Br11DeliveryEvidenceRow] }) delivery_evidence!: Br11DeliveryEvidenceRow[];
}

export class OutwardDetail extends Br11OutwardBatchesRow {
  @ApiProperty({ type: [OutwardLineDetail] }) lines!: OutwardLineDetail[];
  @ApiProperty({ type: [OrderCustomerRef], description: "The sales orders on this outward with the customer's PO number (057, live)" })
  orders!: OrderCustomerRef[];
  @ApiProperty({ type: [Br11CarrierTrackingEventsRow] }) tracking_events!: Br11CarrierTrackingEventsRow[];
}

export class ChangeDecisionResult {
  @ApiProperty({ type: Br11SalesChangeRequestsRow }) change_request!: Br11SalesChangeRequestsRow;
  @ApiProperty({ type: SalesOrderDetail }) order!: SalesOrderDetail;
}
