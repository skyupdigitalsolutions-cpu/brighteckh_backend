import { SortParam, type ListSort } from '../../../common/list-sort';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsIn, IsOptional, IsUUID } from 'class-validator';
import { PageQueryDto } from '../../purchase-desk/dto/purchase-desk.dto';
import { apply, csvArray } from '../../purchase-desk/dto/stores-desk.dto';
import { CASE_STATUSES } from './br09.dto';

/**
 * BR-09 desk reads (9 Dec 2026, no migration) for the warranty / support-case screens. Purchase-desk conventions: company from the
 * token, `page` / `page_size` (<= 100), csv filters, `search`, unknown params 400. Read-only.
 */

const WARRANTY = ['IN_WARRANTY', 'OUT_OF_WARRANTY', 'UNKNOWN'] as const;

// ------------------------------------------------------------------ GET /support-desk/cases

export class SupportCaseListQueryDto extends PageQueryDto {
  @ApiPropertyOptional({ type: String, example: 'REGISTERED,UNDER_REVIEW', description: `Case status (comma-separated; ${CASE_STATUSES.join(', ')})` })
  @apply(csvArray(CASE_STATUSES))
  status?: string[];

  @ApiPropertyOptional({ type: String, example: 'IN_WARRANTY', description: `Warranty status (comma-separated; ${WARRANTY.join(', ')})` })
  @apply(csvArray(WARRANTY))
  warranty_status?: string[];

  @ApiPropertyOptional({ enum: ['true', 'false'], description: 'true = no original job matched yet (Purchase matching queue)' })
  @IsOptional() @IsIn(['true', 'false']) unmatched?: string;

  @SortParam({ priority: true }) sort?: ListSort;
}

export class SupportCaseListRow {
  @ApiProperty({ format: 'uuid' }) id!: string;
  @ApiProperty() case_number!: string;
  @ApiProperty({ enum: CASE_STATUSES }) case_status!: string;
  @ApiProperty() complaint_type!: string;
  @ApiProperty() channel!: string;
  @ApiProperty({ enum: ['NORMAL', 'URGENT', 'CRITICAL'] }) priority!: string;
  @ApiProperty({ format: 'uuid' }) customer_id!: string;
  @ApiProperty() customer_name!: string;
  @ApiProperty() customer_code!: string;
  @ApiProperty() contact_name!: string;
  @ApiProperty() fault_description!: string;
  @ApiProperty({ type: 'string', nullable: true }) customer_reference!: string | null;
  @ApiProperty({ type: 'string', format: 'uuid', nullable: true }) original_job_id!: string | null;
  @ApiProperty({ type: 'string', nullable: true }) original_job_number!: string | null;
  @ApiProperty({ enum: WARRANTY }) warranty_status!: string;
  @ApiProperty({ type: 'string', format: 'date', nullable: true }) warranty_end_date!: string | null;
  @ApiProperty({ format: 'date-time' }) registered_at!: string;
  @ApiProperty({ type: 'string', nullable: true }) registered_by_name!: string | null;
  @ApiProperty({ type: 'string', nullable: true }) assigned_to_name!: string | null;
  @ApiProperty({ type: 'integer' }) repeat_jobs!: number;
  @ApiProperty({ type: 'string', nullable: true, description: 'Resolution of the current claim decision' }) current_resolution!: string | null;
  @ApiProperty({ type: 'integer', description: 'Credit-note requests still REQUESTED (waiting for Finance)' }) open_credit_note_requests!: number;
  @ApiProperty({ type: 'string', nullable: true, description: 'Why the case cannot close yet (null when closed / cancelled)' })
  closure_blocker!: string | null;
}

export class SupportCaseListPage {
  @ApiProperty({ type: [SupportCaseListRow], description: 'Open cases first (by priority), then newest registered' }) rows!: SupportCaseListRow[];
  @ApiProperty({ type: 'integer' }) total!: number;
  @ApiProperty({ type: 'integer' }) page!: number;
  @ApiProperty({ type: 'integer' }) page_size!: number;
  @ApiProperty({ type: 'object', additionalProperties: { type: 'integer' }, description: 'Cases per status over company + search only; zeros included' })
  counts_by_status!: Record<string, number>;
}

