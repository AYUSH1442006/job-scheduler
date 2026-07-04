require("dotenv").config();
const os = require("os");
const { Prisma } = require("@prisma/client");
const prisma = require("./db");
const logger = require("./lib/logger");
const { getHandler } = require("./jobs/handlers");
const { computeRetryDelaySec } = require("./lib/retry");

const CONCURRENCY = parseInt(process.env.WORKER_CONCURRENCY || "5");
const POLL_INTERVAL_MS = parseInt(process.env.WORKER_POLL_INTERVAL_MS || "1000");
const HEARTBEAT_INTERVAL_MS = parseInt(process.env.WORKER_HEARTBEAT_INTERVAL_MS || "5000");

let workerId = null;
let draining = false;
let shuttingDown = false;
const activeJobs = new Map(); // jobId -> Promise

// ---------------------------------------------------------------------------
// STARTUP
// ---------------------------------------------------------------------------
async function registerWorker() {
  const worker = await prisma.worker.create({
    data: { hostname: os.hostname(), pid: process.pid, status: "ONLINE", queuesWatched: [] },
  });
  workerId = worker.id;
  logger.info(`Worker registered: ${workerId} (pid ${process.pid})`);
}

// ---------------------------------------------------------------------------
// ATOMIC CLAIM — the crux of the reliability guarantee.
// SELECT ... FOR UPDATE SKIP LOCKED means: if two worker processes race for
// the same rows at the same instant, Postgres hands each worker a disjoint
// set of jobs instead of blocking or double-assigning. This is what makes
// "exactly one worker executes a given job" true without any external lock
// manager (e.g. Redis/Zookeeper).
// ---------------------------------------------------------------------------
async function claimJobs(freeSlots) {
  if (freeSlots <= 0) return [];

  const activeQueues = await prisma.queue.findMany({
    where: { isPaused: false },
    select: { id: true, concurrencyLimit: true },
  });
  if (activeQueues.length === 0) return [];

  // Respect each queue's own concurrency limit by checking how many of ITS
  // jobs are already RUNNING/CLAIMED cluster-wide (not just on this worker).
  const runningCounts = await prisma.job.groupBy({
    by: ["queueId"],
    where: { queueId: { in: activeQueues.map((q) => q.id) }, status: { in: ["CLAIMED", "RUNNING"] } },
    _count: { _all: true },
  });
  const runningByQueue = Object.fromEntries(runningCounts.map((r) => [r.queueId, r._count._all]));

  const eligibleQueueIds = activeQueues
    .filter((q) => (runningByQueue[q.id] || 0) < q.concurrencyLimit)
    .map((q) => q.id);
  if (eligibleQueueIds.length === 0) return [];

  return prisma.$transaction(async (tx) => {
    const rows = await tx.$queryRaw`
      SELECT id FROM "Job"
      WHERE "queueId" IN (${Prisma.join(eligibleQueueIds)})
        AND status = 'QUEUED'
        AND "runAt" <= now()
      ORDER BY priority DESC, "runAt" ASC
      FOR UPDATE SKIP LOCKED
      LIMIT ${freeSlots}
    `;
    if (rows.length === 0) return [];

    const ids = rows.map((r) => r.id);
    await tx.job.updateMany({
      where: { id: { in: ids } },
      data: {
        status: "CLAIMED",
        claimedBy: workerId,
        claimedAt: new Date(),
        // visibility timeout: if we crash before finishing, the scheduler's
        // reclaim loop will put this job back in QUEUED after this passes.
        lockExpiresAt: new Date(Date.now() + 5 * 60 * 1000),
      },
    });
    return tx.job.findMany({ where: { id: { in: ids } }, include: { retryPolicy: true, queue: true } });
  });
}

// ---------------------------------------------------------------------------
// EXECUTION
// ---------------------------------------------------------------------------
async function executeJob(job) {
  const attemptNo = job.attemptCount + 1;
  const startedAt = new Date();

  await prisma.$transaction([
    prisma.job.update({
      where: { id: job.id },
      data: {
        status: "RUNNING",
        startedAt: job.startedAt || startedAt,
        attemptCount: attemptNo,
        lockExpiresAt: new Date(Date.now() + (job.queue.visibilityTimeoutSec || 300) * 1000),
      },
    }),
    prisma.jobExecution.create({
      data: { jobId: job.id, attemptNo, workerId, status: "RUNNING", startedAt },
    }),
  ]);

  const handler = getHandler(job.type);
  try {
    const result = await handler(job.payload, { jobId: job.id, attemptNo });
    const finishedAt = new Date();

    await prisma.$transaction([
      prisma.job.update({
        where: { id: job.id },
        data: { status: "COMPLETED", completedAt: finishedAt, claimedBy: null, lockExpiresAt: null },
      }),
      prisma.jobExecution.updateMany({
        where: { jobId: job.id, attemptNo },
        data: { status: "COMPLETED", finishedAt, durationMs: finishedAt - startedAt },
      }),
      prisma.jobLog.create({
        data: { jobId: job.id, level: "info", message: `Completed on attempt ${attemptNo}: ${JSON.stringify(result)}` },
      }),
    ]);
    logger.info(`Job ${job.id} completed (attempt ${attemptNo})`);
  } catch (err) {
    await handleFailure(job, attemptNo, startedAt, err);
  }
}

