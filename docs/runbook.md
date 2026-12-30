# Runbook

## HR people changes that stopped part way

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

## Setting up an HR member's authenticator

An HR member reaches HR pages only with an authenticator an operator has confirmed.

1. `create <email> hr` (or `enrolment-grant`, or `reset-authenticator`) prints a one-time code,
   valid for four hours. Give the member their password and their code by different routes, such
   as one in person and one by phone, so that one intercepted message holds neither alone.
2. The member signs in, enters the code on `/auth/enrol`, adds the authenticator app and enters
   its code. The page then says an operator must confirm it.
3. Before confirming, ask the member, in person or by phone, whether they set up this authenticator
   at the time the command shows. The check that it was set up through the application rests on
   records the web application's database login can write, so someone holding that login and the
   member's password could fake one; only the member can tell you it was them.
4. Run `npm run auth:provision -- confirm-enrolment <email> --operator <your email>` in a terminal.
   Check what it shows, retype the email and answer yes. The member can then reload the page or
   sign in again to reach the HR pages. Leave out `--operator` only when the member is the sole
   active HR member, such as the first HR account of a new installation: they then confirm their
   own setup, and it is recorded as a bootstrap, with operator none. With another active HR member,
   that member confirms it, and no one can confirm their own.

Don't issue a new code (`enrolment-grant`) while a member is waiting for confirmation: the newer
code voids their setup, confirm-enrolment then refuses it, and the member needs
`reset-authenticator` and a fresh start.

The web, database and Auth hosts need synchronised clocks, within 5 seconds of each other. A web
host more than 5 seconds behind the database fails every setup when its use is recorded, and an
Auth host more than 5 seconds ahead of the web host makes confirm-enrolment refuse the setup as
"not created during that setup".

If confirm-enrolment refuses, it says why and changes nothing:

- **the member hasn't finished setting up the app**: they finish on the setup page; if their
  code expired or was replaced, issue a new one with `enrolment-grant`.
- **the account already has a trusted authenticator**, or **needs exactly one verified
  authenticator** (two or more, or one of another kind): run `reset-authenticator`, then give the
  member the new code.
- **the authenticator was created before the last reset**: it is left from a reset that stopped
  part way. Run `reset-authenticator` again.
- **This member's trusted ids are full**: run `reset-authenticator`.
- **no answer was given**, **the email typed does not match** or **the answer was not yes**: run it
  again when you have checked with the member.
- **The trust changed meanwhile**: something changed the member's entry while you answered, such as
  another operator or a reset. Run it again.
- **its setup used a code that is not the newest**: usually someone issued a newer code while the
  member was waiting. Run `reset-authenticator` and start again.
- **no setup with a one-time code names it**, **the newest code predates the last reset**, **its
  setup came before the last reset**, **its setup was not made while the code was valid**, or **it
  was not created during that setup**: the authenticator was not set up through the application
  with the member's current code. Treat it as suspect: run `reset-authenticator` and start again.

<!-- Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE. -->
