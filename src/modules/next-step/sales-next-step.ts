// Next step for the BR-11 Sales & Supply flow: enquiry -> source -> quote -> order -> terms -> reserve / PO -> dispatch -> POD
// -> invoice -> payment -> closure. Read-only; every rule mirrors the DB guard that would refuse the action (cited per step).
import { ForbiddenException, NotFoundException } from '@nestjs/common';
import type { PoolClient } from 'pg';
import { ITEM_HSN_MISSING } from '../../common/item-hsn';
import { salesPoPreflight } from '../../common/preflight/sales-po';
import { formatMoneyPaise } from '../../common/money-format';
import type { SalesSupplyDeskService } from '../purchase-desk/sales-supply-desk.service';
import {
  NextStepResponse, NextStepTask, plural, respond, stages, task, type ActRole, type BlockerIn,
} from './next-step.types';

interface Actor { id: string; role: string; companyId: string }

const own = (row: { company_id: string } | undefined, actor: Actor, what: string) => {
  if (!row) throw new NotFoundException(`${what} not found.`);
  if (row.company_id !== actor.companyId) throw new ForbiddenException(`This ${what.toLowerCase()} belongs to another company.`);
};

/** Turn the invoice queue's blocked reason into a plain sentence + who fixes it and where. */
export function invoiceBlocker(reason: string, customerId: string): BlockerIn {
  const r = reason.toLowerCase();
  if (r.includes('invoice trigger') || r.includes('milestone')) {
    return { reason: 'Product invoicing is not set up: the company has no invoice trigger (advance, dispatch or delivery).',
      fix: 'A system admin sets the invoice trigger in Sales policy.', fix_role: 'SYSTEM_ADMIN', fix_label: 'Open sales policy', fix_href: '/a/sales-policy' };
  }
  if (r.includes('gst rate')) {
    return { reason: 'No product GST rate is set up, so a product invoice cannot be calculated.',
      fix: 'A system admin adds the product-sale GST rate in Settings › Company & tax.', fix_role: 'SYSTEM_ADMIN', fix_label: 'Open company & tax', fix_href: '/a/settings/company' };
  }
  if (r.includes('invoicing profile')) {
    return { reason: 'The company invoicing profile is incomplete (prefix, GSTIN, state, address or bank details).',
      fix: 'A system admin completes the company profile in Settings › Company & tax.', fix_role: 'SYSTEM_ADMIN', fix_label: 'Open company & tax', fix_href: '/a/settings/company' };
  }
  if (r.includes('customer is')) {
    return { reason: `The customer is not approved yet; an invoice needs an approved customer (${reason.replace(/^customer is /i, '').split(':')[0]}).`,
      fix: 'Purchase approves the customer in Stock › Customers.', fix_role: 'PURCHASE', fix_label: 'Open customers', fix_href: `/p/stock/customers?id=${customerId}` };
  }
  if (r.includes('hsn')) {
    return { reason: `${reason.charAt(0).toUpperCase()}${reason.slice(1)}.`.replace(/: add it there before invoicing\.$/, '.'),
      fix: 'Finance adds the item\'s HSN code in Masters › HSN codes.', fix_role: 'FINANCE', fix_key: 'SET_ITEM_HSN', fix_label: 'Open HSN codes',
      fix_href: `${HSN_SCREEN}?view=NEEDED` };
  }
  if (r.includes('item master')) {
    return { reason: `${reason.charAt(0).toUpperCase()}${reason.slice(1)}: only approved / active items can be invoiced.`,
      fix: 'Purchase approves the item in Stock › Items.', fix_role: 'PURCHASE', fix_label: 'Open items', fix_href: '/p/stock' };
  }
  return { reason: `${reason.charAt(0).toUpperCase()}${reason.slice(1)}.`, fix: 'Finance checks the invoice preview for details.', fix_role: 'FINANCE' };
}

// ------------------------------------------------------------------ missing HSN (raised early, not at the invoice screen)
interface HsnGap { line_no: number; item_code: string; invoiceable_now?: boolean }
const HSN_SCREEN = '/f/masters';
const hsnHref = (gaps: HsnGap[]) => (new Set(gaps.map((g) => g.item_code)).size === 1
  ? `${HSN_SCREEN}?search=${encodeURIComponent(gaps[0].item_code)}` : `${HSN_SCREEN}?view=NEEDED`);
const hsnList = (gaps: HsnGap[]) => {
  const codes = [...new Set(gaps.map((g) => g.item_code))];
  return codes.length <= 3 ? codes.join(', ') : `${codes.slice(0, 3).join(', ')} and ${codes.length - 3} more`;
};
/** Parallel Finance task: items on this sale have no HSN code and the product invoice will refuse them (common/item-hsn.ts). */
function hsnTask(v: string, gaps: HsnGap[]) {
  const n = new Set(gaps.map((g) => g.item_code)).size;
  return task(v, { key: 'SET_ITEM_HSN', title: `Add the HSN code for ${plural(n, 'item')} before invoicing`, role: 'FINANCE', label: 'Open HSN codes',
    detail: `${hsnList(gaps)}: a product invoice refuses an item with no HSN code. Set it now so invoicing is not held up later.`, href: hsnHref(gaps) });
}
/** Blocker on the invoice step itself when an item to invoice NOW has no HSN code. */
function hsnBlocker(gaps: HsnGap[]): BlockerIn {
  const g = gaps[0];
  return { reason: new Set(gaps.map((x) => x.item_code)).size === 1
      ? `Item ${g.item_code} (line ${g.line_no}) has no HSN code, and a product invoice cannot be issued for an item without one.`
      : `Items ${hsnList(gaps)} have no HSN code, and a product invoice cannot be issued for an item without one.`,
    fix: 'Finance adds the HSN code in Masters › HSN codes.', fix_role: 'FINANCE', fix_key: 'SET_ITEM_HSN', fix_label: 'Open HSN codes', fix_href: hsnHref(gaps) };
}

