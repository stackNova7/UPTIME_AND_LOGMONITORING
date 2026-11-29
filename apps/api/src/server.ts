import { authSecretProblem, createDb, intFromEnv, runMigrations } from "@upm/db";
import { createAuth } from "./auth.js";
import { buildApp } from "./app.js";

const databaseUrl = process.env.DATABASE_URL;
const secret = process.env.BETTER_AUTH_SECRET;
if (!databaseUrl || !secret) throw new Error("DATABASE_URL and BETTER_AUTH_SECRET are required");

const port = intFromEnv("PORT", 3000, 1, 65535);
const baseURL = process.env.BETTER_AUTH_URL ?? `http://localhost:${port}`;
const secretProblem = authSecretProblem(secret, baseURL);
if (secretProblem) throw new Error(secretProblem);
const logIngestPerMinute = intFromEnv("LOG_INGEST_LIMIT_PER_MINUTE", 60_000, 0, 100_000_000);

const { db, pool } = createDb(databaseUrl);
await runMigrations(pool);

const trustedOrigins = (process.env.TRUSTED_ORIGINS ?? "").split(",").map((o) => o.trim()).filter(Boolean);
const allowSignUp = (process.env.ALLOW_SIGNUP ?? "true").trim().toLowerCase();
if (!["true", "false"].includes(allowSignUp)) throw new Error(`ALLOW_SIGNUP must be true or false, got "${process.env.ALLOW_SIGNUP}"`);
const auth = createAuth(db, { secret, baseURL, trustedOrigins, allowSignUp: allowSignUp === "true" });
const app = buildApp(db, auth, { redisUrl: process.env.REDIS_URL, logIngestPerMinute });

const close = async () => {
  await app.close();
  await pool.end();
  process.exit(0);
};
process.on("SIGTERM", close);
process.on("SIGINT", close);

await app.listen({ port, host: "0.0.0.0" });
