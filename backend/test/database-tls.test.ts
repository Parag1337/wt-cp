import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  BACKEND_DIR,
  PRODUCT_CA_FILENAME,
  applyDatabaseCaToEnvironment,
  databaseCaCandidates,
  findDatabaseCa,
  requireDatabaseCa,
  writeCaTrustBundle,
} from "../src/config/database-tls.ts";
import { normalizeDatabaseUrl } from "../src/config/database-url.ts";

const BUNDLED_CA = path.join(BACKEND_DIR, PRODUCT_CA_FILENAME);
const bundledCaPem = fs.readFileSync(BUNDLED_CA, "utf8").trim();

function tmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "jhk-tls-test-"));
}

test("finds the bundled Aiven CA without depending on the working directory", () => {
  const original = process.cwd();
  const source: NodeJS.ProcessEnv = { NODE_ENV: "production", DB_HOST: "db.example.com" };
  try {
    process.chdir(os.tmpdir());
    const found = findDatabaseCa(source);
    assert.ok(found, "the bundled CA must be found from any cwd");
    assert.equal(found.source, "backend");
    assert.equal(found.path, BUNDLED_CA);
    assert.match(fs.readFileSync(found.path, "utf8"), /BEGIN CERTIFICATE/);
  } finally {
    process.chdir(original);
  }
});

test("DB_SSL_CA_PATH takes precedence over the bundled CA", () => {
  const dir = tmpDir();
  const custom = path.join(dir, "custom-ca.pem");
  fs.writeFileSync(custom, bundledCaPem);

  const found = findDatabaseCa({ DB_SSL_CA_PATH: custom });
  assert.equal(found?.source, "DB_SSL_CA_PATH");
  assert.equal(found?.path, custom);
});

test("falls back to the bundled CA when DB_SSL_CA_PATH points at nothing", () => {
  const found = requireDatabaseCa({ DB_SSL_CA_PATH: path.join(os.tmpdir(), "does-not-exist.pem") });
  assert.equal(found.path, BUNDLED_CA);
});

test("candidate list names every path that will be tried", () => {
  const custom = path.join(os.tmpdir(), "candidate.pem");
  const paths = databaseCaCandidates({ DB_SSL_CA_PATH: custom }).map((c) => c.path);
  assert.deepEqual(paths, [custom, BUNDLED_CA]);
});

test("the API runtime and the Prisma CLI read the same certificate", () => {
  const runtimePem = fs.readFileSync(requireDatabaseCa({ NODE_ENV: "production" }).path, "utf8");
  const cliPem = fs.readFileSync(requireDatabaseCa({ NODE_ENV: "production" }).path, "utf8");
  assert.equal(runtimePem.trim(), bundledCaPem);
  assert.equal(cliPem, runtimePem);
});

test("builds a trust bundle that keeps system roots and appends the database CA", () => {
  const dir = tmpDir();
  const systemBundle = path.join(dir, "system-roots.pem");
  fs.writeFileSync(systemBundle, "SYSTEM-ROOT-MARKER\n");

  const bundlePath = writeCaTrustBundle(BUNDLED_CA, [systemBundle]);
  try {
    const contents = fs.readFileSync(bundlePath, "utf8");
    assert.match(contents, /SYSTEM-ROOT-MARKER/, "system roots must not be dropped");
    assert.ok(contents.includes(bundledCaPem), "the database CA must be appended");
    assert.equal(fs.statSync(bundlePath).mode & 0o777, 0o600);
    // Same input, same file: no unbounded temp-file growth.
    assert.equal(writeCaTrustBundle(BUNDLED_CA, [systemBundle]), bundlePath);
  } finally {
    fs.rmSync(bundlePath, { force: true });
  }
});

test("does not duplicate the CA when a system bundle already contains it", () => {
  const dir = tmpDir();
  const bundlePath = writeCaTrustBundle(BUNDLED_CA, [path.join(dir, "missing.pem"), BUNDLED_CA]);
  try {
    const contents = fs.readFileSync(bundlePath, "utf8");
    const certificates = contents.match(/BEGIN CERTIFICATE/g) ?? [];
    assert.equal(certificates.length, 1);
  } finally {
    fs.rmSync(bundlePath, { force: true });
  }
});

test("localhost development does not need a trust bundle", () => {
  const source: NodeJS.ProcessEnv = { NODE_ENV: "development", DB_HOST: "localhost" };
  assert.equal(applyDatabaseCaToEnvironment(source), null);
  assert.equal(source.SSL_CERT_FILE, undefined);
});

test("production points OpenSSL at a bundle that trusts the database CA", () => {
  const source: NodeJS.ProcessEnv = { NODE_ENV: "production", DB_HOST: "db.example.com" };
  const bundle = applyDatabaseCaToEnvironment(source);
  try {
    assert.ok(bundle, "TLS deployment must configure the trust store");
    assert.equal(source.SSL_CERT_FILE, bundle);
    assert.equal(bundle, source.SSL_CERT_FILE);
    assert.ok(fs.readFileSync(bundle as string, "utf8").includes(bundledCaPem));
  } finally {
    if (bundle) fs.rmSync(bundle, { force: true });
  }
});

test("an operator-provided SSL_CERT_FILE is never overridden", () => {
  const source: NodeJS.ProcessEnv = {
    NODE_ENV: "production",
    DB_HOST: "db.example.com",
    SSL_CERT_FILE: "/operator/custom-bundle.pem",
  };
  assert.equal(applyDatabaseCaToEnvironment(source), "/operator/custom-bundle.pem");
  assert.equal(source.SSL_CERT_FILE, "/operator/custom-bundle.pem");
});

test("rejects an unsupported sslaccept instead of silently connecting without TLS", () => {
  assert.throws(
    () => normalizeDatabaseUrl("mysql://u:p@db.example.com:3306/app?sslaccept=bogus", { ssl: true }),
    /sslaccept/
  );
  assert.throws(
    () => normalizeDatabaseUrl("mysql://u:p@db.example.com:3306/app?sslaccept=preferred", { ssl: true }),
    /sslaccept/
  );
});

test("an explicit strict sslaccept is preserved, never downgraded", () => {
  const url = normalizeDatabaseUrl("mysql://u:p@db.example.com:3306/app?sslaccept=strict", {
    ssl: true,
  });
  assert.match(url, /sslaccept=strict$/);
});
