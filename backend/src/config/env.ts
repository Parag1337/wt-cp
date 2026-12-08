import "dotenv/config";
import path from "node:path";
import {
  readDatabaseParts,
  resolveDatabaseUrl,
  resolveDbSsl,
} from "./database-url.js";

function required(key: string): string {
  const value = process.env[key];
  if (!value || value.trim() === "") {
    throw new Error(`Missing required environment variable: ${key}`);
  }
  return value.trim();
}

/**
 * Reads a numeric setting, falling back when it is missing, blank, or not a
 * number. A blank value (common when a dashboard field is left empty) must not
 * silently become 0 — that would, for example, cap uploads at zero bytes.
 */
function numeric(key: string, fallback: number): number {
  const raw = process.env[key]?.trim();
  if (!raw) return fallback;
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? parsed : fallback;
}

const nodeEnv = process.env.NODE_ENV ?? "development";
// Which database, and whether TLS is required, is shared with the Prisma CLI
// (see config/database-url.ts) so both always describe the same target.
const db = readDatabaseParts(process.env);
const dbSsl = resolveDbSsl(process.env);

export const env = {
  nodeEnv,
  port: numeric("PORT", 5000),
  database: {
    host: db.host,
    port: db.port,
    user: required("DB_USER"),
    password: db.password,
    name: db.name,
    // Certificate verification itself is never disabled (see config/prisma.ts).
    ssl: dbSsl,
    sslCaPath: process.env.DB_SSL_CA_PATH?.trim() || null,
  },
  jwt: {
    secret: required("JWT_SECRET"),
    expiresIn: process.env.JWT_EXPIRES_IN ?? "7d",
  },
  clientOrigin: process.env.CLIENT_ORIGIN ?? "http://localhost:3000",
  cookieSecure: process.env.COOKIE_SECURE === "true",
  authCookieName: "jh_auth",
  adminCookieName: "jh_admin",
  bcryptRounds: 12,
  adminBootstrap: {
    email: process.env.ADMIN_EMAIL?.trim() ?? "",
    password: process.env.ADMIN_PASSWORD ?? "",
    fullName: process.env.ADMIN_FULL_NAME?.trim() ?? "Administrator",
    phone: process.env.ADMIN_PHONE?.trim() ?? "",
  },
  storage: {
    provider: process.env.STORAGE_PROVIDER ?? "local",
    // Canonical layout: UPLOAD_DIR is the static root served at `/uploads`;
    // product image files always live in its `products/` subfolder so the
    // public URL is `/uploads/products/<file>` for any deployment override.
    // (UPLOAD_DIR unset → <cwd>/uploads; persistent volumes set UPLOAD_DIR.)
    uploadDir: path.join(
      process.env.UPLOAD_DIR?.trim() ? path.resolve(process.env.UPLOAD_DIR.trim()) : path.join(process.cwd(), "uploads"),
      "products"
    ),
    staticRoot: process.env.UPLOAD_DIR?.trim()
      ? path.resolve(process.env.UPLOAD_DIR.trim())
      : path.join(process.cwd(), "uploads"),
    maxFileSizeBytes: numeric("MAX_UPLOAD_BYTES", 5 * 1024 * 1024),
    allowedMimeTypes: ["image/jpeg", "image/png", "image/webp", "image/gif"],
  },
  rateLimit: {
    windowMs: numeric("RATE_LIMIT_WINDOW_MS", 15 * 60 * 1000),
    authMax: numeric("AUTH_RATE_LIMIT_MAX", 10),
    inquiryMax: numeric("INQUIRY_RATE_LIMIT_MAX", 5),
  },
};

// Connection string for the Prisma CLI. DATABASE_URL wins when provided (and is
// normalised to a form Prisma understands); otherwise it is assembled from the
// DB_* variables so a local checkout needs only one source of truth. The
// generated URL mirrors the runtime TLS decision: `sslaccept=strict` for
// production/remote hosts, plain TCP for a local database.
export const databaseUrl = resolveDatabaseUrl(process.env);