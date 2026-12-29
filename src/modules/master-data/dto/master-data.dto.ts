import { SortParam, type ListSort } from '../../../common/list-sort';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize, IsArray, IsBoolean, IsEmail, IsIn, IsInt, IsOptional, IsString, IsUUID, Matches, Max, MaxLength, Min, ValidateIf,
} from 'class-validator';
import { IsIndianMobile } from '../../../common/validation/indian-mobile';
import { IsNotBlank } from '../../../common/validation/is-not-blank';
import { PageQueryDto } from '../../purchase-desk/dto/purchase-desk.dto';

/** "A,B" or repeated ?x=A&x=B -> ['A','B']. */
const csv = () =>
  Transform(({ value }) => {
    if (value === undefined || value === null) return undefined;
    const parts = (Array.isArray(value) ? value : [value]).flatMap((v) => String(v).split(','));
    return parts.map((s) => s.trim()).filter(Boolean);
  });
/** Optional text: "" / "   " -> undefined (left out), anything else trimmed. */
const optText = () => Transform(({ value }) => (typeof value === 'string' ? (value.trim() || undefined) : value));
/** Upper-cased + trimmed (GSTIN, PAN). */
const upper = () => Transform(({ value }) => (typeof value === 'string' ? (value.trim().toUpperCase() || undefined) : value));

export const GSTIN_RE = /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/;
export const PAN_RE = /^[A-Z]{5}[0-9]{4}[A-Z]$/;
/** Phone fields use @IsIndianMobile (src/common/validation/indian-mobile.ts): 10 digits starting 6-9, optional +91 / 0. */
const STATE_RE = /^[0-9]{2}$/;

export const CUSTOMER_STATUSES = ['PENDING_APPROVAL', 'APPROVED', 'REJECTED', 'INACTIVE'];
export const SUPPLIER_STATUSES = ['DRAFT', 'PENDING', 'ACTIVE', 'SUSPENDED'];
export const EQUIPMENT_STATUSES = ['PENDING_APPROVAL', 'APPROVED', 'REJECTED', 'INACTIVE'];

// ------------------------------------------------------------------ customers

class CustomerFields {
  @ApiPropertyOptional({ maxLength: 200, description: 'Trade / display name (BR-01C)' })
  @IsOptional() @optText() @IsString() @MaxLength(200) trade_name?: string;
  @ApiPropertyOptional({ maxLength: 150 }) @IsOptional() @optText() @IsString() @MaxLength(150) contact_person?: string;
  @ApiPropertyOptional({ example: '+91 98450 12345' })
  @IsOptional() @optText() @IsIndianMobile() whatsapp?: string;
  @ApiPropertyOptional({ maxLength: 254 })
  @IsOptional() @optText() @IsEmail({}, { message: 'Email must be a valid email address.' }) @MaxLength(254) primary_email?: string;
  @ApiPropertyOptional({ description: 'Billing address (printed on invoices)' })
  @IsOptional() @optText() @IsString() @MaxLength(1000) billing_address?: string;
  @ApiPropertyOptional({ example: '29AABCB1234C1Z5', description: 'GST-registered customers only. The state is taken from its first two digits.' })
  @IsOptional() @upper() @Matches(GSTIN_RE, { message: 'GSTIN must be 15 characters, like 29AABCB1234C1Z5.' }) gstin?: string;
  @ApiPropertyOptional({ example: '29', description: 'GST state code (2 digits). Must match the GSTIN when one is given.' })
  @IsOptional() @optText() @Matches(STATE_RE, { message: 'State must be a 2-digit GST state code.' }) state_code?: string;
  @ApiPropertyOptional({ example: 'AABCB1234C' })
  @IsOptional() @upper() @Matches(PAN_RE, { message: 'PAN must be 10 characters, like AABCB1234C.' }) pan?: string;
  @ApiPropertyOptional({ minimum: 0, maximum: 365, description: 'Credit days for invoices (default 30)' })
  @IsOptional() @Type(() => Number) @IsInt() @Min(0) @Max(365) credit_days?: number;
}

