# Build OS API

The backend for Build OS: a Cloudflare Worker (TypeScript, [Hono](https://hono.dev)) with a D1 SQL database and R2 file storage. It lives in this `api/` folder and deploys separately from the frontend.

## What is built so far

| Slice | What it does | Files |
|---|---|---|
| 1. Accounts | Sign up, sign in, refresh tokens, profile, password change, admin user management, audit log | `src/auth.ts`, `src/admin.ts`, `migrations/0001_accounts.sql` |
| 2. Projects | Projects, milestones with an enforced workflow, evidence with file upload | `src/projects.ts`, `migrations/0002_projects.sql` |
| 3. Escrow ledger and payments | Wallets, project escrow, paying contractors on approval, payouts, a tamper-evident double-entry ledger, mock payment provider | `src/ledger.ts`, `migrations/0003_ledger.sql` |
| 4. Procurement and bids | next | |
| 5. Messages, notifications, documents, verification, disputes | next | |

`src/access.ts` holds the shared "who may see this project" rules. `src/lib.ts` holds the shared pieces (errors, validation, password and token security, audit helper). `src/index.ts` wires everything up.

## Run it on your computer

You need Node 20 or newer.

```
cd api
npm install
cp .dev.vars.example .dev.vars
npx wrangler d1 migrations apply build-os --local
node scripts/create-admin.mjs you@example.com 'AStrongPassword1' 'Your Name'
```

The last command prints one line of SQL. Run it (paste the whole line between the quotes):

```
npx wrangler d1 execute build-os --local --command "PASTE THE SQL HERE"
```

Start the API:

```
npx wrangler dev
```

It listens on http://127.0.0.1:8787. Check it: http://127.0.0.1:8787/api/health

Run the tests (they use the real Workers runtime and a real database):

```
npm test
```

## Put it live on Cloudflare

Do these once, in order, from the `api/` folder. You need to be signed in: `npx wrangler login`.

1. Create the database, then copy the `database_id` it prints into `wrangler.jsonc` (replace the zeros):
   ```
   npx wrangler d1 create build-os
   ```
2. Create the file bucket:
   ```
   npx wrangler r2 bucket create build-os-files
   ```
3. Set the two secrets (use a long random value for each, for example from `openssl rand -base64 48`):
   ```
   npx wrangler secret put JWT_SECRET
   npx wrangler secret put PAYMENT_WEBHOOK_SECRET
   ```
4. In `wrangler.jsonc`, set `ALLOWED_ORIGINS` to your website address, for example `https://build-os.yourname.workers.dev` (comma-separate several).
5. Create the tables, then create your admin account on the live database:
   ```
   npx wrangler d1 migrations apply build-os --remote
   node scripts/create-admin.mjs you@example.com 'AStrongPassword1' 'Your Name'
   npx wrangler d1 execute build-os --remote --command "PASTE THE SQL HERE"
   ```
6. Deploy:
   ```
   npx wrangler deploy
   ```

Your frontend's deploy is separate and unchanged. Later, set `VITE_API_URL` to the API's address when the frontend is wired to it.

## Money, in plain words

- **One rule:** money is only ever *moved*, never created or destroyed. Every movement is one journal entry whose postings add up to exactly zero.
- **Where money goes:** outside world → wallet (top-up) → project escrow (client funds it) → contractor wallet (when the client approves a milestone) → bank (withdrawal). A refund moves escrow money back to the client's wallet.
- **Approving a milestone pays the contractor in the same step.** Either both happen or neither does. It refuses if the escrow does not cover the milestone, and the milestone stays waiting.
- **The database enforces the safety rules**, not just the code: postings cannot be edited or deleted, real accounts cannot go below zero (even if two requests race), and a repeated request cannot move money twice (idempotency keys).
- **Platform fee:** set `PLATFORM_FEE_BPS` in `wrangler.jsonc` (100 = 1%, `"0"` means no fee, capped at 20%). It is taken from the contractor's side of each milestone payment and rounded down to a whole kobo.
- **Check the books any time:** `GET /api/admin/ledger/summary` reports `ok: true` only if every entry balances, every stored balance matches its postings, and all accounts add up to exactly zero.

### Payments: mock today, real later

Pay-ins go through a swappable *payment provider*. Only `mock` exists. With `PAYMENT_PROVIDER=mock`, a top-up is started with `POST /wallet/fund` and finished with `POST /payments/:id/mock-complete`. **That mock finishing endpoint is switched off when `ENVIRONMENT` is `"production"`**, so a live site can never hand out free money. The consequence is deliberate: until a real provider (Paystack, Flutterwave...) is added, a production site cannot take real top-ups.

To add a real provider, implement `createCharge` for it in `src/ledger.ts` and point its webhook at `POST /api/webhooks/payments`. The webhook is already built: it accepts only requests signed with `PAYMENT_WEBHOOK_SECRET`, and repeated deliveries are harmless. Check the provider's own signature format and adapt the verification to match it.

Escrow holds real people's money. Before going live, get advice on the licensing and regulatory rules for escrow in Nigeria. Usually that means a licensed partner holds the funds while this ledger records who owns what.

## How it works

- **Roles.** `client`, `diaspora_client`, `contractor`, `market_place`, `professional` can sign themselves up. `project_manager` and `admin` are created by an admin only.
- **Money** is always whole **kobo** (1 naira = 100 kobo) in the API and the database, never decimals.
- **Sign-in.** Access tokens last 15 minutes. Refresh tokens last 30 days, are stored only as hashes, and rotate on every use. Reusing an old one ends that whole login chain.
- **Every request re-checks the account**, so suspending someone takes effect immediately.
- **Audit log.** Every change writes a row in the same transaction as the change.
- **Milestone workflow** (enforced by the server): `pending → in_progress → submitted → under_review → approved`, with `rejected` sending it back to the contractor.

### Endpoints

Everything is under `/api`. Errors look like `{ "error": { "code", "message", "details?" } }`.

- Auth: `POST /auth/register`, `/auth/login`, `/auth/refresh`, `/auth/logout`, `/auth/logout-all`; `GET`/`PATCH /me`; `POST /me/password`
- Admin: `GET`/`POST /admin/users`, `PATCH /admin/users/:id`, `GET /admin/audit`
- Projects: `POST`/`GET /projects`, `GET`/`PATCH /projects/:id`, `PUT /projects/:id/contractor`, `PUT /projects/:id/pm`, `POST`/`DELETE /projects/:id/members`
- Milestones: `POST`/`GET /projects/:id/milestones`, `PATCH /milestones/:id`, `POST /milestones/:id/{start,submit,verify,reject,approve}`
- Evidence: `POST`/`GET /milestones/:id/evidence`, `PUT`/`GET /evidence/:id/file`, `PATCH /evidence/:id/review`
- Wallet and payments: `GET /wallet`, `POST /wallet/fund`, `GET /payments`, `GET /payments/:id`, `POST /payments/:id/mock-complete` (mock only), `POST /webhooks/payments` (signed), `POST /wallet/withdraw`, `GET /payouts`, `POST /payouts/:id/mock-complete` (admin, mock only)
- Escrow: `GET /projects/:id/escrow`, `POST /projects/:id/escrow/fund` (send an `Idempotency-Key` header so retries are safe), `POST /projects/:id/escrow/refund` (admin)
- Admin ledger: `GET /admin/ledger/summary`, `GET /admin/ledger/entries`

## Known limits (honest list)

- **Refresh tokens are returned in the response body**, so the frontend has to store them. Serving the API on the same website address as the frontend would let us move them into secure cookies later.
- **D1 is SQLite.** It is fine for launch. If Build OS outgrows it, the code keeps all database access in plain SQL so a move to Postgres is a contained job.
- **Email and phone are not verified yet**, and there is no password-reset email yet. Both need an email or SMS provider.
- **Disputes do not freeze money yet.** A disputed milestone is not wired into the ledger; that arrives with the disputes slice.
- **Withdrawals keep only the last four account digits**, which is enough for the mock. A real bank transfer needs the full number sent to the provider at request time.
- **File uploads trust the declared file type** and are limited to 15 MB. Virus scanning is not included.
