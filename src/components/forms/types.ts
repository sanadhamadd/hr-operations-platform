import type { ProblemCode } from "@/lib/forms/validate";

/**
 * The draft as the page last saw it: its version is posted back with the next save or discard.
 * The submit key stays on the server: the action reads it from the draft when it submits.
 */
export type DraftState = { version: number };

/**
 * What a draft action answers. After a save the page keeps the new version and submit key, even
 * when the submit that followed was refused, so the next save isn't a conflict.
 */
export type DraftResult =
  | { kind: "saved"; draft: DraftState; halfRanges: string[] }
  | {
      kind: "invalid";
      problems: Record<string, ProblemCode>;
      draft?: DraftState;
      halfRanges?: string[];
    }
  | {
      kind:
        | "conflict"
        | "form_changed"
        | "not_found"
        | "rate_limited"
        | "busy"
        | "unavailable"
        | "forbidden";
      draft?: DraftState;
    };

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
