import { Module } from '@nestjs/common';
import { Br13Controller, SupplierApController, SupplierReplacementGrnController } from './br13.controller';
import { Br13Service } from './br13.service';

/** BR-13 supplier returns & AP recovery + its BR-06 replacement-GRN and BR-08 supplier-AP adapters (migration 032). */
@Module({ controllers: [Br13Controller, SupplierReplacementGrnController, SupplierApController], providers: [Br13Service], exports: [Br13Service] })
export class Br13Module {}
