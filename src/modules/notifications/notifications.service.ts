import { listOrder } from '../../common/list-sort';
import { BadRequestException, ForbiddenException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { resolveStale } from './resolve-stale';
import type { PoolClient } from 'pg';
import { PgService } from '../../common/database/pg.service';
import { Channel, SmsChannel, SmtpChannel, WhatsAppChannel, renderTemplate } from './providers';
import { NotificationListQueryDto, NotificationSettingsDto, OutboxQueryDto, SendDocumentDto } from './dto/notifications.dto';

interface Actor { id: string; role: string; companyId: string }

interface DocRow { company_id: string; customer_id: string; document_number: string; amount?: string | null; due_date?: string | null; blocked?: string | null }

/** Documents a user can send to the customer (S2). `sql` takes $1 = document id. */
const SEND_KINDS: Record<SendDocumentDto['document_kind'], { noun: string; Noun: string; roles: string[]; event: string; table: string; sql: string }> = {
  REPAIR_QUOTE: {
    noun: 'quote', Noun: 'Quote', roles: ['SALES', 'PURCHASE'], event: 'QUOTE_SENT', table: 'br04_customer_quotes', sql: `
      SELECT q.company_id, ir.customer_id, q.quote_number AS document_number,
             fmt_money_rupees(r.revised_pre_tax + COALESCE(r.tax_total, 0) + COALESCE(r.freight_charge, 0)) AS amount,
             CASE WHEN r.quote_status IN ('DRAFT','SUPERSEDED') THEN 'This quote has not been released to send yet.' END AS blocked
        FROM br04_customer_quotes q JOIN service_jobs j ON j.id = q.job_id JOIN inward_receipts ir ON ir.id = j.inward_id
        JOIN LATERAL (SELECT * FROM br04_customer_quote_revisions x WHERE x.quote_id = q.id ORDER BY x.revision_no DESC LIMIT 1) r ON true
       WHERE q.id = $1` },
  PRODUCT_QUOTE: {
    noun: 'quote', Noun: 'Quote', roles: ['SALES', 'PURCHASE'], event: 'QUOTE_SENT', table: 'br11_sale_quotations', sql: `
      SELECT q.company_id, q.customer_id, q.quote_number AS document_number,
             fmt_money_paise((SELECT sum(l.line_total_paise) FROM br11_quote_lines l WHERE l.revision_id = r.id)::bigint) AS amount,
             CASE WHEN r.revision_status <> 'ISSUED' THEN 'Only an issued quote can be sent.' END AS blocked
        FROM br11_sale_quotations q
        JOIN LATERAL (SELECT * FROM br11_quote_revisions x WHERE x.quote_id = q.id ORDER BY x.revision_no DESC LIMIT 1) r ON true
       WHERE q.id = $1` },
  INVOICE: {
    noun: 'invoice', Noun: 'Invoice', roles: ['FINANCE'], event: 'INVOICE_RAISED', table: 'br08_invoices', sql: `
      SELECT i.company_id, i.customer_id, i.invoice_number AS document_number, fmt_money_paise(i.total_paise) AS amount,
             to_char(i.due_date, 'DD Mon YYYY') AS due_date,
             CASE WHEN i.invoice_status = 'CANCELLED' THEN 'A cancelled invoice cannot be sent.' END AS blocked
        FROM br08_invoices i WHERE i.id = $1` },
};

const SETTINGS = ['notifications_enabled', 'po_followup_days', 'grn_followup_days', 'payment_reminder_days',
  'notification_email_from', 'notification_email_from_name', 'notification_whatsapp_sender', 'notification_sms_sender_id'] as const;

/**
 * Notifications (migration 042). In-app alerts are rows in user_notifications, written by the database (audit trigger
 * + ntf_run_reminders); this service only reads / marks the CALLER's own rows. External messages go through the outbox:
 * logged as SUPPRESSED while the company switch is off, sent by dispatch() when it is on.
 */
@Injectable()
export class NotificationsService {
  private readonly log = new Logger('Notifications');
  readonly channels: Channel[] = [new SmtpChannel(), new WhatsAppChannel(), new SmsChannel()];

  constructor(private readonly pg: PgService) {}

  async list(q: NotificationListQueryDto, a: Actor) {
    // 051: the caller's task alerts whose work is already done are resolved (+ read) before they are listed
    await resolveStale(this.pg, a.companyId, a.id);
    const page = q.page ?? 1; const size = q.page_size ?? 20;
    const where = `employee_id=$1 AND company_id=$2${q.unread ? ' AND read_at IS NULL' : ''}`;
    const [rows, counts] = await Promise.all([
      this.pg.query(
        `SELECT id, notif_type, title, body, entity_table, entity_id, link, created_at, read_at, resolved_at, resolved_reason
           FROM user_notifications WHERE ${where} ORDER BY ${listOrder(q.sort, { at: 'created_at', id: 'id' })} LIMIT $3 OFFSET $4`,
        [a.id, a.companyId, size, (page - 1) * size]),
      this.pg.query(
        `SELECT count(*) FILTER (WHERE ${q.unread ? 'read_at IS NULL' : 'true'})::int AS total,
                count(*) FILTER (WHERE read_at IS NULL)::int AS unread
           FROM user_notifications WHERE employee_id=$1 AND company_id=$2`, [a.id, a.companyId]),
    ]);
    return { rows: rows.rows, total: counts.rows[0].total, unread: counts.rows[0].unread, page, page_size: size };
  }

  async unreadCount(a: Actor) {
    await resolveStale(this.pg, a.companyId, a.id);
    const r = await this.pg.query(
      `SELECT count(*)::int AS n FROM user_notifications WHERE employee_id=$1 AND company_id=$2 AND read_at IS NULL`, [a.id, a.companyId]);
    return { unread: r.rows[0].n };
  }

  /** Mark one of MY alerts read (someone else's = 404, never revealed). */
  async markRead(id: string, a: Actor) {
    const r = await this.pg.query(
      `UPDATE user_notifications SET read_at = COALESCE(read_at, now())
        WHERE id=$1 AND employee_id=$2 AND company_id=$3
        RETURNING id, notif_type, title, body, entity_table, entity_id, link, created_at, read_at, resolved_at, resolved_reason`, [id, a.id, a.companyId]);
    if (!r.rows[0]) throw new NotFoundException('Notification not found.');
    return r.rows[0];
  }

  async markAllRead(a: Actor) {
    const r = await this.pg.query(
      `UPDATE user_notifications SET read_at = now() WHERE employee_id=$1 AND company_id=$2 AND read_at IS NULL`, [a.id, a.companyId]);
    return { marked: r.rowCount ?? 0 };
  }

  // ---------------------------------------------------------------- admin

  providers() {
    return Object.fromEntries(this.channels.map((c) => [c.name, c.configured()]));
  }

  async getSettings(a: Actor) {
    const r = (await this.pg.query(`SELECT ${SETTINGS.join(',')} FROM company_policy_config WHERE company_id=$1`, [a.companyId])).rows[0];
    const d = r ?? { notifications_enabled: false, po_followup_days: 3, grn_followup_days: 5, payment_reminder_days: 3,
      notification_email_from: null, notification_email_from_name: null, notification_whatsapp_sender: null, notification_sms_sender_id: null };
    return { ...d, providers: this.providers() };
  }

  async setSettings(dto: NotificationSettingsDto, a: Actor) {
    const d = dto as Record<string, unknown>;
    const fields = SETTINGS.filter((f) => d[f] !== undefined);
    if (!fields.length) throw new BadRequestException('Nothing to change.');
    await this.pg.tx(async (c) => {
      await c.query(`INSERT INTO company_policy_config(company_id, updated_by_id) VALUES ($1,$2) ON CONFLICT (company_id) DO NOTHING`,
        [a.companyId, a.id]);
      const before = (await c.query(`SELECT ${SETTINGS.join(',')} FROM company_policy_config WHERE company_id=$1 FOR UPDATE`, [a.companyId])).rows[0];
      const after = (await c.query(
        `UPDATE company_policy_config SET ${fields.map((f, i) => `${f}=$${i + 2}`).join(', ')}, updated_by_id=$${fields.length + 2},
                updated_at=now() WHERE company_id=$1 RETURNING ${SETTINGS.join(',')}`,
        [a.companyId, ...fields.map((f) => d[f]), a.id])).rows[0];
      await c.query(
        `INSERT INTO activity_audit_log(company_id,actor_id,entity_table,entity_id,action,before_state,after_state)
         VALUES ($1,$2,'company_policy_config',$1,'NOTIFICATION_SETTINGS_CONFIGURED',$3,$4)`, [a.companyId, a.id, before, after]);
    });
    return this.getSettings(a);
  }

  async outbox(q: OutboxQueryDto, a: Actor) {
    const page = q.page ?? 1; const size = q.page_size ?? 25;
    const params: unknown[] = [a.companyId];
    let where = 'company_id=$1';
    if (q.status) { params.push(q.status); where += ` AND status=$${params.length}`; }
    const total = (await this.pg.query(`SELECT count(*)::int AS n FROM notification_outbox WHERE ${where}`, params)).rows[0].n;
    const rows = (await this.pg.query(
      `SELECT id, event_code, recipient_kind, recipient_name, status, status_reason, channel, entity_table, entity_id, payload,
              created_at, processed_at
         FROM notification_outbox WHERE ${where} ORDER BY ${listOrder(q.sort, { at: 'GREATEST(created_at, processed_at)', id: 'id' })}
        LIMIT $${params.length + 1} OFFSET $${params.length + 2}`, [...params, size, (page - 1) * size])).rows;
    return { rows, total, page, page_size: size };
  }

  // ---------------------------------------------------------------- scheduler work

  /** Reminders for one company (or every company), then send whatever is QUEUED. */
  async runOnce(companyId?: string) {
    const companies = companyId ? [companyId]
      : (await this.pg.query(`SELECT company_id FROM company_policy_config`)).rows.map((r) => r.company_id);
    let added = 0;
    for (const id of companies) {
      added += (await this.pg.query(`SELECT ntf_run_reminders($1) AS n`, [id])).rows[0].n ?? 0;
      // 053: customer enquiries still unquoted 2 days after registration -> Purchase, refreshed daily until quoted
      added += (await this.pg.query(`SELECT ntf_run_enquiry_reminders($1) AS n`, [id])).rows[0].n ?? 0;
      // invoice task alerts (050): create / resolve them from the same rules as the Finance invoice queues
      await this.pg.query(`SELECT ntf_reconcile_invoice_due($1)`, [id]);
      // every other task alert (051): resolved once its work is done, whoever did it
      await resolveStale(this.pg, id);
    }
    const dispatched = await this.dispatch(companyId);
    return { added, dispatched };
  }

  /** Send QUEUED outbox rows (only exist while the company switch is on). Returns how many were processed. */
  async dispatch(companyId?: string, limit = 50): Promise<number> {
    let done = 0;
    for (let i = 0; i < limit; i++) {
      const processed = await this.pg.tx(async (c) => {
        const row = (await c.query(
          `SELECT o.*, p.notifications_enabled, p.notification_email_from, p.notification_email_from_name,
                  p.notification_whatsapp_sender, p.notification_sms_sender_id, le.*, o.id AS outbox_id, o.company_id AS outbox_company
             FROM notification_outbox o
             JOIN company_policy_config p ON p.company_id = o.company_id
             JOIN legal_entities le ON le.id = o.company_id
            WHERE o.status='QUEUED' ${companyId ? 'AND o.company_id=$1' : ''}
            ORDER BY o.created_at LIMIT 1 FOR UPDATE OF o SKIP LOCKED`, companyId ? [companyId] : [])).rows[0];
        if (!row) return false;
        const finish = (status: string, reason: string | null, channel: string | null, address: string | null, pid: string | null) =>
          c.query(`UPDATE notification_outbox SET status=$2, status_reason=$3, channel=$4, recipient_address=$5, provider_message_id=$6,
                          attempts=attempts+1, processed_at=now() WHERE id=$1`, [row.outbox_id, status, reason, channel, address, pid]);
        if (!row.notifications_enabled) { await finish('SUPPRESSED', 'Notifications are switched off for this company.', null, null, null); return true; }

        const contact = row.recipient_kind === 'CUSTOMER'
          ? (await c.query(`SELECT customer_name AS name, primary_email AS email, COALESCE(whatsapp, mobile) AS wa, mobile FROM customers WHERE id=$1`, [row.recipient_id])).rows[0]
          : row.recipient_kind === 'SUPPLIER'
            ? (await c.query(`SELECT legal_name AS name, email, COALESCE(whatsapp, mobile) AS wa, mobile FROM fdn_suppliers WHERE id=$1`, [row.recipient_id])).rows[0]
            : null;
        if (!contact) { await finish('SKIPPED', 'No contact record for the recipient.', null, null, null); return true; }
        const templates = (await c.query(
          `SELECT DISTINCT ON (channel) * FROM notification_templates
            WHERE event_code=$1 AND approved AND (company_id=$2 OR company_id IS NULL)
            ORDER BY channel, company_id NULLS LAST`, [row.event_code, row.outbox_company])).rows;
        const vars = { ...row.payload, recipient_name: row.recipient_name ?? contact.name,
          company_name: row.name ?? row.legal_name ?? row.entity_code };
        const reasons: string[] = []; let sent: { ch: string; to: string; id: string | null } | null = null;
        for (const ch of this.channels) {
          // S2 (14 Dec 2026): a "Send via WhatsApp / Email" row names its channel up front; only that one is tried.
          if (row.channel && ch.name !== row.channel) continue;
          const t = templates.find((x) => x.channel === ch.name);
          const to = ch.name === 'EMAIL' ? contact.email : ch.name === 'WHATSAPP' ? contact.wa : contact.mobile;
          if (!t) { reasons.push(`${ch.name}: no approved template`); continue; }
          if (!ch.configured()) { reasons.push(`${ch.name}: provider not configured`); continue; }
          if (!to) { reasons.push(`${ch.name}: recipient has no address`); continue; }
          try {
            const r = await ch.send({ to, subject: renderTemplate(t.subject, vars), body: renderTemplate(t.body, vars),
              providerTemplate: t.provider_template_name, sender: { email: row.notification_email_from,
                emailName: row.notification_email_from_name, whatsapp: row.notification_whatsapp_sender, smsSenderId: row.notification_sms_sender_id } });
            sent = sent ?? { ch: ch.name, to, id: r.id };
          } catch (e) {
            reasons.push(`${ch.name}: ${(e as Error).message}`);
            this.log.warn(`outbox ${row.outbox_id} ${ch.name} failed: ${(e as Error).message}`);
          }
        }
        if (sent) await finish('SENT', reasons.join('; ') || null, sent.ch, sent.to, sent.id);
        else await finish(reasons.some((r) => !/no approved template|not configured|no address/.test(r)) ? 'FAILED' : 'SKIPPED',
          reasons.join('; '), row.channel ?? null, null, null);
        return true;
      });
      if (!processed) break;
      done++;
    }
    return done;
  }

  // ---------------------------------------------------------------- S2: send a customer document via WhatsApp / Email

  /**
   * "Send via WhatsApp / Email" on a customer document (client feedback S2, 14 Dec 2026). Goes through the SAME outbox as
   * every other external message: one row restricted to the chosen channel, SUPPRESSED while the company switch is off
   * (the default), QUEUED otherwise; the dispatcher then needs an APPROVED template and provider credentials in the server
   * environment (WhatsApp Business API / SMTP, pending from the client). Nothing is sent from here. The response says
   * exactly what still blocks delivery, so the screen can tell the user the intent was only logged.
   */
  async sendDocument(dto: SendDocumentDto, a: Actor) {
    const kind = SEND_KINDS[dto.document_kind];
    if (!kind.roles.includes(a.role)) throw new ForbiddenException(`Your role can't send this ${kind.noun}.`);
    return this.pg.tx(async (c) => {
      const doc = (await c.query(kind.sql, [dto.document_id])).rows[0] as DocRow | undefined;
      if (!doc) throw new NotFoundException(`${kind.Noun} not found.`);
      if (doc.company_id !== a.companyId) throw new ForbiddenException(`This ${kind.noun} belongs to another company.`);
      if (doc.blocked) throw new BadRequestException(doc.blocked);
      const contact = (await c.query(
        `SELECT customer_name, primary_email, COALESCE(whatsapp, mobile) AS wa FROM customers WHERE id=$1`, [doc.customer_id])).rows[0];
      const to = dto.channel === 'EMAIL' ? contact?.primary_email : contact?.wa;
      const cfg = (await c.query(`SELECT notifications_enabled FROM company_policy_config WHERE company_id=$1`, [a.companyId])).rows[0];
      const template = (await c.query(
        `SELECT approved FROM notification_templates WHERE event_code=$1 AND channel=$2 AND (company_id=$3 OR company_id IS NULL)
          ORDER BY company_id NULLS LAST LIMIT 1`, [kind.event, dto.channel, a.companyId])).rows[0];
      const provider = this.channels.find((x) => x.name === dto.channel)!;
      const blockers: string[] = [];
      if (!to) blockers.push(dto.channel === 'EMAIL' ? 'The customer has no email address.' : 'The customer has no WhatsApp / mobile number.');
      if (!cfg?.notifications_enabled) blockers.push('External messages are switched off for this company (Admin › Settings › Notifications).');
      if (!template) blockers.push(`No ${dto.channel === 'EMAIL' ? 'email' : 'WhatsApp'} template exists for this document.`);
      else if (!template.approved) blockers.push(`The ${dto.channel === 'EMAIL' ? 'email' : 'WhatsApp'} template is not approved yet.`);
      if (!provider.configured()) {
        blockers.push(dto.channel === 'EMAIL' ? 'Email (SMTP) is not set up on the server yet.' : 'WhatsApp Business API is not set up on the server yet.');
      }
      const enabled = !!cfg?.notifications_enabled;
      const out = (await c.query(
        `INSERT INTO notification_outbox(company_id, event_code, recipient_kind, recipient_id, recipient_name, entity_table, entity_id,
                                         payload, status, status_reason, channel, dedupe_key)
         VALUES ($1,$2,'CUSTOMER',$3,$4,$5,$6,$7,$8,$9,$10,$11)
         RETURNING id, event_code, channel, status, status_reason, recipient_name, created_at`,
        [a.companyId, kind.event, doc.customer_id, contact?.customer_name ?? null, kind.table, dto.document_id,
          { document_number: doc.document_number, amount: doc.amount ?? null, due_date: doc.due_date ?? null,
            requested_by_id: a.id, manual: true },
          enabled ? 'QUEUED' : 'SUPPRESSED', enabled ? null : 'Notifications are switched off for this company.',
          dto.channel, `manual:${dto.document_kind}:${dto.document_id}:${dto.channel}:${Date.now()}`])).rows[0];
      await c.query(
        `INSERT INTO activity_audit_log(company_id,actor_id,entity_table,entity_id,action,before_state,after_state)
         VALUES ($1,$2,$3,$4,'NTF_DOCUMENT_SEND_REQUESTED',NULL,$5)`,
        [a.companyId, a.id, kind.table, dto.document_id, { outbox_id: out.id, channel: dto.channel, status: out.status }]);
      return { ...out, document_number: doc.document_number, recipient_address: to ?? null, will_send: blockers.length === 0, blockers };
    });
  }

  // ---------------------------------------------------------------- RFQ: ask suppliers for a quotation (058)

  /**
   * "Send to supplier" on an RFQ (repair BR-04 and sales buy-to-order alike, 29 Dec 2026). Same outbox as sendDocument: one row per
   * supplier for the chosen channel, SUPPRESSED while the company switch is off (the default), QUEUED otherwise; the dispatcher still
   * needs an APPROVED RFQ_QUOTE_REQUEST template and provider credentials. Nothing is sent from here: the RFQ simply proceeds as if
   * sent, and Purchase records the supplier's quotation by hand. Runs in the caller's transaction. Returns, per supplier, what still
   * blocks real delivery.
   */
  async logSupplierQuoteRequests(c: PoolClient, a: { id: string; companyId: string }, req: {
    rfq_id: string; rfq_number: string; items: string; channel: 'EMAIL' | 'WHATSAPP'; supplier_ids: string[];
  }) {
    if (!req.supplier_ids.length) return [];
    const cfg = (await c.query(`SELECT notifications_enabled FROM company_policy_config WHERE company_id=$1`, [a.companyId])).rows[0];
    const enabled = !!cfg?.notifications_enabled;
    const template = (await c.query(
      `SELECT approved FROM notification_templates WHERE event_code='RFQ_QUOTE_REQUEST' AND channel=$1 AND (company_id=$2 OR company_id IS NULL)
        ORDER BY company_id NULLS LAST LIMIT 1`, [req.channel, a.companyId])).rows[0];
    const provider = this.channels.find((x) => x.name === req.channel)!;
    const word = req.channel === 'EMAIL' ? 'email' : 'WhatsApp';
    const common: string[] = [];
    if (!enabled) common.push('External messages are switched off for this company (Admin › Settings › Notifications).');
    if (!template) common.push(`No ${word} template exists for supplier quotation requests.`);
    else if (!template.approved) common.push(`The ${word} template for supplier quotation requests is not approved yet.`);
    if (!provider.configured()) common.push(req.channel === 'EMAIL' ? 'Email (SMTP) is not set up on the server yet.' : 'WhatsApp Business API is not set up on the server yet.');
    const suppliers = (await c.query(
      `SELECT id, legal_name, NULLIF(btrim(email), '') AS email, COALESCE(NULLIF(btrim(whatsapp), ''), NULLIF(btrim(mobile), '')) AS wa
         FROM fdn_suppliers WHERE id = ANY($1::uuid[])`, [req.supplier_ids])).rows;
    const out = [];
    for (const s of suppliers) {
      const to = req.channel === 'EMAIL' ? s.email : s.wa;
      const blockers = [...(to ? [] : [req.channel === 'EMAIL' ? 'The supplier has no email address.' : 'The supplier has no WhatsApp / mobile number.']), ...common];
      const row = (await c.query(
        `INSERT INTO notification_outbox(company_id, event_code, recipient_kind, recipient_id, recipient_name, entity_table, entity_id,
                                         payload, status, status_reason, channel, dedupe_key)
         VALUES ($1,'RFQ_QUOTE_REQUEST','SUPPLIER',$2,$3,'br04_rfqs',$4,$5,$6,$7,$8,$9)
         RETURNING id, channel, status, status_reason, created_at`,
        [a.companyId, s.id, s.legal_name, req.rfq_id, { document_number: req.rfq_number, items: req.items, requested_by_id: a.id, manual: true },
          enabled ? 'QUEUED' : 'SUPPRESSED', enabled ? null : 'Notifications are switched off for this company.', req.channel,
          `rfq:${req.rfq_id}:${s.id}:${req.channel}:${Date.now()}`])).rows[0];
      await c.query(
        `INSERT INTO activity_audit_log(company_id,actor_id,entity_table,entity_id,action,before_state,after_state)
         VALUES ($1,$2,'br04_rfqs',$3,'NTF_RFQ_QUOTE_REQUESTED',NULL,$4)`,
        [a.companyId, a.id, req.rfq_id, { outbox_id: row.id, supplier_id: s.id, channel: req.channel, status: row.status }]);
      out.push({ supplier_id: s.id, supplier_name: s.legal_name, outbox_id: row.id, channel: req.channel, status: row.status,
        recipient_address: to ?? null, will_send: blockers.length === 0, blockers, requested_at: row.created_at });
    }
    return out;
  }
}
