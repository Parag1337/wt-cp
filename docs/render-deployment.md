# Deploying to Render

Two Render **web services** run one deployment:

| Service | Code | Default URL |
| --- | --- | --- |
| `jhk-web` | Next.js 16 storefront + admin (repo root) | `https://jhk-web.onrender.com` |
| `jhk-api` | Express 5 + Prisma API (`backend/`) | `https://jhk-api.onrender.com` |

`jhk-web` proxies `/api/*` and `/uploads/*` to `jhk-api` (see `next.config.ts`), so the
browser only talks to the storefront origin and the session cookie stays first-party.

MySQL is **not** a Render product — it has no managed MySQL. This repo's TLS support
(`backend/aiven-ca.pem`, `sslaccept=strict`) targets **Aiven for MySQL**, which is the
path documented here.

`render.yaml` encodes both services; every step below can also be done by hand in the
dashboard.

---

## 1. Architecture recap

- **Frontend** renders/loads pages, proxies API + uploads. No secrets, no database access.
- **Backend** owns auth (JWT in an HttpOnly cookie), cart, checkout, payments, uploads.
- **Database** is MySQL 8 with Prisma migrations; the runtime uses the MariaDB driver
  adapter (`@prisma/adapter-mariadb`), not the PostgreSQL adapter.
- **Uploads** live on a Render persistent disk, served by the API at `/uploads/products/<file>`.

---

## 2. GitHub preparation

```bash
git status                       # working tree contains only intended changes
git add render.yaml docs/render-deployment.md backend/src backend/test
git commit -m "Production readiness: pagination, admin auth route, DB TLS, ops docs"
git push origin main
```

Quality gates before pushing (all currently green):

```bash
cd backend && npm ci --include=dev && npm run build && npm test   # 95/95
npm ci --include=dev && npm run build && npm test               # 25/25 (repo root)
cd backend && npx prisma validate && npx prisma migrate status
```

The backend suite needs the MySQL from `backend/.env` and cleans up after itself
(products, orders, customers and stock adjustments it creates are removed).
`npm run lint` still reports 4 pre-existing `react-hooks/set-state-in-effect` errors in
`product-detail.tsx`, `shop-product-detail.tsx`, `shop-catalog.tsx` and
`profile-content.tsx`; they are UI patterns unrelated to deployment.

Check before pushing:

- `backend/aiven-ca.pem` and `ca.pem` are **committed** (they are the Aiven CA, not secrets).
  If `git status` shows them deleted, production TLS will not start.
- No `.env` file is staged — `.gitignore` already ignores `.env*`.
- `backend/dist`, `backend/src/generated`, `backend/uploads`, `.next` are ignored; Render
  builds them from source.
- The branch is the one you will connect to Render (`main` by default).

---

## 3. Aiven MySQL provisioning

1. Create an **Aiven for MySQL** service (hobby plan is fine to start) in the region closest
   to your Render region.
2. In the Aiven console, create a database named `jay_hari_krushi`.

   > A new Aiven service ships with a database called **`defaultdb`**, and its service URI
   > ends in `/defaultdb`. Nothing in the app cares what the database is called, but the
   > name must be the **same everywhere**: `DB_NAME` and the path of `DATABASE_URL`.
   > Creating a dedicated `jay_hari_krushi` database is recommended (it keeps the app's
   > tables out of the provider default); if you keep `defaultdb`, set
   > `DB_NAME=defaultdb` as well. A mismatch makes the API refuse to start — see §4.
   >
   > Confirm the database really exists before deploying
   > (`SHOW DATABASES;` in the Aiven console → Query editor). Pointing at a name that was
   > never created fails the pre-deploy migration with `Unknown database`.

3. Create a dedicated service user (do **not** use `avnadmin` for the app) and grant it on
   that schema so migrations can run:
   `SELECT, INSERT, UPDATE, DELETE, CREATE, ALTER, INDEX, REFERENCES, DROP`.
4. Download the CA certificate and confirm it matches `backend/aiven-ca.pem`:

   ```bash
   openssl x509 -in backend/aiven-ca.pem -noout -subject -issuer -dates
   ```

   If your project's CA differs, replace the file and commit it (or mount a CA and point
   `DB_SSL_CA_PATH` at it).
5. Note: host, port, user, password, database name.

Aiven allows public connections by default. Restrict the allowed IPs after the first
successful deploy if you want; Render's egress IPs are not fixed on shared plans.