export class CreateCustomerDto extends CustomerFields {
  @ApiProperty({ example: '+91 98450 12345', description: 'Mandatory since 14 Dec 2026 (client feedback S1): 10-digit Indian mobile' })
  @optText() @IsNotBlank({ message: 'Mobile is required.' }) @IsIndianMobile() mobile!: string;
  @ApiProperty({ maxLength: 200, description: 'Legal / registered name' })
  @IsNotBlank({ message: 'Customer name is required.' }) @IsString() @MaxLength(200) customer_name!: string;
  @ApiPropertyOptional({ maxLength: 1000, description: 'Optional since 28 Dec 2026 (product owner): duplicates are detected automatically '
    + '(same GSTIN / mobile = 409 DUPLICATE, same name = 409 DUPLICATE_SUSPECTED). Free text if the user wants to add a note.' })
  @IsOptional() @IsString() @MaxLength(1000) duplicate_review_note?: string;
  @ApiPropertyOptional({ description: 'true = the user has seen the similar-name matches and confirms this is a different customer' })
  @IsOptional() @IsBoolean() confirm_not_duplicate?: boolean;
}

export class UpdateCustomerDto extends CustomerFields {
  @ApiPropertyOptional({ example: '+91 98450 12345', description: 'Omitted = unchanged; a customer saved without one must add it on edit' })
  @IsOptional() @optText() @IsIndianMobile() mobile?: string;
  @ApiPropertyOptional({ maxLength: 200 })
  @IsOptional() @IsNotBlank({ message: 'Customer name cannot be blank.' }) @IsString() @MaxLength(200) customer_name?: string;
  @ApiPropertyOptional({ maxLength: 1000, description: 'Optional; blank clears it' })
  @IsOptional() @IsString() @MaxLength(1000) duplicate_review_note?: string;
  @ApiPropertyOptional() @IsOptional() @IsBoolean() confirm_not_duplicate?: boolean;
  @ApiPropertyOptional({ description: 'true = clear the GSTIN (customer is not GST-registered)' })
  @IsOptional() @IsBoolean() clear_gstin?: boolean;
}

export class CustomerDuplicateCheckDto {
  @ApiPropertyOptional() @IsOptional() @optText() @IsString() @MaxLength(200) customer_name?: string;
  @ApiPropertyOptional() @IsOptional() @upper() @IsString() @MaxLength(15) gstin?: string;
  @ApiPropertyOptional() @IsOptional() @optText() @IsString() @MaxLength(30) mobile?: string;
  @ApiPropertyOptional() @IsOptional() @optText() @IsString() @MaxLength(30) whatsapp?: string;
  @ApiPropertyOptional() @IsOptional() @optText() @IsString() @MaxLength(254) primary_email?: string;
  @ApiPropertyOptional({ format: 'uuid', description: 'Leave this record out (when editing it)' })
  @IsOptional() @IsUUID() exclude_id?: string;
}

export class CustomerListQueryDto extends PageQueryDto {
  @ApiPropertyOptional({ type: String, description: `One or more of ${CUSTOMER_STATUSES.join(', ')} (comma-separated)` })
  @IsOptional() @csv() @IsArray() @ArrayMaxSize(4) @IsIn(CUSTOMER_STATUSES, { each: true }) status?: string[];

  @SortParam() sort?: ListSort;
}

// ------------------------------------------------------------------ suppliers

