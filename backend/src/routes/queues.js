const express = require("express");
const { z } = require("zod");
const prisma = require("../db");
const { validate } = require("../middleware/validate");
const { ApiError } = require("../middleware/errorHandler");

const router = express.Router();

// Ensures the caller's org actually owns the project before touching its queues.
async function assertProjectOwnership(projectId, orgId) {
  const project = await prisma.project.findFirst({ where: { id: projectId, orgId } });
  if (!project) throw new ApiError(404, "Project not found", "NOT_FOUND");
  return project;
}

const createSchema = z.object({
  projectId: z.string().uuid(),
  name: z.string().min(1),
  priority: z.number().int().default(0),
  concurrencyLimit: z.number().int().min(1).default(5),
  visibilityTimeoutSec: z.number().int().min(5).default(300),
  retryPolicy: z
    .object({
      strategy: z.enum(["FIXED", "LINEAR", "EXPONENTIAL"]).default("EXPONENTIAL"),
      maxAttempts: z.number().int().min(1).default(5),
      baseDelaySec: z.number().int().min(1).default(30),
      maxDelaySec: z.number().int().min(1).default(3600),
      multiplier: z.number().min(1).default(2.0),
    })
    .optional(),
});

router.post("/", validate(createSchema), async (req, res, next) => {
  try {
    const { projectId, name, priority, concurrencyLimit, visibilityTimeoutSec, retryPolicy } = req.body;
    await assertProjectOwnership(projectId, req.user.orgId);

    let retryPolicyId;
if (retryPolicy) {
  const policy = await prisma.retryPolicy.create({
    data: { name: `${name}-policy`, ...retryPolicy },
  });
  retryPolicyId = policy.id;
}

const queue = await prisma.queue.create({
  data: {
    projectId,
    name,
    priority,
    concurrencyLimit,
    visibilityTimeoutSec,
    retryPolicyId,
  },
  include: { retryPolicy: true },
});
    res.status(201).json({ data: queue });
  } catch (err) {
    if (err.code === "P2002") return next(new ApiError(409, "Queue name already exists in project", "DUPLICATE"));
    next(err);
  }
});

router.get("/", async (req, res, next) => {
  try {
    const { projectId } = req.query;
    if (!projectId) throw new ApiError(400, "projectId query param required", "MISSING_PARAM");
    await assertProjectOwnership(projectId, req.user.orgId);

    const queues = await prisma.queue.findMany({
      where: { projectId },
      include: { retryPolicy: true },
      orderBy: { priority: "desc" },
    });
    res.json({ data: queues });
  } catch (err) {
    next(err);
  }
});

router.patch("/:id/pause", async (req, res, next) => {
  try {
    const queue = await updateQueuePauseState(req, true);
    res.json({ data: queue });
  } catch (err) {
    next(err);
  }
});

router.patch("/:id/resume", async (req, res, next) => {
  try {
    const queue = await updateQueuePauseState(req, false);
    res.json({ data: queue });
  } catch (err) {
    next(err);
  }
});

async function updateQueuePauseState(req, isPaused) {
  const queue = await prisma.queue.findUnique({ where: { id: req.params.id }, include: { project: true } });
  if (!queue || queue.project.orgId !== req.user.orgId) {
    throw new ApiError(404, "Queue not found", "NOT_FOUND");
  }
  return prisma.queue.update({ where: { id: queue.id }, data: { isPaused } });
}

// Aggregate statistics: job counts by status + rough throughput over last hour.
router.get("/:id/stats", async (req, res, next) => {
  try {
    const queue = await prisma.queue.findUnique({ where: { id: req.params.id }, include: { project: true } });
    if (!queue || queue.project.orgId !== req.user.orgId) {
      throw new ApiError(404, "Queue not found", "NOT_FOUND");
    }

    const statusCounts = await prisma.job.groupBy({
      by: ["status"],
      where: { queueId: queue.id },
      _count: { _all: true },
    });

    const oneHourAgo = new Date(Date.now() - 60 * 60 * 1000);
    const completedLastHour = await prisma.job.count({
      where: { queueId: queue.id, status: "COMPLETED", completedAt: { gte: oneHourAgo } },
    });

    res.json({
      data: {
        queueId: queue.id,
        statusCounts: Object.fromEntries(statusCounts.map((s) => [s.status, s._count._all])),
        throughputLastHour: completedLastHour,
      },
    });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