---

## 4. Database TLS setup

The configuration is environment-aware — no code change needed between local and production:

| Situation | TLS | Verified? |
| --- | --- | --- |
| `NODE_ENV=production` | on | yes (`rejectUnauthorized: true`) |
| Remote `DB_HOST` (not localhost) | on | yes |
| `localhost` / `127.0.0.1` in development | off (plain TCP) | n/a |
| `DB_SSL=true` / `DB_SSL=false` | forced | yes when on |

The runtime and the Prisma CLI resolve the CA through one module,
`backend/src/config/database-tls.ts`: `DB_SSL_CA_PATH` first (absolute, or relative to the
working directory), then `aiven-ca.pem` next to the backend — an absolute path derived from
the module location, so it does not matter which directory you run from. If TLS is required
and no CA is found, **startup fails with a clear error** rather than connecting unverified.
Certificate verification is never disabled.

The Prisma CLI does not use the runtime driver. Its schema engine is a Rust binary that
verifies against OpenSSL's default trust store and accepts **no** CA file — not in the
connection string (`sslaccept=strict` only turns verification on) and not in
`prisma.config.ts`. Trust therefore has to be injected with `SSL_CERT_FILE`, which
`prisma.config.ts` points at a temp bundle of the system roots plus the database CA before
the engine starts. Without that bridge, `migrate status` against Aiven fails with
`P1011 … self-signed certificate in certificate chain` while
`openssl s_client -CAfile aiven-ca.pem` happily prints `Verify return code: 0 (ok)`.
Windows engine builds use Schannel and ignore `SSL_CERT_FILE`; there the CA has to be
installed in the OS certificate store.

`prisma migrate deploy` uses `DATABASE_URL`, so that URL must carry TLS parameters too:

```text
mysql://USER:PASSWORD@HOST:PORT/jay_hari_krushi?connection_limit=5&sslaccept=strict
```

A provider prints its URI with `?ssl-mode=REQUIRED` (MySQL Connector/J syntax). Prisma's
MySQL connector does not understand that parameter and ignores unknown parameters
silently, so `backend/src/config/database-url.ts` rewrites it to `sslaccept=strict` before
Prisma sees it. Certificate verification is never downgraded.

### Mismatch guard

The API runtime connects with `DB_HOST`/`DB_PORT`/`DB_USER`/`DB_PASSWORD`/`DB_NAME`; the
Prisma CLI connects with `DATABASE_URL`. If those describe different databases, migrations
land somewhere the app never reads — a green deploy with missing tables.

Both paths now call the same guard (`assertDatabaseConfigConsistent`): `src/server.ts` at
API startup and `prisma.config.ts` for every `prisma` command, including the
`preDeployCommand`. On a mismatch the process exits with the exact differing fields:

```text
Database configuration is inconsistent: the API runtime and the Prisma CLI would target different databases.

  - DATABASE_URL database is "defaultdb" but DB_NAME is "jay_hari_krushi"

```

Only fields whose `DB_*` variable is set are compared, so a deployment that supplies
nothing but `DATABASE_URL` still works. Passwords are compared but never printed.

---

## 5. Environment variables

### `jhk-api` (backend)

