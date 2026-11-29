import { randomBytes } from "node:crypto";
import { betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { APIError } from "better-auth/api";
import { accounts, memberships, organizations, sessions, users, verifications, type Db } from "@upm/db";

export interface AuthConfig {
  secret: string;
  baseURL: string;
  /** Extra browser origins allowed to call the auth endpoints (the web app origin). */
  trustedOrigins?: string[];
  /**
   * Whether anyone may create an account. When false, only the very first account can be
   * created, so a fresh deployment can still be claimed by its owner and is then closed to
   * strangers. Default true.
   */
  allowSignUp?: boolean;
}

export const SIGNUPS_CLOSED = "Sign-ups are closed on this server. Ask its owner for an account.";

function slugFor(email: string): string {
  const base = (email.split("@")[0] ?? "org").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
  return `${base || "org"}-${randomBytes(3).toString("hex")}`;
}

/** Better Auth with database-backed sessions. Every new user gets a personal organization. */
export function createAuth(db: Db, config: AuthConfig) {
  return betterAuth({
    secret: config.secret,
    baseURL: config.baseURL,
    trustedOrigins: config.trustedOrigins,
    database: drizzleAdapter(db, {
      provider: "pg",
      schema: { user: users, session: sessions, account: accounts, verification: verifications },
    }),
    emailAndPassword: { enabled: true },
    databaseHooks: {
      user: {
        create: {
          before: async () => {
            if (config.allowSignUp ?? true) return;
            const [existing] = await db.select({ id: users.id }).from(users).limit(1);
            if (existing) throw new APIError("FORBIDDEN", { message: SIGNUPS_CLOSED });
          },
          after: async (user) => {
            await db.transaction(async (tx) => {
              const [org] = await tx
                .insert(organizations)
                .values({ name: `${user.name}'s organization`, slug: slugFor(user.email) })
                .returning({ id: organizations.id });
              if (!org) throw new Error("failed to create organization");
              await tx.insert(memberships).values({ userId: user.id, organizationId: org.id, role: "owner" });
            });
          },
        },
      },
    },
  });
}

export type Auth = ReturnType<typeof createAuth>;
