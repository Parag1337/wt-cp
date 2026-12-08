import "dotenv/config";
import { defineConfig } from "prisma/config";
import {
  assertDatabaseConfigConsistent,
  resolveDatabaseUrl,
} from "./src/config/database-url.ts";
import { applyDatabaseCaToEnvironment } from "./src/config/database-tls.ts";

// The Prisma CLI's schema engine is a Rust binary that verifies TLS against
// OpenSSL's default trust store and accepts no CA file of its own — not through
// the connection string, not through this config. `sslaccept=strict` turns
// verification on but leaves it trusting only public roots, which is why an
// Aiven connection fails with "self-signed certificate in certificate chain"
// while OpenSSL verifies the very same endpoint with aiven-ca.pem.
//
// This adds our CA to a bundle in the OS temp dir and points OpenSSL at it via
// SSL_CERT_FILE, which the engine inherits before it is spawned. The API
// runtime passes the same PEM to its driver directly (src/config/prisma.ts).
applyDatabaseCaToEnvironment(process.env);

// The Prisma CLI connects with DATABASE_URL while the API runtime connects with
// DB_HOST/DB_PORT/DB_USER/DB_PASSWORD/DB_NAME. Refuse to run (migrate, deploy,
// studio, generate) when those describe different databases, so a migration can
// never be applied to one database while the app reads another.
assertDatabaseConfigConsistent(process.env);

export default defineConfig({
  schema: "prisma/schema.prisma",
  migrations: {
    path: "prisma/migrations",
    seed: "tsx src/seed.ts",
  },
  datasource: {
    // DATABASE_URL when set, otherwise derived from the DB_* variables so
    // `npx prisma migrate dev|status` in a local checkout targets the same
    // local database as the backend.
    url: resolveDatabaseUrl(process.env),
  },
});
