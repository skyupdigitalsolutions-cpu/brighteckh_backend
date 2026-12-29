import { SortParam, type ListSort } from '../../../common/list-sort';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import { IsBoolean, IsEmail, IsIn, IsInt, IsOptional, IsString, IsUUID, Max, MaxLength, Min, ValidateIf } from 'class-validator';

const notNull = (_: unknown, v: unknown) => v !== null;

/** GET /notifications */
export class NotificationListQueryDto {
  @ApiPropertyOptional({ default: 1 }) @IsOptional() @Type(() => Number) @IsInt() @Min(1) page?: number;
  @ApiPropertyOptional({ default: 20, maximum: 100 }) @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(100) page_size?: number;
  @ApiPropertyOptional({ description: 'true = unread only' })
  @IsOptional() @Transform(({ value }) => value === true || value === 'true') @IsBoolean() unread?: boolean;

  @SortParam() sort?: ListSort;
}

/** PUT /notifications/settings (SYSTEM_ADMIN). Omitted = unchanged, null = clear (sender fields only). */
export class NotificationSettingsDto {
  @ApiPropertyOptional({ description: 'Master switch for EXTERNAL messages (email / WhatsApp / SMS). Off = logged to the outbox only.' })
  @IsOptional() @IsBoolean() notifications_enabled?: boolean;
  @ApiPropertyOptional({ example: 3 }) @IsOptional() @IsInt() @Min(1) @Max(90) po_followup_days?: number;
  @ApiPropertyOptional({ example: 5 }) @IsOptional() @IsInt() @Min(1) @Max(90) grn_followup_days?: number;
  @ApiPropertyOptional({ example: 3 }) @IsOptional() @IsInt() @Min(1) @Max(90) payment_reminder_days?: number;
  @ApiPropertyOptional({ nullable: true, description: 'Sender email address for this company (branch)' })
  @IsOptional() @ValidateIf(notNull) @IsEmail() notification_email_from?: string | null;
  @ApiPropertyOptional({ nullable: true }) @IsOptional() @ValidateIf(notNull) @IsString() @MaxLength(120) notification_email_from_name?: string | null;
  @ApiPropertyOptional({ nullable: true, description: 'WhatsApp Business phone-number id for this company' })
  @IsOptional() @ValidateIf(notNull) @IsString() @MaxLength(60) notification_whatsapp_sender?: string | null;
  @ApiPropertyOptional({ nullable: true, description: 'SMS sender id (DLT header) for this company' })
  @IsOptional() @ValidateIf(notNull) @IsString() @MaxLength(20) notification_sms_sender_id?: string | null;
}

/** GET /notifications/outbox (SYSTEM_ADMIN) */
export class OutboxQueryDto {
  @ApiPropertyOptional({ default: 1 }) @IsOptional() @Type(() => Number) @IsInt() @Min(1) page?: number;
  @ApiPropertyOptional({ default: 25 }) @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(100) page_size?: number;
  @ApiPropertyOptional({ enum: ['SUPPRESSED', 'QUEUED', 'SENT', 'FAILED', 'SKIPPED'] })
  @IsOptional() @IsIn(['SUPPRESSED', 'QUEUED', 'SENT', 'FAILED', 'SKIPPED']) status?: string;

  @SortParam() sort?: ListSort;
}

export class UserNotification {
  @ApiProperty() id!: string;
  @ApiProperty() notif_type!: string;
  @ApiProperty() title!: string;
  @ApiProperty({ nullable: true, type: String }) body!: string | null;
  @ApiProperty({ nullable: true, type: String }) entity_table!: string | null;
  @ApiProperty({ nullable: true, type: String }) entity_id!: string | null;
  @ApiProperty({ nullable: true, type: String, description: 'In-app path to open (role-specific)' }) link!: string | null;
  @ApiProperty() created_at!: Date;
  @ApiProperty({ nullable: true, type: Date }) read_at!: Date | null;
  @ApiProperty({ nullable: true, type: Date, description: 'Task alerts only: when the thing it asked for was done (it is then also read)' })
  resolved_at!: Date | null;
  @ApiProperty({ nullable: true, type: String, example: 'Invoiced', description: 'Why it was resolved (Invoiced / No longer pending / Superseded / …)' })
  resolved_reason!: string | null;
}
export class UserNotificationPage {
  @ApiProperty({ type: [UserNotification] }) rows!: UserNotification[];
  @ApiProperty() total!: number;
  @ApiProperty() unread!: number;
  @ApiProperty() page!: number;
  @ApiProperty() page_size!: number;
}
export class UnreadCount { @ApiProperty() unread!: number; }
export class MarkAllResult { @ApiProperty() marked!: number; }

export class NotificationSettings {
  @ApiProperty() notifications_enabled!: boolean;
  @ApiProperty() po_followup_days!: number;
  @ApiProperty() grn_followup_days!: number;
  @ApiProperty() payment_reminder_days!: number;
  @ApiProperty({ nullable: true, type: String }) notification_email_from!: string | null;
  @ApiProperty({ nullable: true, type: String }) notification_email_from_name!: string | null;
  @ApiProperty({ nullable: true, type: String }) notification_whatsapp_sender!: string | null;
  @ApiProperty({ nullable: true, type: String }) notification_sms_sender_id!: string | null;
  @ApiProperty({ description: 'Which providers have credentials in the server environment (values never returned)' })
  providers!: Record<string, boolean>;
}

