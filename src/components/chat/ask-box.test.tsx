import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { formLinkText, type ChatResult, type ShownForm } from "./types";

// The form state is set by each test, so a result can be rendered without posting anything.
// `queue` gives the next forms their own states, in render order; the rest get `result`.
const state = vi.hoisted(() => ({
  result: null as unknown,
  queue: [] as unknown[],
  pending: false,
}));
vi.mock("react", async (original) => ({
  ...(await original<typeof import("react")>()),
  useActionState: () => [
    state.queue.length > 0 ? state.queue.shift() : state.result,
    () => undefined,
    state.pending,
  ],
}));

const { AskBox, AskResult, markedMessages, messageFor, retentionNotice, reviewCaution } =
  await import("./ask-box");

/*
 * What the ask box shows for each result. Answers are text, so markup in an answer is shown as
 * written, and a possible match posts the question's id with each choice.
 */

const action = vi.fn();
const faq = (id: string) => ({
  id,
  question: `Question ${id}?`,
  answer: "<b>Twenty-five</b> days.\n\n<script>alert(1)</script>",
  underReview: false,
  passages: [
    {
      title: "Leave",
      heading: "Carry-over",
      body: "Up to <i>five</i> days.\n\nAsk your manager first.",
      href: "/policies/leave#s-0123456789abcdef",
    },
  ],
  form: null as ShownForm | null,
});
const render = (result: ChatResult) =>
  renderToStaticMarkup(<AskResult result={result} settle={action} mark={action} />);
const hidden = (html: string) =>
  [...html.matchAll(/<input type="hidden" name="([^"]+)" value="([^"]*)"/g)].map(
    ([, name, value]) => `${name}=${value}`,
  );

beforeEach(() => {
  state.result = null;
  state.queue = [];
  state.pending = false;
});

