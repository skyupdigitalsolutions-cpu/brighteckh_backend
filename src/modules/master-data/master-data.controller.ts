import { Body, Controller, Get, HttpCode, Param, ParseUUIDPipe, Patch, Post, Query, UseGuards } from '@nestjs/common';
import { ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import { ApiAuth, ApiStdErrors } from '../../common/swagger/api-docs';
import { RolesGuard } from '../../common/auth/roles.guard';
import { Roles } from '../../common/auth/roles.decorator';
import { Role } from '../../common/auth/roles.enum';
import { CurrentActor } from '../../common/auth/current-actor.decorator';
import { Actor } from '../purchase-desk/purchase-desk.service';
import { MasterDataService } from './master-data.service';
import {
  ApproveMasterDto, CreateCustomerDto, CreateEquipmentModelDto, CreateSupplierDto, CustomerDuplicateCheckDto, CustomerListQueryDto,
  DuplicateCheckResponse, EquipmentModelListQueryDto, MasterDataConfigResponse, NameDuplicateCheckDto, RejectMasterDto,
  SupplierDuplicateCheckDto, SupplierListQueryDto, UpdateCustomerDto, UpdateSupplierDto,
} from './dto/master-data.dto';

/** Every desk role that may see master lists (approvers are configurable, so any of them may need the queue). */
const VIEWERS = [Role.SALES, Role.PURCHASE, Role.FINANCE, Role.MANAGEMENT, Role.SYSTEM_ADMIN, Role.STORES_QUALITY];
const DUP_DOC = 'Matches: SAME_GSTIN (blocking: a new record is refused), SAME_NAME (needs confirm_not_duplicate), SIMILAR_NAME, '
  + 'SAME_MOBILE, SAME_EMAIL (shown for review only). Max 20.';

/**
 * Master data onboarding (BR-01C / BR-02; migration 036, CLAUDE.md §4o).
 * Customers: SALES creates / edits while pending or rejected; the company's configured customer approver approves / rejects.
 * Suppliers: PURCHASE creates / edits while pending or returned; the configured supplier approver approves (ACTIVE) / returns.
 * Equipment models (`assemblies`, picked on a JIN group): PURCHASE creates and approves (same as the Item / Assembly Master).
 * Unset approver = BLOCKED (403 with the reason), never defaulted.
 */
@ApiTags('Master data')
@ApiAuth()
@ApiStdErrors()
@Controller()
@UseGuards(RolesGuard)
export class MasterDataController {
  constructor(private readonly svc: MasterDataService) {}

  @Get('master-data/config')
  @Roles(...VIEWERS, Role.ENGINEER)
  @ApiOperation({ summary: 'Who creates / approves each master in the caller\'s company, and what the caller may do' })
  @ApiOkResponse({ type: MasterDataConfigResponse })
  config(@CurrentActor() a: Actor) { return this.svc.config(a); }

  // ------------------------------------------------------------ customers
  @Get('customers')
  @Roles(...VIEWERS)
  @ApiOperation({ summary: 'Customer master of the caller\'s company (pending first) + counts_by_status (search only)',
    description: '`status` csv, `search` (name, code, trade name, GSTIN, mobile, WhatsApp, email), paging.' })
  listCustomers(@Query() q: CustomerListQueryDto, @CurrentActor() a: Actor) { return this.svc.listCustomers(q, a); }

  @Post('customers/duplicate-check')
  @HttpCode(200)
  @Roles(...VIEWERS)
  @ApiOperation({ summary: 'Possible duplicates of a customer being entered (same company)', description: DUP_DOC })
  @ApiOkResponse({ type: DuplicateCheckResponse })
  async customerDuplicates(@Body() d: CustomerDuplicateCheckDto, @CurrentActor() a: Actor) {
    return { matches: await this.svc.customerDuplicates(a.companyId, d) };
  }

  @Get('customers/:id')
  @Roles(...VIEWERS)
  getCustomer(@Param('id', ParseUUIDPipe) id: string, @CurrentActor() a: Actor) { return this.svc.getCustomer(id, a); }

  @Post('customers')
  @Roles(Role.SALES)
  @ApiOperation({ summary: 'Create a customer (SALES): PENDING_APPROVAL, code CUST-<CODE>-000001',
    description: 'Mandatory: customer_name, duplicate_review_note. GSTIN (if given) sets the state. Same GSTIN in the company = 409 '
      + 'DUPLICATE; same name = 409 DUPLICATE_SUSPECTED unless confirm_not_duplicate. A pending customer can be used on a JIN or '
      + 'enquiry; a product quote, sales order or invoice needs APPROVED.' })
  createCustomer(@Body() dto: CreateCustomerDto, @CurrentActor() a: Actor) { return this.svc.createCustomer(dto, a); }

  @Patch('customers/:id')
  @Roles(Role.SALES)
  @ApiOperation({ summary: 'Edit a PENDING_APPROVAL or REJECTED customer (SALES); a rejected one goes back to PENDING_APPROVAL',
    description: 'Omitted = unchanged; null = clear (optional fields). clear_gstin = not GST-registered.' })
  updateCustomer(@Param('id', ParseUUIDPipe) id: string, @Body() dto: UpdateCustomerDto, @CurrentActor() a: Actor) {
    return this.svc.updateCustomer(id, dto, a);
  }

  @Post('customers/:id/approve')
  @Roles(...VIEWERS)
  @ApiOperation({ summary: 'Approve a pending customer (the company\'s configured customer approver only; unset = 403)' })
  approveCustomer(@Param('id', ParseUUIDPipe) id: string, @Body() dto: ApproveMasterDto, @CurrentActor() a: Actor) {
    return this.svc.decideCustomer(id, true, dto.note, a);
  }

  @Post('customers/:id/reject')
  @Roles(...VIEWERS)
  @ApiOperation({ summary: 'Reject a pending customer with a reason (configured approver only). Sales can fix it and resubmit.' })
  rejectCustomer(@Param('id', ParseUUIDPipe) id: string, @Body() dto: RejectMasterDto, @CurrentActor() a: Actor) {
    return this.svc.decideCustomer(id, false, dto.reason.trim(), a);
  }

  // ------------------------------------------------------------ suppliers
  @Get('suppliers')
  @Roles(...VIEWERS)
  @ApiOperation({ summary: 'Supplier master (global; pending first) + counts_by_status',
    description: '`status` csv (DRAFT = returned for changes, PENDING, ACTIVE, SUSPENDED), `search`, paging.' })
  listSuppliers(@Query() q: SupplierListQueryDto) { return this.svc.listSuppliers(q); }

  @Post('suppliers/duplicate-check')
  @HttpCode(200)
  @Roles(...VIEWERS)
  @ApiOperation({ summary: 'Possible duplicates of a supplier being entered', description: DUP_DOC })
  @ApiOkResponse({ type: DuplicateCheckResponse })
  async supplierDuplicates(@Body() d: SupplierDuplicateCheckDto) {
    return { matches: await this.svc.supplierDuplicates(d) };
  }

  @Get('suppliers/:id')
  @Roles(...VIEWERS)
  getSupplier(@Param('id', ParseUUIDPipe) id: string) { return this.svc.getSupplier(id); }

  @Post('suppliers')
  @Roles(Role.PURCHASE)
  @ApiOperation({ summary: 'Create a supplier (PURCHASE): PENDING, code SUP-00001',
    description: 'Mandatory: legal_name, duplicate_review_note. Same GSTIN = 409 DUPLICATE; same name = 409 DUPLICATE_SUSPECTED '
      + 'unless confirm_not_duplicate. Only an ACTIVE supplier counts for BR-13 formal claims.' })
  createSupplier(@Body() dto: CreateSupplierDto, @CurrentActor() a: Actor) { return this.svc.createSupplier(dto, a); }

  @Patch('suppliers/:id')
  @Roles(Role.PURCHASE)
  @ApiOperation({ summary: 'Edit a PENDING or returned (DRAFT) supplier (PURCHASE); a returned one goes back to PENDING' })
  updateSupplier(@Param('id', ParseUUIDPipe) id: string, @Body() dto: UpdateSupplierDto, @CurrentActor() a: Actor) {
    return this.svc.updateSupplier(id, dto, a);
  }

  @Post('suppliers/:id/approve')
  @Roles(...VIEWERS)
  @ApiOperation({ summary: 'Approve a pending supplier -> ACTIVE (configured supplier approver only; unset = 403)' })
  approveSupplier(@Param('id', ParseUUIDPipe) id: string, @Body() dto: ApproveMasterDto, @CurrentActor() a: Actor) {
    return this.svc.decideSupplier(id, true, dto.note, a);
  }

  @Post('suppliers/:id/reject')
  @Roles(...VIEWERS)
  @ApiOperation({ summary: 'Return a pending supplier for changes (-> DRAFT) with a reason (configured approver only)' })
  rejectSupplier(@Param('id', ParseUUIDPipe) id: string, @Body() dto: RejectMasterDto, @CurrentActor() a: Actor) {
    return this.svc.decideSupplier(id, false, dto.reason.trim(), a);
  }

  // ------------------------------------------------------------ equipment models
  @Get('equipment-models')
  @Roles(Role.PURCHASE, Role.MANAGEMENT)
  @ApiOperation({ summary: 'Equipment models (the `assemblies` a JIN group picks), pending first + counts_by_status' })
  listEquipment(@Query() q: EquipmentModelListQueryDto) { return this.svc.listEquipmentModels(q); }

  @Post('equipment-models/duplicate-check')
  @HttpCode(200)
  @Roles(Role.PURCHASE, Role.MANAGEMENT)
  @ApiOkResponse({ type: DuplicateCheckResponse })
  async equipmentDuplicates(@Body() d: NameDuplicateCheckDto) {
    return { matches: await this.svc.equipmentDuplicates(d) };
  }

  @Post('equipment-models')
  @Roles(Role.PURCHASE)
  @ApiOperation({ summary: 'Create an equipment model (PURCHASE): PENDING_APPROVAL (usable on a JIN at once), code EQM-000001',
    description: 'Mandatory: assembly_name, duplicate_review_note. Same name = 409 DUPLICATE_SUSPECTED unless confirm_not_duplicate. '
      + 'An invoice needs the model APPROVED (D6).' })
  createEquipment(@Body() dto: CreateEquipmentModelDto, @CurrentActor() a: Actor) { return this.svc.createEquipmentModel(dto, a); }

  @Post('equipment-models/:id/approve')
  @Roles(Role.PURCHASE)
  approveEquipment(@Param('id', ParseUUIDPipe) id: string, @Body() dto: ApproveMasterDto, @CurrentActor() a: Actor) {
    return this.svc.decideEquipmentModel(id, true, dto.note, a);
  }

  @Post('equipment-models/:id/reject')
  @Roles(Role.PURCHASE)
  rejectEquipment(@Param('id', ParseUUIDPipe) id: string, @Body() dto: RejectMasterDto, @CurrentActor() a: Actor) {
    return this.svc.decideEquipmentModel(id, false, dto.reason.trim(), a);
  }

}
