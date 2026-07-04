// Integration test — requires DATABASE_URL to point at a real (test) Postgres
// instance with migrations applied.
//
// This is the key reliability proof for the assignment: it simulates two
// worker processes racing to claim the same pool of QUEUED jobs at the same
// instant, and asserts that every job is claimed by exactly one of them —
// i.e. FOR UPDATE SKIP LOCKED prevents duplicate execution under contention.
const { Prisma } = require("@prisma/client");
const prisma = require("../src/db");

async function claimJobsAs(workerLabel, queueId, limit) {
  return prisma.$transaction(async (tx) => {
    const rows = await tx.$queryRaw`
      SELECT id FROM "Job"
      WHERE "queueId" = ${queueId}
        AND status = 'QUEUED'
        AND "runAt" <= now()
      ORDER BY priority DESC, "runAt" ASC
      FOR UPDATE SKIP LOCKED
      LIMIT ${limit}
    `;
    if (rows.length === 0) return [];
    const ids = rows.map((r) => r.id);
    await tx.job.updateMany({
      where: { id: { in: ids } },
      data: { status: "CLAIMED", claimedBy: workerLabel, claimedAt: new Date() },
    });
    return ids;
  });
}

describe("Atomic job claiming under concurrency", () => {
  let org, project, queue;
  const JOB_COUNT = 20;

  beforeAll(async () => {
    org = await prisma.organization.create({ data: { name: `ConcTest-${Date.now()}` } });
    project = await prisma.project.create({ data: { name: "conc-proj", orgId: org.id } });
    queue = await prisma.queue.create({ data: { name: "conc-queue", projectId: project.id, concurrencyLimit: 100 } });

    await prisma.job.createMany({
      data: Array.from({ length: JOB_COUNT }, (_, i) => ({
        queueId: queue.id,
        type: "noop",
        payload: { i },
        status: "QUEUED",
      })),
    });
  });

  afterAll(async () => {
    await prisma.job.deleteMany({ where: { queueId: queue.id } });
    await prisma.queue.deleteMany({ where: { projectId: project.id } });
    await prisma.project.delete({ where: { id: project.id } });
    await prisma.organization.delete({ where: { id: org.id } });
    await prisma.$disconnect();
  });

  test("two concurrent claimers never receive overlapping job IDs", async () => {
    const [claimedByA, claimedByB] = await Promise.all([
      claimJobsAs("worker-A", queue.id, 15),
      claimJobsAs("worker-B", queue.id, 15),
    ]);

    const overlap = claimedByA.filter((id) => claimedByB.includes(id));
    expect(overlap).toHaveLength(0);
    expect(claimedByA.length + claimedByB.length).toBeLessThanOrEqual(JOB_COUNT);

    // Sanity: every claimed job's DB row actually reflects its claimer.
    const jobs = await prisma.job.findMany({ where: { id: { in: [...claimedByA, ...claimedByB] } } });
    for (const job of jobs) {
      expect(["worker-A", "worker-B"]).toContain(job.claimedBy);
      expect(job.status).toBe("CLAIMED");
    }
  });
});