// ================================================================== SALES ORDER
export async function salesOrderNextStep(c: PoolClient, desk: SalesSupplyDeskService, id: string, actor: Actor): Promise<NextStepResponse> {
  const o = (await c.query(`
    SELECT o.id, o.company_id, o.status, o.sales_order_number, o.customer_id, o.quote_id, o.quote_revision_id,
           sq.quote_number, qr.revision_no, qr.validity_until < br08_local_today(o.company_id) AS quote_expired,
           to_char(qr.validity_until, 'DD Mon YYYY') AS quote_valid_until,
           NOT EXISTS (SELECT 1 FROM br11_quote_revisions r2 WHERE r2.quote_id = qr.quote_id AND r2.revision_no > qr.revision_no
                         AND r2.revision_status = 'ISSUED') AS quote_latest,
           p.advance_policy, p.requires_full_payment_for_closure AS full_pay,
           pc.id IS NOT NULL AS terms, pc.advance_kind, pc.required_amount_paise, pc.finance_confirmed_at,
           br11_order_customer_accepted(o.id) AS customer_accepted,
           br11_order_invoice_pending(o.id) AS invoice_pending,
           (SELECT count(*)::int FROM br11_order_authorisation_events a WHERE a.sales_order_id = o.id AND a.verified_status = 'PENDING') AS auth_pending,
           (SELECT count(*)::int FROM br11_order_authorisation_events a WHERE a.sales_order_id = o.id AND a.verified_status = 'VERIFIED') AS auth_verified,
           (SELECT count(*)::int FROM br11_sales_change_requests cr WHERE cr.sales_order_id = o.id AND cr.decision = 'PENDING') AS change_pending
      FROM br11_sales_orders o
      LEFT JOIN br11_quote_revisions qr ON qr.id = o.quote_revision_id
      LEFT JOIN br11_sale_quotations sq ON sq.id = o.quote_id
      LEFT JOIN br11_company_policies p ON p.company_id = o.company_id
      LEFT JOIN br11_order_payment_conditions pc ON pc.sales_order_id = o.id
     WHERE o.id = $1`, [id])).rows[0];
  own(o, actor, 'Sales order');
  const v = actor.role;
  const base = { kind: 'SALES_ORDER' as const, id, record_number: o.sales_order_number ?? null, status: o.status };
  const orderHref = (r: ActRole) => (r === 'SALES' ? `/s/orders/${id}` : `/p/supply/orders/${id}`);
  const quoteRef = o.quote_number ? `${o.quote_number}${o.revision_no != null ? ` revision ${o.revision_no}` : ''}` : 'the quote';

  const lines = (await c.query(`
    SELECT v.sales_order_line_id AS id, v.line_no, v.item_id, v.description_snapshot AS descr, v.line_status,
           v.accepted_qty::numeric AS accepted, v.short_closed_qty::numeric AS short_closed, v.reserved_qty::numeric AS reserved,
           v.reservation_pending_qty::numeric AS pending, v.sourcing_authorised_qty::numeric AS sourced,
           v.shipped_qty::numeric AS shipped, v.delivered_qty::numeric AS delivered, v.invoiced_qty::numeric AS invoiced,
           fdn_allocatable(v.company_id, v.item_id)::numeric AS allocatable
      FROM br11_v_sales_order_lines v WHERE v.sales_order_id = $1 AND v.line_status <> 'CANCELLED' ORDER BY v.line_no`, [id])).rows
    .map((l) => {
      const n = (x: unknown) => Number(x ?? 0);
      const eff = n(l.accepted) - n(l.short_closed);
      return { ...l, eff, reserved: n(l.reserved), pending: n(l.pending), sourced: n(l.sourced), shipped: n(l.shipped),
        delivered: n(l.delivered), invoiced: n(l.invoiced), allocatable: n(l.allocatable),
        toCover: Math.max(0, eff - n(l.shipped) - n(l.reserved) - n(l.pending)) };
    });

  // lines still to invoice whose item has no usable HSN; `invoiceable_now` only when the invoice trigger is set (the qty function
  // raises otherwise) -- the same quantity the invoice preview would bill now
  const hsnGaps: HsnGap[] = ['CANCELLED', 'CLOSED'].includes(o.status) ? [] : (await c.query(`
    SELECT l.line_no, i.item_code,
           CASE WHEN p.invoice_trigger IN ('ADVANCE','DISPATCH','DELIVERY')
                THEN br11_line_invoiceable_qty(l.id) - br11_line_invoiced_qty(l.id) > 0 ELSE false END AS invoiceable_now
      FROM br11_sales_order_lines l JOIN fdn_item_master i ON i.id = l.item_id
      LEFT JOIN br11_company_policies p ON p.company_id = l.company_id
     WHERE l.sales_order_id = $1 AND l.line_status <> 'CANCELLED' AND ${ITEM_HSN_MISSING('i')}
       AND l.accepted_qty - br11_line_short_closed_qty(l.id) - br11_line_invoiced_qty(l.id) > 0
     ORDER BY l.line_no`, [id])).rows;
  let hsnShown = false;

  // ---------------------------------------------------------------- finished
  if (o.status === 'CANCELLED') return respond(base, [], [], { title: 'Order cancelled', detail: 'Nothing more to do on this order.' });
  if (o.status === 'CLOSED') {
    return respond(base, [], salesOrderStages(o, lines, { closed: true }), { title: 'Order closed', detail: 'Delivered, invoiced and closed.' });
  }

  const tasks: NextStepTask[] = [];
  // ---------------------------------------------------------------- draft: authorisation + verify (br11_guard_order_authorisation / verify)
  if (o.status === 'DRAFT') {
    const expired = o.quote_expired || !o.quote_latest;
    const quoteBlock: BlockerIn | null = expired ? {
      reason: o.quote_expired
        ? `Quote ${quoteRef} expired on ${o.quote_valid_until}; an order can only be verified against a valid quote.`
        : `Quote ${quoteRef} has been replaced by a newer issued revision; an order must use the latest one.`,
      fix: 'Purchase issues a new quote revision, then Sales drafts the order from it (cancel this draft).',
      fix_role: 'PURCHASE', fix_key: 'REVISE_QUOTE', fix_label: 'Open the quote', fix_href: o.quote_id ? `/p/supply/quotes/${o.quote_id}` : null,
    } : null;
    if (o.auth_pending === 0 && o.auth_verified === 0) {
      tasks.push(task(v, { key: 'ATTACH_AUTHORISATION', title: 'Attach the customer\'s PO or order confirmation', role: 'SALES', label: 'Attach evidence',
        detail: 'Purchase can only verify the order once the customer\'s written authorisation is attached.', href: orderHref('SALES'), blocker: quoteBlock }));
    } else {
      // mandatory upfront (29 Dec 2026): when the company policy needs per-order terms, verification itself requires them
      const termsAtVerify = !o.terms && o.advance_policy !== 'NONE';
      tasks.push(task(v, { key: 'VERIFY_ORDER', title: 'Verify the order against the quote', role: 'PURCHASE', label: 'Verify order',
        detail: `Check the attached authorisation against ${quoteRef}${termsAtVerify ? ' and record the payment terms the customer agreed (advance or none)' : ''}. `
          + 'The order number is assigned when it is verified.', href: orderHref('PURCHASE'), blocker: quoteBlock }));
    }
    if (hsnGaps.length) tasks.push(hsnTask(v, hsnGaps));
    return respond(base, tasks, salesOrderStages(o, lines, {}), null);
  }

  // ---------------------------------------------------------------- live order
  const termsNeeded = !o.terms && o.advance_policy !== 'NONE';                  // br11_assert_advance_cleared
  const advancePending = o.terms && o.advance_kind !== 'NOT_REQUIRED' && !o.finance_confirmed_at;
  const cover = lines.filter((l) => l.toCover > 0);
  const toShip = lines.filter((l) => l.reserved > 0);
  const toDeliver = lines.filter((l) => l.shipped > l.delivered && Number(l.short_closed ?? 0) === 0);   // 039: no POD after short-close

  if (cover.length > 0) {
    const what = cover.length === 1 ? `line ${cover[0].line_no} (${cover[0].descr ?? 'item'})` : plural(cover.length, 'line');
    if (termsNeeded) {
      // only orders verified before 29 Dec 2026 (or under a policy changed later): verification now collects the terms
      tasks.push(task(v, { key: 'RECORD_PAYMENT_TERMS', title: 'Record payment terms to continue', role: 'PURCHASE', label: 'Record payment terms',
        detail: 'Stock can\'t be reserved or bought for this order until the payment terms the customer agreed (advance or none) are recorded.',
        href: orderHref('PURCHASE') }));
    } else if (advancePending) {
      const room = (await c.query(`
        SELECT EXISTS (SELECT 1 FROM br08_payment_receipts r
                        WHERE r.company_id = $1 AND r.customer_id = $2
                          AND r.amount_paise - COALESCE((SELECT sum(pc.required_amount_paise) FROM br11_order_payment_conditions pc
                                                          WHERE pc.br08_receipt_id = r.id), 0) >= $3) AS ok`,
        [o.company_id, o.customer_id, o.required_amount_paise ?? 0])).rows[0].ok as boolean;
      const noReceipt: BlockerIn | null = room ? null : {
        reason: `No payment from the customer covers the advance${o.required_amount_paise ? ` of ${formatMoneyPaise(o.required_amount_paise)}` : ''} yet (a payment already backing another order's advance counts only once).`,
        fix: 'Finance records the customer\'s payment in Receipts, then confirms the advance against it.', fix_role: 'FINANCE',
        fix_label: 'Open receipts', fix_href: '/f/receipts',
      };
      tasks.push(task(v, { key: 'CONFIRM_ADVANCE', blocker: noReceipt, title: 'Confirm the customer\'s advance', role: 'FINANCE', label: 'Confirm advance',
        detail: `The agreed terms need an advance${o.required_amount_paise ? ` of ${formatMoneyPaise(o.required_amount_paise)}` : ''}. Stock can't be reserved or bought until Finance links the customer's payment.`,
        href: `/f/advances?order=${id}` }));
    } else {
      const reservable = cover.filter((l) => l.allocatable > 0);
      if (reservable.length > 0) {
        tasks.push(task(v, { key: 'RESERVE_STOCK', title: `Reserve stock for ${reservable.length === cover.length ? what : plural(reservable.length, 'line')}`, role: 'PURCHASE',
          label: 'Reserve stock', href: orderHref('PURCHASE'),
          // fdn_reserve refuses more than is free: say how much is free when it is less than what is needed
          detail: reservable.some((l) => l.allocatable < l.toCover)
            ? `Only part is in stock: ${reservable.filter((l) => l.allocatable < l.toCover).map((l) => `line ${l.line_no} has ${l.allocatable} of ${l.toCover} free`).join(', ')}. Reserve what is free, then buy the rest from a supplier.`
            : 'Stock is available in the main store. Reserve it so it is held for this order.' }));
      } else {
        const po = await sourcingState(c, id);
        if (po.unraised > 0) {
          // the action's own pre-flight (common/preflight/sales-po.ts): same sentence POST /sales-orders/:id/purchase-orders refuses with
          const pf = (await salesPoPreflight(c, id)).find((p) => !p.po_id && p.raise_po_blocker);
          const raiseBlock: BlockerIn | null = !pf ? null : pf.blocker_kind === 'ACCEPTANCE' ? {
            reason: pf.raise_po_blocker!, fix: 'Sales records the customer\'s acceptance on the quote.', fix_role: 'SALES', fix_key: 'RECORD_RESPONSE',
            fix_label: 'Record acceptance', fix_href: o.quote_id ? `/s/product-quotes/${o.quote_id}` : null,
          } : pf.blocker_kind === 'ITEM' ? {
            reason: pf.raise_po_blocker!, fix: 'Purchase approves the item in Stock › Item Master.', fix_role: 'PURCHASE', fix_label: 'Open Item Master',
            fix_href: '/p/stock/items',
          } : { reason: pf.raise_po_blocker!, fix: 'Purchase checks the order and its sourcing lines.', fix_role: 'PURCHASE', fix_href: orderHref('PURCHASE') };
          tasks.push(task(v, { key: 'RAISE_PO', title: 'Raise the supplier PO', role: 'PURCHASE', label: 'Raise PO',
            detail: `${plural(po.unraised, 'approved sourcing line')} ${po.unraised === 1 ? 'has' : 'have'} no supplier PO yet.`, href: orderHref('PURCHASE'),
            blocker: raiseBlock }));
        } else if (po.open) {
          const p = po.open;
          if (p.po_status === 'DRAFT' || p.po_status === 'RELEASED') {
            tasks.push(task(v, { key: p.po_status === 'DRAFT' ? 'RELEASE_PO' : 'RECORD_PO_ACK',
              title: p.po_status === 'DRAFT' ? `Release supplier PO ${p.po_number}` : `Record the supplier's acknowledgement of ${p.po_number}`,
              role: 'PURCHASE', label: 'Open PO', detail: `${p.supplier_name_snapshot} · the goods for this order come on this PO.`, href: `/p/orders/${p.id}` }));
          } else {
            tasks.push(task(v, { key: 'RECEIVE_PO', title: `Receive ${p.po_number} at stores`, role: 'STORES_QUALITY', label: 'Receive goods',
              detail: `${p.supplier_name_snapshot} ${p.po_status === 'SHIPPED' ? 'has shipped' : 'has acknowledged'} the PO. Once Stores posts the GRN, Purchase reserves the stock.`,
              href: `/st/receive/${p.id}` }));
          }
        } else {
          const accepted: BlockerIn | null = o.customer_accepted ? null : {
            reason: `No stock is available, and a supplier can only be engaged after the customer's acceptance of ${quoteRef} is recorded.`,
            fix: 'Sales records the customer\'s acceptance on the quote.', fix_role: 'SALES', fix_key: 'RECORD_RESPONSE',
            fix_label: 'Record acceptance', fix_href: o.quote_id ? `/s/product-quotes/${o.quote_id}` : null,
          };
          tasks.push(task(v, { key: 'SOURCE_LINE', title: `Buy ${what} from a supplier`, role: 'PURCHASE', label: 'Source from supplier',
            detail: 'No stock is available in the main store. Authorise a supplier for the shortfall, then raise the PO.',
            href: orderHref('PURCHASE'), blocker: accepted }));
        }
      }
    }
  }
  if (toShip.length > 0) {
    const draft = (await c.query(`
      SELECT DISTINCT b.id, b.outward_number FROM br11_outward_batches b JOIN br11_outward_lines ol ON ol.outward_batch_id = b.id
        JOIN br11_sales_order_lines sl ON sl.id = ol.sales_order_line_id
       WHERE sl.sales_order_id = $1 AND b.status = 'DRAFT' LIMIT 1`, [id])).rows[0];
    // dispatchOutward refuses unless every line is PICKED with a packing PHOTO, and the ledger ISSUE needs the stock on hand
    const ready = draft ? (await c.query(`
      SELECT count(*) FILTER (WHERE l.status <> 'PICKED')::int AS unpicked,
             count(*) FILTER (WHERE NOT EXISTS (SELECT 1 FROM br11_packing_evidence p WHERE p.outward_line_id = l.id AND p.evidence_kind = 'PHOTO'))::int AS no_photo,
             string_agg(DISTINCT i.item_code, ', ') FILTER (WHERE COALESCE((SELECT sum(b.qty_on_hand) FROM fdn_inventory_balances b
                 JOIN fdn_inventory_locations loc ON loc.id = b.location_id
                WHERE b.company_id = l.company_id AND b.item_id = l.item_id AND loc.role = 'MAIN_STORE'), 0) < l.outward_qty) AS short_items
        FROM br11_outward_lines l JOIN fdn_item_master i ON i.id = l.item_id WHERE l.outward_batch_id = $1`, [draft.id])).rows[0] : null;
    const todo = ready ? [ready.unpicked ? `${plural(ready.unpicked, 'line')} to pick` : '', ready.no_photo ? `${plural(ready.no_photo, 'line')} without a packing photo` : '']
      .filter(Boolean).join(', ') : '';
    tasks.push(draft
      ? task(v, { key: 'DISPATCH_OUTWARD', title: 'Pick, pack and dispatch the outward', role: 'PURCHASE', label: 'Open outward',
        detail: todo ? `Before dispatch: ${todo}.` : 'Every line is picked and photographed: dispatch it.', href: `/p/supply/outwards/${draft.id}`,
        blocker: ready?.short_items ? {
          reason: `The main store no longer holds enough of ${ready.short_items} to ship this outward, so dispatch would be refused.`,
          fix: 'Purchase checks the stock (a stock adjustment may have used it), cancels this outward and reserves again once stock is back.',
          fix_role: 'PURCHASE', fix_label: 'Open outward', fix_href: `/p/supply/outwards/${draft.id}`,
        } : null })
      : task(v, { key: 'CREATE_OUTWARD', title: `Dispatch the reserved stock (${plural(toShip.length, 'line')})`, role: 'PURCHASE', label: 'Create outward',
        detail: 'Stock is reserved. Create the outward to pick, pack and ship it to the customer.', href: `/p/supply/outwards?create=${id}` }));
  }
  if (toDeliver.length > 0) {
    const ob = (await c.query(`
      SELECT b.id, b.outward_number FROM br11_outward_batches b JOIN br11_outward_lines ol ON ol.outward_batch_id = b.id
        JOIN br11_sales_order_lines sl ON sl.id = ol.sales_order_line_id
       WHERE sl.sales_order_id = $1 AND b.status = 'DISPATCHED' AND ol.status <> 'DELIVERED'
       ORDER BY b.dispatched_at LIMIT 1`, [id])).rows[0];
    tasks.push(task(v, { key: 'RECORD_POD', title: `Record proof of delivery${ob?.outward_number ? ` for ${ob.outward_number}` : ''}`, role: 'PURCHASE',
      label: 'Record delivery', detail: 'Record what the customer received (signed POD or delivery confirmation).',
      href: ob ? `/p/supply/outwards/${ob.id}` : orderHref('PURCHASE') }));
  }
  // invoice (br11_order_invoice_pending = the Finance queue READY rule; blocked reasons come from the same queue)
  if (o.invoice_pending) {
    // br11_order_invoice_pending ignores item HSN, the company profile, customer approval and item status; br08_build_sales_invoice
    // refuses on each, and the Finance queue's readiness mirrors them -> the step carries the same reason
    const now = hsnGaps.filter((g) => g.invoiceable_now);
    hsnShown = now.length > 0;
    const qq = await desk.invoiceQueue({ search: o.sales_order_number, page: 1, page_size: 10 } as never, actor as never);
    const qrow = (qq.rows as { sales_order_id: string; readiness: string; blocked_reason: string | null }[]).find((r) => r.sales_order_id === id);
    const queueBlock = qrow?.readiness === 'BLOCKED' && qrow.blocked_reason && !qrow.blocked_reason.toLowerCase().includes('hsn')
      ? invoiceBlocker(qrow.blocked_reason, o.customer_id) : null;
    tasks.push(task(v, { key: 'RAISE_INVOICE', title: 'Raise the product invoice', role: 'FINANCE', label: 'Preview invoice',
      detail: now.length || queueBlock ? null : 'Goods have reached the invoice point. Finance previews and issues the invoice.', href: `/f/invoices/preview/${id}`,
      blocker: queueBlock ?? (now.length ? hsnBlocker(now) : null) }));
  } else if (o.sales_order_number) {
    const q = await desk.invoiceQueue({ search: o.sales_order_number, page: 1, page_size: 10 } as never, actor as never);
    const row = (q.rows as { sales_order_id: string; readiness: string; blocked_reason: string | null }[]).find((r) => r.sales_order_id === id);
    if (row?.readiness === 'BLOCKED' && row.blocked_reason && lines.some((l) => l.shipped > l.invoiced)) {
      hsnShown = row.blocked_reason.toLowerCase().includes('hsn');
      tasks.push(task(v, { key: 'RAISE_INVOICE', title: 'Raise the product invoice', role: 'FINANCE', label: 'Preview invoice',
        detail: null, href: `/f/invoices/preview/${id}`, blocker: invoiceBlocker(row.blocked_reason, o.customer_id) }));
    }
  }
  const invoices = (await c.query(`
    SELECT i.id, i.invoice_number, i.invoice_status, (i.total_paise - i.amount_paid_paise) AS balance
      FROM br08_sales_invoice_sources s JOIN br08_invoices i ON i.id = s.invoice_id
     WHERE s.sales_order_id = $1 AND i.invoice_status <> 'CANCELLED' ORDER BY i.invoice_date, i.invoice_number`, [id])).rows;
  const unpaid = invoices.filter((i) => i.invoice_status !== 'PAID' && Number(i.balance) > 0);
  if (unpaid.length > 0) {
    const first = unpaid[0];
    tasks.push(task(v, { key: 'RECORD_PAYMENT', title: `Record the customer's payment for ${first.invoice_number}`, role: 'FINANCE', label: 'Record payment',
      detail: `${formatMoneyPaise(first.balance)} due${unpaid.length > 1 ? ` · ${plural(unpaid.length, 'invoice')} unpaid` : ''}.`, href: `/f/invoices/${first.id}` }));
  }
  // closure (br11_guard_closure_review): every live line delivered = invoiced = effective qty, >= 1 live invoice, paid if the policy says
  const allDelivered = lines.every((l) => l.delivered >= l.eff);
  const allInvoiced = lines.every((l) => l.invoiced >= l.eff);
  const overInvoiced = lines.filter((l) => l.invoiced > l.eff);   // invoiced, then short-closed: 039 needs invoiced = effective qty
  if (allDelivered && allInvoiced && invoices.length > 0) {
    const payBlock: BlockerIn | null = o.full_pay == null ? {
      reason: 'The closure rule is not set up: the company has not said whether full payment is needed before an order closes.',
      fix: 'A system admin sets "payment before closure" in Sales policy.', fix_role: 'SYSTEM_ADMIN', fix_label: 'Open sales policy', fix_href: '/a/sales-policy',
    } : overInvoiced.length > 0 ? {
      reason: `${overInvoiced.map((l) => `Line ${l.line_no} was invoiced for ${l.invoiced} but only ${l.eff} is due after the short-close`).join('; ')}. `
        + 'An order closes only when invoiced and delivered quantities match, and a part-quantity product credit note does not exist yet.',
      fix: 'There is no way to correct this yet: it needs a client decision (B-148). Ask your admin.', fix_role: null,
    } : o.full_pay && unpaid.length > 0 ? {
      reason: 'Company policy needs every invoice paid before the order closes.', fix: 'Finance records the customer\'s payment.',
      fix_role: 'FINANCE', fix_key: 'RECORD_PAYMENT', fix_label: 'Record payment', fix_href: `/f/invoices/${unpaid[0].id}`,
    } : null;
    tasks.push(task(v, { key: 'CLOSE_ORDER', title: 'Close the order', role: 'PURCHASE', label: 'Review closure',
      detail: 'Everything is delivered and invoiced.', href: `/p/supply/orders/${id}/close`, blocker: payBlock }));
  }
  if (lines.length > 0 && lines.every((l) => l.eff <= 0) && invoices.length === 0) {
    // B-141: every line short-closed before anything shipped -> nothing to invoice, and closure needs >= 1 live invoice
    tasks.push(task(v, { key: 'CLOSE_ORDER', title: 'Close the order', role: 'PURCHASE', label: 'Review closure', href: `/p/supply/orders/${id}/close`,
      detail: 'Every line was short-closed, so nothing will be delivered or invoiced.',
      blocker: { reason: 'Every line was short-closed before anything shipped, so the order has no invoice, and an order can only close with at least one invoice.',
        fix: 'There is no way to close such an order yet; it is waiting for a client decision (cancel instead of close). Ask your admin.', fix_role: null } }));
  }
  if (o.change_pending > 0) {
    tasks.push(task(v, { key: 'DECIDE_CHANGE', title: `Decide ${plural(o.change_pending, 'change request')}`, role: 'PURCHASE', label: 'Decide',
      detail: 'The customer asked for a change on this order.', href: orderHref('PURCHASE') }));
  }
  if (hsnGaps.length && !hsnShown) tasks.push(hsnTask(v, hsnGaps));   // flagged early, alongside whatever step is current
  const blocked = !!tasks[0]?.blocker;
  return respond(base, tasks, salesOrderStages(o, lines, { blocked, termsNeeded, advancePending, invoices: invoices.length, unpaid: unpaid.length }),
    { title: 'Nothing to do right now', detail: 'Waiting for the next event on this order.' });
}

