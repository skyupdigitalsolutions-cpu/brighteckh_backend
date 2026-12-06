import { Controller, Get } from '@nestjs/common';
import { ApiOkResponse, ApiTags } from '@nestjs/swagger';
import { PgService } from '../common/database/pg.service';
import { Public } from '../common/auth/public.decorator';

@ApiTags('Health')
@Public()
@Controller('health')
export class HealthController {
  constructor(private readonly pg: PgService) {}

  @Get()
  @ApiOkResponse({
    schema: {
      type: 'object',
      properties: {
        status: { type: 'string', example: 'ok' },
        db: { type: 'string', example: 'up' },
        now: { type: 'string', format: 'date-time' },
        version: {
          type: 'string', nullable: true, example: 'c8e9ac3',
          description: 'Short git commit of the running build (Railway RAILWAY_GIT_COMMIT_SHA, or GIT_COMMIT); null when unknown. '
            + 'Compare with the repo head to spot a stale deployment.',
        },
      },
    },
  })
  async check() {
    const r = await this.pg.query<{ now: string }>('SELECT now()');
    const sha = process.env.RAILWAY_GIT_COMMIT_SHA ?? process.env.GIT_COMMIT ?? null;
    return { status: 'ok', db: 'up', now: r.rows[0].now, version: sha ? sha.slice(0, 7) : null };
  }
}
