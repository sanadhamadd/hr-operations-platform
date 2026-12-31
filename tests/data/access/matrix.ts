/*
 * The access matrix: every exported access function, called by every kind of viewer, with the
 * outcome each must get. matrix.test.ts runs it against the real container; the meta-test in
 * src/lib/data/access/matrix-meta.test.ts fails when an exported function has no entry here.
 */

import { createFakeEmbedder } from "../../../src/lib/data/internal/embeddings";
import { guards } from "../../../src/lib/matching/guards";

/** The model vector search runs with in the matrix; matrix.test.ts embeds the world's chunks with it. */
export const matrixEmbedder = createFakeEmbedder({ model: "fake-matrix" });

/**
 * HR members whose second factor is not in order. Each viewer is the real pending object
 * resolveCapabilities returns for them, never capabilities, so every access function refuses it as
 * it refuses a forged object.
 */
export const pendingKinds = [
  "hrAal1",
  "hrUntrustedFactor",
  "hrOtherFactorType",
  "hrBeforeReset",
] as const;

export const viewerKinds = [
  "forged",
  ...pendingKinds,
  "employee",
  "colleague",
  "teamManager",
  "otherManager",
  "lonelyManager",
  "hr",
  "peopleHr",
] as const;
export type ViewerKind = (typeof viewerKinds)[number];

/** The records the calls refer to, created by the runner. */
export type World = {
  employeeId: string;
  teamManagerId: string;
  lonelyManagerId: string;
  /** A well-formed person id with no record behind it. */
  missingPersonId: string;
  leaverId: string;
  employeeAuthUserId: string;
  /** An FAQ for everyone, with one version. */
  faqForAllId: string;
  /** An FAQ for HR alone. */
  faqForHrId: string;
  /** An FAQ for managers. */
  faqForManagersId: string;
  /** An FAQ for the department every member of the world is in. */
  faqForOwnDepartmentId: string;
  /** An FAQ for a department no member of the world is in. */
  faqForOtherDepartmentId: string;
  /** The world's one active form. */
  /** A question the employee asked that no FAQ answered, in its own group. */
  employeeQuestionId: string;
  questionGroupId: string;
  /** The employee's suggestion for the FAQ for everyone, rejected with HR's note. */
  employeeSuggestionId: string;
  /** Active forms, one for each kind of audience. */
  formForAllSlug: string;
  formForManagersSlug: string;
  formForHrSlug: string;
  formForOwnDepartmentSlug: string;
  formForOtherDepartmentSlug: string;
  /** A retired form for everyone. */
  retiredFormSlug: string;
  formForAllId: string;
  formForHrId: string;
  formForOtherDepartmentId: string;
  retiredFormId: string;
  /** A request the employee made with the form for everyone, rejected by HR with a reason. */
  employeeRequestId: string;
  /** The employee's pending request, at their manager's (teamManager's) step. */
  pendingAtManagerId: string;
  /** The colleague's pending request at the HR step; otherManager approved the manager step. */
  pendingAtHrId: string;
  /** A pending request at the manager step of a requester whose manager has left. */
  strandedRequestId: string;
  /** The leaver's pending request, at their manager's (teamManager's) step; the newest pending. */
  leftRequestId: string;
  /** An unread notice for the employee; the colleague has one too. */
  employeeNoticeId: string;
};

/**
 * deny: the call throws this kind of error.
 * hidden: the call succeeds but returns nothing (null or an empty list).
 * allow: the call returns data, every item (or the value) has exactly `keys`, and `check` passes.
 */
export type Outcome =
  | { deny: "TypeError" | "ReadRefused" }
  | { hidden: true }
  | { allow: { keys: readonly string[]; check?: (result: unknown, world: World) => boolean } };

export type Entry = {
  module:
    | "org"
    | "people"
    | "audit"
    | "acting-user"
    | "policies"
    | "faqs"
    | "retrieval"
    | "matching"
    | "questions"
    | "ask"
    | "answers"
    | "analytics"
    | "forms"
    | "requests"
    | "approvals"
    | "notifications"
    | "inbox"
    | "suggestions";
  // request-changes holds only writes, which matrix-meta lists apart: no entry here.
  fn: string;
  case: string;
  call: (fn: (...args: never[]) => unknown, caps: unknown, world: World) => unknown;
  expect: Record<ViewerKind, Outcome>;
};

const directory = ["departmentId", "id", "jobTitle", "locationId", "managerId", "name"];
const related = [...directory, "employmentStatus", "startDate", "workEmail"].sort();
const full = [...related, "version"].sort();
const fullLeaver = [...full, "leftOn"].sort();
const listing = [...directory, "employmentStatus"].sort();
const listingLeaver = [...listing, "leftOn"].sort();
const membershipKeys = ["accountId", "holdsPeopleManage", "role", "status", "version"];
const history = ["action", "actor", "after", "at", "before", "id", "requestId", "target"];
const faqKeys = ["answer", "id", "linkedSections", "question"];
const answerKeys = ["citations", "faq", "form", "passages"];
const faqCitationKeys = ["id", "kind", "version"];
const searchFaqKeys = ["answer", "id", "kind", "question", "score", "status"];
const matchKeys = ["band", "candidates", "faqId", "loweredBy", "score", "sections", "state"];
const myQuestionKeys = ["answerChanged", "answerGone", "askedOn", "id", "outcome", "text"];
const openSuggestionKeys = [
  "createdAt",
  "expiresAt",
  "faq",
  "faqId",
  "faqVersionNumber",
  "id",
  "state",
  "suggester",
  "text",
  "textHidden",
];
const mySuggestionKeys = [
  "createdAt",
  "decisionNote",
  "faqId",
  "faqTitle",
  "id",
  "noteGone",
  "state",
];
const questionGroupKeys = [
  "count",
  "countBand",
  "createdOn",
  "id",
  "representative",
  "state",
  "updatedOn",
];
const faqListKeys = ["audiences", "id", "number", "question", "status", "updatedAt"];
const faqEditKeys = [
  ...faqKeys,
  "audiences",
  "linkedForm",
  "mergedInto",
  "number",
  "phrasings",
  "review",
  "status",
  "version",
].sort();
const faqVersionKeys = [
  "answer",
  "at",
  "audiences",
  "changedBy",
  "id",
  "kind",
  "linkedSections",
  "number",
  "phrasings",
  "question",
  "reason",
].sort();

const noticeKeys = ["createdAt", "id", "kind", "read", "ref"];
/** Whether a list holds exactly these ids. */
const sameIds = (result: unknown, expected: string[]) =>
  JSON.stringify((result as { id: string }[]).map((row) => row.id).sort()) ===
  JSON.stringify([...expected].sort());

const formListingKeys = ["description", "slug", "title"];
const formKeys = [...formListingKeys, "chain", "fields", "formId", "number", "versionId"].sort();
const myRequestListingKeys = ["finalAt", "formTitle", "id", "state", "submittedAt", "waitingOn"];
const myRequestKeys = [
  ...myRequestListingKeys,
  "answers",
  "decisions",
  "fields",
  "form",
  "steps",
  "version",
].sort();

