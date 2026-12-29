import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import type { Field } from "@/lib/forms/fields";

import { FormFiller } from "./form-filler";
import type { DraftResult } from "./types";

/*
 * The form as the server renders it, before any script runs. A server action reaches a button as a
 * reference the server renderer can post to; the stand-in below behaves like one, keeping its
 * form action when it is bound, as Next.js's references do.
 */

type Action = (previous: DraftResult | null, form: FormData) => Promise<DraftResult>;

function serverReference(id: string): Action {
  const formAction = () => ({
    name: `$ACTION_ID_${id}`,
    action: "",
    encType: "multipart/form-data",
    method: "POST",
  });
  const make = (): Action => {
    const reference: Action = async () => ({ kind: "busy" });
    return Object.assign(reference, { $$FORM_ACTION: formAction, bind: make });
  };
  return make();
}

const fields: Field[] = [
  { key: "reason", label: "Reason", type: "text", required: true, maxLength: 200 },
];

describe("the form before its scripts load", () => {
  it("posts a discard to the server, so the button works without scripts", () => {
    const html = renderToStaticMarkup(
      <FormFiller
        formId="507f1f77bcf86cd799439011"
        slug="leave"
        formVersionId="507f1f77bcf86cd799439012"
        fields={fields}
        values={{}}
        draft={{ version: 3 }}
        action={serverReference("save")}
        discardAction={serverReference("discard")}
      />,
    );
    const discard = html.match(/<button[^>]*>Discard draft<\/button>/)?.[0] ?? "";
    expect(discard).toContain('name="$ACTION_ID_discard"');
    expect(discard).toMatch(/formMethod="POST"/i);
    expect(discard).not.toContain("javascript:");
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
