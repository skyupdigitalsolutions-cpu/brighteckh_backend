import { Module } from '@nestjs/common';
import { SalesSourcingController } from './sales-sourcing.controller';
import { SalesSourcingService } from './sales-sourcing.service';

@Module({ controllers: [SalesSourcingController], providers: [SalesSourcingService] })
export class SalesSourcingModule {}
