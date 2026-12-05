import "server-only";

import { assertFreshProof, type FreshProof } from "@/lib/auth/session";

import { assertCapabilities, DataUnavailable, type Capabilities } from "../internal/policy";
import {
  peopleService,
  PeopleServiceError,
  type EmploymentStatus,
  type StatusChange,
} from "../internal/privileged/people-service";
import { actingUserFor } from "./acting-user";

/*
 * The changes HR makes to people and memberships, one function per kind. Each checks the viewer's
 * capabilities, then (for a sensitive change) the fresh proof with its own window, then that the
 * viewer manages people, and makes exactly one people-service call with the options its kind
 * fixes. No function takes a status, a from or a to from its caller, so a form made for one kind
 * of change can never make another. The service checks the actor again in its transaction.
 */

/**
 * How recent the code behind a sensitive change must be, in seconds. Making someone the root, and
 * enabling an account (which may be an hr one), ask for a code from the last minute; the rest from
 * the last five. The action scan reads this table to check each action asks for no less.
 */
export const freshChanges = Object.freeze({
  changeManager: 300,
  terminate: 300,
  returnPerson: 300,
  transferRoot: 60,
  setRole: 300,
  invite: 300,
  disable: 300,
  enable: 60,
});

/** The changes that need no recent code: they touch no one's access, role or permissions. */
export const plainChanges = Object.freeze([
  "createPerson",
  "updateDetails",
  "updateOrganisation",
  "setLeave",
] as const);

export type ChangeRefusalCode = PeopleServiceError["code"] | "unavailable";

/** A change the service or the data layer refused; the action maps the code to its message. */
export class ChangeRefused extends Error {
  constructor(
    readonly code: ChangeRefusalCode,
    message: string,
    readonly requestId?: string,
  ) {
    super(message);
    this.name = "ChangeRefused";
  }
}

export type ChangeOptions = { requestId: string };

/** Runs the one service call, giving its named refusals the access layer's own error. */
async function change<T>(call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (error) {
    if (error instanceof PeopleServiceError) {
      throw new ChangeRefused(error.code, error.message, error.requestId);
    }
    if (error instanceof DataUnavailable) {
      throw new ChangeRefused("unavailable", "The records could not be reached.");
    }
    throw error;
  }
}

/** The acting user, once the viewer is known to manage people. */
function actorFor(caps: Capabilities) {
  assertCapabilities(caps);
  if (!caps.managesPeople) {
    throw new ChangeRefused("not_authorized", "Only HR members who manage people may change them.");
  }
  return actingUserFor(caps);
}

function freshActorFor(proof: FreshProof, caps: Capabilities, kind: keyof typeof freshChanges) {
  assertCapabilities(caps);
  assertFreshProof(proof, caps, freshChanges[kind]);
  return actorFor(caps);
}

const leaveStart: StatusChange = { from: ["active"], to: ["on_leave"] };
const leaveEnd: StatusChange = { from: ["on_leave"], to: ["active"] };

export type PersonName = { given: string; family: string; preferred?: string };

export type NewPerson = {
  employeeNumber: string;
  workEmail: string;
  name: PersonName;
  jobTitle: string;
  departmentId: string;
  locationId: string;
  startDate: Date;
  managerId: string;
  employmentStatus: "active" | "on_leave";
};

export function createPerson(caps: Capabilities, input: NewPerson, { requestId }: ChangeOptions) {
  const user = actorFor(caps);
  return change(() => peopleService().createPerson(user, input, { requestId }));
}

export function updateDetails(
  caps: Capabilities,
  personId: string,
  version: number,
  details: { name: PersonName; jobTitle: string },
  { requestId }: ChangeOptions,
) {
  const user = actorFor(caps);
  const changes = { name: details.name, jobTitle: details.jobTitle };
  return change(() =>
    peopleService().updatePerson(user, personId, version, changes, { requestId }),
  );
}

export function updateOrganisation(
  caps: Capabilities,
  personId: string,
  version: number,
  organisation: { departmentId: string; locationId: string; startDate: Date },
  { requestId }: ChangeOptions,
) {
  const user = actorFor(caps);
  const changes = {
    departmentId: organisation.departmentId,
    locationId: organisation.locationId,
    startDate: organisation.startDate,
  };
  return change(() =>
    peopleService().updatePerson(user, personId, version, changes, { requestId }),
  );
}