async function handleFailure(job, attemptNo, startedAt, err) {
  const finishedAt = new Date();
  const maxAttempts = job.maxAttempts || (job.retryPolicy && job.retryPolicy.maxAttempts) || 5;
  const permanentlyFailed = attemptNo >= maxAttempts;

  const ops = [
    prisma.jobExecution.updateMany({
      where: { jobId: job.id, attemptNo },
      data: {
        status: permanentlyFailed ? "DEAD" : "FAILED",
        finishedAt,
        durationMs: finishedAt - startedAt,
        errorMessage: err.message,
        errorStack: err.stack,
      },
    }),
    prisma.jobLog.create({
      data: { jobId: job.id, level: "error", message: `Attempt ${attemptNo} failed: ${err.message}` },
    }),
  ];

  if (permanentlyFailed) {
    ops.push(
      prisma.job.update({
        where: { id: job.id },
        data: { status: "DEAD", claimedBy: null, lockExpiresAt: null },
      }),
      prisma.deadLetterEntry.create({
        data: {
          jobId: job.id,
          reason: `Exceeded max attempts (${maxAttempts}): ${err.message}`,
          finalPayload: job.payload,
        },
      })
    );
    logger.error(`Job ${job.id} moved to DLQ after ${attemptNo} attempts`);
  } else {
    const delaySec = computeRetryDelaySec(job.retryPolicy, attemptNo);
    const runAt = new Date(Date.now() + delaySec * 1000);
    ops.push(
      prisma.job.update({
        where: { id: job.id },
        data: { status: "FAILED", runAt, claimedBy: null, lockExpiresAt: null },
      })
    );
    logger.warn(`Job ${job.id} attempt ${attemptNo} failed, retrying in ${delaySec}s`);
  }

  await prisma.$transaction(ops);
}

// ---------------------------------------------------------------------------
// MAIN LOOP
// ---------------------------------------------------------------------------
async function pollLoop() {
  while (!shuttingDown) {
    try {
      if (!draining) {
        const freeSlots = CONCURRENCY - activeJobs.size;
        const jobs = await claimJobs(freeSlots);
        for (const job of jobs) {
          const p = executeJob(job)
            .catch((e) => logger.error(`Unhandled execution error for job ${job.id}: ${e.message}`))
            .finally(() => activeJobs.delete(job.id));
          activeJobs.set(job.id, p);
        }
      }
    } catch (err) {
      logger.error(`Poll loop error: ${err.message}`);
    }
    await sleep(POLL_INTERVAL_MS);
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// ---------------------------------------------------------------------------
// HEARTBEATS — also used by the API's dashboard to detect dead workers
// (no heartbeat row in > 3x the heartbeat interval implies a crash).
// ---------------------------------------------------------------------------
function startHeartbeat() {
  return setInterval(async () => {
    try {
      const mem = process.memoryUsage().rss / 1024 / 1024;
      const [load1] = os.loadavg();
      await prisma.workerHeartbeat.create({
        data: { workerId, activeJobs: activeJobs.size, cpuLoad: load1, memMb: mem },
      });
    } catch (err) {
      logger.error(`Heartbeat failed: ${err.message}`);
    }
  }, HEARTBEAT_INTERVAL_MS);
}

// ---------------------------------------------------------------------------
// GRACEFUL SHUTDOWN — stop claiming new work, let in-flight jobs finish
// (bounded by a timeout so a hung job can't block deploys forever), then
// mark the worker OFFLINE.
// ---------------------------------------------------------------------------
async function gracefulShutdown(signal) {
  if (shuttingDown) return;
  logger.info(`Received ${signal}, draining worker ${workerId}...`);
  draining = true;
  await prisma.worker.update({ where: { id: workerId }, data: { status: "DRAINING" } }).catch(() => {});

  const DRAIN_TIMEOUT_MS = 30000;
  const timeout = new Promise((resolve) => setTimeout(resolve, DRAIN_TIMEOUT_MS));
  await Promise.race([Promise.all(activeJobs.values()), timeout]);

  if (activeJobs.size > 0) {
    logger.warn(`Drain timeout hit with ${activeJobs.size} job(s) still running; they'll be reclaimed via lock expiry`);
  }

  shuttingDown = true;
  await prisma.worker.update({
    where: { id: workerId },
    data: { status: "OFFLINE", stoppedAt: new Date() },
  }).catch(() => {});
  await prisma.$disconnect();
  logger.info("Worker shut down cleanly.");
  process.exit(0);
}

// ---------------------------------------------------------------------------
// BOOT
// ---------------------------------------------------------------------------
(async function main() {
  await registerWorker();
  const hbTimer = startHeartbeat();
  process.on("SIGTERM", () => gracefulShutdown("SIGTERM").finally(() => clearInterval(hbTimer)));
  process.on("SIGINT", () => gracefulShutdown("SIGINT").finally(() => clearInterval(hbTimer)));
  pollLoop();
})();
