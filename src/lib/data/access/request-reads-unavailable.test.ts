import { afterEach, describe, expect, it, vi } from "vitest";

/*
 * The form, request and approval reads, as data-unavailable.test.ts checks the people and
 * organisation reads: when the database settings are missing or a query runs past its time limit,
 * each read is DataUnavailable, which its page shows as unavailable, never a raw error.
 */

// The access modules are server-only; outside Next.js the marker package would throw.
vi.mock("server-only", () => ({}));

/** What getDatabase does in each test: the real one, or a stand-in. */
const database = vi.hoisted(() => ({ stub: undefined as (() => unknown) | undefined }));
vi.mock("../internal/client", async (importOriginal) => {
  const real = await importOriginal<typeof import("../internal/client")>();
  return { getDatabase: () => (database.stub ? database.stub() : real.getDatabase()) };
});
// The capabilities check is the policy module's; these tests are about the reads behind it.
vi.mock("../internal/policy", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../internal/policy")>()),
  assertCapabilities: () => {},
}));

const { DataUnavailable } = await import("../internal/policy");
const { formLinkFor, getForm, listForms } = await import("./forms");
const { getMyRequest, listMyRequests } = await import("./requests");
const { hrQueue, managerQueue, openRequestAnswers } = await import("./approvals");
const { myDraft, myDrafts } = await import("./request-changes");

const personId = "64b7f0c2a1b2c3d4e5f60718";
const formId = "64b7f0c2a1b2c3d4e5f60719";
const reportId = "64b7f0c2a1b2c3d4e5f60722";
const requestId = "6f1c2a8e-3b4d-4e5f-8a9b-0c1d2e3f4a5b";
/** An HR member who manages people, so every read below reaches its query. */
const hr = {
  authUserId: "00000000-0000-4000-8000-000000000718",
  personId,
  role: "hr",
  permissions: [],
  isHr: true,
  managesPeople: true,
  departmentId: "64b7f0c2a1b2c3d4e5f60720",
  locationId: "64b7f0c2a1b2c3d4e5f60721",
  directReportIds: async () => [reportId],
} as never;

/** Every form, request and approval read that goes through the application's own client. */
const reads: [string, () => Promise<unknown>][] = [
  ["listForms", () => listForms(hr)],
  ["getForm", () => getForm(hr, "leave-request")],
  ["formLinkFor", () => formLinkFor(hr, formId)],
  ["listMyRequests", () => listMyRequests(hr)],
  ["getMyRequest", () => getMyRequest(hr, requestId)],
  ["managerQueue", () => managerQueue(hr)],
  ["hrQueue", () => hrQueue(hr)],
  ["hrQueue, stranded only", () => hrQueue(hr, { strandedOnly: true })],
  ["openRequestAnswers", () => openRequestAnswers(hr, requestId)],
];
/** The draft reads, which go through the request service and its own connection instead. */
const draftReads: [string, () => Promise<unknown>][] = [
  ["myDraft", () => myDraft(hr, formId)],
  ["myDrafts", () => myDrafts(hr)],
];

/** The reads among these that don't end as DataUnavailable, each with what they did instead. */
async function notUnavailable(
  list: [string, () => Promise<unknown>][],
  queried?: string[],
): Promise<string[]> {
  const wrong: string[] = [];
  for (const [name, read] of list) {
    if (queried) queried.length = 0;
    const outcome = await read().then(
      () => "resolved",
      (error: unknown) => (error instanceof DataUnavailable ? null : String(error)),
    );
    if (outcome !== null) wrong.push(`${name}: ${outcome}`);
    // It failed at a query, not before reaching one.
    else if (queried && queried.length === 0) wrong.push(`${name}: no query`);
  }
  return wrong;
}

afterEach(() => {
  database.stub = undefined;
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("every form, request and approval read, when the database settings are missing", () => {
  it("is DataUnavailable, never a raw error", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    for (const key of [
      "MONGODB_URL",
      "MONGODB_DATABASE",
      "MONGODB_REQUESTS_URL",
      "MONGODB_PROVISIONER_URL",
    ]) {
      vi.stubEnv(key, "");
    }
    expect(await notUnavailable([...reads, ...draftReads])).toEqual([]);
  });
});

describe("every form, request and approval read, when a query runs past its time limit", () => {
  it("is DataUnavailable on MaxTimeMSExpired (code 50)", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const expired = Object.assign(new Error("operation exceeded time limit"), {
      code: 50,
      codeName: "MaxTimeMSExpired",
    });
    const cursor = { toArray: async () => Promise.reject(expired) };
    const queried: string[] = [];
    database.stub = () => ({
      collection: (name: string) => {
        queried.push(name);
        return {
          find: () => cursor,
          findOne: async () => Promise.reject(expired),
          aggregate: () => cursor,
          countDocuments: async () => Promise.reject(expired),
        };
      },
    });
    expect(await notUnavailable(reads, queried)).toEqual([]);
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
