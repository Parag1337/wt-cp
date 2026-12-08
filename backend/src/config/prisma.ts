import fs from "node:fs";
import { PrismaClient } from "../generated/client/client.js";
import { PrismaMariaDb } from "@prisma/adapter-mariadb";
import { env } from "./env.js";
import { requireDatabaseCa } from "./database-tls.js";

// Resolution lives in database-tls.ts so the runtime and the Prisma CLI always
// trust the same certificate. Verification is never disabled: when TLS is
// required and no CA can be found, startup fails loudly instead of connecting
// unverified. The path is absolute and derived from the module location, so it
// does not depend on the current working directory.
const ssl = env.database.ssl
  ? { ca: fs.readFileSync(requireDatabaseCa(process.env).path, "utf8"), rejectUnauthorized: true }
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
