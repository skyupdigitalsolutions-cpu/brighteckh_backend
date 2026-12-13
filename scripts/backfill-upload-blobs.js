/* eslint-disable */
/**
 * Copies upload bytes that still exist on THIS machine's disk (UPLOAD_DIR, default ./storage/uploads) into
 * file_upload_blobs (migration 046), so files uploaded before 046 become readable from any API instance.
 * Only rows with no blob yet; the DB checks size + SHA-256 against file_uploads, so a wrong file is refused.
 *
 *   npm run uploads:backfill            dry run: counts what it would copy
 *   npm run uploads:backfill -- --execute
 *
 * Staging / localhost only. Files whose bytes exist nowhere are listed as missing (they cannot be recovered: upload again).
 */
const { Client } = require('pg');
const { readFile } = require('fs/promises');
const path = require('path');

const EXECUTE = process.argv.includes('--execute');

(async () => {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error('DATABASE_URL not set');
  const host = new URL(url).hostname;
  if (!/neon\.tech$|^localhost$|^127\.0\.0\.1$/.test(host)) throw new Error(`refusing to touch ${host} (staging/local only)`);
  const root = path.resolve(process.env.UPLOAD_DIR || path.join(process.cwd(), 'storage', 'uploads'));
  const c = new Client({ connectionString: url });
  await c.connect();
  const rows = (await c.query(
    `SELECT f.id, f.storage_key, f.original_name, f.created_at, l.entity_code
       FROM file_uploads f JOIN legal_entities l ON l.id = f.company_id
      WHERE NOT EXISTS (SELECT 1 FROM file_upload_blobs b WHERE b.upload_id = f.id)
      ORDER BY f.created_at`)).rows;
  let copied = 0;
  const missing = [];
  for (const r of rows) {
    let buf;
    try { buf = await readFile(path.join(root, ...r.storage_key.split('/'))); } catch { missing.push(r); continue; }
    if (EXECUTE) await c.query(`INSERT INTO file_upload_blobs(upload_id, bytes) VALUES ($1, $2)`, [r.id, buf]);
    copied++;
  }
  await c.end();
  console.log(`${EXECUTE ? 'Copied' : 'Would copy'} ${copied} file(s) from ${root}; ${missing.length} have no bytes on this machine.`);
  for (const m of missing.slice(0, 50)) console.log(`  missing: ${m.entity_code} ${m.created_at.toISOString().slice(0, 10)} ${m.original_name} (${m.id})`);
  if (!EXECUTE) console.log('Dry run. Pass --execute to copy.');
})().catch((e) => { console.error(e.message || e); process.exit(1); });
