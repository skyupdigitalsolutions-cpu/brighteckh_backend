/**
 * Minimum password strength (migration 035; the frontend mirrors this in src/auth/passwordPolicy.ts):
 *   - 10 to 72 characters (bcrypt only uses the first 72 bytes, so longer is refused rather than silently cut);
 *   - at least 3 of: lower-case letter, upper-case letter, digit, symbol;
 *   - must not contain the login ID or the employee code;
 *   - not one character repeated (e.g. "aaaaaaaaaa").
 * Returns the reasons it fails (empty = acceptable). Never echoes the password.
 */
export const PASSWORD_MIN = 10;
export const PASSWORD_MAX_BYTES = 72;

export function passwordProblems(pw: string, avoid: (string | null | undefined)[] = []): string[] {
  const out: string[] = [];
  if (pw.length < PASSWORD_MIN) out.push(`at least ${PASSWORD_MIN} characters`);
  if (Buffer.byteLength(pw, 'utf8') > PASSWORD_MAX_BYTES) out.push(`at most ${PASSWORD_MAX_BYTES} characters`);
  const classes = [/[a-z]/, /[A-Z]/, /[0-9]/, /[^A-Za-z0-9]/].filter((r) => r.test(pw)).length;
  if (classes < 3) out.push('at least 3 of: lower-case letter, upper-case letter, number, symbol');
  const lower = pw.toLowerCase();
  if (avoid.some((a) => a && a.trim().length >= 3 && lower.includes(a.trim().toLowerCase()))) {
    out.push('must not contain your login ID');
  }
  if (pw.length > 0 && new Set(pw).size === 1) out.push('must not be one repeated character');
  return out;
}
