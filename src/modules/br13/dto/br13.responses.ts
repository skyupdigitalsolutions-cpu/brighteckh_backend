import { ApiProperty } from '@nestjs/swagger';
import {
  Br06GrnLinesRow, Br06GrnsRow, Br08SupplierApPostingsRow, Br13ApRequestsRow, Br13AuthorisationEventsRow, Br13CasesRow,
  Br13CommunicationsRow, Br13CustodyReleasesRow, Br13DisputesRow, Br13EngineerOpinionsRow, Br13EvidenceRow, Br13FormalClaimsRow,
  Br13InventoryPostingsRow, Br13OutwardLinesRow, Br13OutwardsRow, Br13RemediesRow, Br13SupplierAcknowledgementsRow,
} from '../../../common/swagger/rows.generated';

const dec = (description: string) => ApiProperty({ type: 'string', format: 'decimal', description });
const paise = (description: string) => ApiProperty({ type: 'string', description: `${description} (integer paise as a string)` });
const nstr = (description?: string) => ApiProperty({ type: 'string', nullable: true, description });

export class SupplierApRequestView extends Br13ApRequestsRow {
  @ApiProperty({ type: Br08SupplierApPostingsRow, nullable: true, description: 'Finance posting (BR-08 supplier-AP adapter); idempotency key omitted' })
  posting!: Br08SupplierApPostingsRow | null;
}

export class SupplierRemedyView extends Br13RemediesRow {
  @ApiProperty({ description: 'Verified against the owning rows: replacement GRN posted + accepted into MAIN_STORE, or Finance-posted AP entries covering the amount (+ write-off approval)' })
  done!: boolean;
  @ApiProperty({ type: [SupplierApRequestView] }) ap_requests!: SupplierApRequestView[];
}

export class ReplacementGrnView {
  @ApiProperty({ format: 'uuid' }) return_line_id!: string;
  @ApiProperty({ format: 'uuid' }) grn_id!: string;
  @ApiProperty() grn_number!: string;
  @ApiProperty({ format: 'date-time' }) received_at!: string;
  @ApiProperty({ format: 'uuid' }) grn_line_id!: string;
  @dec('Received on the replacement GRN') received_quantity!: string;
  @dec('Accepted (QC release) at post') accepted_quantity!: string;
  @ApiProperty({ type: 'string', format: 'date-time', nullable: true }) posted_at!: string | null;
  @ApiProperty({ type: 'string', format: 'uuid', nullable: true }) main_store_movement_ref!: string | null;
  @ApiProperty({ description: 'Usable stock: posted, accepted > 0 and the ledger receipt into MAIN_STORE exists' }) available!: boolean;
}

export class SupplierReturnLineView {
  @ApiProperty({ format: 'uuid', description: 'Case line id (remedies, engineer opinion, defect photos)' }) id!: string;
  @ApiProperty({ format: 'uuid' }) company_id!: string;
  @ApiProperty({ format: 'uuid' }) case_id!: string;
  @ApiProperty() reason_code!: string;
  @ApiProperty() narrative!: string;
  @ApiProperty({ format: 'uuid', description: 'BR-06 return line id = source identity (outwards, replacement GRN)' }) return_line_id!: string;
  @ApiProperty({ type: 'integer' }) line_no!: number;
  @ApiProperty({ format: 'uuid' }) source_grn_line_id!: string;
  @ApiProperty({ format: 'uuid' }) po_line_id!: string;
  @ApiProperty({ format: 'uuid' }) item_id!: string;
  @ApiProperty() item_code!: string;
  @ApiProperty() item_name!: string;
  @ApiProperty() uom!: string;
  @ApiProperty({ enum: ['MAIN_STORE', 'QUARANTINE', 'UNPOSTED', 'NOT_RECEIVED'] }) source_location!: string;
  @dec('Return quantity') qty!: string;
  @ApiProperty({ enum: ['REQUESTED', 'AUTHORISED', 'SHIPPED', 'REJECTED', 'CANCELLED'], description: 'BR-06 return line status' }) status!: string;
  @nstr('Active ledger reservation holding MAIN_STORE stock for this return') reservation_id!: string | null;
  @nstr('Return line of the earlier case whose replacement GRN this line returns (wrong replacement)') linked_from_return_line_id!: string | null;
  @dec('PO unit price (rupees, no tax on PO lines)') po_unit_price!: string;
  @dec('Handed over to the supplier (custody moved)') handed_over_qty!: string;
  @dec('Supplier accepted') supplier_accepted_qty!: string;
  @dec('Supplier rejected') supplier_rejected_qty!: string;
  @dec('Supplier disputed') supplier_disputed_qty!: string;
  @dec('Σ remedy quantity') remedied_qty!: string;
  @ApiProperty({ enum: ['NONE', 'PARTIAL', 'FULL'], description: 'FULL only when the whole return qty is handed over AND acknowledged' }) ack_status!: string;
  @ApiProperty({ type: [Br13EvidenceRow] }) evidence!: Br13EvidenceRow[];
  @ApiProperty({ type: [Br13EngineerOpinionsRow] }) engineer_opinions!: Br13EngineerOpinionsRow[];
  @ApiProperty({ type: [SupplierRemedyView] }) remedies!: SupplierRemedyView[];
  @ApiProperty({ type: [ReplacementGrnView] }) replacement_grns!: ReplacementGrnView[];
}

