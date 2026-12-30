import type { Metadata } from "next";
import { redirect } from "next/navigation";

import { AuthPage } from "@/components/auth/auth-page";
import { awaitingMessage, EnrolmentForms } from "@/components/auth/enrolment-forms";
import { SignOutButton } from "@/components/auth/sign-out-button";
import { awaitingOperator, enrolGate } from "@/lib/auth/enrolment";
import { getViewer } from "@/lib/auth/session";

import { startEnrolmentAction, verifyEnrolmentAction } from "./actions";

export const metadata: Metadata = { title: "Set up your authenticator" };

const title = "Set up your authenticator";

/**
 * Setting up an authenticator app with an operator's setup code, for an HR member who has none.
 * After a good verify the session is raised and this page renders again: it then says the app is
 * set up and waits on an operator, with no forms, rather than sending the member away.
 */
export default async function EnrolPage() {
  const viewer = await getViewer();
  if (awaitingOperator(viewer)) {
    return (
      <AuthPage title={title} intro="Your part of the setup is done.">
        <p role="status">{awaitingMessage}</p>
        <SignOutButton />
      </AuthPage>
    );
  }
  const gate = enrolGate(viewer);
  if (gate.kind === "redirect") redirect(gate.to);

  return (
    <AuthPage
      title={title}
      intro="HR access needs an authenticator app. Enter the setup code an operator gave you. Keep this page open until you finish: the code works once."
    >
      <EnrolmentForms start={startEnrolmentAction} verify={verifyEnrolmentAction} />
      <SignOutButton />
    </AuthPage>
  );
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
