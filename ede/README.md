# Eddie’s Demand Engine (EDE v1)

EDE adds a mobile-friendly, anonymous five-question product survey and a separate, optional early-access signup to the public site. It uses the existing static site, the existing `/api` Worker, the existing Firebase project for email-link confirmation, and a D1 binding for storage. It does not expose a survey read or admin endpoint.

## Data separation

- `ede_surveys` contains only the validated answers and a random idempotency key. Rows are removed after 12 months on the next EDE request.
- `ede_waitlist` contains email consent evidence and a confirmed address. Pending entries expire after 24 hours.
- `ede_rate_limits` contains a keyed hash of the source IP, an action name, and a short-lived request count. Raw IP addresses are not stored. Expired records are removed on the next EDE request.
- Survey and waitlist rows are not joined, and no response includes survey answers or email addresses.
- EDE analytics events are sent through the existing GA4 consent script only when the visitor has separately accepted analytics. Events contain no answers, email, auth token, or Firebase user id.

## Existing service review

- GitHub Pages serves the static site at `eddiesworld.de`.
- `firebase-config.js` identifies the existing `mg-challenge` Firebase project. The EDE flow uses its Authentication email-link REST endpoints; it does not write to Firestore or change Firebase rules.
- `delivery/worker.mjs` already serves the existing delivery module. It now dispatches `/api/ede/*` to an independent EDE module and leaves other requests on the existing delivery handler.
- `assets/ga4-consent.js` continues to gate optional GA4. EDE does not change the Measurement ID or consent behavior.
- `datenschutz/index.html` describes the new survey, list, temporary abuse-prevention hash, retention, and optional analytics events.

## Deliberate rollout gate

The repository does not contain a Wrangler file or a confirmed Cloudflare D1 binding. No database or Worker route was created or changed by this PR. Before any deployment, verify the Cloudflare account's current plan and limits, then configure the existing Worker with:

1. A D1 database on the existing account and an `EDE_DB` binding. Apply `schema.sql` once. Do not select or upgrade to a paid plan for this change.
2. `EDE_ORIGIN=https://eddiesworld.de`.
3. `EDE_FIREBASE_API_KEY` set to the existing public Web API key from `firebase-config.js`.
4. `EDE_HASH_SECRET` as a secret with at least 32 random bytes; do not commit it. Keep it stable while EDE data exists, because it keys both abuse-prevention hashes and waitlist deduplication.
5. An existing Worker route for `eddiesworld.de/api/ede/*` to the same Worker that already serves `/api/delivery/*`.
6. Firebase Authentication Email/Password and Email Link sign-in enabled, with `eddiesworld.de` authorized. Check the project's actual email quota and billing plan before enabling the flow; do not upgrade billing to bypass a quota.

Firebase currently documents a Spark-plan limit of five email-link sign-in emails per day. This implementation also caps requests per IP, but does not raise Firebase's project-wide limit. Confirm the project's plan before rollout and keep the signup disabled if that limit is too low; do not attach billing to increase it.

If the existing Cloudflare account has no remaining free D1 database slot or its plan/limits would create a charge, stop before creating or binding anything. The current Worker endpoint returns a service-unavailable response until its required binding and settings are configured. The site code does not make a live deployment safe by itself.

## Validation

Run the repository unit suite with:

```sh
node --test tests/*.test.cjs tests/*.test.mjs
```

The EDE tests mock Firebase and D1. They verify request validation, same-origin checks, data separation, idempotency, rate limits, email verification, and unsubscription. They do not replace a real Firebase email-link check or a deployed Worker/D1 integration check.
