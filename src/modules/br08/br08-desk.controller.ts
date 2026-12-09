import { Controller, Get, Query, UseGuards } from '@nestjs/common';
import { ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import { ApiAuth, ApiStdErrors } from '../../common/swagger/api-docs';
import { RolesGuard } from '../../common/auth/roles.guard';
import { Roles } from '../../common/auth/roles.decorator';
import { Role } from '../../common/auth/roles.enum';
import { CurrentActor } from '../../common/auth/current-actor.decorator';
import { Actor } from '../purchase-desk/purchase-desk.service';
import { Br08DeskService } from './br08-desk.service';
import {
  BatchListPage, BatchListQueryDto, InvoiceQueueQueryDto, InvoiceRegisterPage, InvoiceRegisterQueryDto, ReadyJobsPage, ReadyJobsQueryDto,
  RepairInvoiceQueuePage,
} from './dto/br08-desk.dto';

/**
 * BR-08 desk reads for the repair dispatch / invoice / receipt screens (9 Dec 2026, no migration). Company from the token,
 * purchase-desk paging (`page`, `page_size` <= 100), csv filters, `search`; unknown params are 400. Read-only.
 */
@ApiTags('BR-08 Dispatch, Invoicing & Payment')
@ApiAuth()
@ApiStdErrors()
@Controller()
@UseGuards(RolesGuard)
export class Br08DeskController {
  constructor(private readonly svc: Br08DeskService) {}

  @Get('dispatch/ready-jobs')
  @Roles(Role.PURCHASE, Role.MANAGEMENT)
  @ApiOperation({
    summary: 'Jobs ready to dispatch: a BR-07 dispatch release, not cancelled, not yet on any dispatch batch',
    description: 'search: job no., customer name / code, JIN, assembly, serial. customer_id / job_id filter. Customer name, then '
      + 'release time. `waived` = a Sales no-charge waiver already closed the job (it can still be dispatched back).',
  })
  @ApiOkResponse({ type: ReadyJobsPage })
  readyJobs(@Query() q: ReadyJobsQueryDto, @CurrentActor() actor: Actor) { return this.svc.readyJobs(q, actor); }

  @Get('dispatch-batches')
  @Roles(Role.PURCHASE, Role.FINANCE, Role.MANAGEMENT)
  @ApiOperation({
    summary: 'Dispatch batch register (derived stage DRAFT / DISPATCHED / DELIVERED, challan, POD, per-job invoice state)',
    description: 'stage (csv), customer_id, job_id; search: challan no., customer, carrier / AWB, job no. Newest first. counts_by_stage '
      + 'over company + search + customer / job only.',
  })
  @ApiOkResponse({ type: BatchListPage })
  batches(@Query() q: BatchListQueryDto, @CurrentActor() actor: Actor) { return this.svc.batches(q, actor); }

  @Get('repair-invoice-queue')
  @Roles(Role.FINANCE, Role.MANAGEMENT)
  @ApiOperation({
    summary: 'Repair invoice queue: dispatched batches with at least one job that has no live invoice and no waiver',
    description: 'One invoice per dispatch batch (client-confirmed 26 Nov 2026). suggested_bill_kind = CASH_BILL when the customer has no '
      + 'GSTIN. Whether the invoice can actually be built (D6, quote composition, profile) is answered by POST /invoices/preview. '
      + 'search: challan no., customer, carrier, job no. Oldest dispatch first.',
  })
  @ApiOkResponse({ type: RepairInvoiceQueuePage })
  invoiceQueue(@Query() q: InvoiceQueueQueryDto, @CurrentActor() actor: Actor) { return this.svc.invoiceQueue(q, actor); }

  @Get('invoice-register')
  @Roles(Role.FINANCE, Role.MANAGEMENT)
  @ApiOperation({
    summary: 'Invoice register (repair + product, tax invoice + cash bill) with balance, overdue flag, jobs / challans / sales order',
    description: 'status / invoice_type / bill_kind (csv), customer_id, open (true = balance due). search: invoice no., customer, job no., '
      + 'challan no., sales order no. Newest issued first. counts_by_status ignores status / open. GET /invoices (raw rows) is unchanged.',
  })
  @ApiOkResponse({ type: InvoiceRegisterPage })
  invoiceRegister(@Query() q: InvoiceRegisterQueryDto, @CurrentActor() actor: Actor) { return this.svc.invoiceRegister(q, actor); }
}
