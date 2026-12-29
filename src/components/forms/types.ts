import type { Answers } from "@/lib/forms/fields";
import type { ProblemCode } from "@/lib/forms/validate";

/**
 * The draft as the page last saw it: its version is posted back with the next save or discard.
 * The submit key stays on the server: the action reads it from the draft when it submits.
 */
export type DraftState = { version: number };

/**
 * What a draft action answers. After a save the page keeps the new version, even when the submit
 * that followed was refused, so the next save isn't a conflict. Once the post has been read,
 * `values` holds the answers as the member posted them, their own words, so the form shows them
 * again: React resets a form after its action, and the page's saved answers are a load behind.
 * When the records can't be reached partway through a write, its result is unknown: unavailable
 * means the answers may not have been saved, and unconfirmed means they were saved but the submit
 * that followed may or may not have gone through.
 */
export type DraftResult =
  | { kind: "saved"; draft: DraftState; halfRanges: string[]; values: Answers }
  | {
      kind: "invalid";
      problems: Record<string, ProblemCode>;
      draft?: DraftState;
      halfRanges?: string[];
      values?: Answers;
    }
  | {
      kind:
        | "conflict"
        | "form_changed"
        | "not_found"
        | "rate_limited"
        | "busy"
        | "unavailable"
        | "unconfirmed"
        | "forbidden";
      draft?: DraftState;
      values?: Answers;
    };

/**
 * What withdrawing a request answers when it doesn't go through; success opens the request again.
 * changed and already_decided come with a fresh page, which shows where the request is now.
 */
export type WithdrawResult = {
  kind:
    | "changed"
    | "already_decided"
    | "not_found"
    | "rate_limited"
    | "busy"
    | "unavailable"
    | "forbidden";
};

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
