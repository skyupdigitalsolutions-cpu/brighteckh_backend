import { Controller, Get, Query, UseGuards } from '@nestjs/common';
import { ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import { ApiAuth, ApiStdErrors } from '../../common/swagger/api-docs';
import { RolesGuard } from '../../common/auth/roles.guard';
import { Roles } from '../../common/auth/roles.decorator';
import { Role } from '../../common/auth/roles.enum';
import { CurrentActor } from '../../common/auth/current-actor.decorator';
import { Actor } from '../purchase-desk/purchase-desk.service';
import { Br09DeskService } from './br09-desk.service';
import {
  CnRequestListQueryDto, CnRequestPage, CustomerJobsPage, CustomerJobsQueryDto, EngineerAssessmentsPage, EngineerAssessmentsQueryDto,
  RepeatCandidatesPage, RepeatCandidatesQueryDto, SupportCaseListPage, SupportCaseListQueryDto,
} from './dto/br09-desk.dto';

/**
 * BR-09 desk reads for the warranty / support-case screens (9 Dec 2026, no migration). Company from the token, purchase-desk paging
 * (`page`, `page_size` <= 100), csv filters, `search`; unknown params are 400. Read-only. GET /support-cases (raw rows) is unchanged.
 */
@ApiTags('BR-09 After-Sales & Warranty')
@ApiAuth()
@ApiStdErrors()
@Controller()
@UseGuards(RolesGuard)
export class Br09DeskController {
  constructor(private readonly svc: Br09DeskService) {}

  @Get('support-desk/cases')
  @Roles(Role.SALES, Role.PURCHASE, Role.FINANCE, Role.MANAGEMENT)
  @ApiOperation({
    summary: 'Support-case register: customer, original job, warranty, repeat jobs, current decision, open credit-note requests, closure blocker',
    description: 'status / warranty_status (csv), unmatched (true = no original job yet). search: case no., customer, contact, original job no., '
      + 'customer reference. Open cases first (CRITICAL, URGENT, NORMAL), then newest. counts_by_status over company + search only.',
  })
  @ApiOkResponse({ type: SupportCaseListPage })
  cases(@Query() q: SupportCaseListQueryDto, @CurrentActor() actor: Actor) { return this.svc.cases(q, actor); }

  @Get('support-desk/customer-jobs')
  @Roles(Role.SALES, Role.PURCHASE, Role.FINANCE)
  @ApiOperation({
    summary: "A customer's dispatched repair jobs with challan, proof of delivery and advisory warranty (picker for the original / failed job)",
    description: 'customer_id or case_id (the case customer) is required. Warranty = POD date + the assembly term (else 3 months); UNKNOWN '
      + 'until a POD exists. Advisory only: the DB decides at match / credit-note time. search: job no., challan no., assembly, serial.',
  })
  @ApiOkResponse({ type: CustomerJobsPage })
  customerJobs(@Query() q: CustomerJobsQueryDto, @CurrentActor() actor: Actor) { return this.svc.customerJobs(q, actor); }

  @Get('support-desk/repeat-candidates')
  @Roles(Role.PURCHASE)
  @ApiOperation({
    summary: 'Jobs of the case customer that could be this case\'s returned unit (created after the original job was dispatched)',
    description: 'Excludes the original job, cancelled jobs and jobs already on a case. action: ATTACH (already a repeat of the case original), '
      + 'LINK_AND_ATTACH (POST /jobs/:id/repeat-link first), OTHER_ORIGINAL (a repeat of a different job). search: job no., JIN, assembly, serial.',
  })
  @ApiOkResponse({ type: RepeatCandidatesPage })
  repeatCandidates(@Query() q: RepeatCandidatesQueryDto, @CurrentActor() actor: Actor) { return this.svc.repeatCandidates(q, actor); }

  @Get('support-desk/credit-note-requests')
  @Roles(Role.FINANCE, Role.MANAGEMENT)
  @ApiOperation({
    summary: 'Warranty credit-note requests (Finance worklist) with case, customer, invoice, failed job and the resulting credit note',
    description: 'status (csv). search: case no., customer, invoice no., failed job no., credit note no. REQUESTED first, then newest.',
  })
  @ApiOkResponse({ type: CnRequestPage })
  creditNoteRequests(@Query() q: CnRequestListQueryDto, @CurrentActor() actor: Actor) { return this.svc.creditNoteRequests(q, actor); }

  @Get('engineer/support-assessments')
  @Roles(Role.ENGINEER)
  @ApiOperation({
    summary: "Warranty repeat jobs where the caller is the current accepted engineer, on open cases (technical assessment worklist)",
    description: 'pending=true = no assessment yet. search: case no., customer, job no. Not yet assessed first.',
  })
  @ApiOkResponse({ type: EngineerAssessmentsPage })
  engineerAssessments(@Query() q: EngineerAssessmentsQueryDto, @CurrentActor() actor: Actor) { return this.svc.engineerAssessments(q, actor); }
}