| Variable | Required | Example | Purpose | When | Secret |
| --- | --- | --- | --- | --- | --- |
| `PORT` | injected | `10000` | Port the API binds to (it listens on `0.0.0.0`) | runtime | no |
| `NODE_ENV` | yes | `production` | Enables `trust proxy`, TLS default, quieter logs | runtime | no |
| `JWT_SECRET` | **yes** | `openssl rand -hex 32` | Signs session JWTs; startup fails if missing | runtime | **yes** |
| `JWT_EXPIRES_IN` | no | `7d` | Session lifetime | runtime | no |
| `CLIENT_ORIGIN` | yes | `https://jhk-web.onrender.com` | CORS allow-list for direct API calls | runtime | no |
| `COOKIE_SECURE` | yes | `true` | Adds the `Secure` flag to the session cookie (HTTPS only) | runtime | no |
| `DB_HOST` | **yes** | `mysql-xxxx.aivencloud.com` | MySQL host | runtime | no |
| `DB_PORT` | **yes** | `25060` | MySQL port | runtime | no |
| `DB_USER` | **yes** | `jhk_app` | MySQL user; startup fails if missing | runtime | no |
| `DB_PASSWORD` | **yes** | `…` | MySQL password | runtime | **yes** |
| `DB_NAME` | **yes** | `jay_hari_krushi` | Database name | runtime | no |
| `DATABASE_URL` | **yes** | `mysql://…?sslaccept=strict` | Connection string for `prisma migrate deploy` | build/deploy | **yes** |
| `DB_SSL` | no | `true` | Force TLS on/off instead of the environment default | runtime | no |
| `DB_SSL_CA_PATH` | no | `/etc/secrets/aiven-ca.pem` | CA path when it is not `backend/aiven-ca.pem` | runtime | no |
| `UPLOAD_DIR` | **yes** in prod | `/var/data/uploads` | Root for product images; must be on the mounted disk | runtime | no |
| `MAX_UPLOAD_BYTES` | no | `5242880` | Max upload size (default 5 MB) | runtime | no |
| `STORE_UPI_ID` | no | `store@upi` | UPI id shown at checkout | runtime | no |
| `RAZORPAY_KEY_ID` | no | `rzp_test_…` | Enables online payments (public key id) | runtime | no |
| `RAZORPAY_KEY_SECRET` | no | `…` | Server-side key for order creation + signature checks | runtime | **yes** |
| `RAZORPAY_WEBHOOK_SECRET` | no | `…` | HMAC secret for `POST /api/payments/razorpay/webhook`; unset → endpoint returns 503 | runtime | **yes** |
| `PAYMENTS_RECONCILE_MINUTES` | no | `15` | Re-checks pending Razorpay orders; `0` disables | runtime | no |
| `AUTH_RATE_LIMIT_MAX` | no | `10` | Login/register attempts per window per IP | runtime | no |
| `INQUIRY_RATE_LIMIT_MAX` | no | `5` | Inquiry submissions per window per IP | runtime | no |
| `RATE_LIMIT_WINDOW_MS` | no | `900000` | Rate-limit window (15 min) | runtime | no |
| `ADMIN_EMAIL` / `ADMIN_PASSWORD` / `ADMIN_PHONE` / `ADMIN_FULL_NAME` | one-off | — | Only for the first `npm run seed:admin`; **remove afterwards** | one run | **yes** |

`STORAGE_PROVIDER` is read by `backend/src/config/env.ts` but no storage backend is
implemented for it — leave it unset (local disk is the only provider).

### Local development vs production (copy-paste)

Local — `backend/.env`, everything on `localhost`, no TLS:

```dotenv
NODE_ENV=development
DB_HOST=localhost
DB_PORT=3306
DB_USER=root
DB_PASSWORD=your-local-password
DB_NAME=jay_hari_krushi
# Prisma CLI (migrate/status/studio). Same database as DB_* above.
DATABASE_URL=mysql://root:your-local-password@localhost:3306/jay_hari_krushi?connection_limit=5
```

The `DB_*` values are the single source of truth: when `DATABASE_URL` is absent the CLI
derives its URL from them, and `npx prisma migrate dev|status|studio` from `backend/`
therefore always targets the local database.

Production — set these on the `jhk-api` service (never in git, never in `.env`):

```dotenv
NODE_ENV=production
DB_HOST=mysql-xxxxxxxx.aivencloud.com
DB_PORT=25372
DB_USER=jhk_app
DB_PASSWORD=…
DB_NAME=jay_hari_krushi
# SAME host/port/user/password/database as DB_* — only the format differs.
DATABASE_URL=mysql://jhk_app:PASSWORD@mysql-xxxxxxxx.aivencloud.com:25372/jay_hari_krushi?connection_limit=5&sslaccept=strict
```

Keep a gitignored copy of exactly these production values in `backend/.env.aiven` and paste
the same keys into the Render dashboard; `backend/.env` stays pointed at localhost so
development and the test suite never touch Aiven. `.env.aiven` is ignored by `git`
(`.env*`) and is not read by the app or the Prisma CLI.

Quick check against Aiven from a machine with network access (read-only — applies nothing):

```bash
cd backend
npx prisma migrate status          # prints the datasource it resolved
npx prisma migrate diff --from-config-datasource --to-schema prisma/schema.prisma --script
```

An empty diff means Aiven's structure already matches `schema.prisma`; do **not** run
`migrate deploy` before that is established.

### `jhk-web` (frontend)

