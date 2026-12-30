// Date bounds (30 Dec 2026, product owner): every date the API accepts is either
//   - a PLAN (needed-by, expected delivery / arrival / return, supplier quote valid-until, holiday): not before today, or
//   - a RECORD of something that happened (receipt, challan, payment, delivery, acknowledgement, invoice, approval): not after today.
// A field that is not clearly a plan is a record. "Today" / "now" are India time (every company calendar is Asia/Kolkata, the
// zone br08_local_today uses). Date-only values compare as calendar dates; timestamps compare with now, with 5 minutes of slack for
// clock drift between the browser and the server. A timestamp sent without a zone is read as India time (a datetime-local input).
// Empty values are left to the field's own required / optional rule.
import { ValidateBy, type ValidationOptions } from 'class-validator';

export const BUSINESS_TZ = 'Asia/Kolkata';
const SLACK_MS = 5 * 60_000;
const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;
const NO_ZONE = /T\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/;

/** Today in India as YYYY-MM-DD. */
export function businessToday(now = new Date()): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: BUSINESS_TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
}

function realDate(v: string): boolean {
  if (!DATE_ONLY.test(v)) return false;
  const d = new Date(`${v}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v;
}

/** 'past' | 'future' | 'ok' | 'invalid' for one value against today / now. */
export function dateBound(value: unknown, now = new Date()): 'past' | 'future' | 'ok' | 'invalid' {
  if (typeof value !== 'string' && !(value instanceof Date)) return 'invalid';
  const v = value instanceof Date ? value.toISOString() : value.trim();
  if (DATE_ONLY.test(v)) {
    if (!realDate(v)) return 'invalid';
    const today = businessToday(now);
    return v < today ? 'past' : v > today ? 'future' : 'ok';
  }
  const t = Date.parse(NO_ZONE.test(v) ? `${v}+05:30` : v);
  if (Number.isNaN(t) || !realDate(v.slice(0, 10))) return 'invalid';
  if (t > now.getTime() + SLACK_MS) return 'future';
  if (t < now.getTime() - SLACK_MS) return 'past';
  return 'ok';
}

const blank = (v: unknown) => v === undefined || v === null || (typeof v === 'string' && v.trim() === '');

/** A record of something that happened: today or earlier (a timestamp: not after now). */
export function NotFuture(label: string, opts?: ValidationOptions) {
  return ValidateBy({
    name: 'notFuture',
    validator: {
      validate: (v: unknown) => blank(v) || ['ok', 'past'].includes(dateBound(v)),
      defaultMessage: (a) => (dateBound(a?.value) === 'invalid' ? `${label} must be a valid date.` : `${label} can't be in the future.`),
    },
  }, opts);
}

/** A plan: today or later (a timestamp: not before now). */
export function NotPast(label: string, opts?: ValidationOptions) {
  return ValidateBy({
    name: 'notPast',
    validator: {
      validate: (v: unknown) => blank(v) || ['ok', 'future'].includes(dateBound(v)),
      defaultMessage: (a) => (dateBound(a?.value) === 'invalid' ? `${label} must be a valid date.` : `${label} can't be in the past.`),
    },
  }, opts);
}
