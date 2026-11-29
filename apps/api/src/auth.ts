import { randomBytes } from "node:crypto";
import { betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { accounts, memberships, organizations, sessions, users, verifications, type Db } from "@upm/db";

export interface AuthConfig {
  secret: string;
  baseURL: string;
  /** Extra browser origins allowed to call the auth endpoints (the web app origin). */
  trustedOrigins?: string[];
}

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
