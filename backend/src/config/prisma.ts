import fs from "node:fs";
import path from "node:path";
import { PrismaClient } from "../generated/client/client.js";
import { PrismaMariaDb } from "@prisma/adapter-mariadb";
import { env } from "./env.js";

/**
 * Resolves the CA certificate used to verify the database server.
 * Certificate verification is never disabled: if TLS is required and no CA can
 * be found, startup fails loudly instead of silently connecting unverified.
 */
function resolveTlsCa(): string {
  const configured = env.database.sslCaPath;
  const candidates = new Set<string>();

  if (configured) {
    candidates.add(
      path.isAbsolute(configured) ? configured : path.resolve(process.cwd(), configured)
    );
  }

  // cwd is backend/ when the API is started from its own directory (local dev
  // and Render's backend service).
  candidates.add(path.resolve(process.cwd(), "aiven-ca.pem"));
  // cwd is the repository root (e.g. `npm --prefix backend start`).
  candidates.add(path.resolve(process.cwd(), "backend", "aiven-ca.pem"));

  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }

  throw new Error(
    `Database TLS is enabled but no CA certificate was found. Checked: ${Array.from(
      candidates
    ).join(", ")}. Set DB_SSL_CA_PATH to a valid file path or add aiven-ca.pem to the backend directory.`
  );
}

const ssl = env.database.ssl
  ? { ca: fs.readFileSync(resolveTlsCa(), "utf8"), rejectUnauthorized: true }
  : undefined;

const adapter = new PrismaMariaDb(
  {
    host: env.database.host,
    port: env.database.port,
    user: env.database.user,
    password: env.database.password,
    database: env.database.name,
    connectionLimit: 5,
    // Aiven (and any managed MySQL) requires TLS with its project CA.
    // Local development against localhost stays on plain TCP.
    ssl,
  },
  {
    useTextProtocol: true,
  }
);

export const prisma = new PrismaClient({
  adapter,
  log: env.nodeEnv === "development" ? ["warn", "error"] : ["error"],
});
