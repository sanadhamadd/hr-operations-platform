# 0005: Notifications, the access log and FAQ suggestions

- **Status:** Accepted. Not built yet: nothing described here works today.
- **Scope:** notices in the application, the worker that makes them, a record of who opens an employee's private
  content, and employees' suggestions for changing an FAQ. Email, SMS and push messages are out of scope; nothing
  here sends anything outside the application.

## Context

Requests, questions and FAQ feedback already exist, but nobody is told when something happens to them: a manager
learns of a waiting request only by opening Approvals, and an employee learns of a decision only by checking the
request. Every HR change is audited, but no HR read is, so nothing shows who opened an employee's record or the
answers on their request. And employees can flag an FAQ as unhelpful but can't say what is wrong with it.

Notices bring their own risks:

- A notice on a shared screen could show an answer, a reason or a name to someone who shouldn't see it.
- A notice made twice, or never, erodes trust in all of them.
- A worker that must be running for anything else to work would make every outage worse.

The platform holds synthetic data only, and these rules are written so that real data could follow without
changing them.

## Decision

### Who is told

Notices appear in the application only, under a bell in the portal and admin headers that opens a notifications
page. The page lists the latest 50; older ones are reached through the pages they point to.

- **A manager,** when someone they manage submits a request that needs their decision.
- **An employee,** when their request moves on to HR, and when it is approved, rejected or closed.
- **An employee who asked a question that went unanswered,** when HR answers it with an FAQ, if they may read that
  FAQ and asked within the last 90 days. One FAQ makes one notice per person, however many of their questions it
  answers.
- **An employee who suggested an FAQ change,** when HR approves or rejects it.

Nobody is told about HR work, which the HR inbox already lists. HR members are told as employees or managers like
anyone else. There is no notice when an employee withdraws a request, when HR closes a question without an FAQ, or
for anyone whose account is disabled or who has left.

### What a notice holds

A notice holds what happened and what it is about: a kind, such as "request approved", and the id of the request,
FAQ or suggestion. It has no field that could hold an answer, a reason or a name, and the database refuses one with
any extra field. The sentence shown comes from a fixed table keyed by the kind.

Opening a notice marks it read and then opens the current page of what it points to. That page checks access again
and says if something changed, such as a withdrawn request or a merged FAQ. The address is worked out on the server
from the notice's kind and id, never taken from the browser. A read mark is a separate record, so marking a notice
read can't alter it, and nobody can mark another person's notice read through the application.

### The worker

A separate long-running process, beside the web application and with its own database credential, watches change
records written in the same transaction as each change: the ones requests already write, and new ones for answered
question groups and suggestion decisions. It works out the recipients from current data and writes their notices.

**Starting.**

- Normally it resumes from the place it stored last time, and processes everything written while it was stopped.
- On a fresh install with nothing to process, it stores the current time as its place and follows from there.
- If its stored place is missing but there are change records to process, it **refuses to start** and says so. The
  operator then chooses to start from now, so earlier records make no notices, or to replay what is kept. A lost
  place can't pass silently as a first run.
- If the database no longer has the history needed to resume, the worker keeps its place record, notes the current
  time, replays every kept change record oldest first, and then follows from the noted time. No writer's clock
  decides what is replayed.

**Exactly once.** The worker processes a change record at least once, and the effect is exactly once, because each
notice's id is fixed by what caused it and who receives it:

- It stores its place only after writing a record's notices, never before. A crash in between repeats only notices
  the database already holds and refuses.
- A replay, or two workers started by mistake, make the same ids.
- Only a "this notice already exists" refusal counts as done. Any other write error fails the record.

**Failures.**

- A passing failure, such as a lost connection or a timeout, is retried on the same record without moving on. A
  long outage delays notices but never drops them.
- A lasting failure, such as an unreadable record, is tried three times and then set aside with a fixed reason
  word, never a message, so one bad record can't block the rest. With many recipients, only the one that failed is
  set aside. Set-aside records can be retried by command once the cause is fixed.
- A change record more than 30 days old when the worker reaches it makes no notice, and is counted. A notice from an
  old record expires 90 days after the record, not after the notice.

**While it is down,** nothing else stops: requests, decisions, questions and suggestions all work, and notices arrive
late. HR sees "Notices are delayed" once the worker hasn't checked in for 5 minutes, "Some notices may be missing" if
change records were removed before the worker reached them or the worker's own last check-in is more than 90 days
old, and a count of set-aside records. Each banner clears on
its own, so the web application never writes to the worker's state.

### FAQ suggestions

- An employee or manager may suggest a change to a published FAQ they can read. They must say why, and may offer new
  wording.
- HR approves by editing the FAQ themselves, starting from the suggestion; the employee's words are never published
  as they are. HR rejects with a reason, which the employee sees.
