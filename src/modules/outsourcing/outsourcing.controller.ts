import { Body, Controller, Get, Param, ParseUUIDPipe, Patch, Post, Query, UseGuards } from '@nestjs/common';
import { ApiCreatedResponse, ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import { ApiAuth, ApiStdErrors } from '../../common/swagger/api-docs';
import { RolesGuard } from '../../common/auth/roles.guard';
import { Roles } from '../../common/auth/roles.decorator';
import { Role } from '../../common/auth/roles.enum';
import { CurrentActor } from '../../common/auth/current-actor.decorator';
import { OutsourcingService } from './outsourcing.service';
import {
  CancelOutsourcingDto, CreateExternalEngineerDto, CreateExternalWorkDto, CreateOutsourcingDto, EngineerWorkQueryDto, EngineerWorkSummary,
  ExternalWorkList, ExternalEngineerListQueryDto, ExternalEngineerPage,
  ExternalEngineerRow, JobCostSummary, JobOutsourcingState, OutsourcingDetail, OutsourcingListQueryDto,
  OutsourcingPage, OutsourcingProgressDto, ReceiveOutsourcingDto, ShipOutsourcingDto, UpdateExternalEngineerDto, VendorInvoiceDto,
} from './dto/outsourcing.dto';

interface Actor { id: string; role: string; companyId: string }

/**
 * Send a repair job to an external vendor (migration 052). Every write is PURCHASE; MANAGEMENT reads without money.
 * Flow: plan (PLANNED) -> ship (job-work challan on the BR-08 DC series, SENT, job OUTSOURCED) -> in progress -> receive back
 * (RECEIVED_BACK, job back to its previous status: repair report -> test -> dispatch -> invoice) ; vendor invoice any time after
 * the ship-out; cancel only before it. Each step writes an audit row (BR02_OUTSOURCE_*) that raises the alerts.
 */
@ApiTags('BR-02 External vendor (outsourcing)')
@ApiAuth()
@ApiStdErrors()
@Controller()
@UseGuards(RolesGuard)
export class OutsourcingController {
  constructor(private readonly svc: OutsourcingService) {}

  @Post('jobs/:id/outsourcing')
  @Roles(Role.PURCHASE)
  @ApiOperation({ summary: 'Plan sending a job to an external vendor (vendor = service subcontractor, reason, expected return date, agreed cost). With external_engineer_id = assign the job to that external engineer (their vendor).' })
  @ApiCreatedResponse({ type: OutsourcingDetail })
  plan(@Param('id', ParseUUIDPipe) id: string, @Body() dto: CreateOutsourcingDto, @CurrentActor() a: Actor) {
    return this.svc.plan(id, dto, a);
  }

  // ---------------------------------------------------------------- external engineers (053)
  @Get('external-engineers')
  @Roles(Role.PURCHASE, Role.MANAGEMENT)
  @ApiOperation({ summary: 'External / subcontract engineers (Purchase-managed): active, vendor_id, search (name, code, mobile, vendor, skills), paging' })
  @ApiOkResponse({ type: ExternalEngineerPage })
  listEngineers(@Query() q: ExternalEngineerListQueryDto, @CurrentActor() a: Actor) { return this.svc.listEngineers(q, a); }

  @Get('external-engineers/:id')
  @Roles(Role.PURCHASE, Role.MANAGEMENT)
  @ApiOkResponse({ type: ExternalEngineerRow })
  getEngineer(@Param('id', ParseUUIDPipe) id: string, @CurrentActor() a: Actor) { return this.svc.getEngineer(id, a); }

  @Post('external-engineers')
  @Roles(Role.PURCHASE)
  @ApiOperation({ summary: 'Add an external engineer (name, mobile, email, linked vendor = active service subcontractor, skills)' })
  @ApiCreatedResponse({ type: ExternalEngineerRow })
  createEngineer(@Body() dto: CreateExternalEngineerDto, @CurrentActor() a: Actor) { return this.svc.createEngineer(dto, a); }

  @Patch('external-engineers/:id')
  @Roles(Role.PURCHASE)
  @ApiOperation({ summary: 'Edit an external engineer or mark them inactive (omitted fields unchanged)' })
  @ApiOkResponse({ type: ExternalEngineerRow })
  updateEngineer(@Param('id', ParseUUIDPipe) id: string, @Body() dto: UpdateExternalEngineerDto, @CurrentActor() a: Actor) {
    return this.svc.updateEngineer(id, dto, a);
  }

  @Get('jobs/:id/outsourcing')
  @Roles(Role.PURCHASE, Role.MANAGEMENT)
  @ApiOperation({ summary: "The job's send-outs (newest first) + why a new one cannot be planned now" })
  @ApiOkResponse({ type: JobOutsourcingState })
  forJob(@Param('id', ParseUUIDPipe) id: string, @CurrentActor() a: Actor) { return this.svc.forJob(id, a); }

  @Get('jobs/:id/cost')
  @Roles(Role.PURCHASE)
  @ApiOperation({ summary: 'Job cost: supplier PO cost + external vendor cost, and the provisional margin' })
  @ApiOkResponse({ type: JobCostSummary })
  jobCost(@Param('id', ParseUUIDPipe) id: string, @CurrentActor() a: Actor) { return this.svc.jobCost(id, a); }

  @Get('outsourcings')
  @Roles(Role.PURCHASE, Role.MANAGEMENT)
  @ApiOperation({ summary: 'Outsourced jobs register: status csv, overdue, vendor_id, job_id, search (job, vendor, customer, challan, serial), paging' })
  @ApiOkResponse({ type: OutsourcingPage })
  list(@Query() q: OutsourcingListQueryDto, @CurrentActor() a: Actor) { return this.svc.list(q, a); }

  @Get('outsourcings/:id')
  @Roles(Role.PURCHASE, Role.MANAGEMENT)
  @ApiOperation({ summary: 'One send-out with the vendor challan snapshots (print payload)' })
  @ApiOkResponse({ type: OutsourcingDetail })
  get(@Param('id', ParseUUIDPipe) id: string, @CurrentActor() a: Actor) { return this.svc.get(id, a); }

  @Post('outsourcings/:id/ship')
  @Roles(Role.PURCHASE)
  @ApiOperation({ summary: 'Ship to the vendor: issues the job-work delivery challan (DC series), status SENT, job OUTSOURCED' })
  @ApiCreatedResponse({ type: OutsourcingDetail })
  ship(@Param('id', ParseUUIDPipe) id: string, @Body() dto: ShipOutsourcingDto, @CurrentActor() a: Actor) { return this.svc.ship(id, dto, a); }

  @Post('outsourcings/:id/in-progress')
  @Roles(Role.PURCHASE)
  @ApiOperation({ summary: 'The vendor has started work (SENT -> IN_PROGRESS)' })
  @ApiCreatedResponse({ type: OutsourcingDetail })
  inProgress(@Param('id', ParseUUIDPipe) id: string, @Body() dto: OutsourcingProgressDto, @CurrentActor() a: Actor) {
    return this.svc.markInProgress(id, dto, a);
  }

  @Post('outsourcings/:id/receive')
  @Roles(Role.PURCHASE)
  @ApiOperation({ summary: 'Received back from the vendor: the job returns to its previous status and re-enters the normal flow' })
  @ApiCreatedResponse({ type: OutsourcingDetail })
  receive(@Param('id', ParseUUIDPipe) id: string, @Body() dto: ReceiveOutsourcingDto, @CurrentActor() a: Actor) {
    return this.svc.receive(id, dto, a);
  }

  @Post('outsourcings/:id/vendor-invoice')
  @Roles(Role.PURCHASE)
  @ApiOperation({ summary: 'Record the vendor invoice (once, after the ship-out): its amount becomes the external cost of the job' })
  @ApiCreatedResponse({ type: OutsourcingDetail })
  vendorInvoice(@Param('id', ParseUUIDPipe) id: string, @Body() dto: VendorInvoiceDto, @CurrentActor() a: Actor) {
    return this.svc.recordVendorInvoice(id, dto, a);
  }

  @Post('outsourcings/:id/cancel')
  @Roles(Role.PURCHASE)
  @ApiOperation({ summary: 'Cancel a send-out that has not been shipped (reason)' })
  @ApiCreatedResponse({ type: OutsourcingDetail })
  cancel(@Param('id', ParseUUIDPipe) id: string, @Body() dto: CancelOutsourcingDto, @CurrentActor() a: Actor) {
    return this.svc.cancel(id, dto, a);
  }

  // ---------------------------------------------------------------- 062: external engineer work entered by Purchase
  @Get('outsourcings/:id/work-entries')
  @Roles(Role.PURCHASE, Role.MANAGEMENT)
  @ApiOperation({ summary: "The external engineer's work on this send-out (inspection, material needs, repair result, photos), oldest first" })
  @ApiOkResponse({ type: ExternalWorkList })
  listWork(@Param('id', ParseUUIDPipe) id: string, @CurrentActor() a: Actor) { return this.svc.listWork(id, a); }

  @Post('outsourcings/:id/work-entries')
  @Roles(Role.PURCHASE)
  @ApiOperation({ summary: "PURCHASE: record the external engineer's work on their behalf (they have no login). Append-only; attributed to the send-out's named external engineer. Audit BR02_EXTERNAL_WORK_RECORDED." })
  @ApiCreatedResponse({ type: ExternalWorkList })
  recordWork(@Param('id', ParseUUIDPipe) id: string, @Body() dto: CreateExternalWorkDto, @CurrentActor() a: Actor) {
    return this.svc.recordWork(id, dto, a);
  }

  @Get('management/engineer-work')
  @Roles(Role.MANAGEMENT)
  @ApiOperation({ summary: 'MANAGEMENT: completed jobs by INTERNAL vs EXTERNAL engineers, per engineer, in a date range (one count per job; see basis)' })
  @ApiOkResponse({ type: EngineerWorkSummary })
  engineerWork(@Query() q: EngineerWorkQueryDto, @CurrentActor() a: Actor) { return this.svc.engineerWork(q, a); }
}
