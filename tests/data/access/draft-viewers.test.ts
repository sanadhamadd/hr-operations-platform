import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

// The data modules are server-only; outside Next.js the marker package would throw. vi.mock is
// hoisted above the imports.
vi.mock("server-only", () => ({}));
// The access layer's request service: the real one, as the requests user of the test database.
const shared = vi.hoisted(() => ({ service: undefined as unknown }));
vi.mock("@/lib/data/internal/privileged/request-service", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/data/internal/privileged/request-service")>()),
  requestService: () => shared.service,
}));

import { myDraft, myDrafts, saveDraft } from "@/lib/data/access/request-changes";
import { resolveCapabilities, type Capabilities } from "@/lib/data/internal/policy";
import {
  createRequestService,
  type RequestService,
} from "@/lib/data/internal/privileged/request-service";

import { publish, type Published } from "../request-fixtures";
import type { TestDatabase } from "../support";
import { addMember, addOrg, capsFor, sessionFor, useAppDatabase } from "./fixtures";

/*
 * The draft reads for each kind of viewer the access matrix has, which leaves them out because
 * they read through the request service. A draft is private until it is submitted: only its owner
 * ever sees it, whoever else asks, and a viewer the policy module didn't issue sees nothing at all.
 */

let db: TestDatabase;
let form: Published;
let connectionClose: () => Promise<void>;
const viewers: Record<string, unknown> = {};
const start = new Date();

beforeAll(async () => {
  let root;
  ({ db, root } = await useAppDatabase(import.meta.url));
  const org = await addOrg(root);
  const connection = await db.connect("requests");
  connectionClose = () => connection.client.close();
  shared.service = createRequestService({ client: connection.client, database: db.name });
  form = await publish(root, org, start);

  const teamManager = await addMember(root, org, { role: "manager" });
  const employee = await addMember(root, org, {}, { managerId: teamManager.person._id });
  const colleague = await addMember(root, org, {}, { managerId: teamManager.person._id });
  const otherManager = await addMember(root, org, { role: "manager" });
  const lonelyManager = await addMember(root, org, { role: "manager" });
  const hr = await addMember(root, org, { role: "hr", permissions: [] });
  const peopleHr = await addMember(root, org, { role: "hr", permissions: ["people.manage"] });
  const members = { employee, colleague, teamManager, otherManager, lonelyManager, hr, peopleHr };
  for (const [kind, member] of Object.entries(members)) {
    viewers[kind] = await capsFor(sessionFor(member.authUserId));
  }
  // An HR member with people.manage whose second factor isn't in order: the pending object the
  // policy module resolves, never capabilities. And a copy of real capabilities it didn't issue.
  const pending = await addMember(root, org, { role: "hr", permissions: ["people.manage"] });
  viewers.hrAal1 = await resolveCapabilities(sessionFor(pending.authUserId, { aal: "aal1" }));
  viewers.forged = Object.freeze({ ...(viewers.peopleHr as object) });

  // The employee's draft, the one thing any of these reads could find.
  await saveDraft(viewers.employee as Capabilities, {
    formId: form.formId,
    formVersionId: form.versionId,
    values: {},
    version: null,
  });
}, 180_000);

afterAll(async () => {
  await connectionClose?.();
  await db?.drop();
});

describe("a member's draft", () => {
  it("is read by its owner, in the one draft and in the list", async () => {
    const owner = viewers.employee as Capabilities;
    expect(await myDraft(owner, form.formId)).toMatchObject({ formId: form.formId, version: 1 });
    expect((await myDrafts(owner)).map((draft) => draft.formId)).toEqual([form.formId]);
  });

  it.each(["colleague", "teamManager", "otherManager", "lonelyManager", "hr", "peopleHr"])(
    "is never read by %s, who has no draft of their own",
    async (kind) => {
      const viewer = viewers[kind] as Capabilities;
      expect(await myDraft(viewer, form.formId)).toBeNull();
      expect(await myDrafts(viewer)).toEqual([]);
    },
  );

  it.each(["hrAal1", "forged"])("is refused to %s, with nothing read", async (kind) => {
    const viewer = viewers[kind] as Capabilities;
    const service = shared.service as RequestService;
    const reads = [vi.spyOn(service, "myDraft"), vi.spyOn(service, "myDrafts")];
    try {
      // The capabilities check's own refusal, before the service is asked anything.
      const refusal = new TypeError("Resolved capabilities are required.");
      await expect(myDraft(viewer, form.formId)).rejects.toThrow(refusal);
      await expect(myDraft(viewer, form.formId)).rejects.toBeInstanceOf(TypeError);
      await expect(myDrafts(viewer)).rejects.toThrow(refusal);
      await expect(myDrafts(viewer)).rejects.toBeInstanceOf(TypeError);
      for (const read of reads) expect(read).not.toHaveBeenCalled();
    } finally {
      for (const read of reads) read.mockRestore();
    }
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