async function sourcingState(c: PoolClient, orderId: string) {
  const unraised = (await c.query(`
    SELECT count(*)::int AS n FROM br06_sales_sourcing_authorisations a JOIN br11_sales_order_lines l ON l.id = a.sales_order_line_id
     WHERE l.sales_order_id = $1 AND a.authorisation_status = 'APPROVED'
       AND NOT EXISTS (SELECT 1 FROM br06_po_lines pl JOIN br06_supplier_purchase_orders p ON p.id = pl.po_id
                        WHERE pl.sales_sourcing_authorisation_id = a.id AND p.po_status <> 'CANCELLED')`, [orderId])).rows[0].n as number;
  const open = (await c.query(`
    SELECT p.id, p.po_number, p.po_status, p.supplier_name_snapshot FROM br06_supplier_purchase_orders p
     WHERE p.sales_order_id = $1 AND p.po_status IN ('DRAFT','RELEASED','ACKNOWLEDGED','SHIPPED')
     ORDER BY array_position(ARRAY['DRAFT','RELEASED','ACKNOWLEDGED','SHIPPED'], p.po_status::text), p.created_at LIMIT 1`, [orderId])).rows[0];
  return { unraised, open: open as { id: string; po_number: string; po_status: string; supplier_name_snapshot: string } | undefined };
}

