const express = require("express");
const { v4: uuid } = require("uuid");
const { z } = require("zod");
const prisma = require("../db");
const { validate } = require("../middleware/validate");
const { ApiError } = require("../middleware/errorHandler");
const { parsePagination, paginatedResponse } = require("../lib/pagination");
const { nextRunFrom } = require("../lib/cron");

const router = express.Router();

async function assertQueueOwnership(queueId, orgId) {
  const queue = await prisma.queue.findUnique({ where: { id: queueId }, include: { project: true } });
  if (!queue || queue.project.orgId !== orgId) throw new ApiError(404, "Queue not found", "NOT_FOUND");
  return queue;
}

// ---------------------------------------------------------------------------
// CREATE: immediate | delayed | scheduled | batch
// (recurring is handled by a separate endpoint since it creates a definition,
//  not a single Job row)
// ---------------------------------------------------------------------------
const jobSpec = z.object({
  type: z.string().min(1),
  payload: z.any(),
  priority: z.number().int().default(0),
  idempotencyKey: z.string().optional(),
  maxAttempts: z.number().int().min(1).optional(),
  runAt: z.string().datetime().optional(), // ISO string; used for delayed/scheduled
});

const createSchema = z.object({
  queueId: z.string().uuid(),
  jobKind: z.enum(["IMMEDIATE", "DELAYED", "SCHEDULED", "BATCH"]).default("IMMEDIATE"),
  delaySec: z.number().int().min(0).optional(), // for DELAYED
  jobs: z.array(jobSpec).optional(), // for BATCH
  job: jobSpec.optional(), // for IMMEDIATE / DELAYED / SCHEDULED
});

router.post("/", validate(createSchema), async (req, res, next) => {
  try {
    const { queueId, jobKind, delaySec, jobs, job } = req.body;
    const queue = await assertQueueOwnership(queueId, req.user.orgId);

    if (jobKind === "BATCH") {
      if (!jobs || jobs.length === 0) throw new ApiError(400, "jobs[] required for BATCH", "MISSING_JOBS");
      const batchId = uuid();
      const created = await prisma.$transaction(
        jobs.map((j) =>
          prisma.job.create({
            data: buildJobData(queue, "BATCH", j, batchId),
          })
        )
      );
      return res.status(201).json({ data: { batchId, jobs: created } });
    }

    if (!job) throw new ApiError(400, "job object required", "MISSING_JOB");

    let runAt = new Date();
    let status = "QUEUED";
    if (jobKind === "DELAYED") {
      runAt = new Date(Date.now() + (delaySec || 0) * 1000);
      status = "SCHEDULED";
    } else if (jobKind === "SCHEDULED") {
      if (!job.runAt) throw new ApiError(400, "job.runAt required for SCHEDULED", "MISSING_RUN_AT");
      runAt = new Date(job.runAt);
      status = "SCHEDULED";
    }

    const created = await prisma.job.create({
      data: { ...buildJobData(queue, jobKind, job, null), runAt, status },
    });
    res.status(201).json({ data: created });
  } catch (err) {
    if (err.code === "P2002") return next(new ApiError(409, "Duplicate idempotencyKey for this queue", "DUPLICATE_JOB"));
    next(err);
  }
});

function buildJobData(queue, jobKind, job, batchId) {
  return {
    queueId: queue.id,
    type: job.type,
    payload: job.payload ?? {},
    jobKind,
    priority: job.priority ?? 0,
    idempotencyKey: job.idempotencyKey,
    maxAttempts: job.maxAttempts ?? (queue.retryPolicyId ? undefined : 5),
    retryPolicyId: queue.retryPolicyId,
    batchId,
    status: "QUEUED",
  };
}

// ---------------------------------------------------------------------------
// RECURRING (cron) definitions
// ---------------------------------------------------------------------------
const recurringSchema = z.object({
  queueId: z.string().uuid(),
  name: z.string().min(1),
  cronExpr: z.string().min(9),
  type: z.string().min(1),
  payload: z.any(),
});

