import { Module } from '@nestjs/common';
import { SalesSourcingController } from './sales-sourcing.controller';
import { SalesSourcingService } from './sales-sourcing.service';
import { NotificationsModule } from '../notifications/notifications.module';

@Module({ imports: [NotificationsModule], controllers: [SalesSourcingController], providers: [SalesSourcingService] })
export class SalesSourcingModule {}
