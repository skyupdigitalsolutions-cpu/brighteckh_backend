import { ApiProperty } from '@nestjs/swagger';
import {
  Br08CreditNoteLinesRow, Br08CustomerRefundsRow, Br11ReplacementOutwardsRow, Br12AdvanceReplacementExceptionsRow,
  Br12AuthorisationEventsRow, Br12CommunicationsRow, Br12CreditRequestsRow, Br12CustodyExceptionsRow, Br12DispositionsRow,
  Br12InventoryPostingsRow, Br12ReceiptLinesRow, Br12RepairLinksRow, Br12ReplacementRequestsRow, Br12ReturnCasesRow,
  Br12ReturnEvidenceRow, Br12ReturnLinesRow, Br12ReturnReceiptsRow, Br12TechnicalInspectionsRow,
} from '../../../common/swagger/rows.generated';

const dec = (description: string) => ApiProperty({ type: 'string', format: 'decimal', description });

export class ReturnLineView extends Br12ReturnLinesRow {
  @ApiProperty({ type: 'integer' }) line_no!: number;
  @ApiProperty() item_code!: string;
  @ApiProperty() description!: string;
  @dec('POD-delivered quantity of the original sales order line') delivered_qty!: string;
  @dec('Received on this RMA (all receipts)') received_qty!: string;
  @dec('authorised - closed short - received (0 when not authorised)') open_qty!: string;
}

export class CreditRequestView extends Br12CreditRequestsRow {
  @ApiProperty() invoice_number!: string;
  @ApiProperty({ type: 'string', nullable: true }) credit_note_number!: string | null;
  @ApiProperty({ type: 'string', nullable: true, description: 'Credit-note total (paise)' }) credit_note_total_paise!: string | null;
  @ApiProperty({ description: 'Σ posted BR-08 refunds against that credit note (paise)' }) refunded_paise!: string;
}

export class DispositionView extends Br12DispositionsRow {
  @ApiProperty({ description: 'Handoff verified against the owning module (ledger / BR-11 / BR-08 / BR-02)' }) done!: boolean;
  @ApiProperty({ type: [Br12InventoryPostingsRow] }) postings!: Br12InventoryPostingsRow[];
  @ApiProperty({ type: CreditRequestView, nullable: true }) credit_request!: CreditRequestView | null;
  @ApiProperty({ type: Br12ReplacementRequestsRow, nullable: true }) replacement_request!: Br12ReplacementRequestsRow | null;
  @ApiProperty({ type: Br11ReplacementOutwardsRow, nullable: true }) replacement_outward!: Br11ReplacementOutwardsRow | null;
  @ApiProperty({ type: Br12RepairLinksRow, nullable: true }) repair_link!: Br12RepairLinksRow | null;
}

export class ReceiptLineView extends Br12ReceiptLinesRow {
  @ApiProperty({ type: [Br12ReturnEvidenceRow] }) evidence!: Br12ReturnEvidenceRow[];
  @ApiProperty({ type: Br12TechnicalInspectionsRow, nullable: true }) inspection!: Br12TechnicalInspectionsRow | null;
  @ApiProperty({ type: [Br12InventoryPostingsRow], description: 'RETURN_QUARANTINE posting (request + ledger journal id)' })
  postings!: Br12InventoryPostingsRow[];
  @ApiProperty({ type: [DispositionView] }) dispositions!: DispositionView[];
}

export class ReceiptView extends Br12ReturnReceiptsRow {
  @ApiProperty({ type: [ReceiptLineView] }) lines!: ReceiptLineView[];
}

export class AdvanceReplacementView extends Br12AdvanceReplacementExceptionsRow {
  @ApiProperty({ type: Br12ReplacementRequestsRow, nullable: true }) replacement_request!: Br12ReplacementRequestsRow | null;
  @ApiProperty({ type: Br11ReplacementOutwardsRow, nullable: true }) replacement_outward!: Br11ReplacementOutwardsRow | null;
}

export class ReturnConfigGates {
  @ApiProperty({ type: 'string', nullable: true, description: 'company_policy_config.customer_return_authority_role (null = RMA authorisation BLOCKED)' })
  rma_authority_role!: string | null;
  @ApiProperty({ type: 'integer', nullable: true, description: 'customer_return_window_days (null = authorisation BLOCKED); no exclusions / per-customer terms' })
  return_window_days!: number | null;
  @ApiProperty({ type: 'string', nullable: true }) freight_payer!: string | null;
  @ApiProperty({ type: 'string', nullable: true, description: 'br09 REPLACEMENT_APPROVAL (null = advance replacement BLOCKED)' })
  advance_replacement_role!: string | null;
  @ApiProperty({ type: 'string', nullable: true, description: 'cross_company_custody_authority_role (CLIENT-UNCONFIRMED; null = cross-company receipt BLOCKED)' })
  custody_authority_role!: string | null;
}

export class ReturnSla {
  @ApiProperty({ enum: ['PENDING_CONFIG'] }) status!: string;
  @ApiProperty() reason!: string;
}

