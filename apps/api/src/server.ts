import { createDb, runMigrations } from "@upm/db";
import { createAuth } from "./auth.js";
import { buildApp } from "./app.js";

const databaseUrl = process.env.DATABASE_URL;
const secret = process.env.BETTER_AUTH_SECRET;
if (!databaseUrl || !secret) throw new Error("DATABASE_URL and BETTER_AUTH_SECRET are required");

const port = Number(process.env.PORT ?? 3000);
const { db, pool } = createDb(databaseUrl);
await runMigrations(pool);

const trustedOrigins = (process.env.TRUSTED_ORIGINS ?? "").split(",").map((o) => o.trim()).filter(Boolean);
const auth = createAuth(db, { secret, baseURL: process.env.BETTER_AUTH_URL ?? `http://localhost:${port}`, trustedOrigins });
const app = buildApp(db, auth, { redisUrl: process.env.REDIS_URL });

const close = async () => {
  await app.close();
  await pool.end();
  process.exit(0);
};
process.on("SIGTERM", close);
process.on("SIGINT", close);

await app.listen({ port, host: "0.0.0.0" });