| Variable | Required | Example | Purpose | When | Secret |
| --- | --- | --- | --- | --- | --- |
| `BACKEND_ORIGIN` | **yes** | `https://jhk-api.onrender.com` | Target of the `/api` and `/uploads` rewrites | **build time** | no |
| `NODE_VERSION` | yes | `22.23.1` | Node runtime for build and start | build | no |
| `PORT` | injected | `10000` | Port `next start` binds to | runtime | no |

That is the complete list: the frontend reads **no** other environment variables and has
no `NEXT_PUBLIC_*` values, so no database credentials or JWT secrets are ever exposed to
the browser bundle.

---

## 6. Blueprint deployment

1. Render Dashboard → **New → Blueprint Instance** → connect the GitHub repo.
2. Render reads `render.yaml` and shows both services. It will prompt for every
   `sync: false` value (the `DB_*`, `DATABASE_URL`, Razorpay keys) — paste them from §5.
3. `JWT_SECRET` is generated by Render (`generateValue: true`).
4. Apply. First deploys for both services start immediately; the API's pre-deploy command
   runs migrations before the new instance is promoted.

If you prefer manual setup, create each service with:

| | `jhk-api` | `jhk-web` |
| --- | --- | --- |
| Type | Web Service (Node) | Web Service (Node) |
| Root Directory | `backend` | *(repo root)* |
| Build | `npm ci --include=dev && npm run build` | `npm ci --include=dev && npm run build` |
| Pre-deploy | `npm run prisma:deploy` | — |
| Start | `npm start` | `npm start` |
| Health check | `/api/health` | `/` |
| Disk | 5 GB at `/var/data` | — |

`npm ci --include=dev` is deliberate: with `NODE_ENV=production`, a plain `npm ci` omits
`typescript`, `prisma` and `tailwindcss`, and the build fails.

---

## 7. Database migration

Paid plans: the pre-deploy command applies migrations on every deploy:

```bash
npm run prisma:deploy        # prisma migrate deploy
```

**Without pre-deploy support (free plan)**, run it once from the API service's Render Shell:

```bash
cd backend && npm run prisma:deploy
```

Or from your machine against the production database:

```bash
cd backend
DATABASE_URL='mysql://USER:PASS@HOST:PORT/jay_hari_krushi?sslaccept=strict' npx prisma migrate deploy
```

Rules:

- Use **`migrate deploy`** only. `migrate dev` can prompt for destructive resets.
- All 9 migrations are already applied cleanly to a fresh MySQL 8 database (verified).
- Check status: `npx prisma migrate status` → `Database schema is up to date!`
- Migrations are forward-only; roll back by restoring a backup, not by editing applied
  migration files.

---

## 8. First admin provisioning

The admin UI signs in through `POST /api/auth/login` and then requires `role === "ADMIN"`.

1. In the `jhk-api` dashboard, add `ADMIN_EMAIL`, `ADMIN_PASSWORD`, `ADMIN_PHONE`,
   `ADMIN_FULL_NAME` (use a generated password; never commit it).
2. Open the service **Shell** and run:

   ```bash
   cd backend && npm run seed:admin
   ```

   The script is idempotent: it refuses to create a duplicate and will not promote an
   existing customer automatically.

3. Sign in at `https://jhk-web.onrender.com/admin/login`, then **delete the `ADMIN_*`
   variables** from the dashboard and redeploy the API so the bootstrap values are gone.

`backend/prisma/seed-admin-demo.ts` (fake orders + demo admin) now refuses to run when
`NODE_ENV=production`, and no longer prints its password.

---

## 9. Persistent disk verification

The disk mount and `UPLOAD_DIR` must agree:

```text
Render disk:  mountPath /var/data
UPLOAD_DIR:   /var/data/uploads
Files:        /var/data/uploads/products/<uuid>.png
Public URL:   /uploads/products/<uuid>.png  (proxied web → api)
```

Verify:

1. Admin → Products → edit one → upload a JPG/PNG/WebP.
2. Confirm the image renders on the storefront.
3. Click **Manual Deploy → Restart** (or redeploy), reload the storefront — the image must
   still be there.
4. In the Shell: `ls /var/data/uploads/products | head` shows the file.