class SupplierFields {
  @ApiPropertyOptional({ maxLength: 150, description: 'Trade name' })
  @IsOptional() @optText() @IsString() @MaxLength(150) display_name?: string;
  @ApiPropertyOptional({ enum: ['SUPPLIER', 'SUPPLIER_CUSTOMER'], description: 'SUPPLIER_CUSTOMER = the same legal party also buys from us' })
  @IsOptional() @IsIn(['SUPPLIER', 'SUPPLIER_CUSTOMER']) supplier_role?: string;
  @ApiPropertyOptional() @IsOptional() @upper() @Matches(GSTIN_RE, { message: 'GSTIN must be 15 characters, like 29AABCB1234C1Z5.' }) gstin?: string;
  @ApiPropertyOptional() @IsOptional() @optText() @Matches(STATE_RE, { message: 'State must be a 2-digit GST state code.' }) state_code?: string;
  @ApiPropertyOptional() @IsOptional() @upper() @Matches(PAN_RE, { message: 'PAN must be 10 characters, like AABCB1234C.' }) pan?: string;
  @ApiPropertyOptional({ maxLength: 60 }) @IsOptional() @optText() @IsString() @MaxLength(60) payment_terms?: string;
  @ApiPropertyOptional({ maxLength: 150 }) @IsOptional() @optText() @IsString() @MaxLength(150) contact_person?: string;
  @ApiPropertyOptional() @IsOptional() @optText() @IsIndianMobile() whatsapp?: string;
  @ApiPropertyOptional() @IsOptional() @optText() @IsEmail({}, { message: 'Email must be a valid email address.' }) @MaxLength(254) email?: string;
  @ApiPropertyOptional() @IsOptional() @optText() @IsString() @MaxLength(1000) address?: string;
  @ApiPropertyOptional({ maxLength: 300, description: 'Material / service scope' })
  @IsOptional() @optText() @IsString() @MaxLength(300) material_scope?: string;
  @ApiPropertyOptional({ minimum: 0, maximum: 365 }) @IsOptional() @Type(() => Number) @IsInt() @Min(0) @Max(365) lead_time_days?: number;
  @ApiPropertyOptional({ default: false, description: 'Service subcontractor: Purchase can send repair jobs to this supplier (052)' })
  @IsOptional() @IsBoolean() is_service_subcontractor?: boolean;
}

export class CreateSupplierDto extends SupplierFields {
  @ApiProperty({ example: '+91 98450 12345', description: 'Mandatory since 14 Dec 2026 (client feedback P3): 10-digit Indian mobile' })
  @optText() @IsNotBlank({ message: 'Mobile is required.' }) @IsIndianMobile() mobile!: string;
  @ApiProperty({ maxLength: 200, description: 'Registered legal name' })
  @IsNotBlank({ message: 'Legal name is required.' }) @IsString() @MaxLength(200) legal_name!: string;
  @ApiPropertyOptional({ maxLength: 1000, description: 'Optional since 28 Dec 2026 (product owner): duplicates are detected automatically '
    + '(same GSTIN = 409 DUPLICATE, same name = 409 DUPLICATE_SUSPECTED).' })
  @IsOptional() @IsString() @MaxLength(1000) duplicate_review_note?: string;
  @ApiPropertyOptional() @IsOptional() @IsBoolean() confirm_not_duplicate?: boolean;
}

export class SupplierDuplicateCheckDto {
  @ApiPropertyOptional() @IsOptional() @optText() @IsString() @MaxLength(200) legal_name?: string;
  @ApiPropertyOptional() @IsOptional() @upper() @IsString() @MaxLength(15) gstin?: string;
  @ApiPropertyOptional() @IsOptional() @optText() @IsString() @MaxLength(30) mobile?: string;
  @ApiPropertyOptional() @IsOptional() @optText() @IsString() @MaxLength(254) email?: string;
  @ApiPropertyOptional({ format: 'uuid' }) @IsOptional() @IsUUID() exclude_id?: string;
}

export class SupplierListQueryDto extends PageQueryDto {
  @ApiPropertyOptional({ type: String, description: `One or more of ${SUPPLIER_STATUSES.join(', ')}` })
  @IsOptional() @csv() @IsArray() @ArrayMaxSize(4) @IsIn(SUPPLIER_STATUSES, { each: true }) status?: string[];
  @ApiPropertyOptional({ description: 'true = only service subcontractors (external repair vendors), false = only the others' })
  @IsOptional() @Transform(({ value }) => (value === 'true' || value === true ? true : value === 'false' || value === false ? false : value))
  @IsBoolean() service_subcontractor?: boolean;

