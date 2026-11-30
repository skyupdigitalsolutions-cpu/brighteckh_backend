import { Body, Controller, Get, Headers, Param, ParseUUIDPipe, Post, Query, UseGuards, applyDecorators } from '@nestjs/common';
import { ApiCreatedResponse, ApiExtension, ApiForbiddenResponse, ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import { ApiAuth, ApiIdempotencyKey, ApiStdErrors, ErrorResponse } from '../../common/swagger/api-docs';
import { RolesGuard } from '../../common/auth/roles.guard';
import { Roles } from '../../common/auth/roles.decorator';
import { Role } from '../../common/auth/roles.enum';
import { CurrentActor } from '../../common/auth/current-actor.decorator';
import { Br13Service } from './br13.service';
import {
  ApPostingDto, ApRequestDto, Br13ReasonDto, CloseSupplierReturnDto, CreateSupplierOutwardDto, EngineerOpinionDto, FormalClaimDto,
  HandoverOutwardDto, ListApRequestsQueryDto, ListSupplierInvoicesQueryDto, ListSupplierReturnsQueryDto, PackOutwardLineDto,
  RaiseDisputeDto, RegisterSupplierReturnDto, RemedyDto, ReplacementGrnDto, ResolveDisputeDto, SupplierAckDto,
  SupplierCommunicationDto, SupplierInvoiceDto, SupplierReturnDecisionDto, SupplierReturnEvidenceDto,
} from './dto/br13.dto';
import {
  ReplacementGrn, SupplierApInboxRow, SupplierInvoiceView, SupplierMetrics, SupplierReturnDetail, SupplierReturnPage,
} from './dto/br13.responses';

interface Actor { id: string; role: string; companyId: string }

/** A route whose approver is CLIENT-UNCONFIRMED config (checked in the DB), not a fixed @Roles(). */
const Configured = (what: string) => applyDecorators(
  ApiExtension('x-roles', [`CONFIGURED: ${what} (CLIENT-UNCONFIRMED; unset = blocked)`]),
  ApiForbiddenResponse({ description: `Caller lacks the configured role for ${what}`, type: ErrorResponse }),
);
const READ_ROLES = [Role.PURCHASE, Role.STORES_QUALITY, Role.ENGINEER, Role.FINANCE, Role.MANAGEMENT];
const Detail = (summary?: string) => applyDecorators(
  ...(summary ? [ApiOperation({ summary })] : []), ApiCreatedResponse({ type: SupplierReturnDetail }),
);

/**
 * BR-13 supplier returns & AP recovery (migration 032). Role split (RolesGuard here AND the DB functions):
 *   PURCHASE    register, evidence, formal claim, outwards (pack / photo / handover), supplier acknowledgements, disputes,
 *               remedies, AP requests, communications, closure
 *   configured  authorise / reject / hold (supplier_return_authority_role; never the registrant), partial-settlement
 *               approval (supplier_writeoff_authority_role, unseeded = blocked)
 *   ENGINEER    engineer opinion (needed on WARRANTY_DEFECT lines)
 *   STORES      replacement GRN (BR-06 route) + the normal GRN photo / post
 *   FINANCE     (configured supplier_refund_authority_role) supplier invoice + AP posting (BR-08 supplier-AP adapter)
 */
@ApiTags('BR-13 Supplier returns / AP recovery')
@ApiAuth()
@ApiStdErrors()
@Controller()
@UseGuards(RolesGuard)
export class Br13Controller {
  constructor(private readonly svc: Br13Service) {}

  // ---- 13A
  @Post('supplier-returns')
  @Roles(Role.PURCHASE)
  @Detail('Register a supplier return on an existing PO + its original GRN + source GRN lines (BR-06 eligible qty refused; ledger shortfall = ON_HOLD)')
  register(@Body() dto: RegisterSupplierReturnDto, @CurrentActor() a: Actor) { return this.svc.register(dto, a); }

  @Get('supplier-returns')
  @Roles(...READ_ROLES)
  @ApiOperation({ summary: 'Supplier return cases of the caller company (paginated; status, po_id, search)' })
  @ApiOkResponse({ type: SupplierReturnPage })
  list(@Query() q: ListSupplierReturnsQueryDto, @CurrentActor() a: Actor) { return this.svc.listCases(q, a); }

  @Get('supplier-returns/metrics')
  @Roles(Role.MANAGEMENT, Role.PURCHASE, Role.FINANCE)
  @ApiOperation({ summary: 'BR-10 supplier return / recovery metrics: PENDING_SOURCE (no approved KPI source yet)' })
  @ApiOkResponse({ type: SupplierMetrics })
  metrics() { return this.svc.metrics(); }

  @Get('supplier-returns/:id')
  @Roles(...READ_ROLES)
  @ApiOkResponse({ type: SupplierReturnDetail })
  get(@Param('id', ParseUUIDPipe) id: string, @CurrentActor() a: Actor) { return this.svc.getCase(id, a); }

  @Post('supplier-returns/:id/decision')
  @Configured('company_policy_config.supplier_return_authority_role')
  @Detail('Authorise (SRN number, BR-06 + ledger re-check under lock, MAIN_STORE reservation) / reject / hold. Never the registrant (maker-checker).')
  decide(@Param('id', ParseUUIDPipe) id: string, @Body() dto: SupplierReturnDecisionDto, @CurrentActor() a: Actor) { return this.svc.decide(id, dto, a); }

  @Post('supplier-returns/:id/cancel')
  @Roles(Role.PURCHASE)
  @Detail()
  cancel(@Param('id', ParseUUIDPipe) id: string, @Body() dto: Br13ReasonDto, @CurrentActor() a: Actor) { return this.svc.cancel(id, dto, a); }

  @Post('supplier-returns/:id/evidence')
  @Roles(Role.PURCHASE, Role.ENGINEER, Role.STORES_QUALITY)
  @Detail('Add evidence: DEFECT_PHOTO per line (mandatory before authorisation), PACKING_PHOTO per outward line (Purchase)')
  evidence(@Param('id', ParseUUIDPipe) id: string, @Body() dto: SupplierReturnEvidenceDto, @CurrentActor() a: Actor) { return this.svc.addEvidence(id, dto, a); }

  @Post('supplier-return-lines/:id/engineer-opinion')
  @Roles(Role.ENGINEER)
  @Detail('Engineer opinion on a case line (required before authorising a WARRANTY_DEFECT line)')
  opinion(@Param('id', ParseUUIDPipe) id: string, @Body() dto: EngineerOpinionDto, @CurrentActor() a: Actor) { return this.svc.engineerOpinion(id, dto, a); }

  @Post('supplier-returns/:id/formal-claim')
  @Roles(Role.PURCHASE)
  @Detail('Raise the formal supplier claim: BLOCKED until the canonical Supplier Master is live and the PO names an ACTIVE supplier')
  claim(@Param('id', ParseUUIDPipe) id: string, @Body() dto: FormalClaimDto, @CurrentActor() a: Actor) { return this.svc.formalClaim(id, dto, a); }

  // ---- 13B
  @Post('supplier-returns/:id/outwards')
  @Roles(Role.PURCHASE)
  @Detail('Create a DRAFT supplier outward (own VOUT-<CODE>-000001 series)')
  createOutward(@Param('id', ParseUUIDPipe) id: string, @Body() dto: CreateSupplierOutwardDto, @CurrentActor() a: Actor) { return this.svc.createOutward(id, dto, a); }

  @Post('supplier-outward-lines/:id/pack')
  @Roles(Role.PURCHASE)
  @Detail('Pack gate: part number = item code, qty = outward line qty, serial recorded')
  pack(@Param('id', ParseUUIDPipe) id: string, @Body() dto: PackOutwardLineDto, @CurrentActor() a: Actor) { return this.svc.pack(id, dto, a); }

  @Post('supplier-outwards/:id/handover')
  @Roles(Role.PURCHASE)
  @Detail('Actual collection: posted stock -> ledger SUPPLIER_RETURN movement (journal id stored); unposted goods -> custody release, no stock reversal')
  handover(@Param('id', ParseUUIDPipe) id: string, @Body() dto: HandoverOutwardDto, @CurrentActor() a: Actor) { return this.svc.handover(id, dto, a); }

  @Post('supplier-outwards/:id/cancel')
  @Roles(Role.PURCHASE)
  @Detail('Cancel a DRAFT outward')
  cancelOutward(@Param('id', ParseUUIDPipe) id: string, @Body() dto: Br13ReasonDto, @CurrentActor() a: Actor) { return this.svc.cancelOutward(id, dto, a); }

  @Post('supplier-outward-lines/:id/acknowledgements')
  @Roles(Role.PURCHASE)
  @Detail('Supplier acknowledgement per outward line (accepted / rejected / disputed qty; partial allowed; disputed opens a dispute)')
  ack(@Param('id', ParseUUIDPipe) id: string, @Body() dto: SupplierAckDto, @CurrentActor() a: Actor) { return this.svc.acknowledge(id, dto, a); }

  @Post('supplier-returns/:id/disputes')
  @Roles(Role.PURCHASE)
  @Detail()
  dispute(@Param('id', ParseUUIDPipe) id: string, @Body() dto: RaiseDisputeDto, @CurrentActor() a: Actor) { return this.svc.raiseDispute(id, dto, a); }

  @Post('supplier-return-disputes/:id/resolve')
  @Roles(Role.PURCHASE)
  @Detail()
  resolve(@Param('id', ParseUUIDPipe) id: string, @Body() dto: ResolveDisputeDto, @CurrentActor() a: Actor) { return this.svc.resolveDispute(id, dto, a); }

  // ---- 13C
  @Post('supplier-return-lines/:id/remedies')
  @Roles(Role.PURCHASE)
  @Detail('Record a line remedy (qty <= handed over; PARTIAL_SETTLEMENT blocked until a write-off authority is configured)')
  remedy(@Param('id', ParseUUIDPipe) id: string, @Body() dto: RemedyDto, @CurrentActor() a: Actor) { return this.svc.remedy(id, dto, a); }

  @Post('supplier-return-remedies/:id/approve-settlement')
  @Configured('company_policy_config.supplier_writeoff_authority_role')
  @Detail('Approve a PARTIAL_SETTLEMENT (never the recorder)')
  approve(@Param('id', ParseUUIDPipe) id: string, @CurrentActor() a: Actor) { return this.svc.approveSettlement(id, a); }

  @Post('supplier-return-remedies/:id/ap-requests')
  @Roles(Role.PURCHASE)
  @ApiIdempotencyKey()
  @Detail('Request the AP action (VENDOR_CREDIT / SUPPLIER_REFUND) against the ORIGINAL supplier invoice: PO / supplier / currency match, <= line value at the invoice tax ratio, credits <= invoice total, refunds <= paid. Needs the formal claim.')
  apRequest(@Param('id', ParseUUIDPipe) id: string, @Body() dto: ApRequestDto, @Headers('idempotency-key') idem: string, @CurrentActor() a: Actor) {
    return this.svc.requestAp(id, dto, idem, a);
  }

  @Post('supplier-returns/:id/communications')
  @Roles(Role.PURCHASE)
  @Detail('Record a supplier communication (correspondence is never payment)')
  comm(@Param('id', ParseUUIDPipe) id: string, @Body() dto: SupplierCommunicationDto, @CurrentActor() a: Actor) { return this.svc.communication(id, dto, a); }

  @Post('supplier-returns/:id/close')
  @Roles(Role.PURCHASE)
  @Detail('Close: every line resolved + verified, stock / custody settled, no open dispute, supplier communication, reviewer evidence. Never closes other modules.')
  close(@Param('id', ParseUUIDPipe) id: string, @Body() dto: CloseSupplierReturnDto, @CurrentActor() a: Actor) { return this.svc.close(id, dto, a); }
}

/** BR-06 adapter: a supplier replacement is a NEW GRN on the original PO line (normal photo / post / ledger receipt). */
@ApiTags('BR-06 Supplier replacement GRN (BR-13 adapter)')
@ApiAuth()
@ApiStdErrors()
@Controller('supplier-return-source-lines')
@UseGuards(RolesGuard)
export class SupplierReplacementGrnController {
  constructor(private readonly svc: Br13Service) {}

  @Post(':id/replacement-grn')
  @Roles(Role.STORES_QUALITY)
  @ApiOperation({ summary: 'Receive a supplier replacement for a BR-06 return line as a NEW GRN (qty <= replacement remedy qty - already received). Stock becomes available only after the normal photo + post (QC accepted -> MAIN_STORE) + ledger receipt.' })
  @ApiCreatedResponse({ type: ReplacementGrn })
  create(@Param('id', ParseUUIDPipe) id: string, @Body() dto: ReplacementGrnDto, @CurrentActor() a: Actor) { return this.svc.replacementGrn(id, dto, a); }
}

/** BR-08 supplier-AP adapter: original supplier invoices + Finance AP postings (separate from customer AR). */
@ApiTags('BR-08 Supplier AP (BR-13 adapter)')
@ApiAuth()
@ApiStdErrors()
@Controller()
@UseGuards(RolesGuard)
export class SupplierApController {
  constructor(private readonly svc: Br13Service) {}

  @Post('supplier-invoices')
  @Configured('company_policy_config.supplier_refund_authority_role')
  @ApiOperation({ summary: 'Register the original supplier invoice of a PO (Finance-entered; no AP module exists). Currency must equal the PO currency.' })
  @ApiCreatedResponse({ type: SupplierInvoiceView })
  register(@Body() dto: SupplierInvoiceDto, @CurrentActor() a: Actor) { return this.svc.registerInvoice(dto, a); }

  @Get('supplier-invoices')
  @Roles(Role.FINANCE, Role.PURCHASE, Role.MANAGEMENT)
  @ApiOkResponse({ type: [SupplierInvoiceView] })
  list(@Query() q: ListSupplierInvoicesQueryDto, @CurrentActor() a: Actor) { return this.svc.listInvoices(q, a); }

  @Get('supplier-ap-requests')
  @Roles(Role.FINANCE, Role.PURCHASE, Role.MANAGEMENT)
  @ApiOperation({ summary: 'AP requests (Finance inbox: REQUESTED first)' })
  @ApiOkResponse({ type: [SupplierApInboxRow] })
  requests(@Query() q: ListApRequestsQueryDto, @CurrentActor() a: Actor) { return this.svc.listApRequests(q, a); }

  @Post('supplier-ap-requests/:id/post')
  @Configured('company_policy_config.supplier_refund_authority_role')
  @ApiIdempotencyKey()
  @ApiOperation({ summary: 'Verify + post a vendor credit / supplier refund: company, supplier, original invoice, amount, currency, posted AP document ref (+ bank ref for a refund). Same key + same request = same posting; a used key = 409.' })
  @ApiCreatedResponse({ type: SupplierApInboxRow })
  post(@Param('id', ParseUUIDPipe) id: string, @Body() dto: ApPostingDto, @Headers('idempotency-key') idem: string, @CurrentActor() a: Actor) {
    return this.svc.postAp(id, dto, idem, a);
  }
}