function salesOrderStages(o: Record<string, any>, lines: { eff: number; toCover: number; shipped: number; delivered: number; invoiced: number }[],
  f: { closed?: boolean; blocked?: boolean; termsNeeded?: boolean; advancePending?: boolean; invoices?: number; unpaid?: number }) {
  const verified = !!o.sales_order_number;
  const any = lines.length > 0;
  return stages([
    { key: 'AUTHORISATION', label: 'Customer PO attached', done: o.auth_pending + o.auth_verified > 0 || verified },
    { key: 'VERIFY', label: 'Verified', done: verified },
    { key: 'TERMS', label: 'Payment terms', done: verified && !!o.terms, skipped: verified && !o.terms && o.advance_policy === 'NONE' },
    { key: 'ADVANCE', label: 'Advance received', done: !!o.finance_confirmed_at, skipped: !o.terms || o.advance_kind === 'NOT_REQUIRED' },
    { key: 'STOCK', label: 'Stock reserved', done: verified && any && lines.every((l) => l.toCover === 0) },
    { key: 'DISPATCH', label: 'Dispatched', done: any && lines.every((l) => l.shipped >= l.eff) },
    { key: 'DELIVERY', label: 'Delivered', done: any && lines.every((l) => l.delivered >= l.eff) },
    { key: 'INVOICE', label: 'Invoiced', done: any && lines.every((l) => l.invoiced >= l.eff) },
    { key: 'PAYMENT', label: 'Paid', done: !!f.closed || ((f.invoices ?? 0) > 0 && f.unpaid === 0) },
    { key: 'CLOSE', label: 'Closed', done: !!f.closed },
  ], !!f.blocked, false);
}

