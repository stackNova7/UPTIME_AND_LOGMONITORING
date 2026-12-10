import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  doublePrecision,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

// ---- Better Auth tables (names and columns are what its Drizzle adapter expects) ----

export const users = pgTable("users", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  email: text("email").notNull().unique(),
  emailVerified: boolean("email_verified").notNull().default(false),
  image: text("image"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

export const sessions = pgTable("sessions", {
  id: text("id").primaryKey(),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  token: text("token").notNull().unique(),
  ipAddress: text("ip_address"),
  userAgent: text("user_agent"),
  userId: text("user_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

export const accounts = pgTable("accounts", {
  id: text("id").primaryKey(),
  accountId: text("account_id").notNull(),
  providerId: text("provider_id").notNull(),
  userId: text("user_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  accessToken: text("access_token"),
  refreshToken: text("refresh_token"),
  idToken: text("id_token"),
  accessTokenExpiresAt: timestamp("access_token_expires_at", { withTimezone: true }),
  refreshTokenExpiresAt: timestamp("refresh_token_expires_at", { withTimezone: true }),
  scope: text("scope"),
  password: text("password"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

export const verifications = pgTable("verifications", {
  id: text("id").primaryKey(),
  identifier: text("identifier").notNull(),
  value: text("value").notNull(),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

// ---- Multi-tenancy ----

export const organizations = pgTable("organizations", {
  id: uuid("id").primaryKey().defaultRandom(),
  name: text("name").notNull(),
  slug: text("slug").notNull().unique(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

export const memberships = pgTable(
  "memberships",
  {
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    role: text("role").notNull().default("owner"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.userId, t.organizationId] })],
);

// ---- Monitoring ----

export const monitors = pgTable(
  "monitors",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    type: text("type").$type<"http" | "tcp">().notNull().default("http"),
    url: text("url").notNull(),
    intervalSeconds: integer("interval_seconds").notNull().default(60),
    timeoutMs: integer("timeout_ms").notNull().default(10000),
    expectedStatus: integer("expected_status").notNull().default(200),
    keyword: text("keyword"),
    headers: jsonb("headers").$type<Record<string, string>>().notNull().default({}),
    isActive: boolean("is_active").notNull().default(true),
    isPublic: boolean("is_public").notNull().default(false),
    failureThreshold: integer("failure_threshold").notNull().default(3),
    recoveryThreshold: integer("recovery_threshold").notNull().default(2),
    state: text("state").$type<"up" | "down">().notNull().default("up"),
    consecutiveFailures: integer("consecutive_failures").notNull().default(0),
    consecutiveSuccesses: integer("consecutive_successes").notNull().default(0),
    nextRunAt: timestamp("next_run_at", { withTimezone: true }).notNull().defaultNow(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    // HTTPS certificate (migration 0010): its expiry, when it was last read, and which
    // certificate and stage of warning was last alerted.
    certExpiresAt: timestamp("cert_expires_at", { withTimezone: true }),
    certCheckedAt: timestamp("cert_checked_at", { withTimezone: true }),
    certAlertedExpiry: timestamp("cert_alerted_expiry", { withTimezone: true }),
    certAlertedLevel: integer("cert_alerted_level"),
  },
  (t) => [
    index("monitors_org_idx").on(t.organizationId),
    index("monitors_due_idx").on(t.nextRunAt),
  ],
);

// Hypertable on checked_at, created in raw SQL (see migrations/0001_init.sql).
// No primary key: hypertable unique indexes must include the time column.
export const checkResults = pgTable(
  "check_results",
  {
    monitorId: uuid("monitor_id")
      .notNull()
      .references(() => monitors.id, { onDelete: "cascade" }),
    checkedAt: timestamp("checked_at", { withTimezone: true }).notNull(),
    status: text("status").$type<"up" | "down">().notNull(),
    responseTimeMs: integer("response_time_ms"),
    statusCode: integer("status_code"),
    error: text("error"),
  },
  // checked_at is the scheduled slot time; the unique index makes inserts idempotent.
  (t) => [uniqueIndex("check_results_monitor_slot_uq").on(t.monitorId, t.checkedAt.desc())],
);

// ---- Incidents and alerting ----

export const incidents = pgTable(
  "incidents",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    monitorId: uuid("monitor_id")
      .notNull()
      .references(() => monitors.id, { onDelete: "cascade" }),
    startedAt: timestamp("started_at", { withTimezone: true }).notNull(),
    resolvedAt: timestamp("resolved_at", { withTimezone: true }),
    cause: text("cause"),
    acknowledgedBy: text("acknowledged_by").references(() => users.id, { onDelete: "set null" }),
    acknowledgedAt: timestamp("acknowledged_at", { withTimezone: true }),
    notificationCount: integer("notification_count").notNull().default(0),
    lastNotifiedAt: timestamp("last_notified_at", { withTimezone: true }),
  },
  (t) => [index("incidents_monitor_started_idx").on(t.monitorId, t.startedAt.desc())],
);

export const notificationChannels = pgTable(
  "notification_channels",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    type: text("type").$type<"email" | "slack" | "webhook">().notNull(),
    name: text("name").notNull(),
    config: jsonb("config").$type<Record<string, string>>().notNull(),
    isActive: boolean("is_active").notNull().default(true),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("notification_channels_org_idx").on(t.organizationId)],
);

/** A monitor went down, is still down, or recovered. Unchanged since alerts were added. */
export interface IncidentNotification {
  kind: "opened" | "reminder" | "resolved";
  monitor: { id: string; name: string; url: string };
  incident: { id: string; startedAt: string; resolvedAt: string | null; cause: string | null };
  reminderNumber?: number;
}

/** An https:// monitor's certificate expires soon (or already has). The site may well be up. */
export interface CertificateNotification {
  kind: "cert_expiring";
  monitor: { id: string; name: string; url: string };
  certificate: { expiresAt: string; daysLeft: number; subject: string | null; issuer: string | null };
}

/** A service's error logs jumped well above their normal rate, or settled back down. */
export interface LogSpikeNotification {
  kind: "log_spike" | "log_spike_resolved";
  service: string;
  spike: {
    id: string;
    startedAt: string;
    resolvedAt: string | null;
    /** Length of the counting window, in minutes (errors are per window). */
    windowMinutes: number;
    /** Errors in the window when it was detected, and the most seen while it lasted. */
    errors: number;
    peakErrors: number;
    /** Errors per window in the hour before it began. */
    normalPerWindow: number;
    /** The most frequent error messages when it began. */
    samples: LogSpikeSample[];
  };
}

export interface LogSpikeSample {
  message: string;
  count: number;
}

export type NotificationPayload = IncidentNotification | CertificateNotification | LogSpikeNotification;

export const notificationOutbox = pgTable("notification_outbox", {
  id: uuid("id").primaryKey().defaultRandom(),
  // Each alert points at what it is about: an incident, a monitor (certificate alerts, migration
  // 0010) or an error spike (migration 0011).
  incidentId: uuid("incident_id").references(() => incidents.id, { onDelete: "cascade" }),
  monitorId: uuid("monitor_id").references(() => monitors.id, { onDelete: "cascade" }),
  logSpikeId: uuid("log_spike_id").references(() => logSpikes.id, { onDelete: "cascade" }),
  channelId: uuid("channel_id")
    .notNull()
    .references(() => notificationChannels.id, { onDelete: "cascade" }),
  kind: text("kind").$type<NotificationPayload["kind"]>().notNull(),
  payload: jsonb("payload").$type<NotificationPayload>().notNull(),
  status: text("status").$type<"pending" | "sent" | "failed">().notNull().default("pending"),
  attempts: integer("attempts").notNull().default(0),
  lastError: text("last_error"),
  nextAttemptAt: timestamp("next_attempt_at", { withTimezone: true }).notNull().defaultNow(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  sentAt: timestamp("sent_at", { withTimezone: true }),
});

// ---- Logs ----

export const apiKeys = pgTable(
  "api_keys",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    prefix: text("prefix").notNull(),
    keyHash: text("key_hash").notNull().unique(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    lastUsedAt: timestamp("last_used_at", { withTimezone: true }),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
  },
  (t) => [index("api_keys_org_idx").on(t.organizationId)],
);

// The generated `search` tsvector column is queried with raw SQL and never written, so it is not declared here.
export const logEntries = pgTable("log_entries", {
  organizationId: uuid("organization_id")
    .notNull()
    .references(() => organizations.id, { onDelete: "cascade" }),
  ts: timestamp("ts", { withTimezone: true }).notNull(),
  service: text("service").notNull(),
  level: text("level").$type<"debug" | "info" | "warn" | "error" | "fatal">().notNull(),
  message: text("message").notNull(),
  attrs: jsonb("attrs").$type<Record<string, unknown>>().notNull().default({}),
  /** Ingest order from a sequence default (migration 0008); never set it on insert. */
  seq: bigint("seq", { mode: "bigint" }).notNull().default(sql`nextval('log_entries_seq_seq')`),
});

/** Errors are counted in windows of this many minutes, by the detector and in what the API reports. */
export const LOG_SPIKE_WINDOW_MINUTES = 5;

/** Error spikes in a service's logs (migration 0011); see apps/worker/src/spikes.ts. */
export const logSpikes = pgTable(
  "log_spikes",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    service: text("service").notNull(),
    startedAt: timestamp("started_at", { withTimezone: true }).notNull(),
    resolvedAt: timestamp("resolved_at", { withTimezone: true }),
    baselinePerWindow: doublePrecision("baseline_per_window").notNull(),
    threshold: integer("threshold").notNull(),
    errorsAtStart: integer("errors_at_start").notNull(),
    peakErrors: integer("peak_errors").notNull(),
    calmSince: timestamp("calm_since", { withTimezone: true }),
    samples: jsonb("samples").$type<LogSpikeSample[]>().notNull().default([]),
  },
  (t) => [index("log_spikes_org_started_idx").on(t.organizationId, t.startedAt.desc())],
);
