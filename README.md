# Distributed Job Scheduler

A production-inspired platform for running asynchronous background jobs across
multiple workers, with full lifecycle tracking, retries, dead-lettering, and a
live dashboard.

```
scheduler/
├── backend/         Express API + Prisma schema + Worker service
├── frontend/         Static dashboard (HTML/CSS/vanilla JS)
└── docs/             Architecture, ER diagram, API docs, design decisions
```

## Stack
- **API**: Node.js + Express
- **DB**: PostgreSQL + Prisma ORM
- **Worker**: standalone Node.js process (same codebase, separate entrypoint)
- **Frontend**: static single-page dashboard, no build step, polling-based live updates

## 1. Prerequisites
- Node.js 18+
- Docker (for Postgres) — or a local Postgres 14+ instance

## 2. Start Postgres
```bash
docker compose up -d
```
This starts Postgres on `localhost:5432` with user/pass/db `scheduler`/`scheduler`/`scheduler`
(see `docker-compose.yml`).

## 3. Backend setup
```bash
cd backend
cp .env.example .env      # adjust DATABASE_URL / JWT_SECRET if needed
npm install
npx prisma migrate dev --name init   # creates all tables
```

> **Note:** `prisma migrate` downloads Prisma's query/schema engine binaries
> from `binaries.prisma.sh` on first run. This requires normal outbound
> internet access (works on any standard dev machine / CI runner); it will
> fail in network-locked sandboxes that don't allow that domain.

Run the API server:
```bash
npm run dev
# -> API listening on http://localhost:4000
```

Run one or more workers (in separate terminals — this is how you get real
multi-worker concurrency):
```bash
npm run worker
npm run worker   # start a second worker to see load-sharing + no double-claims
```

## 4. Frontend
The dashboard is a static site with zero build step.
```bash
cd frontend
npx serve .        # or just open index.html directly, or use VSCode Live Server
```
Then open the printed URL, register an org, create a project → queue → job,
and start a worker to watch it get picked up in real time.

## 5. Running tests
```bash
cd backend
npm test
```
- `tests/retry.test.js`, `tests/cron.test.js` — pure unit tests, no DB required.
- `tests/auth.test.js`, `tests/concurrency.test.js` — integration tests that
  require `DATABASE_URL` to point at a real (ideally disposable/test) Postgres
  database with migrations applied.
- `tests/manual_concurrency_probe.js` — a standalone script (not part of the
  Jest suite) that proves the `FOR UPDATE SKIP LOCKED` claim pattern is
  race-free by hammering it with two concurrent transactions against a real
  Postgres instance. Run with:
  ```bash
  DATABASE_URL=postgresql://user:pass@localhost:5432/scheduler node tests/manual_concurrency_probe.js
  ```

## 6. Quick end-to-end walkthrough
1. `POST /api/auth/register` → get a JWT.
2. `POST /api/projects` → create a project.
3. `POST /api/queues` → create a queue with a retry policy.
4. `POST /api/jobs` → submit an immediate job with `payload.simulateFailureRate: 0.5`
   to watch retries and eventual DLQ behavior in the dashboard.
5. Start a worker (`npm run worker`) and watch the job move
   `QUEUED → CLAIMED → RUNNING → COMPLETED/FAILED` in the Job Explorer.

See `docs/API_DOCS.md` for the full endpoint reference, `docs/ARCHITECTURE.md`
for the system design, `docs/ER_DIAGRAM.md` for the schema, and
`docs/DESIGN_DECISIONS.md` for the trade-offs made under the assignment's time
constraint.
