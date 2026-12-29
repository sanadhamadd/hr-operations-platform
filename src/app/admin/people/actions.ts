"use server";

import { randomUUID } from "node:crypto";

import { revalidatePath } from "next/cache";

import { requireHrAction } from "@/lib/auth/session";
import {
  ChangeRefused,
  changeManager,
  createPerson,
  disable,
  enable,
  freshChanges,
  invite,
  returnPerson,
  setLeave,
  setRole,
  terminate,
  transferRoot,
  updateDetails,
  updateOrganisation,
} from "@/lib/data/access/people-changes";

import {
  expiredCodeResult,
  formPage,
  logAction,
  sameOriginAction,
  toGateResult,
} from "./action-gate";
import { actionFields, readFields, type ActionResult } from "./action-results";

/*
 * The HR people actions. Each one, in this order: refuses a post from another site (statement 1),
 * asks the session for an HR member who manages people, with a recent code for a sensitive change
 * (statement 2), and only then reads its form. The scan in action-scan.test.ts checks the order
 * and that each sensitive change is asked for with no longer a window than it allows.
 */

type Form = Record<string, string | undefined>;
type Invalid = Extract<ActionResult, { kind: "invalid" }>;
type Previous = ActionResult | null;

const objectIdPattern = /^[0-9a-f]{24}$/;
const accountIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const datePattern = /^\d{4}-\d{2}-\d{2}$/;

class FieldError extends Error {
  constructor(
    readonly field: string,
    message: string,
  ) {
    super(message);
  }
}

const isInvalid = (fields: Form | Invalid): fields is Invalid => fields.kind === "invalid";

function recordId(form: Form, field: string): string {
  const value = form[field] ?? "";
  if (!objectIdPattern.test(value)) throw new FieldError(field, "This is not a record id.");
  return value;
}

function optionalRecordId(form: Form, field: string): string | undefined {
  return form[field] === undefined ? undefined : recordId(form, field);
}

function accountId(form: Form, field = "accountId"): string {
  const value = form[field] ?? "";
  if (!accountIdPattern.test(value)) throw new FieldError(field, "This is not an account id.");
  return value;
}

function version(form: Form, field = "version"): number {
  const value = form[field] ?? "";
  const number = Number(value);
  if (!/^\d{1,9}$/.test(value) || !Number.isSafeInteger(number) || number < 1) {
    throw new FieldError(field, "This is not a record version.");
  }
  return number;
}

function date(form: Form, field: string): Date {
  const value = form[field] ?? "";
  const parsed = new Date(`${value}T00:00:00Z`);
  if (!datePattern.test(value) || Number.isNaN(parsed.getTime())) {
    throw new FieldError(field, "Enter a date as YYYY-MM-DD.");
  }
  return parsed;
}

function oneOf<T extends string>(form: Form, field: string, allowed: readonly T[]): T {
  const value = form[field];
  if (!allowed.includes(value as T)) throw new FieldError(field, "This value is not allowed here.");
  return value as T;
}

function text(form: Form, field: string): string {
  return form[field] ?? "";
}

function nameOf(form: Form) {
  const preferred = form.preferredName;
  return {
    given: text(form, "givenName"),
    family: text(form, "familyName"),
    ...(preferred === undefined ? {} : { preferred }),
  };
}

const roles = ["employee", "manager"] as const;

function refusal(error: ChangeRefused, requestId: string): ActionResult {
  switch (error.code) {
    case "not_authorized":
      return { kind: "forbidden" };
    case "invalid_input":
    case "invalid_reference":
      return { kind: "invalid", message: error.message };
    case "conflict":
      return { kind: "conflict", message: error.message };
    case "reports_need_manager":
      return { kind: "needs_reassignment" };
    case "not_found":
    case "busy":
    case "revoke_first":
    case "last_people_manager":
    case "self_change":
    case "root_change":
    case "unavailable":
      return { kind: error.code };
    case "account_pending":
    case "ban_pending":
    case "auth_failed":
      return { kind: error.code, requestId: error.requestId ?? requestId };
    default:
      return { kind: "unavailable" };
  }
}

/**
 * Reads the form with `parse`, then makes the change under a new request id. A named refusal
 * becomes its result; anything else is logged with the action and request id only, and the form
 * is told the change could not be saved.
 */
async function run<T>(
  action: string,
  form: FormData,
  parse: (fields: Form) => T,
  makeChange: (input: T, requestId: string) => Promise<object | void>,
): Promise<ActionResult> {
  const fields = readFields(form, actionFields[action as keyof typeof actionFields]);
  if (isInvalid(fields)) return fields;
  let input: T;
  try {
    input = parse(fields);
  } catch (error) {
    if (error instanceof FieldError) {
      return { kind: "invalid", field: error.field, message: error.message };
    }
    if (error instanceof ChangeRefused) return refusal(error, "");
    throw error;
  }
  const requestId = randomUUID();
  try {
    const done = (await makeChange(input, requestId)) ?? {};
    revalidatePath("/admin/people", "layout");
    const { version: newVersion, personId } = done as { version?: number; personId?: string };
    return { kind: "ok", requestId, version: newVersion, personId };
  } catch (error) {
    if (error instanceof ChangeRefused) {
      logAction(action, error.code, error.requestId ?? requestId);
      return refusal(error, requestId);
    }
    const expired = expiredCodeResult(error);
    if (expired) return refused(action, expired);
    logAction(action, "failed", requestId);
    return { kind: "unavailable" };
  }
}

