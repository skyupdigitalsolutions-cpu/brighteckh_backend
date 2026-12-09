/**
 * External notification channels. Credentials come ONLY from the environment (never the database, never logged).
 * None of these has been exercised against a live provider: Brightech has not supplied credentials yet
 * (OPEN_CLIENT_DECISIONS B-102). A channel without credentials reports `configured = false` and its messages are SKIPPED.
 */
export interface OutgoingMessage {
  to: string; subject?: string | null; body: string; providerTemplate?: string | null;
  sender: { email?: string | null; emailName?: string | null; whatsapp?: string | null; smsSenderId?: string | null };
}
export interface Channel {
  readonly name: 'EMAIL' | 'WHATSAPP' | 'SMS';
  configured(): boolean;
  send(m: OutgoingMessage): Promise<{ id: string | null }>;
}

const env = (k: string) => (process.env[k] ?? '').trim();

/** SMTP through nodemailer, loaded lazily (not a dependency until the client supplies an SMTP account). */
export class SmtpChannel implements Channel {
  readonly name = 'EMAIL' as const;
  configured() { return !!env('SMTP_HOST'); }
  async send(m: OutgoingMessage) {
    let nodemailer: any;
    try { nodemailer = require('nodemailer'); } catch {
      throw new Error('Email library not installed on the server (npm install nodemailer).');
    }
    const t = nodemailer.createTransport({
      host: env('SMTP_HOST'), port: Number(env('SMTP_PORT') || 587), secure: env('SMTP_SECURE') === 'true',
      auth: env('SMTP_USER') ? { user: env('SMTP_USER'), pass: env('SMTP_PASSWORD') } : undefined,
    });
    const from = m.sender.email || env('SMTP_FROM');
    if (!from) throw new Error('No sender email address is set for this company.');
    const r = await t.sendMail({ from: m.sender.emailName ? `"${m.sender.emailName}" <${from}>` : from, to: m.to,
      subject: m.subject ?? '', text: m.body });
    return { id: r?.messageId ?? null };
  }
}

/** WhatsApp Business Cloud API (Meta): template messages only (business-initiated messages need an approved template). */
export class WhatsAppChannel implements Channel {
  readonly name = 'WHATSAPP' as const;
  configured() { return !!env('WHATSAPP_ACCESS_TOKEN'); }
  async send(m: OutgoingMessage) {
    const phoneId = m.sender.whatsapp || env('WHATSAPP_PHONE_NUMBER_ID');
    if (!phoneId) throw new Error('No WhatsApp sender number is set for this company.');
    if (!m.providerTemplate) throw new Error('No approved WhatsApp template name for this message.');
    const res = await fetch(`https://graph.facebook.com/v20.0/${encodeURIComponent(phoneId)}/messages`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${env('WHATSAPP_ACCESS_TOKEN')}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ messaging_product: 'whatsapp', to: m.to, type: 'template',
        template: { name: m.providerTemplate, language: { code: env('WHATSAPP_TEMPLATE_LANG') || 'en' },
          components: [{ type: 'body', parameters: [{ type: 'text', text: m.body }] }] } }),
    });
    if (!res.ok) throw new Error(`WhatsApp provider answered ${res.status}.`);
    const j: any = await res.json().catch(() => ({}));
    return { id: j?.messages?.[0]?.id ?? null };
  }
}

/** Generic HTTP SMS gateway: POST JSON {to, sender, message} to SMS_GATEWAY_URL with SMS_GATEWAY_TOKEN. Adapt per vendor. */
export class SmsChannel implements Channel {
  readonly name = 'SMS' as const;
  configured() { return !!env('SMS_GATEWAY_URL'); }
  async send(m: OutgoingMessage) {
    const res = await fetch(env('SMS_GATEWAY_URL'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json',
        ...(env('SMS_GATEWAY_TOKEN') ? { Authorization: `Bearer ${env('SMS_GATEWAY_TOKEN')}` } : {}) },
      body: JSON.stringify({ to: m.to, sender: m.sender.smsSenderId || env('SMS_SENDER_ID'), message: m.body }),
    });
    if (!res.ok) throw new Error(`SMS gateway answered ${res.status}.`);
    const j: any = await res.json().catch(() => ({}));
    return { id: j?.id ?? j?.message_id ?? null };
  }
}

/** {{name}} placeholders; unknown names render empty. */
export function renderTemplate(t: string | null | undefined, vars: Record<string, unknown>): string {
  return (t ?? '').replace(/\\n/g, '\n').replace(/\{\{\s*([a-z_]+)\s*\}\}/g, (_, k) => (vars[k] == null ? '' : String(vars[k])));
}
