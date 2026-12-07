import { CanActivate, ExecutionContext, ForbiddenException, Injectable, UnauthorizedException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { JwtService } from '@nestjs/jwt';
import { IS_PUBLIC_KEY } from './public.decorator';
import { ALLOW_PENDING_PASSWORD_CHANGE_KEY } from './password-change.decorator';
import { AccessClaims, AuthUser, JWT_AUDIENCE, JWT_ISSUER } from './auth.types';
import { SessionStateService } from '../../modules/auth/session-state.service';

export const PASSWORD_CHANGE_REQUIRED = 'PASSWORD_CHANGE_REQUIRED';
export const SESSION_ENDED = 'session ended: please sign in again';

/**
 * Global guard (registered as APP_GUARD in AuthModule): every route requires a
 * valid access token unless marked @Public(). Verifies the HS256 signature,
 * expiry, issuer and audience, then populates req.user from the token claims.
 *
 * Role/company were resolved from `employees` when the token was issued, so a role change or deactivation takes
 * effect at the next refresh (access tokens are short-lived). Since migration 035 the guard also checks the
 * credential's session state (cached 30 s, dropped at once by a reset on this instance):
 *   - a token whose `sv` is older than employee_credentials.session_version is rejected (401): a password reset /
 *     change ends every existing session;
 *   - while must_change_password is set, only routes marked @AllowPendingPasswordChange() work; every other route
 *     answers 403 with error PASSWORD_CHANGE_REQUIRED.
 * RolesGuard runs after this, unchanged.
 */
@Injectable()
export class JwtAuthGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly jwt: JwtService,
    private readonly sessions: SessionStateService,
  ) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const isPublic = this.reflector.getAllAndOverride<boolean>(IS_PUBLIC_KEY, [ctx.getHandler(), ctx.getClass()]);
    if (isPublic) return true;

    const req = ctx.switchToHttp().getRequest();
    const header: string | undefined = req.headers['authorization'];
    const match = /^Bearer\s+(\S+)$/i.exec(header ?? '');
    if (!match) throw new UnauthorizedException('Authorization: Bearer <access token> required');

    let claims: AccessClaims;
    try {
      claims = this.jwt.verify<AccessClaims>(match[1], {
        algorithms: ['HS256'], issuer: JWT_ISSUER, audience: JWT_AUDIENCE,
      });
    } catch {
      throw new UnauthorizedException('invalid or expired access token');
    }
    if (claims.typ !== 'access' || !claims.sub || !claims.role || !claims.company_id) {
      throw new UnauthorizedException('invalid access token');
    }

    const state = await this.sessions.get(claims.sub);
    if (!state) throw new UnauthorizedException('invalid access token');
    // Tokens issued before 035 carry no sv: they count as version 1 (the column default).
    if ((claims.sv ?? 1) !== state.sessionVersion) throw new UnauthorizedException(SESSION_ENDED);
    if (state.mustChangePassword) {
      const allowed = this.reflector.getAllAndOverride<boolean>(ALLOW_PENDING_PASSWORD_CHANGE_KEY, [ctx.getHandler(), ctx.getClass()]);
      if (!allowed) {
        throw new ForbiddenException({
          statusCode: 403, error: PASSWORD_CHANGE_REQUIRED,
          message: 'You must change your password before continuing.',
        });
      }
    }

    const user: AuthUser & { token_exp?: number } = {
      id: claims.sub, role: claims.role, company_id: claims.company_id, companyId: claims.company_id,
      token_exp: (claims as AccessClaims & { exp?: number }).exp,
    };
    req.user = user;
    return true;
  }
}