async function refused(action: string, gate: Promise<ActionResult>): Promise<ActionResult> {
  const result = await gate;
  logAction(action, result.kind);
  return result;
}

const crossSite = (action: string): ActionResult => {
  logAction(action, "cross-site");
  return { kind: "forbidden" };
};

const selfChange = (): ChangeRefused =>
  new ChangeRefused("self_change", "You cannot change your own account or record here.");

export async function createPersonAction(_previous: Previous, form: FormData) {
  if (!(await sameOriginAction())) return crossSite("createPerson");
  const gate = await requireHrAction({ returnTo: "/admin/people" });
  if (gate.response) {
    return refused("createPerson", toGateResult(gate.response, "/admin/people"));
  }
  return run(
    "createPerson",
    form,
    (fields) => ({
      employeeNumber: text(fields, "employeeNumber"),
      workEmail: text(fields, "workEmail"),
      name: nameOf(fields),
      jobTitle: text(fields, "jobTitle"),
      departmentId: recordId(fields, "departmentId"),
      locationId: recordId(fields, "locationId"),
      startDate: date(fields, "startDate"),
      managerId: recordId(fields, "managerId"),
      employmentStatus: oneOf(fields, "employmentStatus", ["active", "on_leave"] as const),
    }),
    (input, requestId) => createPerson(gate.capabilities, input, { requestId }),
  );
}

export async function updateDetailsAction(_previous: Previous, form: FormData) {
  if (!(await sameOriginAction())) return crossSite("updateDetails");
  const gate = await requireHrAction({ returnTo: formPage(form) });
  if (gate.response) return refused("updateDetails", toGateResult(gate.response, formPage(form)));
  return run(
    "updateDetails",
    form,
    (fields) => ({
      id: recordId(fields, "id"),
      version: version(fields),
      details: { name: nameOf(fields), jobTitle: text(fields, "jobTitle") },
    }),
    (input, requestId) =>
      updateDetails(gate.capabilities, input.id, input.version, input.details, { requestId }),
  );
}

export async function updateOrganisationAction(_previous: Previous, form: FormData) {
  if (!(await sameOriginAction())) return crossSite("updateOrganisation");
  const gate = await requireHrAction({ returnTo: formPage(form) });
  if (gate.response) {
    return refused("updateOrganisation", toGateResult(gate.response, formPage(form)));
  }
  return run(
    "updateOrganisation",
    form,
    (fields) => ({
      id: recordId(fields, "id"),
      version: version(fields),
      organisation: {
        departmentId: recordId(fields, "departmentId"),
        locationId: recordId(fields, "locationId"),
        startDate: date(fields, "startDate"),
      },
    }),
    (input, requestId) =>
      updateOrganisation(gate.capabilities, input.id, input.version, input.organisation, {
        requestId,
      }),
  );
}

export async function setLeaveAction(_previous: Previous, form: FormData) {
  if (!(await sameOriginAction())) return crossSite("setLeave");
  const gate = await requireHrAction({ returnTo: formPage(form) });
  if (gate.response) return refused("setLeave", toGateResult(gate.response, formPage(form)));
  return run(
    "setLeave",
    form,
    (fields) => ({
      id: recordId(fields, "id"),
      version: version(fields),
      onLeave: oneOf(fields, "leave", ["start", "end"] as const) === "start",
    }),
    (input, requestId) =>
      setLeave(gate.capabilities, input.id, input.version, input.onLeave, { requestId }),
  );
}

export async function changeManagerAction(_previous: Previous, form: FormData) {
  if (!(await sameOriginAction())) return crossSite("changeManager");
  const gate = await requireHrAction({
    freshWithin: freshChanges.changeManager,
    returnTo: formPage(form),
  });
  if (gate.response) return refused("changeManager", toGateResult(gate.response, formPage(form)));
  return run(
    "changeManager",
    form,
    (fields) => ({
      id: recordId(fields, "id"),
      version: version(fields),
      managerId: recordId(fields, "managerId"),
    }),
    (input, requestId) =>
      changeManager(gate.proof!, gate.capabilities, input.id, input.version, input.managerId, {
        requestId,
      }),
  );
}

