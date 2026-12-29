import { Body, Controller, Get, HttpCode, Param, Patch, Post, Query, ParseUUIDPipe, UseGuards } from '@nestjs/common';
import { ApiCreatedResponse, ApiOkResponse, ApiOperation, ApiQuery, ApiTags } from '@nestjs/swagger';
import { MastersService } from './masters.service';
import {
  CreateItemDto, CreateAssemblyDto, AddBomLineDto, ItemDuplicateCheckDto, ItemHsnListQueryDto, UpdateItemDto,
} from './dto/masters.dto';
import {
  FdnAssemblyBomRow, FdnAssemblyMasterRow, FdnItemMasterRow,
} from '../../common/swagger/rows.generated';
import { ApiAuth, ApiStdErrors } from '../../common/swagger/api-docs';
import { CurrentActor } from '../../common/auth/current-actor.decorator';
import { AuthUser } from '../../common/auth/auth.types';
import { RolesGuard } from '../../common/auth/roles.guard';
import { Roles } from '../../common/auth/roles.decorator';
import { Role } from '../../common/auth/roles.enum';

const STATUS_QUERY = {
  name: 'status', required: false,
  enum: ['DRAFT', 'UNDER_REVIEW', 'APPROVED', 'ACTIVE', 'ON_HOLD', 'INACTIVE', 'SUPERSEDED'],
  description: 'Defaults to ACTIVE. Max 50 rows.',
};

@ApiTags('Masters')
@ApiAuth()
@ApiStdErrors()
@Controller('masters')
// Approval is PURCHASE-only (CLAUDE.md rule 3; security fix 19 Nov 2026 — it had no role check at all).
@UseGuards(RolesGuard)
export class MastersController {
  constructor(private readonly svc: MastersService) {}

  @ApiOperation({ summary: 'Create an Item Master record (PURCHASE): DRAFT until approved',
    description: 'item_code omitted = the system issues the next code of the CC/SS/TT class (must be an active code-dictionary row). '
      + 'Same name as a live item = 409 DUPLICATE_SUSPECTED unless confirm_not_duplicate (BR-01B IM-030). hsn_tax optional, 4-8 digits.' })
  @ApiCreatedResponse({ type: FdnItemMasterRow })
  @Roles(Role.PURCHASE)
  @Post('items') createItem(@Body() dto: CreateItemDto, @CurrentActor() actor: AuthUser) {
    return this.svc.createItem(dto, actor.id, actor.companyId);
  }

  @ApiOperation({ summary: 'Possible duplicates of an item / assembly name (exact, alias, similar)' })
  @Roles(Role.PURCHASE, Role.MANAGEMENT, Role.FINANCE)
  @HttpCode(200)
  @Post('duplicate-check') duplicateCheck(@Body() dto: ItemDuplicateCheckDto) {
    return this.svc.duplicates((dto.kind ?? 'ITEM') as 'ITEM' | 'ASSEMBLY', dto.name).then((matches) => ({ matches }));
  }

  @ApiOperation({ summary: 'Active BR-01A code-dictionary classes (CC / SS / TT) for ITEM or ASSEMBLY' })
  @ApiQuery({ name: 'kind', enum: ['ITEM', 'ASSEMBLY'] })
  @Roles(Role.PURCHASE, Role.MANAGEMENT, Role.FINANCE)
  @Get('code-dictionary') codeDictionary(@Query('kind') kind?: string) {
    return this.svc.codeDictionary(kind === 'ASSEMBLY' ? 'ASSEMBLY' : 'ITEM');
  }

