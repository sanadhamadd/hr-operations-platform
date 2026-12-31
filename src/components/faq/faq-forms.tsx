"use client";

import { useActionState, useEffect, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";

import {
  answerGroupAction,
  confirmFaqAction,
  createFaqAction,
  editFaqAction,
  mergeFaqAction,
  restoreFaqAction,
  splitFaqAction,
  type FaqActionResult,
} from "@/app/admin/faq/actions";

import styles from "./faq.module.css";
import { FaqResult, faqMessages, longFormCodeWords } from "./faq-result";
import {
  inactiveForm,
  linkKey,
  missingSection,
  namedAudiences,
  noForm,
  type LinkedSectionView,
  type FormOption,
  type Option,
  type SectionOption,
} from "./labels";

/*
 * The FAQ forms. Each posts exactly the fields its action reads; the lists (audiences, phrasings,
 * linked sections) are posted as JSON, and their inputs have no names of their own. Inputs are
 * controlled, so a refused change keeps the entries. A saved change replaces the page, which
 * says what happened once.
 */

type Action = (previous: FaqActionResult | null, form: FormData) => Promise<FaqActionResult>;

const faqPage = (id: string) => `/admin/faq/${id}`;

/** Goes to `to` once the action reports success; never for a null result. */
function useDone(result: FaqActionResult | null, to: (result: FaqActionResult) => string) {
  const router = useRouter();
  useEffect(() => {
    if (result?.kind === "ok") router.replace(to(result));
    // `to` is rebuilt each render; the result alone decides when to move.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [result, router]);
}

export type FaqContent = {
  question: string;
  answer: string;
  audiences: readonly string[];
  phrasings: readonly string[];
  linkedSections: readonly LinkedSectionView[];
  /** The id of the form the FAQ suggests, or null. */
  linkedForm: string | null;
};

/**
 * The picker's choices: no form, then the active forms by title. A linked form that is no longer
 * active is kept as a choice, so saving an unrelated change keeps it rather than clearing it.
 */
export function formChoices(forms: readonly FormOption[], linked: string | null): FormOption[] {
  const none = { value: noForm, label: "No form" };
  const kept =
    linked !== null && !forms.some((form) => form.value === linked)
      ? [{ value: linked, label: inactiveForm }]
      : [];
  return [none, ...kept, ...forms];
}

/** The audiences checked, in the order they are offered. */
export function toggled(current: readonly string[], value: string, on: boolean): string[] {
  const rest = current.filter((audience) => audience !== value);
  return on ? [...rest, value] : rest;
}

/** The linked sections with one more, unless it is already linked. */
export function withLink(
  current: readonly LinkedSectionView[],
  option: SectionOption,
): LinkedSectionView[] {
  if (current.some((link) => linkKey(link) === linkKey(option))) return [...current];
  return [...current, option];
}

/** The JSON lists the editor posts. */
export function listFields(
  content: Pick<FaqContent, "audiences" | "phrasings" | "linkedSections">,
) {
  return {
    audiences: JSON.stringify(content.audiences),
    phrasings: JSON.stringify(content.phrasings),
    linkedSections: JSON.stringify(
      content.linkedSections.map(({ policyId, sectionId }) => ({ policyId, sectionId })),
    ),
  };
}

/** Who was told after answering a group, as the action reports it. */
type GroupReach = NonNullable<Extract<FaqActionResult, { kind: "ok" }>["reach"]>;

/** What HR is told after answering a group: never a count of one to four, on either side. */
export function reachWords(reach: GroupReach | undefined): string {
  if (!reach) return "";
  if ("someNotTold" in reach) {
    return reach.someNotTold
      ? "Some of the people who asked can't open this FAQ, so they weren't told."
      : "Everyone who asked and can open this FAQ will be told.";
  }
  const told =
    reach.told === 0
      ? "Nobody who asked can be told now."
      : `${reach.told} people who asked will be told.`;
  return reach.notTold === 0
    ? told
    : `${told} ${reach.notTold} can't open this FAQ, so they weren't told.`;
}

/**
 * Creates an FAQ, or edits one when `id` and `version` are given; an edit also asks why. Every
 * change asks for a recent code, as publishing does, since members read it at once.
 *
 * With `group`, the FAQ answers that question group: saving writes it, resolves the group and
 * tells the askers who can open it, in one step, and the page then says so. The form is long, so
 * a code that runs out is confirmed in a new tab and the entries stay. If the FAQ changed
 * meanwhile, HR may open it in a new tab and then choose to save against its latest version; the
 * form never moves to it by itself. If the group was resolved first, the entries can still be
 * saved as a new FAQ.
 *
 * The page keeps this editor mounted in one place whatever the group's state, as the request
 * decision forms are kept, and says through `group` whether the group is open and the code is
 * recent. Opened on a resolved group it shows nothing, and opened without a recent code it asks
 * for one first, as nothing has been typed. Once open, it keeps its entries through any reload:
 * if the group is resolved or the code runs out meanwhile, it hides its save and says what to do.
 */
export function FaqEditor({
  id,
  version,
  initial,
  departments,
  sections,
  forms,
  group,
}: {
  id?: string;
  version?: number;
  initial: FaqContent;
  departments: readonly Option[];
  sections: readonly SectionOption[];
  /** The active forms HR may link, as id and title, with a short name where titles clash. */
  forms: readonly FormOption[];
  /**
   * The question group this FAQ answers: whether it is still open, whether HR's code is recent
   * enough to answer it, and where to enter a code that returns to this page.
   */
  group?: { id: string; open: boolean; fresh: boolean; codeLink: string };
}) {
  const [answered, answerSubmit, answering] = useActionState(answerGroupAction as Action, null);
  const [created, createSubmit, creating] = useActionState(createFaqAction as Action, null);
  const [edited, editSubmit, saving] = useActionState(editFaqAction as Action, null);
  // After a group was resolved first, HR may save the same entries as a new FAQ instead.
  const [asNew, setAsNew] = useState(false);
  // How the editor was first shown; later reloads change what it says, never what was typed.
  const [opened] = useState(
    group === undefined ? "form" : !group.open ? "resolved" : !group.fresh ? "no-code" : "form",
  );
  const router = useRouter();
  // The version an edit is saved against: the one opened, until HR chooses the latest.
  const [savedAgainst, setSavedAgainst] = useState(version);
  const mode: "group" | "create" | "edit" =
    group !== undefined && !asNew ? "group" : asNew || version === undefined ? "create" : "edit";
  const editing = mode !== "create" && id !== undefined && savedAgainst !== undefined;
  const [result, submit, pending] =
    mode === "group"
      ? [answered, answerSubmit, answering]
      : mode === "create"
        ? [created, createSubmit, creating]
        : [edited, editSubmit, saving];
  const [question, setQuestion] = useState(initial.question);
  const [answer, setAnswer] = useState(initial.answer);
  const [audiences, setAudiences] = useState<string[]>([...initial.audiences]);
  const [phrasings, setPhrasings] = useState<string[]>([...initial.phrasings]);
  const [links, setLinks] = useState<LinkedSectionView[]>([...initial.linkedSections]);
  const [chosen, setChosen] = useState("");
  const [linkedForm, setLinkedForm] = useState(initial.linkedForm ?? noForm);
  const choices = formChoices(forms, initial.linkedForm);
  // A long title is cut off in the closed list, so the chosen form's short name, shown only when
  // its title reads like another's, is said below it too.
  const chosenShortName = choices.find((option) => option.value === linkedForm)?.shortName;
  const [reason, setReason] = useState("");
  const page =
    group !== undefined
      ? `/admin/questions/${group.id}/answer`
      : editing
        ? faqPage(id)
        : "/admin/faq/new";
  // A group's answer stays on its page, which says who was told; other saves open the FAQ.
  useDone(mode === "group" ? null : result, (done) =>
    editing
      ? `${faqPage(id)}?saved=1`
      : done.kind === "ok" && done.faqId
        ? `${faqPage(done.faqId)}?saved=1`
        : "/admin/faq",
  );
  const lists = listFields({ audiences, phrasings, linkedSections: links });
  const audienceOptions = [...namedAudiences, ...departments];

  if (group !== undefined && opened === "resolved") return null;
  if (group !== undefined && opened === "no-code") {
    return (
      <section aria-labelledby="code">
        <h2 id="code">Enter a code to answer this group</h2>
        <p>
          Answering needs a code from the last five minutes. Enter one first, then write the FAQ
          here: if your code runs out while you write, you can confirm a new one in another tab
          without losing what you typed.
        </p>
        <p>
          <Link href={group.codeLink} prefetch={false}>
            Enter a code
          </Link>
        </p>
      </section>
    );
  }
  if (mode === "group" && result?.kind === "ok" && result.faqId) {
    return (
      <section role="status" className={styles.saved} aria-labelledby="answered">
        <h2 id="answered">Answered</h2>
        <p>The FAQ is saved and the question group is resolved.</p>
        {reachWords(result.reach) ? <p>{reachWords(result.reach)}</p> : null}
        <p>
          <Link href={faqPage(result.faqId)} prefetch={false}>
            Open the FAQ
          </Link>
          {" · "}
          <Link href="/admin/inbox" prefetch={false}>
            Back to the inbox
          </Link>
        </p>
      </section>
    );
  }
  const latest = mode === "group" && result?.kind === "conflict" ? result.latestVersion : undefined;
  // While the editor is open: the group resolved by someone else, or the code no longer recent.
  const groupGone = mode === "group" && (result?.kind === "group_resolved" || !group!.open);
  const codeStale = mode === "group" && !groupGone && !group!.fresh;

  return (
    <form
      action={submit}
      className={styles.form}
      data-action={mode === "group" ? "answerGroup" : editing ? "editFaq" : "createFaq"}
    >
      <FaqResult result={result} page={page} longForm={group !== undefined} />
      {groupGone ? (
        <div role={result?.kind === "group_resolved" ? undefined : "alert"}>
          {result?.kind === "group_resolved" ? null : <p>{faqMessages.group_resolved}</p>}
          <p>
            <button type="button" onClick={() => setAsNew(true)}>
              Save it as a new FAQ instead
            </button>
          </p>
        </div>
      ) : null}
      {codeStale ? (
        <div role="alert" className={styles.message}>
          <p>{longFormCodeWords}</p>
          <p>
            <a href={group!.codeLink} target="_blank" rel="noopener">
              Confirm with a code (opens a new tab)
            </a>
          </p>
          <p>
            <button type="button" onClick={() => router.refresh()}>
              I&apos;ve entered a code
            </button>
          </p>
        </div>
      ) : null}
      {editing && mode === "group" && result?.kind === "conflict" ? (
        <div className={styles.message}>
          <p>
            <a href={faqPage(id)} target="_blank" rel="noopener">
              Open the latest version in a new tab
            </a>
          </p>
          {latest !== undefined && latest !== savedAgainst ? (
            <>
              <p>
                Compare it with your entries, then save against it. Saving replaces what changed
                there with what is here.
              </p>
              <p>
                <button type="button" onClick={() => setSavedAgainst(latest)}>
                  Use the latest version
                </button>
              </p>
            </>
          ) : null}
        </div>
      ) : null}
      {editing && version !== undefined && savedAgainst !== version ? (
        <p role="status">Saving against the latest version; your entries are unchanged.</p>
      ) : null}
      {mode === "group" ? <input type="hidden" name="groupId" value={group!.id} /> : null}
      {editing ? (
        <>
          <input type="hidden" name="id" value={id} />
          <input type="hidden" name="version" value={String(savedAgainst)} />
        </>
      ) : null}
      <input type="hidden" name="audiences" value={lists.audiences} />
      <input type="hidden" name="phrasings" value={lists.phrasings} />
      <input type="hidden" name="linkedSections" value={lists.linkedSections} />
      <div className={styles.field}>
        <label htmlFor="faq-question">Question</label>
        <input
          id="faq-question"
          name="question"
          required
          maxLength={300}
          value={question}
          onChange={(event) => setQuestion(event.target.value)}
        />
      </div>
      <div className={styles.field}>
        <label htmlFor="faq-answer">Answer</label>
        <textarea
          id="faq-answer"
          name="answer"
          required
          maxLength={5000}
          value={answer}
          onChange={(event) => setAnswer(event.target.value)}
        />
      </div>
      <fieldset className={styles.choices}>
        <legend>Who reads it (choose at least one)</legend>
        {audienceOptions.map((option) => (
          <label key={option.value}>
            <input
              type="checkbox"
              checked={audiences.includes(option.value)}
              onChange={(event) =>
                setAudiences((current) => toggled(current, option.value, event.target.checked))
              }
            />{" "}
            {option.label}
          </label>
        ))}
      </fieldset>
      <fieldset className={styles.form}>
        <legend>Other ways members ask it</legend>
        <ul className={styles.items}>
          {phrasings.map((phrasing, index) => (
            <li key={index} className={styles.item}>
              <input
                aria-label={`Phrasing ${index + 1}`}
                maxLength={300}
                required
                value={phrasing}
                onChange={(event) =>
                  setPhrasings((current) =>
                    current.map((text, at) => (at === index ? event.target.value : text)),
                  )
                }
              />
              <button
                type="button"
                aria-label={`Remove phrasing ${index + 1}`}
                onClick={() => setPhrasings((current) => current.filter((_, at) => at !== index))}
              >
                Remove
              </button>
            </li>
          ))}
        </ul>
        <p>
          <button
            type="button"
            disabled={phrasings.length >= 50}
            onClick={() => setPhrasings((current) => [...current, ""])}
          >
            Add a phrasing
          </button>
        </p>
      </fieldset>
      <fieldset className={styles.form}>
        <legend>Linked policy sections</legend>
        <ul className={styles.items}>
          {links.map((link, index) => (
            <li key={linkKey(link)} className={styles.item}>
              {link.label === null ? (
                <span className={styles.missing}>{missingSection}</span>
              ) : (
                <span>{link.label}</span>
              )}
              <button
                type="button"
                aria-label={`Remove linked section ${index + 1}`}
                onClick={() =>
                  setLinks((current) => current.filter((other) => linkKey(other) !== linkKey(link)))
                }
              >
                Remove
              </button>
            </li>
          ))}
        </ul>
        {sections.length > 0 ? (
          <div className={styles.item}>
            <label htmlFor="faq-section">Section</label>
            <select
              id="faq-section"
              value={chosen}
              onChange={(event) => setChosen(event.target.value)}
            >
              <option value="">Choose…</option>
              {sections.map((option) => (
                <option key={linkKey(option)} value={linkKey(option)}>
                  {option.label}
                </option>
              ))}
            </select>
            <button
              type="button"
              disabled={!chosen || links.length >= 20}
              onClick={() => {
                const option = sections.find((section) => linkKey(section) === chosen);
                if (option) setLinks((current) => withLink(current, option));
                setChosen("");
              }}
            >
              Link it
            </button>
          </div>
        ) : (
          <p>No policy has been published, so there is nothing to link yet.</p>
        )}
      </fieldset>
      <div className={styles.field}>
        <label htmlFor="faq-form">Form to suggest with the answer</label>
        <select
          id="faq-form"
          name="linkedForm"
          value={linkedForm}
          aria-describedby={chosenShortName ? "faq-form-short-name" : undefined}
          onChange={(event) => setLinkedForm(event.target.value)}
        >
          {choices.map((option) => (
            <option key={option.value} value={option.value}>
              {option.label}
            </option>
          ))}
        </select>
        {chosenShortName ? (
          <p id="faq-form-short-name">Short name of the chosen form: {chosenShortName}</p>
        ) : null}
        <p>Members see the link only if the form is for them.</p>
      </div>
      {editing ? (
        <div className={styles.field}>
          <label htmlFor="faq-reason">Why it changed</label>
          <input
            id="faq-reason"
            name="reason"
            required
            maxLength={500}
            value={reason}
            onChange={(event) => setReason(event.target.value)}
          />
        </div>
      ) : null}
      <p>
        {mode === "group"
          ? "Saving changes what members read at once and tells the people who asked, so it asks for a recent code."
          : "Saving changes what members read at once, so it asks for a recent code."}
      </p>
      <div className={styles.actions}>
        {groupGone || codeStale ? null : (
          <button type="submit" disabled={pending}>
            {pending
              ? "Saving…"
              : mode === "group"
                ? "Save and answer the group"
                : editing
                  ? "Save changes"
                  : "Create FAQ"}
          </button>
        )}
        <Link
          href={group !== undefined ? "/admin/inbox" : editing ? faqPage(id) : "/admin/faq"}
          prefetch={false}
        >
          Cancel
        </Link>
      </div>
    </form>
  );
}

/**
 * Confirms that an FAQ marked for review is still right as it stands. To change it instead,
 * saving an edit ends the mark too.
 */
export function ConfirmReviewForm({ id, version }: { id: string; version: number }) {
  const [result, submit, pending] = useActionState(confirmFaqAction as Action, null);
  const page = faqPage(id);
  useDone(result, () => `${page}?saved=1`);
  return (
    <form action={submit} className={styles.form} data-action="confirmFaq">
      <FaqResult result={result} page={page} />
      <input type="hidden" name="id" value={id} />
      <input type="hidden" name="version" value={String(version)} />
      <div className={styles.actions}>
        <button type="submit" disabled={pending}>
          {pending ? "Confirming…" : "Still right: confirm"}
        </button>
      </div>
    </form>
  );
}

/** Makes the FAQ's next version a copy of version `number`; the history keeps every version. */
export function RestoreForm({
  id,
  version,
  number,
}: {
  id: string;
  version: number;
  number: number;
}) {
  const [result, submit, pending] = useActionState(restoreFaqAction as Action, null);
  const [reason, setReason] = useState("");
  const page = `${faqPage(id)}/history`;
  useDone(result, () => `${page}?restored=1`);
  return (
    <form action={submit} className={styles.form} data-action="restoreFaq">
      <FaqResult result={result} page={page} />
      <input type="hidden" name="id" value={id} />
      <input type="hidden" name="version" value={String(version)} />
      <input type="hidden" name="number" value={String(number)} />
      <div className={styles.field}>
        <label htmlFor={`restore-reason-${number}`}>Why restore version {number}</label>
        <input
          id={`restore-reason-${number}`}
          name="reason"
          required
          maxLength={500}
          value={reason}
          onChange={(event) => setReason(event.target.value)}
        />
      </div>
      <div className={styles.actions}>
        <button type="submit" disabled={pending}>
          {pending ? "Restoring…" : `Restore version ${number}`}
        </button>
      </div>
    </form>
  );
}

/**
 * Merges this FAQ into the one chosen on the page, which survives. Both versions are posted, so
 * a change to either since the page was opened is a conflict, not a merge of something unseen.
 */
export function MergeForm({
  id,
  version,
  into,
  intoVersion,
}: {
  id: string;
  version: number;
  into: string;
  intoVersion: number;
}) {
  const [result, submit, pending] = useActionState(mergeFaqAction as Action, null);
  const [reason, setReason] = useState("");
  const page = `${faqPage(id)}/merge?into=${into}`;
  useDone(result, () => `${faqPage(into)}?saved=1`);
  return (
    <form action={submit} className={styles.form} data-action="mergeFaq">
      <FaqResult result={result} page={page} />
      <input type="hidden" name="id" value={id} />
      <input type="hidden" name="version" value={String(version)} />
      <input type="hidden" name="into" value={into} />
      <input type="hidden" name="intoVersion" value={String(intoVersion)} />
      <div className={styles.field}>
        <label htmlFor="merge-reason">Why they are the same question</label>
        <input
          id="merge-reason"
          name="reason"
          required
          maxLength={436}
          value={reason}
          onChange={(event) => setReason(event.target.value)}
        />
      </div>
      <p>Merging changes what members read at once, so it asks for a recent code.</p>
      <div className={styles.actions}>
        <button type="submit" disabled={pending}>
          {pending ? "Merging…" : "Merge"}
        </button>
        <Link href={faqPage(id)} prefetch={false}>
          Cancel
        </Link>
      </div>
    </form>
  );
}

/**
 * Moves the phrasings ticked to a new FAQ with its own question, answer, audiences and links,
 * which start as this FAQ's.
 */
export function SplitForm({
  id,
  version,
  phrasings,
  initial,
  departments,
}: {
  id: string;
  version: number;
  phrasings: readonly string[];
  initial: Omit<FaqContent, "phrasings" | "linkedForm">;
  departments: readonly Option[];
}) {
  const [result, submit, pending] = useActionState(splitFaqAction as Action, null);
  const [question, setQuestion] = useState("");
  const [answer, setAnswer] = useState(initial.answer);
  const [audiences, setAudiences] = useState<string[]>([...initial.audiences]);
  const [moving, setMoving] = useState<string[]>([]);
  const [links, setLinks] = useState<LinkedSectionView[]>([...initial.linkedSections]);
  const [reason, setReason] = useState("");
  const page = `${faqPage(id)}/split`;
  useDone(result, (done) =>
    done.kind === "ok" && done.faqId ? `${faqPage(done.faqId)}?saved=1` : faqPage(id),
  );
  const lists = listFields({ audiences, phrasings: moving, linkedSections: links });
  const audienceOptions = [...namedAudiences, ...departments];

  return (
    <form action={submit} className={styles.form} data-action="splitFaq">
      <FaqResult result={result} page={page} />
      <input type="hidden" name="id" value={id} />
      <input type="hidden" name="version" value={String(version)} />
      <input type="hidden" name="audiences" value={lists.audiences} />
      <input type="hidden" name="phrasings" value={lists.phrasings} />
      <input type="hidden" name="linkedSections" value={lists.linkedSections} />
      <fieldset className={styles.choices}>
        <legend>Phrasings to move</legend>
        {phrasings.map((phrasing) => (
          <label key={phrasing}>
            <input
              type="checkbox"
              checked={moving.includes(phrasing)}
              onChange={(event) =>
                setMoving((current) => toggled(current, phrasing, event.target.checked))
              }
            />{" "}
            {phrasing}
          </label>
        ))}
      </fieldset>
      <div className={styles.field}>
        <label htmlFor="split-question">New question</label>
        <input
          id="split-question"
          name="question"
          required
          maxLength={300}
          value={question}
          onChange={(event) => setQuestion(event.target.value)}
        />
      </div>
      <div className={styles.field}>
        <label htmlFor="split-answer">Its answer</label>
        <textarea
          id="split-answer"
          name="answer"
          required
          maxLength={5000}
          value={answer}
          onChange={(event) => setAnswer(event.target.value)}
        />
      </div>
      <fieldset className={styles.choices}>
        <legend>Who reads it (choose at least one)</legend>
        {audienceOptions.map((option) => (
          <label key={option.value}>
            <input
              type="checkbox"
              checked={audiences.includes(option.value)}
              onChange={(event) =>
                setAudiences((current) => toggled(current, option.value, event.target.checked))
              }
            />{" "}
            {option.label}
          </label>
        ))}
      </fieldset>
      {initial.linkedSections.length > 0 ? (
        <fieldset className={styles.choices}>
          <legend>Linked policy sections it keeps</legend>
          {initial.linkedSections.map((link) => (
            <label key={linkKey(link)}>
              <input
                type="checkbox"
                checked={links.some((other) => linkKey(other) === linkKey(link))}
                onChange={(event) =>
                  setLinks((current) =>
                    event.target.checked
                      ? withLink(current, { ...link, label: link.label ?? missingSection })
                      : current.filter((other) => linkKey(other) !== linkKey(link)),
                  )
                }
              />{" "}
              {link.label ?? missingSection}
            </label>
          ))}
        </fieldset>
      ) : null}
      <div className={styles.field}>
        <label htmlFor="split-reason">Why they are different questions</label>
        <input
          id="split-reason"
          name="reason"
          required
          maxLength={436}
          value={reason}
          onChange={(event) => setReason(event.target.value)}
        />
      </div>
      <p>Splitting changes what members read at once, so it asks for a recent code.</p>
      <div className={styles.actions}>
        <button type="submit" disabled={pending || moving.length === 0}>
          {pending ? "Splitting…" : "Split"}
        </button>
        <Link href={faqPage(id)} prefetch={false}>
          Cancel
        </Link>
      </div>
    </form>
  );
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
