# API Documentation

Base URL: `http://localhost:4000/api`
Auth: `Authorization: Bearer <jwt>` on every route except `/auth/*`.
All responses are JSON. Errors always have the shape:
```json
{ "error": { "message": "...", "code": "SOME_CODE", "details": { } } }
```

---

## Auth

### `POST /auth/register`
Creates a new Organization + its first ADMIN user.
```json
{ "orgName": "Acme", "name": "Ada", "email": "ada@acme.com", "password": "min8chars" }
```
→ `201 { "token": "<jwt>", "user": {...} }`

### `POST /auth/login`
```json
{ "email": "ada@acme.com", "password": "min8chars" }
```
→ `200 { "token": "<jwt>", "user": {...} }` or `401 INVALID_CREDENTIALS`

---

## Projects

### `GET /projects`
→ `200 { "data": [Project] }` — projects for the caller's org.

### `POST /projects`
```json
{ "name": "Notifications Service" }
```

### `GET /projects/:id`
Includes nested `queues`.

---

## Queues

### `POST /queues`
```json
{
  "projectId": "uuid",
  "name": "emails",
  "priority": 10,
  "concurrencyLimit": 5,
  "visibilityTimeoutSec": 300,
  "retryPolicy": {
    "strategy": "EXPONENTIAL",
    "maxAttempts": 5,
    "baseDelaySec": 30,
    "maxDelaySec": 3600,
    "multiplier": 2.0
  }
}
```
`retryPolicy` is optional; if omitted, jobs fall back to `maxAttempts: 5` and
a flat 30s retry delay (see `lib/retry.js`).

### `GET /queues?projectId=uuid`
Lists queues for a project, highest priority first.

### `PATCH /queues/:id/pause` / `PATCH /queues/:id/resume`
Paused queues are skipped entirely by the worker claim query — jobs stay
`QUEUED` but are never picked up until resumed.

### `GET /queues/:id/stats`
```json
{ "data": { "queueId": "...", "statusCounts": { "QUEUED": 3, "COMPLETED": 120 }, "throughputLastHour": 42 } }
```

---

## Jobs

### `POST /jobs` — create immediate / delayed / scheduled / batch
**Immediate:**
```json
{ "queueId": "uuid", "jobKind": "IMMEDIATE",
  "job": { "type": "send_email", "payload": { "to": "x@y.com" } } }
```
**Delayed** (run N seconds from now):
```json
{ "queueId": "uuid", "jobKind": "DELAYED", "delaySec": 120,
  "job": { "type": "send_email", "payload": {} } }
```
**Scheduled** (run at a specific timestamp):
```json
{ "queueId": "uuid", "jobKind": "SCHEDULED",
  "job": { "type": "generate_report", "payload": {}, "runAt": "2026-08-01T09:00:00Z" } }
```
**Batch** (many jobs, one shared `batchId`):
```json
{ "queueId": "uuid", "jobKind": "BATCH",
  "jobs": [
    { "type": "send_email", "payload": { "to": "a@x.com" } },
    { "type": "send_email", "payload": { "to": "b@x.com" } }
  ] }
```
Optional per-job fields: `priority`, `maxAttempts`, `idempotencyKey` (unique
per queue — resubmitting the same key on the same queue returns `409
DUPLICATE_JOB` instead of creating a second job).

### `POST /jobs/recurring` — cron-based recurring jobs
```json
{ "queueId": "uuid", "name": "nightly-digest", "cronExpr": "0 2 * * *",
  "type": "generate_report", "payload": { "scope": "daily" } }
```
Creates a `ScheduledJob` definition; the API's internal scheduler loop
materializes a new `Job` row each time the cron fires.

### `PATCH /jobs/recurring/:id/deactivate`
Stops future firings without deleting history.

### `GET /jobs?queueId=&status=&type=&batchId=&page=&pageSize=`
Paginated, filterable job list.
→
```json
{ "data": [Job], "pagination": { "page": 1, "pageSize": 20, "total": 133, "totalPages": 7 } }
```

### `GET /jobs/:id`
Full detail: `executions[]`, `logs[]`, `dlqEntry` if applicable.

### `POST /jobs/:id/retry`
Only valid from `FAILED` or `DEAD`. Resets to `QUEUED`, clears lock fields,
marks any DLQ entry `resolved`.

### `POST /jobs/:id/cancel`
Only valid before a job starts running (`QUEUED`/`SCHEDULED`).

---

## Workers

### `POST /workers/register`
Called by a worker process on boot.
```json
{ "hostname": "worker-1", "pid": 4821, "queuesWatched": [] }
```

### `POST /workers/:id/heartbeat`
```json
{ "activeJobs": 3, "cpuLoad": 0.42, "memMb": 128.5 }
```

### `PATCH /workers/:id/status`
`{ "status": "DRAINING" }` — used during graceful shutdown.

### `GET /workers`
Each worker includes its single most recent heartbeat, so clients can flag
staleness (`now - heartbeat.createdAt > threshold` ⇒ likely crashed).

---

## Dead Letter Queue

### `GET /dlq?page=&pageSize=`
Unresolved DLQ entries, most recent first, with the parent job summarized
inline. Retrying a job (`POST /jobs/:id/retry`) automatically marks its DLQ
entry `resolved: true`.

---

## Pagination convention
Every list endpoint accepts `page` (default 1) and `pageSize` (default 20,
max 100) and returns a `pagination` object with `total`/`totalPages`.

## Error codes reference
| Code | Meaning |
|---|---|
| `VALIDATION_ERROR` | Zod schema failed; see `error.details` |
| `EMAIL_TAKEN` | Registration email already exists |
| `INVALID_CREDENTIALS` | Bad login |
| `NOT_FOUND` | Resource doesn't exist or isn't owned by caller's org |
| `DUPLICATE` | Unique constraint violation (project/queue name) |
| `DUPLICATE_JOB` | `idempotencyKey` already used on this queue |
| `INVALID_STATE` | Action not valid for the resource's current status |
| `INVALID_CRON` | Malformed cron expression |
| `INTERNAL_ERROR` | Unexpected server error (logged server-side) |
