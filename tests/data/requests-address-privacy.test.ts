import { randomUUID } from "node:crypto";

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { collections } from "@/lib/data/internal/collections";
import type { Db, Document } from "@/lib/data/internal/connection";
import {
  createRequestService,
  type RequestService,
} from "@/lib/data/internal/privileged/request-service";

import { addMember, addOrg, useAppDatabase, type Org } from "./access/fixtures";
import { as, http, publish, type Member, type Published } from "./request-fixtures";
import type { TestDatabase } from "./support";

vi.mock("server-only", () => ({}));

/*
 * F12, by name: an address change's address never reaches the audit history or the outbox. Each
 * request is submitted with address text no other value could contain, then taken to each ending
 * a request can have. The audit and outbox records it left are searched for every piece of it.
 */

let db: TestDatabase;
let root: Db;
let org: Org;
let service: RequestService;
let hrOnly: Published;
let hrOne: Member;

const start = new Date("2027-03-01T09:00:00Z");
const reason = { reason: "Closed: asked for by the requester.", requestId: "req-address" };

/** Address answers whose every text piece carries a marker made for this request. */
function addressOf() {
  const marker = `Zq${randomUUID().slice(0, 8)}`;
  return {
    line1: `${marker} Lane`,
    line2: `${marker} Flat`,
    city: `${marker}ville`,
    postcode: `${marker}PC`,
    country: `${marker}land`,
    effectiveFrom: "2027-03-15",
    confirmed: true,
  };
}
type Address = ReturnType<typeof addressOf>;
/** The marker alone, so a piece stored in another shape (a city without its "ville") is found too. */
const markerOf = (address: Address) => address.line1.split(" ")[0]!;

/** Saves and submits an address change for a new member; returns its id and its address. */
async function addressChangeOf(): Promise<{ id: string; member: Member; address: Address }> {
  const member = await addMember(root, org);
  const address = addressOf();
  const { submitKey } = await service.saveDraft(as(member), {
    formId: hrOnly.formId,
    formVersionId: hrOnly.versionId,
    values: address,
    version: null,
  });
  const { requestId } = await service.submit(
    as(member),
    { formId: hrOnly.formId, submitKey: submitKey!, version: 1 },
    http,
  );
  return { id: requestId, member, address };
}

const hrStep = (requestId: string) => ({
  requestId,
  version: 1,
  stepIndex: 0,
  stepKind: "hr" as const,
});

/** Every audit and outbox record of the request, as stored. */
async function recordsOf(requestId: string): Promise<Document[]> {
  const audits = await root
    .collection<Document>(collections.auditEvents)
    .find({ "target.type": "request", "target.id": requestId })
    .toArray();
  const events = await root
    .collection<Document>(collections.requestEvents)
    .find({ requestRef: requestId })
    .toArray();
  return [...audits, ...events];
}

async function expectNoAddressIn(requestId: string, address: Address, records: number) {
  const found = await recordsOf(requestId);
  // A filter that found nothing would pass on anything.
  expect(found).toHaveLength(records);
  // Without regard to case, so an address written in capitals is found too. The marker is "Zq" and
  // hex digits, which no id or hex value in a record can hold by chance.
  const stored = JSON.stringify(found).toLowerCase();
  expect(stored).not.toContain(markerOf(address).toLowerCase());
  // The answers are kept, so the marker was really submitted with them.
  const answers = await root
    .collection<Document>(collections.requestAnswers)
    .findOne({ _id: requestId as never });
  expect(JSON.stringify(answers)).toContain(address.line1);
}

beforeAll(async () => {
  ({ db, root } = await useAppDatabase(import.meta.url));
  const requestsDb = await db.as("requests");
  org = await addOrg(root);
  service = createRequestService({
    client: requestsDb.client,
    database: db.name,
    now: () => start,
  });
  hrOne = await addMember(root, org, { role: "hr", permissions: [] });
  hrOnly = await publish(root, org, start, true);
}, 180_000);

afterAll(async () => {
  await db?.drop();
});

describe("an address change's address", () => {
  it("is in neither the audit history nor the outbox once submitted", async () => {
    const { id, address } = await addressChangeOf();
    // The submit: one audit event and one outbox event.
    await expectNoAddressIn(id, address, 2);
  });

  it("is in neither once HR approves it with a note", async () => {
    const { id, address } = await addressChangeOf();
    await service.decideHrStep(
      as(hrOne),
      { ...hrStep(id), outcome: "approved" },
      { ...http, note: `Approved: moved to ${address.city}.` },
    );
    // The submit, then the decision: one audit event and two outbox events.
    await expectNoAddressIn(id, address, 5);
  });

  it("is in neither once HR rejects it with a reason", async () => {
    const { id, address } = await addressChangeOf();
    await service.decideHrStep(
      as(hrOne),
      { ...hrStep(id), outcome: "rejected" },
      { ...http, note: `${address.postcode} is not a postcode.` },
    );
    await expectNoAddressIn(id, address, 5);
  });

  it("is in neither once the requester withdraws it, or HR closes it", async () => {
    const withdrawn = await addressChangeOf();
    await service.withdraw(as(withdrawn.member), { requestId: withdrawn.id, version: 1 }, http);
    await expectNoAddressIn(withdrawn.id, withdrawn.address, 4);

    const closed = await addressChangeOf();
    await service.closeRequest(as(hrOne), hrStep(closed.id), reason);
    await expectNoAddressIn(closed.id, closed.address, 4);
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
