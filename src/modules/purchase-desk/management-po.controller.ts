import { Controller, Get, Param, ParseUUIDPipe, Query, UseGuards } from '@nestjs/common';
import { ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import { ApiAuth, ApiStdErrors } from '../../common/swagger/api-docs';
import { RolesGuard } from '../../common/auth/roles.guard';
import { Roles } from '../../common/auth/roles.decorator';
import { Role } from '../../common/auth/roles.enum';
import { CurrentActor } from '../../common/auth/current-actor.decorator';
import { Br06Service } from '../br06/br06.service';
import { Actor } from './purchase-desk.service';
import { PurchaseOrdersDeskService } from './purchase-orders-desk.service';
import { PurchasePoListQueryDto } from './dto/purchase-orders-desk.dto';
import { MgPoDetail, MgPoLine, MgPoPage } from './dto/management-po.dto';

/**
 * Management (MD) view-only supplier-PO reads (CLAUDE.md §4i "Management PO view"). MANAGEMENT only, company from the token.
 * Same register / detail as Purchase with every money field removed (product owner 28 Nov 2026: Management does not see
 * supplier cost). Built as whitelists so a column later added to the Purchase reads never leaks here.
 */
@ApiTags('Management desk')
@ApiAuth()
@ApiStdErrors()
@Controller('management/purchase-orders')
@UseGuards(RolesGuard)
@Roles(Role.MANAGEMENT)
export class ManagementPoController {
  constructor(private readonly desk: PurchaseOrdersDeskService, private readonly br06: Br06Service) {}

  @Get()
  @ApiOperation({
    summary: 'Supplier PO register for Management (view only, no money)',
    description: 'Same paging / filters / counts as GET /purchase-orders, without value_pre_tax and currency_code.',
  })
  @ApiOkResponse({ type: MgPoPage })
  async list(@Query() q: PurchasePoListQueryDto, @CurrentActor() actor: Actor): Promise<MgPoPage> {
    const page = await this.desk.list(q, actor);
    return {
      total: page.total, page: page.page, page_size: page.page_size, counts_by_status: page.counts_by_status,
      rows: page.rows.map((r) => ({
        id: r.id, po_number: r.po_number, po_status: r.po_status, purchase_purpose: r.purchase_purpose,
        supplier_id: r.supplier_id, supplier_name: r.supplier_name, job_id: r.job_id, job_number: r.job_number,
        sales_order_id: r.sales_order_id, sales_order_number: r.sales_order_number, customer_name: r.customer_name,
        payment_terms: r.payment_terms, lines_count: r.lines_count, created_at: r.created_at,
        created_by_name: r.created_by_name, released_at: r.released_at, released_by_name: r.released_by_name,
        acknowledgement: r.acknowledgement, latest_shipment: r.latest_shipment, expected_date: r.expected_date,
        grns_count: r.grns_count, last_received_at: r.last_received_at, lines_outstanding: r.lines_outstanding,
        supplier_reference: r.supplier_reference, supplier_quote_refs: r.supplier_quote_refs,
      })),
    };
  }

  @Get(':id')
  @ApiOperation({ summary: 'Supplier PO for Management: header, ack, shipments, GRN summaries, lines with quantities only (no prices)' })
  @ApiOkResponse({ type: MgPoDetail })
  async detail(@Param('id', ParseUUIDPipe) id: string, @CurrentActor() actor: Actor): Promise<MgPoDetail> {
    const p: any = await this.br06.getPo(id, actor);
    return {
      id: p.id, po_number: p.po_number, po_status: p.po_status, purchase_purpose: p.purchase_purpose,
      supplier_id: p.supplier_id, supplier_name: p.supplier_name_snapshot, job_id: p.job_id, job_number: p.job_number,
      sales_order_id: p.sales_order_id, sales_order_number: p.sales_order_number, customer_name: p.customer_name,
      payment_terms: p.payment_terms, created_at: p.created_at, created_by_name: p.created_by_name,
      released_at: p.released_at, released_by_name: p.released_by_name,
      supplier_reference: p.supplier_reference ?? null, supplier_quote_refs: p.supplier_quote_refs ?? [],
      acknowledgement: p.acknowledgement, shipments: p.shipments, grns: p.grns,
      lines: p.lines.map((l: any): MgPoLine => ({
        id: l.id, line_no: l.line_no, item_code: l.item_code, item_name: l.item_name,
        product_condition: l.product_condition, offered_make: l.offered_make, offered_part_number: l.offered_part_number,
        quantity: l.quantity, uom: l.uom, received_quantity: l.received_quantity, outstanding_quantity: l.outstanding_quantity,
        part_number: l.part_number ?? null, part_source: l.part_source ?? null,
      })),
    };
  }
}
