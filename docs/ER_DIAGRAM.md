# Entity-Relationship Diagram

```mermaid
erDiagram
    ORGANIZATION ||--o{ USER : "has"
    ORGANIZATION ||--o{ PROJECT : "owns"
    PROJECT ||--o{ QUEUE : "owns"
    QUEUE }o--|| RETRY_POLICY : "default policy"
    QUEUE ||--o{ JOB : "contains"
    QUEUE ||--o{ SCHEDULED_JOB : "cron defs"
    RETRY_POLICY ||--o{ JOB : "overrides per job"
    SCHEDULED_JOB ||--o{ JOB : "generates instances"
    JOB ||--o{ JOB_EXECUTION : "attempts"
    JOB ||--o{ JOB_LOG : "log lines"
    JOB ||--o| DEAD_LETTER_ENTRY : "if permanently failed"
    JOB }o--o| JOB : "parentJobId (workflow deps)"
    WORKER ||--o{ JOB_EXECUTION : "performs"
    WORKER ||--o{ WORKER_HEARTBEAT : "emits"

    ORGANIZATION {
        uuid id PK
        string name
    }
    USER {
        uuid id PK
        string email UK
        string passwordHash
        enum role
        uuid orgId FK
    }
    PROJECT {
        uuid id PK
        string name
        uuid orgId FK
        string apiKey UK
    }
    QUEUE {
        uuid id PK
        string name
        uuid projectId FK
        int priority
        int concurrencyLimit
        bool isPaused
        int visibilityTimeoutSec
        uuid retryPolicyId FK
    }
    RETRY_POLICY {
        uuid id PK
        enum strategy
        int maxAttempts
        int baseDelaySec
        int maxDelaySec
        float multiplier
    }
    JOB {
        uuid id PK
        uuid queueId FK
        string type
        json payload
        enum jobKind
        enum status
        int priority
        datetime runAt
        string batchId
        uuid parentJobId FK
        string idempotencyKey
        int maxAttempts
        int attemptCount
        uuid retryPolicyId FK
        string claimedBy
        datetime lockExpiresAt
        uuid scheduledJobId FK
    }
    SCHEDULED_JOB {
        uuid id PK
        uuid queueId FK
        string cronExpr
        datetime nextRunAt
        bool isActive
    }
    JOB_EXECUTION {
        uuid id PK
        uuid jobId FK
        int attemptNo
        uuid workerId FK
        enum status
        int durationMs
        string errorMessage
    }
    JOB_LOG {
        uuid id PK
        uuid jobId FK
        string level
        string message
        datetime createdAt
    }
    DEAD_LETTER_ENTRY {
        uuid id PK
        uuid jobId FK UK
        string reason
        json finalPayload
        bool resolved
    }
    WORKER {
        uuid id PK
        string hostname
        int pid
        enum status
    }
    WORKER_HEARTBEAT {
        uuid id PK
        uuid workerId FK
        int activeJobs
        float cpuLoad
        datetime createdAt
    }
```

_(Full column-level definitions with types, defaults and `@@index`/`@@unique`
attributes live in `backend/prisma/schema.prisma`, which is the executable
source of truth for this diagram.)_

## Design rationale

**Primary keys.** All tables use UUID primary keys (`@default(uuid())`)
rather than auto-increment integers. Job IDs are handed back to API callers
immediately on creation and may be referenced by external systems
(idempotency keys, webhook callbacks); UUIDs avoid leaking sequential
volume information and make multi-region ID generation trivial later.

**Foreign keys & cascade behavior.**
- `User.orgId → Organization`, `Project.orgId → Organization`: `onDelete: Cascade`.
  Deleting an org is a deliberate, rare, destructive action; cascading avoids
  orphaned rows.
- `Queue.projectId → Project`, `Job.queueId → Queue`, `JobExecution.jobId → Job`,
  `JobLog.jobId → Job`, `DeadLetterEntry.jobId → Job`: all `Cascade`. A job's
  entire history is meaningless without the job; a queue's jobs are
  meaningless without the queue.
- `Job.retryPolicyId → RetryPolicy` and `Queue.retryPolicyId → RetryPolicy`:
  **no cascade** (default `Restrict`-like behavior via optional FK) — a retry
  policy can be shared across queues/jobs, so deleting one shouldn't silently
  orphan job history; the app layer decides whether to detach or block.
- `JobExecution.workerId → Worker`: intentionally **not** cascaded — execution
  history must survive worker deregistration for audit purposes.

**Normalization.** The schema is in 3NF: `RetryPolicy` is extracted from
`Queue`/`Job` rather than duplicated as inline columns, because the same
policy (e.g. "exponential, 5 attempts, 30s base") is reused across many
queues. `ScheduledJob` is separate from `Job` because a cron *definition*
(one row, long-lived) and a cron *firing* (many `Job` rows, one per
occurrence) have fundamentally different lifecycles and cardinality — folding
them into one table would force nullable columns in both directions.

**Indexes — the performance-critical ones:**
- `Job(queueId, status, runAt)` — a composite index that exactly matches the
  worker's claim query (`WHERE queueId IN (...) AND status = 'QUEUED' AND
  runAt <= now()`), so claims stay index-only lookups even with millions of
  historical rows.
- `Job(status, lockExpiresAt)` — supports the scheduler loop's "reclaim
  timed-out jobs" scan without a sequential scan of the whole table.
- `Job(queueId, idempotencyKey)` unique — enforces idempotent submission at
  the database level, not just in application code (safe under concurrent
  duplicate requests).
- `ScheduledJob(isActive, nextRunAt)` — the cron-firing scan.
- `JobExecution(jobId)`, `JobLog(jobId, createdAt)` — detail-view lookups from
  the dashboard (one job → its full history) stay indexed reads.

**Why `Job` isn't split into "job definition" vs "job instance" tables.**
It was considered, since `RECURRING` jobs are instances of a `ScheduledJob`
definition and `BATCH` jobs share a `batchId`. The chosen design keeps a
single `Job` table with a `jobKind` discriminator and nullable
`scheduledJobId`/`batchId` foreign keys instead, because every job — however
it originated — goes through the *exact same* claim/execute/retry state
machine, and workers should never need to know or care which creation path
produced the row they just claimed. Splitting the table would require the
claim query to `UNION` across tables, defeating the composite index above.
