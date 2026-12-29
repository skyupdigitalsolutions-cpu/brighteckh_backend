// Mandatory upfront (29 Dec 2026): a customer quote's validity date is typed by Purchase when the revision is created; a date
// already in the past makes every later step refuse the quote (BR-11 issue guard, BR-04 / BR-05 authorisation of an expired
// revision). So it is refused at entry, against the company's local date (br08_local_today), the same day the later guards use.
import { BadRequestException } from '@nestjs/common';
import type { PoolClient } from 'pg';

export async function assertValidityNotPast(c: PoolClient, companyId: string, validUntil: string | null | undefined) {
  if (validUntil == null || String(validUntil).trim() === '') return;
  if (!/^\d{4}-\d{2}-\d{2}/.test(String(validUntil))) throw new BadRequestException('Valid until must be a date (YYYY-MM-DD).');
  const r = (await c.query(`SELECT $1::date < br08_local_today($2) AS past, to_char(br08_local_today($2), 'DD Mon YYYY') AS today`,
    [String(validUntil).slice(0, 10), companyId])).rows[0];
  if (r.past) throw new BadRequestException(`Valid until can't be in the past (today is ${r.today}).`);
}