// ------------------------------------------------------------------ GET /support-desk/customer-jobs

export class CustomerJobsQueryDto extends PageQueryDto {
  @ApiPropertyOptional({ format: 'uuid', description: 'The customer (required unless case_id is given)' })
  @IsOptional() @IsUUID() customer_id?: string;

  @ApiPropertyOptional({ format: 'uuid', description: "Use this case's customer" })
  @IsOptional() @IsUUID() case_id?: string;

  @SortParam() sort?: ListSort;
}

export class CustomerJobRow {
  @ApiProperty({ format: 'uuid' }) job_id!: string;
  @ApiProperty() job_number!: string;
  @ApiProperty() job_status!: string;
  @ApiProperty() assembly_name!: string;
  @ApiProperty({ type: 'string', nullable: true }) serial_number!: string | null;
  @ApiProperty() challan_number!: string;
  @ApiProperty({ type: 'string', format: 'date' }) dispatch_date!: string;
  @ApiProperty({ type: 'string', format: 'date', nullable: true, description: 'Proof-of-delivery date (warranty starts here)' }) delivered_on!: string | null;
  @ApiProperty({ type: 'integer', description: 'Warranty term (assembly term, else 3 months)' }) warranty_months!: number;
  @ApiProperty({ type: 'string', format: 'date', nullable: true }) warranty_end_date!: string | null;
  @ApiProperty({ enum: WARRANTY, description: 'Advisory, from today; UNKNOWN until a proof of delivery exists' }) warranty_status!: string;
  @ApiProperty({ type: 'string', nullable: true, description: 'R01, R02 … when this job is itself a repeat return' }) repeat_ref!: string | null;
}

export class CustomerJobsPage {
  @ApiProperty({ type: [CustomerJobRow], description: 'Newest dispatch first' }) rows!: CustomerJobRow[];
  @ApiProperty({ type: 'integer' }) total!: number;
  @ApiProperty({ type: 'integer' }) page!: number;
  @ApiProperty({ type: 'integer' }) page_size!: number;
}

// ------------------------------------------------------------------ GET /support-desk/repeat-candidates

export class RepeatCandidatesQueryDto extends PageQueryDto {
  @ApiProperty({ format: 'uuid' }) @IsUUID() case_id!: string;

  @SortParam() sort?: ListSort;
}

export class RepeatCandidateRow {
  @ApiProperty({ format: 'uuid' }) job_id!: string;
  @ApiProperty() job_number!: string;
  @ApiProperty() job_status!: string;
  @ApiProperty() jin_number!: string;
  @ApiProperty() assembly_name!: string;
  @ApiProperty({ type: 'string', nullable: true }) serial_number!: string | null;
  @ApiProperty({ format: 'date-time' }) created_at!: string;
  @ApiProperty({ type: 'string', nullable: true, description: 'R01 … when already linked as a repeat return' }) repeat_ref!: string | null;
  @ApiProperty({ type: 'string', nullable: true, description: 'Original job of that repeat link' }) repeat_of_job_number!: string | null;
  @ApiProperty({
    enum: ['ATTACH', 'LINK_AND_ATTACH', 'OTHER_ORIGINAL'],
    description: 'ATTACH = already a repeat of the case original (POST /support-cases/:id/repeat-jobs); LINK_AND_ATTACH = not a repeat '
      + 'yet (POST /jobs/:id/repeat-link first); OTHER_ORIGINAL = a repeat of a different job (cannot join this case)',
  })
  action!: string;
}

export class RepeatCandidatesPage {
  @ApiProperty({ type: [RepeatCandidateRow], description: 'Newest job first' }) rows!: RepeatCandidateRow[];
  @ApiProperty({ type: 'integer' }) total!: number;
  @ApiProperty({ type: 'integer' }) page!: number;
  @ApiProperty({ type: 'integer' }) page_size!: number;
}

// ------------------------------------------------------------------ GET /support-desk/credit-note-requests

export const CN_REQUEST_STATUSES = ['REQUESTED', 'FULFILLED', 'DECLINED'] as const;

