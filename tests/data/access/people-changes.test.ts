import { randomBytes, randomUUID } from "node:crypto";

import { afterAll, beforeAll, describe, expect, inject, it, vi } from "vitest";

// The data modules are server-only; outside Next.js the marker package would throw. vi.mock is
// hoisted above the imports.
vi.mock("server-only", () => ({}));

// The fresh proof is minted by the session from cookies, which a data test has none of; its own
// rules are tested in session.test.ts. Here one known object stands for a valid proof and any
// other value is refused as the real check refuses it, so the tests show each fresh change asks
// for the proof, with its own window, before anything else.
const proofCheck = vi.hoisted(() => ({ valid: Object.freeze({ proof: "valid" }) as object }));
vi.mock("@/lib/auth/session", () => ({
  assertFreshProof: vi.fn((proof: unknown) => {
    if (proof !== proofCheck.valid) throw new TypeError("Not a fresh proof.");
  }),
}));

import { assertFreshProof, type FreshProof } from "@/lib/auth/session";
import * as changes from "@/lib/data/access/people-changes";
import { ChangeRefused, freshChanges } from "@/lib/data/access/people-changes";
import { collections } from "@/lib/data/internal/collections";
import type { Db, Document } from "@/lib/data/internal/connection";
import { resolveCapabilities, type Capabilities } from "@/lib/data/internal/policy";
import { userNames } from "@/lib/data/internal/setup";

import type { TestDatabase } from "../support";
import {
  addMember,
  addOrg,
  addPerson,
  capsFor,
  sessionFor,
  useAppDatabase,
  type Org,
} from "./fixtures";

const proof = proofCheck.valid as FreshProof;
const requestId = () => randomUUID();

let db: TestDatabase;
let root: Db;
let org: Org;
const viewers = {} as Record<
  "forged" | "hrAal1" | "employee" | "teamManager" | "hr" | "peopleHr",
  unknown
>;
let peopleHr: Capabilities;
let employee: Document;
let leaver: Document;
let onLeave: Document;
let employeeAccount: string;

beforeAll(async () => {
  ({ db, root } = await useAppDatabase(import.meta.url));
  // The people service connects as the people admin user, as in the application.
  const password = randomBytes(18).toString("base64url");
  await root.command({ updateUser: userNames.peopleAdmin, pwd: password });
  const server = new URL(inject("mongoRootUrl"));
  process.env.MONGODB_PEOPLE_ADMIN_URL = `mongodb://${userNames.peopleAdmin}:${password}@${server.host}/?directConnection=true&authSource=${db.name}`;

  org = await addOrg(root);
  const manager = await addMember(root, org, { role: "manager" });
  const hr = await addMember(root, org, { role: "hr", permissions: [] });
  const people = await addMember(root, org, { role: "hr", permissions: ["people.manage"] });
  const member = await addMember(root, org, {}, { managerId: manager.person._id });
  employee = member.person;
  employeeAccount = member.authUserId;
  leaver = await addPerson(root, org, {
    managerId: manager.person._id,
    employmentStatus: "terminated",
    leftOn: new Date("2026-06-30"),
  });
  onLeave = await addPerson(root, org, {
    managerId: manager.person._id,
    employmentStatus: "on_leave",
  });

  viewers.forged = { authUserId: people.authUserId, managesPeople: true, role: "hr" };
  const pending = await addMember(root, org, { role: "hr", permissions: ["people.manage"] });
  viewers.hrAal1 = await resolveCapabilities(sessionFor(pending.authUserId, { aal: "aal1" }));
  viewers.employee = await capsFor(sessionFor(member.authUserId));
  viewers.teamManager = await capsFor(sessionFor(manager.authUserId));
  viewers.hr = await capsFor(sessionFor(hr.authUserId));
  peopleHr = await capsFor(sessionFor(people.authUserId));
  viewers.peopleHr = peopleHr;
});

afterAll(async () => {
  await db?.drop();
});

const personOf = async (id: unknown) =>
  (await root
    .collection<Document>(collections.people)
    .findOne({ _id: id } as Document)) as Document;

