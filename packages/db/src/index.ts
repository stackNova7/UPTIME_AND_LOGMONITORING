import { drizzle } from "drizzle-orm/node-postgres";
import pg from "pg";
import * as schema from "./schema.js";

export * from "./schema.js";
export { schema };
export { runMigrations } from "./migrate.js";
export { authSecretProblem, intFromEnv } from "./env.js";

export type Db = ReturnType<typeof createDb>["db"];

export function createDb(connectionString: string) {
  const pool = new pg.Pool({ connectionString, max: 10 });
  // Postgres drops connections when it restarts or recovers from a crash. node-postgres reports a
  // dropped connection as an 'error' event: on the pool for one resting in it, on the client for
  // one in use. With no listener, Node ends the process, which took the worker down when the
  // database recovered from a crash. Listening is enough: the query in flight has already
  // failed (and is retried or logged by its caller), and the pool replaces the lost connection.
  const lost = (err: Error) => console.error(`database connection lost: ${err.message}`);
  pool.on("error", lost);
  pool.on("connect", (client) => client.on("error", lost));
  const db = drizzle(pool, { schema });
  return { db, pool };
}

// Re-exported so apps use the exact drizzle-orm instance the schema was built with
// (a second copy in node_modules breaks SQL/column type compatibility).
export { and, asc, desc, eq, inArray, isNull, lte, sql } from "drizzle-orm";
export type { SQL } from "drizzle-orm";
