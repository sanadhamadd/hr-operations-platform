import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";

import { FaqEditor } from "@/components/faq/faq-forms";
import { PageHeader } from "@/components/ui/page-header";
import { ReadUnavailable } from "@/components/ui/read-unavailable";
import { requireHrAccess, sensitiveChangeFreshSeconds } from "@/lib/auth/session";
import { freshChallengePath, freshProof } from "@/lib/auth/two-factor";
import { getFaqForEdit, listFaqsForHr, listLinkableForms } from "@/lib/data/access/faqs";
import { listDepartments } from "@/lib/data/access/org";
import { getPublishedPolicy, listPublishedPolicies } from "@/lib/data/access/policies";
import { questionGroups } from "@/lib/data/access/questions";
import { orUnavailable, unavailable } from "@/lib/data/access/unavailable";

import {
  departmentOptions,
  firstValue,
  formOptions,
  linkedViews,
  sectionOptions,
} from "../../../faq/shared";

export const metadata: Metadata = { title: "Answer with an FAQ" };
export const dynamic = "force-dynamic";

const groupIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

// No audience is ticked: who an FAQ is for is always chosen, never assumed to be everyone.
const empty = {
  question: "",
  answer: "",
  audiences: [],
  phrasings: [],
  linkedSections: [],
  linkedForm: null,
};

/*
 * Answering an open question group with an FAQ: a new one, or a new version of one chosen here.
 * The group's words and size come from the reader the inbox uses, so a group under five shows no
 * count. Saving needs a recent code, so a page opened without one asks for it before any field
 * is shown: what HR types is never put in the address or the browser's storage to keep it.
 *
 * The editor stays in one place whatever the group's state or the code's age, as the request
 * decision forms do, so a reload (after a save, a refusal or a session refresh) never takes away
 * what HR typed or the message about who was told. The editor decides what to show from `group`.
 */
export default async function AnswerGroupPage({
  params,
  searchParams,
}: PageProps<"/admin/questions/[id]/answer">) {
  const { capabilities, assurance } = await requireHrAccess();
  const { id } = await params;
  if (!groupIdPattern.test(id)) notFound();
  const page = `/admin/questions/${id}/answer`;
  const groups = await orUnavailable(questionGroups(capabilities, { id }));
  if (groups === unavailable) return <ReadUnavailable title="Answer with an FAQ" />;
  const group = groups[0];
  if (!group) notFound();
  const open = group.state === "open";
  const fresh = freshProof(assurance, sensitiveChangeFreshSeconds);
  const asked = !open
    ? "This question group is resolved."
    : group.count === null
      ? "Fewer than five people asked."
      : `${group.count} people asked.`;

  const chosenId = firstValue((await searchParams).faq);
  const loaded = await orUnavailable(
    Promise.all([
      listDepartments(capabilities),
      listPublishedPolicies(capabilities),
      listLinkableForms(capabilities),
      listFaqsForHr(capabilities),
      chosenId ? getFaqForEdit(capabilities, chosenId) : Promise.resolve(null),
    ]).then(async ([departmentRows, policies, linkable, faqs, chosen]) => ({
      departmentRows,
      policies,
      linkable,
      faqs,
      chosen,
      published: await Promise.all(
        policies.map((policy) => getPublishedPolicy(capabilities, policy.slug)),
      ),
    })),
  );
  if (loaded === unavailable) return <ReadUnavailable title="Answer with an FAQ" />;
  const { departmentRows, policies, linkable, faqs, chosen, published } = loaded;
  const departments = departmentOptions(departmentRows);
  const sections = sectionOptions(policies, published);
  const existing = chosen && chosen.status !== "merged" ? chosen : null;
  const choosable = faqs.filter((faq) => faq.status !== "merged");
  // The window is the session's: freshGroupAnswer is this value, and only the FAQ actions may
  // load the FAQ changes.
  const binding = { id, open, fresh, codeLink: freshChallengePath(page) };
  const editorLists = { departments, sections, forms: formOptions(linkable) };

  return (
    <>
      <PageHeader
        title="Answer with an FAQ"
        description={
          open
            ? `${asked} Saving the FAQ resolves the group and tells the people who asked and can open it.`
            : asked
        }
      />
      {group.representative ? (
        <blockquote>
          <p>{group.representative}</p>
        </blockquote>
      ) : (
        <p>The words of this question are no longer kept.</p>
      )}
      {open ? null : (
        <p>
          <Link href="/admin/inbox" prefetch={false}>
            Back to the inbox
          </Link>
        </p>
      )}
      {open && fresh ? (
        <form method="get" aria-labelledby="which">
          <h2 id="which">Which FAQ answers it</h2>
          <p>Choose before you write: changing it opens the form again, empty or with that FAQ.</p>
          <label htmlFor="faq-choice">FAQ</label>
          <select id="faq-choice" name="faq" defaultValue={existing?.id ?? ""}>
            <option value="">A new FAQ</option>
            {choosable.map((faq) => (
              <option key={faq.id} value={faq.id}>
                {faq.question}
              </option>
            ))}
          </select>{" "}
          <button type="submit">Open</button>
        </form>
      ) : null}
      {open && fresh && chosenId && !existing ? (
        <p>That FAQ can&apos;t be changed here, so the form is for a new FAQ.</p>
      ) : null}
      {existing ? (
        // Keyed by the FAQ alone: a save raises its version, and the editor must stay mounted
        // through the reload that follows.
        <FaqEditor
          key={existing.id}
          group={binding}
          id={existing.id}
          version={existing.version}
          initial={{
            question: existing.question,
            answer: existing.answer,
            audiences: existing.audiences,
            phrasings: existing.phrasings.map((phrasing) => phrasing.text),
            linkedSections: linkedViews(existing.linkedSections, sections),
            linkedForm: existing.linkedForm,
          }}
          {...editorLists}
        />
      ) : (
        <FaqEditor key="new" group={binding} initial={empty} {...editorLists} />
      )}
    </>
  );
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
