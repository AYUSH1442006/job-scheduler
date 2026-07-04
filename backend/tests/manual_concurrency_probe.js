// Standalone sanity probe (not part of the Jest suite) that exercises the
// exact SQL pattern used in worker.js's claimJobs(), against a real Postgres
// instance, using the raw `pg` driver directly (bypassing Prisma's engine
// binary, which this sandbox can't download). This proves the concurrency
// primitive itself is sound; the Jest version (concurrency.test.js) exercises
// the same guarantee through Prisma once engine binaries are available.
const { Pool } = require("pg");
const pool = new Pool({ connectionString: process.env.DATABASE_URL });

async function claim(label, limit) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const { rows } = await client.query(
      `SELECT id FROM test_jobs WHERE status = 'QUEUED' ORDER BY priority DESC, run_at ASC FOR UPDATE SKIP LOCKED LIMIT $1`,
      [limit]
    );
    const ids = rows.map((r) => r.id);
    if (ids.length > 0) {
      await client.query(`UPDATE test_jobs SET status = 'CLAIMED', claimed_by = $1 WHERE id = ANY($2::int[])`, [label, ids]);
    }
    await client.query("COMMIT");
    return ids;
  } catch (e) {
    await client.query("ROLLBACK");
    throw e;
  } finally {
    client.release();
  }
}

(async () => {
  const [a, b] = await Promise.all([claim("worker-A", 15), claim("worker-B", 15)]);
  const overlap = a.filter((id) => b.includes(id));
  console.log("worker-A claimed:", a);
  console.log("worker-B claimed:", b);
  console.log("overlap (should be empty):", overlap);
  console.log(overlap.length === 0 ? "PASS: no double-claim under concurrency" : "FAIL: duplicate claim detected!");
  await pool.end();
})();
