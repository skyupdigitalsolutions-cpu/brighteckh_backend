import { BadRequestException, ForbiddenException, Injectable } from '@nestjs/common';
import { PgService } from '../../common/database/pg.service';
import { SalesSupplyDeskService } from '../purchase-desk/sales-supply-desk.service';
import { ENQUIRY_ROW_SQL } from '../sales-sourcing/sales-sourcing.service';
import { NEXT_STEP_KINDS, type NextStepKind, type NextStepResponse } from './next-step.types';
import { jobNextStep } from './job-next-step';
import { returnCaseNextStep, supplierReturnNextStep, supportCaseNextStep } from './case-next-step';
import { Br12Service } from '../br12/br12.service';
import { Br13Service } from '../br13/br13.service';
import { Br09Service } from '../br09/br09.service';
import { salesEnquiryNextStep, salesOrderNextStep, salesQuoteNextStep } from './sales-next-step';

interface Actor { id: string; role: string; companyId: string }

/** Who may read the next step of each record kind: the same roles as the record's own detail read. */
export const KIND_ROLES: Record<NextStepKind, readonly string[]> = {
  SALES_ENQUIRY: ['SALES', 'PURCHASE', 'FINANCE', 'MANAGEMENT'],
  SALES_QUOTE: ['SALES', 'PURCHASE', 'FINANCE', 'MANAGEMENT'],
  SALES_ORDER: ['SALES', 'PURCHASE', 'FINANCE', 'MANAGEMENT'],
  JOB: ['PURCHASE', 'SALES', 'FINANCE', 'MANAGEMENT', 'ENGINEER', 'STORES_QUALITY'],
  RETURN_CASE: ['SALES', 'PURCHASE', 'FINANCE', 'MANAGEMENT', 'ENGINEER', 'STORES_QUALITY'],
  SUPPLIER_RETURN: ['PURCHASE', 'FINANCE', 'MANAGEMENT', 'ENGINEER', 'STORES_QUALITY'],
  SUPPORT_CASE: ['SALES', 'PURCHASE', 'FINANCE', 'MANAGEMENT', 'ENGINEER'],
};

/**
 * GET /next-step/:kind/:id — what to do next on a record, who does it, the button, and (if blocked) the plain reason + the fix.
 * Read-only (READ ONLY transaction); every rule mirrors the DB guard that would refuse the action. See CLAUDE.md §4z.
 */
@Injectable()
export class NextStepService {
  constructor(
    private readonly pg: PgService, private readonly desk: SalesSupplyDeskService,
    private readonly br12: Br12Service, private readonly br13: Br13Service, private readonly br09: Br09Service,
  ) {}

  async get(kindRaw: string, id: string, actor: Actor): Promise<NextStepResponse> {
    const kind = kindRaw.toUpperCase().replace(/-/g, '_') as NextStepKind;
    if (!NEXT_STEP_KINDS.includes(kind)) throw new BadRequestException(`Unknown record kind. Use one of: ${NEXT_STEP_KINDS.join(', ')}.`);
    if (!KIND_ROLES[kind].includes(actor.role)) throw new ForbiddenException('Your role cannot see this record.');
    if (!/^[0-9a-f-]{36}$/i.test(id)) throw new BadRequestException('Record id must be a UUID.');
    // returns / warranty: the case page's own detail read (404 / other company -> 404), then the step rules
    if (kind === 'RETURN_CASE') { const v = await this.br12.getCase(id, actor); return this.pg.readOnly((c) => returnCaseNextStep(c, v, actor)); }
    if (kind === 'SUPPLIER_RETURN') { const v = await this.br13.getCase(id, actor); return this.pg.readOnly((c) => supplierReturnNextStep(c, v, actor)); }
    if (kind === 'SUPPORT_CASE') { const v = await this.br09.getCase(id, actor); return this.pg.readOnly((c) => supportCaseNextStep(c, v, actor)); }
    return this.pg.readOnly(async (c) => {
      switch (kind) {
        case 'SALES_ORDER': return salesOrderNextStep(c, this.desk, id, actor);
        case 'SALES_QUOTE': return salesQuoteNextStep(c, id, actor);
        case 'SALES_ENQUIRY': return salesEnquiryNextStep(c, ENQUIRY_ROW_SQL, id, actor);
        case 'JOB': return jobNextStep(c, id, actor);
        default: throw new BadRequestException('Next step for this record kind is not available yet.');
      }
    });
  }
}
