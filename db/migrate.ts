/**
 * Raw-SQL migration runner.
 * Runs every file in db/migrations in filename order, inside ONE transaction each,
 * and records applied files in a _migrations table so re-runs are safe.
 *
 * WHY raw SQL (not Prisma migrate): the schema owns triggers + plpgsql functions
 * that Prisma cannot manage. SQL is the source of truth; Prisma is client-only.
 *
 * Usage: npm run db:migrate (also the Railway preDeployCommand, see railway.json / DEPLOY.md)
 */
import { existsSync, readFileSync, readdirSync } from 'fs';
import { join } from 'path';
import { Client } from 'pg';

// ts-node runs this from db/ (db/migrations next to it); the compiled copy (dist/db/migrate.js, used on deploy so no
// dev dependency is needed) reads the SQL from the repo's db/migrations.
const MIGRATIONS_DIR = existsSync(join(__dirname, 'migrations')) ? join(__dirname, 'migrations') : join(process.cwd(), 'db', 'migrations');

async function main() {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error('DATABASE_URL not set');

  const client = new Client({ connectionString: url });
  await client.connect();

  // Safety (CLAUDE.md golden rule 6): this runner also runs on every Railway deploy (preDeployCommand). It only ever
  // continues a database it manages itself (one with a _migrations ledger) or a completely empty one. A populated
  // database with no ledger (e.g. a real company server) is refused, so 001 is never run over live data.
  const managed = (await client.query(`SELECT to_regclass('public._migrations') IS NOT NULL AS ok`)).rows[0].ok;
  if (!managed) {
    const tables = Number((await client.query(
      `SELECT count(*) FROM information_schema.tables WHERE table_schema = 'public'`,
    )).rows[0].count);
    if (tables > 0) {
      console.error(`REFUSED: this database already has ${tables} tables but no _migrations ledger. ` +
        'The migrations are for a fresh empty staging database only; nothing was changed.');
      process.exit(1);
    }
  }

  await client.query(`
    CREATE TABLE IF NOT EXISTS _migrations (
      filename   text PRIMARY KEY,
      applied_at timestamptz NOT NULL DEFAULT now()
    );
  `);

  const applied = new Set(
    (await client.query('SELECT filename FROM _migrations')).rows.map((r) => r.filename),
  );

  const files = readdirSync(MIGRATIONS_DIR)
    .filter((f) => f.endsWith('.sql'))
    .sort();

  for (const file of files) {
    if (applied.has(file)) {
      console.log(`skip  ${file} (already applied)`);
      continue;
    }
    const sql = readFileSync(join(MIGRATIONS_DIR, file), 'utf8');
    console.log(`apply ${file} ...`);
    try {
      await client.query('BEGIN');
      await client.query(sql);
      await client.query('INSERT INTO _migrations(filename) VALUES ($1)', [file]);
      await client.query('COMMIT');
      console.log(`  ok  ${file}`);
    } catch (e) {
      await client.query('ROLLBACK');
      console.error(`FAILED ${file}:`, (e as Error).message);
      process.exit(1);
    }
  }

  await client.end();
  console.log('migrations done');
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
