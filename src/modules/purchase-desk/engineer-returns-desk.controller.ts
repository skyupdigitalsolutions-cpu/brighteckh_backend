import { Controller, Get, Query, UseGuards } from '@nestjs/common';
import { ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import { ApiAuth, ApiStdErrors } from '../../common/swagger/api-docs';
import { RolesGuard } from '../../common/auth/roles.guard';
import { Roles } from '../../common/auth/roles.decorator';
import { Role } from '../../common/auth/roles.enum';
import { CurrentActor } from '../../common/auth/current-actor.decorator';
import { Actor } from './purchase-desk.service';
import { EngineerReturnsDeskService } from './engineer-returns-desk.service';
import { EngineerReturnsPage, EngineerReturnsQueryDto } from './dto/engineer-returns-desk.dto';

/** Engineer returns worklist (CLAUDE.md §4m): BR-12 lines awaiting inspection + BR-13 lines awaiting an engineer opinion. */
@ApiTags('Engineer desk')
@ApiAuth()
@ApiStdErrors()
@Controller('engineer/returns')
@UseGuards(RolesGuard)
@Roles(Role.ENGINEER)
export class EngineerReturnsDeskController {
  constructor(private readonly svc: EngineerReturnsDeskService) {}

  @Get()
  @ApiOperation({
    summary: 'Returns waiting for an engineer (company-wide; ENGINEER only)',
    description: 'BR12_INSPECTION = quarantined BR-12 receipt line with no inspection on an AUTHORISED RMA; BR13_OPINION = BR-13 WARRANTY_DEFECT '
      + 'line with no engineer opinion on a REGISTERED / ON_HOLD / AUTHORISED case. Oldest first. kind (csv), search (case no., customer / '
      + 'supplier, item), paging; counts_by_kind over search only. No money.',
  })
  @ApiOkResponse({ type: EngineerReturnsPage })
  list(@Query() q: EngineerReturnsQueryDto, @CurrentActor() actor: Actor) { return this.svc.list(q, actor); }
}
