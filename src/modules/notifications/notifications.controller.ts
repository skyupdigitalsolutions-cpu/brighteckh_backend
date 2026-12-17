import { Body, Controller, Get, Param, ParseUUIDPipe, Post, Put, Query, UseGuards } from '@nestjs/common';
import { ApiCreatedResponse, ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import { ApiAuth, ApiStdErrors } from '../../common/swagger/api-docs';
import { RolesGuard } from '../../common/auth/roles.guard';
import { Roles } from '../../common/auth/roles.decorator';
import { Role } from '../../common/auth/roles.enum';
import { CurrentActor } from '../../common/auth/current-actor.decorator';
import { NotificationsService } from './notifications.service';
import { NavCountsService } from './nav-counts.service';
import {
  MarkAllResult, NavCountsResponse, NavSeenDto, NavSeenResult, SendDocumentDto, SendDocumentResult, NotificationListQueryDto, NotificationSettings, NotificationSettingsDto, OutboxPage, OutboxQueryDto,
  ReminderRunResult, UnreadCount, UserNotification, UserNotificationPage,
} from './dto/notifications.dto';

interface Actor { id: string; role: string; companyId: string }

/** In-app notification centre (every role sees ONLY its own alerts) + SYSTEM_ADMIN notification settings / outbox. */
@ApiTags('Notifications')
@ApiAuth()
@ApiStdErrors()
@Controller('notifications')
@UseGuards(RolesGuard)
export class NotificationsController {
  constructor(private readonly svc: NotificationsService, private readonly nav: NavCountsService) {}

  @Get('nav-counts')
  @ApiOperation({ summary: "Pending work behind each of the caller's nav tabs + unread alerts (P4 badges)",
    description: 'Per role, computed live. `tabs` = one count per sub-tab route, `groups` = one per top-nav pill (sum of its sub-tabs). `fresh` = items that started waiting after the caller last opened the sub-tab; '
      + 'the badge shows it, so it clears when the tab is opened and drops when the work is done.' })
  @ApiOkResponse({ type: NavCountsResponse })
  navCounts(@CurrentActor() a: Actor) { return this.nav.counts(a); }

  @Post('send-document')
  @Roles(Role.SALES, Role.PURCHASE, Role.FINANCE)
  @ApiOperation({ summary: 'Send a quote / invoice to the customer via WhatsApp or Email (through the outbox)',
    description: 'Logs the request in the outbox (SUPPRESSED while notifications are off). Delivery also needs an approved '
      + 'template and provider credentials; `blockers` lists what is still missing. Quotes: SALES / PURCHASE; invoices: FINANCE.' })
  @ApiCreatedResponse({ type: SendDocumentResult })
  sendDocument(@Body() dto: SendDocumentDto, @CurrentActor() a: Actor) { return this.svc.sendDocument(dto, a); }

  @Post('nav-seen')
  @ApiOperation({ summary: 'The caller opened a nav tab: its current items count as seen' })
  @ApiCreatedResponse({ type: NavSeenResult })
  navSeen(@Body() dto: NavSeenDto, @CurrentActor() a: Actor) { return this.nav.markSeen(dto.nav_key, a); }

  @Get()
  @ApiOperation({ summary: "The caller's alerts, newest first (+ unread count)" })
  @ApiOkResponse({ type: UserNotificationPage })
  list(@Query() q: NotificationListQueryDto, @CurrentActor() a: Actor) { return this.svc.list(q, a); }

  @Get('unread-count')
  @ApiOkResponse({ type: UnreadCount })
  unread(@CurrentActor() a: Actor) { return this.svc.unreadCount(a); }

  @Post('read-all')
  @ApiCreatedResponse({ type: MarkAllResult })
  readAll(@CurrentActor() a: Actor) { return this.svc.markAllRead(a); }

  @Post(':id/read')
  @ApiCreatedResponse({ type: UserNotification })
  read(@Param('id', ParseUUIDPipe) id: string, @CurrentActor() a: Actor) { return this.svc.markRead(id, a); }

  @Get('settings')
  @Roles(Role.SYSTEM_ADMIN)
  @ApiOperation({ summary: 'External notification switch, reminder periods, sender identities, which providers have credentials' })
  @ApiOkResponse({ type: NotificationSettings })
  settings(@CurrentActor() a: Actor) { return this.svc.getSettings(a); }

  @Put('settings')
  @Roles(Role.SYSTEM_ADMIN)
  @ApiOkResponse({ type: NotificationSettings })
  setSettings(@Body() dto: NotificationSettingsDto, @CurrentActor() a: Actor) { return this.svc.setSettings(dto, a); }

  @Get('outbox')
  @Roles(Role.SYSTEM_ADMIN)
  @ApiOperation({ summary: 'External messages: SUPPRESSED (switch off, logged only), QUEUED, SENT, FAILED, SKIPPED' })
  @ApiOkResponse({ type: OutboxPage })
  outbox(@Query() q: OutboxQueryDto, @CurrentActor() a: Actor) { return this.svc.outbox(q, a); }

  @Post('run')
  @Roles(Role.SYSTEM_ADMIN)
  @ApiOperation({ summary: "Run the reminders + outbox dispatcher now for the caller's company (the scheduler does this every 15 min)" })
  @ApiCreatedResponse({ type: ReminderRunResult })
  run(@CurrentActor() a: Actor) { return this.svc.runOnce(a.companyId); }
}
