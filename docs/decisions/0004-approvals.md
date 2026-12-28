# 0004: How requests are submitted, approved and kept

- **Status:** Accepted. Being built.
- **Scope:** forms that employees submit as requests, how a request is approved or ends, and what is kept
  afterwards. The forms are synthetic samples: a leave request, an equipment request and an address change.

## Context

Employees will fill in HR forms and submit them as requests, and managers and HR decide each request. A
workflow like this sees two kinds of trouble:

- People: someone approves their own request, a decision is made on an out-of-date page, or a request is left
  with nobody able to decide it.
- Data: answers such as a home address outlive their use, or reach someone who has no reason to see them.

The platform holds no real employee data and makes no HR decisions of its own. Every request is decided by a
person, and nothing is approved automatically.

## Decision

### Chains

Each form has a fixed approval chain, set in code and versioned with the form:

- **Manager, then HR:** the leave and equipment requests.
- **HR only:** the address change. A manager has no reason to see a home address.

The manager who decides is the requester's manager at the time of deciding, not at the time of submitting.
After a reassignment, the new manager decides.

The manager step is skipped only for the person at the top of the organisation, who has no manager at all. The
skip is recorded as such.

### Who may decide

- **Nobody acts on their own request.** Approve, reject, skip and close are refused when the person acting is the
  requester, compared by both account and person. Withdrawing is the only action open to the requester. The
  rule is a named list of actions, and a test fails if a new action is added without being placed on it.
- **Two different people check every request with two steps.** The HR step needs an HR member other than
  whoever decided or skipped the manager step. In a company with few HR members, some requests will therefore
  wait. That is intended.
- **Re-checked when the decision is written.** Whether the person may decide is checked inside the same database
  transaction that records the decision. That transaction also writes the organisation's guard documents, which
  every change of manager, termination, disabling or demotion also writes. So a decision racing such a change
  conflicts, and is retried on fresh data.
- **HR confirms with a fresh code.** HR members enter a fresh second-factor code to decide, as they do to change
  people or FAQs.

### The stale-page check

A decision names the request, the version and the step it was made on. If the request has moved on since the
page was opened, the decision is refused with "changed since you opened it", and nothing is written. Sending
the same decision twice is answered as a success, with no second write.

The database itself allows one outcome per step, through a unique key, so two people deciding at the same moment
can't both succeed.

Submitting has the same protections:

- A key made with the draft stops a double click from creating two requests.
- A draft saved in another tab, or a form changed since it was opened, is refused for review.

### Requests that can't move

Every request has a way to end, and a person ends it:

- **No active manager:** a manager step is shown in the HR inbox as "needs a manager". An HR member either
  assigns a manager on the People page, or moves the request on with a written reason.
- **Any pending request:** an HR member other than the requester may close it with a written reason. The
  requester sees the reason. A closed request was not approved.
- Nothing expires by itself.

### What approval changes

Approving records a decision and changes no other data:

- An approved address change does not update the person's record. HR updates it on the People page, and the
  decision page says so.
- Leave has no balances or payroll effect.
- An approved request is final. Cancelling one is not supported yet.

### What is kept, and for how long

A request is stored in parts:

- **An outline:** which form, which version, who asked, when, each step's outcome and who decided it. People are
  recorded by id only.
- **The answers.**
- **The decision notes,** such as a rejection reason.

None of these can be changed by the application once written.

The answers and notes are removed 12 months after the request ends, or sooner when a leaver's records are
anonymised. The outline stays. Removal is done by a separate command-line credential that the web application
never holds, and it dates each request from its final decision. Until that command runs, nothing is removed. It
runs by hand for now, and on a schedule later.

The audit history records each submit, withdrawal and decision. It never holds answers or notes.

## Known limit

The web application holds a database credential that can write requests, as it does for questions and content.

What the database still guarantees, whatever that credential does:

- one outcome per step;
- no submitted outline, answer, decision or note is changed after it is written.

What it can't guarantee:

- The rules on who may decide are enforced in code. A stolen credential could record a decision those rules
  would refuse.
- The application's read-only credential can read answers and notes. Only the access layer, and a test of which
  modules may name them, keep them to the right viewers.
- The request credential can touch the guard documents. A stolen credential could keep touching them and slow
  down people changes.

A reconciliation check confirms that every finished request is backed by its recorded decisions and audit
history.

## Consequences

- Approvals need two different people, and a request whose only eligible decider is its requester waits until
  another HR member closes it or decides it.
- Decisions are serialised on the guard documents. That is fine at this organisation's size, and is revisited if
  it grows.
- Deferred, on purpose:
  - notices of a decision, which will come from the change records each decision writes;
  - cancelling an approved request;
  - attachments;
  - a form builder for HR;
  - department-scoped HR.

<!-- Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE. -->