/** Each change, called with a well-formed request for the records above. */
const calls: Record<string, (caps: unknown, given?: unknown) => Promise<unknown>> = {
  createPerson: (caps) =>
    changes.createPerson(
      caps as Capabilities,
      {
        employeeNumber: "E-NEW-1",
        workEmail: "new.person@example.com",
        name: { given: "Rowan", family: "Ellis" },
        jobTitle: "Analyst",
        departmentId: String(org.departmentId),
        locationId: String(org.locationId),
        startDate: new Date("2026-02-02"),
        managerId: String(employee.managerId),
        employmentStatus: "active",
      },
      { requestId: requestId() },
    ),
  updateDetails: (caps) =>
    changes.updateDetails(
      caps as Capabilities,
      String(employee._id),
      1,
      { name: { given: "Avery", family: "Changed" }, jobTitle: "Lead" },
      { requestId: requestId() },
    ),
  updateOrganisation: (caps) =>
    changes.updateOrganisation(
      caps as Capabilities,
      String(employee._id),
      1,
      {
        departmentId: String(org.departmentId),
        locationId: String(org.locationId),
        startDate: new Date("2026-01-05"),
      },
      { requestId: requestId() },
    ),
  setLeave: (caps) =>
    changes.setLeave(caps as Capabilities, String(employee._id), 1, true, {
      requestId: requestId(),
    }),
  changeManager: (caps, given = proof) =>
    changes.changeManager(
      given as FreshProof,
      caps as Capabilities,
      String(employee._id),
      1,
      String(employee.managerId),
      { requestId: requestId() },
    ),
  terminate: (caps, given = proof) =>
    changes.terminate(
      given as FreshProof,
      caps as Capabilities,
      String(employee._id),
      1,
      { leftOn: new Date("2026-07-01") },
      { requestId: requestId() },
    ),
  returnPerson: (caps, given = proof) =>
    changes.returnPerson(
      given as FreshProof,
      caps as Capabilities,
      String(leaver._id),
      1,
      { status: "active", managerId: String(leaver.managerId) },
      { requestId: requestId() },
    ),
  transferRoot: (caps, given = proof) =>
    changes.transferRoot(given as FreshProof, caps as Capabilities, String(employee._id), {
      currentRoot: 1,
      newRoot: 1,
    }),
  setRole: (caps, given = proof) =>
    changes.setRole(given as FreshProof, caps as Capabilities, employeeAccount, 1, "manager"),
  invite: (caps, given = proof) =>
    changes.invite(given as FreshProof, caps as Capabilities, String(onLeave._id), "employee", {
      requestId: requestId(),
    }),
  disable: (caps, given = proof) =>
    changes.disable(
      given as FreshProof,
      caps as Capabilities,
      employeeAccount,
      1,
      {},
      {
        requestId: requestId(),
      },
    ),
  enable: (caps, given = proof) =>
    changes.enable(given as FreshProof, caps as Capabilities, employeeAccount, 1, {
      requestId: requestId(),
    }),
};

const names = Object.keys(calls);
const freshNames = Object.keys(freshChanges);

/** Calls a change, giving back the error it throws. */
async function refusal(call: () => Promise<unknown>): Promise<unknown> {
  try {
    await call();
  } catch (error) {
    return error;
  }
  throw new Error("The change was made.");
}