- HR staff change FAQs directly rather than suggesting.
- HR decides with a fresh second-factor code, as for every FAQ edit, and never decides a suggestion they made
  themselves, by account or by person.
- An edit checks the FAQ version HR opened, so another HR edit in between refuses the save. If the FAQ changed since
  the employee saw it, HR is shown both texts and writes the final words.
- Each person may send 5 suggestions a day, have one waiting per FAQ, and about 10 waiting in all. They may withdraw
  one while it waits.

Suggestions are written through their own narrow database credential, which can add suggestions and withdrawals
but can't record a decision or touch FAQs or people.

### Answering a question group

When HR answers a group of similar questions with an FAQ, one transaction writes the FAQ, resolves the group and
records which askers to tell. Only askers whose question words are still kept, and who may read the FAQ, are told.
HR sees how many askers can't read it. Closing a group without an FAQ needs a reason and tells nobody.

### The access log

Opening any of these records an entry: an employee's record, the answers on one of their requests, the exact words
of employees' questions, and an employee's FAQ suggestion. Managers' openings of a report's request are recorded as
well as HR's. Lists aren't recorded, and neither is the requester opening their own request.

- An entry holds who opened what and when, by id, and the request id. It never holds the content.
- Each entry has a random id, so nobody can claim a future entry in advance or block a true one.
- Several openings of the same thing by the same person within 10 minutes are shown as one.
- HR can read the log on an employee's History page. Employees can't see it yet.

**If recording fails:**

- The answers, question words and suggestion text stay hidden, and the page says why.
- HR can still open the employee's record and act on it, for example to disable an account. The record holds no
  private content, so it opens, a line is logged and HR sees "Access recording is down".
- While a request's answers are hidden, it can be closed or moved on to HR, but **nobody can approve or reject it**
  until recording works again, so nothing is approved unseen.

### Retention

| Data                                               | Kept                                                                                                     |
| -------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| Notices and their read marks                       | 90 days from the change that caused them                                                                 |
| Change records for requests and suggestions        | at least 90 days and until the worker has passed them; at most one year, when the retention command runs |
| Which askers to tell about an answered group       | until 14 days after the worker passes them, when the retention command runs; never more than 90 days     |
| Set-aside records                                  | 90 days                                                                                                  |
| A suggestion's outline (ids, dates, outcome)       | indefinitely, like a request's outline                                                                   |
| A suggestion's words (reason, wording, HR's reply) | 90 days from sending, even if HR replied late; an unanswered suggestion lapses then                      |
| The access log                                     | until the owner sets a period                                                                            |

Notices, read marks, set-aside records, suggestion words and the record of which askers to tell expire on their
own. The separate retention command removes the askers' record earlier, 14 days after the worker passes it, and
removes request and suggestion change records once they are 90 days old and the worker has passed them, or at the one-year limit whatever
the worker's state. It records what it removed, so the worker can warn about a gap. Nothing runs that command on a
schedule yet, so until it is run, request and suggestion change records stay past one year.

## Known limits

- Recipients are read from current data, so a replay can reach a different person: if a manager was replaced in
  between, both may be told. A manager given a waiting request by reassignment isn't told; their Approvals page
  shows it.
- A notice's fixed sentence may describe something the reader can no longer open; the page then says so.
- A removal of change records outside the retention command, by hand or by a restore, isn't detected.
- An event stamped far in the past by a host with a badly wrong clock could be removed before the worker reads it.
- A withdrawal and a decision committing at the same moment can both stand; the decision wins.
- The access log records reads made through the application's pages, not reads made directly in the database.
- The web application holds credentials for notices, suggestions and the access log. A stolen one could read anyone's
  notices and mark them read, add false suggestions or withdrawals, or add false access entries. It couldn't forge
  or alter a notice, record a suggestion decision, or remove an access entry.
- A rejected suggestion's notice can outlive HR's reason, which goes 90 days after the suggestion was sent; the
  suggester's list then says the reason is no longer kept.
- A manager's notice for a request that no longer waits on them opens a page saying the request isn't waiting on
  them any more, or doesn't exist, rather than saying what happened.
- A suggestion's outline keeps the suggester's ids indefinitely; anonymising a leaver doesn't clear them yet, as it
  doesn't for requests.

## Consequences

- A new long-running process runs beside the web application, by hand until there is hosting.
- The HR inbox gains actions on question groups and a queue of FAQ suggestions.
- Approving or rejecting a request depends on the access log working; closing or moving it on doesn't.
- Deferred, on purpose:
  - email, SMS and push delivery, which can later be made from the same notices without changing them;
  - letting employees see who opened their record, once its wording is approved;
  - a home address and phone number on the person record;
  - notification preferences and muting;
  - notices when an FAQ someone was answered with changes;
  - a database-level read audit.

<!-- Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE. -->
