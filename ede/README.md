# Eddie’s Demand Engine (EDE v1)

EDE adds a mobile-friendly, anonymous five-question product survey and a separate, optional early-access signup to the public site. It uses the existing static site, a dedicated `workers.dev` Worker, the existing Firebase project for email-link confirmation, and a D1 binding for storage. It does not expose a survey read or admin endpoint.

## Data separation

- `ede_surveys` contains only the validated answers and a random idempotency key. Rows are removed after 12 months on the next EDE request.
- `ede_waitlist` contains email consent evidence and a confirmed address. Pending entries expire after 24 hours.
- `ede_rate_limits` contains a keyed hash of the source IP, an action name, and a short-lived request count. Raw IP addresses are not stored. Expired records are removed on the next EDE request.
- Survey and waitlist rows are not joined, and no response includes survey answers or email addresses.
- EDE analytics events are sent through the existing GA4 consent script only when the visitor has separately accepted analytics. Events contain no answers, email, auth token, or Firebase user id.

## Existing service review

- GitHub Pages serves the static site at `eddiesworld.de`.
- `firebase-config.js` identifies the existing `mg-challenge` Firebase project. The EDE flow uses its Authentication email-link REST endpoints; it does not write to Firestore or change Firebase rules.
- The EDE API is isolated at `https://eddie-ede.keschflow.workers.dev/api/ede`. Do not change any existing delivery Worker, zone, or DNS record.
- `assets/ga4-consent.js` continues to gate optional GA4. EDE does not change the Measurement ID or consent behavior.
- `datenschutz/index.html` describes the new survey, list, temporary abuse-prevention hash, retention, and optional analytics events.

## Deliberate rollout gate

No database, Worker, Firebase setting or live deployment has been changed. Verify the Cloudflare account's free plan and capacity, and confirm the worker and database names are not in use by another application.

1. In the existing account, create a dedicated `eddie-ede` D1 database and apply `schema.sql` once. Never use `kf001-owner-state`.
2. Deploy only `ede/worker.mjs` as the separate `eddie-ede` Worker on the existing `keschflow.workers.dev` subdomain. Copy `wrangler.example.toml` to a local deployment config, fill the new database ID and public Firebase web API key, then bind `EDE_DB`. Do not configure any DNS or custom routes.
3. Set `EDE_HASH_SECRET` as a Worker secret using at least 32 cryptographically random bytes. Do not commit it, and keep it stable after rollout.
4. Verify Firebase Email Link sign-in is enabled and authorize `eddiesworld.de` as the return domain. Do not authorize the API host as a return domain. Do not change any billing plan.
5. Verify the new API before publishing the site: a JSON POST preflight from `https://eddiesworld.de` must be allowed, other origins and non-EDE paths refused. Confirm the live database is the dedicated binding. Then publish the static page and check survey storage and one real pending-to-confirmed email flow. Keep the page unlinked and noindex pending this live check.
6. If the account, quota or low-risk deploy cannot be verified, do not deploy or merge. Roll back by unpublishing the EDE page or rolling back only the EDE Worker; never redeploy the existing delivery Worker.

The browser sends no cookies to the API. CORS is not authentication; server validation, rate limits and Firebase token checks still apply.

## Validation

Run the repository unit suite with:

```sh
node --test tests/*.test.cjs tests/*.test.mjs
```

The EDE tests mock Firebase and D1. They verify request validation, same-origin checks, data separation, idempotency, rate limits, email verification, and unsubscription. Standalone Worker tests cover strict CORS, known paths, credential-free access, and error responses. They do not replace a real Firebase email-link check or a deployed Worker/D1 integration check.
