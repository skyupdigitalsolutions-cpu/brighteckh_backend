import { Body, Controller, Get, Headers, Param, ParseUUIDPipe, Post, Query, UseGuards, applyDecorators } from '@nestjs/common';
import { ApiCreatedResponse, ApiExtension, ApiForbiddenResponse, ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import { ApiAuth, ApiIdempotencyKey, ApiStdErrors, ErrorResponse } from '../../common/swagger/api-docs';
import { RolesGuard } from '../../common/auth/roles.guard';
import { Roles } from '../../common/auth/roles.decorator';
import { Role } from '../../common/auth/roles.enum';
import { CurrentActor } from '../../common/auth/current-actor.decorator';
import { Br12Service } from './br12.service';
import {
  AdvanceReplacementDto, ApproveRejectDto, CaseDecisionDto, ReturnCommunicationDto, CreateReplacementOutwardDto, CustodyExceptionDto,
  CustomerRefundDto, DispatchReplacementDto, DispositionDto, EvidenceDto, InspectionDto, IssueCreditNoteDto, LinkRepairJobDto,
  ListReturnCasesQueryDto, ReasonDto, RecordReceiptDto, RegisterReturnDto, ReplacementDeliveryDto,
} from './dto/br12.dto';
import { ReplacementOutwardDetail, ReturnCaseDetail, ReturnCasePage, SalesReturnCreditNote } from './dto/br12.responses';

interface Actor { id: string; role: string; companyId: string }

/** A route whose approver is CLIENT-UNCONFIRMED config (checked in the DB), not a fixed @Roles(). */
const Configured = (what: string) => applyDecorators(
  ApiExtension('x-roles', [`CONFIGURED: ${what} (CLIENT-UNCONFIRMED; unset = blocked)`]),
  ApiForbiddenResponse({ description: `Caller lacks the configured role for ${what}`, type: ErrorResponse }),
);
const READ_ROLES = [Role.SALES, Role.PURCHASE, Role.ENGINEER, Role.FINANCE, Role.MANAGEMENT];

/**
 * BR-12 customer returns / RMA for BR-11 product sales (migration 029). Role split (RolesGuard here AND the DB functions):
 *   SALES       register a return, customer communications, case evidence, advance-replacement request
 *   configured  RMA authorise / reject / hold (customer_return_authority_role), advance replacement (REPLACEMENT_APPROVAL),
 *               cross-company custody (cross_company_custody_authority_role, unseeded = blocked)
 *   PURCHASE    receipts + photos + verification (ledger), dispositions, remainder close, repair link, closure
 *   ENGINEER    technical inspection
 *   FINANCE     BR-08 SALES_RETURN credit note + customer refund (BR-08 owns both)
 */
@ApiTags('BR-12 Returns / RMA')
@ApiAuth()
@ApiStdErrors()
@Controller()
@UseGuards(RolesGuard)
export class Br12Controller {
  constructor(private readonly svc: Br12Service) {}

  // ---- 12A
  @Post('return-cases')
  @Roles(Role.SALES)
  @ApiOperation({ summary: 'Register a customer return request against an ORIGINAL BR-11 sales order (multi-line; qty <= delivered - already authorised)' })
  @ApiCreatedResponse({ type: ReturnCaseDetail })
  register(@Body() dto: RegisterReturnDto, @CurrentActor() a: Actor) { return this.svc.register(dto, a); }

  @Get('return-cases')
  @Roles(...READ_ROLES)
  @ApiOperation({ summary: 'Return cases of the caller company (paginated; status, search)' })
  @ApiOkResponse({ type: ReturnCasePage })
  list(@Query() q: ListReturnCasesQueryDto, @CurrentActor() a: Actor) { return this.svc.listCases(q, a); }

  @Get('return-cases/:id')
  @Roles(...READ_ROLES)
  @ApiOkResponse({ type: ReturnCaseDetail })
  get(@Param('id', ParseUUIDPipe) id: string, @CurrentActor() a: Actor) { return this.svc.getCase(id, a); }

  @Post('return-cases/:id/decision')
  @Configured('company_policy_config.customer_return_authority_role')
  @ApiOperation({ summary: 'Authorise (RMA number, return window, cumulative qty under SO-line lock) / reject / hold a return request' })
  @ApiCreatedResponse({ type: ReturnCaseDetail })
  decide(@Param('id', ParseUUIDPipe) id: string, @Body() dto: CaseDecisionDto, @CurrentActor() a: Actor) { return this.svc.decide(id, dto, a); }

  @Post('return-cases/:id/cancel')
  @Roles(Role.SALES, Role.PURCHASE)
  @ApiCreatedResponse({ type: ReturnCaseDetail })
  cancel(@Param('id', ParseUUIDPipe) id: string, @Body() dto: ReasonDto, @CurrentActor() a: Actor) { return this.svc.cancel(id, dto, a); }

  @Post('return-cases/:id/evidence')
  @Roles(Role.SALES, Role.PURCHASE, Role.ENGINEER)
  @ApiOperation({ summary: 'Add evidence (RECEIPT_PHOTO = Purchase, on a receipt line of this case)' })
  @ApiCreatedResponse({ type: ReturnCaseDetail })
  evidence(@Param('id', ParseUUIDPipe) id: string, @Body() dto: EvidenceDto, @CurrentActor() a: Actor) { return this.svc.addEvidence(id, dto, a); }

  @Post('return-evidence/:id/remove')
  @Roles(Role.PURCHASE)
  @ApiOperation({ summary: 'Remove a receipt / customer photo (never the last photo of a verified receipt line)' })
  @ApiCreatedResponse({ type: ReturnCaseDetail })
  removeEvidence(@Param('id', ParseUUIDPipe) id: string, @CurrentActor() a: Actor) { return this.svc.removeEvidence(id, a); }

  @Post('return-cases/:id/communications')
  @Roles(Role.SALES)
  @ApiCreatedResponse({ type: ReturnCaseDetail })
  communicate(@Param('id', ParseUUIDPipe) id: string, @Body() dto: ReturnCommunicationDto, @CurrentActor() a: Actor) { return this.svc.communicate(id, dto, a); }

  // ---- 12B
  @Post('return-cases/:id/custody-exceptions')
  @Roles(Role.PURCHASE)
  @ApiOperation({ summary: 'Request a cross-company custody exception (another company physically receives the goods)' })
  @ApiCreatedResponse({ type: ReturnCaseDetail })
  custody(@Param('id', ParseUUIDPipe) id: string, @Body() dto: CustodyExceptionDto, @CurrentActor() a: Actor) { return this.svc.requestCustody(id, dto, a); }

  @Post('return-custody-exceptions/:id/decision')
  @Configured('company_policy_config.cross_company_custody_authority_role')
  @ApiCreatedResponse({ type: ReturnCaseDetail })
  decideCustody(@Param('id', ParseUUIDPipe) id: string, @Body() dto: ApproveRejectDto, @CurrentActor() a: Actor) { return this.svc.decideCustody(id, dto, a); }

  @Post('return-cases/:id/receipts')
  @Roles(Role.PURCHASE)
  @ApiOperation({ summary: 'Record a (partial) physical return receipt RREC-<CODE>-000001: only THIS RMA\'s lines, no over-receipt' })
  @ApiCreatedResponse({ type: ReturnCaseDetail })
  receipt(@Param('id', ParseUUIDPipe) id: string, @Body() dto: RecordReceiptDto, @CurrentActor() a: Actor) { return this.svc.recordReceipt(id, dto, a); }

  @Post('return-receipts/:id/verify')
  @Roles(Role.PURCHASE)
  @ApiOperation({ summary: 'Verify a receipt: a photo per line, then ledger RECEIPT into QUARANTINE (idempotent); lines QUARANTINED on acknowledgement' })
  @ApiCreatedResponse({ type: ReturnCaseDetail })
  verify(@Param('id', ParseUUIDPipe) id: string, @CurrentActor() a: Actor) { return this.svc.verifyReceipt(id, a); }

  @Post('return-receipt-lines/:id/inspection')
  @Roles(Role.ENGINEER)
  @ApiCreatedResponse({ type: ReturnCaseDetail })
  inspect(@Param('id', ParseUUIDPipe) id: string, @Body() dto: InspectionDto, @CurrentActor() a: Actor) { return this.svc.inspect(id, dto, a); }

  @Post('return-lines/:id/close-remainder')
  @Roles(Role.PURCHASE)
  @ApiOperation({ summary: 'Close the unreceived remainder of an authorised line (customer will not send it)' })
  @ApiCreatedResponse({ type: ReturnCaseDetail })
  closeRemainder(@Param('id', ParseUUIDPipe) id: string, @Body() dto: ReasonDto, @CurrentActor() a: Actor) { return this.svc.closeRemainder(id, dto, a); }

  // ---- 12C
  @Post('return-receipt-lines/:id/dispositions')
  @Roles(Role.PURCHASE)
  @ApiOperation({ summary: 'Disposition of quarantined + inspected goods: RESTOCK / REJECT post to the ledger; CREDIT / REFUND need a live BR-08 invoice; REPLACE / REPAIR_INWARD open the handoff' })
  @ApiCreatedResponse({ type: ReturnCaseDetail })
  dispose(@Param('id', ParseUUIDPipe) id: string, @Body() dto: DispositionDto, @CurrentActor() a: Actor) { return this.svc.dispose(id, dto, a); }

  @Post('return-lines/:id/advance-replacements')
  @Roles(Role.SALES, Role.PURCHASE)
  @ApiOperation({ summary: 'Request an advance replacement (before the return arrives): an exception, blocked by default' })
  @ApiCreatedResponse({ type: ReturnCaseDetail })
  advance(@Param('id', ParseUUIDPipe) id: string, @Body() dto: AdvanceReplacementDto, @CurrentActor() a: Actor) {
    return this.svc.requestAdvanceReplacement(id, dto, a);
  }

  @Post('return-advance-replacements/:id/decision')
  @Configured('br09_authority_config.REPLACEMENT_APPROVAL')
  @ApiCreatedResponse({ type: ReturnCaseDetail })
  decideAdvance(@Param('id', ParseUUIDPipe) id: string, @Body() dto: ApproveRejectDto, @CurrentActor() a: Actor) {
    return this.svc.decideAdvanceReplacement(id, dto, a);
  }

  @Post('return-credit-requests/:id/issue-credit-note')
  @Roles(Role.FINANCE)
  @ApiOperation({ summary: 'Finance issues the BR-08 SALES_RETURN credit note (partial, line-based, same CN series) for a CREDIT / REFUND disposition' })
  @ApiCreatedResponse({ type: ReturnCaseDetail })
  issueCreditNote(@Param('id', ParseUUIDPipe) id: string, @Body() dto: IssueCreditNoteDto, @CurrentActor() a: Actor) {
    return this.svc.issueCreditNote(id, dto, a);
  }

  @Post('return-repair-links/:id/link')
  @Roles(Role.PURCHASE)
  @ApiOperation({ summary: 'Link the NEW BR-02 job of a genuine repair inward (BR-12 never creates a JIN / Job)' })
  @ApiCreatedResponse({ type: ReturnCaseDetail })
  linkRepair(@Param('id', ParseUUIDPipe) id: string, @Body() dto: LinkRepairJobDto, @CurrentActor() a: Actor) { return this.svc.linkRepairJob(id, dto, a); }

  @Post('return-cases/:id/close')
  @Roles(Role.PURCHASE)
  @ApiOperation({ summary: 'Close: every line terminal, every handoff verified against ledger / BR-11 / BR-08 / BR-02, outcome communicated. Never changes the sales order or invoices.' })
  @ApiCreatedResponse({ type: ReturnCaseDetail })
  close(@Param('id', ParseUUIDPipe) id: string, @Body() dto: ReasonDto, @CurrentActor() a: Actor) { return this.svc.close(id, dto, a); }
}

/** BR-11 adapter: replacement outwards (separate from sales-order outwards; ROUT-<CODE>-000001; ledger reserve + ISSUE). */
@ApiTags('BR-11 Replacement outwards (BR-12 adapter)')
@ApiAuth()
@ApiStdErrors()
@Controller('replacement-outwards')
@UseGuards(RolesGuard)
export class ReplacementOutwardsController {
  constructor(private readonly svc: Br12Service) {}

  @Post()
  @Roles(Role.PURCHASE)
  @ApiOperation({ summary: 'Create a DRAFT replacement outward for an RMA replacement request (customer / item / qty from the original line)' })
  @ApiCreatedResponse({ type: ReplacementOutwardDetail })
  create(@Body() dto: CreateReplacementOutwardDto, @CurrentActor() a: Actor) { return this.svc.createReplacementOutward(dto, a); }

  @Get(':id')
  @Roles(...READ_ROLES)
  @ApiOkResponse({ type: ReplacementOutwardDetail })
  get(@Param('id', ParseUUIDPipe) id: string, @CurrentActor() a: Actor) { return this.svc.getReplacementOutward(id, a); }

  @Post(':id/dispatch')
  @Roles(Role.PURCHASE)
  @ApiOperation({ summary: 'Dispatch: packing photo + custody evidence, then reserve (confirmed stock) + ISSUE out of MAIN_STORE through the ledger' })
  @ApiCreatedResponse({ type: ReplacementOutwardDetail })
  dispatch(@Param('id', ParseUUIDPipe) id: string, @Body() dto: DispatchReplacementDto, @CurrentActor() a: Actor) {
    return this.svc.dispatchReplacementOutward(id, dto, a);
  }

  @Post(':id/delivery')
  @Roles(Role.PURCHASE)
  @ApiCreatedResponse({ type: ReplacementOutwardDetail })
  delivery(@Param('id', ParseUUIDPipe) id: string, @Body() dto: ReplacementDeliveryDto, @CurrentActor() a: Actor) {
    return this.svc.recordReplacementDelivery(id, dto, a);
  }
}

/** BR-08 adapter: SALES_RETURN credit notes (read) + customer refunds. BR-08 owns both documents. */
@ApiTags('BR-08 Sales-return credit notes + refunds (BR-12 adapter)')
@ApiAuth()
@ApiStdErrors()
@Controller('credit-notes')
@UseGuards(RolesGuard)
export class SalesReturnCreditNotesController {
  constructor(private readonly svc: Br12Service) {}

  @Get(':id/sales-return')
  @Roles(Role.FINANCE, Role.MANAGEMENT, Role.PURCHASE, Role.SALES)
  @ApiOperation({ summary: 'A SALES_RETURN credit note with its lines, posted refunds and the refundable balance' })
  @ApiOkResponse({ type: SalesReturnCreditNote })
  get(@Param('id', ParseUUIDPipe) id: string, @CurrentActor() a: Actor) { return this.svc.getSalesReturnCreditNote(id, a); }

  @Post(':id/refunds')
  @Roles(Role.FINANCE)
  @ApiIdempotencyKey()
  @ApiOperation({ summary: 'Post a customer refund against a SALES_RETURN credit note: Σ refunds <= credit-note total AND <= the money actually received on the invoice (paid less refunds already posted), customer must match, idempotent on the key (same key + same refund = same result; different refund = 409)' })
  @ApiCreatedResponse({ type: SalesReturnCreditNote })
  refund(@Param('id', ParseUUIDPipe) id: string, @Body() dto: CustomerRefundDto, @Headers('idempotency-key') idem: string,
    @CurrentActor() a: Actor) { return this.svc.postRefund(id, dto, idem, a); }
}
