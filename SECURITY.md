# Security policy

NEXTVO Admin reads and writes a shared production catalogue and customer data, so
security reports are treated as urgent.

## Reporting a vulnerability

**Do not open a public issue for a security problem.**

Report it privately to the repository owner through GitHub's
[private vulnerability reporting](https://docs.github.com/en/code-security/security-advisories/guidance-on-reporting-and-writing-information-about-vulnerabilities/privately-reporting-a-security-vulnerability)
on `AKIRA14-sys/nextvo-admin` (Security → Advisories → Report a vulnerability).

Please include the affected file or route, the impact, and reproduction steps. Do not
include live customer data, credentials, or production URLs containing tokens.

## Scope

In scope:

- authentication and authorization boundaries (`src/middleware.ts`,
  `src/app/(admin)/layout.tsx`, `src/lib/supabase/config.ts`);
- the importer's SSRF protections and size limits
  (`src/lib/server/safe-remote-fetch.ts`, `src/lib/server/bounded-body.ts`);
- Row Level Security, grants and functions in `supabase/admin-setup.sql` and
  `supabase/migrations/`;
- anything that exposes supplier costs, customer records, or the private
  `nextvo_admin_product_details` table to non-administrators;
- the payment webhook (`src/app/api/payments/[provider]/route.ts`) — signature
  verification, event replay, and amount handling;
- the notification and cron endpoints (`src/app/api/notify/order`, `src/app/api/cron/low-stock`);
- the Control Center migrations and their admin write functions
  (`supabase/migrations/20261205100*.sql`), including the order read grant and the
  balance-payment token. A `balance_payment_token` is a bearer credential that pays off an
  order: treat any leak of one as an incident.

Out of scope:

- findings that require a leaked service-role key (this project never uses one);
- the documented, intentional limitations in the README (the storefront does not read
  Admin settings; the payment ledger is read-only until a provider webhook exists);
- issues in the separate storefront repository.

## Design invariants

Changes that break these should be treated as security regressions:

1. Administrator membership is read only from trusted Supabase Auth `app_metadata`.
   Never from `user_metadata`, a profile row, client state or local storage.
2. Every privileged read and write is enforced again by RLS or by a `security definer`
   function that checks `nextvo_is_admin()` before doing any work.
3. The browser only ever holds the publishable/anon key. No service-role key.
4. Outbound fetches go through `fetchPublicResource`: HTTPS only, public addresses
   only, DNS pinned, redirects revalidated, response size bounded.
5. Request bodies are read through `src/lib/server/bounded-body.ts` so a chunked body
   cannot be buffered without a cap.
6. The verified-payment ledger is written only by signature-verified provider webhooks.
   Nothing that holds the publishable key can insert a `verified` payment, and the
   webhook fails closed when its signing secret is unset.
7. The service-role key is read in exactly one module (`src/lib/supabase/admin.ts`) and is
   used only by the payment webhook, which is called by a payment provider rather than by
   a signed-in admin.
8. Outbound WhatsApp messages are composed server-side from an order re-read through an
   admin-guarded RPC; the client cannot choose the recipient or the body.
9. The Control Center never widens a storefront table. `store_settings`, `store_reviews`
   and `shipping_zones` stay SELECT-only for shoppers; writes go through admin-guarded
   `security definer` functions, and no migration grants a write on `orders` to a
   non-admin.
10. A customer review can never be published while it still reads as placeholder text,
    and no migration seeds an invented name or testimonial.
