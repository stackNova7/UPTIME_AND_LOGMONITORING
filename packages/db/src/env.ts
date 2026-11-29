/**
 * Reads an integer setting. Unset or empty gives the default; anything else must be a whole
 * number in range, or startup fails with the variable's name. Without this, `SCHEDULER_TICK_MS=1s`
 * would quietly become NaN, and `setInterval(fn, NaN)` runs about every millisecond.
 */
export function intFromEnv(name: string, fallback: number, min: number, max: number, env = process.env): number {
  const raw = env[name]?.trim();
  if (!raw) return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max) {
    throw new Error(`${name} must be a whole number from ${min} to ${max}, got "${raw}"`);
  }
  return n;
}

/** The placeholder from .env.example. Fine on localhost, never on a real deployment. */
export const EXAMPLE_AUTH_SECRET = "change-me-to-a-long-random-string";

/**
 * Why the auth secret is unfit for this deployment, or null. Sessions are signed with it, so a
 * known or short secret lets anyone forge a session. A deployment served from localhost (the
 * local Docker stack, development) may use the placeholder; anything else may not.
 */
export function authSecretProblem(secret: string, baseURL: string): string | null {
  let host: string;
  try {
    host = new URL(baseURL).hostname;
  } catch {
    return `BETTER_AUTH_URL is not a URL: "${baseURL}"`;
  }
  const local = host === "localhost" || host === "127.0.0.1" || host === "[::1]" || host.endsWith(".localhost");
  if (local) return null;
  if (secret === EXAMPLE_AUTH_SECRET) return "BETTER_AUTH_SECRET is still the example value; set a random one (openssl rand -hex 32)";
  if (secret.length < 32) return "BETTER_AUTH_SECRET must be at least 32 characters (openssl rand -hex 32)";
  return null;
}
