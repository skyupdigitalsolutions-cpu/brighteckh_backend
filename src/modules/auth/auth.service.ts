import { listOrder } from '../../common/list-sort';
import {
  BadRequestException, ForbiddenException, Injectable, Logger, NotFoundException, OnModuleInit, UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import * as bcrypt from 'bcryptjs';
import { createHash, randomBytes, randomInt, randomUUID } from 'crypto';
import { QueryResult } from 'pg';
import { PgService } from '../../common/database/pg.service';
import { AccessClaims, AuthUser, JWT_AUDIENCE, JWT_ISSUER } from '../../common/auth/auth.types';
import { AdminUsersQueryDto, ChangePasswordDto, ForgotPasswordDto, LoginDto, RefreshDto } from './dto/auth.dto';
import { SessionStateService } from './session-state.service';
import { passwordProblems } from './password-policy';
import { RateLimiter, tooMany } from './rate-limiter';

export interface RequestContext { ip?: string; userAgent?: string }

/** Either PgService or a tx PoolClient -- the only call shape used here. */
interface Queryable { query(text: string, params?: unknown[]): Promise<QueryResult<any>> }

interface EmployeeRow {
  employee_id: string; employee_code: string; full_name: string; role_code: string; company_id: string;
  emp_active: boolean; cred_active: boolean; login_id: string;
  must_change_password: boolean; session_version: number;
}

/** Same answer for every forgot-password request (known login, unknown login, inactive): no account enumeration. */
export const FORGOT_PASSWORD_MESSAGE = 'Contact your System Admin to reset your password.';

const INVALID_LOGIN = 'invalid login or password';
const INVALID_REFRESH = 'invalid or expired refresh token';

@Injectable()
export class AuthService implements OnModuleInit {
  private readonly log = new Logger(AuthService.name);
  private readonly accessTtl: number;
  private readonly refreshTtlDays: number;
  private readonly bcryptCost: number;
  /** Compared against when the login_id is unknown, so response time doesn't reveal which logins exist. */
  private dummyHash = '';

  /** Forgot-password requests: 50 per 15 min per client IP, 5 per 15 min per login ID typed (429 looks the same for any login). */
  readonly forgotByIp = new RateLimiter(50, 15 * 60_000);
  readonly forgotByLogin = new RateLimiter(5, 15 * 60_000);
  /** Wrong current password on change-password: 5 per 15 min per account. */
  readonly changeFailures = new RateLimiter(5, 15 * 60_000);
  /** Admin resets: 30 per hour per admin. */
  readonly adminResets = new RateLimiter(30, 60 * 60_000);

  constructor(
    private readonly pg: PgService, private readonly jwt: JwtService, cfg: ConfigService,
    private readonly sessions: SessionStateService,
  ) {
    this.accessTtl = Number(cfg.get('JWT_ACCESS_TTL_SECONDS') ?? 900);
    this.refreshTtlDays = Number(cfg.get('JWT_REFRESH_TTL_DAYS') ?? 7);
    this.bcryptCost = Number(cfg.get('BCRYPT_COST') ?? 12);
  }

  async onModuleInit() {
    this.dummyHash = await bcrypt.hash(randomBytes(16).toString('hex'), this.bcryptCost);
  }

  // ---------------------------------------------------------------- login

  async login(dto: LoginDto, ctx: RequestContext) {
    const emp = await this.findByLogin(this.pg, dto.login_id);
    // Always run bcrypt, even for unknown logins (timing-safe against login enumeration).
    const passwordOk = await bcrypt.compare(dto.password, emp ? (await this.hashFor(emp.employee_id)) : this.dummyHash);

    const reason = !emp ? 'UNKNOWN_LOGIN'
      : !passwordOk ? 'BAD_PASSWORD'
        : !emp.cred_active ? 'CREDENTIAL_INACTIVE'
          : !emp.emp_active ? 'EMPLOYEE_INACTIVE'
            : null;
    if (reason) {
      // Committed on its own: the failure must be audited even though the request fails.
      await this.event(this.pg, 'LOGIN_FAILED', ctx, { login: dto.login_id, emp, reason });
      throw new UnauthorizedException(INVALID_LOGIN);
    }

    return this.pg.tx(async (client) => {
      const refresh = await this.issueRefresh(client, emp!.employee_id, randomUUID());
      await this.event(client, 'LOGIN_SUCCESS', ctx, { login: dto.login_id, emp });
      return this.tokenPair(emp!, refresh);
    });
  }

  // ---------------------------------------------------------------- refresh (rotating)

  async refresh(dto: RefreshDto, ctx: RequestContext) {
    // The tx always COMMITS (so revocations + audit rows persist); a rejection is
    // returned as data and thrown only after commit.
    const outcome = await this.pg.tx(async (client) => {
      const t = (await client.query(
        `SELECT * FROM auth_refresh_tokens WHERE token_hash=$1 FOR UPDATE`, [sha256(dto.refresh_token)],
      )).rows[0];
      if (!t) {
        await this.event(client, 'REFRESH_REJECTED', ctx, { reason: 'UNKNOWN_TOKEN' });
        return { error: INVALID_REFRESH };
      }
      const emp = await this.findByEmployeeId(client, t.employee_id);

      if (t.revoked_at) {
        if (t.revoked_reason === 'ROTATED') {
          // An already-rotated token was presented again: treat the chain as stolen.
          await client.query(
            `UPDATE auth_refresh_tokens SET revoked_at=now(), revoked_reason='REUSE_DETECTED'
              WHERE family_id=$1 AND revoked_at IS NULL`, [t.family_id],
          );
          await this.event(client, 'REFRESH_REUSE_DETECTED', ctx, { emp, reason: 'ROTATED_TOKEN_REUSED' });
        } else {
          await this.event(client, 'REFRESH_REJECTED', ctx, { emp, reason: `REVOKED_${t.revoked_reason}` });
        }
        return { error: INVALID_REFRESH };
      }
      if (new Date(t.expires_at) <= new Date()) {
        await this.event(client, 'REFRESH_REJECTED', ctx, { emp, reason: 'EXPIRED' });
        return { error: INVALID_REFRESH };
      }
      if (!emp || !emp.emp_active || !emp.cred_active) {
        await client.query(
          `UPDATE auth_refresh_tokens SET revoked_at=now(), revoked_reason='LOGOUT' WHERE id=$1`, [t.id],
        );
        await this.event(client, 'REFRESH_REJECTED', ctx, { emp, reason: 'INACTIVE' });
        return { error: INVALID_REFRESH };
      }

      const next = await this.issueRefresh(client, emp.employee_id, t.family_id);
      await client.query(
        `UPDATE auth_refresh_tokens SET revoked_at=now(), revoked_reason='ROTATED', replaced_by_id=$2 WHERE id=$1`,
        [t.id, next.id],
      );
      await this.event(client, 'REFRESH', ctx, { emp });
      // Role/company re-read from employees here, so changes apply from this refresh on.
      return { result: this.tokenPair(emp, next) };
    });
    if ('error' in outcome) throw new UnauthorizedException(outcome.error);
    return outcome.result;
  }

  // ---------------------------------------------------------------- logout

  async logout(dto: RefreshDto, ctx: RequestContext) {
    return this.pg.tx(async (client) => {
      const t = (await client.query(
        `UPDATE auth_refresh_tokens SET revoked_at=now(), revoked_reason='LOGOUT'
          WHERE token_hash=$1 AND revoked_at IS NULL RETURNING employee_id`, [sha256(dto.refresh_token)],
      )).rows[0];
      if (t) await this.event(client, 'LOGOUT', ctx, { emp: await this.findByEmployeeId(client, t.employee_id) });
      return { revoked: !!t };
    });
  }

  // ---------------------------------------------------------------- me

  async me(user: AuthUser & { token_exp?: number }) {
    const emp = await this.findByEmployeeId(this.pg, user.id);
    if (!emp || !emp.emp_active || !emp.cred_active) throw new UnauthorizedException('account is inactive');
    return {
      id: emp.employee_id, employee_code: emp.employee_code, full_name: emp.full_name,
      role: emp.role_code, company_id: emp.company_id, login_id: emp.login_id,
      must_change_password: emp.must_change_password,
      token_expires_at: user.token_exp ? new Date(user.token_exp * 1000).toISOString() : null,
    };
  }

  // ---------------------------------------------------------------- forgot password (admin-driven, 035)

  /**
   * Email delivery is not configured, so a reset is done by a System Admin. This records the request (audit) and
   * always returns the same message, whether or not the login exists or is active: nothing reveals an account.
   * Rate-limited per IP and per login ID typed; the 429 is the same for every login.
   */
  async forgotPassword(dto: ForgotPasswordDto, ctx: RequestContext) {
    const login = dto.login_id.trim();
    const ipKey = `ip:${ctx.ip ?? '?'}`;
    const loginKey = `login:${login.toLowerCase()}`;
    if (this.forgotByIp.exceeded(ipKey) || this.forgotByLogin.exceeded(loginKey)) throw tooMany();
    this.forgotByIp.record(ipKey);
    this.forgotByLogin.record(loginKey);
    const emp = await this.findByLogin(this.pg, login);
    await this.event(this.pg, 'PASSWORD_RESET_REQUESTED', ctx, {
      login, emp, reason: emp ? 'ADMIN_RESET_PATH' : 'UNKNOWN_LOGIN',
    });
    return { message: FORGOT_PASSWORD_MESSAGE, reset_mode: 'ADMIN' as const };
  }

  // ---------------------------------------------------------------- change password (self, 035)

  /**
   * The signed-in user changes their own password (also the forced change after an admin reset). Needs the current
   * password; the new one must meet the strength rule and differ from the current one. Ends every existing session
   * (session_version + 1, every refresh token revoked) and returns a fresh token pair for this one.
   */
  async changePassword(user: AuthUser, dto: ChangePasswordDto, ctx: RequestContext) {
    const failKey = `emp:${user.id}`;
    if (this.changeFailures.exceeded(failKey)) throw tooMany();
    const emp = await this.findByEmployeeId(this.pg, user.id);
    if (!emp || !emp.emp_active || !emp.cred_active) throw new UnauthorizedException('account is inactive');

    const hash = await this.hashFor(emp.employee_id);
    if (!(await bcrypt.compare(dto.current_password, hash))) {
      this.changeFailures.record(failKey);
      await this.event(this.pg, 'PASSWORD_CHANGE_FAILED', ctx, { emp, reason: 'BAD_CURRENT_PASSWORD' });
      // 400, not 401: the session is valid, only the typed password is wrong (a 401 would make clients refresh).
      throw new BadRequestException('Your current password is incorrect.');
    }
    if (dto.new_password !== dto.confirm_password) {
      throw new BadRequestException('The new password and its confirmation do not match.');
    }
    const problems = passwordProblems(dto.new_password, [emp.login_id, emp.employee_code]);
    if (problems.length) {
      await this.event(this.pg, 'PASSWORD_CHANGE_FAILED', ctx, { emp, reason: 'WEAK_PASSWORD' });
      throw new BadRequestException(`The new password must have ${problems.join('; ')}.`);
    }
    if (await bcrypt.compare(dto.new_password, hash)) {
      await this.event(this.pg, 'PASSWORD_CHANGE_FAILED', ctx, { emp, reason: 'SAME_AS_CURRENT' });
      throw new BadRequestException('The new password must be different from the current one.');
    }

    const newHash = await bcrypt.hash(dto.new_password, this.bcryptCost);
    const result = await this.pg.tx(async (client) => {
      const r = await client.query(
        `UPDATE employee_credentials
            SET password_hash=$2, must_change_password=false, session_version=session_version+1,
                password_changed_at=now()
          WHERE employee_id=$1 AND password_hash=$3
          RETURNING session_version`, [emp.employee_id, newHash, hash],
      );
      // The hash moved under us (a concurrent reset / change): refuse rather than overwrite it.
      if (!r.rows[0]) throw new BadRequestException('Your password was changed elsewhere. Please sign in again.');
      const revoked = await this.revokeAll(client, emp.employee_id, 'PASSWORD_CHANGED');
      await this.event(client, 'PASSWORD_CHANGED', ctx, {
        emp, reason: emp.must_change_password ? 'FORCED_AFTER_ADMIN_RESET' : 'SELF_SERVICE',
      });
      const fresh = { ...emp, must_change_password: false, session_version: Number(r.rows[0].session_version) };
      const refresh = await this.issueRefresh(client, emp.employee_id, randomUUID());
      return { pair: this.tokenPair(fresh, refresh), revoked };
    });
    this.sessions.invalidate(emp.employee_id);
    return { ...result.pair, sessions_ended: result.revoked };
  }

  // ---------------------------------------------------------------- admin: users + reset (035)

  /** Logins of the admin's own company (no password data). */
  async listUsers(admin: AuthUser, q: AdminUsersQueryDto) {
    const page = q.page ?? 1;
    const size = q.page_size ?? 50;
    const params: unknown[] = [admin.company_id];
    let where = 'e.company_id=$1';
    if (q.search?.trim()) {
      params.push(`%${q.search.trim().toLowerCase()}%`);
      where += ` AND (lower(e.full_name) LIKE $${params.length} OR lower(e.employee_code) LIKE $${params.length}
                 OR lower(c.login_id) LIKE $${params.length} OR lower(e.role_code) LIKE $${params.length})`;
    }
    const total = Number((await this.pg.query(
      `SELECT count(*)::int n FROM employees e JOIN employee_credentials c ON c.employee_id=e.id WHERE ${where}`, params,
    )).rows[0].n);
    params.push(size, (page - 1) * size);
    const rows = (await this.pg.query(
      `SELECT e.id AS employee_id, e.employee_code, e.full_name, e.role_code, e.is_active AS employee_active,
              c.login_id, c.is_active AS login_active, c.must_change_password, c.password_changed_at,
              c.password_reset_at, c.password_reset_by_id, rb.full_name AS password_reset_by_name,
              (SELECT max(ae.occurred_at) FROM auth_events ae
                WHERE ae.employee_id=e.id AND ae.event_type='LOGIN_SUCCESS') AS last_login_at
         FROM employees e
         JOIN employee_credentials c ON c.employee_id=e.id
         LEFT JOIN employees rb ON rb.id=c.password_reset_by_id
        WHERE ${where}
        ORDER BY ${listOrder(q.sort, { at: 'GREATEST(e.created_at, c.created_at, c.updated_at, c.password_changed_at, c.password_reset_at)', id: 'e.id' })}
        LIMIT $${params.length - 1} OFFSET $${params.length}`, params,
    )).rows;
    return { rows, total, page, page_size: size };
  }

  /**
   * SYSTEM_ADMIN resets another user's password in the admin's own company: a random temporary password (returned
   * ONCE in this response, never stored in clear or logged), must_change_password = true, session_version + 1 and
   * every refresh token revoked, so all the user's sessions end now. Audited in auth_events + activity_audit_log
   * (who reset whom; never the password).
   */
  async adminResetPassword(admin: AuthUser, employeeId: string, ctx: RequestContext) {
    if (employeeId === admin.id) {
      throw new BadRequestException('Use "Change password" to change your own password.');
    }
    this.adminResets.hit(`admin:${admin.id}`);
    const target = await this.findByEmployeeId(this.pg, employeeId);
    // Another company's user is reported exactly like an unknown one.
    if (!target || target.company_id !== admin.company_id) throw new NotFoundException('User not found.');
    const actor = await this.findByEmployeeId(this.pg, admin.id);
    if (!actor || !actor.emp_active || !actor.cred_active) throw new ForbiddenException('account is inactive');

    const temporary = temporaryPassword();
    const hash = await bcrypt.hash(temporary, this.bcryptCost);
    const out = await this.pg.tx(async (client) => {
      const before = (await client.query(
        `SELECT must_change_password, session_version, password_changed_at, password_reset_at
           FROM employee_credentials WHERE employee_id=$1 FOR UPDATE`, [employeeId],
      )).rows[0];
      const after = (await client.query(
        `UPDATE employee_credentials
            SET password_hash=$2, must_change_password=true, session_version=session_version+1,
                password_changed_at=now(), password_reset_at=now(), password_reset_by_id=$3
          WHERE employee_id=$1
          RETURNING must_change_password, session_version, password_changed_at, password_reset_at`,
        [employeeId, hash, admin.id],
      )).rows[0];
      const revoked = await this.revokeAll(client, employeeId, 'PASSWORD_RESET');
      await this.event(client, 'PASSWORD_RESET_BY_ADMIN', ctx, {
        emp: target, reason: `BY_ADMIN ${actor.employee_code}`.slice(0, 200),
      });
      await client.query(
        `INSERT INTO activity_audit_log(company_id,actor_id,entity_table,entity_id,action,before_state,after_state)
         VALUES ($1,$2,'employee_credentials',$3,'AUTH_PASSWORD_RESET_BY_ADMIN',$4,$5)`,
        [admin.company_id, admin.id, employeeId,
          JSON.stringify({ ...before, login_id: target.login_id }),
          JSON.stringify({ ...after, login_id: target.login_id, password_reset_by_id: admin.id, sessions_ended: revoked })],
      );
      return { revoked, after };
    });
    this.sessions.invalidate(employeeId);
    return {
      employee_id: employeeId,
      employee_code: target.employee_code,
      full_name: target.full_name,
      login_id: target.login_id,
      temporary_password: temporary,
      must_change_password: true,
      sessions_ended: out.revoked,
      password_reset_at: out.after.password_reset_at,
    };
  }

  private async revokeAll(client: Queryable, employeeId: string, reason: 'PASSWORD_RESET' | 'PASSWORD_CHANGED') {
    const r = await client.query(
      `UPDATE auth_refresh_tokens SET revoked_at=now(), revoked_reason=$2
        WHERE employee_id=$1 AND revoked_at IS NULL AND expires_at > now()`, [employeeId, reason],
    );
    return r.rowCount ?? 0;
  }

  // ---------------------------------------------------------------- credential provisioning (seed only)

  /**
   * Create a login for an employee if it has none. Never overwrites an existing
   * credential and never returns the password or hash. Used by the dev seed only;
   * there is deliberately no HTTP endpoint for setting passwords yet (open decision).
   */
  async ensureCredential(client: Queryable, employeeId: string, loginId: string, password: string): Promise<boolean> {
    const hash = await bcrypt.hash(password, this.bcryptCost);
    const r = await client.query(
      `INSERT INTO employee_credentials (employee_id, login_id, password_hash) VALUES ($1,$2,$3)
       ON CONFLICT (employee_id) DO NOTHING`, [employeeId, loginId, hash],
    );
    return (r.rowCount ?? 0) > 0;
  }

  // ---------------------------------------------------------------- internals

  private tokenPair(emp: EmployeeRow, refresh: { token: string; expiresAt: Date }) {
    const claims: AccessClaims = {
      sub: emp.employee_id, role: emp.role_code, company_id: emp.company_id, typ: 'access', sv: emp.session_version,
    };
    const access = this.jwt.sign(claims, {
      algorithm: 'HS256', expiresIn: this.accessTtl, issuer: JWT_ISSUER, audience: JWT_AUDIENCE,
    });
    return {
      token_type: 'Bearer',
      access_token: access,
      expires_in: this.accessTtl,
      refresh_token: refresh.token,
      refresh_expires_at: refresh.expiresAt.toISOString(),
      user: {
        id: emp.employee_id, employee_code: emp.employee_code, full_name: emp.full_name,
        role: emp.role_code, company_id: emp.company_id, must_change_password: emp.must_change_password,
      },
    };
  }

  private async issueRefresh(client: Queryable, employeeId: string, familyId: string) {
    const token = randomBytes(32).toString('base64url');
    const expiresAt = new Date(Date.now() + this.refreshTtlDays * 86_400_000);
    const r = await client.query(
      `INSERT INTO auth_refresh_tokens (employee_id, family_id, token_hash, expires_at) VALUES ($1,$2,$3,$4) RETURNING id`,
      [employeeId, familyId, sha256(token), expiresAt],
    );
    return { id: r.rows[0].id as string, token, expiresAt };
  }

  private async hashFor(employeeId: string): Promise<string> {
    const r = await this.pg.query(`SELECT password_hash FROM employee_credentials WHERE employee_id=$1`, [employeeId]);
    return r.rows[0].password_hash;
  }

  private async findByLogin(q: Queryable, loginId: string): Promise<EmployeeRow | null> {
    const r = await q.query(
      `SELECT c.employee_id, c.login_id, c.is_active AS cred_active, e.is_active AS emp_active,
              c.must_change_password, c.session_version,
              e.employee_code, e.full_name, e.role_code, e.company_id
         FROM employee_credentials c JOIN employees e ON e.id=c.employee_id
        WHERE lower(c.login_id)=lower($1)`, [loginId.trim()],
    );
    return r.rows[0] ?? null;
  }

  private async findByEmployeeId(q: Queryable, employeeId: string): Promise<EmployeeRow | null> {
    const r = await q.query(
      `SELECT c.employee_id, c.login_id, c.is_active AS cred_active, e.is_active AS emp_active,
              c.must_change_password, c.session_version,
              e.employee_code, e.full_name, e.role_code, e.company_id
         FROM employee_credentials c JOIN employees e ON e.id=c.employee_id
        WHERE c.employee_id=$1`, [employeeId],
    );
    return r.rows[0] ?? null;
  }

  private async event(
    q: Queryable, type: string, ctx: RequestContext,
    o: { login?: string; emp?: EmployeeRow | null; reason?: string },
  ) {
    try {
      await q.query(
        `INSERT INTO auth_events (event_type, login_id_attempted, employee_id, company_id, reason, ip_address, user_agent)
         VALUES ($1,$2,$3,$4,$5,$6,$7)`,
        [type, o.login?.slice(0, 120) ?? o.emp?.login_id ?? null, o.emp?.employee_id ?? null, o.emp?.company_id ?? null,
          o.reason ?? null, ctx.ip?.slice(0, 64) ?? null, ctx.userAgent?.slice(0, 300) ?? null],
      );
    } catch (e) {
      // Inside a tx this rethrows (atomic with the action); standalone failure-audit errors are logged loudly.
      this.log.error(`auth_events insert failed (${type}): ${(e as Error).message}`);
      throw e;
    }
  }
}

/**
 * 14-character temporary password from an unambiguous alphabet (no 0/O, 1/l/I), with at least one lower, upper,
 * digit and symbol, so it always passes the strength rule. crypto.randomInt = uniform, CSPRNG.
 */
function temporaryPassword(): string {
  const sets = ['abcdefghijkmnpqrstuvwxyz', 'ABCDEFGHJKLMNPQRSTUVWXYZ', '23456789', '!@#$%*?-'];
  const all = sets.join('');
  const chars = sets.map((set) => set[randomInt(set.length)]);
  while (chars.length < 14) chars.push(all[randomInt(all.length)]);
  for (let i = chars.length - 1; i > 0; i--) { const j = randomInt(i + 1); [chars[i], chars[j]] = [chars[j], chars[i]]; }
  return chars.join('');
}

function sha256(s: string): string {
  return createHash('sha256').update(s).digest('hex');
}
