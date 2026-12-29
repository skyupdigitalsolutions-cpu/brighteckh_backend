import { SortParam, type ListSort } from '../../../common/list-sort';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import {
  IsString, IsOptional, IsIn, Length, Matches, IsBoolean, IsNumber, IsUUID, IsObject, IsPositive, IsInt, Min, Max, MaxLength, ValidateIf,
} from 'class-validator';
import { PageQueryDto } from '../../purchase-desk/dto/purchase-desk.dto';
import { IsNotBlank } from '../../../common/validation/is-not-blank';

const CLASS2 = /^[0-9]{2}$/;

/** HSN (goods) / SAC: 4-8 digits, the same rule product invoicing checks (br08_build_sales_invoice). */
export const HSN_RE = /^[0-9]{4,8}$/;
const optText = () => Transform(({ value }) => (typeof value === 'string' ? (value.trim() || undefined) : value));

export class CreateItemDto {
  /** Omitted = the system issues the next code of the class (BR-01B IM-001: "never entered manually"). */
  @IsOptional() @Matches(/^[0-9]{12}$/, { message: 'item_code must be 12 digits' }) item_code?: string;
  @IsIn(['ITEM', 'COMPONENT', 'CONSUMABLE']) record_type!: string;
  @IsNotBlank() @IsString() @Length(1, 300) standard_name!: string;
  @IsOptional() @IsString() short_description?: string;
  @Matches(CLASS2) cc!: string;
  @Matches(CLASS2) ss!: string;
  @Matches(CLASS2) tt!: string;
  @IsOptional() @IsObject() detailed_spec?: Record<string, unknown>;
  @IsNotBlank() @IsString() base_uom!: string;
  @IsNotBlank() @IsString() use_case!: string;
  @IsOptional() @IsString() package_footprint?: string;
  @IsOptional() @IsObject() electrical_ratings?: Record<string, unknown>;
  @IsOptional() @IsString() material_grade?: string;
  @IsIn(['STOCK', 'NON_STOCK', 'CONSUMABLE']) stock_flag!: string;
  @IsOptional() @IsBoolean() batch_tracking?: boolean;
  @IsOptional() @IsBoolean() serial_tracking?: boolean;
  /** Optional since 28 Dec 2026 (product owner): the same-name check (409 DUPLICATE_SUSPECTED) replaces the manual note (IM-030). */
  @IsOptional() @IsString() @MaxLength(1000) duplicate_review_note?: string;
  @IsOptional() @optText() @Matches(HSN_RE, { message: 'HSN code must be 4 to 8 digits.' }) hsn_tax?: string; // IM-026
  /** true = the user saw the same-name matches and confirms this is a distinct item (BR-01B exception "similar ratings, incompatible design"). */
  @IsOptional() @IsBoolean() confirm_not_duplicate?: boolean;
  @ApiPropertyOptional({ maxLength: 120, example: 'B41231A8477M', description: '057: manufacturer part number (Item Master; every later step shows it). Needs `manufacturer`.' })
  @IsOptional() @optText() @IsString() @MaxLength(120) part_number?: string;
  @ApiPropertyOptional({ maxLength: 200, example: 'TDK Epcos', description: 'Manufacturer of part_number' })
  @ValidateIf((o) => !!o.part_number?.trim()) @IsNotBlank({ message: 'Manufacturer is required with a part number.' }) @IsString() @MaxLength(200) manufacturer?: string;
}

export class CreateAssemblyDto {
  /** Omitted = the system issues the next code of the class (AM-001). */
  @IsOptional() @Matches(/^[0-9]{12}$/) assembly_code?: string;
  @IsNotBlank() @IsString() @Length(1, 300) standard_name!: string;
  @Matches(CLASS2) cc!: string;
  @Matches(CLASS2) ss!: string;
  @Matches(CLASS2) tt!: string;
  @IsIn(['ELECTRONIC_CARD', 'MOTOR', 'DRIVE', 'MODULE', 'INSTRUMENT', 'OTHER']) assembly_type!: string;
  @IsNotBlank() @IsString() core_function!: string;
  @IsOptional() @IsObject() specifications?: Record<string, unknown>;
  @IsIn(['KNOWN', 'PARTIAL', 'UNKNOWN', 'NOT_APPLICABLE']) bom_status!: string;
  @IsBoolean() repairable!: boolean;   // AM-017 independent
  @IsBoolean() saleable!: boolean;     // AM-018 independent
  @IsNotBlank() @IsString() duplicate_review_note!: string; // AM-024 mandatory
  @IsOptional() @IsBoolean() confirm_not_duplicate?: boolean;
}

