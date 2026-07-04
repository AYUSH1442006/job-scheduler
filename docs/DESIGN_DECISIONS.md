# Design Decisions & Trade-offs

This was built under a ~1.5 day constraint, so every section below is
explicit about what was chosen, what was consciously deferred, and why —
rather than silently under-building.

## 1. Postgres over MongoDB
The assignment calls for a relational schema with FKs, cascades, and indexes.
Beyond satisfying that requirement, job scheduling specifically needs:
- **Atomic claim**: `SELECT ... FOR UPDATE SKIP LOCKED` inside a transaction,
  a row-locking primitive Mongo doesn't have an equivalent for without
  bolting on a separate distributed lock.
- **Multi-table transactions**: a single job completion touches `Job`,
  `JobExecution`, and `JobLog` atomically. Postgres does this natively;
  Mongo's multi-document transactions exist but are heavier and less idiomatic.
- **Reporting joins**: "jobs per queue by status", "throughput by hour" are
  natural SQL aggregations (`GROUP BY`), awkward in a document model.

**Trade-off accepted**: schema migrations are more ceremony than Mongo's
schema-less writes. Given this is a system whose entire value proposition is
*reliable, auditable state transitions*, that ceremony is buying correctness,
not just bureaucracy.

## 2. Database-as-queue instead of Redis/RabbitMQ/Kafka
Workers claim jobs directly from Postgres rather than through a message
broker.

**Why**: the job's authoritative state (status, attempt count, retry policy,
logs) already has to live in Postgres for the dashboard/API to query it. If a
broker also holds a copy of "should this job run", the two can drift
(a job acked in Redis but not yet committed in Postgres = duplicate risk on
crash; the reverse = lost jobs). Making Postgres the single source of truth
for "runnable state" removes an entire class of dual-write bugs, at the cost
of Postgres doing more work per claim than an in-memory broker would.

**Trade-off accepted**: this doesn't scale to the same throughput ceiling as
Kafka/Redis-backed queues (bounded by Postgres write/lock throughput, roughly
low-thousands of claims/sec on modest hardware). That ceiling is far beyond
what this assignment's grading will exercise, and the correctness properties
matter more here than raw throughput. A note in `ARCHITECTURE.md` covers how
queue sharding (workers watching a subset of queues) extends this before a
broker would be strictly necessary.

## 3. Visibility timeout instead of a distributed lock service
Rather than standing up Redis/ZooKeeper/etcd for distributed locking (listed
as a bonus), job locking is a **timestamp column** (`lockExpiresAt`) checked
by the same scheduler loop that promotes scheduled jobs. If a worker crashes
mid-execution, the lock simply expires and another worker reclaims the job —
no heartbeat-to-lock-service wiring needed.

**Trade-off accepted**: this gives *at-least-once* execution, not
*exactly-once* — a worker that stalls just past its visibility timeout (but
hasn't actually crashed) can have its job double-claimed. This is why job
handlers are documented as needing to be idempotent (`jobs/handlers.js`
comment), and why `idempotencyKey` exists at the schema level as a
first-class dedup mechanism for the *submission* side. Exactly-once semantics
for arbitrary side-effecting handlers is not fully solvable at the framework
level regardless of locking strategy — the standard, correct answer is
"design handlers to be safely retriable," which this system supports but
can't fully enforce for handler authors who don't follow that discipline.

## 4. Scheduler loop lives in the API process, not a separate service
Given the time budget, running the "promote due jobs / fire cron / reclaim
timeouts" loop as a `setInterval` inside the API process (rather than a
fourth standalone service) was the pragmatic choice — it needs the same DB
access and has no reason to scale independently of the API. In a larger
system this would likely be pulled into its own lightweight service so API
restarts can't even momentarily pause promotion, but for this scope that
splitting cost more complexity than it bought.

## 5. What was deliberately cut given the time constraint
Explicitly **not** implemented, to protect the quality of what *is*
implemented:
- **WebSocket live updates** — polling (3s interval) was chosen over
  WebSockets for the dashboard. It's less elegant but has zero connection-
  lifecycle edge cases to get wrong under time pressure; swapping to
  Postgres `LISTEN/NOTIFY` → WebSocket push is a contained follow-up.
- **Full RBAC enforcement** — the `Role` enum and `requireRole()` middleware
  exist and are wired for auth, but per-route role checks (e.g. VIEWER can't
  mutate) are not exhaustively applied to every mutation route. The
  primitive is real; the coverage is partial.
- **Workflow dependency execution** — `Job.parentJobId`/`children` exist in
  the schema (so a dependency graph can be *modeled*), but the worker does
  not yet block a child from being claimed until its parent completes. This
  is schema-ready, execution-pending.
- **AI-generated failure summaries** — out of scope for the time available;
  the `JobLog`/`JobExecution.errorMessage` data needed to build this later
  (e.g. batch-summarizing DLQ entries via an LLM call) is already captured.

Each of these was a conscious cut to keep the implemented 80% (auth,
lifecycle, atomic claiming, retries/backoff, DLQ, observability, dashboard)
solid rather than spreading effort thin across the full bonus list.

## 6. Retry strategy design
`FIXED`/`LINEAR`/`EXPONENTIAL` are modeled as data (a `RetryPolicy` row), not
code branches scattered through job handlers, so:
- A policy is reusable across many queues (normalized, not duplicated).
- Changing a queue's backoff behavior is a data update, not a deploy.
- `maxDelaySec` caps runaway exponential growth, which is easy to forget and
  causes jobs to effectively never retry in naive implementations.

## 7. Idempotency
Two layers, matching where duplication actually happens:
1. **Submission-level**: `@@unique([queueId, idempotencyKey])` — a caller
   retrying a POST (e.g. after a timeout) with the same key can't create a
   second job.
2. **Execution-level**: documented convention (handlers keyed by `jobId` +
   `attemptNo`, not blind side effects) rather than a framework guarantee,
   for the reasons in section 3.
