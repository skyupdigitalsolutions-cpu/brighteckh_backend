import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { PgService } from '../../common/database/pg.service';
import { NotificationsService } from './notifications.service';

/**
 * Runs reminders + the outbox dispatcher every NOTIFICATIONS_INTERVAL_MS (default 15 min). One API instance does the
 * work at a time (pg advisory lock). NOTIFICATIONS_SCHEDULER=off disables it (tests call POST /notifications/run).
 */
@Injectable()
export class NotificationsScheduler implements OnModuleInit, OnModuleDestroy {
  private readonly log = new Logger('NotificationsScheduler');
  private timer?: NodeJS.Timeout;
  private running = false;

  constructor(private readonly pg: PgService, private readonly svc: NotificationsService) {}

  onModuleInit() {
    if ((process.env.NOTIFICATIONS_SCHEDULER ?? '').toLowerCase() === 'off') return;
    const every = Math.max(60_000, Number(process.env.NOTIFICATIONS_INTERVAL_MS) || 15 * 60_000);
    this.timer = setInterval(() => void this.tick(), every);
    this.timer.unref?.();
  }

  onModuleDestroy() { if (this.timer) clearInterval(this.timer); }

  async tick() {
    if (this.running) return;
    this.running = true;
    try {
      // the transaction-scoped lock is held while this instance runs; another instance skips the tick
      await this.pg.tx(async (c) => {
        const got = (await c.query(`SELECT pg_try_advisory_xact_lock(hashtext('jms_notifications')) AS ok`)).rows[0].ok;
        if (!got) return;
        const r = await this.svc.runOnce();
        if (r.added || r.dispatched) this.log.log(`reminders added ${r.added}, outbox processed ${r.dispatched}`);
      });
    } catch (e) {
      this.log.warn(`run failed: ${(e as Error).message}`);
    } finally {
      this.running = false;
    }
  }
}
