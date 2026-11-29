import { Queue, Worker } from "bullmq";
import { Redis } from "ioredis";
import { createDb, runMigrations } from "@upm/db";
import { createSender, dispatchPending } from "./notify.js";
import { processCheck } from "./processor.js";
import { purgeOldLogs } from "./retention.js";
import { schedulerTick } from "./scheduler.js";

const databaseUrl = process.env.DATABASE_URL;
const redisUrl = process.env.REDIS_URL;
if (!databaseUrl || !redisUrl) throw new Error("DATABASE_URL and REDIS_URL are required");

// WORKER_ROLE: "all" (default) | "scheduler" | "worker". Same image, different entrypoint role.
const role = process.env.WORKER_ROLE ?? "all";
const concurrency = Number(process.env.WORKER_CONCURRENCY ?? 20);
const tickMs = Number(process.env.SCHEDULER_TICK_MS ?? 1000);
const QUEUE = process.env.QUEUE_NAME ?? "checks";
const DEAD_QUEUE = `${QUEUE}-dead`;
const ATTEMPTS = 3;
const lockDuration = Number(process.env.LOCK_DURATION_MS ?? 30_000);
const stalledInterval = Number(process.env.STALLED_INTERVAL_MS ?? 30_000);

const { db, pool } = createDb(databaseUrl);
await runMigrations(pool);

const connection = new Redis(redisUrl, { maxRetriesPerRequest: null });
const queue = new Queue(QUEUE, {
  connection,
  defaultJobOptions: {
    attempts: ATTEMPTS,
    backoff: { type: "exponential", delay: 2000 },
    removeOnComplete: { age: 3600, count: 1000 },
    removeOnFail: { age: 24 * 3600 },
  },
});

// Jobs that exhaust their retries are copied here so they can be inspected or replayed.
const deadQueue = new Queue(DEAD_QUEUE, { connection });

let timer: NodeJS.Timeout | undefined;
let retentionTimer: NodeJS.Timeout | undefined;
let dispatchTimer: NodeJS.Timeout | undefined;
let worker: Worker | undefined;

if (role === "all" || role === "scheduler") {
  // Log retention rides along with the scheduler role; running it twice is harmless.
  const logDays = Number(process.env.LOG_RETENTION_DAYS ?? 14);
  const purge = async () => {
    try {
      const n = await purgeOldLogs(db, logDays);
      if (n > 0) console.log(`retention: deleted ${n} log entries older than ${logDays} days`);
    } catch (err) {
      console.error("log retention failed", err);
    }
  };
  void purge();
  retentionTimer = setInterval(purge, 3600_000);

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

if (role === "all" || role === "scheduler") {
  const send = createSender();
  let dispatching = false;
  dispatchTimer = setInterval(async () => {
    if (dispatching) return;
    dispatching = true;
    try {
      const s = await dispatchPending(db, send);
      if (s.sent || s.retrying || s.failed) console.log(`notifications: ${JSON.stringify(s)}`);
    } catch (err) {
      console.error("notification dispatch failed", err);
    } finally {
      dispatching = false;
    }
  }, 2000);
}

if (role === "all" || role === "worker") {
  worker = new Worker(QUEUE, (job) =>
    processCheck(db, job.data, undefined, {}, (orgId, event) =>
      connection.publish(`live:${orgId}`, JSON.stringify(event)),
    ), {
    connection: connection.duplicate(),
    concurrency,
    lockDuration,
    stalledInterval,
  });
  worker.on("failed", async (job, err) => {
    console.error(`job ${job?.id} failed (attempt ${job?.attemptsMade}/${ATTEMPTS})`, err);
    if (job && job.attemptsMade >= ATTEMPTS) {
      await deadQueue
        .add("dead", { ...job.data, error: err.message }, { jobId: `${job.id}` })
        .catch((e) => console.error("dead-letter failed", e));
    }
  });
}

console.log(`worker started (role=${role}, concurrency=${concurrency})`);

async function shutdown() {
  if (timer) clearInterval(timer);
  if (retentionTimer) clearInterval(retentionTimer);
  if (dispatchTimer) clearInterval(dispatchTimer);
  await worker?.close();
  await queue.close();
  await deadQueue.close();
  await connection.quit();
  await pool.end();
  process.exit(0);
}
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
