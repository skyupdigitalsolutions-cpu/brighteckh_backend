import { Module } from '@nestjs/common';
import { PurchaseDeskModule } from '../purchase-desk/purchase-desk.module';
import { NextStepController } from './next-step.controller';
import { NextStepService } from './next-step.service';

/** GET /next-step/:kind/:id (CLAUDE.md §4z). */
@Module({ imports: [PurchaseDeskModule], controllers: [NextStepController], providers: [NextStepService] })
export class NextStepModule {}