/** Whether a list of my requests holds exactly these ids, each waiting on this step. */
const sameWaiting = (result: unknown, expected: [string, string | null][]) => {
  const rows = (result as { id: string; waitingOn: unknown }[]).map(
    (row) => `${row.id}:${String(row.waitingOn)}`,
  );
  const wanted = expected.map(([id, step]) => `${id}:${String(step)}`);
  return JSON.stringify(rows.sort()) === JSON.stringify(wanted.sort());
};

const queuedKeys = [
  "formTitle",
  "id",
  "needsManager",
  "requesterLeft",
  "requesterName",
  "stepKind",
  "submittedAt",
].sort();
const forDecisionKeys = [
  "answers",
  "answersHidden",
  "decisions",
  "fields",
  "finalAt",
  "form",
  "formTitle",
  "id",
  "may",
  "needsManager",
  "requesterLeft",
  "requesterName",
  "requesterPersonId",
  "state",
  "stepIndex",
  "stepKind",
  "steps",
  "submittedAt",
  "version",
  "waitingOnViewer",
].sort();

const forged: Outcome = { deny: "TypeError" };
const refused: Outcome = { deny: "ReadRefused" };
const hidden: Outcome = { hidden: true };
const allow = (keys: readonly string[], check?: (result: unknown, world: World) => boolean) => ({
  allow: { keys, check },
});
/** The viewers that were never resolved to capabilities: refused before any read. */
const unresolved = Object.fromEntries(
  ["forged", ...pendingKinds].map((kind) => [kind, forged]),
) as Record<"forged" | (typeof pendingKinds)[number], Outcome>;
const everyone = (outcome: Outcome) =>
  Object.fromEntries(
    viewerKinds.map((kind) => [kind, kind in unresolved ? forged : outcome]),
  ) as Record<ViewerKind, Outcome>;

type Page = { people: { id: string }[] };
const ids = (result: unknown) => (result as { id: string }[]).map((item) => item.id);

/**
 * What a search finds for each viewer: the same audiences as listFaqs, applied inside the search,
 * so an FAQ the viewer may not read is never returned, and a result shows the FAQ's own question
 * and answer. Keyword and vector search must agree.
 */
const searchExpectations: Entry["expect"] = (() => {
  const found = (seesHr: boolean, managing: boolean) =>
    allow(searchFaqKeys, (result, world) => {
      const hits = ids(result);
      return (
        hits.includes(world.faqForAllId) &&
        hits.includes(world.faqForOwnDepartmentId) &&
        hits.includes(world.faqForManagersId) === (managing || seesHr) &&
        hits.includes(world.faqForHrId) === seesHr &&
        hits.includes(world.faqForOtherDepartmentId) === seesHr &&
        (result as { question: string }[]).every((hit) =>
          hit.question.startsWith("Question for"),
        ) &&
        // A question's vector is the nearest of all, yet no search returns a question or group.
        !hits.includes(world.employeeQuestionId) &&
        !hits.includes(world.questionGroupId)
      );
    });
  const manager = found(false, true);
  return {
    ...everyone(found(false, false)),
    teamManager: manager,
    otherManager: manager,
    lonelyManager: manager,
    hr: found(true, false),
    peopleHr: found(true, false),
  };
})();

/**
 * What a match offers each viewer, with the high band empty and the possible band open, so every
 * near FAQ is a candidate: only FAQs the viewer may read, never one of another audience.
 */
const matchExpectations: Entry["expect"] = (() => {
  const offered = (seesHr: boolean, managing: boolean) =>
    allow(matchKeys, (result, world) => {
      const { state, candidates } = result as { state: string; candidates: { faqId: string }[] };
      const readable = [
        world.faqForAllId,
        world.faqForOwnDepartmentId,
        ...(managing || seesHr ? [world.faqForManagersId] : []),
        ...(seesHr ? [world.faqForHrId, world.faqForOtherDepartmentId] : []),
      ];
      return (
        state === "possible" &&
        candidates.length > 0 &&
        candidates.every((candidate) => readable.includes(candidate.faqId)) &&
        !JSON.stringify(result).includes(world.employeeQuestionId) &&
        !JSON.stringify(result).includes(world.questionGroupId)
      );
    });
  const manager = offered(false, true);
  return {
    ...everyone(offered(false, false)),
    teamManager: manager,
    otherManager: manager,
    lonelyManager: manager,
    hr: offered(true, false),
    peopleHr: offered(true, false),
  };
})();

