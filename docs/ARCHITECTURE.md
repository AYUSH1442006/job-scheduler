# Architecture

## Component overview

```mermaid
flowchart LR
    subgraph Client
        UI[Dashboard<br/>static HTML/JS]
    end

    subgraph API["API Service (Express)"]
        AUTH[Auth & RBAC]
        CRUD[Projects / Queues / Jobs REST]
        SCHED["Scheduler Loop<br/>(promote due jobs, fire cron,<br/>reclaim timed-out locks)"]
    end

    subgraph Workers["Worker Pool (N processes)"]
        W1[Worker #1]
        W2[Worker #2]
        WN[Worker #N]
    end

    DB[(PostgreSQL)]

    UI -- REST + polling --> API
    API -- Prisma --> DB
    SCHED -- Prisma --> DB
    W1 -- "claim (FOR UPDATE SKIP LOCKED)" --> DB
    W2 -- "claim (FOR UPDATE SKIP LOCKED)" --> DB
    WN -- "claim (FOR UPDATE SKIP LOCKED)" --> DB
    W1 -- heartbeat --> DB
    W2 -- heartbeat --> DB
    WN -- heartbeat --> DB
```

**Key architectural choice:** workers talk directly to Postgres rather than
going through the API service. This mirrors how real job-queue systems
(Sidekiq, Celery, BullMQ) are built — the database *is* the queue and the
coordination point, so there's no separate broker to keep consistent with the
system of record, and no extra network hop between "decide what to run" and
"the data that says what to run." The API service and the workers are
independently scalable: add API replicas behind a load balancer for read/write
traffic, add worker processes for throughput, without touching each other.

## Job lifecycle state machine

```mermaid
stateDiagram-v2
    [*] --> SCHEDULED: delayed / scheduled / recurring
    [*] --> QUEUED: immediate
    SCHEDULED --> QUEUED: runAt reached (scheduler loop)
    QUEUED --> CLAIMED: worker wins FOR UPDATE SKIP LOCKED
    CLAIMED --> RUNNING: handler invoked
    RUNNING --> COMPLETED: handler resolves
    RUNNING --> FAILED: handler throws, attempts remain
    FAILED --> QUEUED: backoff delay elapses (scheduler loop)
    RUNNING --> DEAD: handler throws, max attempts exhausted
    DEAD --> QUEUED: manual retry (dashboard / API)
    QUEUED --> CANCELLED: manual cancel
    SCHEDULED --> CANCELLED: manual cancel
    CLAIMED --> QUEUED: visibility timeout expired (worker crash)
    RUNNING --> QUEUED: visibility timeout expired (worker crash)
    COMPLETED --> [*]
    CANCELLED --> [*]
```

## Why the scheduler loop is separate from workers

Three distinct responsibilities are easy to conflate but shouldn't share a
code path:

1. **Deciding a job is *eligible* to run** (its `runAt` has passed, or a cron
   definition fired) — this is bookkeeping, not execution, and doesn't need
   worker concurrency slots. It runs in the API process on a 2-second
   interval.
2. **Claiming and executing** — this is what workers do, and it's the part
   that must be safe under concurrent access.
3. **Reclaiming abandoned work** — if a worker dies mid-job without
   completing or renewing its lock, the same loop notices the
   `lockExpiresAt` (visibility timeout) has passed and puts the job back in
   `QUEUED`. This is what actually gives at-least-once execution guarantees
   even through hard worker crashes (not just graceful shutdowns).

Splitting these means a worker outage never blocks new jobs from being
recognized as due, and a scheduler-loop outage (API restart) never causes
already-claimed jobs to be lost or duplicated — worst case, promotion is
delayed by the restart window.

## Concurrency & atomicity guarantee

The single most important correctness property in this system is: **a given
job is executed by at most one worker at a time.** This is enforced entirely
by Postgres row locking, not application logic:

```sql
SELECT id FROM "Job"
WHERE "queueId" IN (...) AND status = 'QUEUED' AND "runAt" <= now()
ORDER BY priority DESC, "runAt" ASC
FOR UPDATE SKIP LOCKED
LIMIT $freeSlots;
```

`FOR UPDATE` takes a row lock inside the transaction; `SKIP LOCKED` tells
Postgres "if another transaction already has this row locked, skip it rather
than block." Two workers racing this query at the same instant are handed
**disjoint** sets of rows — proven in `tests/concurrency.test.js` and
`tests/manual_concurrency_probe.js` by running two claimers concurrently
against real jobs and asserting zero overlap. This removes the need for an
external lock manager (Redis, ZooKeeper, etcd) entirely — a deliberate
trade-off discussed further in `DESIGN_DECISIONS.md`.

## Graceful shutdown

On `SIGTERM`/`SIGINT`, a worker:
1. Marks itself `DRAINING` in the DB (visible on the dashboard) and stops
   claiming new jobs.
2. Waits (up to a 30s timeout) for in-flight jobs to finish naturally.
3. Marks itself `OFFLINE`. Any job that didn't finish in time keeps running
   until its visibility timeout lapses, at which point the scheduler loop
   reclaims it — so a slow deploy never silently drops work.

## Scaling considerations
- **Horizontal worker scaling**: stateless — just start more `npm run worker`
  processes; the claim query is the only shared coordination point and scales
  with Postgres connection pool size.
- **Queue sharding (bonus)**: because the claim query filters on
  `queueId IN (...)`, workers can be configured to watch a subset of queues,
  giving cheap logical sharding without code changes.
- **Hot queue isolation**: `priority` and per-queue `concurrencyLimit` prevent
  one noisy queue from starving others, without needing separate worker
  fleets per queue (though that's also supported via queue watch lists).
- **Read load**: dashboard polling is the main read amplifier; an easy next
  step is swapping polling for WebSocket push (bonus) fed by Postgres
  `LISTEN/NOTIFY` on job status changes.