export class AddBomLineDto {
  @IsUUID() item_id!: string;
  @IsNumber() @IsPositive({ message: 'Quantity per assembly must be more than 0.' }) qty_per!: number;
  @IsNotBlank() @IsString() uom!: string;
  @IsOptional() @IsNumber() bom_revision?: number;
}

/** Operational Item Master fields that can change after creation (code, class, name, UOM never change here). FINANCE: hsn_tax only. */
export class UpdateItemDto {
  @ApiPropertyOptional({ nullable: true, example: '85322200', description: 'IM-026 HSN code, 4-8 digits; null = clear' })
  @IsOptional() @ValidateIf((_, v) => v !== null) @optText() @Matches(HSN_RE, { message: 'HSN code must be 4 to 8 digits.' }) hsn_tax?: string | null;
  @ApiPropertyOptional({ nullable: true, maxLength: 120 }) @IsOptional() @ValidateIf((_, v) => v !== null) @IsString() @MaxLength(120) short_description?: string | null;
  @ApiPropertyOptional({ nullable: true, minimum: 0 }) @IsOptional() @ValidateIf((_, v) => v !== null) @Type(() => Number) @IsNumber() @Min(0) reorder_min_qty?: number | null;
  @ApiPropertyOptional({ nullable: true, minimum: 0, maximum: 3650 }) @IsOptional() @ValidateIf((_, v) => v !== null) @Type(() => Number) @IsInt() @Min(0) @Max(3650) lead_time_days?: number | null;
  @ApiPropertyOptional({ nullable: true }) @IsOptional() @ValidateIf((_, v) => v !== null) @IsString() @MaxLength(2000) storage_instructions?: string | null;
  @ApiPropertyOptional({ nullable: true }) @IsOptional() @ValidateIf((_, v) => v !== null) @IsString() @MaxLength(2000) inspection_criteria?: string | null;
  @ApiPropertyOptional({ nullable: true, maxLength: 120, description: '057: manufacturer part number; null = clear. Needs `manufacturer` when set.' })
  @IsOptional() @ValidateIf((_, v) => v !== null) @IsString() @MaxLength(120) part_number?: string | null;
  @ApiPropertyOptional({ nullable: true, maxLength: 200, description: 'Manufacturer of part_number; omitted = keep the current one' })
  @IsOptional() @ValidateIf((_, v) => v !== null) @IsString() @MaxLength(200) manufacturer?: string | null;
}
export const ITEM_EDITABLE = ['hsn_tax', 'short_description', 'reorder_min_qty', 'lead_time_days', 'storage_instructions', 'inspection_criteria'] as const;

export class ItemDuplicateCheckDto {
  @ApiProperty() @IsNotBlank({ message: 'Name is required.' }) @IsString() @MaxLength(300) name!: string;
  @ApiPropertyOptional({ enum: ['ITEM', 'ASSEMBLY'], default: 'ITEM' }) @IsOptional() @IsIn(['ITEM', 'ASSEMBLY']) kind?: string;
}

export class ItemHsnListQueryDto extends PageQueryDto {
  @ApiPropertyOptional({ description: 'true = only items with no valid HSN code' })
  @IsOptional() @Transform(({ value }) => value === true || value === 'true') @IsBoolean() missing_hsn?: boolean;
  @ApiPropertyOptional({ description: 'true = only items an OPEN product sale needs that have no usable HSN code (the Finance task list)' })
  @IsOptional() @Transform(({ value }) => value === true || value === 'true') @IsBoolean() needed_for_sales?: boolean;
  @ApiPropertyOptional({ description: 'Item Master status (one value); omitted = all' })
  @IsOptional() @IsIn(['DRAFT', 'UNDER_REVIEW', 'APPROVED', 'ACTIVE', 'ON_HOLD', 'INACTIVE', 'SUPERSEDED']) status?: string;

  @SortParam() sort?: ListSort;
}
