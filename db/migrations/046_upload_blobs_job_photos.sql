-- 046_upload_blobs_job_photos.sql  (12 Dec 2026)
--
-- 1. Uploaded file bytes are kept in Postgres (file_upload_blobs).
--    Until now POST /uploads wrote the bytes only to the API host's disk (UPLOAD_DIR). The live API runs on Railway with no
--    volume, so every redeploy wiped them: 13 of the 15 BLR uploads on 12 Dec answered GET /uploads/:id with 404 "file is
--    missing from storage" while their file_uploads rows (and every record pointing at them) were still there. From now on
--    the bytes are written here in the same transaction as the metadata row; the disk copy is only a fallback for files
--    uploaded before 046 (and for anything scripts/backfill-upload-blobs.js copies in).
--    Technical storage change; no business rule. Append-only, like file_uploads.
--
-- 2. Engineer photos for custody and repair (job_photos).
--    The engineer could photograph the unit at inspection only; custody (when taking the unit) and the repair report had no
--    photo store at all (BR-07 has no media table). Photos are OPTIONAL evidence: nothing is gated on them.
--    Rules: only the job's current ACCEPTED engineer adds them (custody acknowledged), never on a CLOSED / CANCELLED job,
--    the file must be an upload of the same company (POST /uploads -> "/api/uploads/<id>"), append-only.

-- ------------------------------------------------------------------ 1. upload bytes
CREATE TABLE file_upload_blobs (
  upload_id  uuid PRIMARY KEY REFERENCES file_uploads(id),
  bytes      bytea NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE OR REPLACE FUNCTION file_upload_blobs_guard()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE u file_uploads%ROWTYPE;
BEGIN
  IF TG_OP <> 'INSERT' THEN
    RAISE EXCEPTION 'Stored files cannot be changed or removed.';
  END IF;
  SELECT * INTO u FROM file_uploads WHERE id = NEW.upload_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'The upload this file belongs to does not exist.'; END IF;
  IF octet_length(NEW.bytes) <> u.size_bytes THEN
    RAISE EXCEPTION 'The stored file size (% bytes) does not match the upload (% bytes).', octet_length(NEW.bytes), u.size_bytes;
  END IF;
  IF encode(sha256(NEW.bytes), 'hex') <> u.sha256 THEN
    RAISE EXCEPTION 'The stored file does not match the upload checksum.';
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER trg_file_upload_blobs_guard
  BEFORE INSERT OR UPDATE OR DELETE ON file_upload_blobs
  FOR EACH ROW EXECUTE FUNCTION file_upload_blobs_guard();

-- ------------------------------------------------------------------ 2. engineer custody / repair photos
CREATE TABLE job_photos (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id     uuid NOT NULL REFERENCES legal_entities(id),
  job_id         uuid NOT NULL,
  stage          varchar(10) NOT NULL CHECK (stage IN ('CUSTODY', 'REPAIR')),
  media_type     varchar(8) NOT NULL DEFAULT 'PHOTO' CHECK (media_type IN ('PHOTO', 'VIDEO')),
  file_uri       text NOT NULL,
  file_name      varchar(255) NOT NULL CHECK (NULLIF(btrim(file_name), '') IS NOT NULL),
  uploaded_by_id uuid NOT NULL,
  uploaded_at    timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (company_id, job_id) REFERENCES service_jobs(company_id, id),
  FOREIGN KEY (company_id, uploaded_by_id) REFERENCES employees(company_id, id)
);
CREATE INDEX job_photos_job_idx ON job_photos (job_id, uploaded_at);

CREATE OR REPLACE FUNCTION job_photos_guard()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE st text;
BEGIN
  IF TG_OP <> 'INSERT' THEN
    RAISE EXCEPTION 'Job photos cannot be changed or removed.';
  END IF;
  SELECT status INTO st FROM service_jobs WHERE id = NEW.job_id AND company_id = NEW.company_id;
  IF st IS NULL THEN RAISE EXCEPTION 'Job not found.'; END IF;
  IF st IN ('CLOSED', 'CANCELLED') THEN
    RAISE EXCEPTION 'This job is %, so no photos can be added.', lower(st);
  END IF;
  IF NOT br03_is_current_accepted_engineer(NEW.job_id, NEW.uploaded_by_id) THEN
    RAISE EXCEPTION 'Only the engineer who has custody of this job can add its photos.';
  END IF;
  IF NEW.file_uri !~ '^/api/uploads/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
     OR NOT EXISTS (SELECT 1 FROM file_uploads f
                     WHERE f.id = substring(NEW.file_uri FROM 14)::uuid AND f.company_id = NEW.company_id) THEN
    RAISE EXCEPTION 'Upload the photo first: the file must be one uploaded to this company.';
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER trg_job_photos_guard
  BEFORE INSERT OR UPDATE OR DELETE ON job_photos
  FOR EACH ROW EXECUTE FUNCTION job_photos_guard();
