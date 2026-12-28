import { Controller, Get, Param, UseGuards } from '@nestjs/common';
import { ApiOkResponse, ApiOperation, ApiParam, ApiTags } from '@nestjs/swagger';
import { ApiAuth, ApiStdErrors } from '../../common/swagger/api-docs';
import { RolesGuard } from '../../common/auth/roles.guard';
import { Roles } from '../../common/auth/roles.decorator';
import { Role } from '../../common/auth/roles.enum';
import { CurrentActor } from '../../common/auth/current-actor.decorator';
import { NextStepService } from './next-step.service';
import { NEXT_STEP_KINDS, NextStepResponse } from './next-step.types';

interface Actor { id: string; role: string; companyId: string }

@ApiTags('Next step')
@ApiAuth()
@ApiStdErrors()
@Controller('next-step')
@UseGuards(RolesGuard)
export class NextStepController {
  constructor(private readonly svc: NextStepService) {}

  @Get(':kind/:id')
  @Roles(Role.PURCHASE, Role.SALES, Role.FINANCE, Role.MANAGEMENT, Role.ENGINEER, Role.STORES_QUALITY)
  @ApiParam({ name: 'kind', enum: NEXT_STEP_KINDS })
  @ApiOperation({
    summary: 'Next step on a record: what to do, which role, the button, and the plain-English blocker + fix',
    description: 'Company from the token. `primary` = the first open step; `also` = other steps open at the same time; `steps` = '
      + 'the flow stepper (done / current / pending / blocked / skipped). `viewer_can_act` / `viewer_can_fix` say whether the caller has '
      + 'the role. `href` is the doing role\'s screen; a page may bind `key` to its own drawer instead. Read-only.',
  })
  @ApiOkResponse({ type: NextStepResponse })
  get(@Param('kind') kind: string, @Param('id') id: string, @CurrentActor() a: Actor) { return this.svc.get(kind, id, a); }
}
