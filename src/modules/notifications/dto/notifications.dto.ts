import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import { IsBoolean, IsEmail, IsIn, IsInt, IsOptional, IsString, Max, MaxLength, Min, ValidateIf } from 'class-validator';

const notNull = (_: unknown, v: unknown) => v !== null;

/** GET /notifications */
export class NotificationListQueryDto {
  @ApiPropertyOptional({ default: 1 }) @IsOptional() @Type(() => Number) @IsInt() @Min(1) page?: number;
  @ApiPropertyOptional({ default: 20, maximum: 100 }) @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(100) page_size?: number;
  @ApiPropertyOptional({ description: 'true = unread only' })
  @IsOptional() @Transform(({ value }) => value === true || value === 'true') @IsBoolean() unread?: boolean;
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