On the free plan disks are unavailable, so uploads are written to the deployment directory
and lost on every deploy. The API logs a warning at startup when `NODE_ENV=production` and
`UPLOAD_DIR` is unset. Existing local images in `backend/uploads/products/` are **not**
migrated automatically — copy any you need to the disk (or re-upload them) before launch.

---

## 10. Frontend ⇄ backend connectivity

`next.config.ts` reads `BACKEND_ORIGIN` at **build** time and bakes the rewrites into
`.next/routes-manifest.json`. Consequences:

- Setting `BACKEND_ORIGIN` only at runtime does nothing — the proxy falls back to
  `http://localhost:5000` and every API call returns `Internal Server Error`.
- Changing the API URL requires a **rebuild** of `jhk-web`.
- `BACKEND_ORIGIN` must be the API's public `https://…` origin, with no trailing slash.

Check the deployed build:

```bash
curl -s https://jhk-web.onrender.com/api/health
# {"success":true,"message":"OK"}
```

If that returns `Internal Server Error` while `https://jhk-api.onrender.com/api/health`
works, `BACKEND_ORIGIN` was wrong at build time → fix the variable and redeploy.

---

## 11. Razorpay webhook configuration

1. Razorpay Dashboard → Settings → Webhooks → Add:
   - URL: `https://jhk-api.onrender.com/api/payments/razorpay/webhook`
   - Secret: a long random string (this becomes `RAZORPAY_WEBHOOK_SECRET`)
   - Events: `payment.captured`, `order.paid`, `payment.failed`
2. Keep `RAZORPAY_KEY_ID` / `RAZORPAY_KEY_SECRET` on **test** keys until you sign off on the
   flow; switching to live keys is a deliberate, separate step.
3. Verification: the endpoint returns `503` when the secret is unset, `400` for a bad
   signature, and `200` for a valid event. A redelivery returns `200` with
   `{"note":"event already processed"}` (unique `(provider, event_id)` row).
4. `PAYMENTS_RECONCILE_MINUTES=15` sweeps orders whose payment was captured but whose
   callback/webhook never arrived.

Security properties (already implemented, verified by the backend suite): amounts come from
the server-side cart, the checkout signature is HMAC-verified in constant time, the payment
is re-fetched from Razorpay and checked for order/amount/currency/capture, and the
paid transition is a conditional update so webhook and browser callback cannot double-apply
or double-deduct stock.

---

## 12. Custom domains

1. Render → `jhk-web` → Settings → Custom Domains → add `www.example.com` / `example.com`.
2. Create the CNAME at your DNS provider; Render provisions the certificate automatically.
3. Add a domain to `jhk-api` too (e.g. `api.example.com`) **or** keep using the
   `onrender.com` URL, but then update `BACKEND_ORIGIN` and **redeploy the web service**.
4. Update on the API: `CLIENT_ORIGIN=https://www.example.com` (exact origin, no trailing
   slash), and redeploy.
5. If you change domains, re-check the Razorpay webhook URL.

---

## 13. HTTPS verification

```bash
curl -I https://www.example.com            # 200 (or 301 → https), valid certificate
curl -I http://www.example.com             # 301 to https
```

Cookies: with `COOKIE_SECURE=true`, sign in and inspect `Set-Cookie` — it must show
`HttpOnly; Secure; SameSite=Lax`. On plain HTTP the cookie is not sent, which looks like a
broken login; that is the expected fail-closed behaviour.

---

## 14. Post-deployment smoke testing

```bash
API=https://jhk-api.onrender.com
WEB=https://jhk-web.onrender.com

curl -s $API/api/health                                  # {"success":true,"message":"OK"}
curl -s -o /dev/null -w '%{http_code}\n' $WEB/            # 200
curl -s $WEB/api/products | head -c 120                   # proxied JSON
curl -s "$API/api/products?page=2&pageSize=12" | head -c 200   # pagination metadata
```

Browser checklist:

1. Register → cart → COD checkout → order appears under `/orders`.
2. `/admin/login` with the owner account → dashboard, products, orders, inventory.
3. A customer account must get **403** on admin pages, and logged-out users are redirected.
4. Upload a product image, restart the service, confirm it still renders.
5. Razorpay test payment (if configured): popup completes, order becomes `paid`/`confirmed`.
6. `/shop/products` paging reaches the last page and search resets to page 1.

---

## 15. Rollback

