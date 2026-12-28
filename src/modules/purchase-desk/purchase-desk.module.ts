import { Module } from '@nestjs/common';
import {
  LookupsController, PurchaseDeskBr02Controller, PurchaseDeskBr04Controller, PurchaseOverviewController,
} from './purchase-desk.controller';
import { PurchaseDeskService } from './purchase-desk.service';
import { JobProgressService } from './job-progress.service';
import { PurchaseOverviewService } from './purchase-overview.service';
import { SalesDeskController } from './sales-quotes.controller';
import { SalesQuotesService } from './sales-quotes.service';
import { StoresDeskController } from './stores-desk.controller';
import { StoresDeskService } from './stores-desk.service';
import { SalesSupplyDeskController } from './sales-supply-desk.controller';
import { SalesSupplyDeskService } from './sales-supply-desk.service';
import { MaterialRequestsDeskController } from './material-requests-desk.controller';
import { MaterialRequestsDeskService } from './material-requests-desk.service';
import { PurchaseOrdersDeskController } from './purchase-orders-desk.controller';
import { PurchaseOrdersDeskService } from './purchase-orders-desk.service';
import { StockDeskController } from './stock-desk.controller';
import { StockDeskService } from './stock-desk.service';
import { ManagementPoController } from './management-po.controller';
import { StoresStockController } from './stores-stock.controller';
import { StoresStockService } from './stores-stock.service';
import { EngineerReturnsDeskController } from './engineer-returns-desk.controller';
import { EngineerReturnsDeskService } from './engineer-returns-desk.service';
import { EngineerSessionsDeskController, EngineerSessionsDeskService } from './engineer-sessions-desk.controller';
import { Br06Module } from '../br06/br06.module';

/** Read endpoints (+ the unit-detail edit) for the Purchase desktop UI, plus the Sales quote worklist Stores receiving reads and BR-11 Sales & Supply desk reads. See CLAUDE.md §4i. */
@Module({
  imports: [Br06Module],
  controllers: [PurchaseDeskBr02Controller, PurchaseDeskBr04Controller, LookupsController, PurchaseOverviewController, SalesDeskController,
    StoresDeskController, SalesSupplyDeskController, MaterialRequestsDeskController, PurchaseOrdersDeskController, StockDeskController,
    ManagementPoController, StoresStockController, EngineerReturnsDeskController, EngineerSessionsDeskController],
  providers: [PurchaseDeskService, JobProgressService, PurchaseOverviewService, SalesQuotesService, StoresDeskService, SalesSupplyDeskService,
    MaterialRequestsDeskService, PurchaseOrdersDeskService, StockDeskService, StoresStockService, EngineerReturnsDeskService, EngineerSessionsDeskService],
  exports: [SalesSupplyDeskService],
})
export class PurchaseDeskModule {}
