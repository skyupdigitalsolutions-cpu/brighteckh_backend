import { ApiProperty } from '@nestjs/swagger';

export class AuthUserProfile {
  @ApiProperty({ format: 'uuid', description: 'employees.id' }) id!: string;
  @ApiProperty({ example: 'DEMO-PUR' }) employee_code!: string;
  @ApiProperty({ example: 'Demo Purchase Exec' }) full_name!: string;
  @ApiProperty({
    enum: ['PURCHASE', 'ENGINEER', 'SALES', 'STORES_QUALITY', 'EXTERNAL_COORD', 'FINANCE', 'MANAGEMENT', 'SYSTEM_ADMIN'],
    description: 'From employees.role_code at token issue time',
  })
  role!: string;
  @ApiProperty({ format: 'uuid', description: 'From employees.company_id at token issue time' }) company_id!: string;
  @ApiProperty({ description: 'true after an admin password reset: every route except change-password / me answers 403 PASSWORD_CHANGE_REQUIRED until it is changed' })
  must_change_password!: boolean;
}

/** POST /auth/login and POST /auth/refresh */
export class TokenPairResponse {
  @ApiProperty({ enum: ['Bearer'] }) token_type!: string;
  @ApiProperty({ description: 'JWT (HS256). Send as `Authorization: Bearer <access_token>`' }) access_token!: string;
  @ApiProperty({ type: 'integer', example: 900, description: 'Access token lifetime in seconds' }) expires_in!: number;
  @ApiProperty({ description: 'Opaque, single-use. Exchange at /auth/refresh before refresh_expires_at; a new one is returned each time' })
  refresh_token!: string;
  @ApiProperty({ type: 'string', format: 'date-time' }) refresh_expires_at!: string;
  @ApiProperty({ type: AuthUserProfile }) user!: AuthUserProfile;
}

/** POST /auth/logout */
export class LogoutResponse {
  @ApiProperty({ description: 'true if an active refresh token was revoked; false if it was unknown/already revoked (same response either way, no information leak)' })
  revoked!: boolean;
}

/** GET /auth/me */
export class MeResponse extends AuthUserProfile {
  @ApiProperty({ example: 'DEMO-PUR' }) login_id!: string;
  @ApiProperty({ type: 'string', format: 'date-time', description: 'Access token expiry' }) token_expires_at!: string;
}

/** POST /auth/forgot-password */
export class ForgotPasswordResponse {
  @ApiProperty({ example: 'Contact your System Admin to reset your password.', description: 'Identical for every request' })
  message!: string;
  @ApiProperty({ enum: ['ADMIN'], description: 'ADMIN = no email delivery is configured; a System Admin resets passwords' })
  reset_mode!: string;
}

/** POST /auth/change-password */
export class ChangePasswordResponse extends TokenPairResponse {
  @ApiProperty({ type: 'integer', description: 'Refresh tokens revoked (every session that existed before the change)' })
  sessions_ended!: number;
}

export class AdminUserRow {
  @ApiProperty({ format: 'uuid' }) employee_id!: string;
  @ApiProperty() employee_code!: string;
  @ApiProperty() full_name!: string;
  @ApiProperty() role_code!: string;
  @ApiProperty() employee_active!: boolean;
  @ApiProperty() login_id!: string;
  @ApiProperty() login_active!: boolean;
  @ApiProperty({ description: 'true after an admin reset, until the user sets their own password' }) must_change_password!: boolean;
  @ApiProperty({ type: 'string', format: 'date-time', nullable: true }) password_changed_at!: string | null;
  @ApiProperty({ type: 'string', format: 'date-time', nullable: true }) password_reset_at!: string | null;
  @ApiProperty({ type: 'string', format: 'uuid', nullable: true }) password_reset_by_id!: string | null;
  @ApiProperty({ type: 'string', nullable: true }) password_reset_by_name!: string | null;
  @ApiProperty({ type: 'string', format: 'date-time', nullable: true }) last_login_at!: string | null;
}

export class AdminUserPage {
  @ApiProperty({ type: [AdminUserRow] }) rows!: AdminUserRow[];
  @ApiProperty() total!: number;
  @ApiProperty() page!: number;
  @ApiProperty() page_size!: number;
}

export class AdminPasswordResetResponse {
  @ApiProperty({ format: 'uuid' }) employee_id!: string;
  @ApiProperty() employee_code!: string;
  @ApiProperty() full_name!: string;
  @ApiProperty() login_id!: string;
  @ApiProperty({ description: 'Shown ONCE: it is not stored in clear and cannot be fetched again. Give it to the user privately.' })
  temporary_password!: string;
  @ApiProperty({ enum: [true] }) must_change_password!: boolean;
  @ApiProperty({ type: 'integer', description: 'Refresh tokens revoked; access tokens stop working at once (session version)' })
  sessions_ended!: number;
  @ApiProperty({ type: 'string', format: 'date-time' }) password_reset_at!: string;
}
