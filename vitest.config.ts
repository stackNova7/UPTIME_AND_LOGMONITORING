import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["apps/**/*.test.ts", "packages/**/*.test.ts", "deploy/**/*.test.ts"],
    // Starts throwaway Postgres and Redis containers when DATABASE_URL and REDIS_URL are not set.
    globalSetup: ["./test/databases.ts"],
    // Integration tests share one database, so run files one at a time.
    fileParallelism: false,
    testTimeout: 30_000,
    hookTimeout: 60_000,
    env: { NODE_ENV: "test" },
  },
});