describe("the people changes", () => {
  it("cover every exported change", () => {
    const exported = Object.entries(changes)
      .filter(([, value]) => typeof value === "function" && value !== ChangeRefused)
      .map(([name]) => name)
      .sort();
    expect(exported).toEqual([...names].sort());
  });

  describe.each(["forged", "hrAal1"] as const)("for a %s viewer", (kind) => {
    it.each(names)("%s throws a TypeError and changes nothing", async (name) => {
      const before = await personOf(employee._id);
      expect(await refusal(() => calls[name](viewers[kind]))).toBeInstanceOf(TypeError);
      expect(await personOf(employee._id)).toEqual(before);
    });
  });

  describe.each(["employee", "teamManager", "hr"] as const)("for a %s viewer", (kind) => {
    it.each(names)("%s is refused as not authorized", async (name) => {
      const before = await personOf(employee._id);
      const error = await refusal(() => calls[name](viewers[kind]));
      expect(error).toBeInstanceOf(ChangeRefused);
      expect((error as ChangeRefused).code).toBe("not_authorized");
      expect(await personOf(employee._id)).toEqual(before);
    });
  });

  describe("a sensitive change", () => {
    it.each(freshNames)("%s refuses anything but a fresh proof, first", async (name) => {
      for (const given of [{}, "proof", { proof: "valid" }]) {
        // Even a viewer who may not manage people learns nothing past the proof check.
        expect(await refusal(() => calls[name](viewers.employee, given))).toBeInstanceOf(TypeError);
      }
    });

    it.each(freshNames)("%s checks the proof with its own window", async (name) => {
      vi.mocked(assertFreshProof).mockClear();
      await refusal(() => calls[name](viewers.employee));
      expect(assertFreshProof).toHaveBeenCalledWith(
        proof,
        viewers.employee,
        freshChanges[name as keyof typeof freshChanges],
      );
    });

    it("asks a code from the last minute to move the root or enable an account", () => {
      expect(freshChanges.transferRoot).toBe(60);
      expect(freshChanges.enable).toBe(60);
      for (const window of Object.values(freshChanges)) expect(window).toBeLessThanOrEqual(300);
    });
  });

  describe("for an HR member who manages people", () => {
    it("refuses a change made from a stale version as a conflict", async () => {
      const error = await refusal(() =>
        changes.updateDetails(
          peopleHr,
          String(employee._id),
          99,
          { name: { given: "Avery", family: "Stale" }, jobTitle: "Lead" },
          { requestId: requestId() },
        ),
      );
      expect((error as ChangeRefused).code).toBe("conflict");
      expect((await personOf(employee._id)).name.family).not.toBe("Stale");
    });

    it("names an unknown department when creating a person", async () => {
      const error = await refusal(() =>
        changes.createPerson(
          peopleHr,
          {
            employeeNumber: "E-NEW-2",
            workEmail: "another.person@example.com",
            name: { given: "Sam", family: "Ortiz" },
            jobTitle: "Analyst",
            departmentId: String(org.newId()),
            locationId: String(org.locationId),
            startDate: new Date("2026-02-02"),
            managerId: String(employee.managerId),
            employmentStatus: "active",
          },
          { requestId: requestId() },
        ),
      );
      expect(error).toBeInstanceOf(ChangeRefused);
      expect((error as ChangeRefused).code).toBe("invalid_reference");
      expect(
        await root.collection(collections.people).findOne({ employeeNumber: "E-NEW-2" }),
      ).toBeNull();
    });

    it("refuses to invite a person who does not exist, before any email", async () => {
      const error = await refusal(() =>
        changes.invite(proof, peopleHr, String(org.newId()), "employee", {
          requestId: requestId(),
        }),
      );
      expect((error as ChangeRefused).code).toBe("not_found");
    });

    it("never gives the hr role from a form", async () => {
      for (const call of [
        () => changes.setRole(proof, peopleHr, employeeAccount, 1, "hr" as never),
        () =>
          changes.invite(proof, peopleHr, String(onLeave._id), "hr" as never, {
            requestId: requestId(),
          }),
      ]) {
        expect(((await refusal(call)) as ChangeRefused).code).toBe("not_authorized");
      }
    });

    it("cannot terminate anyone through leave", async () => {
      const error = await refusal(() =>
        changes.setLeave(peopleHr, String(leaver._id), 1, false, { requestId: requestId() }),
      );
      expect((error as ChangeRefused).code).toBe("conflict");
      expect((await personOf(leaver._id)).employmentStatus).toBe("terminated");
    });

    it("brings back only a leaver", async () => {
      const error = await refusal(() =>
        changes.returnPerson(
          proof,
          peopleHr,
          String(onLeave._id),
          1,
          { status: "active", managerId: String(onLeave.managerId) },
          { requestId: requestId() },
        ),
      );
      expect((error as ChangeRefused).code).toBe("conflict");
      expect((await personOf(onLeave._id)).employmentStatus).toBe("on_leave");
    });

    it("refuses a returning status other than active or on leave", async () => {
      const error = await refusal(() =>
        changes.returnPerson(
          proof,
          peopleHr,
          String(leaver._id),
          1,
          { status: "terminated" as never, managerId: String(leaver.managerId) },
          { requestId: requestId() },
        ),
      );
      expect((error as ChangeRefused).code).toBe("invalid_input");
    });

    it("puts a person on leave and brings them back, and nothing else", async () => {
      const subject = await addPerson(root, org, { managerId: employee.managerId });
      await changes.setLeave(peopleHr, String(subject._id), 1, true, { requestId: requestId() });
      expect((await personOf(subject._id)).employmentStatus).toBe("on_leave");
      await changes.setLeave(peopleHr, String(subject._id), 2, false, { requestId: requestId() });
      expect((await personOf(subject._id)).employmentStatus).toBe("active");
    });

    it("returns a leaver with no leaving date", async () => {
      const subject = await addPerson(root, org, {
        managerId: employee.managerId,
        employmentStatus: "terminated",
        leftOn: new Date("2026-06-30"),
      });
      await changes.returnPerson(
        proof,
        peopleHr,
        String(subject._id),
        1,
        { status: "on_leave", managerId: String(employee.managerId) },
        { requestId: requestId() },
      );
      const after = await personOf(subject._id);
      expect(after.employmentStatus).toBe("on_leave");
      expect(after.leftOn ?? null).toBeNull();
    });
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
