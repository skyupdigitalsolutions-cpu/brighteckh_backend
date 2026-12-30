import { SortParam, type ListSort } from '../../../common/list-sort';
import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsIn, IsInt, IsOptional, IsString, IsUUID, Min, ValidateIf } from 'class-validator';
import { IsNotBlank } from '../../../common/validation/is-not-blank';
import { NotFuture, NotPast } from '../../../common/validation/date-bounds';

export class CreateInwardReceiptDto {
  @IsUUID() customer_id!: string;
  @IsNotBlank() @IsString() @NotFuture('Received date') receipt_at!: string; // ISO timestamp
  @IsNotBlank({ message: 'Receipt channel is required: choose walk-in or courier.' }) @IsIn(['WALK_IN', 'COURIER'], { message: 'Channel must be WALK_IN or COURIER.' }) receipt_channel!: string;
  /** Mandatory unless a DC exception is recorded (dc_exception_status other than NONE) -- same rule as the DB. */
  @ValidateIf((o) => !o.dc_exception_status || o.dc_exception_status === 'NONE')
  @IsNotBlank({ message: 'Customer DC number is required (or record that the DC is missing).' }) @IsString() customer_dc_number?: string;
  @IsOptional() @IsString() @NotFuture('DC date') dc_date?: string;
  @IsOptional() @IsIn(['NONE', 'PENDING', 'RESOLVED', 'REJECTED']) dc_exception_status?: string;
  @IsOptional() @IsString() dc_exception_reason?: string;
  @IsOptional() @IsString() courier_name?: string;
  /** Mandatory for a COURIER receipt (client feedback P1, 14 Dec 2026): the docket / AWB number. */
  @ValidateIf((o) => o.receipt_channel === 'COURIER')
  @IsNotBlank({ message: 'Courier docket / AWB number is required for a courier receipt.' }) @IsString() courier_awb?: string;
  @IsOptional() @IsInt() @Min(0) declared_quantity?: number;
  @IsOptional() @IsIn(['NORMAL', 'URGENT', 'CRITICAL']) priority?: string;
  /** Mandatory for URGENT / CRITICAL -- same rule as the DB. */
  @ValidateIf((o) => !!o.priority && o.priority !== 'NORMAL')
  @IsNotBlank({ message: 'Priority reason is required for URGENT / CRITICAL.' }) @IsString() priority_reason?: string;
  @IsOptional() @IsString() fiscal_year?: string;
  @IsOptional() @IsString() notes?: string;
}

export class CreateEquipmentGroupDto {
  @IsUUID() assembly_id!: string;
  @IsInt() @Min(1) quantity_received!: number;
  @IsOptional() @IsString() customer_dc_line?: string;
}

export class ExpandEquipmentGroupDto {
  @IsUUID() location_id!: string;
  @IsUUID() custodian_id!: string;
}

export class AddUnitPhotoDto {
  @IsNotBlank() @IsString() file_uri!: string;
  @IsNotBlank() @IsString() file_name!: string;
  @IsOptional() @IsString() photo_category?: string;
  @IsOptional() @IsString() mime_type?: string;
  @IsOptional() @IsInt() @Min(0) file_size_bytes?: number;
}

export class AssignEngineerDto {
  @IsUUID() engineer_id!: string;
  @IsOptional() @IsString() reassignment_reason?: string;
}

/** Warranty return: link a NEW job (from a new JIN) to the job it repeats. R-number + chain resolved by the DB. */
export class LinkRepeatJobDto {
  @IsUUID() repeat_of_job_id!: string;
  @IsNotBlank() @IsString() return_reason!: string;
}

/** POST /jobs/:id/hold and /jobs/:id/cancel (041): Purchase gives a reason, kept on the job's status history. */
export class JobStatusReasonDto {
  @IsNotBlank() @IsString() reason!: string;
}

export const JOB_STATUSES = ['JOB_CREATED', 'AWAITING_ASSIGNMENT', 'ASSIGNED', 'ACCEPTED', 'INSPECTION', 'ON_HOLD', 'CANCELLED', 'CLOSED', 'OUTSOURCED'];

/** GET /my-jobs (G1) */
export class MyJobsQueryDto {
  @ApiPropertyOptional({ enum: JOB_STATUSES, description: 'Only jobs in this service_jobs.status (default: all)' })
  @IsOptional() @IsIn(JOB_STATUSES) status?: string;

  @SortParam({ priority: true }) sort?: ListSort;
}
