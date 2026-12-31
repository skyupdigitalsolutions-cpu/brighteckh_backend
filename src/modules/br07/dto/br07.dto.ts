import { Type } from 'class-transformer';
import { IsArray, IsIn, IsNumber, IsOptional, IsPositive, IsString, IsUUID, ValidateNested } from 'class-validator';
import { IsNotBlank } from '../../../common/validation/is-not-blank';

// Material issue: the caller names WHICH committed BR-05 reservation to issue.
// Quantity, item, engineer and locations are all derived server-side (the
// issue converts the whole reservation; engineer = current accepted engineer).
export class IssueMaterialDto {
  @IsUUID() br05_material_reservation_id!: string;
}

export class AcknowledgeIssueDto {
  @IsOptional() @IsString() note?: string;
}

export class ConsumeMaterialDto {
  @IsNumber() @IsPositive() quantity!: number;
  @IsOptional() @IsUUID() repair_session_id?: string;
  @IsOptional() @IsString() note?: string;
}

export class RequestReturnDto {
  @IsNumber() @IsPositive() quantity!: number;
  @IsOptional() @IsString() return_reason?: string;
}

export class VerifyReturnDto {
  @IsIn(['VERIFY', 'REJECT']) decision!: string;
  @IsOptional() @IsString() note?: string;
}

export class PauseRepairSessionDto {
  @IsNotBlank() @IsString() pause_reason!: string;
  @IsOptional() @IsString() pause_category?: string;
}

export class SubmitRepairReportDto {
  @IsNotBlank() @IsString() work_performed!: string;
  @IsOptional() @IsString() root_cause?: string;
  @IsOptional() @IsString() parts_replaced_summary?: string;
}

/** 063: one issued part the external engineer used (posted ENGINEER_HELD -> CONSUMED). */
export class ExternalPartUsedDto {
  @IsUUID() issue_id!: string;
  @IsNumber() @IsPositive({ message: 'Quantity used must be more than 0.' }) quantity!: number;
}

/** 063: Purchase records the external engineer's repair result (the official repair report of an external job). */
export class ExternalRepairDto {
  @IsNotBlank() @IsString() work_performed!: string;
  @IsOptional() @IsString() root_cause?: string;
  @IsOptional() @IsString() parts_replaced_summary?: string;
  @IsOptional() @IsArray() @ValidateNested({ each: true }) @Type(() => ExternalPartUsedDto) parts_used?: ExternalPartUsedDto[];
}

export class StartTestRunDto {
  @IsNotBlank() @IsString() test_procedure!: string;
}

export class RecordTestResultDto {
  @IsIn(['PASS', 'FAIL']) result!: string;
  @IsOptional() @IsString() observations?: string;
}

export class FailureReviewDto {
  @IsIn(['CONTINUE', 'STOP']) decision!: string;
  @IsNotBlank() @IsString() comment!: string;
}

export class TechnicalHandoffDto {
  @IsOptional() @IsString() note?: string;
}

export class DispatchReleaseDto {
  @IsOptional() @IsString() note?: string;
}
