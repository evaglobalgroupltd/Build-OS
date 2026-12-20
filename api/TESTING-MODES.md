# Easy settings for testing, and how to make them strict again

Build OS has a handful of **safety switches**. For testing they can be switched to "easy" so people can try every flow
without documents, real payments or a working email service. Each switch is a **setting**, not a change to the code,
so making things strict again means changing settings back, nothing more.

The admin page **Users → Settings** shows, at any moment, exactly which switches are easy, and says
"Ready for real users" only when every one of them is strict.

## The switches

| Setting | Easy (testing) | Strict (live) | What it controls |
|---|---|---|---|
| `ENVIRONMENT` | `development` | `production` | `development` allows **test payments**: a "Simulate payment" button adds free money to a wallet. Production refuses it. |
| `PAYMENT_PROVIDER` | `mock` | `paystack` | `mock` = fake payments. `paystack` = real payments (use your `sk_test_` key first, `sk_live_` when ready). |
| `WITHDRAW_REQUIRE_VERIFIED` | `false` | `true` | Whether an account needs admin-approved documents before withdrawing money. |
| `REQUIRE_VERIFIED_EMAIL` | `false` | `true` | Whether an account must confirm its email before withdrawing money. |
| `REQUIRE_VERIFIED_TO_BID` | `false` | `true` | Whether contractors and suppliers must be verified before bidding or quoting. |
| `WITHDRAW_DAILY_LIMIT_KOBO` | `0` (no limit) | e.g. `500000000` (₦5,000,000) | The most one person can withdraw in 24 hours. |
| `EMAIL_LOG_ONLY` | `true` | remove it, or `false` | `true` writes emails to the log instead of sending them. **Ignored in production.** |

## Things that are NOT switches, on purpose

These stay strict even while testing, because loosening them would let anyone take money or accounts, and the test
would no longer show how the real system behaves:

- Payment confirmations are checked against the provider's signature and then confirmed with the provider directly.
- Login, passwords, sessions and the sign-in lockout.
- The ledger: every money movement is a balanced entry, and money can never be spent twice.
- Who can see and do what (clients, contractors, project managers, suppliers, admins).

Admins can already do every step of a project by hand (start, verify, approve, decide disputes, confirm an email,
approve verification), which is usually all a tester needs to "skip ahead".

## Test with a separate copy, never the live site

Test settings (especially `ENVIRONMENT = development`) must never run on the site real people use. Keep a **staging**
copy: its own Worker, database and file storage.

```bash
cd api
cp wrangler.staging.jsonc.example wrangler.staging.jsonc

npx wrangler d1 create build-os-staging                 # copy the database_id it prints into wrangler.staging.jsonc
npx wrangler r2 bucket create build-os-files-staging

npx wrangler d1 migrations apply build-os-staging --remote -c wrangler.staging.jsonc
npx wrangler secret put JWT_SECRET -c wrangler.staging.jsonc               # paste a long random string at the prompt
npx wrangler secret put PAYMENT_WEBHOOK_SECRET -c wrangler.staging.jsonc   # paste another one
npx wrangler deploy -c wrangler.staging.jsonc
```

Then build and deploy a staging website that points at it:

```bash
cd ..
VITE_API_BASE_URL=https://build-os-api-staging.<your-subdomain>.workers.dev/api npm run build
npx wrangler deploy --name build-os-staging
```

Put the staging website's address into `APP_URL` and `ALLOWED_ORIGINS` in `wrangler.staging.jsonc`, then deploy the API
once more.

Create the first admin for staging with `node scripts/create-admin.mjs ...` and run the SQL it prints against
`build-os-staging` (`npx wrangler d1 execute build-os-staging --remote -c wrangler.staging.jsonc --command "..."`).

## Testing without email

With `EMAIL_LOG_ONLY = true` nothing is emailed. Two easy ways to carry on:

- **Confirm by hand:** Admin → Users → **Confirm email** next to anyone.
- **Read the link:** the email, including its link, is in the Worker log (Cloudflare dashboard, Workers, the staging
  Worker, Logs; or `npx wrangler tail build-os-api-staging`).

## Making it strict again

1. Use the real configuration (`wrangler.prod.jsonc`) with `ENVIRONMENT = production`, `PAYMENT_PROVIDER = paystack`,
   the three `REQUIRE_VERIFIED_*`/`WITHDRAW_REQUIRE_VERIFIED` switches set to `true`, a daily limit set, and no
   `EMAIL_LOG_ONLY`.
2. Deploy, log in as an admin, open **Users → Settings**, and press **Check again**.
3. When it says **Ready for real users** and the checks are green, you are strict.
