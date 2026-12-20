import { Body, Controller, Get, Param, ParseUUIDPipe, Post, Query, UseGuards } from '@nestjs/common';
import { ApiCreatedResponse, ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import { ApiAuth, ApiStdErrors } from '../../common/swagger/api-docs';
import { RolesGuard } from '../../common/auth/roles.guard';
import { Roles } from '../../common/auth/roles.decorator';
import { Role } from '../../common/auth/roles.enum';
import { CurrentActor } from '../../common/auth/current-actor.decorator';
import { OutsourcingService } from './outsourcing.service';
import {
  CancelOutsourcingDto, CreateOutsourcingDto, JobCostSummary, JobOutsourcingState, OutsourcingDetail, OutsourcingListQueryDto,
  OutsourcingPage, OutsourcingProgressDto, ReceiveOutsourcingDto, ShipOutsourcingDto, VendorInvoiceDto,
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
  @ApiOperation({ summary: 'Plan sending a job to an external vendor (vendor = service subcontractor, reason, expected return date, agreed cost)' })
  @ApiCreatedResponse({ type: OutsourcingDetail })
  plan(@Param('id', ParseUUIDPipe) id: string, @Body() dto: CreateOutsourcingDto, @CurrentActor() a: Actor) {
    return this.svc.plan(id, dto, a);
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
}
