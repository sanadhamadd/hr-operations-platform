"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";

import { sameOriginAction } from "@/lib/auth/request-origin";
import { requireEmployeeAccess } from "@/lib/auth/session";
import { markAllNoticesRead, markNoticeRead } from "@/lib/data/access/notifications";
import { orUnavailable, unavailable } from "@/lib/data/access/unavailable";
import { noticePage } from "@/lib/notices";

/*
 * Opening a notice, and marking all of them read. Each is a post: it refuses one from another
 * site, asks the session for an active member, and only then reads the form, which carries the
 * notice's id and nothing else that counts. Opening marks the notice read and sends the viewer to
 * the page worked out on the server from the notice's stored kind and what it points to; an
 * address in the form is never read. Someone else's notice, an expired one and a missing one all
 * answer the same way, and nothing is written for them. After a mark, both portals' layouts are
 * read again, so the bell in either header doesn't keep the old count.
 */

const listPage = "/notifications";

export async function openNoticeAction(form: FormData): Promise<void> {
  if (!(await sameOriginAction())) redirect(`${listPage}?error=forbidden`);
  const { capabilities } = await requireEmployeeAccess();
  const id = form.get("id");
  const target = await orUnavailable(markNoticeRead(capabilities, id));
  if (target === unavailable) redirect(`${listPage}?error=unavailable`);
  if (target) revalidatePath("/", "layout");
  const page = target ? noticePage(target) : null;
  redirect(page ?? `${listPage}?gone=1`);
}

export async function markAllNoticesReadAction(): Promise<void> {
  if (!(await sameOriginAction())) redirect(`${listPage}?error=forbidden`);
  const { capabilities } = await requireEmployeeAccess();
  const result = await orUnavailable(markAllNoticesRead(capabilities));
  if (result === unavailable) redirect(`${listPage}?error=unavailable`);
  revalidatePath("/", "layout");
  redirect(listPage);
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