export class ReturnCaseDetail extends Br12ReturnCasesRow {
  @ApiProperty({ type: 'string', nullable: true, description: 'employees.full_name of registered_by_id' }) registered_by_name!: string | null;
  @ApiProperty({ type: 'string', nullable: true, description: 'employees.full_name of decided_by_id' }) decided_by_name!: string | null;
  @ApiProperty({ type: 'string', nullable: true, description: 'employees.full_name of closed_by_id' }) closed_by_name!: string | null;
  @ApiProperty({ type: 'object', additionalProperties: { type: 'string' },
    description: 'employee id -> full name for EVERY actor id in this response (registered / decided / received / verified / inspected / requested / issued / posted / recorded / closed by …)' })
  employee_names!: Record<string, string>;
  @ApiProperty() customer_name!: string;
  @ApiProperty() sales_order_number!: string;
  @ApiProperty({ type: [ReturnLineView] }) lines!: ReturnLineView[];
  @ApiProperty({ type: [Br12AuthorisationEventsRow] }) authorisation_events!: Br12AuthorisationEventsRow[];
  @ApiProperty({ type: [ReceiptView] }) receipts!: ReceiptView[];
  @ApiProperty({ type: [Br12ReturnEvidenceRow], description: 'Case-level evidence (not tied to a receipt line)' }) evidence!: Br12ReturnEvidenceRow[];
  @ApiProperty({ type: [Br12CustodyExceptionsRow] }) custody_exceptions!: Br12CustodyExceptionsRow[];
  @ApiProperty({ type: [AdvanceReplacementView] }) advance_replacements!: AdvanceReplacementView[];
  @ApiProperty({ type: [Br12CommunicationsRow] }) communications!: Br12CommunicationsRow[];
  @ApiProperty({ type: 'string', nullable: true, description: 'Why the case cannot close yet (br12_closure_blocker); null = closable or closed' })
  closure_blocker!: string | null;
  @ApiProperty({ type: ReturnSla }) sla!: ReturnSla;
  @ApiProperty({ type: ReturnConfigGates }) config!: ReturnConfigGates;
}

export class ReturnCaseRow {
  @ApiProperty({ format: 'uuid' }) id!: string;
  @ApiProperty({ type: 'string', nullable: true }) rma_number!: string | null;
  @ApiProperty() status!: string;
  @ApiProperty() case_type!: string;
  @ApiProperty({ format: 'uuid' }) customer_id!: string;
  @ApiProperty() customer_name!: string;
  @ApiProperty({ format: 'uuid' }) sales_order_id!: string;
  @ApiProperty() sales_order_number!: string;
  @ApiProperty({ type: 'string', format: 'date-time' }) registered_at!: string;
  @ApiProperty({ type: 'string', nullable: true, description: 'employees.full_name of the registrant' }) registered_by_name!: string | null;
  @ApiProperty({ type: 'integer' }) lines_count!: number;
  @dec('Σ requested qty') requested_qty!: string;
  @ApiProperty({ type: 'string', nullable: true }) closure_blocker!: string | null;
}

export class ReturnCasePage {
  @ApiProperty({ type: [ReturnCaseRow] }) rows!: ReturnCaseRow[];
  @ApiProperty({ type: 'integer' }) total!: number;
  @ApiProperty({ type: 'integer' }) page!: number;
  @ApiProperty({ type: 'integer' }) page_size!: number;
}

export class ReplacementOutwardDetail extends Br11ReplacementOutwardsRow {
  @ApiProperty() sales_order_number!: string;
  @ApiProperty() customer_name!: string;
  @ApiProperty({ type: 'string', nullable: true }) rma_number!: string | null;
}

export class SalesReturnCreditNote {
  @ApiProperty({ format: 'uuid' }) id!: string;
  @ApiProperty() credit_note_number!: string;
  @ApiProperty() reason_code!: string;
  @ApiProperty({ format: 'uuid' }) invoice_id!: string;
  @ApiProperty() invoice_number!: string;
  @ApiProperty({ format: 'uuid' }) customer_id!: string;
  @ApiProperty() total_paise!: string;
  @ApiProperty({ description: 'Refunds posted against THIS credit note (paise)' }) refunded_paise!: string;
  @ApiProperty({ description: 'total_paise - refunded_paise' }) credit_note_remaining_paise!: string;
  @ApiProperty({ description: 'Money received on the credited invoice (br08_invoices.amount_paid_paise)' }) invoice_paid_paise!: string;
  @ApiProperty({ description: 'Refunds already posted against ANY credit note of the invoice (paise)' }) invoice_refunded_paise!: string;
  @ApiProperty({
    description: 'What can be refunded now = max(0, min(credit_note_remaining_paise, invoice_paid_paise - invoice_refunded_paise)) '
      + '-- the same caps br08_guard_customer_refund enforces.',
  })
  refundable_paise!: string;
  @ApiProperty({ type: [Br08CreditNoteLinesRow] }) lines!: Br08CreditNoteLinesRow[];
  @ApiProperty({ type: [Br08CustomerRefundsRow] }) refunds!: Br08CustomerRefundsRow[];
  @ApiProperty({ type: 'object', additionalProperties: { type: 'string' }, description: 'employee id -> full name of each refund poster' })
  employee_names!: Record<string, string>;
}
