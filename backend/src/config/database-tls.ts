import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { resolveDbSsl } from "./database-url.js";

/**
 * One place that answers "where is the CA that verifies the database server?".
 *
 * Two different consumers need it, and they need it in two different forms:
 *
 *   - the API runtime hands the PEM straight to the mariadb driver
 *     (`ssl: { ca, rejectUnauthorized: true }`), see config/prisma.ts;
 *   - the Prisma CLI talks through the Rust `schema-engine` binary, which uses
 *     OpenSSL's *default trust store* and has no option — URL parameter or
 *     config field — for a CA file. `sslaccept=strict` only switches
 *     verification on; it does not say which certificate to trust. The only
 *     way to give that engine a CA is the standard OpenSSL trust-path
 *     environment variable `SSL_CERT_FILE`, which the engine inherits from the
 *     CLI process.
 *
 * Keeping both consumers on this module is what stops them from drifting.
 */

/** backend/ — independent of the current working directory. */
export const BACKEND_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  ".."
);

export const PRODUCT_CA_FILENAME = "aiven-ca.pem";

/**
 * Well-known system CA bundles, used to build a bundle that *adds* the database
 * CA to the normal trust store instead of replacing it (the engine uses the
 * same store for anything else it might talk to).
 */
const SYSTEM_CA_BUNDLES = [
  "/etc/ssl/certs/ca-certificates.crt",
  "/etc/pki/tls/certs/ca-bundle.crt",
  "/etc/pki/ca-trust/extracted/pem/tls-ca-bundle.pem",
  "/etc/ssl/ca-bundle.pem",
  "/etc/ssl/cert.pem",
  "/usr/local/etc/openssl/cert.pem",
];

export type CaSource = "DB_SSL_CA_PATH" | "backend";

export type ResolvedCa = {
  path: string;
  source: CaSource;
};

/** Every path that will be tried, in order. Paths only — never secrets. */
export function databaseCaCandidates(source: NodeJS.ProcessEnv = process.env): ResolvedCa[] {
  const candidates: ResolvedCa[] = [];
  const configured = source.DB_SSL_CA_PATH?.trim();
  if (configured) {
    candidates.push({
      // Relative operator-supplied paths stay relative to the working
      // directory; the built-in candidate below never depends on it.
      path: path.isAbsolute(configured) ? configured : path.resolve(process.cwd(), configured),
      source: "DB_SSL_CA_PATH",
    });
  }
  candidates.push({
    path: path.join(BACKEND_DIR, PRODUCT_CA_FILENAME),
    source: "backend",
  });
  return candidates;
}

/** The CA file to use, or null when none of the candidates exists. */
export function findDatabaseCa(source: NodeJS.ProcessEnv = process.env): ResolvedCa | null {
  for (const candidate of databaseCaCandidates(source)) {
    if (fs.existsSync(candidate.path)) return candidate;
  }
  return null;
}

/**
 * The CA file to use, or a thrown error naming the paths that were checked.
 * Used by the runtime, which must not open an unverified connection.
 */
export function requireDatabaseCa(source: NodeJS.ProcessEnv = process.env): ResolvedCa {
  const found = findDatabaseCa(source);
  if (found) return found;
  throw new Error(
    `Database TLS is enabled but no CA certificate was found. Checked: ${databaseCaCandidates(
      source
    )
      .map((candidate) => candidate.path)
      .join(", ")}. Set DB_SSL_CA_PATH to a valid file path or add ${PRODUCT_CA_FILENAME} to the backend directory.`
  );
}

function readIfReadable(file: string): string | null {
  try {
    return fs.readFileSync(file, "utf8");
  } catch {
    return null;
  }
}

/**
 * Writes a PEM bundle containing the system trust store plus the database CA
 * and returns its path. The file is written once per unique content into the
 * OS temp directory (mode 0600) and contains only public certificates.
 */
export function writeCaTrustBundle(
  caPath: string,
  systemBundles: readonly string[] = SYSTEM_CA_BUNDLES
): string {
  const caPem = fs.readFileSync(caPath, "utf8").trim();
  if (!caPem.includes("BEGIN CERTIFICATE")) {
    throw new Error(`${caPath} is not a PEM certificate file.`);
  }

  const parts: string[] = [];
  for (const bundle of systemBundles) {
    const contents = readIfReadable(bundle)?.trim();
    // Skip bundles that already contain the database CA (nothing to add).
    if (contents && !contents.includes(caPem)) parts.push(contents);
  }
  parts.push(caPem);

  const contents = `${parts.join("\n")}\n`;
  const digest = crypto.createHash("sha256").update(contents).digest("hex").slice(0, 16);
  const target = path.join(os.tmpdir(), `jhk-db-ca-${digest}.pem`);

  const existing = readIfReadable(target);
  if (existing !== contents) {
    fs.writeFileSync(target, contents, { mode: 0o600 });
  }
  return target;
}

/**
 * Points OpenSSL — and therefore Prisma's schema engine — at a trust store that
 * includes the database CA. No-op when TLS is not used (localhost development),
 * when no CA is configured, or when the operator already set SSL_CERT_FILE.
 *
 * Returns the file now used for verification, or null when nothing changed.
 */
export function applyDatabaseCaToEnvironment(
  source: NodeJS.ProcessEnv = process.env
): string | null {
  if (!resolveDbSsl(source)) return null;
  const alreadyConfigured = source.SSL_CERT_FILE?.trim();
  if (alreadyConfigured) return alreadyConfigured;
  // OpenSSL trust-path variables are ignored by Schannel (Windows), where the
  // CA has to be installed in the OS store instead.
  if (process.platform === "win32") return null;

  const ca = findDatabaseCa(source);
  if (!ca) return null;

  const bundle = writeCaTrustBundle(ca.path);
  source.SSL_CERT_FILE = bundle;
  return bundle;
}
