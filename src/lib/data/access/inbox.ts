import "server-only";

import { getDatabase } from "../internal/client";
import { collections } from "../internal/collections";
import { assertCapabilities, readAccessData, type Capabilities } from "../internal/policy";
import { ReadRefused } from "./people";
import { readTimeLimitMs } from "./read-limits";

/*
 * The admin header's inbox count: how many question groups are open, counted up to a cap so the
 * read stays small however many there are. HR only. It reads ids alone, through the groups' state
 * index, and nothing about any question or asker. Waiting FAQ suggestions join this count later.
 */

/** Past this many, the header says "or more". */
export const inboxCountCap = 10;

export async function openGroupCount(
  caps: Capabilities,
): Promise<{ count: number; more: boolean }> {
  assertCapabilities(caps);
  if (!caps.isHr) throw new ReadRefused("Only HR may read the inbox count.");
  const rows = await readAccessData(() =>
    getDatabase()
      .collection(collections.questionGroups)
      .find(
        { state: "open" },
        {
          projection: { _id: 1 },
          // The state index; one past the cap tells "or more" apart from exactly the cap.
          hint: "state_updatedOn",
          limit: inboxCountCap + 1,
          maxTimeMS: readTimeLimitMs,
        },
      )
      .toArray(),
  );
  return { count: Math.min(rows.length, inboxCountCap), more: rows.length > inboxCountCap };
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
