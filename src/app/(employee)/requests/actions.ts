"use server";

import { randomUUID } from "node:crypto";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";

import type { WithdrawResult } from "@/components/forms/types";
import { sameOriginAction } from "@/lib/auth/request-origin";
import { requireEmployeeAccess } from "@/lib/auth/session";
import { RequestChangeRefused, withdrawRequest } from "@/lib/data/access/request-changes";

/*
 * The member withdraws their own pending request. In this order: refuses a post from another
 * site, asks the session for an active member, and only then reads its form, which holds the
 * request's id and the version the page showed, nothing else. The request service checks that
 * the request is theirs, still pending and at that version; a request that isn't theirs is not
 * found, the same as one that doesn't exist. When the request was decided or changed meanwhile,
 * the page is read again, so the member sees where it is now beside the explanation.
 */

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const versionPattern = /^[1-9]\d{0,8}$/;

export async function withdrawRequestAction(
  _previous: unknown,
  form: FormData,
): Promise<WithdrawResult> {
  if (!(await sameOriginAction())) return { kind: "forbidden" };
  const { capabilities } = await requireEmployeeAccess();
  const id = form.get("requestId");
  const version = form.get("version");
  if (typeof id !== "string" || !uuidPattern.test(id)) return { kind: "not_found" };
  if (typeof version !== "string" || !versionPattern.test(version)) return { kind: "changed" };
  try {
    await withdrawRequest(
      capabilities,
      { requestId: id, version: Number(version) },
      { requestId: randomUUID() },
    );
  } catch (error) {
    if (error instanceof RequestChangeRefused) {
      switch (error.code) {
        case "changed":
        case "already_decided":
          revalidatePath(`/requests/${id}`);
          revalidatePath("/requests");
          return { kind: error.code };
        case "not_found":
        case "not_authorized":
          return { kind: "not_found" };
        case "rate_limited":
        case "busy":
          return { kind: error.code };
        default:
          return { kind: "unavailable" };
      }
    }
    console.error(`The withdraw failed: ${error instanceof Error ? error.name : "unknown error"}.`);
    return { kind: "unavailable" };
  }
  revalidatePath("/requests");
  redirect(`/requests/${id}`);
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
