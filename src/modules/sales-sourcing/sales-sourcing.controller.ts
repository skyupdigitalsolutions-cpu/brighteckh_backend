import { Body, Controller, Get, Param, ParseUUIDPipe, Post, Query, UseGuards } from '@nestjs/common';
import { ApiCreatedResponse, ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import { ApiAuth, ApiStdErrors } from '../../common/swagger/api-docs';
import { RolesGuard } from '../../common/auth/roles.guard';
import { Roles } from '../../common/auth/roles.decorator';
import { Role } from '../../common/auth/roles.enum';
import { CurrentActor } from '../../common/auth/current-actor.decorator';
import { SalesSourcingService } from './sales-sourcing.service';
import {
  CostedLinesDto, CostedLinesResult, FormaliseLineDto, SourcingDetail, SourcingSendResult, SourcingEnquiryPage, SourcingListQueryDto, SourcingPlan, SupplierRfqDto,
} from './dto/sales-sourcing.dto';

interface Actor { id: string; role: string; companyId: string }

/**
 * Buy-to-order sourcing for product sales (migration 053). PURCHASE only: these reads carry supplier prices.
 * Customer enquiry -> (link new parts to the Item Master) -> supplier enquiry (BR-04 RFQ) to several Supplier Master rows ->
 * supplier quotes recorded with POST /rfqs/:id/offers -> lowest per line marked -> quote lines = supplier price + margin.
 * A supplier PO for the resulting sales order needs the customer's acceptance (DB rule).
 */
@ApiTags('BR-11 Buy-to-order sourcing')
@ApiAuth()
@ApiStdErrors()
@Controller()
@UseGuards(RolesGuard)
export class SalesSourcingController {
  constructor(private readonly svc: SalesSourcingService) {}

  @Get('sales-sourcing/enquiries')
  @Roles(Role.PURCHASE)
  @ApiOperation({ summary: 'Customer enquiries with their sourcing stage: stage csv, search (enquiry, customer, RFQ, quote no.), paging, counts_by_stage' })
  @ApiOkResponse({ type: SourcingEnquiryPage })
  list(@Query() q: SourcingListQueryDto, @CurrentActor() a: Actor) { return this.svc.list(q, a); }

  @Get('sales-sourcing/enquiries/:id')
  @Roles(Role.PURCHASE)
  @ApiOperation({ summary: 'One enquiry: lines (new parts flagged), the supplier enquiry + invited suppliers, every supplier quote per line ranked (lowest marked), quotes with their cost records' })
  @ApiOkResponse({ type: SourcingDetail })
  detail(@Param('id', ParseUUIDPipe) id: string, @CurrentActor() a: Actor) { return this.svc.detail(id, a); }

  @Post('enquiry-lines/:id/formalise')
  @Roles(Role.PURCHASE)
  @ApiOperation({ summary: 'Link a new-part enquiry line to an Item Master item (existing, or one Purchase just created)' })
  @ApiCreatedResponse({ type: SourcingSendResult })
  formalise(@Param('id', ParseUUIDPipe) id: string, @Body() dto: FormaliseLineDto, @CurrentActor() a: Actor) {
    return this.svc.formalise(id, dto, a);
  }

  @Post('sales-enquiries/:id/supplier-rfq')
  @Roles(Role.PURCHASE)
  @ApiOperation({ summary: 'Send (or extend) the supplier enquiry: adds every linked enquiry line not on it yet and invites the chosen Supplier Master rows' })
  @ApiCreatedResponse({ type: SourcingDetail })
  sendRfq(@Param('id', ParseUUIDPipe) id: string, @Body() dto: SupplierRfqDto, @CurrentActor() a: Actor) {
    return this.svc.sendRfq(id, dto, a);
  }

  @Post('sales-quote-revisions/:id/costed-lines')
  @Roles(Role.PURCHASE)
  @ApiOperation({ summary: 'Add quote lines priced from supplier quotes: supplier landed unit cost (default the lowest) + margin % or fixed amount per unit' })
  @ApiCreatedResponse({ type: CostedLinesResult })
  costed(@Param('id', ParseUUIDPipe) id: string, @Body() dto: CostedLinesDto, @CurrentActor() a: Actor) {
    return this.svc.addCostedLines(id, dto, a);
  }

  @Get('sales-orders/:id/sourcing-plan')
  @Roles(Role.PURCHASE)
  @ApiOperation({ summary: 'Per order line: the supplier quote the customer price was built from (pre-fills sourcing), + whether the customer accepted' })
  @ApiOkResponse({ type: SourcingPlan })
  plan(@Param('id', ParseUUIDPipe) id: string, @CurrentActor() a: Actor) { return this.svc.sourcingPlan(id, a); }
}