router.post("/recurring", validate(recurringSchema), async (req, res, next) => {
  try {
    const { queueId, name, cronExpr, type, payload } = req.body;
    await assertQueueOwnership(queueId, req.user.orgId);

    const nextRunAt = nextRunFrom(cronExpr);
    const scheduled = await prisma.scheduledJob.create({
      data: { queueId, name, cronExpr, type, payload: payload ?? {}, nextRunAt },
    });
    res.status(201).json({ data: scheduled });
  } catch (err) {
    if (err.message && err.message.includes("Invalid")) {
      return next(new ApiError(400, "Invalid cron expression", "INVALID_CRON"));
    }
    next(err);
  }
});

router.patch("/recurring/:id/deactivate", async (req, res, next) => {
  try {
    const updated = await prisma.scheduledJob.update({
      where: { id: req.params.id },
      data: { isActive: false },
    });
    res.json({ data: updated });
  } catch (err) {
    next(err);
  }
});

// ---------------------------------------------------------------------------
// LIST with filtering + pagination
// ---------------------------------------------------------------------------
router.get("/", async (req, res, next) => {
  try {
    const { queueId, status, type, batchId } = req.query;
    const { page, pageSize, skip, take } = parsePagination(req.query);

    const where = { queue: { project: { orgId: req.user.orgId } } };
    if (queueId) where.queueId = queueId;
    if (status) where.status = status;
    if (type) where.type = type;
    if (batchId) where.batchId = batchId;

    const [items, total] = await Promise.all([
      prisma.job.findMany({
        where,
        orderBy: { createdAt: "desc" },
        skip,
        take,
        include: { queue: { select: { name: true } } },
      }),
      prisma.job.count({ where }),
    ]);

    res.json(paginatedResponse(items, total, page, pageSize));
  } catch (err) {
    next(err);
  }
});

// ---------------------------------------------------------------------------
// DETAIL: full lifecycle view (executions, logs, dlq)
// ---------------------------------------------------------------------------
router.get("/:id", async (req, res, next) => {
  try {
    const job = await prisma.job.findFirst({
      where: { id: req.params.id, queue: { project: { orgId: req.user.orgId } } },
      include: {
        executions: { orderBy: { attemptNo: "asc" } },
        logs: { orderBy: { createdAt: "asc" } },
        dlqEntry: true,
        queue: { select: { name: true, id: true } },
      },
    });
    if (!job) throw new ApiError(404, "Job not found", "NOT_FOUND");
    res.json({ data: job });
  } catch (err) {
    next(err);
  }
});

// ---------------------------------------------------------------------------
// MANUAL RETRY (from FAILED or DEAD) — resets to QUEUED, clears lock fields
// ---------------------------------------------------------------------------
router.post("/:id/retry", async (req, res, next) => {
  try {
    const job = await prisma.job.findFirst({
      where: { id: req.params.id, queue: { project: { orgId: req.user.orgId } } },
    });
    if (!job) throw new ApiError(404, "Job not found", "NOT_FOUND");
    if (!["FAILED", "DEAD"].includes(job.status)) {
      throw new ApiError(400, "Only FAILED or DEAD jobs can be retried", "INVALID_STATE");
    }

    const updated = await prisma.$transaction(async (tx) => {
      const j = await tx.job.update({
        where: { id: job.id },
        data: {
          status: "QUEUED",
          runAt: new Date(),
          claimedBy: null,
          claimedAt: null,
          lockExpiresAt: null,
        },
      });
      if (job.status === "DEAD") {
        await tx.deadLetterEntry.update({ where: { jobId: job.id }, data: { resolved: true } }).catch(() => {});
      }
      await tx.jobLog.create({
        data: { jobId: job.id, level: "info", message: `Manually retried by user ${req.user.id}` },
      });
      return j;
    });

    res.json({ data: updated });
  } catch (err) {
    next(err);
  }
});

router.post("/:id/cancel", async (req, res, next) => {
  try {
    const job = await prisma.job.findFirst({
      where: { id: req.params.id, queue: { project: { orgId: req.user.orgId } } },
    });
    if (!job) throw new ApiError(404, "Job not found", "NOT_FOUND");
    if (["COMPLETED", "RUNNING"].includes(job.status)) {
      throw new ApiError(400, "Cannot cancel a completed or running job", "INVALID_STATE");
    }
    const updated = await prisma.job.update({ where: { id: job.id }, data: { status: "CANCELLED" } });
    res.json({ data: updated });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
