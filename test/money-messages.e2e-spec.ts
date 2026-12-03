import { readdirSync, readFileSync, statSync } from 'fs';
import { join } from 'path';
import { Client } from 'pg';
import { db } from './helpers';
import { moneyForExport, toCsv } from '../src/modules/br10/br10-export';
import { formatMoneyPaise, formatMoneyRupees } from '../src/common/money-format';

/**
 * Regression guard: money is stored in minor units (paise) or as numeric rupees, and error messages reach users verbatim
 * (the API passes DB exception text through). A message must never show a raw money value such as "paid 100000".
 *
 * 1. Every RAISE in the LIVE function catalogue (what actually runs, whatever migration last defined it): an argument
 *    that reads a money column (*_paise, *amount*, *price*, *_pre_tax) must be wrapped in fmt_money_paise /
 *    fmt_money_rupees (migration 033).
 * 2. Every `throw new XxxException(`...${...}...`)` in src/: an interpolation that reads a money field must go through
 *    formatMoneyPaise / formatMoneyRupees (src/common/money-format.ts).
 * 3. BR-10 report exports (CSV / XLSX / PDF) convert *_paise columns to rupees.
 * 4. The formatters themselves.
 */
const MONEY_ARG = /(_paise\b|amount|price|_pre_tax\b)/i;
const FORMATTED_SQL = /^\s*fmt_money_(paise|rupees)\s*\(/i;

/** Splits a RAISE argument list on top-level commas (ignores commas inside parentheses and quotes). */
function splitArgs(s: string): string[] {
  const out: string[] = [];
  let depth = 0; let quote = false; let cur = '';
  for (const ch of s) {
    if (ch === "'") quote = !quote;
    if (!quote && ch === '(') depth++;
    if (!quote && ch === ')') depth--;
    if (!quote && depth === 0 && ch === ',') { out.push(cur); cur = ''; continue; }
    cur += ch;
  }
  if (cur.trim()) out.push(cur);
  return out;
}

/** Unformatted money arguments of every RAISE ... '<fmt with %>', args; in one function body. */
export function unformattedMoneyRaises(src: string): string[] {
  const bad: string[] = [];
  const re = /RAISE\s+(?:EXCEPTION|WARNING|NOTICE)\s+'((?:[^']|'')*)'\s*,([^;]*?)(?:\bUSING\b[^;]*)?;/gis;
  for (const m of src.matchAll(re)) {
    if (!m[1].includes('%')) continue;
    for (const arg of splitArgs(m[2])) {
      if (MONEY_ARG.test(arg) && !FORMATTED_SQL.test(arg)) bad.push(`${arg.trim()}  <-  ${m[0].replace(/\s+/g, ' ').slice(0, 140)}`);
    }
  }
  return bad;
}

function tsFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((f) => {
    const p = join(dir, f);
    return statSync(p).isDirectory() ? tsFiles(p) : p.endsWith('.ts') ? [p] : [];
  });
}

describe('Money in user-facing messages is always formatted', () => {
  let c: Client;
  beforeAll(async () => { c = await db(); });
  afterAll(() => c?.end());

  it('the guard itself flags a raw money argument and accepts a formatted one', () => {
    expect(unformattedMoneyRaises(`RAISE EXCEPTION 'paid % on invoice', v_paid, NEW.amount_paise;`)).toHaveLength(1);
    expect(unformattedMoneyRaises(`RAISE EXCEPTION 'paid % (%)', fmt_money_paise(NEW.amount_paise), NEW.status;`)).toHaveLength(0);
    expect(unformattedMoneyRaises(`RAISE EXCEPTION 'qty % of %', NEW.quantity, trim_scale(v_cap);`)).toHaveLength(0);
  });

  it('no function in the live catalogue RAISEs a money column without fmt_money_*', async () => {
    const fns = await c.query<{ name: string; src: string }>(`
      SELECT p.proname AS name, p.prosrc AS src
        FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
       WHERE n.nspname = 'public' AND p.prolang = (SELECT oid FROM pg_language WHERE lanname = 'plpgsql')`);
    expect(fns.rows.length).toBeGreaterThan(50);
    const bad = fns.rows.flatMap((f) => unformattedMoneyRaises(f.src).map((b) => `${f.name}: ${b}`));
    expect(bad).toEqual([]);
  });

  it('no TS exception message interpolates a money field without formatMoneyPaise / formatMoneyRupees', () => {
    const bad: string[] = [];
    for (const file of tsFiles(join(__dirname, '..', 'src'))) {
      const text = readFileSync(file, 'utf8');
      for (const m of text.matchAll(/new\s+\w*(?:Exception|Error)\(\s*`([^`]*)`/g)) {
        for (const expr of m[1].matchAll(/\$\{([^}]*)\}/g)) {
          if (MONEY_ARG.test(expr[1]) && !/formatMoney(Paise|Rupees)\(/.test(expr[1])) bad.push(`${file}: ${m[0].slice(0, 120)}`);
        }
      }
    }
    expect(bad).toEqual([]);
  });

  it('BR-10 report exports never carry raw paise: "<name> (₹)" rupee columns (CSV / XLSX decimal, PDF formatted)', () => {
    const rows = [{ invoice_no: 'INV/1', total_paise: '12450050', outstanding_by_aging_bucket_paise: { '0-30': 100000 }, qty: '3' }];
    expect(moneyForExport(rows)).toEqual([{ invoice_no: 'INV/1', 'total (₹)': '124500.50', 'outstanding_by_aging_bucket (₹)': { '0-30': '1000.00' }, qty: '3' }]);
    expect(moneyForExport(rows, true)[0]['total (₹)']).toBe('₹1,24,500.50');
    const csv = toCsv(rows).toString('utf8');
    expect(csv).toContain('total (₹)');
    expect(csv).not.toMatch(/12450050|_paise/);
  });

  it('formatMoneyPaise / formatMoneyRupees (TS) match the SQL formatters', () => {
    expect([formatMoneyPaise(100000), formatMoneyPaise('12450050'), formatMoneyPaise(-123456789n), formatMoneyPaise(12345678901, 'usd'),
      formatMoneyRupees('12450.505'), formatMoneyPaise(null)])
      .toEqual(['₹1,000.00', '₹1,24,500.50', '-₹12,34,567.89', 'USD 123,456,789.01', '₹12,450.51', '—']);
  });

  it('fmt_money_paise / fmt_money_rupees: ₹ + Indian grouping, 2 decimals, other currencies by code', async () => {
    const r = (await c.query(`SELECT fmt_money_paise(100000) a, fmt_money_paise(12450050) b, fmt_money_paise(5) c,
      fmt_money_paise(-123456789) d, fmt_money_paise(12345678901, 'USD') e, fmt_money_rupees(12450.505) f,
      fmt_money_paise(NULL) g`)).rows[0];
    expect(r).toEqual({
      a: '₹1,000.00', b: '₹1,24,500.50', c: '₹0.05', d: '-₹12,34,567.89', e: 'USD 123,456,789.01', f: '₹12,450.51', g: '—',
    });
  });
});
