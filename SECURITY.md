# Security

Multi-user architecture (Cloudflare Worker + D1). No third-party auth or
database vendor is used in development; the design below keeps the future
operating cost at $0 until production traffic outgrows the free tiers.

## Data model

- `users` — email + PBKDF2-HMAC-SHA256 password hash (600k iterations,
  per-user 16-byte salt). Plaintext passwords are never stored or logged.
- `sessions` — server-side sessions. Only the SHA-256 hash of the cookie
  secret is stored, so logout/revocation is immediate and a database leak
  does not expose live sessions.
- `records`, `pending_notifications`, `webhook_tokens`, `api_keys` — every
  row is scoped by `owner_id`. The owner is taken **only** from the
  authenticated session, never from client-supplied ids.
- `users.plan` / `users.plan_status` — server-side entitlement source of
  truth. Set `PLAN_GATING_ENABLED=true` (Worker var/secret) only after the
  Stripe webhook sync is live; entitlement checks run server-side on writes.

## Auth & cookies

- Signup/login: `POST /api/session` with `{action:"signup"|"login", email, password}`.
  Passwords require ≥ 12 characters. Login uses a dummy hash for unknown
  emails to reduce timing differences.
- Session cookie: `__Host-notion_cards`, `HttpOnly; Secure; SameSite=Strict`,
  7-day server-side expiry.
- Rate limits: 5 auth attempts/min/IP (`AUTH_RATE_LIMITER`) and
  120 writes/min/user (`WRITE_RATE_LIMITER`).
- All writes require a same-origin `Origin` header.

## Webhooks

- Each user manages their own tokens via `POST /api/webhook-tokens`
  (raw token `wh_…` returned **once**; only its SHA-256 hash is stored).
- `POST /api/webhook/notification` with `Authorization: Bearer <token>`
  acts only on that token owner's records. Ambiguous matches go to the
  owner's review queue (7-day / 100-item retention).

## Browser headers

HTML responses carry a per-request CSP nonce, HSTS, `frame-ancestors 'none'`,
`X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`, and
`Permissions-Policy`. API responses are `private, no-store` with `nosniff`.

## Before charging money (TODO)

- Add email verification + password-reset flow (needs an email provider).
- Add Stripe Checkout/Portal + signed webhook sync into `plan`/`plan_status`,
  then set `PLAN_GATING_ENABLED=true`.
- Add account deletion + data export, automated encrypted backups with a
  tested restore, and privacy policy / terms review.
- Protect the Cloudflare, GitHub, and Stripe admin accounts with passkeys.