export class SupplierOutwardLineView extends Br13OutwardLinesRow {
  @ApiProperty({ type: [Br13EvidenceRow] }) packing_photos!: Br13EvidenceRow[];
  @ApiProperty({ type: Br13InventoryPostingsRow, nullable: true, description: 'Posted stock: ledger request + journal id (acknowledgement)' })
  ledger_posting!: Br13InventoryPostingsRow | null;
  @ApiProperty({ type: Br13CustodyReleasesRow, nullable: true, description: 'Unposted goods: custody release (no stock movement)' })
  custody_release!: Br13CustodyReleasesRow | null;
  @ApiProperty({ type: [Br13SupplierAcknowledgementsRow] }) acknowledgements!: Br13SupplierAcknowledgementsRow[];
}

export class SupplierOutwardView extends Br13OutwardsRow {
  @ApiProperty({ type: [SupplierOutwardLineView] }) lines!: SupplierOutwardLineView[];
}

export class SupplierReturnSla {
  @ApiProperty({ enum: ['PENDING_CONFIG'] }) status!: string;
  @ApiProperty() reason!: string;
}

export class SupplierReturnConfigGates {
  @nstr('company_policy_config.supplier_return_authority_role (null = authorisation BLOCKED)') return_authority_role!: string | null;
  @nstr('supplier_refund_authority_role = AP officer (null = invoice registration + AP posting BLOCKED)') ap_authority_role!: string | null;
  @nstr('supplier_writeoff_authority_role (null = PARTIAL_SETTLEMENT BLOCKED)') writeoff_authority_role!: string | null;
  @ApiProperty({ type: 'boolean', nullable: true, description: 'canonical_supplier_master_live (not true = formal claim + AP requests BLOCKED)' })
  canonical_supplier_master_live!: boolean | null;
  @ApiProperty({ type: 'integer', nullable: true }) supplier_return_window_min_days!: number | null;
  @ApiProperty({ type: 'integer', nullable: true }) supplier_return_window_max_days!: number | null;
  @ApiProperty({ description: 'Always false: no universal supplier window is enforced (13A-04)' }) return_window_enforced!: boolean;
}

export class SupplierReturnDetail extends Br13CasesRow {
  @ApiProperty({ type: 'string', nullable: true, description: 'employees.full_name of registered_by_id' }) registered_by_name!: string | null;
  @ApiProperty({ type: 'string', nullable: true, description: 'employees.full_name of decided_by_id' }) decided_by_name!: string | null;
  @ApiProperty({ type: 'string', nullable: true, description: 'employees.full_name of closed_by_id' }) closed_by_name!: string | null;
  @ApiProperty({ type: 'object', additionalProperties: { type: 'string' },
    description: 'employee id -> full name for EVERY actor id in this response (registered / decided / received / verified / inspected / requested / issued / posted / recorded / closed by …)' })
  employee_names!: Record<string, string>;
  @ApiProperty() po_number!: string;
  @ApiProperty() currency_code!: string;
  @ApiProperty() grn_number!: string;
  @ApiProperty({ type: [SupplierReturnLineView] }) lines!: SupplierReturnLineView[];
  @ApiProperty({ type: [Br13AuthorisationEventsRow] }) authorisation_events!: Br13AuthorisationEventsRow[];
  @ApiProperty({ type: [Br13EvidenceRow], description: 'Case-level evidence (not tied to a line / outward line)' }) evidence!: Br13EvidenceRow[];
  @ApiProperty({ type: Br13FormalClaimsRow, nullable: true }) formal_claim!: Br13FormalClaimsRow | null;
  @ApiProperty({ type: [SupplierOutwardView] }) outwards!: SupplierOutwardView[];
  @ApiProperty({ enum: ['NONE', 'PARTIAL', 'FULL'], description: 'Derived over physical lines; a partial acknowledgement never marks the case FULL' })
  supplier_ack_status!: string;
  @ApiProperty({ type: [Br13DisputesRow] }) disputes!: Br13DisputesRow[];
  @ApiProperty({ type: [Br13CommunicationsRow] }) communications!: Br13CommunicationsRow[];
  @ApiProperty({ type: [SupplierApRequestView] }) ap_requests!: SupplierApRequestView[];
  @nstr('Why the case cannot close yet (br13_closure_blocker); null = closable, or not AUTHORISED') closure_blocker!: string | null;
  @nstr('Why a formal claim / AP request is blocked (Supplier Master gate); null = allowed') formal_claim_blocker!: string | null;
  @ApiProperty({ type: SupplierReturnSla }) sla!: SupplierReturnSla;
  @ApiProperty({ type: SupplierReturnConfigGates }) config!: SupplierReturnConfigGates;
}

