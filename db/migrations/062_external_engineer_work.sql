-- 062: External engineer work entered by Purchase (client feedback, 31 Dec 2026).
--
-- External engineers (053, br02_external_engineers) have NO login. Purchase talks to them and enters their work on the job
-- on their behalf: inspection findings, material needs, the repair result and photos. Each entry is attributed to the
-- send-out's named external engineer (br02_job_outsourcings.external_engineer_id) and records the Purchase user who typed it.
--
-- Why a new table and not the BR-03 / BR-07 tables: those are owned by the job's current accepted INTERNAL engineer (DB
-- triggers br03_is_current_accepted_engineer, CHECK result_recorded_by_id = engineer_id) and are refused while the job is
-- OUTSOURCED (br02_job_work_blocker). Internal engineers' rows and rules are untouched.
--
-- Rules (guard trigger):
--   * PURCHASE only (br08_has_role); append-only (a correction = a new entry).
--   * The send-out must belong to the company + job, name an external engineer, and not be CANCELLED; the job must not be
--     CLOSED / CANCELLED. external_engineer_id must equal the send-out's engineer (never caller-chosen attribution).
--   * Shape per kind: INSPECTION = findings + BR-03 outcome; MATERIAL_NEED = part description + qty + UoM (+ optional
--     Item Master item); REPAIR_RESULT = work performed (+ root cause, parts replaced); PHOTO = a same-company upload.
-- Additive only.

CREATE TABLE br02_external_work_entries (
  id                     uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id             uuid NOT NULL REFERENCES legal_entities(id),
  outsourcing_id         uuid NOT NULL,
  job_id                 uuid NOT NULL,
  external_engineer_id   uuid NOT NULL,
  entry_kind             varchar(16) NOT NULL CHECK (entry_kind IN ('INSPECTION','MATERIAL_NEED','REPAIR_RESULT','PHOTO')),
  description            text,
  inspection_outcome     varchar(32) CHECK (inspection_outcome IS NULL OR inspection_outcome IN
                           ('REPAIR_REQUIRED','NO_FAULT_FOUND','NOT_REPAIRABLE','EXTERNAL_REPAIR_REQUIRED','FURTHER_INSPECTION_REQUIRED')),
  root_cause             text,
  parts_replaced_summary text,
  item_id                uuid REFERENCES fdn_item_master(id),
  quantity               numeric(16,4) CHECK (quantity IS NULL OR quantity > 0),
  uom                    varchar(18),
  file_uri               text,
  file_name              varchar(255),
  media_type             varchar(8) CHECK (media_type IS NULL OR media_type IN ('PHOTO','VIDEO')),
  recorded_by_id         uuid NOT NULL,
  recorded_at            timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (company_id, outsourcing_id) REFERENCES br02_job_outsourcings(company_id, id),
  FOREIGN KEY (company_id, job_id) REFERENCES service_jobs(company_id, id),
  FOREIGN KEY (company_id, external_engineer_id) REFERENCES br02_external_engineers(company_id, id),
  FOREIGN KEY (company_id, recorded_by_id) REFERENCES employees(company_id, id),
  CONSTRAINT br02_external_work_shape CHECK (
    CASE entry_kind
      WHEN 'INSPECTION'    THEN NULLIF(btrim(description), '') IS NOT NULL AND inspection_outcome IS NOT NULL
      WHEN 'MATERIAL_NEED' THEN NULLIF(btrim(description), '') IS NOT NULL AND quantity IS NOT NULL
                                AND NULLIF(btrim(uom), '') IS NOT NULL
      WHEN 'REPAIR_RESULT' THEN NULLIF(btrim(description), '') IS NOT NULL
      WHEN 'PHOTO'         THEN file_uri IS NOT NULL AND NULLIF(btrim(file_name), '') IS NOT NULL AND media_type IS NOT NULL
    END)
);
CREATE INDEX br02_external_work_outsourcing_idx ON br02_external_work_entries (outsourcing_id, recorded_at);
CREATE INDEX br02_external_work_job_idx ON br02_external_work_entries (job_id, recorded_at);
CREATE INDEX br02_external_work_engineer_idx ON br02_external_work_entries (external_engineer_id, recorded_at);

CREATE OR REPLACE FUNCTION br02_guard_external_work()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE o br02_job_outsourcings%ROWTYPE; st text;
BEGIN
  IF TG_OP <> 'INSERT' THEN
    RAISE EXCEPTION 'External engineer work entries cannot be changed or removed: add a new entry instead.';
  END IF;
  IF NOT br08_has_role(NEW.company_id, NEW.recorded_by_id, 'PURCHASE') THEN
    RAISE EXCEPTION 'Only Purchase can record an external engineer''s work.';
  END IF;
  SELECT * INTO o FROM br02_job_outsourcings WHERE id = NEW.outsourcing_id AND company_id = NEW.company_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'Send-out not found.'; END IF;
  IF o.job_id <> NEW.job_id THEN RAISE EXCEPTION 'This send-out belongs to another job.'; END IF;
  IF o.external_engineer_id IS NULL THEN
    RAISE EXCEPTION 'This send-out has no named external engineer, so there is no one to record work for.';
  END IF;
  IF NEW.external_engineer_id IS DISTINCT FROM o.external_engineer_id THEN
    RAISE EXCEPTION 'The work must be recorded for the external engineer named on the send-out.';
  END IF;
  IF o.status = 'CANCELLED' THEN RAISE EXCEPTION 'This send-out was cancelled, so no work can be recorded on it.'; END IF;
  SELECT status INTO st FROM service_jobs WHERE id = NEW.job_id AND company_id = NEW.company_id;
  IF st IN ('CLOSED','CANCELLED') THEN
    RAISE EXCEPTION 'This job is %, so no work can be recorded on it.', lower(st);
  END IF;
  IF NEW.entry_kind = 'PHOTO' AND (
       NEW.file_uri !~ '^/api/uploads/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
       OR NOT EXISTS (SELECT 1 FROM file_uploads f
                       WHERE f.id = substring(NEW.file_uri FROM 14)::uuid AND f.company_id = NEW.company_id)) THEN
    RAISE EXCEPTION 'Upload the photo first: the file must be one uploaded to this company.';
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER trg_br02_guard_external_work
  BEFORE INSERT OR UPDATE OR DELETE ON br02_external_work_entries
  FOR EACH ROW EXECUTE FUNCTION br02_guard_external_work();
