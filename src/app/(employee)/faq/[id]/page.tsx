import type { Metadata } from "next";
import Link from "next/link";
import { notFound, redirect } from "next/navigation";

import { formLinkText } from "@/components/chat/types";
import { FaqView, linkedPolicyIds } from "@/components/faq/faq-view";
import { SuggestChange } from "@/components/faq/suggest-change";
import { ReadUnavailable } from "@/components/ui/read-unavailable";
import { requireEmployeeAccess, type AuthorizedViewer } from "@/lib/auth/session";
import { getFaq } from "@/lib/data/access/faqs";
import { getPublishedPolicy, listPublishedPolicies } from "@/lib/data/access/policies";
import { orUnavailable, unavailable } from "@/lib/data/access/unavailable";

import { suggestChangeAction } from "./actions";

export const metadata: Metadata = { title: "FAQ" };
// Read on every request, so a change HR has just made to an FAQ is the one shown.
export const dynamic = "force-dynamic";

/**
 * One FAQ. An FAQ the viewer may not read, or that does not exist, is not found, so its existence
 * is not told. The id of an FAQ merged into another leads to that one, once: the FAQ it leads to
 * is never itself merged. The form it suggests is shown only when the viewer may use it, as the
 * read decides, and its link is built here. A member who isn't HR may suggest a change to it; HR
 * change FAQs themselves.
 */
/** The FAQ (or null) and, when it is shown here, the published policies it links to. */
async function readFaq(capabilities: AuthorizedViewer["capabilities"], id: string) {
  const faq = await getFaq(capabilities, id);
  if (!faq || faq.redirectedFrom !== null) return { faq, policies: [] };
  const linked = linkedPolicyIds([faq]);
  const published = linked.size > 0 ? await listPublishedPolicies(capabilities) : [];
  const policies = (
    await Promise.all(
      published
        .filter((policy) => linked.has(policy.id))
        .map((policy) => getPublishedPolicy(capabilities, policy.slug)),
    )
  ).filter((policy) => policy !== null);
  return { faq, policies };
}

export default async function FaqEntryPage({ params }: PageProps<"/faq/[id]">) {
  const { capabilities } = await requireEmployeeAccess();
  const { id } = await params;
  // An outage shows as unavailable, never as not found.
  const read = await orUnavailable(readFaq(capabilities, id));
  if (read === unavailable) return <ReadUnavailable title="FAQ" />;
  const { faq, policies } = read;
  if (!faq) notFound();
  if (faq.redirectedFrom !== null) redirect(`/faq/${faq.id}`);

  return (
    <>
      <p>
        <Link href="/faq" prefetch={false}>
          All questions
        </Link>
      </p>
      <FaqView faq={faq} policies={policies} />
      {faq.form ? (
        <p>
          <Link href={`/forms/${faq.form.slug}`} prefetch={false}>
            {formLinkText(faq.form.title)}
          </Link>
        </p>
      ) : null}
      {capabilities.isHr ? null : <SuggestChange faqId={faq.id} action={suggestChangeAction} />}
    </>
  );
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
