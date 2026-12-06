/**
 * Vitest global setup: gives the integration tests a Postgres (TimescaleDB) and a Redis.
 *
 * - DATABASE_URL and REDIS_URL already set (CI's service containers, or your own servers):
 *   they are used as they are, and nothing is started.
 * - Otherwise, if Docker is running, throwaway containers are started here (only for whichever
 *   of the two is missing), their addresses are put in the environment the test files read, and
 *   they are removed when the run ends.
 * - No Docker, or UPM_TEST_CONTAINERS=0: nothing is started, and the integration tests skip
 *   themselves as before; the unit tests still run.
 *
 * Runs once, before any test file, in vitest's main process; the test workers start afterwards
 * and inherit the environment set here.
 */
import { GenericContainer, Wait, type StartedTestContainer } from "testcontainers";

// The same TimescaleDB build as CI and the compose files, so the Timescale-only paths are tested.
const POSTGRES_IMAGE = "timescale/timescaledb-ha:pg17";
const REDIS_IMAGE = "redis:7-alpine";

async function startPostgres(): Promise<{ container: StartedTestContainer; url: string }> {
  const container = await new GenericContainer(POSTGRES_IMAGE)
    .withEnvironment({ POSTGRES_USER: "upm", POSTGRES_PASSWORD: "upm", POSTGRES_DB: "upm_test" })
    .withExposedPorts(5432)
    // The image initialises the database with a temporary server, stops it and starts the real
    // one, so "ready" is logged twice; the first time the server is about to shut down again.
    .withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/, 2))
    .withStartupTimeout(180_000)
    .start();
  const url = `postgres://upm:upm@${container.getHost()}:${container.getMappedPort(5432)}/upm_test`;
  // Belt and braces: wait until a real query works, asked from inside the container.
  for (let attempt = 0; ; attempt++) {
    const { exitCode } = await container.exec(["psql", "-U", "upm", "-d", "upm_test", "-tAc", "SELECT 1"]);
    if (exitCode === 0) return { container, url };
    if (attempt >= 60) throw new Error("Postgres container never accepted a query");
    await new Promise((r) => setTimeout(r, 500));
  }
}

async function startRedis(): Promise<{ container: StartedTestContainer; url: string }> {
  const container = await new GenericContainer(REDIS_IMAGE)
    .withExposedPorts(6379)
    .withWaitStrategy(Wait.forLogMessage(/Ready to accept connections/))
    .start();
  return { container, url: `redis://${container.getHost()}:${container.getMappedPort(6379)}` };
}

export default async function setup() {
  const needDb = !process.env.DATABASE_URL;
  const needRedis = !process.env.REDIS_URL;
  if ((!needDb && !needRedis) || process.env.UPM_TEST_CONTAINERS === "0") return;

  const started: StartedTestContainer[] = [];
  const t = Date.now();
  try {
    const [db, redis] = await Promise.all([needDb ? startPostgres() : null, needRedis ? startRedis() : null]);
    if (db) {
      started.push(db.container);
      process.env.DATABASE_URL = db.url;
    }
    if (redis) {
      started.push(redis.container);
      process.env.REDIS_URL = redis.url;
    }
    console.log(`test databases: started ${started.length} container(s) in ${((Date.now() - t) / 1000).toFixed(0)} s`);
  } catch (err) {
    await Promise.all(started.map((c) => c.stop().catch(() => {})));
    console.warn(`test databases: could not start containers (is Docker running?), so integration tests will skip. ${(err as Error).message}`);
    return;
  }

  return async () => {
    await Promise.all(started.map((c) => c.stop()));
  };
}