  @ApiOperation({ summary: 'Items with their HSN codes (Purchase / Finance HSN screen)',
    description: '`search`, `status`, `missing_hsn=true`, `needed_for_sales=true`, paging. `live_items_missing_hsn` = APPROVED / ACTIVE items '
      + 'without a valid HSN (product invoicing refuses those lines). `open_sales_missing_hsn` = items an OPEN product sale of the caller\'s '
      + 'company needs (live order line still to invoice, or open quote) with no usable HSN = the Finance task / badge count; each row '
      + 'carries `open_sales` (how many open orders / quotes use it) and `hsn_needed` (on an open sale AND no usable HSN).' })
  @Roles(Role.PURCHASE, Role.FINANCE, Role.MANAGEMENT)
  @Get('items-hsn') hsnList(@Query() q: ItemHsnListQueryDto, @CurrentActor() actor: AuthUser) { return this.svc.hsnList(q, actor.companyId); }

  @ApiOperation({ summary: 'Edit an item HSN code and operational fields',
    description: 'PURCHASE: hsn_tax, short_description, reorder_min_qty, lead_time_days, storage_instructions, inspection_criteria. '
      + 'FINANCE: hsn_tax only (BR-01B IM-026 owner Finance / Purchase). Code, class, name and UOM never change here. Audited.' })
  @ApiOkResponse({ type: FdnItemMasterRow })
  @Roles(Role.PURCHASE, Role.FINANCE)
  @Patch('items/:id') updateItem(@Param('id', ParseUUIDPipe) id: string, @Body() dto: UpdateItemDto, @CurrentActor() actor: AuthUser) {
    return this.svc.updateItem(id, dto, { id: actor.id, role: actor.role, companyId: actor.companyId });
  }
  @ApiCreatedResponse({ type: FdnItemMasterRow })
  @Roles(Role.PURCHASE)
  @Post('items/:id/approve') approveItem(@Param('id', ParseUUIDPipe) id: string, @CurrentActor() actor: AuthUser) {
    return this.svc.approveItem(id, actor.id);
  }
  @ApiOperation({ summary: 'List items by status (ordered by item_code), optionally searched' })
  @ApiQuery(STATUS_QUERY)
  @ApiQuery({
    name: 'search', required: false,
    description: 'Case-insensitive substring of item_code, standard_name or short_description (max 100 chars)',
  })
  @ApiOkResponse({ type: [FdnItemMasterRow] })
  @Get('items') listItems(@Query('status') s?: string, @Query('search') search?: string) {
    return this.svc.listItems(s ?? 'ACTIVE', 50, search);
  }

  @ApiOperation({ summary: 'Item detail' })
  @ApiOkResponse({ type: FdnItemMasterRow })
  @Get('items/:id') getItem(@Param('id', ParseUUIDPipe) id: string) { return this.svc.getItem(id); }

  @ApiOperation({ summary: 'Create an Assembly Master record (PURCHASE): DRAFT until approved; assembly_code omitted = system-issued' })
  @ApiCreatedResponse({ type: FdnAssemblyMasterRow })
  @Roles(Role.PURCHASE)
  @Post('assemblies') createAssembly(@Body() dto: CreateAssemblyDto, @CurrentActor() actor: AuthUser) {
    return this.svc.createAssembly(dto, actor.id, actor.companyId);
  }
  @ApiCreatedResponse({ type: FdnAssemblyMasterRow })
  @Roles(Role.PURCHASE)
  @Post('assemblies/:id/approve') approveAssembly(@Param('id', ParseUUIDPipe) id: string, @CurrentActor() actor: AuthUser) {
    return this.svc.approveAssembly(id, actor.id);
  }
  @Roles(Role.PURCHASE)
  @ApiCreatedResponse({ type: FdnAssemblyBomRow })
  @Post('assemblies/:id/bom') addBom(@Param('id', ParseUUIDPipe) id: string, @Body() dto: AddBomLineDto) {
    return this.svc.addBomLine(id, dto);
  }
  @ApiOperation({ summary: 'List assemblies by status (ordered by assembly_code)' })
  @ApiQuery(STATUS_QUERY)
  @ApiOkResponse({ type: [FdnAssemblyMasterRow] })
  @Get('assemblies') listAssemblies(@Query('status') s?: string) { return this.svc.listAssemblies(s ?? 'ACTIVE'); }
}
