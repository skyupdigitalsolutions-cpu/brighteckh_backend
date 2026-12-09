import { BadRequestException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { PgService } from '../../common/database/pg.service';
import { Channel, SmsChannel, SmtpChannel, WhatsAppChannel, renderTemplate } from './providers';
import { NotificationListQueryDto, NotificationSettingsDto, OutboxQueryDto } from './dto/notifications.dto';

interface Actor { id: string; role: string; companyId: string }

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
    const page = q.page ?? 1; const size = q.page_size ?? 20;
    const where = `employee_id=$1 AND company_id=$2${q.unread ? ' AND read_at IS NULL' : ''}`;
    const [rows, counts] = await Promise.all([
      this.pg.query(
        `SELECT id, notif_type, title, body, entity_table, entity_id, link, created_at, read_at
           FROM user_notifications WHERE ${where} ORDER BY created_at DESC, id DESC LIMIT $3 OFFSET $4`,
        [a.id, a.companyId, size, (page - 1) * size]),
      this.pg.query(
        `SELECT count(*) FILTER (WHERE ${q.unread ? 'read_at IS NULL' : 'true'})::int AS total,
                count(*) FILTER (WHERE read_at IS NULL)::int AS unread
           FROM user_notifications WHERE employee_id=$1 AND company_id=$2`, [a.id, a.companyId]),
    ]);
    return { rows: rows.rows, total: counts.rows[0].total, unread: counts.rows[0].unread, page, page_size: size };
  }

  async unreadCount(a: Actor) {
    const r = await this.pg.query(
      `SELECT count(*)::int AS n FROM user_notifications WHERE employee_id=$1 AND company_id=$2 AND read_at IS NULL`, [a.id, a.companyId]);
    return { unread: r.rows[0].n };
  }

  /** Mark one of MY alerts read (someone else's = 404, never revealed). */
  async markRead(id: string, a: Actor) {
    const r = await this.pg.query(
      `UPDATE user_notifications SET read_at = COALESCE(read_at, now())
        WHERE id=$1 AND employee_id=$2 AND company_id=$3
        RETURNING id, notif_type, title, body, entity_table, entity_id, link, created_at, read_at`, [id, a.id, a.companyId]);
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
         FROM notification_outbox WHERE ${where} ORDER BY created_at DESC, id DESC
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
          reasons.join('; '), null, null, null);
        return true;
      });
      if (!processed) break;
      done++;
    }
    return done;
  }
}
