import { beforeAll, describe, expect, it, vi } from "vitest";

// The data modules are server-only; outside Next.js the marker package would throw. vi.mock is
// hoisted above the imports.
vi.mock("server-only", () => ({}));
// The access layer's request service, swapped per test: the real service, over a client that is
// either open or already closed, as when the database can't be reached.
const shared = vi.hoisted(() => ({ service: undefined as unknown }));
vi.mock("@/lib/data/internal/privileged/request-service", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/data/internal/privileged/request-service")>()),
  requestService: () => shared.service,
}));

import { actingUserFor } from "@/lib/data/access/acting-user";
import { myDraft, myDrafts } from "@/lib/data/access/request-changes";
import { createMongoClient } from "@/lib/data/internal/connection";
import { DataUnavailable, type Capabilities } from "@/lib/data/internal/policy";
import {
  createRequestService,
  RequestServiceError,
  requestsUser,
} from "@/lib/data/internal/privileged/request-service";

import type { TestDatabase } from "../support";
import { addMember, addOrg, capsFor, sessionFor, useAppDatabase } from "./fixtures";

/*
 * A member's draft reads, as the forms pages make them, when the records can't be reached: each
 * rejects with DataUnavailable, which the pages show as unavailable, and never with an empty
 * answer, which would invite filling the form in again over a saved draft.
 */

let db: TestDatabase;
let member: Capabilities;
const formId = "507f1f77bcf86cd799439011";

beforeAll(async () => {
  let root;
  ({ db, root } = await useAppDatabase(import.meta.url));
  const org = await addOrg(root);
  member = await capsFor(sessionFor((await addMember(root, org)).authUserId));
});

async function serviceOver(closed: boolean) {
  const connection = await db.connect("requests");
  shared.service = createRequestService({ client: connection.client, database: db.name });
  if (closed) await connection.client.close();
  return connection;
}

describe("the draft reads", () => {
  it("answer as usual while the records can be reached", async () => {
    const connection = await serviceOver(false);
    expect(await myDrafts(member)).toEqual([]);
    expect(await myDraft(member, formId)).toBeNull();
    await connection.client.close();
  });

  it("reject with DataUnavailable when the client is closed, where the service throws raw", async () => {
    await serviceOver(true);
    // Measured: the service passes the driver's error on as it came.
    const raw = await (shared.service as ReturnType<typeof createRequestService>)
      .myDrafts(actingUserFor(member))
      .catch((reason: unknown) => reason);
    expect(raw).toMatchObject({ name: "MongoNotConnectedError" });
    for (const read of [() => myDrafts(member), () => myDraft(member, formId)]) {
      await expect(read()).rejects.toBeInstanceOf(DataUnavailable);
    }
  });

  // Nothing listens on port 9. Short limits stand in for the application's 10 s ones. Which comes
  // first decides what the service gives: the driver's server selection (a raw error), or the
  // transaction's time limit ("busy"), as with the application's equal limits. Either is an outage.
  it.each([
    ["the driver gives up first", 200, 600, { name: "MongoServerSelectionError" }],
    [
      "the transaction's limit comes first",
      2_000,
      600,
      { name: "RequestServiceError", code: "busy" },
    ],
  ])(
    "reject with DataUnavailable when the database can't be reached: %s",
    async (_case, serverSelectionTimeoutMS, transactionTimeLimitMs, measured) => {
      const client = createMongoClient(
        `mongodb://${requestsUser}:unused@127.0.0.1:9/?directConnection=true&authSource=${db.name}`,
        { serverSelectionTimeoutMS },
      );
      const service = createRequestService({ client, database: db.name, transactionTimeLimitMs });
      shared.service = service;
      const raw = await service.myDrafts(actingUserFor(member)).catch((reason: unknown) => reason);
      expect(raw).toMatchObject(measured);
      expect(raw instanceof RequestServiceError).toBe(measured.name === "RequestServiceError");
      for (const read of [() => myDrafts(member), () => myDraft(member, formId)]) {
        await expect(read()).rejects.toBeInstanceOf(DataUnavailable);
      }
      await client.close();
    },
  );
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
