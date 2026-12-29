import Link from "next/link";

import { freshChallengePath } from "@/lib/auth/two-factor";

/*
 * What a request page shows an HR member who may act on it but whose code is older than the
 * change allows: a link to enter one and come back, and no form. A note or reason typed and then
 * sent away for a code would be lost, and it is never put in the address or the browser's storage
 * to keep it.
 */
export function FreshCodeNotice({ page }: { page: string }) {
  return (
    <section aria-labelledby="code">
      <h2 id="code">Enter a code to act on this request</h2>
      <p>
        HR&apos;s decisions need a code from the last five minutes. Enter one first, then write your
        note or reason here: what you type isn&apos;t kept if you&apos;re sent for a code
        afterwards.
      </p>
      <p>
        <Link href={freshChallengePath(page)} prefetch={false}>
          Enter a code
        </Link>
      </p>
    </section>
  );
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
