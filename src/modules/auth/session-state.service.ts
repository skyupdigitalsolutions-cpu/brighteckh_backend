import { Injectable } from '@nestjs/common';
import { PgService } from '../../common/database/pg.service';

export interface SessionState { sessionVersion: number; mustChangePassword: boolean }

const TTL_MS = 30_000;

/**
 * Per-employee session state read by JwtAuthGuard on every authenticated call (migration 035): the current
 * session_version (an access token carrying an older one is rejected) and the must-change-password flag.
 * Cached for 30 s; a reset or password change on this instance drops the entry at once, so the change applies
 * from the next request. (Single API instance; with several instances the other ones catch up within the TTL.)
 */
@Injectable()
export class SessionStateService {
  private readonly cache = new Map<string, { at: number; state: SessionState | null }>();

  constructor(private readonly pg: PgService) {}

  async get(employeeId: string): Promise<SessionState | null> {
    const hit = this.cache.get(employeeId);
    if (hit && Date.now() - hit.at < TTL_MS) return hit.state;
    const r = await this.pg.query(
      `SELECT session_version, must_change_password FROM employee_credentials WHERE employee_id=$1`, [employeeId],
    );
    const row = r.rows[0];
    const state = row ? { sessionVersion: Number(row.session_version), mustChangePassword: !!row.must_change_password } : null;
    if (this.cache.size > 5000) this.cache.clear();
    this.cache.set(employeeId, { at: Date.now(), state });
    return state;
  }

  invalidate(employeeId: string) { this.cache.delete(employeeId); }
}
