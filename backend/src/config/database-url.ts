/**
 * Single source of truth for "which MySQL database is this?".
 *
 * Two different consumers connect to the same database:
 *   - the API runtime, which uses the DB_* variables (see config/prisma.ts), and
 *   - the Prisma CLI (`migrate deploy`, `studio`), which only understands a
 *     connection *string* and therefore reads DATABASE_URL (see prisma.config.ts).
 *
 * If those two disagree, migrations are applied to one database while the app
 * reads another — the failure mode is "table doesn't exist" in production with
 * a perfectly green deploy log. This module derives both from the same inputs,
 * normalises the URL into a form Prisma actually understands, and reports
 * mismatches so startup can refuse to run.
 */

export type DatabaseParts = {
  host: string;
  port: number;
  user: string;
  password: string;
  name: string;
};

/** Databases reachable without TLS in local development. */
const LOCAL_HOSTS = ["localhost", "127.0.0.1", "::1"];
const DEFAULT_PORT = 3306;
const DEFAULT_DATABASE = "jay_hari_krushi";

export function isLocalHost(host: string): boolean {
  return LOCAL_HOSTS.includes(host.trim().toLowerCase());
}

/**
 * TLS decision:
 *  - `DB_SSL=true|false` is always honoured (explicit operator choice);
 *  - otherwise TLS is required in production and for any non-local host,
 *    while localhost keeps working on plain TCP without certificates.
 */
export function resolveDbSsl(source: NodeJS.ProcessEnv = process.env): boolean {
  const explicit = source.DB_SSL?.trim().toLowerCase();
  if (explicit === "true") return true;
  if (explicit === "false") return false;
  const nodeEnv = source.NODE_ENV?.trim() || "development";
  return nodeEnv === "production" || !isLocalHost(source.DB_HOST ?? "localhost");
}

/** Reads the DB_* variables the runtime connects with. Never throws. */
export function readDatabaseParts(source: NodeJS.ProcessEnv = process.env): DatabaseParts {
  const rawPort = source.DB_PORT?.trim();
  const parsedPort = rawPort ? Number(rawPort) : DEFAULT_PORT;
  return {
    host: source.DB_HOST?.trim() || "localhost",
    port: Number.isFinite(parsedPort) ? parsedPort : DEFAULT_PORT,
    user: source.DB_USER?.trim() || "",
    // Passwords are not trimmed: surrounding characters may be part of the secret.
    password: source.DB_PASSWORD ?? "",
    name: source.DB_NAME?.trim() || DEFAULT_DATABASE,
  };
}

/** Assembles the Prisma CLI connection string from the DB_* variables. */
export function buildDatabaseUrl(
  parts: DatabaseParts,
  options: { ssl: boolean }
): string {
  const ssl = options.ssl ? "&sslaccept=strict" : "";
  return `mysql://${encodeURIComponent(parts.user)}:${encodeURIComponent(
    parts.password
  )}@${parts.host}:${parts.port}/${parts.name}?connection_limit=5${ssl}`;
}

/**
 * `sslaccept` values Prisma understands. Anything else is ignored by the
 * connector, which silently runs the connection without TLS.
 */
const SSL_ACCEPT_MODES = ["strict", "accept_invalid_certs"];

/**
 * Makes an explicit DATABASE_URL usable by Prisma:
 *  - drops `ssl-mode` / `ssl_mode`, which are MySQL Connector/J parameters.
 *    Prisma's MySQL connector does not understand them and ignores unknown
 *    parameters silently, so a URL copied from a provider dashboard would
 *    otherwise run without the TLS it appears to request;
 *  - adds `sslaccept=strict` when TLS is required and the URL does not ask for
 *    TLS at all. Certificate verification is never downgraded: an explicit
 *    `sslaccept` value set by the operator is preserved as-is.
 */
export function normalizeDatabaseUrl(
  url: string,
  options: { ssl: boolean }
): string {
  const trimmed = url.trim();
  const queryIndex = trimmed.indexOf("?");
  const base = queryIndex === -1 ? trimmed : trimmed.slice(0, queryIndex);
  const params = new URLSearchParams(
    queryIndex === -1 ? "" : trimmed.slice(queryIndex + 1)
  );

  const hadConnectorSslMode = params.has("ssl-mode") || params.has("ssl_mode");
  params.delete("ssl-mode");
  params.delete("ssl_mode");

  // An unrecognised sslaccept value is not rejected by the MySQL connector: it
  // falls back to "no TLS" while the connection string still looks encrypted.
  // Reject it instead of silently downgrading. Verification itself is never
  // downgraded here — an explicit, understood value is preserved as-is.
  const sslAccept = params.get("sslaccept");
  if (sslAccept !== null && !SSL_ACCEPT_MODES.includes(sslAccept.toLowerCase())) {
    throw new Error(
      `DATABASE_URL has an unsupported sslaccept value. Use one of: ${SSL_ACCEPT_MODES.join(
        ", "
      )} — Prisma treats an unknown value as "no TLS".`
    );
  }

  if (options.ssl && !params.has("sslaccept")) {
    params.set("sslaccept", "strict");
  }

  const query = params.toString();
  if (!query) return base;
  // Keep the original parameter order when nothing was rewritten.
  if (!hadConnectorSslMode && query === trimmed.slice(queryIndex + 1)) return trimmed;
  return `${base}?${query}`;
}