export class SupplierReturnRow {
  @ApiProperty({ format: 'uuid' }) id!: string;
  @nstr('SRN-<CODE>-000001, assigned at authorisation') case_number!: string | null;
  @ApiProperty() status!: string;
  @nstr() hold_reason!: string | null;
  @ApiProperty({ format: 'uuid' }) po_id!: string;
  @ApiProperty() po_number!: string;
  @ApiProperty({ format: 'uuid' }) source_grn_id!: string;
  @ApiProperty() grn_number!: string;
  @nstr() supplier_id!: string | null;
  @ApiProperty() supplier_name_snapshot!: string;
  @ApiProperty({ format: 'date-time' }) registered_at!: string;
  @nstr('employees.full_name of the registrant') registered_by_name!: string | null;
  @ApiProperty({ type: 'integer' }) lines_count!: number;
  @ApiProperty({ type: 'integer' }) open_disputes!: number;
  @nstr() closure_blocker!: string | null;
}

export class SupplierReturnPage {
  @ApiProperty({ type: [SupplierReturnRow] }) rows!: SupplierReturnRow[];
  @ApiProperty({ type: 'integer' }) total!: number;
  @ApiProperty({ type: 'integer' }) page!: number;
  @ApiProperty({ type: 'integer' }) page_size!: number;
}

export class SupplierMetrics {
  @ApiProperty({ enum: ['PENDING_SOURCE'] }) status!: string;
  @ApiProperty() reason!: string;
  @ApiProperty({ type: 'object', nullable: true, description: 'Always null until a source is approved' }) metrics!: null;
}

export class ReplacementGrn extends Br06GrnsRow {
  @ApiProperty({ type: [Br06GrnLinesRow] }) lines!: Br06GrnLinesRow[];
}

export class SupplierInvoiceView {
  @ApiProperty({ type: String, nullable: true, description: "057: the PO's supplier reference (acknowledgement, Purchase), read-only" })
  po_supplier_reference!: string | null;
  @ApiProperty({ type: [String], description: "057: supplier quote number(s) the PO was raised from" }) po_supplier_quote_refs!: string[];
  @ApiProperty({ format: 'uuid' }) id!: string;
  @ApiProperty({ format: 'uuid' }) company_id!: string;
  @ApiProperty({ format: 'uuid' }) po_id!: string;
  @ApiProperty() po_number!: string;
  @nstr() supplier_id!: string | null;
  @ApiProperty() supplier_name_snapshot!: string;
  @ApiProperty() supplier_invoice_number!: string;
  @ApiProperty({ format: 'date' }) invoice_date!: string;
  @ApiProperty() currency_code!: string;
  @paise('Taxable value') taxable_paise!: string;
  @paise('Tax') tax_paise!: string;
  @paise('Invoice total') total_paise!: string;
  @paise('Paid to the supplier (Finance-entered)') paid_paise!: string;
  @ApiProperty() document_uri!: string;
  @ApiProperty({ format: 'uuid' }) registered_by_id!: string;
  @nstr() registered_by_name!: string | null;
  @ApiProperty({ format: 'date-time' }) registered_at!: string;
  @paise('Σ posted vendor credits') credited_paise!: string;
  @paise('Σ posted supplier refunds') refunded_paise!: string;
}

export class SupplierApInboxRow {
  @ApiProperty({ type: String, nullable: true, description: "057: the PO's supplier reference (acknowledgement, Purchase), read-only" })
  po_supplier_reference!: string | null;
  @ApiProperty({ type: [String], description: "057: supplier quote number(s) the PO was raised from" }) po_supplier_quote_refs!: string[];
  @ApiProperty() po_number!: string;
  @ApiProperty({ format: 'uuid' }) id!: string;
  @ApiProperty({ format: 'uuid' }) company_id!: string;
  @ApiProperty({ format: 'uuid' }) case_id!: string;
  @nstr() case_number!: string | null;
  @ApiProperty({ format: 'uuid' }) remedy_id!: string;
  @ApiProperty() remedy_kind!: string;
  @ApiProperty({ enum: ['VENDOR_CREDIT', 'SUPPLIER_REFUND'] }) request_kind!: string;
  @ApiProperty({ format: 'uuid' }) supplier_invoice_ref_id!: string;
  @ApiProperty() supplier_invoice_number!: string;
  @ApiProperty({ format: 'uuid' }) supplier_id!: string;
  @ApiProperty() supplier_name_snapshot!: string;
  @paise('Requested amount') amount_paise!: string;
  @ApiProperty() currency_code!: string;
  @paise('Line value cap at request time') line_basis_paise!: string;
  @ApiProperty({ enum: ['REQUESTED', 'POSTED'] }) status!: string;
  @ApiProperty({ format: 'uuid' }) requested_by_id!: string;
  @nstr() requested_by_name!: string | null;
  @ApiProperty({ format: 'date-time' }) requested_at!: string;
  @nstr('employees.full_name of the Finance poster') posted_by_name!: string | null;
  @ApiProperty({ type: Br08SupplierApPostingsRow, nullable: true }) posting!: Br08SupplierApPostingsRow | null;
}