// ================================================================== QUOTE (SQ)
export async function salesQuoteNextStep(c: PoolClient, id: string, actor: Actor): Promise<NextStepResponse> {
  const q = (await c.query(`
    SELECT sq.id, sq.company_id, sq.quote_number, sq.enquiry_id, en.sales_owner_id, own.full_name AS owner_name,
           lr.id AS revision_id, lr.revision_no, lr.revision_status, lr.validity_until < br08_local_today(sq.company_id) AS expired,
           cu.customer_name, cu.status AS customer_status, cfg.customer_approval_authority_role AS customer_approver,
           (SELECT count(*)::int FROM br11_quote_lines ql JOIN fdn_item_master i ON i.id = ql.item_id
             WHERE ql.revision_id = lr.id AND i.status NOT IN ('APPROVED','ACTIVE')) AS unapproved_items,
           to_char(lr.validity_until, 'DD Mon YYYY') AS valid_until,
           (SELECT count(*)::int FROM br11_quote_lines ql WHERE ql.revision_id = lr.id) AS lines,
           (SELECT max(sent_at) FROM br11_quote_dispatch_events d WHERE d.revision_id = lr.id) AS sent_at,
           resp.response_kind,
           so.id AS order_id, so.sales_order_number, so.status AS order_status
      FROM br11_sale_quotations sq
      JOIN br11_sales_enquiries en ON en.id = sq.enquiry_id
      JOIN customers cu ON cu.id = sq.customer_id
      LEFT JOIN company_policy_config cfg ON cfg.company_id = sq.company_id
      LEFT JOIN employees own ON own.id = en.sales_owner_id
      JOIN LATERAL (SELECT * FROM br11_quote_revisions WHERE quote_id = sq.id ORDER BY revision_no DESC LIMIT 1) lr ON true
      LEFT JOIN LATERAL (SELECT response_kind FROM br11_customer_quote_responses WHERE revision_id = lr.id ORDER BY received_at DESC, id DESC LIMIT 1) resp ON true
      LEFT JOIN LATERAL (SELECT o.id, o.sales_order_number, o.status FROM br11_sales_orders o WHERE o.quote_id = sq.id AND o.status <> 'CANCELLED'
                          ORDER BY o.created_at DESC LIMIT 1) so ON true
     WHERE sq.id = $1`, [id])).rows[0];
  own(q, actor, 'Quote');
  const v = actor.role;
  const base = { kind: 'SALES_QUOTE' as const, id, record_number: q.quote_number, status: q.revision_status };
  const sHref = `/s/product-quotes/${id}`; const pHref = `/p/supply/quotes/${id}`;
  const issued = q.revision_status === 'ISSUED';
  const sent = !!q.sent_at;
  const accepted = q.response_kind === 'ACCEPTED' || q.response_kind === 'PART_ACCEPTED';
  const steps = stages([
    { key: 'PRICE', label: 'Priced', done: q.lines > 0 && q.revision_status !== 'DRAFT' },
    { key: 'ISSUE', label: 'Issued', done: issued },
    { key: 'SEND', label: 'Sent to customer', done: sent },
    { key: 'RESPONSE', label: 'Customer response', done: !!q.response_kind && q.response_kind !== 'NEGOTIATING' && q.response_kind !== 'ENQUIRY' && q.response_kind !== 'NO_RESPONSE' },
    { key: 'ORDER', label: 'Sales order', done: !!q.order_id },
  ], issued && q.expired && !q.order_id);
  const continues = q.order_id ? {
    kind: 'SALES_ORDER' as const, id: q.order_id, label: q.sales_order_number ?? 'Draft order',
    href_by_role: { SALES: `/s/orders/${q.order_id}`, PURCHASE: `/p/supply/orders/${q.order_id}` },
  } : null;

  if (q.revision_status === 'CANCELLED') return respond(base, [], steps, { title: 'Quote cancelled' });
  if (q.order_id) return respond(base, [], steps, { title: `Order ${q.sales_order_number ?? '(draft)'} created`, detail: 'The flow continues on the sales order.' }, continues);
  if (q.response_kind === 'REJECTED') return respond(base, [], steps, { title: 'Customer rejected the quote', detail: 'Nothing more to do unless the customer comes back.' });

  const expiredBlock: BlockerIn | null = issued && q.expired ? {
    reason: `This quote expired on ${q.valid_until}.`, fix: 'Purchase issues a new revision with a new validity date.',
    fix_role: 'PURCHASE', fix_key: 'REVISE_QUOTE', fix_label: 'Issue a new revision', fix_href: pHref,
  } : null;
  const t: NextStepTask[] = [];
  if (q.revision_status === 'DRAFT') {
    // the issue guard (br11 quote revision trigger, 018): customer APPROVED, every line item APPROVED / ACTIVE, validity not in the past
    const approver = (q.customer_approver ?? 'PURCHASE') as ActRole;
    const issueBlock: BlockerIn | null = q.lines === 0 ? null : q.customer_status !== 'APPROVED' ? {
      reason: `${q.customer_name} is not approved yet, and a quote can only be issued to an approved customer.`,
      fix: 'The customer approver approves the customer.', fix_role: approver, fix_label: 'Open customers',
      fix_href: approver === 'PURCHASE' ? '/p/stock/customers' : null,
    } : q.unapproved_items > 0 ? {
      reason: `${plural(q.unapproved_items, 'line')} ${q.unapproved_items === 1 ? 'uses an item' : 'use items'} not approved in the Item Master, and a quote can only be issued for approved items.`,
      fix: 'Purchase approves the item in Stock › Item Master.', fix_role: 'PURCHASE', fix_label: 'Open Item Master', fix_href: '/p/stock/items',
    } : q.expired ? {
      reason: `The validity date (${q.valid_until}) is already in the past.`, fix: 'Purchase sets a future validity date on the draft before issuing.',
      fix_role: 'PURCHASE', fix_href: pHref,
    } : null;
    t.push(task(v, { key: 'ISSUE_QUOTE', title: q.lines > 0 ? 'Finish pricing and issue the quote' : 'Price the quote lines', role: 'PURCHASE', label: 'Open quote builder',
      detail: q.lines > 0 ? `Revision ${q.revision_no} has ${plural(q.lines, 'line')}. Issue it so Sales can send it.` : 'Add a priced line for each item the customer asked for.', href: pHref,
      blocker: issueBlock }));
  } else if (!sent) {
    t.push(task(v, { key: 'SEND_QUOTE', title: 'Send the quote to the customer', role: 'SALES', label: 'Record sent',
      detail: q.owner_name ? `Sales owner: ${q.owner_name}.` : null, href: sHref, blocker: expiredBlock }));
  } else if (!accepted) {
    t.push(task(v, { key: 'RECORD_RESPONSE', title: q.response_kind ? 'Record the customer\'s final answer' : 'Record the customer\'s response', role: 'SALES',
      label: 'Record response', detail: q.response_kind ? `Last response: ${q.response_kind.replace(/_/g, ' ').toLowerCase()}.` : 'Accepted, rejected, or still negotiating.',
      href: sHref, blocker: expiredBlock }));
    if (q.response_kind === 'NEGOTIATING') {
      t.push(task(v, { key: 'REVISE_QUOTE', title: 'Issue a revised quote', role: 'PURCHASE', label: 'Open quote builder',
        detail: 'The customer is negotiating; a new revision replaces this one.', href: pHref }));
    }
  } else {
    t.push(task(v, { key: 'CREATE_ORDER', title: 'Draft the sales order', role: 'SALES', label: 'Create order',
      detail: 'The customer accepted. Lines and prices are copied from the quote.', href: sHref, blocker: expiredBlock }));
  }
  // an item on this quote has no HSN code: Finance can set it now, long before the order reaches invoicing
  const gaps: HsnGap[] = (await c.query(`
    SELECT ql.line_no, i.item_code FROM br11_quote_lines ql JOIN fdn_item_master i ON i.id = ql.item_id
     WHERE ql.revision_id = $1 AND ${ITEM_HSN_MISSING('i')} ORDER BY ql.line_no`, [q.revision_id])).rows;
  if (gaps.length) t.push(hsnTask(v, gaps));
  return respond(base, t, steps, null, continues);
}

