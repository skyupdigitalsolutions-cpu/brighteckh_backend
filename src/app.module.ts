import { Module } from '@nestjs/common';
import { APP_FILTER } from '@nestjs/core';
import { ConstraintCatalogue, DbErrorFilter } from './common/validation/db-error.filter';
import { ConfigModule } from '@nestjs/config';
import { DatabaseModule } from './common/database/database.module';
import { HealthController } from './health/health.controller';
import { MastersModule } from './modules/masters/masters.module';
import { MasterDataModule } from './modules/master-data/master-data.module';
import { InventoryModule } from './modules/inventory/inventory.module';
import { Br02Module } from './modules/br02/br02.module';
import { OutsourcingModule } from './modules/outsourcing/outsourcing.module';
import { SalesSourcingModule } from './modules/sales-sourcing/sales-sourcing.module';
import { NextStepModule } from './modules/next-step/next-step.module';
import { Br03Module } from './modules/br03/br03.module';
import { Br04Module } from './modules/br04/br04.module';
import { Br05Module } from './modules/br05/br05.module';
import { Br06Module } from './modules/br06/br06.module';
import { Br07Module } from './modules/br07/br07.module';
import { Br08Module } from './modules/br08/br08.module';
import { CalendarModule } from './modules/calendar/calendar.module';
import { CompanyConfigModule } from './modules/company-config/company-config.module';
import { Br09Module } from './modules/br09/br09.module';
import { Br10Module } from './modules/br10/br10.module';
import { Br11Module } from './modules/br11/br11.module';
import { Br12Module } from './modules/br12/br12.module';
import { Br13Module } from './modules/br13/br13.module';
import { DashboardModule } from './modules/dashboard/dashboard.module';
import { AuthModule } from './modules/auth/auth.module';
import { UploadsModule } from './modules/uploads/uploads.module';
import { PurchaseDeskModule } from './modules/purchase-desk/purchase-desk.module';
import { AdminSettingsModule } from './modules/admin-settings/admin-settings.module';

import { NotificationsModule } from './modules/notifications/notifications.module';
@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true }),
    DatabaseModule,
    AuthModule, // registers the global JwtAuthGuard (APP_GUARD)
    MastersModule,
    MasterDataModule,
    InventoryModule,
    Br02Module,
    OutsourcingModule,
    SalesSourcingModule,
    NextStepModule,
    Br03Module,
    Br04Module,
    Br05Module,
    Br06Module,
    Br07Module,
    Br08Module,
    CalendarModule,
    CompanyConfigModule,
    Br09Module,
    Br10Module,
    Br11Module,
    Br12Module,
    Br13Module,
    DashboardModule,
    UploadsModule,
    PurchaseDeskModule,
    AdminSettingsModule,
    NotificationsModule,
  ],
  controllers: [HealthController],
  providers: [
    ConstraintCatalogue,
    // Database rule violations -> plain English (no table / constraint names), see db-error.filter.ts.
    { provide: APP_FILTER, useClass: DbErrorFilter },
  ],
})
export class AppModule {}