export class CnRequestListQueryDto extends PageQueryDto {
  @ApiPropertyOptional({ type: String, example: 'REQUESTED', description: `Status (comma-separated; ${CN_REQUEST_STATUSES.join(', ')})` })
  @apply(csvArray(CN_REQUEST_STATUSES))
  status?: string[];

  @SortParam() sort?: ListSort;
}

export class CnRequestRow {
  @ApiProperty({ format: 'uuid' }) id!: string;
  @ApiProperty({ enum: CN_REQUEST_STATUSES }) request_status!: string;
  @ApiProperty({ format: 'date-time' }) requested_at!: string;
  @ApiProperty({ type: 'string', nullable: true }) requested_by_name!: string | null;
  @ApiProperty({ type: 'string', format: 'date-time', nullable: true }) resolved_at!: string | null;
  @ApiProperty({ type: 'string', nullable: true }) resolved_by_name!: string | null;
  @ApiProperty({ type: 'string', nullable: true }) decline_reason!: string | null;
  @ApiProperty({ format: 'uuid' }) case_id!: string;
  @ApiProperty() case_number!: string;
  @ApiProperty() customer_name!: string;
  @ApiProperty({ type: 'string', nullable: true, description: 'Resolution of the decision that raised the request' }) resolution!: string | null;
  @ApiProperty({ format: 'uuid' }) invoice_id!: string;
  @ApiProperty() invoice_number!: string;
  @ApiProperty() invoice_status!: string;
  @ApiProperty({ description: 'Integer paise as a decimal string' }) invoice_total_paise!: string;
  @ApiProperty() failed_job_number!: string;
  @ApiProperty({ type: 'string', format: 'uuid', nullable: true }) credit_note_id!: string | null;
  @ApiProperty({ type: 'string', nullable: true }) credit_note_number!: string | null;
}

export class CnRequestPage {
  @ApiProperty({ type: [CnRequestRow], description: 'REQUESTED first, then newest' }) rows!: CnRequestRow[];
  @ApiProperty({ type: 'integer' }) total!: number;
  @ApiProperty({ type: 'integer' }) page!: number;
  @ApiProperty({ type: 'integer' }) page_size!: number;
  @ApiProperty({ type: 'object', additionalProperties: { type: 'integer' }, description: 'Requests per status over company + search; zeros included' })
  counts_by_status!: Record<string, number>;
}

// ------------------------------------------------------------------ GET /engineer/support-assessments

export class EngineerAssessmentsQueryDto extends PageQueryDto {
  @ApiPropertyOptional({ enum: ['true', 'false'], description: 'true = only repeat jobs with no assessment yet' })
  @IsOptional() @IsIn(['true', 'false']) pending?: string;

  @SortParam({ priority: true }) sort?: ListSort;
}

export class EngineerAssessmentRow {
  @ApiProperty({ format: 'uuid' }) case_id!: string;
  @ApiProperty() case_number!: string;
  @ApiProperty({ enum: CASE_STATUSES }) case_status!: string;
  @ApiProperty() complaint_type!: string;
  @ApiProperty() fault_description!: string;
  @ApiProperty() customer_name!: string;
  @ApiProperty({ format: 'uuid' }) repeat_job_id!: string;
  @ApiProperty() job_number!: string;
  @ApiProperty({ type: 'string', nullable: true }) repeat_ref!: string | null;
  @ApiProperty({ type: 'string', nullable: true }) original_job_number!: string | null;
  @ApiProperty() assembly_name!: string;
  @ApiProperty({ type: 'string', nullable: true }) serial_number!: string | null;
  @ApiProperty({ type: 'integer' }) assessments!: number;
  @ApiProperty({ type: 'string', nullable: true }) latest_outcome!: string | null;
  @ApiProperty({ format: 'date-time' }) linked_at!: string;
}

export class EngineerAssessmentsPage {
  @ApiProperty({ type: [EngineerAssessmentRow], description: 'Not yet assessed first, then oldest link' }) rows!: EngineerAssessmentRow[];
  @ApiProperty({ type: 'integer' }) total!: number;
  @ApiProperty({ type: 'integer' }) page!: number;
  @ApiProperty({ type: 'integer' }) page_size!: number;
}