/** Puts an active person on leave, or brings a person on leave back; nothing else. */
export function setLeave(
  caps: Capabilities,
  personId: string,
  version: number,
  onLeave: boolean,
  { requestId }: ChangeOptions,
) {
  const user = actorFor(caps);
  const employmentStatus: EmploymentStatus = onLeave ? "on_leave" : "active";
  const statusChange = onLeave ? leaveStart : leaveEnd;
  return change(() =>
    peopleService().updatePerson(
      user,
      personId,
      version,
      { employmentStatus },
      { requestId, statusChange },
    ),
  );
}

export function changeManager(
  proof: FreshProof,
  caps: Capabilities,
  personId: string,
  version: number,
  managerId: string,
  { requestId }: ChangeOptions,
) {
  const user = freshActorFor(proof, caps, "changeManager");
  return change(() =>
    peopleService().updatePerson(user, personId, version, { managerId }, { requestId }),
  );
}

export function terminate(
  proof: FreshProof,
  caps: Capabilities,
  personId: string,
  version: number,
  { leftOn, reassignTo }: { leftOn: Date; reassignTo?: string },
  { requestId }: ChangeOptions,
) {
  const user = freshActorFor(proof, caps, "terminate");
  return change(() =>
    peopleService().terminate(user, personId, version, { leftOn, reassignTo, requestId }),
  );
}

/** Brings a leaver back, active or on leave, under a current manager; nothing else. */
export function returnPerson(
  proof: FreshProof,
  caps: Capabilities,
  personId: string,
  version: number,
  { status, managerId }: { status: "active" | "on_leave"; managerId: string },
  { requestId }: ChangeOptions,
) {
  const user = freshActorFor(proof, caps, "returnPerson");
  if (status !== "active" && status !== "on_leave") {
    throw new ChangeRefused("invalid_input", "A returning person is active or on leave.");
  }
  const statusChange: StatusChange = { from: ["terminated"], to: [status] };
  return change(() =>
    peopleService().updatePerson(
      user,
      personId,
      version,
      { employmentStatus: status, leftOn: null, managerId },
      { requestId, statusChange },
    ),
  );
}

export function transferRoot(
  proof: FreshProof,
  caps: Capabilities,
  toPersonId: string,
  versions: { currentRoot: number; newRoot: number },
) {
  const user = freshActorFor(proof, caps, "transferRoot");
  return change(() => peopleService().transferRoot(user, toPersonId, versions));
}

/** Sets a membership's role to employee or manager; hr is given from the command line only. */
export function setRole(
  proof: FreshProof,
  caps: Capabilities,
  accountId: string,
  version: number,
  role: "employee" | "manager",
  { reassignTo }: { reassignTo?: string } = {},
) {
  const user = freshActorFor(proof, caps, "setRole");
  if (role !== "employee" && role !== "manager") {
    throw new ChangeRefused("not_authorized", "The hr role is given from the command line only.");
  }
  return change(() => peopleService().setRole(user, accountId, version, role, { reassignTo }));
}

export function invite(
  proof: FreshProof,
  caps: Capabilities,
  personId: string,
  role: "employee" | "manager",
  { requestId }: ChangeOptions,
) {
  const user = freshActorFor(proof, caps, "invite");
  if (role !== "employee" && role !== "manager") {
    throw new ChangeRefused("not_authorized", "The hr role is given from the command line only.");
  }
  return change(() => peopleService().invite(user, personId, role, { requestId }));
}

export function disable(
  proof: FreshProof,
  caps: Capabilities,
  accountId: string,
  version: number,
  { reassignTo }: { reassignTo?: string },
  { requestId }: ChangeOptions,
) {
  const user = freshActorFor(proof, caps, "disable");
  return change(() => peopleService().disable(user, accountId, version, { reassignTo, requestId }));
}

export function enable(
  proof: FreshProof,
  caps: Capabilities,
  accountId: string,
  version: number,
  { requestId }: ChangeOptions,
) {
  const user = freshActorFor(proof, caps, "enable");
  return change(() => peopleService().enable(user, accountId, version, { requestId }));
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
