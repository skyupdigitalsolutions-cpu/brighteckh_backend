// Pre-flight for the repair invoice's quote checks, run long before invoicing. ONE rule, shared by the job Next step (blocked
// step from the moment the allocation / authorisation is recorded), GET /jobs/:id/order-allocations (`invoice_blocker` beside
// the Authorise button) and the RAISE_INVOICE blocker. It mirrors, in order, the quote checks of br08_build_invoice (033):
//   revision-level freight / inspection fee <> 0         -> refused (quote total composition pending sign-off, CLAUDE.md §5)
//   revision has no lines                                  -> refused
//   sum(net_line_pre_tax) <> authorised amount            -> refused ("partial-acceptance invoicing is not defined", B-147)
// `amount` is the allocation's allocated_pre_tax: br05 authoriseJob copies it into authorised_amount_pre_tax, so a mismatch is
// known the moment the order is allocated, not only at the invoice preview.
import { formatMoneyRupees } from '../money-format';

type Db = { query: (text: string, params?: unknown[]) => Promise<{ rows: any[] }> };

export interface RepairInvoiceTerms {
  allocation_id: string;
  quote_id: string;
  quote_label: string;
  quote_total_pre_tax: string;
  allocated_pre_tax: string;
  /** Why the repair invoice for this allocation will be refused; null = the quote checks pass. */
  invoice_blocker: string | null;
  blocker_kind: 'PARTIAL_ACCEPTANCE' | 'REVISION_CHARGES' | 'NO_LINES' | null;
}

/** Allocations of a job (newest first, live ones only unless `all`) with the invoice outcome of their quote. */
export async function repairInvoiceTerms(db: Db, jobId: string, opts: { all?: boolean } = {}): Promise<RepairInvoiceTerms[]> {
  const rows = (await db.query(`
    SELECT a.id, a.allocated_pre_tax::numeric AS amount, q.id AS quote_id, q.quote_number, qr.revision_no,
           qr.freight_charge::numeric AS freight, qr.inspection_fee_pre_tax::numeric AS fee,
           (SELECT COALESCE(sum(l.net_line_pre_tax), 0) FROM br04_customer_quote_lines l WHERE l.quote_revision_id = qr.id)::numeric AS total,
           EXISTS (SELECT 1 FROM br04_customer_quote_lines l WHERE l.quote_revision_id = qr.id) AS has_lines
      FROM br05_order_job_allocations a
      JOIN br05_quote_revision_refs b ON b.id = a.accepted_quote_revision_id
      JOIN br04_customer_quote_revisions qr ON qr.id = b.source_br04_quote_id
      JOIN br04_customer_quotes q ON q.id = qr.quote_id
     WHERE a.job_id = $1 AND ($2 OR a.allocation_status NOT IN ('CANCELLED', 'SUSPENDED'))
     ORDER BY a.created_at DESC`, [jobId, !!opts.all])).rows;
  return rows.map((r) => {
    const label = `${r.quote_number} revision ${r.revision_no}`;
    let blocker: string | null = null;
    let kind: RepairInvoiceTerms['blocker_kind'] = null;
    if (Number(r.freight) !== 0 || Number(r.fee) !== 0) {
      kind = 'REVISION_CHARGES';
      blocker = `Quote ${label} has a ${Number(r.freight) !== 0 ? 'freight charge' : 'inspection fee'} on the whole quote rather than as a line, `
        + 'and invoicing such a quote is waiting for client sign-off, so the repair invoice will be refused.';
    } else if (!r.has_lines) {
      kind = 'NO_LINES';
      blocker = `Quote ${label} has no lines, so there is nothing to invoice.`;
    } else if (Number(r.total) !== Number(r.amount)) {
      kind = 'PARTIAL_ACCEPTANCE';
      blocker = `The job is authorised for ${formatMoneyRupees(r.amount)} but quote ${label} totals ${formatMoneyRupees(r.total)}. `
        + 'A repair invoice bills the whole authorised quote, and how to invoice a partly accepted quote is not decided yet, so the invoice will be refused.';
    }
    return {
      allocation_id: r.id, quote_id: r.quote_id, quote_label: label, quote_total_pre_tax: String(r.total), allocated_pre_tax: String(r.amount),
      invoice_blocker: blocker, blocker_kind: kind,
    };
  });
}

/** Fix text for a blocker kind (who revises what). */
export function repairInvoiceTermsFix(kind: RepairInvoiceTerms['blocker_kind']): string {
  if (kind === 'PARTIAL_ACCEPTANCE') {
    return 'Purchase issues a revised quote for the scope the customer accepted (or the customer authorises the full quote); '
      + 'then record the order for the full revised total and authorise the job again.';
  }
  if (kind === 'REVISION_CHARGES') return 'Purchase revises the quote so the freight / inspection fee is not a quote-level charge, and the customer accepts it.';
  return 'Purchase revises the quote with its lines and the customer accepts it.';
}
