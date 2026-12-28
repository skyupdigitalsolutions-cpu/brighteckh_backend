import { Module } from '@nestjs/common';
import { Br12Controller, ReplacementOutwardsController, SalesReturnCreditNotesController } from './br12.controller';
import { Br12Service } from './br12.service';

/** BR-12 customer returns / RMA + its BR-11 replacement-outward and BR-08 refund adapters (migration 029). */
@Module({ controllers: [Br12Controller, ReplacementOutwardsController, SalesReturnCreditNotesController], providers: [Br12Service], exports: [Br12Service] })
export class Br12Module {}
