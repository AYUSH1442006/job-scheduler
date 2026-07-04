require("dotenv").config();
const express = require("express");
const cors = require("cors");
const rateLimit = require("express-rate-limit");

const prisma = require("./db");
const logger = require("./lib/logger");
const { nextRunFrom } = require("./lib/cron");
const { authenticate } = require("./middleware/auth");
const { errorHandler } = require("./middleware/errorHandler");

const authRoutes = require("./routes/auth");
const projectRoutes = require("./routes/projects");
const queueRoutes = require("./routes/queues");
const jobRoutes = require("./routes/jobs");
const workerRoutes = require("./routes/workers");
const dlqRoutes = require("./routes/dlq");

const app = express();
app.use(cors());
app.use(express.json());

// Basic API-wide rate limiting (bonus requirement). Per-queue throttling could
// be layered on top by keying on queueId inside route handlers.
app.use(
  rateLimit({
    windowMs: 60 * 1000,
    limit: 300,
    standardHeaders: true,
    legacyHeaders: false,
  })
);

app.use((req, res, next) => {
  logger.info(`${req.method} ${req.path}`);
  next();
});

app.get("/health", (req, res) => res.json({ status: "ok", time: new Date().toISOString() }));

app.use("/api/auth", authRoutes);
app.use("/api/projects", authenticate, projectRoutes);
app.use("/api/queues", authenticate, queueRoutes);
app.use("/api/jobs", authenticate, jobRoutes);
app.use("/api/workers", authenticate, workerRoutes);
app.use("/api/dlq", authenticate, dlqRoutes);

app.use(errorHandler);

// ---------------------------------------------------------------------------
// SCHEDULER LOOP (in-process, single responsibility: promote due jobs)
// Runs independently of workers. Workers only ever claim status=QUEUED jobs;
// this loop's job is purely to flip SCHEDULED -> QUEUED once runAt has passed,
// and to materialize new Job rows from ScheduledJob (cron) definitions.
// ---------------------------------------------------------------------------
async function promoteDueScheduledInstances() {
  const now = new Date();
  // FAILED here means "waiting between retry attempts" (see JobStatus enum) —
  // it gets promoted back to QUEUED exactly like an initial SCHEDULED job once
  // its (backoff-computed) runAt has passed.
  const { count } = await prisma.job.updateMany({
    where: { status: { in: ["SCHEDULED", "FAILED"] }, runAt: { lte: now } },
    data: { status: "QUEUED" },
  });
  if (count > 0) logger.info(`Promoted ${count} scheduled/retry job(s) to QUEUED`);
}

async function fireDueCronDefinitions() {
  const now = new Date();
  const due = await prisma.scheduledJob.findMany({
    where: { isActive: true, nextRunAt: { lte: now } },
  });

  for (const def of due) {
    await prisma.$transaction(async (tx) => {
      await tx.job.create({
        data: {
          queueId: def.queueId,
          type: def.type,
          payload: def.payload,
          jobKind: "RECURRING",
          status: "QUEUED",
          scheduledJobId: def.id,
        },
      });
      await tx.scheduledJob.update({
        where: { id: def.id },
        data: { lastRunAt: now, nextRunAt: nextRunFrom(def.cronExpr, now) },
      });
    });
    logger.info(`Fired recurring job "${def.name}" (${def.id})`);
  }
}

// Also reclaims jobs whose visibility timeout expired (worker likely crashed
// mid-execution without heartbeating) so they aren't lost forever.
async function reclaimTimedOutJobs() {
  const now = new Date();
  const { count } = await prisma.job.updateMany({
    where: { status: { in: ["CLAIMED", "RUNNING"] }, lockExpiresAt: { lt: now } },
    data: { status: "QUEUED", claimedBy: null, claimedAt: null, lockExpiresAt: null },
  });
  if (count > 0) logger.warn(`Reclaimed ${count} job(s) from stalled/crashed workers`);
}

function startSchedulerLoop() {
  setInterval(() => {
    promoteDueScheduledInstances().catch((e) => logger.error("promote error", e));
    fireDueCronDefinitions().catch((e) => logger.error("cron fire error", e));
    reclaimTimedOutJobs().catch((e) => logger.error("reclaim error", e));
  }, 2000);
}

// Guarded so `require("./index")` from tests (via supertest) doesn't also
// bind a port or spin up the interval loop — tests exercise the app in-memory.
if (require.main === module) {
  const PORT = process.env.PORT || 4000;
  app.listen(PORT, () => {
    logger.info(`API server listening on :${PORT}`);
    startSchedulerLoop();
  });
}

module.exports = app;
