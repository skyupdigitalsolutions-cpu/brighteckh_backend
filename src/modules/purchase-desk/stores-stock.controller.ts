import { Controller, Get, Param, ParseUUIDPipe, Query, UseGuards } from '@nestjs/common';
import { ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import { ApiAuth, ApiStdErrors } from '../../common/swagger/api-docs';
import { RolesGuard } from '../../common/auth/roles.guard';
import { Roles } from '../../common/auth/roles.decorator';
import { Role } from '../../common/auth/roles.enum';
import { CurrentActor } from '../../common/auth/current-actor.decorator';
import { Actor } from './purchase-desk.service';
import { StoresStockService } from './stores-stock.service';
import {
  StoresInventoryItemPage, StoresInventoryItemsQueryDto, StoresItemAvailability, StoresQuarantinePage, StoresQuarantineQueryDto,
} from './dto/stores-stock.dto';

/**
 * Stores / Quality stock reads: SQ0 Quarantine + SI0 Inventory (CLAUDE.md §4i "Stores stock reads"). STORES_QUALITY only,
 * read-only, quantities only. /stock/* stays PURCHASE + MANAGEMENT; these are the Stores-scoped equivalents.
 */
@ApiTags('Stores desk')
@ApiAuth()
@ApiStdErrors()
@Controller('stores')
@UseGuards(RolesGuard)
@Roles(Role.STORES_QUALITY)
export class StoresStockController {
  constructor(private readonly svc: StoresStockService) {}

  @Get('quarantine')
  @ApiOperation({
    summary: 'Quarantine (SQ0): held / rejected quantities of posted GRN lines, with source GRN / PO and what happens next',
    description: 'Paginated -> { rows, total, page, page_size, counts_by_status, ledger_mismatches }. One row per GRN line and '
      + 'hold type. Filters: `status` (IN_QUARANTINE / RETURNED_TO_SUPPLIER), `hold_type` (HELD / REJECTED), `search` (item code / '
      + 'name, GRN no., PO no., supplier). `reason` is always null (no reason is captured at post). Read-only: the supplier '
      + 'return stays PURCHASE only.',
  })
  @ApiOkResponse({ type: StoresQuarantinePage })
  quarantine(@Query() q: StoresQuarantineQueryDto, @CurrentActor() actor: Actor) {
    return this.svc.quarantine(q, actor);
  }

  @Get('inventory/items')
  @ApiOperation({
    summary: 'Inventory item picker (SI0): APPROVED / ACTIVE Item Master rows; `ids` resolves given ids (any status)',
    description: 'Paginated -> { rows, total, page, page_size }. `search` (code, name, short description). Ordered by item code.',
  })
  @ApiOkResponse({ type: StoresInventoryItemPage })
  items(@Query() q: StoresInventoryItemsQueryDto, @CurrentActor() actor: Actor) {
    return this.svc.items(q, actor);
  }

  @Get('inventory/items/:id')
  @ApiOperation({ summary: "Inventory (SI0): one item's allocatable, ACTIVE reservations and every location balance of the caller company" })
  @ApiOkResponse({ type: StoresItemAvailability })
  item(@Param('id', ParseUUIDPipe) id: string, @CurrentActor() actor: Actor) {
    return this.svc.item(id, actor);
  }
}
