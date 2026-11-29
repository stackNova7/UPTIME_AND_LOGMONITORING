import { createDb } from "./index.js";

const url = process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_URL is required");

const { pool } = createDb(url);
const { runMigrations } = await import("./migrate.js");
const applied = await runMigrations(pool);
console.log(applied.length ? `applied: ${applied.join(", ")}` : "up to date");
await pool.end();
