# Deploy: Brightech JMS API → Railway (staging)

The API runs on Railway. The database stays on the **existing Neon staging instance**, where the schema is already migrated.
The frontend is on Cloudflare Workers (see `DEPLOY.md` in brightech-frontend).

## Live addresses (staging)

| What | URL |
|---|---|
| API (Railway) | `https://brighteckhbackend-production.up.railway.app` (health: `/api/health`, returns `version` = the short git sha Railway built) |
| Frontend (Cloudflare) | `https://brighteckh-frontend.skyupdigitalsolutions.workers.dev` |

If either address changes, update this table, the frontend `DEPLOY.md` and the comment in brightech-frontend
`src/api/http.ts`. To check a deploy is current, compare `/api/health` `version` with `git log -1 --format=%h`.

> **Migrations run on every deploy** (since 31 Dec 2026), as Railway's pre-deploy step: `npm run db:migrate:deploy`
> (= `node dist/db/migrate.js`, the compiled runner, so no dev dependency is needed at that point). It applies only the
> `db/migrations/*.sql` files not yet in the database's `_migrations` ledger, each in its own transaction; a failure stops the
> deploy and the old version keeps serving. On the Neon staging database every file is already applied, so it just skips them.
> **Safety:** it refuses (and changes nothing) on a database that already has tables but no `_migrations` ledger, so it can
> never run 001 over a real, populated company database. Never `prisma migrate` / `prisma db push`.

## What the repo already defines

| File | Purpose |
|---|---|
| `railway.json` | Builder **Railpack**. Build: `npm run build` (= `prisma generate && nest build` → `dist/`). Pre-deploy: `npm run db:migrate:deploy`. Start: `node dist/src/main.js`. Health check `GET /api/health` (120 s), restart on failure. |
| `railpack.json` | Start command for Railpack (`node dist/src/main.js`), in case the service ignores `railway.json`. |
| `package.json` | Single package (no workspaces). `start` = `node dist/src/main.js`; `engines` Node 22.x (also `.nvmrc`). |

The repo is ONE package at the repository root: on Railway the service's **Root Directory must be empty** (repo root). A Railpack
log saying "Found workspace with N packages" means the service is building some other repository or folder.

The build needs the Nest CLI, TypeScript and the Prisma CLI (devDependencies). Railpack installs them for the build step; don't set
`NPM_CONFIG_PRODUCTION=true` or `RAILPACK_PRUNE_DEPS` before the build.

The server listens on `0.0.0.0:$PORT`. Railway injects `PORT`; don't set it yourself.

## Environment variables (Railway → service → Variables)

| Key | Value | Notes |
|---|---|---|
| `DATABASE_URL` | Neon **pooled** connection string, e.g. `postgresql://USER:PASSWORD@ep-xxxx-pooler.REGION.aws.neon.tech/DBNAME?sslmode=require` | Use the host containing `-pooler`. The same Neon staging database the team uses today. |
| `JWT_SECRET` | a new random string, ≥ 32 characters | Generate with `node -e "console.log(require('crypto').randomBytes(48).toString('base64url'))"`. Don't reuse a local one. The API refuses to boot without it. |
| `NODE_ENV` | `production` | Turns Swagger and the dev dashboard off (see `ENABLE_DASHBOARD`). |
| `CORS_ORIGIN` | the frontend origin: `https://brighteckh-frontend.skyupdigitalsolutions.workers.dev` | Exact origin, no trailing slash. Several origins can be comma-separated. `*` is refused, because credentials are allowed. **In production the API won't boot without it.** |

Optional:

| Key | Value | When |
|---|---|---|
| `ENABLE_DASHBOARD` | `true` | Exposes Swagger at `/api/docs` for the tester. Leave unset to keep it off. |
| `UPLOAD_DIR` | `/data/uploads` | Uploaded photos and PDFs are stored on disk, and Railway's disk is wiped on every deploy. Attach a **Railway Volume** mounted at `/data` and set this value, or uploads disappear after a redeploy. |
| `UPLOAD_MAX_BYTES` | `26214400` | Default 25 MB. |
| `JWT_ACCESS_TTL_SECONDS` / `JWT_REFRESH_TTL_DAYS` / `BCRYPT_COST` | `900` / `7` / `12` | Defaults shown. |

`DEMO_LOGIN_PASSWORD` is **not** needed on Railway. It is only read by the local seed scripts.

## Steps

1. Railway → **New Project** → **Deploy from GitHub repo** → pick this repo (`brighteckh_backend`), branch `main`, Root Directory
   empty. Railway reads `railway.json` (Railpack build, pre-deploy migrations, start command, health check).
2. Set the variables above. For `CORS_ORIGIN`, use the frontend origin (`https://brighteckh-frontend.skyupdigitalsolutions.workers.dev`).
3. (Recommended) Add a Volume mounted at `/data` and set `UPLOAD_DIR=/data/uploads`.
4. Deploy. When it's green: **Settings → Networking → Generate Domain**. Check
   `https://brighteckhbackend-production.up.railway.app/api/health` returns `{"status":"ok","db":"up",...}`.
5. Deploy the frontend with the build variable `VITE_API_BASE_URL=https://brighteckhbackend-production.up.railway.app`. If the frontend origin
   ever changes, set `CORS_ORIGIN` here to it and **redeploy** (variable changes need a redeploy).
6. Log in from the frontend URL with a demo user.

## Demo logins (already in Neon, verified 2 Dec 2026)

`DEMO-ENG` (Engineer), `DEMO-PUR` (Purchase), `DEMO-SAL` (Sales), `DEMO-STO` (Stores / Quality), `DEMO-MGT` (Management),
`DEMO-FIN` (Finance) and `DEMO-ADM` (System admin). All are active, company BLR. Their password is the staging demo
password (the `DEMO_LOGIN_PASSWORD` in the developer's local `.env`); share it with the tester privately. No seed run is
needed. If a login ever goes missing, run the matching seed **locally** against Neon (`npm run seed:demo-purchase`,
`seed:demo-stores` or `seed:demo-mis`): these only insert demo rows.

## Verified locally before pushing

- `npm run build` → `prisma generate` + `nest build` → `dist/src/main.js`.
- `NODE_ENV=production CORS_ORIGIN=https://… npm run start:prod`:
  - `/api/health` returns `ok` / `db: up` against Neon.
  - A preflight from the configured origin gets `access-control-allow-origin` plus `allow-credentials: true`.
  - A foreign origin gets no `allow-origin`.
  - `/api/docs` returns 404 (Swagger off).
- Without `CORS_ORIGIN` in production, boot stops with "CORS_ORIGIN must be set in production".
