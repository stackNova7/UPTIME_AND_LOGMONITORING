import pg from "pg";
import { afterAll, describe, expect, it } from "vitest";
import { createDb, sql } from "./index.js";

const url = process.env.DATABASE_URL;
const d = url ? describe : describe.skip;

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

d("database pool (real Postgres)", () => {
  const { db, pool } = createDb(url ?? "postgres://unused");
  const admin = new pg.Client({ connectionString: url });
  afterAll(async () => {
    await admin.end().catch(() => {});
    await pool.end();
  });

  // Postgres drops connections when it restarts or recovers from a crash. node-postgres reports
  // that as an 'error' event; with nobody listening, Node ends the whole process. That is how a
  // short database restart took the worker down.
  it("survives the database dropping a connection, in use or idle, and keeps working", async () => {
    await admin.connect();
    const terminate = (pid: number) => admin.query("SELECT pg_terminate_backend($1)", [pid]);

    // A connection that is checked out, like one inside a transaction.
    const busy = await pool.connect();
    const busyPid = (await busy.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0]!.pid;
    await terminate(busyPid);
    await pause(200); // the 'error' event arrives when the socket closes
    await expect(busy.query("SELECT 1")).rejects.toThrow();
    busy.release(true);

    // A connection resting in the pool.
    const idle = await pool.connect();
    const idlePid = (await idle.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0]!.pid;
    idle.release();
    await terminate(idlePid);
    await pause(200);

    // The pool replaces what it lost.
    const { rows } = await db.execute<{ ok: number }>(sql`SELECT 1 AS ok`);
    expect(rows[0]!.ok).toBe(1);
  });
});