export class OutboxRow {
  @ApiProperty() id!: string;
  @ApiProperty() event_code!: string;
  @ApiProperty() recipient_kind!: string;
  @ApiProperty({ nullable: true, type: String }) recipient_name!: string | null;
  @ApiProperty() status!: string;
  @ApiProperty({ nullable: true, type: String }) status_reason!: string | null;
  @ApiProperty({ nullable: true, type: String }) channel!: string | null;
  @ApiProperty({ nullable: true, type: String }) entity_table!: string | null;
  @ApiProperty({ nullable: true, type: String }) entity_id!: string | null;
  @ApiProperty() payload!: Record<string, unknown>;
  @ApiProperty() created_at!: Date;
  @ApiProperty({ nullable: true, type: Date }) processed_at!: Date | null;
}
export class OutboxPage {
  @ApiProperty({ type: [OutboxRow] }) rows!: OutboxRow[];
  @ApiProperty() total!: number;
  @ApiProperty() page!: number;
  @ApiProperty() page_size!: number;
}
export class ReminderRunResult { @ApiProperty() added!: number; @ApiProperty() dispatched!: number; }

// ---------------------------------------------------------------- nav tab badges (047, client feedback P4)
export class NavTabCount {
  @ApiProperty({ example: '/p/supply/orders', description: 'The exact UI route (sub-tab, or the pill itself when it has none) the count belongs to' }) key!: string;
  @ApiProperty({ example: '/p/supply', description: 'The top-nav pill this sub-tab sits under (= key when the pill has no sub-tabs)' }) parent!: string;
  @ApiProperty({ example: 'Orders to verify, reserve / source, or change' }) label!: string;
  @ApiProperty({ description: 'Items waiting for the caller now (computed live from the owning tables)' }) pending!: number;
  @ApiProperty({ description: 'Of those, how many started waiting after the caller last opened the tab (all of them if never opened)' })
  fresh!: number;
}
export class NavGroupCount {
  @ApiProperty({ example: '/p/supply', description: 'A top-nav pill' }) key!: string;
  @ApiProperty({ description: 'Sum of `pending` over the tabs whose parent is this pill' }) pending!: number;
  @ApiProperty({ description: 'Sum of `fresh` over the tabs whose parent is this pill (the pill badge)' }) fresh!: number;
}
export class NavCountsResponse {
  @ApiProperty({ description: "The caller's unread alerts (same number as GET /notifications/unread-count)" }) unread!: number;
  @ApiProperty({ type: [NavTabCount], description: 'One row per sub-tab (leaf). The sub-tab badge.' }) tabs!: NavTabCount[];
  @ApiProperty({ type: [NavGroupCount], description: 'One row per top-nav pill = the sum of its leaves. The pill badge.' }) groups!: NavGroupCount[];
}
export class NavSeenDto {
  @ApiProperty({ example: '/p/requests' })
  @IsString() @MaxLength(80) nav_key!: string;
}
export class NavSeenResult {
  @ApiProperty() nav_key!: string;
  @ApiProperty() seen_at!: Date;
}

// ---------------------------------------------------------------- S2: send a document via WhatsApp / Email
export const SEND_DOCUMENT_KINDS = ['REPAIR_QUOTE', 'PRODUCT_QUOTE', 'INVOICE'] as const;
export class SendDocumentDto {
  @ApiProperty({ enum: SEND_DOCUMENT_KINDS, description: 'REPAIR_QUOTE = BR-04 quote id, PRODUCT_QUOTE = BR-11 quotation id, INVOICE = any BR-08 invoice / cash bill id' })
  @IsIn(SEND_DOCUMENT_KINDS as unknown as string[], { message: 'Document kind must be REPAIR_QUOTE, PRODUCT_QUOTE or INVOICE.' })
  document_kind!: (typeof SEND_DOCUMENT_KINDS)[number];
  @ApiProperty({ format: 'uuid' }) @IsUUID('all', { message: 'Document id must be a valid id.' }) document_id!: string;
  @ApiProperty({ enum: ['EMAIL', 'WHATSAPP'] }) @IsIn(['EMAIL', 'WHATSAPP'], { message: 'Channel must be EMAIL or WHATSAPP.' })
  channel!: 'EMAIL' | 'WHATSAPP';
}
export class SendDocumentResult {
  @ApiProperty() id!: string;
  @ApiProperty() event_code!: string;
  @ApiProperty({ enum: ['EMAIL', 'WHATSAPP'] }) channel!: string;
  @ApiProperty({ enum: ['SUPPRESSED', 'QUEUED'], description: 'SUPPRESSED = logged only (company switch off)' }) status!: string;
  @ApiProperty({ nullable: true, type: String }) status_reason!: string | null;
  @ApiProperty({ nullable: true, type: String }) recipient_name!: string | null;
  @ApiProperty({ nullable: true, type: String, description: 'Email / WhatsApp number it would go to' }) recipient_address!: string | null;
  @ApiProperty() document_number!: string;
  @ApiProperty() created_at!: Date;
  @ApiProperty({ description: 'true only when nothing below blocks delivery' }) will_send!: boolean;
  @ApiProperty({ type: [String], description: 'Plain sentences: what still stops the message from going out' }) blockers!: string[];
}