export async function terminateAction(_previous: Previous, form: FormData) {
  if (!(await sameOriginAction())) return crossSite("terminate");
  const gate = await requireHrAction({
    freshWithin: freshChanges.terminate,
    returnTo: formPage(form),
  });
  if (gate.response) return refused("terminate", toGateResult(gate.response, formPage(form)));
  return run(
    "terminate",
    form,
    (fields) => {
      const id = recordId(fields, "id");
      if (id === gate.capabilities.personId) throw selfChange();
      return {
        id,
        version: version(fields),
        leftOn: date(fields, "leftOn"),
        reassignTo: optionalRecordId(fields, "reassignTo"),
      };
    },
    (input, requestId) =>
      terminate(
        gate.proof!,
        gate.capabilities,
        input.id,
        input.version,
        { leftOn: input.leftOn, reassignTo: input.reassignTo },
        { requestId },
      ),
  );
}

export async function returnPersonAction(_previous: Previous, form: FormData) {
  if (!(await sameOriginAction())) return crossSite("returnPerson");
  const gate = await requireHrAction({
    freshWithin: freshChanges.returnPerson,
    returnTo: formPage(form),
  });
  if (gate.response) return refused("returnPerson", toGateResult(gate.response, formPage(form)));
  return run(
    "returnPerson",
    form,
    (fields) => ({
      id: recordId(fields, "id"),
      version: version(fields),
      status: oneOf(fields, "status", ["active", "on_leave"] as const),
      managerId: recordId(fields, "managerId"),
    }),
    (input, requestId) =>
      returnPerson(
        gate.proof!,
        gate.capabilities,
        input.id,
        input.version,
        { status: input.status, managerId: input.managerId },
        { requestId },
      ),
  );
}

export async function transferRootAction(_previous: Previous, form: FormData) {
  if (!(await sameOriginAction())) return crossSite("transferRoot");
  const gate = await requireHrAction({
    freshWithin: freshChanges.transferRoot,
    returnTo: formPage(form),
  });
  if (gate.response) return refused("transferRoot", toGateResult(gate.response, formPage(form)));
  return run(
    "transferRoot",
    form,
    (fields) => ({
      id: recordId(fields, "id"),
      versions: { newRoot: version(fields), currentRoot: version(fields, "rootVersion") },
    }),
    (input) => transferRoot(gate.proof!, gate.capabilities, input.id, input.versions),
  );
}

export async function setRoleAction(_previous: Previous, form: FormData) {
  if (!(await sameOriginAction())) return crossSite("setRole");
  const gate = await requireHrAction({
    freshWithin: freshChanges.setRole,
    returnTo: formPage(form),
  });
  if (gate.response) return refused("setRole", toGateResult(gate.response, formPage(form)));
  return run(
    "setRole",
    form,
    (fields) => {
      const account = accountId(fields);
      if (account === gate.viewer.userId) throw selfChange();
      return {
        account,
        version: version(fields),
        role: oneOf(fields, "role", roles),
        reassignTo: optionalRecordId(fields, "reassignTo"),
      };
    },
    (input) =>
      setRole(gate.proof!, gate.capabilities, input.account, input.version, input.role, {
        reassignTo: input.reassignTo,
      }),
  );
}

export async function inviteAction(_previous: Previous, form: FormData) {
  if (!(await sameOriginAction())) return crossSite("invite");
  const gate = await requireHrAction({
    freshWithin: freshChanges.invite,
    returnTo: formPage(form),
  });
  if (gate.response) return refused("invite", toGateResult(gate.response, formPage(form)));
  return run(
    "invite",
    form,
    (fields) => ({ id: recordId(fields, "id"), role: oneOf(fields, "role", roles) }),
    async (input, requestId) => {
      await invite(gate.proof!, gate.capabilities, input.id, input.role, { requestId });
    },
  );
}

export async function disableAction(_previous: Previous, form: FormData) {
  if (!(await sameOriginAction())) return crossSite("disable");
  const gate = await requireHrAction({
    freshWithin: freshChanges.disable,
    returnTo: formPage(form),
  });
  if (gate.response) return refused("disable", toGateResult(gate.response, formPage(form)));
  return run(
    "disable",
    form,
    (fields) => {
      const account = accountId(fields);
      if (account === gate.viewer.userId) throw selfChange();
      return {
        account,
        version: version(fields),
        reassignTo: optionalRecordId(fields, "reassignTo"),
      };
    },
    (input, requestId) =>
      disable(
        gate.proof!,
        gate.capabilities,
        input.account,
        input.version,
        { reassignTo: input.reassignTo },
        { requestId },
      ),
  );
}

export async function enableAction(_previous: Previous, form: FormData) {
  if (!(await sameOriginAction())) return crossSite("enable");
  const gate = await requireHrAction({
    freshWithin: freshChanges.enable,
    returnTo: formPage(form),
  });
  if (gate.response) return refused("enable", toGateResult(gate.response, formPage(form)));
  return run(
    "enable",
    form,
    (fields) => ({ account: accountId(fields), version: version(fields) }),
    (input, requestId) =>
      enable(gate.proof!, gate.capabilities, input.account, input.version, { requestId }),
  );
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