describe("the ask box", () => {
  it("posts one question of at most 300 characters", () => {
    const html = renderToStaticMarkup(<AskBox ask={action} settle={action} mark={action} />);
    expect(html).toMatch(/<textarea[^>]*name="question"/);
    expect(html).toContain('maxLength="300"');
    expect(html).toContain(">Ask</button>");
  });

  it("says how long a question is kept and that HR never sees who asked, as text", () => {
    const html = renderToStaticMarkup(<AskBox ask={action} settle={action} mark={action} />);
    expect(retentionNotice).toBe(
      "Your question is kept for 90 days so HR can improve answers. HR sees questions grouped, without your name.",
    );
    expect(html).toContain("Your question is kept for 90 days so HR can improve answers.");
    expect(html).toContain("HR sees questions grouped, without your name.");
  });

  it("shows an answer and its cited passages as text, each linked to its section", () => {
    const html = render({ kind: "answered", questionId: "q0", faq: faq("a") });
    expect(html).toContain("&lt;b&gt;Twenty-five&lt;/b&gt; days.");
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(html).toContain("Up to &lt;i&gt;five&lt;/i&gt; days.");
    expect(html).toContain("<p><span>Ask your manager first.</span></p>");
    // React's own script that replays a submit made before hydration is the only script allowed.
    // React renders one inline addEventListener("submit", ...) script per page that has a form
    // with a server action, so exactly 1 is expected here. If a React upgrade changes that script
    // or how many it emits, check the new markup is still React's replay script, and nothing that
    // came from the answer, before changing this pattern or count.
    const reactReplay = /<script>addEventListener\("submit",[^<]*<\/script>/g;
    expect(html.match(reactReplay)).toHaveLength(1);
    expect(html.replace(reactReplay, "")).not.toMatch(/<script|<b>|<i>/);
    expect(html).toContain('href="/policies/leave#s-0123456789abcdef"');
    expect(html).toContain(">Leave: Carry-over</a></h3>");
    expect(html).not.toContain("Yes, this answers it");
  });

  it("asks whether an answer answered it, posting the question's id with yes or no", () => {
    const html = render({ kind: "answered", questionId: "q0", faq: faq("a") });
    expect(html).toContain('aria-label="Was this answered?"');
    expect(html).toContain("<p>Was this answered?</p>");
    expect(html).toContain(">Yes</button>");
    expect(html).toContain(">No</button>");
    expect(hidden(html)).toEqual(["questionId=q0", "helpful=yes", "questionId=q0", "helpful=no"]);
  });

  it.each([
    [true, "Thanks for telling us."],
    [false, "Thanks for telling us. You could try asking in other words."],
  ])("thanks the asker once they answer %s, with no buttons left", (helpful, message) => {
    expect(markedMessages[helpful ? "yes" : "no"]).toBe(message);
    state.result = { kind: "marked", helpful };
    const html = render({ kind: "answered", questionId: "q0", faq: faq("a") });
    expect(html).toContain(`<p role="status">${message}</p>`);
    expect(html).not.toContain("<form");
  });

  it("says a refused mark could not be recorded, with no detail and no buttons", () => {
    state.result = { kind: "refused" };
    const html = render({ kind: "answered", questionId: "q0", faq: faq("a") });
    expect(html).toContain("We couldn&#x27;t record that.");
    expect(html).not.toContain("<form");
  });

  it("keeps yes and no after a mark that failed for a moment", () => {
    state.result = { kind: "unavailable" };
    const html = render({ kind: "answered", questionId: "q0", faq: faq("a") });
    expect(html).toContain("Asking isn&#x27;t available right now.");
    expect(html).toContain(">Yes</button>");
  });

  it("asks whether it was answered after the asker says an offered FAQ answers it", () => {
    state.queue = [{ kind: "settled", choice: "answered" }, null];
    const html = render({ kind: "possible", questionId: "q1", faqs: [faq("a")] });
    expect(html).toContain("Thanks, we&#x27;ve noted that this answered it.");
    expect(html).toContain("<p>Was this answered?</p>");
    expect(hidden(html)).toEqual(["questionId=q1", "helpful=yes", "questionId=q1", "helpful=no"]);
    expect(html).not.toContain("Yes, this answers it");
  });

  it("does not ask whether it was answered once a question went to HR", () => {
    state.result = { kind: "settled", choice: "sent_to_hr" };
    expect(render({ kind: "possible", questionId: "q1", faqs: [faq("a")] })).not.toContain(
      "Was this answered?",
    );
  });

  it("links the form an answer suggests, as text, and nothing when there is none", () => {
    expect(formLinkText("Request leave")).toBe("Fill in the form: Request leave");
    const linked = render({
      kind: "answered",
      questionId: "q0",
      faq: { ...faq("a"), form: { title: "Request <b>leave</b>", href: "/forms/leave-request" } },
    });
    expect(linked).toContain('href="/forms/leave-request"');
    expect(linked).toContain("Fill in the form: Request &lt;b&gt;leave&lt;/b&gt;");
    expect(linked.indexOf("Fill in the form")).toBeGreaterThan(linked.indexOf("Twenty-five"));
    const plain = render({ kind: "answered", questionId: "q0", faq: faq("a") });
    expect(plain).not.toContain("Fill in the form");
    expect(plain).not.toContain("/forms/");
  });

  it("cautions above an answer only while HR reviews it", () => {
    expect(reviewCaution).toBe("This policy changed recently and HR is reviewing this answer.");
    const reviewed = render({
      kind: "answered",
      questionId: "q0",
      faq: { ...faq("a"), underReview: true },
    });
    expect(reviewed).toContain(`<p role="note"`);
    expect(reviewed).toContain(reviewCaution);
    expect(reviewed.indexOf(reviewCaution)).toBeLessThan(reviewed.indexOf("Twenty-five"));
    expect(render({ kind: "answered", questionId: "q0", faq: faq("a") })).not.toContain(
      reviewCaution,
    );
    const offered = render({
      kind: "possible",
      questionId: "q1",
      faqs: [{ ...faq("a"), underReview: true }, faq("b")],
    });
    expect(offered.match(/HR is reviewing this answer/g)).toHaveLength(1);
  });

  it("shows related sections as text with their links when no FAQ answered, and asks to rephrase", () => {
    const html = render({ kind: "clarify", passages: faq("a").passages });
    expect(html).toContain("your question has gone to HR");
    expect(html).toContain("try asking in other words");
    expect(html).toContain('aria-label="Related policy sections"');
    expect(html).toContain('href="/policies/leave#s-0123456789abcdef"');
    expect(html).toContain("Up to &lt;i&gt;five&lt;/i&gt; days.");
    expect(html).not.toMatch(/<i>|<form/);
  });

  it("shows an answer with no cited passage without a passages section", () => {
    const html = render({ kind: "answered", questionId: "q0", faq: { ...faq("a"), passages: [] } });
    expect(html).not.toContain("From the policies");
    expect(html).not.toContain("<blockquote");
  });

  it("offers each possible FAQ with a yes, and one no that sends it to HR", () => {
    const html = render({ kind: "possible", questionId: "q1", faqs: [faq("a"), faq("b")] });
    expect(html.match(/Yes, this answers it/g)).toHaveLength(2);
    expect(html.match(/No, send to HR/g)).toHaveLength(1);
    expect(hidden(html)).toEqual([
      "questionId=q1",
      "choice=answered",
      "faqId=a",
      "questionId=q1",
      "choice=answered",
      "faqId=b",
      "questionId=q1",
      "choice=sent_to_hr",
    ]);
  });

  it("shows the outcome once a possible match is settled", () => {
    state.result = { kind: "settled", choice: "sent_to_hr" };
    const html = render({ kind: "possible", questionId: "q1", faqs: [faq("a")] });
    expect(html).toContain("Your question has gone to HR.");
    expect(html).not.toContain("<form");
  });

  it.each([
    [{ kind: "unavailable" }, "Asking isn&#x27;t available right now. Please try again later."],
    [{ kind: "busy" }, "Your last question is still being answered. Please wait a moment."],
  ])("keeps the choices after a settle that failed for a moment: %j", (settled, message) => {
    state.result = settled;
    const html = render({ kind: "possible", questionId: "q1", faqs: [faq("a")] });
    expect(html).toContain(message);
    expect(html).toContain("Yes, this answers it");
    expect(html).toContain("No, send to HR");
  });

  it.each([
    [
      { kind: "clarify", passages: [] },
      "We couldn't find an answer, so your question has gone to HR. These policy sections may help, or try asking in other words.",
    ],
    [
      { kind: "out_of_scope" },
      "This isn't something the assistant can answer, so your question has gone to HR.",
    ],
    [{ kind: "settled", choice: "answered" }, "Thanks, we've noted that this answered it."],
    [{ kind: "refused" }, "We couldn't record that."],
    [{ kind: "invalid", reason: "too_short" }, "Please write a few more words."],
    [
      { kind: "invalid", reason: "too_long" },
      "Please keep your question to 300 characters or fewer.",
    ],
    [
      { kind: "limit", limit: 30 },
      "You've reached today's limit of 30 questions. Please try again tomorrow.",
    ],
    [{ kind: "busy" }, "Your last question is still being answered. Please wait a moment."],
    [{ kind: "unavailable" }, "Asking isn't available right now. Please try again later."],
    [{ kind: "forbidden" }, "This request was refused."],
  ] as [ChatResult, string][])("says plainly what happened: %j", (result, message) => {
    expect(messageFor(result)).toBe(message);
    expect(render(result)).toContain(message.replace(/'/g, "&#x27;"));
  });
});

describe("a full ask box", () => {
  it("tells the asker plainly that many questions are being asked, with no detail", () => {
    const message = "Many questions are being asked right now. Please try again in a moment.";
    expect(messageFor({ kind: "crowded" })).toBe(message);
    const html = render({ kind: "crowded" });
    expect(html).toContain(message);
    expect(html).not.toContain("still being answered");
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
