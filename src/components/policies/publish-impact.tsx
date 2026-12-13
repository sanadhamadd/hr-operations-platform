import Link from "next/link";

import type { FlaggedByPublish } from "@/lib/data/access/faqs";

/*
 * What publishing the saved draft does to the FAQs: each FAQ linked to a section the draft changes
 * or removes is marked for review. The list comes from the same check the publish runs.
 */

export function PublishImpact({
  faqs,
  headings,
}: {
  faqs: readonly FlaggedByPublish[];
  /** The published headings by section id, to name the sections that changed. */
  headings: ReadonlyMap<string, string>;
}) {
  if (faqs.length === 0) {
    return <p>No FAQ will be marked for review: no linked section changes.</p>;
  }
  return (
    <div>
      <p>
        Publishing marks {faqs.length === 1 ? "this FAQ" : `these ${faqs.length} FAQs`} for review,
        because a section it links to changes or goes:
      </p>
      <ul>
        {faqs.map((faq) => (
          <li key={faq.id}>
            <Link href={`/admin/faq/${faq.id}`} prefetch={false}>
              {faq.question}
            </Link>{" "}
            (
            {faq.staleSections
              .map((link) => headings.get(link.sectionId) ?? "a section")
              .join(", ")}
            )
          </li>
        ))}
      </ul>
    </div>
  );
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