1. Render → service → **Deploys** → choose the last good deploy → **Rollback**.
2. Roll back **both** services if the change spanned them; the web build embeds the API URL.
3. Database: migrations are forward-only. If a release included a destructive migration,
   restore the database from the backup taken before the deploy, then deploy the older
   code that matches that schema.
4. Backups: `mysqldump --single-transaction --routines --triggers -u USER -p DB > backup.sql`
   (see `docs/production-config.md` §5). Test the restore path into a disposable database.

---

## 16. Common deployment failures

| Symptom | Cause | Fix |
| --- | --- | --- |
| `Internal Server Error` on every `/api/*` from the web service | `BACKEND_ORIGIN` missing/incorrect **at build time** | Set it, rebuild `jhk-web` |
| API restarts at boot: `Missing required environment variable: JWT_SECRET` / `DB_USER` | Missing mandatory var | Add it in the dashboard |
| `Database TLS is enabled but no CA certificate was found` | `aiven-ca.pem` not present in `backend/`, or `DB_SSL_CA_PATH` wrong | Restore/commit the CA or fix the path |
| `self-signed certificate in certificate chain` / `UNABLE_TO_VERIFY_LEAF_SIGNATURE` | CA does not match the server | Use the Aiven project CA for that service |
| `Can't reach database server` | Wrong `DB_HOST`/`DB_PORT`, or Aiven allow-list | Check Aiven console + allowed IPs |
| Build fails: `tsc: not found`, `Cannot find module 'typescript'` | `npm ci` without dev dependencies | Build command must use `npm ci --include=dev` |
| Pre-deploy command unavailable / skipped | Free plan | Run `cd backend && npm run prisma:deploy` in the Shell |
| Health check fails on the API | Wrong start command or root directory | Root `backend`, start `npm start`, port from `PORT` |
| Login succeeds then immediately logs out | `COOKIE_SECURE=true` while testing over HTTP | Use HTTPS, or set `false` only for staging/HTTP |
| Product images vanish after deploy | No disk, or `UPLOAD_DIR` not on the mount | Attach disk, set `UPLOAD_DIR=/var/data/uploads` |
| First request after idle takes ~50 s | Free instances sleep | Upgrade to a paid instance for production |
| Webhook returns `503` | `RAZORPAY_WEBHOOK_SECRET` unset | Add it and redeploy |
| Order stays `pending` after paying | Webhook secret/URL wrong and no callback | Verify webhook deliveries, enable `PAYMENTS_RECONCILE_MINUTES` |

---

## 17. Free plan vs paid plan

| Capability | Free | Paid (Starter+) |
| --- | --- | --- |
| Web services | ✅ (sleep after ~15 min idle) | ✅ always on |
| Pre-deploy command | ❌ (run migrations via Shell) | ✅ |
| Persistent disk | ❌ (uploads lost on deploy) | ✅ `/var/data` |
| Disk size in blueprint | — | 5 GB |
| Custom domains + TLS | ✅ | ✅ |
| Memory/build headroom | tight (OOM during `next build` is common) | comfortable |

A production shop with uploads needs a paid instance for `jhk-api` at minimum.

---

## 18. Security notes and known limitations

Implemented and verified:

- Passwords hashed with bcrypt (12 rounds); JWTs signed with a required secret, 7-day expiry.
- Session cookie HttpOnly + SameSite=Lax + `Secure` when `COOKIE_SECURE=true`.
- `requireAdmin` re-reads the role from the database on every admin request (role changes
  take effect immediately); customers receive 403.
- All admin routes behind auth; `/api/admin/auth/*` is now mounted before the guarded admin
  router (previously unmounted and always 401).
- Uploads: MIME allow-list (JPEG/PNG/WebP), size limit, random UUID filenames, static serving
  without directory traversal.
- Generic error bodies (`Something went wrong…`), details logged server-side only.
- Prisma parameterises all queries.
- Rate limiting on login/register/inquiry/admin-login.

Known limitations (documented, not fixed):

- **Rate-limit state is in-memory per instance.** Multiple Render instances each keep their
  own counters; use a shared store (e.g. Redis) if you scale horizontally.
- **No token revocation list**; logout clears the cookie but a copied JWT stays valid until
  it expires. Rotating `JWT_SECRET` invalidates all sessions.
- **Storefront requires sign-in** to browse `/shop/products` (existing product decision).
- Admin uploads in `backend/uploads/products/` are not migrated to the production disk.
- This is a review of the code, not a security certification.
