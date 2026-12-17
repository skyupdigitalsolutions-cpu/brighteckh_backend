import { Logger } from '@nestjs/common';
import { PgService } from '../../common/database/pg.service';

const log = new Logger('Notifications');

/**
 * 051: mark task alerts whose work is done as resolved (+ read): one employee's (bell / nav-counts reads) or a whole company's
 * (scheduler). Best effort: a failure is logged and never breaks the read that triggered it.
 */
export async function resolveStale(pg: PgService, companyId: string, employeeId?: string): Promise<void> {
  try {
    await pg.query(`SELECT ntf_resolve_stale($1, $2)`, [companyId, employeeId ?? null]);
  } catch (e) {
    log.warn(`resolving finished alerts failed: ${(e as Error).message}`);
  }
}