  @SortParam() sort?: ListSort;
}

export class SetServiceSubcontractorDto {
  @ApiProperty({ description: 'true = Purchase may send repair jobs to this supplier as an external vendor' })
  @IsBoolean() is_service_subcontractor!: boolean;
}

// ------------------------------------------------------------------ equipment models (`assemblies`)

export class CreateEquipmentModelDto {
  @ApiProperty({ maxLength: 250, example: 'AC Drive 7.5 kW' })
  @IsNotBlank({ message: 'Equipment name is required.' }) @IsString() @MaxLength(250) assembly_name!: string;
  @ApiPropertyOptional({ default: true }) @IsOptional() @IsBoolean() repairable?: boolean;
  @ApiPropertyOptional({ default: false }) @IsOptional() @IsBoolean() saleable?: boolean;
  @ApiProperty()
  @IsNotBlank({ message: 'Duplicate review note is required: say what you checked and why this is a new equipment model.' })
  @IsString() @MaxLength(1000) duplicate_review_note!: string;
  @ApiPropertyOptional() @IsOptional() @IsBoolean() confirm_not_duplicate?: boolean;
}

export class EquipmentModelListQueryDto extends PageQueryDto {
  @ApiPropertyOptional({ type: String, description: `One or more of ${EQUIPMENT_STATUSES.join(', ')}` })
  @IsOptional() @csv() @IsArray() @ArrayMaxSize(4) @IsIn(EQUIPMENT_STATUSES, { each: true }) status?: string[];

  @SortParam() sort?: ListSort;
}

export class NameDuplicateCheckDto {
  @ApiProperty() @IsNotBlank({ message: 'Name is required.' }) @IsString() @MaxLength(300) name!: string;
  @ApiPropertyOptional({ format: 'uuid' }) @IsOptional() @IsUUID() exclude_id?: string;
}

// ------------------------------------------------------------------ decisions

export class ApproveMasterDto {
  @ApiPropertyOptional({ maxLength: 500 }) @IsOptional() @optText() @IsString() @MaxLength(500) note?: string;
}
export class RejectMasterDto {
  @ApiProperty({ maxLength: 500, description: 'Why it is rejected / returned (shown to the creator)' })
  @IsNotBlank({ message: 'Reason is required.' }) @IsString() @MaxLength(500) reason!: string;
}

// ------------------------------------------------------------------ responses (documented loosely; rows are DB rows + names)

export class DuplicateMatch {
  @ApiProperty({ format: 'uuid' }) id!: string;
  @ApiProperty() code!: string;
  @ApiProperty() name!: string;
  @ApiProperty() status!: string;
  @ApiProperty({ type: [String], description: 'SAME_GSTIN | SAME_NAME | SIMILAR_NAME | SAME_MOBILE | SAME_EMAIL | SAME_ALIAS' })
  reasons!: string[];
  @ApiProperty({ description: 'true = the server refuses a new record with this match (same GSTIN); SAME_NAME needs confirm_not_duplicate' })
  blocking!: boolean;
}
export class DuplicateCheckResponse {
  @ApiProperty({ type: [DuplicateMatch] }) matches!: DuplicateMatch[];
}
export class MasterDataConfigResponse {
  @ApiProperty({ nullable: true, type: String, description: 'company_policy_config.customer_approval_authority_role (null = approval BLOCKED)' })
  customer_approver_role!: string | null;
  @ApiProperty({ description: 'Item / Assembly Master + equipment-model approver (fixed)' }) item_approver_role!: string;
  @ApiProperty() can_create_customers!: boolean;
  @ApiProperty() can_approve_customers!: boolean;
  @ApiProperty() can_create_suppliers!: boolean;
  @ApiProperty() can_create_items!: boolean;
  @ApiProperty() can_edit_hsn!: boolean;
}
