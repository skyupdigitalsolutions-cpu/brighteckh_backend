import { Module } from '@nestjs/common';
import { PurchaseDeskModule } from '../purchase-desk/purchase-desk.module';
import { Br09Module } from '../br09/br09.module';
import { Br12Module } from '../br12/br12.module';
import { Br13Module } from '../br13/br13.module';
import { NextStepController } from './next-step.controller';
import { NextStepService } from './next-step.service';

/** GET /next-step/:kind/:id (CLAUDE.md §4z). */
@Module({ imports: [PurchaseDeskModule, Br12Module, Br13Module, Br09Module], controllers: [NextStepController], providers: [NextStepService] })
export class NextStepModule {}
