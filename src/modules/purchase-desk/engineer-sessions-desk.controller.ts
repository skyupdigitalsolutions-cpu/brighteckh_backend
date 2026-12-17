import { Controller, Get, Injectable, UseGuards } from '@nestjs/common';
import { ApiOkResponse, ApiOperation, ApiProperty, ApiPropertyOptional, ApiTags } from '@nestjs/swagger';
import { ApiAuth, ApiStdErrors } from '../../common/swagger/api-docs';
import { RolesGuard } from '../../common/auth/roles.guard';
import { Roles } from '../../common/auth/roles.decorator';
import { Role } from '../../common/auth/roles.enum';
import { CurrentActor } from '../../common/auth/current-actor.decorator';
import { PgService } from '../../common/database/pg.service';
import { Actor } from './purchase-desk.service';

export class EngineerActiveSession {
  @ApiProperty({ enum: ['INSPECTION', 'REPAIR'] }) kind!: 'INSPECTION' | 'REPAIR';
  @ApiProperty({ format: 'uuid' }) session_id!: string;
  @ApiProperty({ format: 'uuid' }) job_id!: string;
  @ApiProperty() job_number!: string;
  @ApiProperty({ enum: ['ACTIVE', 'PAUSED'] }) status!: 'ACTIVE' | 'PAUSED';
  @ApiProperty({ format: 'date-time' }) started_at!: string;
  @ApiProperty({ description: 'ACTIVE segment seconds up to server_now (open segment included)' }) active_seconds!: number;
  @ApiProperty({ description: 'PAUSED segment seconds up to server_now' }) paused_seconds!: number;
  @ApiPropertyOptional({ nullable: true, description: 'Reason of the open pause (PAUSED only)' }) pause_reason!: string | null;
}
export class EngineerActiveSessions {
  @ApiProperty({ format: 'date-time', description: 'Database clock when the totals were computed' }) server_now!: string;
  @ApiProperty({ type: [EngineerActiveSession] }) sessions!: EngineerActiveSession[];
}

const SESSIONS_SQL = (kind: string, sessions: string, segments: string) => `
  SELECT '${kind}'::text AS kind, s.id AS session_id, s.job_id, j.job_number, s.status::text AS status, s.started_at,
         COALESCE(sum(EXTRACT(EPOCH FROM (COALESCE(t.ended_at, now()) - t.started_at))) FILTER (WHERE t.segment_type = 'ACTIVE'), 0)::bigint::int AS active_seconds,
         COALESCE(sum(EXTRACT(EPOCH FROM (COALESCE(t.ended_at, now()) - t.started_at))) FILTER (WHERE t.segment_type = 'PAUSED'), 0)::bigint::int AS paused_seconds,
         (SELECT p.pause_reason FROM ${segments} p WHERE p.session_id = s.id AND p.segment_type = 'PAUSED' AND p.ended_at IS NULL
           ORDER BY p.started_at DESC LIMIT 1) AS pause_reason
    FROM ${sessions} s
    JOIN service_jobs j ON j.id = s.job_id
    LEFT JOIN ${segments} t ON t.session_id = s.id
   WHERE s.company_id = $1 AND s.engineer_id = $2 AND s.status IN ('ACTIVE', 'PAUSED')
   GROUP BY s.id, j.job_number`;

@Injectable()
export class EngineerSessionsDeskService {
  constructor(private readonly pg: PgService) {}

  async active(actor: Actor): Promise<EngineerActiveSessions> {
    const r = await this.pg.query<EngineerActiveSession & { server_now: string }>(`
      SELECT x.*, now() AS server_now FROM (
        ${SESSIONS_SQL('INSPECTION', 'br03_inspection_sessions', 'br03_time_segments')}
        UNION ALL
        ${SESSIONS_SQL('REPAIR', 'br07_repair_sessions', 'br07_repair_time_segments')}
      ) x ORDER BY (x.status = 'ACTIVE') DESC, x.started_at DESC`, [actor.companyId, actor.id]);
    // server_now only matters with a row; with none, the API clock is fine (nothing is ticking).
    return {
      server_now: r.rows[0]?.server_now ?? new Date().toISOString(),
      sessions: r.rows.map(({ server_now: _now, ...row }) => row),
    };
  }
}

/** The signed-in engineer's open (ACTIVE / PAUSED) inspection + repair sessions, for the always-visible running timer. */
@ApiTags('Engineer desk')
@ApiAuth()
@ApiStdErrors()
@Controller('engineer/active-sessions')
@UseGuards(RolesGuard)
@Roles(Role.ENGINEER)
export class EngineerSessionsDeskController {
  constructor(private readonly svc: EngineerSessionsDeskService) {}

  @Get()
  @ApiOperation({
    summary: "The caller's open inspection / repair sessions (ENGINEER only)",
    description: 'One row per ACTIVE or PAUSED session of the caller (BR-03 inspection, BR-07 repair), with active / paused seconds '
      + 'computed by the database up to server_now. Running first, then newest. Read-only.',
  })
  @ApiOkResponse({ type: EngineerActiveSessions })
  list(@CurrentActor() actor: Actor) { return this.svc.active(actor); }
}
