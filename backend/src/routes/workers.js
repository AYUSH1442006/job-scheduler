const express = require("express");
const { z } = require("zod");
const prisma = require("../db");
const { validate } = require("../middleware/validate");

const router = express.Router();

// Workers self-register on boot (no org scoping needed here since worker auth
// uses a project API key in production; simplified for this assignment to
// reuse the same JWT auth as the dashboard for consistency).
const registerSchema = z.object({
  hostname: z.string(),
  pid: z.number().int(),
  queuesWatched: z.array(z.string()).default([]),
});

router.post("/register", validate(registerSchema), async (req, res, next) => {
  try {
    const worker = await prisma.worker.create({ data: req.body });
    res.status(201).json({ data: worker });
  } catch (err) {
    next(err);
  }
});

const heartbeatSchema = z.object({
  activeJobs: z.number().int().min(0).default(0),
  cpuLoad: z.number().optional(),
  memMb: z.number().optional(),
});

router.post("/:id/heartbeat", validate(heartbeatSchema), async (req, res, next) => {
  try {
    const hb = await prisma.workerHeartbeat.create({
      data: { workerId: req.params.id, ...req.body },
    });
    res.status(201).json({ data: hb });
  } catch (err) {
    next(err);
  }
});

router.patch("/:id/status", async (req, res, next) => {
  try {
    const { status } = req.body; // ONLINE | DRAINING | OFFLINE
    const worker = await prisma.worker.update({
      where: { id: req.params.id },
      data: { status, stoppedAt: status === "OFFLINE" ? new Date() : undefined },
    });
    res.json({ data: worker });
  } catch (err) {
    next(err);
  }
});

// Lists workers with their most recent heartbeat, so the dashboard can flag
// stale/dead workers (no heartbeat in > N seconds).
router.get("/", async (req, res, next) => {
  try {
    const workers = await prisma.worker.findMany({
      orderBy: { startedAt: "desc" },
      include: { heartbeats: { orderBy: { createdAt: "desc" }, take: 1 } },
    });
    res.json({ data: workers });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
