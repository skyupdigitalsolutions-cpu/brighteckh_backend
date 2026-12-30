import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsIn, IsNumber, IsObject, IsOptional, IsPositive, IsString, IsUUID, Matches, MaxLength, ValidateIf } from 'class-validator';
import { IsNotBlank } from '../../../common/validation/is-not-blank';
import { NotFuture, NotPast } from '../../../common/validation/date-bounds';

export class CustodyAckDto {
  @IsOptional() @IsString() condition_note?: string;
}

export class StartSessionDto {}

export class PauseSessionDto {
  @IsNotBlank() @IsString() pause_reason!: string;
  @IsOptional() @IsString() pause_category?: string;
}

export class SubmitInspectionVersionDto {
  @IsNotBlank() @IsString() inspection_description!: string;
  @IsIn(['REPAIR_REQUIRED', 'NO_FAULT_FOUND', 'NOT_REPAIRABLE', 'EXTERNAL_REPAIR_REQUIRED', 'FURTHER_INSPECTION_REQUIRED'])
  outcome!: string;
  /** Mandatory on every version after the first (DB CHECK); the service checks it once it knows the version number. */
  @IsOptional() @IsString() amendment_reason?: string;
}

export class AddInspectionMediaDto {
  @IsIn(['PHOTO', 'VIDEO']) media_type!: string;
  @IsNotBlank() @IsString() file_uri!: string;
  @IsNotBlank() @IsString() file_name!: string;
  @IsOptional() customer_visible?: boolean;
}

/** POST /jobs/:id/photos (046): optional custody / repair photo; file_uri from POST /uploads. */
export class AddJobPhotoDto {
  @ApiProperty({ enum: ['CUSTODY', 'REPAIR'] }) @IsIn(['CUSTODY', 'REPAIR']) stage!: string;
  @ApiPropertyOptional({ enum: ['PHOTO', 'VIDEO'], default: 'PHOTO' }) @IsOptional() @IsIn(['PHOTO', 'VIDEO']) media_type?: string;
  @ApiProperty({ example: '/api/uploads/0b9f…' }) @IsNotBlank() @IsString() file_uri!: string;
  @ApiProperty() @IsNotBlank() @IsString() @MaxLength(255) file_name!: string;
}

export class ReviewInspectionDto {
  @IsIn(['ACCEPT', 'RETURN']) decision!: string;
  /** Mandatory to RETURN a report (DB CHECK on br03_inspection_reviews); optional to ACCEPT. */
  @ValidateIf((o) => o.decision === 'RETURN')
  @IsNotBlank({ message: 'A comment is required to return the report: say what the engineer must change.' })
  @IsString() comment?: string;
}

export class CreateMaterialRequestDto {
  @IsIn(['NORMAL', 'URGENT', 'CRITICAL']) priority!: string;
  @IsOptional() @IsString() @NotPast('Required by date') required_by_date?: string;
  /** Mandatory when a required-by date is given (DB CHECK on br03_material_requests). */
  @ValidateIf((o) => typeof o.required_by_date === 'string' && o.required_by_date.trim() !== '')
  @IsNotBlank({ message: 'Required-by reason is required when a required-by date is given.' })
  @IsString() required_by_reason?: string;
}

export class AddMaterialLineDto {
  @IsUUID() item_bridge_id!: string;
  @IsNumber() @IsPositive() quantity!: number;
  @IsOptional() @IsString() preferred_manufacturer?: string;
  @IsOptional() @IsString() preferred_part_number?: string;
  /** Mandatory when a preferred manufacturer or part number is given (DB CHECK on br03_material_request_lines). */
  @ValidateIf((o) => [o.preferred_manufacturer, o.preferred_part_number].some((v) => typeof v === 'string' && v.trim() !== ''))
  @IsNotBlank({ message: 'Preference reason is required when a preferred manufacturer or part number is given.' })
  @IsString() preference_reason?: string;
  @IsOptional() @IsString() technical_note?: string;
}

export class CreateChangeRequestDto {
  @IsNotBlank() @IsString() change_reason!: string;
  @IsObject() proposed_change!: Record<string, unknown>;
}

export class ReviewChangeRequestDto {
  @IsIn(['ACCEPTED', 'REJECTED']) decision!: string;
  @IsOptional() @IsString() comment?: string;
}

/** GET /material-requests/:id/catalogue (G10) */
export class CatalogueQueryDto {
  @ApiPropertyOptional({ description: 'Case-insensitive match on item code or name (bridge and Item Master). Max 100 chars.' })
  @IsOptional() @IsString() @MaxLength(100) search?: string;
  @ApiPropertyOptional({ description: 'Max rows, 1-200 (default 50)', example: '50' })
  @IsOptional() @Matches(/^(?:[1-9]\d?|1\d\d|200)$/, { message: 'limit must be an integer between 1 and 200' }) limit?: string;
}
