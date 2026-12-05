# Runbook: HR people changes that stopped part way

Some HR changes reach the account service (Supabase Auth) as well as the database. Each records
what it is about to do first, so the audit trail always shows a change that did not finish, under
the request id the page showed.

- **account_pending** (invitation): the invitation reached the account service, but the membership
  was not written. Find the request id in the person's history, then run
  `npm run auth:provision -- create <email> <role>` (or `invite`) for the same email and role. It finds the account
  by email and writes the membership; it never makes a second account.
- **ban_pending** (disable or terminate): access is already refused, because the membership is
  disabled, but banning the account or ending its sessions failed. Run
  `npm run auth:provision -- disable <email>`, which bans the account and ends its sessions.
- **A reset with `--expire-password` whose new password the account service rejects** (for example,
  the same as the old one): the single-use password change was spent before the account service was
  called, so the member needs another `npm run auth:provision -- reset-authenticator <email> --operator <email>
--expire-password`.

<!-- Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE. -->
