/**
 * Money for user-facing TEXT (error / validation messages). Same output as the SQL fmt_money_paise / fmt_money_rupees
 * (migration 033) and the frontend formatPaise: INR -> '₹1,24,500.00' (Indian grouping), other codes -> 'USD 1,234.50'.
 * Storage is unchanged: *_paise are integer minor units, numeric rupee columns stay rupees. Never interpolate a raw money
 * value into a message — test/money-messages.e2e-spec.ts fails the build if one appears in an exception string.
 */
function group(digits: string, indian: boolean): string {
  if (digits.length <= 3) return digits;
  if (!indian) return digits.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return `${digits.slice(0, -3).replace(/\B(?=(\d{2})+(?!\d))/g, ',')},${digits.slice(-3)}`;
}

/** Integer minor units (number, bigint or integer string) -> '₹1,000.00'. */
export function formatMoneyPaise(paise: number | bigint | string | null | undefined, currency = 'INR'): string {
  if (paise === null || paise === undefined || paise === '') return '—';
  const p = BigInt(typeof paise === 'number' ? Math.round(paise) : paise);
  const a = p < 0n ? -p : p;
  const inr = currency.toUpperCase() === 'INR';
  return `${p < 0n ? '-' : ''}${inr ? '₹' : `${currency.toUpperCase()} `}${group((a / 100n).toString(), inr)}.${(a % 100n).toString().padStart(2, '0')}`;
}

/** Major-unit (rupee) decimal string or number -> '₹12,450.50' (half away from zero at 2 decimals). */
export function formatMoneyRupees(amount: number | string | null | undefined, currency = 'INR'): string {
  if (amount === null || amount === undefined || amount === '') return '—';
  const m = /^(-?)(\d+)(?:\.(\d+))?$/.exec(String(amount).trim());
  if (!m) return String(amount);
  const frac = m[3] ?? '';
  let p = BigInt(m[2]) * 100n + BigInt((frac + '00').slice(0, 2));
  if ((frac[2] ?? '0') >= '5') p += 1n;
  return formatMoneyPaise(m[1] ? -p : p, currency);
}
