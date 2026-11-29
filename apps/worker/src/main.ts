import { Queue, Worker } from "bullmq";
import { Redis } from "ioredis";
import { createDb, runMigrations } from "@upm/db";
import { processCheck } from "./processor.js";
import { schedulerTick } from "./scheduler.js";

const databaseUrl = process.env.DATABASE_URL;
const redisUrl = process.env.REDIS_URL;
if (!databaseUrl || !redisUrl) throw new Error("DATABASE_URL and REDIS_URL are required");

// WORKER_ROLE: "all" (default) | "scheduler" | "worker". Same image, different entrypoint role.
const role = process.env.WORKER_ROLE ?? "all";
const concurrency = Number(process.env.WORKER_CONCURRENCY ?? 20);
const tickMs = Number(process.env.SCHEDULER_TICK_MS ?? 1000);
const QUEUE = "checks";

const { db, pool } = createDb(databaseUrl);
await runMigrations(pool);

const connection = new Redis(redisUrl, { maxRetriesPerRequest: null });
const queue = new Queue(QUEUE, {
  connection,
  defaultJobOptions: {
    attempts: 3,
    backoff: { type: "exponential", delay: 2000 },
    removeOnComplete: { age: 3600, count: 1000 },
    removeOnFail: { age: 24 * 3600 },
  },
});

let timer: NodeJS.Timeout | undefined;
let worker: Worker | undefined;

if (role === "all" || role === "scheduler") {
  let running = false;
  timer = setInterval(async () => {
    if (running) return; // never overlap ticks
    running = true;
    try {
      const n = await schedulerTick(db, queue);
      if (n > 0) console.log(`scheduler: enqueued ${n}`);
    } catch (err) {
      console.error("scheduler tick failed", err);
    } finally {
      running = false;
    }
  }, tickMs);
}

if (role === "all" || role === "worker") {
  worker = new Worker(QUEUE, (job) => processCheck(db, job.data.monitorId), {
    connection: connection.duplicate(),
    concurrency,
  });
  worker.on("failed", (job, err) => console.error(`job ${job?.id} failed`, err));
}

console.log(`worker started (role=${role}, concurrency=${concurrency})`);

async function shutdown() {
  if (timer) clearInterval(timer);
  await worker?.close();
  await queue.close();
  await connection.quit();
  await pool.end();
  process.exit(0);
}
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
