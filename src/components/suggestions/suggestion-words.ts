/*
 * The words HR reads about one FAQ suggestion, on its page and in the forms that decide it, so a
 * stale page says the same thing wherever it is found.
 */

/** A suggestion that no longer waits, by why. */
export const staleSuggestionWords = {
  decided: "Another HR member already decided this suggestion.",
  withdrawn: "The employee withdrew this suggestion.",
  // The words may still show until they're deleted, so this never says they are gone.
  expired: "This suggestion is past its 90 days, so it can't be decided any more.",
} as const;

/** An HR member who suggested the change as an employee can't decide it. */
export const selfSuggestionWords = "You can't decide your own suggestion.";

/**
 * A decision refused while access recording is down: nothing is decided, and what HR typed
 * stays.
 */
export const answersHiddenWords =
  "The words are hidden because access recording is down, so this suggestion can't be decided until recording is back. What you typed stays here.";

/** The page opened while the words can't be opened on the record: withheld, and nothing decided. */
export const wordsHiddenNotice =
  "The employee's words are hidden because opening them couldn't be recorded in the access log. Tell whoever runs the platform. This suggestion can't be decided until recording is back.";

/** The FAQ the suggestion was about was merged; it now shows against the surviving one. */
export const mergedNotice =
  "This FAQ was merged into another; the suggestion now shows against it.";

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
