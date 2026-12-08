import test from "node:test";
import assert from "node:assert/strict";

const KEYS = [
  "DATABASE_URL",
  "DB_HOST",
  "DB_PORT",
  "DB_USER",
  "DB_PASSWORD",
  "DB_NAME",
  "DB_SSL",
  "NODE_ENV",
  "MAX_UPLOAD_BYTES",
  "AUTH_RATE_LIMIT_MAX",
  "PORT",
] as const;

type EnvKey = (typeof KEYS)[number];

function snapshot(): Record<EnvKey, string | undefined> {
  return Object.fromEntries(KEYS.map((key) => [key, process.env[key]])) as Record<
    EnvKey,
    string | undefined
  >;
}

function restore(saved: Record<EnvKey, string | undefined>): void {
  for (const key of KEYS) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
}

/** Import a fresh copy of env.ts so its module-level decisions re-evaluate. */
async function loadEnv() {
  return import(`../src/config/env.ts?test=${Date.now()}-${Math.random()}`);
}

test("DATABASE_URL is accepted as-is without DB_* credentials", async () => {
  const saved = snapshot();
  delete process.env.DB_HOST;
  delete process.env.DB_USER;
  delete process.env.DB_PASSWORD;
  delete process.env.DB_NAME;
  delete process.env.DB_SSL;
  process.env.DATABASE_URL = "mysql://app:secret@db.example.com:3306/appdb?sslaccept=strict";

  try {
    const mod = await loadEnv();
    assert.equal(mod.databaseUrl, "mysql://app:secret@db.example.com:3306/appdb?sslaccept=strict");
    assert.equal(mod.env.database.host, "localhost");
  } finally {
    restore(saved);
  }
});

test("remote hosts require verified TLS in the assembled URL", async () => {
  const saved = snapshot();
  process.env.NODE_ENV = "production";
  process.env.DB_HOST = "mysql-prod.example.com";
  process.env.DB_PORT = "25060";
  process.env.DB_USER = "jhk_app";
  process.env.DB_PASSWORD = "s3cret";
  process.env.DB_NAME = "jay_hari_krushi";
  delete process.env.DATABASE_URL;
  delete process.env.DB_SSL;

  try {
    const mod = await loadEnv();
    assert.equal(
      mod.databaseUrl,
      "mysql://jhk_app:s3cret@mysql-prod.example.com:25060/jay_hari_krushi?connection_limit=5&sslaccept=strict"
    );
    assert.equal(mod.env.database.ssl, true);
  } finally {
    restore(saved);
  }
});

test("localhost development stays on plain TCP without certificates", async () => {
  const saved = snapshot();
  process.env.NODE_ENV = "development";
  process.env.DB_HOST = "localhost";
  process.env.DB_USER = "root";
  process.env.DB_PASSWORD = "";
  process.env.DB_NAME = "jay_hari_krushi";
  delete process.env.DATABASE_URL;
  delete process.env.DB_SSL;

  try {
    const mod = await loadEnv();
    assert.equal(
      mod.databaseUrl,
      "mysql://root:@localhost:3306/jay_hari_krushi?connection_limit=5"
    );
    assert.equal(mod.env.database.ssl, false);
  } finally {
    restore(saved);
  }
});

test("blank or malformed numeric settings fall back to their defaults", async () => {
  const saved = snapshot();
  process.env.DB_USER = "root";
  process.env.MAX_UPLOAD_BYTES = "";
  process.env.AUTH_RATE_LIMIT_MAX = "   ";
  process.env.PORT = "not-a-port";

  try {
    const mod = await loadEnv();
    assert.equal(mod.env.storage.maxFileSizeBytes, 5 * 1024 * 1024);
    assert.equal(mod.env.rateLimit.authMax, 10);
    assert.equal(mod.env.port, 5000);
  } finally {
    restore(saved);
  }
});

test("DB_SSL overrides the environment default in both directions", async () => {
  const saved = snapshot();
  process.env.NODE_ENV = "production";
  process.env.DB_HOST = "localhost";
  process.env.DB_USER = "root";
  process.env.DB_NAME = "jay_hari_krushi";
  delete process.env.DATABASE_URL;

  try {
    process.env.DB_SSL = "false";
    let mod = await loadEnv();
    assert.equal(mod.env.database.ssl, false);
    assert.doesNotMatch(mod.databaseUrl, /sslaccept/);

    process.env.DB_SSL = "true";
    mod = await loadEnv();
    assert.equal(mod.env.database.ssl, true);
    assert.match(mod.databaseUrl, /sslaccept=strict/);
  } finally {
    restore(saved);
  }
});