export const matrix: Entry[] = [
  {
    module: "org",
    fn: "listDepartments",
    case: "every department",
    call: (fn, caps) => fn(caps as never),
    expect: everyone(allow(["code", "id", "name"])),
  },
  {
    module: "org",
    fn: "listLocations",
    case: "every location",
    call: (fn, caps) => fn(caps as never),
    expect: everyone(allow(["code", "id", "name", "timeZone"])),
  },
  {
    module: "people",
    fn: "getPerson",
    case: "the employee",
    call: (fn, caps, world) => fn(caps as never, world.employeeId as never),
    expect: {
      ...unresolved,
      employee: allow(full),
      colleague: allow(directory),
      teamManager: allow(related),
      otherManager: allow(directory),
      lonelyManager: allow(directory),
      hr: allow(full),
      peopleHr: allow(full),
    },
  },
  {
    module: "people",
    fn: "getPerson",
    case: "a leaver",
    call: (fn, caps, world) => fn(caps as never, world.leaverId as never),
    expect: {
      ...unresolved,
      employee: hidden,
      colleague: hidden,
      teamManager: hidden,
      otherManager: hidden,
      lonelyManager: hidden,
      hr: allow(fullLeaver),
      peopleHr: allow(fullLeaver),
    },
  },
  {
    module: "people",
    fn: "listDirectory",
    case: "current people",
    call: async (fn, caps) => ((await fn(caps as never, { limit: 200 } as never)) as Page).people,
    expect: (() => {
      const current = (keys: readonly string[]) =>
        allow(keys, (result, world) => {
          const listed = ids(result);
          return listed.includes(world.employeeId) && !listed.includes(world.leaverId);
        });
      return { ...everyone(current(directory)), hr: current(listing), peopleHr: current(listing) };
    })(),
  },
  {
    module: "people",
    fn: "listDirectory",
    case: "everyone, leavers included (the leaver's entry)",
    call: async (fn, caps, world) =>
      ((await fn(caps as never, { limit: 200, include: "all" } as never)) as Page).people.filter(
        (person) => person.id === world.leaverId,
      ),
    expect: {
      ...everyone(refused),
      ...unresolved,
      hr: allow(listingLeaver),
      peopleHr: allow(listingLeaver),
    },
  },
  {
    module: "people",
    fn: "listMyTeam",
    case: "direct reports",
    call: (fn, caps) => fn(caps as never),
    expect: {
      ...unresolved,
      employee: refused,
      colleague: refused,
      teamManager: allow(related, (result, world) => {
        const listed = ids(result);
        return listed.includes(world.employeeId) && !listed.includes(world.leaverId);
      }),
      otherManager: allow(related, (result, world) => !ids(result).includes(world.employeeId)),
      lonelyManager: hidden,
      hr: allow(full),
      peopleHr: hidden,
    },
  },
  {
    module: "people",
    fn: "listReports",
    case: "the team manager's team",
    call: async (fn, caps, world) =>
      ((await fn(caps as never, world.teamManagerId as never)) as Page).people,
    expect: (() => {
      const team = (keys: readonly string[]) =>
        allow(keys, (result, world) => {
          const listed = ids(result);
          return listed.includes(world.employeeId) && !listed.includes(world.leaverId);
        });
      return {
        ...everyone(refused),
        ...unresolved,
        teamManager: team(related),
        hr: team(full),
        peopleHr: team(full),
      };
    })(),
  },
  {
    module: "people",
    fn: "listReports",
    case: "a manager without reports",
    call: async (fn, caps, world) =>
      ((await fn(caps as never, world.lonelyManagerId as never)) as Page).people,
    expect: {
      ...everyone(refused),
      ...unresolved,
      lonelyManager: hidden,
      hr: hidden,
      peopleHr: hidden,
    },
  },
  {
    module: "people",
    fn: "listReports",
    case: "a person who does not exist (refused exactly as one who does)",
    call: async (fn, caps, world) =>
      ((await fn(caps as never, world.missingPersonId as never)) as Page).people,
    expect: { ...everyone(refused), ...unresolved, hr: hidden, peopleHr: hidden },
  },
  {
    module: "people",
    fn: "getPersonAccount",
    case: "the employee's account",
    call: (fn, caps, world) => fn(caps as never, world.employeeId as never),
    expect: {
      ...everyone(refused),
      ...unresolved,
      hr: allow(
        ["accountId"],
        (result, world) => (result as { accountId: string }).accountId === world.employeeAuthUserId,
      ),
      peopleHr: allow(["accountId"]),
    },
  },
  {
    module: "people",
    fn: "getMembership",
    case: "the employee's membership",
    call: (fn, caps, world) => fn(caps as never, world.employeeId as never),
    expect: {
      ...everyone(refused),
      ...unresolved,
      hr: allow(
        membershipKeys,
        (result, world) =>
          (result as { accountId: string }).accountId === world.employeeAuthUserId &&
          (result as { holdsPeopleManage: boolean }).holdsPeopleManage === false,
      ),
      peopleHr: allow(membershipKeys),
    },
  },
  {
    module: "people",
    fn: "getMembership",
    case: "a person with no record",
    call: (fn, caps, world) => fn(caps as never, world.missingPersonId as never),
    expect: { ...everyone(refused), ...unresolved, hr: hidden, peopleHr: hidden },
  },
  {
    module: "audit",
    fn: "listHistory",
    case: "the employee's history",
    call: async (fn, caps, world) =>
      (
        (await fn(caps as never, [{ type: "person", id: world.employeeId }] as never)) as {
          events: unknown[];
        }
      ).events,
    expect: {
      ...unresolved,
      employee: refused,
      colleague: refused,
      teamManager: refused,
      otherManager: refused,
      lonelyManager: refused,
      hr: allow(history),
      peopleHr: allow(history),
    },
  },
  {
    module: "audit",
    fn: "listHistory",
    case: "the employee's person and membership history together",
    call: async (fn, caps, world) =>
      (
        (await fn(
          caps as never,
          [
            { type: "person", id: world.employeeId },
            { type: "membership", id: world.employeeAuthUserId },
          ] as never,
        )) as { events: unknown[] }
      ).events,
    expect: {
      ...everyone(refused),
      ...unresolved,
      hr: allow(history),
      peopleHr: allow(history),
    },
  },
  // The matrix world holds no policy, so these pin who is refused; tests/data/policies.test.ts
  // checks what each read returns.
  {
    module: "policies",
    fn: "listPublishedPolicies",
    case: "published policies (none in this world)",
    call: (fn, caps) => fn(caps as never),
    expect: everyone(hidden),
  },
  {
    module: "policies",
    fn: "getPublishedPolicy",
    case: "a slug with no policy",
    call: (fn, caps) => fn(caps as never, "no-such-policy" as never),
    expect: everyone(hidden),
  },
  {
    module: "policies",
    fn: "getPublishedPolicyById",
    case: "a policy id with no policy",
    call: (fn, caps, world) => fn(caps as never, world.missingPersonId as never),
    expect: everyone(hidden),
  },
  {
    module: "policies",
    fn: "listPolicies",
    case: "every policy, drafts included (none in this world)",
    call: (fn, caps) => fn(caps as never),
    expect: { ...everyone(refused), ...unresolved, hr: hidden, peopleHr: hidden },
  },
  {
    module: "policies",
    fn: "getPolicyForEdit",
    case: "a policy id with no policy",
    call: (fn, caps, world) => fn(caps as never, world.missingPersonId as never),
    expect: { ...everyone(refused), ...unresolved, hr: hidden, peopleHr: hidden },
  },
  {
    module: "policies",
    fn: "listPolicyVersions",
    case: "a policy id with no policy",
    call: (fn, caps, world) => fn(caps as never, world.missingPersonId as never),
    expect: { ...everyone(refused), ...unresolved, hr: hidden, peopleHr: hidden },
  },
  {
    module: "policies",
    fn: "getPolicyVersion",
    case: "a version of a policy id with no policy",
    call: (fn, caps, world) => fn(caps as never, world.missingPersonId as never, 1 as never),
    expect: { ...everyone(refused), ...unresolved, hr: hidden, peopleHr: hidden },
  },
  {
    module: "faqs",
    fn: "listFaqsFlaggedByPublish",
    case: "publishing a policy id with no policy",
    call: (fn, caps, world) => fn(caps as never, world.missingPersonId as never),
    expect: { ...everyone(refused), ...unresolved, hr: hidden, peopleHr: hidden },
  },
  {
    module: "faqs",
    fn: "listFaqs",
    case: "the FAQs for the viewer's audiences",
    call: (fn, caps) => fn(caps as never),
    expect: (() => {
      // HR reads every FAQ; anyone else, those for everyone, for their department, and for
      // managers when they manage.
      const listed = (seesHr: boolean, managing: boolean) =>
        allow(faqKeys, (result, world) => {
          const found = ids(result);
          return (
            found.includes(world.faqForAllId) &&
            found.includes(world.faqForOwnDepartmentId) &&
            found.includes(world.faqForManagersId) === (managing || seesHr) &&
            found.includes(world.faqForHrId) === seesHr &&
            found.includes(world.faqForOtherDepartmentId) === seesHr
          );
        });
      const manager = listed(false, true);
      return {
        ...everyone(listed(false, false)),
        teamManager: manager,
        otherManager: manager,
        lonelyManager: manager,
        hr: listed(true, false),
        peopleHr: listed(true, false),
      };
    })(),
  },
  {
    module: "retrieval",
    fn: "keywordSearch",
    case: "a search every FAQ of the world matches",
    call: (fn, caps) => fn(caps as never, "Question" as never),
    expect: searchExpectations,
  },
  {
    module: "retrieval",
    fn: "vectorSearch",
    case: "a vector search near every FAQ of the world",
    call: (fn, caps) => fn(caps as never, "Question" as never, matrixEmbedder as never),
    expect: searchExpectations,
  },
  {
    module: "matching",
    fn: "match",
    case: "a match near every FAQ of the world, every near FAQ a candidate",
    call: (fn, caps) =>
      fn(
        caps as never,
        "Question" as never,
        matrixEmbedder as never,
        {
          bands: { model: matrixEmbedder.model, high: null, possible: 0 },
          guards,
        } as never,
      ),
    expect: matchExpectations,
  },
  {
    module: "ask",
    fn: "askQuestion",
    case: "a question with no model installed: refused unresolved, unavailable to every member",
    call: (fn, caps) => fn(caps as never, "How much annual leave do I get?" as never),
    expect: everyone(
      allow(["kind"], (result) => (result as { kind: string }).kind === "unavailable"),
    ),
  },
  {
    module: "ask",
    fn: "settleQuestion",
    case: "a settle with no valid choice: refused unresolved, refused to every member",
    call: (fn, caps) => fn(caps as never, "a-question" as never, "maybe" as never),
    expect: everyone(allow(["kind"], (result) => (result as { kind: string }).kind === "refused")),
  },
  // Whether an answer answered it: only the asker of an answered question may say, once; the
  // question service's own refusals are pinned in tests/data/ask.test.ts.
  {
    module: "ask",
    fn: "markQuestionHelpful",
    case: "a mark with no yes or no: refused unresolved, refused to every member",
    call: (fn, caps) => fn(caps as never, "not-a-question" as never, "maybe" as never),
    expect: everyone(allow(["kind"], (result) => (result as { kind: string }).kind === "refused")),
  },
  {
    module: "retrieval",
    fn: "hybridSearch",
    case: "a keyword and vector search near every FAQ of the world",
    call: (fn, caps) => fn(caps as never, "Question" as never, matrixEmbedder as never),
    expect: searchExpectations,
  },
  {
    module: "faqs",
    fn: "listFaqsForHr",
    case: "every FAQ for HR, whatever its audience",
    call: (fn, caps) => fn(caps as never),
    expect: {
      ...everyone(refused),
      ...unresolved,
      ...(() => {
        const listed = allow(faqListKeys, (result, world) => {
          const found = ids(result);
          return found.includes(world.faqForAllId) && found.includes(world.faqForHrId);
        });
        return { hr: listed, peopleHr: listed };
      })(),
    },
  },
  {
    module: "faqs",
    fn: "getFaq",
    case: "the FAQ for HR alone",
    call: (fn, caps, world) => fn(caps as never, world.faqForHrId as never),
    expect: {
      ...everyone(hidden),
      hr: allow([...faqKeys, "form", "redirectedFrom", "underReview", "version"].sort()),
      peopleHr: allow([...faqKeys, "form", "redirectedFrom", "underReview", "version"].sort()),
    },
  },
  // The world's FAQs link no section; tests/data/answers.test.ts checks the passages.
  {
    module: "answers",
    fn: "buildAnswer",
    case: "the answer of the FAQ for HR alone",
    call: (fn, caps, world) => fn(caps as never, world.faqForHrId as never),
    expect: (() => {
      const answered = allow(answerKeys, (result, world) => {
        const { faq, citations } = result as {
          faq: { id: string; underReview: unknown };
          citations: { kind: string; id: string }[];
        };
        return (
          faq.id === world.faqForHrId &&
          Object.keys(faq).sort().join() === "answer,id,question,underReview,version" &&
          faq.underReview === false &&
          citations.length === 1 &&
          citations[0]?.kind === "faq" &&
          citations[0].id === world.faqForHrId
        );
      });
      return { ...everyone(hidden), hr: answered, peopleHr: answered };
    })(),
  },
  // The world holds no policy, so this pins who is refused; tests/data/answers.test.ts and
  // tests/data/ask.test.ts check what the read returns.
  {
    module: "answers",
    fn: "relatedPassages",
    case: "a section of a policy id with no policy",
    call: (fn, caps, world) =>
      fn(
        caps as never,
        [{ policyId: world.missingPersonId, sectionId: "0123456789abcdef" }] as never,
      ),
    expect: everyone(hidden),
  },
  {
    module: "answers",
    fn: "checkCitations",
    case: "citations of the FAQ for HR alone and the FAQ for everyone, at version 1",
    call: (fn, caps, world) =>
      fn(
        caps as never,
        [
          { kind: "faq", id: world.faqForHrId, version: 1 },
          { kind: "faq", id: world.faqForAllId, version: 1 },
        ] as never,
      ),
    expect: (() => {
      const kept = (seesHr: boolean) =>
        allow(faqCitationKeys, (result, world) => {
          const found = (result as { id: string }[]).map((citation) => citation.id);
          return (
            found.includes(world.faqForAllId) &&
            found.includes(world.faqForHrId) === seesHr &&
            found.length === (seesHr ? 2 : 1)
          );
        });
      return { ...everyone(kept(false)), hr: kept(true), peopleHr: kept(true) };
    })(),
  },
  {
    module: "faqs",
    fn: "getFaqForEdit",
    case: "the FAQ for everyone",
    call: (fn, caps, world) => fn(caps as never, world.faqForAllId as never),
    expect: {
      ...everyone(refused),
      ...unresolved,
      hr: allow(faqEditKeys),
      peopleHr: allow(faqEditKeys),
    },
  },
  {
    module: "faqs",
    fn: "listLinkableForms",
    case: "the forms HR may link an FAQ to",
    call: (fn, caps) => fn(caps as never),
    expect: (() => {
      // Every active form, whatever its audience, since HR link FAQs to forms for others; never a
      // retired one.
      const linkable = allow(["id", "slug", "title"], (result, world) => {
        const forms = result as { id: string; slug: string }[];
        const slugs = forms.map((form) => form.slug);
        return (
          forms.every((form) => /^[0-9a-f]{24}$/.test(form.id)) &&
          slugs.includes(world.formForAllSlug) &&
          slugs.includes(world.formForManagersSlug) &&
          slugs.includes(world.formForOtherDepartmentSlug) &&
          !slugs.includes(world.retiredFormSlug)
        );
      });
      return { ...everyone(refused), ...unresolved, hr: linkable, peopleHr: linkable };
    })(),
  },
  {
    module: "faqs",
    fn: "listFaqVersions",
    case: "the history of the FAQ for everyone",
    call: (fn, caps, world) => fn(caps as never, world.faqForAllId as never),
    expect: {
      ...everyone(refused),
      ...unresolved,
      hr: allow(faqVersionKeys),
      peopleHr: allow(faqVersionKeys),
    },
  },
  {
    module: "questions",
    fn: "myQuestions",
    case: "the viewer's own questions, only the employee having asked any",
    call: (fn, caps) => fn(caps as never),
    expect: {
      ...everyone(hidden),
      employee: allow(myQuestionKeys, (result, world) => {
        const [question] = result as {
          id: string;
          outcome: string;
          answerChanged: unknown;
          answerGone: unknown;
        }[];
        return (
          (result as unknown[]).length === 1 &&
          question?.id === world.employeeQuestionId &&
          question.outcome === "not_answered" &&
          question.answerChanged === false &&
          question.answerGone === false
        );
      }),
    },
  },
  {
    module: "suggestions",
    fn: "mySuggestions",
    case: "the viewer's own suggestions, only the employee having made any; never their own words",
    call: (fn, caps) => fn(caps as never),
    expect: {
      ...everyone(hidden),
      employee: allow(mySuggestionKeys, (result, world) => {
        const [suggestion] = result as {
          id: string;
          faqId: string;
          state: string;
          decisionNote: unknown;
          noteGone: unknown;
        }[];
        return (
          (result as unknown[]).length === 1 &&
          suggestion?.id === world.employeeSuggestionId &&
          suggestion.faqId === world.faqForAllId &&
          suggestion.state === "rejected" &&
          suggestion.decisionNote === "The answer is already right." &&
          suggestion.noteGone === false &&
          !JSON.stringify(result).includes("own reason")
        );
      }),
    },
  },
  {
    module: "suggestions",
    fn: "openSuggestion",
    case: "the employee's suggestion, with its words, recorded: HR alone",
    call: (fn, caps, world) => fn(caps as never, world.employeeSuggestionId as never),
    expect: (() => {
      const forHr = allow(openSuggestionKeys, (result, world) => {
        const suggestion = result as {
          id: string;
          faqId: string;
          state: string;
          text: { reason: string; decisionNote: string } | null;
          faq: { id: string } | null;
        };
        return (
          suggestion.id === world.employeeSuggestionId &&
          suggestion.faqId === world.faqForAllId &&
          suggestion.faq?.id === world.faqForAllId &&
          suggestion.state === "rejected" &&
          suggestion.text?.reason === "The suggester's own reason" &&
          suggestion.text.decisionNote === "The answer is already right." &&
          (result as { textHidden: unknown }).textHidden === null
        );
      });
      return { ...everyone(hidden), hr: forHr, peopleHr: forHr };
    })(),
  },
  {
    module: "suggestions",
    fn: "recordSuggestionDecisionRead",
    case: "the employee's suggestion before a decision: recorded for HR, for nobody else",
    call: (fn, caps, world) =>
      fn(caps as never, world.employeeSuggestionId as never, { requestId: "req-matrix" } as never),
    expect: (() => {
      const opening = (value: string) =>
        allow(["opening"], (result) => (result as { opening: unknown }).opening === value);
      return {
        ...everyone(opening("not_visible")),
        hr: opening("recorded"),
        peopleHr: opening("recorded"),
      };
    })(),
  },
  {
    module: "suggestions",
    fn: "recordSuggestionDecisionRead",
    case: "an id that is not a UUID, and a missing one: not visible to anyone",
    call: async (fn, caps) => {
      const options = { requestId: "req-matrix" } as never;
      const malformed = (await fn(caps as never, "../faqs" as never, options)) as {
        opening: string;
      };
      const missing = (await fn(
        caps as never,
        "00000000-0000-4000-8000-00000000dead" as never,
        options,
      )) as { opening: string };
      return malformed.opening === missing.opening ? missing : { opening: "differs" };
    },
    expect: everyone(
      allow(["opening"], (result) => (result as { opening: unknown }).opening === "not_visible"),
    ),
  },
  {
    module: "suggestions",
    fn: "waitingSuggestions",
    case: "HR's queue: the world's one suggestion is decided, so none waits; HR's alone",
    call: (fn, caps) => fn(caps as never),
    expect: (() => {
      const empty = allow(
        ["cutShort", "items", "more"],
        (result) =>
          JSON.stringify(result) === JSON.stringify({ items: [], more: false, cutShort: false }),
      );
      return { ...everyone(refused), hr: empty, peopleHr: empty };
    })(),
  },
  // HR's question figures: HR alone, over complete weeks only, banded.
  {
    module: "analytics",
    fn: "questionOutcomesByWeek",
    case: "the last twelve complete weeks' questions by outcome, each under five at most",
    call: (fn, caps) => fn(caps as never),
    expect: (() => {
      const weeks = allow(["outcomes", "total", "weekStart"], (result) => {
        const rows = result as { outcomes: Record<string, unknown>; total: unknown }[];
        return (
          rows.length === 12 &&
          rows.every(
            (row) =>
              Object.keys(row.outcomes).sort().join() === "answered,not_answered,offered" &&
              // The world holds a handful of questions: never an exact count, never a day.
              Object.values(row.outcomes).every(
                (cell) =>
                  cell === null ||
                  JSON.stringify(cell) === JSON.stringify({ count: null, countBand: "under_5" }),
              ) &&
              ['{"count":0}', '{"atLeast":0}'].includes(JSON.stringify(row.total)),
          )
        );
      });
      return { ...everyone(refused), ...unresolved, hr: weeks, peopleHr: weeks };
    })(),
  },
  {
    module: "analytics",
    fn: "answerRate",
    case: "the share of the window's questions answered, with too few to show",
    call: (fn, caps) => fn(caps as never),
    expect: (() => {
      const tooFew = allow(
        ["enough", "reason"],
        (result) => JSON.stringify(result) === JSON.stringify({ enough: false, reason: "too_few" }),
      );
      return { ...everyone(refused), ...unresolved, hr: tooFew, peopleHr: tooFew };
    })(),
  },
  {
    module: "analytics",
    fn: "helpfulnessByFaq",
    case: "yes and no answers to the world's FAQs, of which there are none",
    call: (fn, caps, world) =>
      fn(caps as never, [world.faqForAllId, world.faqForHrId, world.faqForManagersId] as never),
    expect: (() => {
      const none = allow([], (result) => Object.keys(result as object).length === 0);
      return { ...everyone(refused), ...unresolved, hr: none, peopleHr: none };
    })(),
  },
  {
    module: "analytics",
    fn: "unhelpfulFaqIds",
    case: "the world's FAQs said not to answer five times, of which there are none",
    call: (fn, caps, world) =>
      fn(caps as never, [world.faqForAllId, world.faqForHrId, world.faqForManagersId] as never),
    // HR reads an empty list; every other viewer is refused before any read.
    expect: { ...everyone(refused), ...unresolved, hr: hidden, peopleHr: hidden },
  },
  {
    module: "faqs",
    fn: "staleAnswerCounts",
    case: "answers from older versions of the world's FAQs, of which there are none",
    call: (fn, caps, world) =>
      fn(caps as never, [world.faqForAllId, world.faqForHrId, world.faqForManagersId] as never),
    expect: (() => {
      // HR alone reads the counts; with no answered questions there is no FAQ to count.
      const none = allow([], (result) => Object.keys(result as object).length === 0);
      return { ...everyone(refused), ...unresolved, hr: none, peopleHr: none };
    })(),
  },
  {
    module: "questions",
    fn: "questionGroups",
    case: "every question group, with its words and never its askers",
    call: (fn, caps) => fn(caps as never),
    expect: {
      ...everyone(refused),
      ...unresolved,
      ...(() => {
        const listed = allow(questionGroupKeys, (result, world) =>
          (result as { id: string; representative: string | null }[]).some(
            (group) => group.id === world.questionGroupId && group.representative !== null,
          ),
        );
        return { hr: listed, peopleHr: listed };
      })(),
    },
  },
  // This row proves only the refusals without a fresh code; questions.test.ts covers HR's
  // successful close, with a proof as requireHrAction issues one.
  {
    module: "questions",
    fn: "closeGroup",
    case: "the world's group, without a fresh code: refused for every viewer",
    call: (fn, caps, world) =>
      fn(
        undefined as never,
        caps as never,
        world.questionGroupId as never,
        "Reason" as never,
        { requestId: "matrix-close" } as never,
      ),
    expect: everyone(forged),
  },
  {
    module: "acting-user",
    fn: "actingUserFor",
    case: "the viewer's own account",
    call: (fn, caps) => fn(caps as never),
    expect: everyone(allow(["authUserId"])),
  },
  {
    module: "forms",
    fn: "listForms",
    case: "the active forms for the viewer's audiences",
    call: (fn, caps) => fn(caps as never),
    expect: (() => {
      // Everyone sees the forms for everyone and their department; managers see the managers'
      // form; HR see the HR form but not the managers'. Nobody sees another department's or a
      // retired one, HR included.
      const listed = (managing: boolean, inHr: boolean) =>
        allow(formListingKeys, (result, world) => {
          const slugs = (result as { slug: string }[]).map((form) => form.slug);
          return (
            slugs.includes(world.formForAllSlug) &&
            slugs.includes(world.formForOwnDepartmentSlug) &&
            slugs.includes(world.formForManagersSlug) === managing &&
            slugs.includes(world.formForHrSlug) === inHr &&
            !slugs.includes(world.formForOtherDepartmentSlug) &&
            !slugs.includes(world.retiredFormSlug)
          );
        });
      const manager = listed(true, false);
      return {
        ...everyone(listed(false, false)),
        teamManager: manager,
        otherManager: manager,
        lonelyManager: manager,
        hr: listed(false, true),
        peopleHr: listed(false, true),
      };
    })(),
  },
  {
    module: "forms",
    fn: "formLinkFor",
    case: "the link to the form for everyone",
    call: (fn, caps, world) => fn(caps as never, world.formForAllId as never),
    expect: {
      ...everyone(
        allow(
          ["slug", "title"],
          (result, world) => (result as { slug: string }).slug === world.formForAllSlug,
        ),
      ),
    },
  },
  {
    module: "forms",
    fn: "formLinkFor",
    case: "the link to the form for HR, which only HR may follow",
    call: (fn, caps, world) => fn(caps as never, world.formForHrId as never),
    expect: {
      ...everyone(hidden),
      hr: allow(["slug", "title"]),
      peopleHr: allow(["slug", "title"]),
    },
  },
  {
    module: "forms",
    fn: "formLinkFor",
    case: "a link to another department's form or a retired one, followed by nobody",
    call: async (fn, caps, world) => {
      const [elsewhere, retired] = await Promise.all([
        fn(caps as never, world.formForOtherDepartmentId as never),
        fn(caps as never, world.retiredFormId as never),
      ]);
      return elsewhere ?? retired;
    },
    expect: everyone(hidden),
  },
  {
    module: "forms",
    fn: "getForm",
    case: "the form for HR",
    call: (fn, caps, world) => fn(caps as never, world.formForHrSlug as never),
    expect: {
      ...everyone(hidden),
      hr: allow(formKeys),
      peopleHr: allow(formKeys),
    },
  },
  {
    module: "forms",
    fn: "getForm",
    case: "the form for another department, which HR may not fill in either",
    call: (fn, caps, world) => fn(caps as never, world.formForOtherDepartmentSlug as never),
    expect: everyone(hidden),
  },
  {
    module: "forms",
    fn: "getForm",
    case: "a retired form",
    call: (fn, caps, world) => fn(caps as never, world.retiredFormSlug as never),
    expect: everyone(hidden),
  },
  {
    module: "forms",
    fn: "getForm",
    case: "a path-shaped slug",
    call: (fn, caps) => fn(caps as never, "../forms" as never),
    expect: everyone(hidden),
  },
  {
    module: "requests",
    fn: "listMyRequests",
    case: "the viewer's own requests: the employee's ended one and pending one, the colleague's",
    call: async (fn, caps) =>
      ((await fn(caps as never)) as { requests: unknown[] } | undefined)?.requests,
    expect: {
      ...everyone(hidden),
      ...unresolved,
      // Each request with what it waits on, in any order: a pending one names its step.
      employee: allow(myRequestListingKeys, (result, world) =>
        sameWaiting(result, [
          [world.employeeRequestId, null],
          [world.pendingAtManagerId, "manager"],
        ]),
      ),
      colleague: allow(myRequestListingKeys, (result, world) =>
        sameWaiting(result, [[world.pendingAtHrId, "hr"]]),
      ),
    },
  },
  {
    module: "requests",
    fn: "getMyRequest",
    case: "the employee's request, rejected with a reason",
    call: (fn, caps, world) => fn(caps as never, world.employeeRequestId as never),
    expect: {
      ...everyone(hidden),
      ...unresolved,
      employee: allow(myRequestKeys, (result) => {
        const request = result as {
          answers: unknown;
          decisions: { note: unknown; stepKind: unknown }[];
        };
        return (
          request.answers !== null &&
          request.decisions.length === 2 &&
          request.decisions[1]?.stepKind === "hr" &&
          request.decisions[1]?.note === "Not this week." &&
          Object.keys(request.decisions[0] ?? {})
            .sort()
            .join() === "at,note,outcome,stepIndex,stepKind"
        );
      }),
    },
  },
  {
    module: "requests",
    fn: "getMyRequest",
    case: "an id that is not a UUID",
    call: (fn, caps) => fn(caps as never, "../requests" as never),
    expect: { ...everyone(hidden), ...unresolved },
  },
  {
    module: "approvals",
    fn: "managerQueue",
    case: "requests waiting at the viewer's manager step, for their direct reports only",
    call: async (fn, caps) => ((await fn(caps as never)) as { requests: unknown[] }).requests,
    expect: {
      ...everyone(hidden),
      teamManager: allow(
        queuedKeys,
        (result, world) => ids(result).join() === world.pendingAtManagerId,
      ),
    },
  },
  {
    module: "approvals",
    fn: "hrQueue",
    case: "the HR step and the manager steps HR must act on, oldest first, for HR only",
    call: async (fn, caps) => ((await fn(caps as never)) as { requests: unknown[] }).requests,
    expect: (() => {
      // The employee's request has an active manager, so it is not HR's to move on.
      const queue = allow(queuedKeys, (result, world) => {
        const requests = result as {
          id: string;
          needsManager: boolean;
          requesterLeft: boolean;
          stepKind: string;
        }[];
        return (
          ids(result).join() ===
            [world.pendingAtHrId, world.strandedRequestId, world.leftRequestId].join() &&
          requests[0]?.needsManager === false &&
          requests[1]?.needsManager === true &&
          requests[1]?.stepKind === "manager" &&
          requests[2]?.needsManager === false &&
          requests[2]?.requesterLeft === true &&
          requests[2]?.stepKind === "manager"
        );
      });
      return { ...everyone(hidden), hr: queue, peopleHr: queue };
    })(),
  },
  {
    module: "approvals",
    fn: "hrQueue",
    case: "only the stranded manager steps: waiting on nobody, or from a leaver",
    call: async (fn, caps) =>
      ((await fn(caps as never, { strandedOnly: true } as never)) as { requests: unknown[] })
        .requests,
    expect: (() => {
      const queue = allow(
        queuedKeys,
        (result, world) =>
          ids(result).join() === [world.strandedRequestId, world.leftRequestId].join(),
      );
      return { ...everyone(hidden), hr: queue, peopleHr: queue };
    })(),
  },
  {
    module: "approvals",
    fn: "openRequestAnswers",
    case: "a request at the manager step: its manager decides, HR may only close",
    call: (fn, caps, world) => fn(caps as never, world.pendingAtManagerId as never),
    expect: (() => {
      const may = (decide: boolean, skip: boolean, close: boolean) =>
        allow(forDecisionKeys, (result) => {
          const request = result as {
            may: object;
            requesterPersonId: unknown;
            decisions: unknown[];
          };
          return (
            JSON.stringify(request.may) ===
              JSON.stringify({ approve: decide, reject: decide, skip, close }) &&
            (decide
              ? request.requesterPersonId === null
              : typeof request.requesterPersonId === "string")
          );
        });
      return {
        ...everyone(hidden),
        teamManager: may(true, false, false),
        hr: may(false, false, true),
        peopleHr: may(false, false, true),
      };
    })(),
  },
  {
    module: "approvals",
    fn: "openRequestAnswers",
    case: "a request at the HR step: HR decides; the manager who approved sees it, by step only",
    call: (fn, caps, world) => fn(caps as never, world.pendingAtHrId as never),
    expect: (() => {
      const hrView = allow(forDecisionKeys, (result) => {
        const request = result as {
          may: { approve: boolean; reject: boolean; close: boolean };
          decisions: { deciderName: unknown }[];
        };
        return (
          request.may.approve &&
          request.may.reject &&
          request.may.close &&
          request.decisions[0]?.deciderName !== null
        );
      });
      return {
        ...everyone(hidden),
        otherManager: allow(forDecisionKeys, (result) => {
          const request = result as {
            may: object;
            requesterPersonId: unknown;
            decisions: { deciderName: unknown }[];
          };
          return (
            JSON.stringify(request.may) ===
              JSON.stringify({ approve: false, reject: false, skip: false, close: false }) &&
            request.requesterPersonId === null &&
            request.decisions[0]?.deciderName === null
          );
        }),
        hr: hrView,
        peopleHr: hrView,
      };
    })(),
  },
  {
    module: "approvals",
    fn: "openRequestAnswers",
    case: "a request waiting on a manager who has left: HR may move it on",
    call: (fn, caps, world) => fn(caps as never, world.strandedRequestId as never),
    expect: (() => {
      const hrView = allow(forDecisionKeys, (result) => {
        const request = result as { needsManager: boolean; may: object };
        return (
          request.needsManager &&
          JSON.stringify(request.may) ===
            JSON.stringify({ approve: false, reject: false, skip: true, close: true })
        );
      });
      return { ...everyone(hidden), hr: hrView, peopleHr: hrView };
    })(),
  },
  {
    module: "approvals",
    fn: "openRequestAnswers",
    case: "a leaver's request at the manager step: HR may close it, never move it on; their manager is not shown it",
    call: (fn, caps, world) => fn(caps as never, world.leftRequestId as never),
    expect: (() => {
      const hrView = allow(forDecisionKeys, (result) => {
        const request = result as { needsManager: boolean; requesterLeft: boolean; may: object };
        return (
          request.requesterLeft &&
          !request.needsManager &&
          JSON.stringify(request.may) ===
            JSON.stringify({ approve: false, reject: false, skip: false, close: true })
        );
      });
      return { ...everyone(hidden), hr: hrView, peopleHr: hrView };
    })(),
  },
  {
    module: "approvals",
    fn: "openRequestAnswers",
    case: "an ended request: the manager who decided it and HR read it; nobody may act",
    call: (fn, caps, world) => fn(caps as never, world.employeeRequestId as never),
    expect: (() => {
      const ended = allow(forDecisionKeys, (result) => {
        const request = result as { may: object; stepIndex: unknown; answers: unknown };
        return (
          JSON.stringify(request.may) ===
            JSON.stringify({ approve: false, reject: false, skip: false, close: false }) &&
          request.stepIndex === null &&
          request.answers !== null
        );
      });
      return { ...everyone(hidden), teamManager: ended, hr: ended, peopleHr: ended };
    })(),
  },
  {
    module: "approvals",
    fn: "openRequestAnswers",
    case: "an id that is not a UUID, and a missing one",
    call: async (fn, caps) =>
      (await fn(caps as never, "../requests" as never)) ??
      (await fn(caps as never, "00000000-0000-4000-8000-00000000dead" as never)),
    expect: everyone(hidden),
  },
  {
    module: "inbox",
    fn: "openGroupCount",
    case: "the open question groups, counted up to the cap: HR's alone",
    call: (fn, caps) => fn(caps as never),
    expect: (() => {
      const counted = allow(
        ["count", "more"],
        (result) => (result as { count: number }).count >= 1,
      );
      return { ...everyone(refused), hr: counted, peopleHr: counted };
    })(),
  },
  {
    module: "inbox",
    fn: "inboxCount",
    case: "open groups and waiting suggestions, counted up to the cap: HR's alone",
    call: (fn, caps) => fn(caps as never),
    expect: (() => {
      const counted = allow(
        ["count", "more"],
        (result) => (result as { count: number }).count >= 1,
      );
      return { ...everyone(refused), hr: counted, peopleHr: counted };
    })(),
  },
  {
    module: "inbox",
    fn: "queueCounts",
    case: "the open groups and FAQs to review, each counted up to the cap: HR's alone",
    call: (fn, caps) => fn(caps as never),
    expect: (() => {
      const counted = allow(["faqsToReview", "openGroups"], (result) => {
        const counts = result as Record<string, { count: number; more: boolean }>;
        return counts.openGroups!.count >= 1 && counts.faqsToReview!.more === false;
      });
      return { ...everyone(refused), hr: counted, peopleHr: counted };
    })(),
  },
  {
    module: "inbox",
    fn: "noticesHealth",
    case: "the state of notices: HR's alone; with no check-in yet, delayed",
    call: (fn, caps) => fn(caps as never),
    expect: (() => {
      const health = allow(["deadLetters", "delayed", "gapSeen"], (result) => {
        const state = result as { delayed: boolean; gapSeen: boolean; deadLetters: unknown };
        return (
          state.delayed &&
          !state.gapSeen &&
          JSON.stringify(state.deadLetters) === JSON.stringify({ count: 0, more: false })
        );
      });
      return { ...everyone(refused), hr: health, peopleHr: health };
    })(),
  },
  // The four notice rows depend on their order: the mark row marks the employee's notice, so
  // the mark-all row after it finds that one already done.
  {
    module: "notifications",
    fn: "myNotifications",
    case: "the viewer's own notices: the employee's and the colleague's each see their one",
    call: (fn, caps) => fn(caps as never),
    expect: {
      ...everyone(hidden),
      employee: allow(noticeKeys, (result, world) => sameIds(result, [world.employeeNoticeId])),
      colleague: allow(
        noticeKeys,
        (result, world) =>
          (result as { id: string }[]).length === 1 &&
          (result as { id: string }[])[0]!.id !== world.employeeNoticeId,
      ),
    },
  },
  {
    module: "notifications",
    fn: "unreadCount",
    case: "the viewer's own unread notices: one for the employee, none for anyone else",
    call: (fn, caps) => fn(caps as never),
    expect: {
      ...everyone(allow(["unread"], (result) => (result as { unread: number }).unread === 0)),
      employee: allow(["unread"], (result) => (result as { unread: number }).unread === 1),
      colleague: allow(["unread"], (result) => (result as { unread: number }).unread === 1),
    },
  },
  {
    module: "notifications",
    fn: "markNoticeRead",
    case: "the employee's notice: only the employee may mark it",
    call: (fn, caps, world) => fn(caps as never, world.employeeNoticeId as never),
    expect: {
      ...everyone(hidden),
      employee: allow(
        ["kind", "ref"],
        (result, world) =>
          JSON.stringify(result) ===
          JSON.stringify({
            kind: "request.approved",
            ref: { type: "request", id: world.employeeRequestId },
          }),
      ),
    },
  },
  {
    module: "notifications",
    fn: "markAllNoticesRead",
    case: "the viewer's own notices only: the employee's is marked already",
    call: (fn, caps) => fn(caps as never),
    expect: {
      ...everyone(allow(["marked"], (result) => (result as { marked: number }).marked === 0)),
      colleague: allow(["marked"], (result) => (result as { marked: number }).marked === 1),
    },
  },
  // HR's opening of a person's record, recorded in the access log; nobody else opens one.
  {
    module: "people",
    fn: "openPersonRecord",
    case: "the employee's record, opened and recorded",
    call: (fn, caps, world) => fn(caps as never, world.employeeId as never),
    expect: (() => {
      const opened = allow(["person", "recordingDown"], (result) => {
        const { person, recordingDown } = result as { person: object; recordingDown: unknown };
        return (
          JSON.stringify(Object.keys(person).sort()) === JSON.stringify(full) &&
          recordingDown === false
        );
      });
      return { ...everyone(refused), ...unresolved, hr: opened, peopleHr: opened };
    })(),
  },
  {
    module: "people",
    fn: "openPersonRecord",
    case: "a person with no record",
    call: (fn, caps, world) => fn(caps as never, world.missingPersonId as never),
    expect: { ...everyone(refused), ...unresolved, hr: hidden, peopleHr: hidden },
  },
  // A decision's own reading of the answers: recorded only for a viewer who may read the
  // request, as the decision pages decide; anyone else learns nothing and nothing is recorded.
  {
    module: "approvals",
    fn: "recordDecisionRead",
    case: "a request at the manager step: recorded for its manager and HR, for nobody else",
    call: (fn, caps, world) =>
      fn(caps as never, world.pendingAtManagerId as never, { requestId: "req-matrix" } as never),
    expect: (() => {
      const opening = (value: string) =>
        allow(["opening"], (result) => (result as { opening: unknown }).opening === value);
      return {
        ...everyone(opening("not_visible")),
        teamManager: opening("recorded"),
        hr: opening("recorded"),
        peopleHr: opening("recorded"),
      };
    })(),
  },
  {
    module: "approvals",
    fn: "recordDecisionRead",
    case: "an id that is not a UUID, and a missing one: not visible to anyone",
    call: async (fn, caps) => {
      const malformed = (await fn(
        caps as never,
        "../requests" as never,
        {
          requestId: "req-matrix",
        } as never,
      )) as { opening: string };
      const missing = (await fn(
        caps as never,
        "00000000-0000-4000-8000-00000000dead" as never,
        {
          requestId: "req-matrix",
        } as never,
      )) as { opening: string };
      return malformed.opening === missing.opening ? missing : { opening: "differs" };
    },
    expect: everyone(
      allow(["opening"], (result) => (result as { opening: unknown }).opening === "not_visible"),
    ),
  },
  // HR's opening of a question group's words, recorded with no subject; nobody else reads them.
  {
    module: "questions",
    fn: "openGroupQuestions",
    case: "the world's group of one: its representative alone, recorded, never who asked",
    call: (fn, caps, world) => fn(caps as never, world.questionGroupId as never),
    expect: (() => {
      const opened = allow(
        ["id", "open", "createdOn", "representative", "questions", "more", "few", "wordsHidden"],
        (result, world) => {
          const group = result as {
            id: string;
            representative: unknown;
            questions: unknown;
            more: unknown;
            few: unknown;
            wordsHidden: unknown;
          };
          return (
            group.id === world.questionGroupId &&
            group.representative === "Question nobody has answered yet" &&
            group.questions === null &&
            group.few === true &&
            group.more === false &&
            group.wordsHidden === null
          );
        },
      );
      return { ...everyone(refused), ...unresolved, hr: opened, peopleHr: opened };
    })(),
  },
  {
    module: "questions",
    fn: "openGroupQuestions",
    case: "an id that is not a UUID, and a missing group",
    call: async (fn, caps) =>
      (await fn(caps as never, "../groups" as never)) ??
      (await fn(caps as never, "00000000-0000-4000-8000-00000000dead" as never)),
    expect: { ...everyone(refused), ...unresolved, hr: hidden, peopleHr: hidden },
  },
];

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
