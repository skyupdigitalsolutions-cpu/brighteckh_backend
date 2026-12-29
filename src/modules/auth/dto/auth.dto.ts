import { SortParam, type ListSort } from '../../../common/list-sort';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { IsInt, IsOptional, IsString, Length, Max, MaxLength, Min } from 'class-validator';
import { IsNotBlank } from '../../../common/validation/is-not-blank';

export class LoginDto {
  @ApiProperty({ example: 'DEMO-PUR', description: 'employee_code (or the login_id assigned to the employee), case-insensitive' })
  // Own wording: the generic label of login_id would read "Login".
  @IsNotBlank({ message: 'Enter your login ID.' }) @IsString() @MaxLength(120)
  login_id!: string;

  @ApiProperty({ format: 'password', description: 'Never logged or stored; compared against the bcrypt hash' })
  @IsNotBlank() @IsString() @MaxLength(200)
  password!: string;
}

export class RefreshDto {
  @ApiProperty({ description: 'Opaque refresh token from /auth/login or the previous /auth/refresh (single use)' })
  @IsString() @Length(20, 200)
  refresh_token!: string;
}

export class ForgotPasswordDto {
  @ApiProperty({ example: 'DEMO-PUR', description: 'Login ID as typed. The answer is the same whether or not it exists.' })
  // Own wording: the generic label of login_id would read "Login".
  @IsNotBlank({ message: 'Enter your login ID.' }) @IsString() @MaxLength(120)
  login_id!: string;
}

export class ChangePasswordDto {
  @ApiProperty({ format: 'password', description: 'Current password (the temporary one after an admin reset)' })
  @IsNotBlank() @IsString() @MaxLength(200)
  current_password!: string;

  @ApiProperty({
    format: 'password', minLength: 10, maxLength: 72,
    description: '10-72 characters, at least 3 of lower / upper / digit / symbol, must not contain the login ID, '
      + 'must differ from the current password. Never logged or stored (bcrypt hash only).',
  })
  @IsNotBlank() @IsString() @MaxLength(200)
  new_password!: string;

  @ApiProperty({ format: 'password', description: 'Must equal new_password' })
  @IsNotBlank() @IsString() @MaxLength(200)
  confirm_password!: string;
}

export class AdminUsersQueryDto {
  @ApiPropertyOptional({ description: 'Name, employee code, login ID or role' })
  @IsOptional() @IsString() @MaxLength(120) search?: string;
  @ApiPropertyOptional({ minimum: 1, default: 1 })
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(100000) page?: number;
  @ApiPropertyOptional({ minimum: 1, maximum: 100, default: 50 })
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(100) page_size?: number;

  @SortParam() sort?: ListSort;
}
