import { Module } from '@nestjs/common';
import { MasterDataController } from './master-data.controller';
import { MasterDataService } from './master-data.service';

/** Master data onboarding: customers, suppliers, equipment models (migration 036, CLAUDE.md §4o). */
@Module({ controllers: [MasterDataController], providers: [MasterDataService] })
export class MasterDataModule {}