// ================================================================== ENQUIRY (SE)
export async function salesEnquiryNextStep(c: PoolClient, stageSql: string, id: string, actor: Actor): Promise<NextStepResponse> {
  const e = (await c.query(`SELECT x.*, $1::uuid AS company_id FROM (${stageSql}) x WHERE x.id = $2`, [actor.companyId, id])).rows[0]
    ?? (await c.query(`SELECT id, company_id FROM br11_sales_enquiries WHERE id = $1`, [id])).rows[0];
  own(e, actor, 'Enquiry');
  if (!e.stage) throw new ForbiddenException('This enquiry belongs to another company.');
  const v = actor.role;
  const base = { kind: 'SALES_ENQUIRY' as const, id, record_number: e.enquiry_number, status: e.status };
  const pHref = `/p/supply/enquiries/${id}`;
  const steps = stages([
    { key: 'PARTS', label: 'Parts in catalogue', done: e.new_parts === 0 },
    { key: 'SUPPLIERS', label: 'Suppliers asked', done: !!e.rfq_id && e.suppliers_invited > 0, skipped: !e.rfq_id && !!e.quote_id, note: !e.rfq_id && e.quote_id ? 'Priced from stock' : null },
    { key: 'SUPPLIER_QUOTES', label: 'Supplier prices', done: e.supplier_quotes > 0, skipped: !e.rfq_id && !!e.quote_id, note: null },
    { key: 'PRICE', label: 'Customer quote priced', done: e.quoted },
    { key: 'ISSUE', label: 'Quote issued', done: e.quoted },
  ], false);
  const latest = e.quote_id ? (await c.query(`SELECT id, quote_number FROM br11_sale_quotations WHERE enquiry_id = $1 ORDER BY created_at DESC LIMIT 1`, [id])).rows[0] : null;
  const continues = latest && e.quoted ? {
    kind: 'SALES_QUOTE' as const, id: latest.id, label: latest.quote_number,
    href_by_role: { SALES: `/s/product-quotes/${latest.id}`, PURCHASE: `/p/supply/quotes/${latest.id}` },
  } : null;
  if (e.stage === 'CANCELLED') return respond(base, [], steps, { title: 'Enquiry cancelled' });
  if (e.stage === 'QUOTED') return respond(base, [], steps, { title: `Quote ${latest?.quote_number ?? ''} issued`.trim(), detail: 'The flow continues on the quote.' }, continues);
  const overdue = e.overdue ? ' Waiting more than 2 days.' : '';
  const t: NextStepTask[] = [];
  if (e.stage === 'NEW_PARTS') {
    t.push(task(v, { key: 'LINK_PARTS', title: `Add ${plural(e.new_parts, 'new part')} to the catalogue`, role: 'PURCHASE', label: 'Link items',
      detail: `Sales typed ${e.new_parts === 1 ? 'a part that is' : 'parts that are'} not in the Item Master. Create or pick the item, then link it.${overdue}`, href: pHref }));
  } else if (e.stage === 'TO_SEND') {
    t.push(task(v, { key: 'SEND_RFQ', title: 'Ask suppliers for prices, or price from stock', role: 'PURCHASE', label: 'Open enquiry',
      detail: `Send a supplier enquiry for parts you need to buy, or start the customer quote directly.${overdue}`, href: pHref }));
  } else if (e.stage === 'AWAITING_QUOTES') {
    t.push(task(v, { key: 'RECORD_SUPPLIER_QUOTES', title: 'Record the supplier quotes', role: 'PURCHASE', label: 'Open enquiry',
      detail: `${plural(e.suppliers_invited, 'supplier')} asked on ${e.rfq_number ?? 'the RFQ'}; none has quoted yet.${overdue}`, href: pHref }));
  } else if (e.stage === 'READY_TO_PRICE') {
    t.push(task(v, { key: 'START_QUOTE', title: 'Price the customer quote', role: 'PURCHASE', label: 'Open enquiry',
      detail: `${plural(e.supplier_quotes, 'supplier quote')} recorded. Pick a supplier price per line and add your margin.${overdue}`, href: pHref }));
  } else {
    t.push(task(v, { key: 'ISSUE_QUOTE', title: `Finish pricing and issue ${e.quote_number ?? 'the quote'}`, role: 'PURCHASE', label: 'Open quote builder',
      detail: `The quote is still a draft.${overdue}`, href: latest ? `/p/supply/quotes/${latest.id}` : pHref }));
  }
  return respond(base, t, steps, null, continues);
}
