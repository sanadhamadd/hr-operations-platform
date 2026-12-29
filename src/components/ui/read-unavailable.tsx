import { PageHeader } from "@/components/ui/page-header";

/**
 * What any page shows in place of its content when its records can't be reached, under the page's
 * own title: it says so, and never shows an empty list, an empty form or "not found", which would
 * read as if what the person came for were gone. Pages show it when a read gives `unavailable`.
 */
export function ReadUnavailable({ title }: { title: string }) {
  return (
    <>
      <PageHeader title={title} description="The records can't be reached just now." />
      <p>Not available right now. Try again in a few minutes.</p>
    </>
  );
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
