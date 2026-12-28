import { ArgumentsHost, BadRequestException, Catch, ConflictException, HttpException, Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { BaseExceptionFilter } from '@nestjs/core';
import { PgService } from '../database/pg.service';
import { fieldLabel } from './field-label';

/**
 * Plain-English text for database rule violations that reach the API (CLAUDE.md §7: no internal table / constraint names
 * in text users see). The API validates mandatory fields first (DTOs, src/common/validation); this is the safety net for
 * rules only the database knows (e.g. "a DC number or a DC exception"):
 *   null value in column "x" of relation "t" violates not-null constraint   -> "X is required."
 *   new row for relation "t" violates check constraint "c"                   -> "Required for this step: A, B." (columns the
 *                                                                               check requires, read from its definition), or
 *                                                                               a generic "not allowed" sentence.
 * Works on raw pg errors (code 23502 / 23514) and on services that re-wrap them as BadRequestException(e.message).
 */
@Injectable()
export class ConstraintCatalogue implements OnModuleInit {
  private readonly log = new Logger(ConstraintCatalogue.name);
  private required = new Map<string, string[]>();

  constructor(private readonly pg: PgService) {}

  async onModuleInit() {
    try {
      const r = await this.pg.query(
        `SELECT conname, pg_get_constraintdef(oid) AS def FROM pg_constraint
          WHERE contype='c' AND connamespace='public'::regnamespace`,
      );
      for (const row of r.rows) this.required.set(row.conname, requiredColumns(row.def));
    } catch (e) {
      this.log.warn(`constraint catalogue not loaded: ${(e as Error).message}`);
    }
  }

  columnsFor(constraint: string): string[] { return this.required.get(constraint) ?? []; }
}

/** Columns a CHECK requires to be filled: `x IS NOT NULL`, `nullif(btrim(x),'') IS NOT NULL`, `btrim(x) <> ''`. */
export function requiredColumns(def: string): string[] {
  const out = new Set<string>();
  const patterns = [
    /\(*\b([a-z_][a-z0-9_]*)\)*(?:::[a-z ]+)?\)*\s+IS NOT NULL/gi,
    /btrim\(\(*([a-z_][a-z0-9_]*)/gi,
  ];
  for (const re of patterns) for (const m of def.matchAll(re)) {
    const c = m[1].toLowerCase();
    if (!['nullif', 'btrim', 'length', 'coalesce', 'not', 'or', 'and'].includes(c)) out.add(c);
  }
  return [...out];
}

const NOT_NULL = /null value in column "([^"]+)"(?: of relation "[^"]+")? violates not-null constraint/;
const CHECK = /violates check constraint "([^"]+)"/;

export function translateDbMessage(message: string, columnsFor: (c: string) => string[]): string | null {
  const nn = NOT_NULL.exec(message);
  if (nn) return `${fieldLabel(nn[1])} is required.`;
  const ck = CHECK.exec(message);
  if (ck) {
    const cols = columnsFor(ck[1]);
    return cols.length
      ? `Required for this step: ${cols.map(fieldLabel).join(', ')}. Fill in the missing details and try again.`
      : 'A value entered is not allowed for this step. Check the details and try again.';
  }
  if (/duplicate key value violates unique constraint/.test(message)) {
    return 'This already exists: another record uses the same value. Open the existing one instead of adding it again.';
  }
  if (/violates foreign key constraint/.test(message)) {
    return /is still referenced/.test(message)
      ? 'This is still used by other records, so it cannot be removed.'
      : 'Something this refers to no longer exists or belongs to another company. Pick it again from the list and retry.';
  }
  const tooLong = /value too long for type character varying\((\d+)\)/.exec(message);
  if (tooLong) return `A value is too long: keep it to ${tooLong[1]} characters or fewer.`;
  if (/invalid input syntax for type uuid/.test(message)) return 'A record reference in the request is not valid. Pick the record again from the list.';
  if (/numeric field overflow|out of range for type/.test(message)) return 'A number entered is too large for this field.';
  if (/invalid input syntax for type (?:numeric|integer|bigint)/.test(message)) return 'A number entered is not valid. Use digits only (e.g. 1250 or 1250.50).';
  return null;
}

@Catch()
export class DbErrorFilter extends BaseExceptionFilter {
  constructor(private readonly catalogue: ConstraintCatalogue) { super(); }

  catch(exception: unknown, host: ArgumentsHost) {
    const columnsFor = (c: string) => this.catalogue.columnsFor(c);
    if (exception instanceof HttpException) {
      const body = exception.getResponse();
      const msg = typeof body === 'string' ? body : (body as { message?: unknown }).message;
      if (typeof msg === 'string') {
        const t = translateDbMessage(msg, columnsFor);
        if (t) return super.catch(new HttpException({ statusCode: exception.getStatus(), message: t, error: 'Bad Request' }, exception.getStatus()), host);
      }
      return super.catch(exception, host);
    }
    const pgCode = (exception as { code?: string } | null)?.code;
    if (pgCode && ['23502', '23514', '23505', '23503', '22001', '22P02', '22003'].includes(pgCode)) {
      const t = translateDbMessage((exception as Error).message ?? '', columnsFor);
      if (t) return super.catch(pgCode === '23505' ? new ConflictException(t) : new BadRequestException(t), host);
    }
    return super.catch(exception, host);
  }
}
