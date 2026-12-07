import { Controller, Get, Header, HttpCode, Param, ParseUUIDPipe, Post, Query, Req, UseGuards } from '@nestjs/common';
import { ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import type { FastifyRequest } from 'fastify';
import { ApiAuth, ApiStdErrors } from '../../common/swagger/api-docs';
import { RolesGuard } from '../../common/auth/roles.guard';
import { Roles } from '../../common/auth/roles.decorator';
import { Role } from '../../common/auth/roles.enum';
import { CurrentActor } from '../../common/auth/current-actor.decorator';
import { AuthUser } from '../../common/auth/auth.types';
import { AuthService } from './auth.service';
import { AdminUsersQueryDto } from './dto/auth.dto';
import { AdminPasswordResetResponse, AdminUserPage } from './dto/auth.responses';

/** SYSTEM_ADMIN user logins of the admin's own company (company from the token) + password reset (migration 035). */
@ApiTags('Auth')
@ApiAuth()
@ApiStdErrors()
@Controller('admin/users')
@UseGuards(RolesGuard)
@Roles(Role.SYSTEM_ADMIN)
export class AdminUsersController {
  constructor(private readonly svc: AuthService) {}

  @Get()
  @ApiOperation({ summary: "Users with a login in the admin's company: role, active flags, must-change flag, last reset (who / when), last login. No password data." })
  @ApiOkResponse({ type: AdminUserPage })
  list(@CurrentActor() admin: AuthUser, @Query() q: AdminUsersQueryDto) {
    return this.svc.listUsers(admin, q);
  }

  @Post(':employeeId/reset-password')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    summary: "Reset a user's password (temporary password, shown once)",
    description: 'Sets a random temporary password, returned ONLY in this response (never stored in clear or logged). '
      + 'The user must change it at the next sign-in (every other route answers 403 PASSWORD_CHANGE_REQUIRED). Every '
      + 'existing session of the user ends at once. Own company only (another company = 404); not your own account '
      + '(use change-password). Audited: auth_events PASSWORD_RESET_BY_ADMIN + activity_audit_log AUTH_PASSWORD_RESET_BY_ADMIN. '
      + '30 resets per hour per admin.',
  })
  @ApiOkResponse({ type: AdminPasswordResetResponse })
  reset(@CurrentActor() admin: AuthUser, @Param('employeeId', ParseUUIDPipe) id: string, @Req() req: FastifyRequest) {
    return this.svc.adminResetPassword(admin, id, { ip: req.ip, userAgent: req.headers['user-agent'] as string | undefined });
  }
}
