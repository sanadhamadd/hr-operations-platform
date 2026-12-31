"use client";

import { useActionState, useState } from "react";

import { loginPath, secondFactorPath } from "@/lib/auth/access";

import { suggestWords, type SuggestResult } from "./suggestion-results";

type Action = (previous: SuggestResult | null, form: FormData) => Promise<SuggestResult>;

const faqIdPattern = /^[0-9a-f]{24}$/;

/** Signing in, or a code, in a new tab, returning to this FAQ: its page only from a well-formed id. */
function wayBack(kind: "signed-out" | "second-factor", faqId: string): string {
  const page = faqIdPattern.test(faqId) ? `/faq/${faqId}` : "/faq";
  return kind === "signed-out"
    ? `${loginPath}?${new URLSearchParams({ next: page })}`
    : // Always the challenge: only an HR member's second factor can be out of order (access.ts),
      // whether to confirm or still to set up, and HR never see this form, so the set-up page
      // is never the one wanted here.
      secondFactorPath("challenge", page);
}

/**
 * "Suggest a change" under an FAQ: a reason, and optional wording for the answer. The typed text
 * is held in state, so it stays after a refusal: React resets a form's own fields after every
 * action. Nothing typed goes in the address or the browser's storage. HR members don't see it:
 * they edit FAQs directly.
 */
export function SuggestChange({ faqId, action }: { faqId: string; action: Action }) {
  const [result, run, pending] = useActionState(action, null);
  const [reason, setReason] = useState("");
  const [wording, setWording] = useState("");
  const sent = result?.kind === "sent";
  return (
    <section aria-labelledby="suggest-change">
      <h2 id="suggest-change">Suggest a change</h2>
      {result ? <p role={sent ? "status" : "alert"}>{suggestWords[result.kind]}</p> : null}
      {result?.kind === "signed-out" || result?.kind === "second-factor" ? (
        <p>
          <a href={wayBack(result.kind, faqId)} target="_blank" rel="noopener">
            {result.kind === "signed-out" ? "Sign in" : "Confirm with a code"} (opens a new tab)
          </a>
        </p>
      ) : null}
      {sent ? null : (
        <details>
          <summary>Something wrong or missing in this answer?</summary>
          <form action={run}>
            <input type="hidden" name="faqId" value={faqId} />
            <label htmlFor="suggest-reason">What should change, and why</label>
            <textarea
              id="suggest-reason"
              name="reason"
              required
              maxLength={1000}
              rows={4}
              value={reason}
              onChange={(event) => setReason(event.target.value)}
            />
            <label htmlFor="suggest-wording">Your wording for the answer (optional)</label>
            <textarea
              id="suggest-wording"
              name="wording"
              maxLength={2000}
              rows={6}
              value={wording}
              onChange={(event) => setWording(event.target.value)}
            />
            <p>
              HR sees your name with your suggestion. Don&apos;t include anyone&apos;s personal
              details.
            </p>
            <button type="submit" disabled={pending}>
              Send suggestion
            </button>
          </form>
        </details>
      )}
    </section>
  );
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
