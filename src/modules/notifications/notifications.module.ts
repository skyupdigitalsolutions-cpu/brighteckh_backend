import { Module } from '@nestjs/common';
import { NotificationsController } from './notifications.controller';
import { NotificationsService } from './notifications.service';
import { NotificationsScheduler } from './notifications.scheduler';
import { NavCountsService } from './nav-counts.service';
import { Br10Module } from '../br10/br10.module';

@Module({ imports: [Br10Module], controllers: [NotificationsController], providers: [NotificationsService, NotificationsScheduler, NavCountsService], exports: [NotificationsService] })
export class NotificationsModule {}
