import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { storedUploadIds } from '../uploads/uploads.service';
import { PoolClient } from 'pg';
import { PgService } from '../../common/database/pg.service';
import {
  AddJobPhotoDto,
  AddInspectionMediaDto, AddMaterialLineDto, CreateChangeRequestDto, CreateMaterialRequestDto,
  CustodyAckDto, PauseSessionDto, ReviewChangeRequestDto, ReviewInspectionDto, SubmitInspectionVersionDto,
} from './dto/br03.dto';

interface Actor { id: string; role: string; companyId: string }

/** Optional text: blank / whitespace-only counts as "not given" (stored NULL), so it can't trip a DB CHECK. */
const blankToNull = (v: string | null | undefined) => (typeof v === 'string' && v.trim() !== '' ? v : null);

/**
 * BR-03: custody acknowledgement -> time-tracked inspection session -> versioned
 * inspection report -> Purchase accept/return -> material requirement submitted
 * DIRECT to Purchase (no approval gate; only the inspection report is reviewed).
 * Edit-lock: on submit self_edit_deadline_at = 1 WORKING hour later, from the
 * company's active working calendar (migration 012, br03_self_edit_deadline).
 * br03_can_engineer_edit() locks at that deadline OR when Purchase starts
 * processing, whichever is first. A company with no active calendar gets NULL,
 * which the DB treats as "locked immediately" (change-request path only).
 */
@Injectable()
export class Br03Service {
  constructor(private readonly pg: PgService) {}

  private mapErr(e: unknown): never {
    const m = (e as Error).message || '';
    throw new BadRequestException(m);
  }