/**
 * The connection string the Prisma CLI should use: DATABASE_URL when it is
 * provided (normalised), otherwise one derived from the DB_* variables so
 * `npx prisma ...` in a local checkout targets the same database as the app.
 */
export function resolveDatabaseUrl(source: NodeJS.ProcessEnv = process.env): string {
  const explicit = source.DATABASE_URL?.trim();
  const ssl = resolveDbSsl(source);
  if (explicit) return normalizeDatabaseUrl(explicit, { ssl });
  return buildDatabaseUrl(readDatabaseParts(source), { ssl });
}

function urlTarget(url: string): {
  host: string;
  port: number;
  user: string;
  password: string;
  database: string;
} | null {
  try {
    const parsed = new URL(url);
    const rawPort = parsed.port ? Number(parsed.port) : DEFAULT_PORT;
    return {
      host: parsed.hostname.trim().toLowerCase(),
      port: Number.isFinite(rawPort) ? rawPort : DEFAULT_PORT,
      user: decodeURIComponent(parsed.username),
      password: decodeURIComponent(parsed.password),
      database: decodeURIComponent(parsed.pathname.replace(/^\//, "")),
    };
  } catch {
    return null;
  }
}

/**
 * Compares DATABASE_URL with the DB_* variables. A field is only compared when
 * the corresponding DB_* variable is actually set, so a deployment that
 * supplies nothing but DATABASE_URL still works. Password values are never
 * included in the returned messages — only the fact that they differ.
 */
export function databaseConfigMismatches(source: NodeJS.ProcessEnv = process.env): string[] {
  const explicit = source.DATABASE_URL?.trim();
  if (!explicit) return [];

  const target = urlTarget(explicit);
  if (!target) {
    return ["DATABASE_URL is not a valid mysql:// connection string."];
  }

  const parts = readDatabaseParts(source);
  const mismatches: string[] = [];

  const hostSet = (source.DB_HOST ?? "").trim() !== "";
  if (
    hostSet &&
    target.host !== parts.host.toLowerCase() &&
    !(isLocalHost(target.host) && isLocalHost(parts.host))
  ) {
    mismatches.push(`DATABASE_URL host is "${target.host}" but DB_HOST is "${parts.host}"`);
  }

  const portSet = (source.DB_PORT ?? "").trim() !== "";
  if (portSet && target.port !== parts.port) {
    mismatches.push(`DATABASE_URL port is ${target.port} but DB_PORT is ${parts.port}`);
  }

  const userSet = (source.DB_USER ?? "").trim() !== "";
  if (userSet && target.user !== parts.user) {
    mismatches.push(`DATABASE_URL user is "${target.user}" but DB_USER is "${parts.user}"`);
  }

  const nameSet = (source.DB_NAME ?? "").trim() !== "";
  if (nameSet && target.database !== parts.name) {
    mismatches.push(
      `DATABASE_URL database is "${target.database}" but DB_NAME is "${parts.name}"`
    );
  }

  const passwordSet = (source.DB_PASSWORD ?? "") !== "";
  if (passwordSet && target.password !== parts.password) {
    mismatches.push("DATABASE_URL password does not match DB_PASSWORD");
  }

  return mismatches;
}

/**
 * Fails fast when the runtime and the Prisma CLI would hit different databases.
 * Called from server startup and from prisma.config.ts so both halves of the
 * deployment agree before a single migration or query is issued.
 */
export function assertDatabaseConfigConsistent(
  source: NodeJS.ProcessEnv = process.env
): void {
  const mismatches = databaseConfigMismatches(source);
  if (mismatches.length === 0) return;

  throw new Error(
    [
      "Database configuration is inconsistent: the API runtime and the Prisma CLI would target different databases.",
      "",
      ...mismatches.map((mismatch) => `  - ${mismatch}`),
      "",
      "The API connects with DB_HOST/DB_PORT/DB_USER/DB_PASSWORD/DB_NAME; the Prisma CLI uses DATABASE_URL.",
      "Point both at the same database (backend/.env locally, the service environment on Render) and retry.",
    ].join("\n")
  );
}
