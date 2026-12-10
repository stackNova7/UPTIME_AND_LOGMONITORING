import { Queue, Worker } from "bullmq";
import { Redis } from "ioredis";
import { createDb, intFromEnv, runMigrations } from "@upm/db";
import { createSender, dispatchPending } from "./notify.js";
import { processCheck } from "./processor.js";
import { purgeOldLogs } from "./retention.js";
import { schedulerTick } from "./scheduler.js";
import { detectLogSpikes } from "./spikes.js";

const databaseUrl = process.env.DATABASE_URL;
const redisUrl = process.env.REDIS_URL;
if (!databaseUrl || !redisUrl) throw new Error("DATABASE_URL and REDIS_URL are required");

// WORKER_ROLE: "all" (default) | "scheduler" | "worker". Same image, different entrypoint role.
const role = process.env.WORKER_ROLE ?? "all";
if (!["all", "scheduler", "worker"].includes(role)) throw new Error(`WORKER_ROLE must be all, scheduler or worker, got "${role}"`);
const concurrency = intFromEnv("WORKER_CONCURRENCY", 20, 1, 1000);
const tickMs = intFromEnv("SCHEDULER_TICK_MS", 1000, 100, 60_000);
const QUEUE = process.env.QUEUE_NAME ?? "checks";
const DEAD_QUEUE = `${QUEUE}-dead`;
const ATTEMPTS = 3;
const lockDuration = intFromEnv("LOCK_DURATION_MS", 30_000, 100, 600_000);
const stalledInterval = intFromEnv("STALLED_INTERVAL_MS", 30_000, 100, 600_000);
const logDays = intFromEnv("LOG_RETENTION_DAYS", 14, 1, 3650);
const certWarnDays = intFromEnv("CERT_WARN_DAYS", 14, 1, 90);
// Error spikes in logs: at least this many errors in 5 minutes (0 turns spike alerts off), and
// at least this many times the normal rate.
const spikeMinErrors = intFromEnv("LOG_SPIKE_MIN_ERRORS", 10, 0, 1_000_000);
const spikeFactor = intFromEnv("LOG_SPIKE_FACTOR", 5, 2, 100);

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
let spikeTimer: NodeJS.Timeout | undefined;
let worker: Worker | undefined;

if (role === "all" || role === "scheduler") {
  // Log retention rides along with the scheduler role; running it twice is harmless.
  const purge = async () => {
    try {
      const { droppedChunks, deletedRows } = await purgeOldLogs(db, logDays);
      if (droppedChunks || deletedRows) {
        console.log(`retention: dropped ${droppedChunks} chunks and deleted ${deletedRows} log entries older than ${logDays} days`);
      }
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

  if (spikeMinErrors > 0) {
    let detecting = false;
    spikeTimer = setInterval(async () => {
      if (detecting) return;
      detecting = true;
      try {
        const s = await detectLogSpikes(db, { minErrors: spikeMinErrors, factor: spikeFactor });
        if (s.opened || s.resolved) console.log(`log spikes: ${JSON.stringify(s)}`);
      } catch (err) {
        console.error("log spike detection failed", err);
      } finally {
        detecting = false;
      }
    }, 60_000);
  }
}

if (role === "all" || role === "worker") {
  worker = new Worker(QUEUE, (job) =>
    processCheck(
      db,
      job.data,
      undefined,
      {},
      (orgId, event) => connection.publish(`live:${orgId}`, JSON.stringify(event)),
      { warnDays: certWarnDays },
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
  if (spikeTimer) clearInterval(spikeTimer);
  await worker?.close();
  await queue.close();
  await deadQueue.close();
  await connection.quit();
  await pool.end();
  process.exit(0);
}
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