  private async audit(
    client: PoolClient, companyId: string, actorId: string, entityTable: string,
    entityId: string, action: string, before: unknown, after: unknown,
  ) {
    await client.query(
      `INSERT INTO activity_audit_log(company_id,actor_id,entity_table,entity_id,action,before_state,after_state)
       VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      [companyId, actorId, entityTable, entityId, action, before ?? null, after ?? null],
    );
  }

  private async loadJob(client: PoolClient, jobId: string, actor: Actor) {
    const r = await client.query<{ company_id: string; unit_id: string; status: string }>(
      `SELECT company_id, unit_id, status FROM service_jobs WHERE id=$1 FOR UPDATE`, [jobId],
    );
    if (!r.rows[0]) throw new NotFoundException('job not found');
    if (r.rows[0].company_id !== actor.companyId) throw new ForbiddenException('job belongs to another company');
    return r.rows[0];
  }

  private async currentAssignment(client: PoolClient, jobId: string, actor: Actor) {
    const r = await client.query<{ id: string }>(
      `SELECT id FROM job_assignments WHERE job_id=$1 AND engineer_id=$2 AND is_current AND response='ACCEPTED'`,
      [jobId, actor.id],
    );
    if (!r.rows[0]) throw new BadRequestException('actor is not the current accepted engineer for this job');
    return r.rows[0].id;
  }

  // ---------------------------------------------------------------- custody

  async custodyAck(jobId: string, dto: CustodyAckDto, actor: Actor) {
    try {
      return await this.pg.tx(async (client) => {
        const job = await this.loadJob(client, jobId, actor);

        const a = await client.query<{ id: string }>(
          `SELECT id FROM job_assignments
            WHERE job_id=$1 AND engineer_id=$2 AND is_current AND response='PENDING' FOR UPDATE`,
          [jobId, actor.id],
        );
        if (!a.rows[0]) {
          throw new BadRequestException('no pending assignment for this engineer on this job');
        }

        await client.query(
          `UPDATE job_assignments SET response='ACCEPTED', responded_at=now() WHERE id=$1`, [a.rows[0].id],
        );

        const ack = await client.query(
          `INSERT INTO br03_custody_acknowledgements (company_id,job_id,assignment_id,unit_id,engineer_id,condition_note)
           VALUES ($1,$2,$3,$4,$5,$6) RETURNING *`,
          [actor.companyId, jobId, a.rows[0].id, job.unit_id, actor.id, dto.condition_note ?? null],
        );
        await client.query(`UPDATE service_jobs SET status='ACCEPTED' WHERE id=$1`, [jobId]);
        await this.audit(client, actor.companyId, actor.id, 'br03_custody_acknowledgements', ack.rows[0].id,
          'BR03_CUSTODY_ACKNOWLEDGED', null, ack.rows[0]);
        return ack.rows[0];
      });
    } catch (e) {
      if (e instanceof NotFoundException || e instanceof ForbiddenException || e instanceof BadRequestException) throw e;
      this.mapErr(e);
    }
  }

  // ---------------------------------------------------------------- inspection sessions

  async startSession(jobId: string, actor: Actor) {
    try {
      return await this.pg.tx(async (client) => {
        await this.loadJob(client, jobId, actor);
        const assignmentId = await this.currentAssignment(client, jobId, actor);

        const open = await client.query(
          `SELECT id FROM br03_inspection_sessions
            WHERE job_id=$1 AND completed_at IS NULL AND status IN ('ACTIVE','PAUSED')`, [jobId],
        );
        if (open.rows[0]) throw new BadRequestException('an inspection session is already open for this job');

        const session = await client.query(
          `INSERT INTO br03_inspection_sessions (company_id,job_id,assignment_id,engineer_id)
           VALUES ($1,$2,$3,$4) RETURNING *`,
          [actor.companyId, jobId, assignmentId, actor.id],
        );
        await client.query(
          `INSERT INTO br03_time_segments (session_id,segment_type,started_at,is_active_time)
           VALUES ($1,'ACTIVE',now(),true)`,
          [session.rows[0].id],
        );
        await client.query(`UPDATE service_jobs SET status='INSPECTION' WHERE id=$1 AND status<>'INSPECTION'`, [jobId]);
        await this.audit(client, actor.companyId, actor.id, 'br03_inspection_sessions', session.rows[0].id,
          'BR03_SESSION_STARTED', null, session.rows[0]);
        return session.rows[0];
      });
    } catch (e) {
      if (e instanceof NotFoundException || e instanceof ForbiddenException || e instanceof BadRequestException) throw e;
      this.mapErr(e);
    }
  }

  private async loadSession(client: PoolClient, sessionId: string, actor: Actor) {
    const r = await client.query<{ company_id: string; engineer_id: string; status: string }>(
      `SELECT company_id, engineer_id, status FROM br03_inspection_sessions WHERE id=$1 FOR UPDATE`, [sessionId],
    );
    if (!r.rows[0]) throw new NotFoundException('inspection session not found');
    if (r.rows[0].company_id !== actor.companyId) throw new ForbiddenException('session belongs to another company');
    if (r.rows[0].engineer_id !== actor.id) throw new ForbiddenException('session belongs to another engineer');
    return r.rows[0];
  }

  async pauseSession(sessionId: string, dto: PauseSessionDto, actor: Actor) {
    try {
      return await this.pg.tx(async (client) => {
        const s = await this.loadSession(client, sessionId, actor);
        if (s.status !== 'ACTIVE') throw new BadRequestException('session is not active');

        await client.query(
          `UPDATE br03_time_segments SET ended_at=now() WHERE session_id=$1 AND ended_at IS NULL`, [sessionId],
        );
        await client.query(
          `INSERT INTO br03_time_segments (session_id,segment_type,started_at,pause_reason,pause_category,is_active_time)
           VALUES ($1,'PAUSED',now(),$2,$3,false)`,
          [sessionId, dto.pause_reason, dto.pause_category ?? null],
        );
        const updated = await client.query(
          `UPDATE br03_inspection_sessions SET status='PAUSED' WHERE id=$1 RETURNING *`, [sessionId],
        );
        await this.audit(client, actor.companyId, actor.id, 'br03_inspection_sessions', sessionId,
          'BR03_SESSION_PAUSED', s, updated.rows[0]);
        return updated.rows[0];
      });
    } catch (e) {
      if (e instanceof NotFoundException || e instanceof ForbiddenException || e instanceof BadRequestException) throw e;
      this.mapErr(e);
    }
  }

  async resumeSession(sessionId: string, actor: Actor) {
    try {
      return await this.pg.tx(async (client) => {
        const s = await this.loadSession(client, sessionId, actor);
        if (s.status !== 'PAUSED') throw new BadRequestException('session is not paused');

        await client.query(
          `UPDATE br03_time_segments SET ended_at=now() WHERE session_id=$1 AND ended_at IS NULL`, [sessionId],
        );
        await client.query(
          `INSERT INTO br03_time_segments (session_id,segment_type,started_at,is_active_time)
           VALUES ($1,'ACTIVE',now(),true)`,
          [sessionId],
        );
        const updated = await client.query(
          `UPDATE br03_inspection_sessions SET status='ACTIVE' WHERE id=$1 RETURNING *`, [sessionId],
        );
        await this.audit(client, actor.companyId, actor.id, 'br03_inspection_sessions', sessionId,
          'BR03_SESSION_RESUMED', s, updated.rows[0]);
        return updated.rows[0];
      });
    } catch (e) {
      if (e instanceof NotFoundException || e instanceof ForbiddenException || e instanceof BadRequestException) throw e;
      this.mapErr(e);
    }
  }

  async stopSession(sessionId: string, actor: Actor) {
    try {
      return await this.pg.tx(async (client) => {
        const s = await this.loadSession(client, sessionId, actor);
        if (!['ACTIVE', 'PAUSED'].includes(s.status)) throw new BadRequestException('session is already closed');

        await client.query(
          `UPDATE br03_time_segments SET ended_at=now() WHERE session_id=$1 AND ended_at IS NULL`, [sessionId],
        );
        const updated = await client.query(
          `UPDATE br03_inspection_sessions SET status='COMPLETED', completed_at=now() WHERE id=$1 RETURNING *`,
          [sessionId],
        );
        await this.audit(client, actor.companyId, actor.id, 'br03_inspection_sessions', sessionId,
          'BR03_SESSION_STOPPED', s, updated.rows[0]);
        return updated.rows[0];
      });
    } catch (e) {
      if (e instanceof NotFoundException || e instanceof ForbiddenException || e instanceof BadRequestException) throw e;
      this.mapErr(e);
    }
  }

  async getSessions(jobId: string, actor: Actor) {
    const job = await this.pg.query<{ company_id: string }>(`SELECT company_id FROM service_jobs WHERE id=$1`, [jobId]);
    if (!job.rows[0]) throw new NotFoundException('job not found');
    if (job.rows[0].company_id !== actor.companyId) throw new ForbiddenException('job belongs to another company');
    const sessions = await this.pg.query(
      `SELECT * FROM br03_inspection_sessions WHERE job_id=$1 ORDER BY started_at`, [jobId],
    );
    const totals = await this.pg.query(
      `SELECT * FROM br03_v_engineer_time_totals WHERE job_id=$1`, [jobId],
    );
    return { sessions: sessions.rows, time_totals: totals.rows };
  }

  // ---------------------------------------------------------------- inspection reports

  async getOrCreateReport(jobId: string, actor: Actor) {
    try {
      return await this.pg.tx(async (client) => {
        await this.loadJob(client, jobId, actor);
        const existing = await client.query(`SELECT * FROM br03_inspection_reports WHERE job_id=$1`, [jobId]);
        if (existing.rows[0]) return existing.rows[0];

        const r = await client.query(
          `INSERT INTO br03_inspection_reports (company_id,job_id,engineer_id) VALUES ($1,$2,$3) RETURNING *`,
          [actor.companyId, jobId, actor.id],
        );
        await this.audit(client, actor.companyId, actor.id, 'br03_inspection_reports', r.rows[0].id,
          'BR03_INSPECTION_REPORT_CREATED', null, r.rows[0]);
        return r.rows[0];
      });
    } catch (e) {
      if (e instanceof NotFoundException || e instanceof ForbiddenException) throw e;
      this.mapErr(e);
    }
  }

  async getReportByJob(jobId: string, actor: Actor) {
    const job = await this.pg.query<{ company_id: string }>(`SELECT company_id FROM service_jobs WHERE id=$1`, [jobId]);
    if (!job.rows[0]) throw new NotFoundException('job not found');
    if (job.rows[0].company_id !== actor.companyId) throw new ForbiddenException('job belongs to another company');
    const report = await this.pg.query(`SELECT * FROM br03_inspection_reports WHERE job_id=$1`, [jobId]);
    if (!report.rows[0]) throw new NotFoundException('inspection report not found for this job');
    const versions = await this.pg.query(
      `SELECT * FROM br03_inspection_report_versions WHERE report_id=$1 ORDER BY version_no`, [report.rows[0].id],
    );
    // G13: Purchase's decisions (a RETURN always carries its comment) so the engineer sees why.
    const reviews = await this.pg.query(
      `SELECT r.* FROM br03_inspection_reviews r
         JOIN br03_inspection_report_versions v ON v.id = r.version_id
        WHERE v.report_id=$1 ORDER BY r.reviewed_at, r.id`, [report.rows[0].id],
    );
    return { ...report.rows[0], versions: versions.rows, reviews: reviews.rows };
  }

  /** G9: every media row on a report (any version, newest last). Read-only; company-scoped. */
  async listReportMedia(reportId: string, actor: Actor) {
    const report = await this.pg.query<{ company_id: string }>(
      `SELECT company_id FROM br03_inspection_reports WHERE id=$1`, [reportId],
    );
    if (!report.rows[0]) throw new NotFoundException('inspection report not found');
    if (report.rows[0].company_id !== actor.companyId) throw new ForbiddenException('report belongs to another company');
    const r = await this.pg.query(
      `SELECT * FROM br03_inspection_media WHERE report_id=$1 ORDER BY uploaded_at, id`, [reportId],
    );
    return r.rows;
  }

  // ---------------------------------------------------------------- job photos (046)

  /** Engineer custody / repair photo (optional evidence). The DB guard enforces custody holder, job open, own-company upload. */
  async addJobPhoto(jobId: string, dto: AddJobPhotoDto, actor: Actor) {
    try {
      return await this.pg.tx(async (client) => {
        await this.loadJob(client, jobId, actor);
        const r = await client.query(
          `INSERT INTO job_photos(company_id, job_id, stage, media_type, file_uri, file_name, uploaded_by_id)
           VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
          [actor.companyId, jobId, dto.stage, dto.media_type ?? 'PHOTO', dto.file_uri.trim(), dto.file_name.trim(), actor.id],
        );
        await this.audit(client, actor.companyId, actor.id, 'job_photos', r.rows[0].id, 'JOB_PHOTO_ADDED', null, r.rows[0]);
        return r.rows[0];
      });
    } catch (e) {
      if (e instanceof NotFoundException || e instanceof ForbiddenException) throw e;
      this.mapErr(e);
    }
  }

  /**
   * Every photo recorded on a job, oldest first in each group: the unit photos taken at verification (equipment_photos),
   * custody and repair photos (job_photos) and the inspection report media (all versions). Any role in the job's company,
   * the same access as the inspection report media read. `viewable` = the file is a server upload (GET it with the bearer
   * token); false for references that were never uploaded (e.g. the pre-12 Dec "pending-upload://" device placeholders).
   */
  async jobPhotos(jobId: string, actor: Actor) {
    const j = await this.pg.query<{ company_id: string; unit_id: string }>(
      `SELECT company_id, unit_id FROM service_jobs WHERE id=$1`, [jobId]);
    if (!j.rows[0]) throw new NotFoundException('Job not found.');
    if (j.rows[0].company_id !== actor.companyId) throw new ForbiddenException('This job belongs to another company.');
    const r = await this.pg.query(
      `WITH p AS (
         SELECT 'UNIT' AS stage, ep.id, ep.file_uri, ep.file_name, COALESCE(ep.mime_type LIKE 'video/%', false) AS is_video,
                ep.uploaded_by_id, ep.uploaded_at, NULL::uuid AS inspection_version_id, NULL::uuid AS external_engineer_id
           FROM equipment_photos ep WHERE ep.unit_id = $2
         UNION ALL
         SELECT jp.stage, jp.id, jp.file_uri, jp.file_name, jp.media_type = 'VIDEO', jp.uploaded_by_id, jp.uploaded_at, NULL, NULL
           FROM job_photos jp WHERE jp.job_id = $1
         UNION ALL
         SELECT 'INSPECTION', m.id, m.file_uri, m.file_name, m.media_type = 'VIDEO', m.uploaded_by_id, m.uploaded_at, m.version_id, NULL
           FROM br03_inspection_media m WHERE m.job_id = $1
         UNION ALL
         -- 062: photos Purchase entered for the external engineer (uploaded_by = the Purchase user who typed it)
         SELECT 'EXTERNAL', w.id, w.file_uri, w.file_name, w.media_type = 'VIDEO', w.recorded_by_id, w.recorded_at, NULL,
                w.external_engineer_id
           FROM br02_external_work_entries w WHERE w.job_id = $1 AND w.entry_kind = 'PHOTO')
       SELECT p.stage, p.id, p.file_uri, p.file_name, CASE WHEN p.is_video THEN 'VIDEO' ELSE 'PHOTO' END AS media_type,
              p.uploaded_by_id, e.full_name AS uploaded_by_name, p.uploaded_at, p.inspection_version_id,
              xe.full_name AS external_engineer_name,
              (p.file_uri ~ '^/api/uploads/[0-9a-f-]{36}$') AS viewable
         FROM p LEFT JOIN employees e ON e.id = p.uploaded_by_id
         LEFT JOIN br02_external_engineers xe ON xe.id = p.external_engineer_id
        ORDER BY array_position(ARRAY['UNIT','CUSTODY','INSPECTION','EXTERNAL','REPAIR'], p.stage), p.uploaded_at, p.id`,
      [jobId, j.rows[0].unit_id]);
    // viewable also needs the bytes to still exist (pre-046 uploads lost with a redeploy answer 404)
    const idOf = (uri: string) => uri.slice('/api/uploads/'.length);
    const stored = await storedUploadIds(this.pg, r.rows.filter((p) => p.viewable).map((p) => idOf(p.file_uri)));
    return r.rows.map(({ external_engineer_id: _x, ...p }) => ({ ...p, viewable: p.viewable && stored.has(idOf(p.file_uri)) }));
  }

  private async loadReport(client: PoolClient, reportId: string, actor: Actor) {
    const r = await client.query(`SELECT * FROM br03_inspection_reports WHERE id=$1 FOR UPDATE`, [reportId]);
    if (!r.rows[0]) throw new NotFoundException('inspection report not found');
    if (r.rows[0].company_id !== actor.companyId) throw new ForbiddenException('report belongs to another company');
    return r.rows[0];
  }

  async addMedia(reportId: string, dto: AddInspectionMediaDto, actor: Actor) {
    const report = await this.pg.query(`SELECT company_id, job_id FROM br03_inspection_reports WHERE id=$1`, [reportId]);
    if (!report.rows[0]) throw new NotFoundException('inspection report not found');
    if (report.rows[0].company_id !== actor.companyId) throw new ForbiddenException('report belongs to another company');

    const r = await this.pg.query(
      `INSERT INTO br03_inspection_media (report_id,version_id,job_id,media_type,file_uri,file_name,uploaded_by_id,customer_visible)
       VALUES ($1,NULL,$2,$3,$4,$5,$6,COALESCE($7,false)) RETURNING *`,
      [reportId, report.rows[0].job_id, dto.media_type, dto.file_uri, dto.file_name, actor.id, dto.customer_visible ?? null],
    );
    return r.rows[0];
  }

  async submitInspectionVersion(reportId: string, dto: SubmitInspectionVersionDto, actor: Actor) {
    try {
      return await this.pg.tx(async (client) => {
        const report = await this.loadReport(client, reportId, actor);
        const assignmentId = await this.currentAssignment(client, report.job_id, actor);
        // E1 (client feedback, 14 Dec 2026): the report opens only once the engineer has started the inspection timer
        // on their current assignment (any session state: running, paused or stopped).
        const started = await client.query(
          `SELECT 1 FROM br03_inspection_sessions WHERE job_id=$1 AND assignment_id=$2 LIMIT 1`, [report.job_id, assignmentId]);
        if (!started.rows[0]) {
          throw new BadRequestException('Start the inspection timer before submitting the inspection report.');
        }

        const versionNo = report.status === 'DRAFT' ? 0 : report.current_version_no + 1;
        if (versionNo > 0 && !blankToNull(dto.amendment_reason)) {
          throw new BadRequestException('Amendment reason is required when submitting a new version: say what changed.');
        }

        const v = await client.query(
          `INSERT INTO br03_inspection_report_versions
             (report_id,version_no,assignment_id,engineer_id,inspection_description,outcome,amendment_reason)
           VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
          [reportId, versionNo, assignmentId, actor.id, dto.inspection_description, dto.outcome,
            dto.amendment_reason ?? null],
        );
        const updated = await client.query(
          `UPDATE br03_inspection_reports
              SET current_version_no=$2, status='SUBMITTED', updated_at=now()
            WHERE id=$1 RETURNING *`,
          [reportId, versionNo],
        );
        await this.audit(client, actor.companyId, actor.id, 'br03_inspection_report_versions', v.rows[0].id,
          'BR03_INSPECTION_VERSION_SUBMITTED', null, v.rows[0]);
        return { report: updated.rows[0], version: v.rows[0] };
      });
    } catch (e) {
      if (e instanceof NotFoundException || e instanceof ForbiddenException || e instanceof BadRequestException) throw e;
      this.mapErr(e);
    }
  }

  async reviewInspection(reportId: string, dto: ReviewInspectionDto, actor: Actor) {
    try {
      return await this.pg.tx(async (client) => {
        const report = await this.loadReport(client, reportId, actor);
        if (report.status !== 'SUBMITTED') throw new BadRequestException('report has no pending submission to review');

        const version = await client.query(
          `SELECT * FROM br03_inspection_report_versions WHERE report_id=$1 AND version_no=$2 FOR UPDATE`,
          [reportId, report.current_version_no],
        );
        if (!version.rows[0]) throw new NotFoundException('current inspection version not found');

        const newVersionStatus = dto.decision === 'ACCEPT' ? 'ACCEPTED' : 'RETURNED';
        const updatedVersion = await client.query(
          `UPDATE br03_inspection_report_versions SET version_status=$2 WHERE id=$1 RETURNING *`,
          [version.rows[0].id, newVersionStatus],
        );
        await client.query(
          `INSERT INTO br03_inspection_reviews (version_id,reviewer_id,review_decision,review_comment)
           VALUES ($1,$2,$3,$4)`,
          [version.rows[0].id, actor.id, dto.decision, dto.comment ?? null],
        );
        const updatedReport = await client.query(
          `UPDATE br03_inspection_reports
              SET status=$2::varchar, latest_outcome=CASE WHEN $2::varchar='ACCEPTED' THEN $3 ELSE latest_outcome END, updated_at=now()
            WHERE id=$1 RETURNING *`,
          [reportId, newVersionStatus, version.rows[0].outcome],
        );
        await this.audit(client, actor.companyId, actor.id, 'br03_inspection_report_versions', version.rows[0].id,
          dto.decision === 'ACCEPT' ? 'BR03_INSPECTION_ACCEPTED' : 'BR03_INSPECTION_RETURNED',
          version.rows[0], updatedVersion.rows[0]);
        return { report: updatedReport.rows[0], version: updatedVersion.rows[0] };
      });
    } catch (e) {
      if (e instanceof NotFoundException || e instanceof ForbiddenException || e instanceof BadRequestException) throw e;
      this.mapErr(e);
    }
  }

  // ---------------------------------------------------------------- material requests

  async createMaterialRequest(jobId: string, dto: CreateMaterialRequestDto, actor: Actor) {
    try {
      return await this.pg.tx(async (client) => {
        await this.loadJob(client, jobId, actor);

        const acceptedVersion = await client.query(
          `SELECT v.id FROM br03_inspection_report_versions v
             JOIN br03_inspection_reports r ON r.id=v.report_id
            WHERE r.job_id=$1 AND v.version_status='ACCEPTED'
            ORDER BY v.version_no DESC LIMIT 1`,
          [jobId],
        );
        if (!acceptedVersion.rows[0]) {
          throw new BadRequestException('no Purchase-accepted inspection version exists for this job');
        }

        const num = await client.query<{ br03_next_request_number: string }>(
          `SELECT br03_next_request_number($1) AS br03_next_request_number`, [actor.companyId],
        );

        const r = await client.query(
          `INSERT INTO br03_material_requests
             (company_id,job_id,inspection_version_id,responsible_engineer_id,request_number,priority,
              required_by_date,required_by_reason)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`,
          [actor.companyId, jobId, acceptedVersion.rows[0].id, actor.id, num.rows[0].br03_next_request_number,
            dto.priority, blankToNull(dto.required_by_date), blankToNull(dto.required_by_reason)],
        );
        await this.audit(client, actor.companyId, actor.id, 'br03_material_requests', r.rows[0].id,
          'BR03_MATERIAL_REQUEST_CREATED', null, r.rows[0]);
        return r.rows[0];
      });
    } catch (e) {
      if (e instanceof NotFoundException || e instanceof ForbiddenException || e instanceof BadRequestException) throw e;
      this.mapErr(e);
    }
  }

  private async loadRequest(client: PoolClient, requestId: string, actor: Actor) {
    const r = await client.query(`SELECT * FROM br03_material_requests WHERE id=$1 FOR UPDATE`, [requestId]);
    if (!r.rows[0]) throw new NotFoundException('material request not found');
    if (r.rows[0].company_id !== actor.companyId) throw new ForbiddenException('request belongs to another company');
    return r.rows[0];
  }

  async addLine(requestId: string, dto: AddMaterialLineDto, actor: Actor) {
    const req = await this.pg.query(`SELECT company_id FROM br03_material_requests WHERE id=$1`, [requestId]);
    if (!req.rows[0]) throw new NotFoundException('material request not found');
    if (req.rows[0].company_id !== actor.companyId) throw new ForbiddenException('request belongs to another company');

    const item = await this.pg.query<{ uom: string }>(
      `SELECT uom FROM br03_item_catalog_bridge WHERE id=$1`, [dto.item_bridge_id],
    );
    if (!item.rows[0]) throw new BadRequestException('item not found in catalog bridge');

    try {
      const r = await this.pg.query(
        `INSERT INTO br03_material_request_lines
           (request_id,item_bridge_id,quantity,uom_snapshot,preferred_manufacturer,preferred_part_number,
            preference_reason,technical_note)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`,
        [requestId, dto.item_bridge_id, dto.quantity, item.rows[0].uom, blankToNull(dto.preferred_manufacturer),
          blankToNull(dto.preferred_part_number), blankToNull(dto.preference_reason), dto.technical_note ?? null],
      );
      return r.rows[0];
    } catch (e) {
      this.mapErr(e);
    }
  }

  async submitMaterialRequest(requestId: string, actor: Actor) {
    try {
      return await this.pg.tx(async (client) => {
        const req = await this.loadRequest(client, requestId, actor);
        if (req.status !== 'DRAFT') throw new BadRequestException('only a DRAFT material request can be submitted');

        const lines = await client.query(
          `SELECT * FROM br03_material_request_lines WHERE request_id=$1 ORDER BY created_at`, [requestId],
        );
        if (lines.rows.length === 0) throw new BadRequestException('add at least one line before submitting');

        const versionNo = req.current_version_no + 1;
        await client.query(
          `INSERT INTO br03_material_request_versions (request_id,version_no,change_action,changed_by_id,lines_snapshot)
           VALUES ($1,$2,'SUBMIT',$3,$4)`,
          [requestId, versionNo, actor.id, JSON.stringify(lines.rows)],
        );
        const updated = await client.query(
          `UPDATE br03_material_requests
              SET status='SUBMITTED', submitted_at=now(), current_version_no=$2,
                  self_edit_deadline_at=br03_self_edit_deadline(company_id, now())
            WHERE id=$1 RETURNING *`,
          [requestId, versionNo],
        );
        await this.audit(client, actor.companyId, actor.id, 'br03_material_requests', requestId,
          'BR03_MATERIAL_REQUEST_SUBMITTED', req, updated.rows[0]);
        return updated.rows[0];
      });
    } catch (e) {
      if (e instanceof NotFoundException || e instanceof ForbiddenException || e instanceof BadRequestException) throw e;
      this.mapErr(e);
    }
  }

  async startProcessing(requestId: string, actor: Actor) {
    try {
      return await this.pg.tx(async (client) => {
        const req = await this.loadRequest(client, requestId, actor);
        if (req.status !== 'SUBMITTED') throw new BadRequestException('only a SUBMITTED material request can start processing');

        const updated = await client.query(
          `UPDATE br03_material_requests
              SET status='PROCESSING', purchase_processing_started_at=now(), purchase_started_by_id=$2
            WHERE id=$1 RETURNING *`,
          [requestId, actor.id],
        );
        await this.audit(client, actor.companyId, actor.id, 'br03_material_requests', requestId,
          'BR03_MATERIAL_REQUEST_PROCESSING_STARTED', req, updated.rows[0]);
        return updated.rows[0];
      });
    } catch (e) {
      if (e instanceof NotFoundException || e instanceof ForbiddenException || e instanceof BadRequestException) throw e;
      this.mapErr(e);
    }
  }

  async getMaterialRequest(id: string, actor: Actor) {
    const r = await this.pg.query(`SELECT * FROM br03_material_requests WHERE id=$1`, [id]);
    if (!r.rows[0]) throw new NotFoundException('material request not found');
    if (r.rows[0].company_id !== actor.companyId) throw new ForbiddenException('request belongs to another company');
    const lines = await this.pg.query(`SELECT * FROM br03_material_request_lines WHERE request_id=$1`, [id]);
    const changeRequests = await this.pg.query(
      `SELECT * FROM br03_material_change_requests WHERE material_request_id=$1 ORDER BY id`, [id],
    );
    return { ...r.rows[0], lines: lines.rows, change_requests: changeRequests.rows };
  }

  /**
   * GET /jobs/:id/material-requests -- every material request of one job (newest first) with lines, change
   * requests, the lines' catalogue names and their live fulfilment. Read-only, one query per relation (no N+1).
   * Fulfilment traces MR line -> br05_stock_recheck_lines -> COMMITTED br05_material_reservations ->
   * br07_material_issues; allocatable_now is the ledger's fdn_allocatable(company, item), the read BR-04/BR-05 use.
   */
  async getJobMaterialRequests(jobId: string, actor: Actor) {
    const job = await this.pg.query<{ company_id: string }>(`SELECT company_id FROM service_jobs WHERE id=$1`, [jobId]);
    if (!job.rows[0]) throw new NotFoundException('job not found');
    if (job.rows[0].company_id !== actor.companyId) throw new ForbiddenException('job belongs to another company');

    const reqs = await this.pg.query(
      `SELECT * FROM br03_material_requests WHERE job_id=$1 AND company_id=$2 ORDER BY created_at DESC`,
      [jobId, actor.companyId],
    );
    if (reqs.rows.length === 0) return [];
    const ids = reqs.rows.map((x) => x.id);

    const [lines, crs] = await Promise.all([
      this.pg.query(
        `SELECT l.*, b.item_code, b.item_name,
                fdn_allocatable($2, b.br01_item_id) AS allocatable_now,
                COALESCE(f.reserved_quantity, 0)  AS reserved_quantity,
                COALESCE(f.issued_quantity, 0)    AS issued_quantity,
                COALESCE(f.consumed_quantity, 0)  AS consumed_quantity,
                COALESCE(f.returned_quantity, 0)  AS returned_quantity
           FROM br03_material_request_lines l
           LEFT JOIN br03_item_catalog_bridge b ON b.id = l.item_bridge_id
           LEFT JOIN LATERAL (
             SELECT SUM(res.reserved_quantity)    AS reserved_quantity,
                    SUM(iss.issued_quantity)      AS issued_quantity,
                    SUM(iss.consumed_quantity)    AS consumed_quantity,
                    SUM(iss.returned_quantity)    AS returned_quantity
               FROM br05_stock_recheck_lines rl
               JOIN br05_material_reservations res
                 ON res.stock_recheck_line_id = rl.id AND res.reservation_status = 'COMMITTED'
               LEFT JOIN br07_material_issues iss ON iss.br05_material_reservation_id = res.id
              WHERE rl.material_request_line_id = l.id
           ) f ON true
          WHERE l.request_id = ANY($1::uuid[])
          ORDER BY l.created_at`,
        [ids, actor.companyId],
      ),
      this.pg.query(
        `SELECT * FROM br03_material_change_requests WHERE material_request_id = ANY($1::uuid[]) ORDER BY id`, [ids],
      ),
    ]);

    return reqs.rows.map((req) => ({
      ...req,
      lines: lines.rows
        .filter((l) => l.request_id === req.id)
        .map(({ allocatable_now, reserved_quantity, issued_quantity, consumed_quantity, returned_quantity, ...l }) => ({
          ...l,
          fulfilment: {
            allocatable_now: Number(allocatable_now ?? 0),
            reserved_quantity: Number(reserved_quantity),
            issued_quantity: Number(issued_quantity),
            consumed_quantity: Number(consumed_quantity),
            returned_quantity: Number(returned_quantity),
          },
        })),
      change_requests: crs.rows.filter((c) => c.material_request_id === req.id),
    }));
  }

  /**
   * G10: catalogue-bridge rows usable on a material line -- exactly the rows br03_guard_material_line
   * accepts (bridge approval_status='APPROVED' AND is_active), joined to the BR-01 Item Master they cache.
   * Read-only. The bridge is global (no company column); the request id scopes the caller's company.
   */
  async catalogue(requestId: string, actor: Actor, search?: string, limit = 50) {
    const req = await this.pg.query<{ company_id: string }>(
      `SELECT company_id FROM br03_material_requests WHERE id=$1`, [requestId],
    );
    if (!req.rows[0]) throw new NotFoundException('material request not found');
    if (req.rows[0].company_id !== actor.companyId) throw new ForbiddenException('request belongs to another company');

    const term = search?.trim() ? `%${search.trim().replace(/[\\%_]/g, (ch) => `\\${ch}`)}%` : null;
    const r = await this.pg.query(
      `SELECT b.id AS item_bridge_id, b.br01_item_id, b.item_code, b.item_name, b.uom,
              b.allows_fraction, b.qty_precision,
              m.item_code AS master_item_code, m.standard_name AS master_standard_name, m.status AS master_status
         FROM br03_item_catalog_bridge b
         LEFT JOIN fdn_item_master m ON m.id = b.br01_item_id
        WHERE b.approval_status = 'APPROVED' AND b.is_active
          AND ($1::text IS NULL
               OR b.item_code ILIKE $1 OR b.item_name ILIKE $1
               OR m.item_code ILIKE $1 OR m.standard_name ILIKE $1)
        ORDER BY b.item_code
        LIMIT $2`,
      [term, limit],
    );
    return r.rows;
  }

  async listMaterialRequests(actor: Actor, status?: string) {
    // ENGINEER sees only MRs they are responsible for, or on jobs currently assigned to them (job_assignments.is_current,
    // the same rule as GET /my-jobs) -- so a job reassigned to them still shows its earlier MRs. Others: the company.
    const engineerScope = actor.role === 'ENGINEER'
      ? ` AND (m.responsible_engineer_id = $3 OR EXISTS (SELECT 1 FROM job_assignments a
                 WHERE a.job_id = m.job_id AND a.engineer_id = $3 AND a.is_current))`
      : '';
    const r = await this.pg.query(
      `SELECT m.* FROM br03_material_requests m
        WHERE m.company_id = $1 AND ($2::text IS NULL OR m.status = $2)${engineerScope}
        ORDER BY m.created_at DESC`,
      actor.role === 'ENGINEER' ? [actor.companyId, status ?? null, actor.id] : [actor.companyId, status ?? null],
    );
    return r.rows;
  }

  // ---------------------------------------------------------------- change requests

  async createChangeRequest(requestId: string, dto: CreateChangeRequestDto, actor: Actor) {
    try {
      return await this.pg.tx(async (client) => {
        const req = await this.loadRequest(client, requestId, actor);

        const editable = await client.query<{ br03_can_engineer_edit: boolean }>(
          `SELECT br03_can_engineer_edit($1) AS br03_can_engineer_edit`, [requestId],
        );
        if (editable.rows[0].br03_can_engineer_edit) {
          throw new BadRequestException('request is still directly editable; use the lines endpoint instead');
        }
        if (!['SUBMITTED', 'PROCESSING'].includes(req.status)) {
          throw new BadRequestException(`cannot raise a change request against a ${req.status} material request`);
        }

        const r = await client.query(
          `INSERT INTO br03_material_change_requests (material_request_id,requested_by_id,change_reason,proposed_change)
           VALUES ($1,$2,$3,$4) RETURNING *`,
          [requestId, actor.id, dto.change_reason, JSON.stringify(dto.proposed_change)],
        );
        await client.query(`UPDATE br03_material_requests SET status='CHANGE_REQUESTED' WHERE id=$1`, [requestId]);
        await this.audit(client, actor.companyId, actor.id, 'br03_material_change_requests', r.rows[0].id,
          'BR03_CHANGE_REQUEST_CREATED', null, r.rows[0]);
        return r.rows[0];
      });
    } catch (e) {
      if (e instanceof NotFoundException || e instanceof ForbiddenException || e instanceof BadRequestException) throw e;
      this.mapErr(e);
    }
  }

  async reviewChangeRequest(requestId: string, crId: string, dto: ReviewChangeRequestDto, actor: Actor) {
    try {
      return await this.pg.tx(async (client) => {
        const req = await this.loadRequest(client, requestId, actor);

        const cr = await client.query(
          `SELECT * FROM br03_material_change_requests WHERE id=$1 AND material_request_id=$2 FOR UPDATE`,
          [crId, requestId],
        );
        if (!cr.rows[0]) throw new NotFoundException('change request not found');
        if (cr.rows[0].review_status !== 'PENDING') throw new BadRequestException('change request already reviewed');

        const updatedCr = await client.query(
          `UPDATE br03_material_change_requests
              SET review_status=$2, reviewed_by_id=$3, reviewed_at=now(), review_comment=$4
            WHERE id=$1 RETURNING *`,
          [crId, dto.decision, actor.id, dto.comment ?? null],
        );
        // Restores the request to Purchase's working queue; applying the proposed
        // line changes themselves is a separate, unbuilt step (see note below).
        await client.query(
          `UPDATE br03_material_requests SET status='PROCESSING' WHERE id=$1 AND status='CHANGE_REQUESTED'`,
          [requestId],
        );
        await this.audit(client, actor.companyId, actor.id, 'br03_material_change_requests', crId,
          'BR03_CHANGE_REQUEST_REVIEWED', cr.rows[0], updatedCr.rows[0]);
        return updatedCr.rows[0];
      });
    } catch (e) {
      if (e instanceof NotFoundException || e instanceof ForbiddenException || e instanceof BadRequestException) throw e;
      this.mapErr(e);
    }
  }
}
