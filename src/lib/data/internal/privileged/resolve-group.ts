import type { Filter } from "mongodb";

import type { Handle, StoredDocument } from "./transaction";

/*
 * Resolving an open question group, in one place for every service that resolves one (closing it
 * without an FAQ, and answering it with one), so they can't drift. It runs inside the
 * caller's transaction: the update is conditional on the group still being open, so of two HR
 * members resolving one group only one succeeds, and an ask joining the group in a concurrent
 * transaction writes the same group document, so one of the two is retried on a fresh snapshot.
 * The group's open key goes with it, so a later ask in the same words starts a new group.
 */

/** What resolving a group needs from a transaction, and all it needs. */
export type GroupResolveTx = {
  questionGroups: Pick<Handle, "findOne" | "updateOne">;
  openKeys: { deleteOne(filter: Filter<StoredDocument>): Promise<{ deletedCount: number }> };
};

export const groupIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Why a group could not be resolved; each caller refuses with its own error. */
export type GroupRefusal = {
  refused: "invalid_input" | "not_found" | "conflict";
  message: string;
};

/**
 * Resolves open group `groupId` as `by` at `at`, and removes its open key. Returns the count it
 * had, or why it could not: a malformed id, a missing group, or one already resolved.
 */
export async function resolveOpenGroup(
  tx: GroupResolveTx,
  groupId: unknown,
  by: string,
  at: Date,
): Promise<{ count: number } | GroupRefusal> {
  if (typeof groupId !== "string" || !groupIdPattern.test(groupId)) {
    return { refused: "invalid_input", message: "The group id is not a valid id." };
  }
  const group = await tx.questionGroups.findOne(
    { _id: groupId },
    { projection: { state: 1, count: 1 } },
  );
  if (!group) return { refused: "not_found", message: "No such question group." };
  const { matchedCount } = await tx.questionGroups.updateOne(
    { _id: groupId, state: "open" },
    { $set: { state: "resolved", resolvedAt: at, resolvedBy: by } },
  );
  if (matchedCount === 0) {
    return { refused: "conflict", message: "This group is already resolved." };
  }
  await tx.openKeys.deleteOne({ groupId });
  return { count: Number(group.count) };
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
