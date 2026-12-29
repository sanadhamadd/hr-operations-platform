import { NextResponse } from "next/server";

import { freshChallengePath } from "./two-factor";

/*
 * What a sensitive change answers when its code is too old: the same refusal whether
 * requireHrAction found it too old or the code ran out between that check and the data layer's.
 */

/** The refusal for a code too old for the change: 403 { error: "reauthenticate", to }. */
export function freshCodeNeeded(returnTo: string): NextResponse {
  return NextResponse.json(
    { error: "reauthenticate", to: freshChallengePath(returnTo) },
    { status: 403, headers: { "Cache-Control": "private, no-store" } },
  );
}

/**
 * A fresh proof that was recent enough when requireHrAction checked it but no longer is: the code
 * ran out between the two checks. The change is refused as before; the action asks for a new code
 * for the page in `returnTo`, as requireHrAction does for a code already too old.
 */
export class FreshProofExpired extends TypeError {
  constructor(readonly returnTo: string) {
    super("The fresh proof is older than this change allows.");
    this.name = "FreshProofExpired";
  }
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
