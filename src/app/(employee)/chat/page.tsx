import type { Metadata } from "next";

import { AskBox } from "@/components/chat/ask-box";
import { PageHeader } from "@/components/ui/page-header";
import { requireEmployeeAccess } from "@/lib/auth/session";

import { askAction, markAction, settleAction } from "./actions";

export const metadata: Metadata = { title: "Chat" };

export default async function ChatPage() {
  await requireEmployeeAccess();

  return (
    <>
      <PageHeader
        title="Chat"
        description="Ask a question about HR policies. Answers come from HR's published FAQs; a question they don't answer goes to HR."
      />
      <AskBox ask={askAction} settle={settleAction} mark={markAction} />
    </>
  );
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
