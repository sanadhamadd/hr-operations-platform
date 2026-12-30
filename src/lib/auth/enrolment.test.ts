import { AuthApiError } from "@supabase/supabase-js";
import { beforeEach, describe, expect, it, vi } from "vitest";

// The module is server-only; outside Next.js the marker package would throw.
vi.mock("server-only", () => ({}));

const {
  awaitingOperator,
  enrolGate,
  enrolmentFailures,
  qrImageSource,
  startEnrolment,
  verifyEnrolment,
} = await import("./enrolment");
const { createVerifiedSessionForTests } = await import("./verified-session");

// The failure counter is the process's own: each test is a different account, so none shares it.
let account = 0;
let userId = "";
const grantId = "0123456789abcdef01234567";
const newFactor = "f0000000-0000-4000-8000-00000000000a";
const svg = '<svg xmlns="http://www.w3.org/2000/svg"><path fill="#000" d="M0 0h1v1H0z"/></svg>';
const code = "0123456789abcdef0123456789abcdef";

const viewer = (reason: string) => ({
  userId,
  email: "jordan.lee@example.com",
  membership: null,
  refusal: "second-factor" as const,
  reason,
  registryEntry: "none" as const,
});

/** Steps whose every call succeeds, each a spy a test can change; the order of calls is kept. */
function stepsFor(reason = "enrol") {
  const calls: string[] = [];
  const spy = <A extends unknown[], R>(name: string, impl: (...args: A) => R) =>
    vi.fn((...args: A) => {
      calls.push(name);
      return impl(...args);
    });
  const steps = {
    session: createVerifiedSessionForTests({ authUserId: userId }),
    viewer: viewer(reason),
    mfa: {
      listFactors: spy("list", async () => ({
        data: {
          all: [
            { id: "f-old-unverified", status: "unverified" },
            { id: "f-verified", status: "verified" },
          ],
        },
        error: null,
      })),
      unenroll: spy("unenroll", async () => ({ error: null })),
      enroll: spy("enroll", async () => ({
        data: {
          id: newFactor,
          totp: { qr_code: `data:image/svg+xml;utf-8,${svg}`, secret: "JBSWY3DPEHPK3PXP" },
        } as { id: string; totp: { qr_code: string; secret: string } } | null,
        error: null as unknown,
      })),
      challengeAndVerify: spy("verify", async () => ({
        error: null as unknown,
      })),
    },
    checkEnrolmentCode: spy("check", async (): Promise<{ grantId: string } | null> => ({
      grantId,
    })),
    recordEnrolmentUse: spy("use", async (): Promise<"recorded" | "refused"> => "recorded"),
    currentEnrolmentUse: spy("current", async () => ({
      grantId,
      factorId: newFactor,
      usedAt: new Date(),
    })),
    recordFactorEnrolled: spy("audit", async () => undefined),
    signOutLocally: spy("signOut", async () => undefined),
  };
  return { steps, calls };
}

const authError = (status: number, errorCode: string) =>
  new AuthApiError("refused", status, errorCode);

beforeEach(() => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  account += 1;
  userId = `00000000-0000-4000-8000-${String(account).padStart(12, "0")}`;
});

describe("the setup page's gate", () => {
  it("serves an HR member in state enrol alone", () => {
    expect(enrolGate(viewer("enrol"))).toEqual({ kind: "enrol", accountId: userId });
  });

  it.each([
    [null, "/login"],
    [{ ...viewer("enrol"), refusal: "unavailable" as const }, "/unavailable"],
    [viewer("challenge"), "/auth/two-factor"],
    [viewer("reset-needed"), "/access-denied"],
    [{ ...viewer("enrol"), refusal: "disabled" as const }, "/access-denied"],
    [{ ...viewer("enrol"), refusal: "no-membership" as const }, "/access-denied"],
  ])("sends anyone else where they belong (%#)", (who, to) => {
    expect(enrolGate(who)).toEqual({ kind: "redirect", to });
  });
});

describe("the setup page's gate, never to itself", () => {
  it.each(["enrol", "challenge", "reset-needed", "unknown"])(
    "sends no member in state %s back to the setup page, waiting on an operator or not",
    (reason) => {
      for (const awaitingConfirmation of [false, true]) {
        const gate = enrolGate({ ...viewer(reason), awaitingConfirmation });
        if (gate.kind === "redirect") expect(gate.to).not.toBe("/auth/enrol");
        // Waiting on an operator is wording: it changes nobody's gate.
        expect(gate).toEqual(enrolGate(viewer(reason)));
      }
    },
  );
});

it.each(["hr", "employee"] as const)(
  "sends a member with access (%s) home, waiting on an operator or not",
  (role) => {
    const allowed = {
      ...viewer("enrol"),
      refusal: null,
      reason: undefined,
      membership: { role, status: "active" as const },
      capabilities: {},
    };
    const home = role === "hr" ? "/admin/inbox" : "/chat";
    for (const awaitingConfirmation of [false, true]) {
      const gate = enrolGate({ ...allowed, awaitingConfirmation });
      expect(gate).toEqual({ kind: "redirect", to: home });
    }
  },
);

describe("waiting on an operator", () => {
  it("is a member in reset-needed whose new authenticator awaits confirmation, alone", () => {
    expect(awaitingOperator({ ...viewer("reset-needed"), awaitingConfirmation: true })).toBe(true);
    expect(awaitingOperator(viewer("reset-needed"))).toBe(false);
    expect(awaitingOperator({ ...viewer("enrol"), awaitingConfirmation: true })).toBe(false);
    expect(awaitingOperator({ ...viewer("challenge"), awaitingConfirmation: true })).toBe(false);
    expect(
      awaitingOperator({
        ...viewer("reset-needed"),
        refusal: "disabled",
        awaitingConfirmation: true,
      }),
    ).toBe(false);
    expect(awaitingOperator(null)).toBe(false);
  });
});

describe("the QR code as an image", () => {
  it("is the client's SVG, base64-encoded, so a # in it can't cut it short", () => {
    const source = qrImageSource(`data:image/svg+xml;utf-8,${svg}`)!;
    expect(source.startsWith("data:image/svg+xml;base64,")).toBe(true);
    expect(source).not.toContain("#");
    expect(Buffer.from(source.split(",")[1]!, "base64").toString("utf8")).toBe(svg);
  });

  it.each([
    `data:image/svg+xml;base64,${Buffer.from(svg).toString("base64")}`,
    `data:text/html;utf-8,${svg}`,
    "data:image/svg+xml;utf-8,<script>alert(1)</script>",
    svg,
  ])("refuses anything else (%#)", (qrCode) => {
    expect(qrImageSource(qrCode)).toBeNull();
  });
});

/** A code check that opens the grant for the clean code alone, as the data side does. */
const onlyTheCode = async (_: unknown, given: string) => (given === code ? { grantId } : null);

describe("starting setup", () => {
  it("checks the code, clears the member's unverified factors, enrols, spends the code, then shows", async () => {
    const { steps, calls } = stepsFor();
    const result = await startEnrolment(steps, `  ${code} `);
    expect(calls).toEqual(["check", "list", "unenroll", "enroll", "use"]);
    expect(steps.checkEnrolmentCode).toHaveBeenCalledWith(steps.session, code);
    expect(steps.mfa.unenroll).toHaveBeenCalledWith({ factorId: "f-old-unverified" });
    expect(steps.recordEnrolmentUse).toHaveBeenCalledWith(steps.session, {
      grantId,
      factorId: newFactor,
    });
    expect(result).toEqual({
      kind: "started",
      qrImage: qrImageSource(`data:image/svg+xml;utf-8,${svg}`),
      secret: "JBSWY3DPEHPK3PXP",
    });
  });

  it("reads a refused code as any other refusal, touches no factor, and counts it", async () => {
    const { steps } = stepsFor();
    steps.checkEnrolmentCode.mockResolvedValue(null);
    expect(await startEnrolment(steps, "wrong")).toEqual({ kind: "refused" });
    expect(steps.mfa.listFactors).not.toHaveBeenCalled();
    expect(steps.mfa.enroll).not.toHaveBeenCalled();
    for (let i = 1; i < 5; i += 1) await startEnrolment(steps, "wrong");
    expect(await startEnrolment(steps, code)).toEqual({ kind: "limited" });
  });

  it("takes a copy typed in capitals or with spaces as the same code", async () => {
    const { steps } = stepsFor();
    steps.checkEnrolmentCode.mockImplementation(onlyTheCode as never);
    const spaced = ` ${code.slice(0, 16).toUpperCase()} \t${code.slice(16).replace(/(....)/g, "$1 ")}\n`;
    expect((await startEnrolment(steps, spaced)).kind).toBe("started");
    expect(steps.checkEnrolmentCode).toHaveBeenCalledWith(steps.session, code);
  });

  it.each([code.replace(/(....)(?!$)/g, "$1-"), `${code}0`, code.slice(1), code.replace("a", "g")])(
    "still refuses and counts anything else malformed (%s)",
    async (malformed) => {
      const { steps } = stepsFor();
      steps.checkEnrolmentCode.mockImplementation(onlyTheCode as never);
      for (let i = 0; i < 5; i += 1) {
        expect(await startEnrolment(steps, malformed)).toEqual({ kind: "refused" });
      }
      expect(steps.mfa.enroll).not.toHaveBeenCalled();
      expect(await startEnrolment(steps, code)).toEqual({ kind: "limited" });
    },
  );

  it.each(["refused", "throws"])(
    "removes the new factor and shows nothing when its use is %s",
    async (outcome) => {
      const { steps } = stepsFor();
      if (outcome === "throws") steps.recordEnrolmentUse.mockRejectedValue(new Error("down"));
      else steps.recordEnrolmentUse.mockResolvedValue("refused");
      const result = await startEnrolment(steps, code);
      expect(result).toEqual({ kind: outcome === "throws" ? "unavailable" : "refused" });
      expect(result).not.toHaveProperty("secret");
      expect(steps.mfa.unenroll).toHaveBeenLastCalledWith({ factorId: newFactor });
    },
  );

  it("removes the new factor when the QR code isn't the client's SVG, and spends nothing", async () => {
    const { steps } = stepsFor();
    steps.mfa.enroll.mockResolvedValue({
      data: { id: newFactor, totp: { qr_code: "data:text/html;utf-8,<b>", secret: "S" } },
      error: null,
    });
    expect(await startEnrolment(steps, code)).toEqual({ kind: "unavailable" });
    expect(steps.recordEnrolmentUse).not.toHaveBeenCalled();
    expect(steps.mfa.unenroll).toHaveBeenLastCalledWith({ factorId: newFactor });
  });

  it("says unavailable when the code check or Auth fails, counting nothing", async () => {
    const { steps } = stepsFor();
    steps.checkEnrolmentCode.mockRejectedValue(new Error("down"));
    expect(await startEnrolment(steps, code)).toEqual({ kind: "unavailable" });
    const second = stepsFor().steps;
    second.mfa.enroll.mockResolvedValue({
      data: null,
      error: authError(500, "unexpected_failure"),
    });
    expect(await startEnrolment(second, code)).toEqual({ kind: "unavailable" });
    expect(second.recordEnrolmentUse).not.toHaveBeenCalled();
    expect(enrolmentFailures.allows(userId)).toBe(true);
  });

  it.each(["challenge", "reset-needed"])("serves no member in state %s", async (state) => {
    const { steps, calls } = stepsFor(state);
    expect((await startEnrolment(steps, code)).kind).toBe("redirect");
    expect(calls).toEqual([]);
  });
});

describe("finishing setup", () => {
  it("verifies the factor the use record names, then records it", async () => {
    const { steps, calls } = stepsFor();
    expect(await verifyEnrolment(steps, " 123456 ")).toEqual({ kind: "verified" });
    expect(calls).toEqual(["current", "verify", "audit"]);
    expect(steps.mfa.challengeAndVerify).toHaveBeenCalledWith({
      factorId: newFactor,
      code: "123456",
    });
    expect(steps.recordFactorEnrolled).toHaveBeenCalledWith(steps.session, {
      grantId,
      factorId: newFactor,
    });
  });

  it("asks to start again when there is no use within the window, calling Auth for nothing", async () => {
    const { steps } = stepsFor();
    steps.currentEnrolmentUse.mockResolvedValue(null as never);
    expect(await verifyEnrolment(steps, "123456")).toEqual({ kind: "expired" });
    expect(steps.mfa.challengeAndVerify).not.toHaveBeenCalled();
  });

  it.each(["123 456", " 12 34 56 ", "123\t456"])(
    "takes the app's code with spaces in it (%j) as its digits",
    async (typed) => {
      const { steps } = stepsFor();
      expect(await verifyEnrolment(steps, typed)).toEqual({ kind: "verified" });
      expect(steps.mfa.challengeAndVerify).toHaveBeenCalledWith({
        factorId: newFactor,
        code: "123456",
      });
    },
  );

  it.each(["12345", "1234567", "12-34-56", "12a456"])(
    "refuses an app code that isn't six digits (%j) without asking Auth",
    async (typed) => {
      const { steps } = stepsFor();
      expect(await verifyEnrolment(steps, typed)).toEqual({ kind: "wrong" });
      expect(steps.mfa.challengeAndVerify).not.toHaveBeenCalled();
    },
  );

  it("counts only Auth's answer that the code was wrong", async () => {
    const { steps } = stepsFor();
    expect(await verifyEnrolment(steps, "12345")).toEqual({ kind: "wrong" });
    expect(steps.mfa.challengeAndVerify).not.toHaveBeenCalled();
    steps.mfa.challengeAndVerify.mockResolvedValue({
      error: authError(422, "mfa_verification_failed"),
    });
    for (let i = 0; i < 5; i += 1) {
      expect(await verifyEnrolment(steps, "123456")).toEqual({ kind: "wrong" });
    }
    expect(await verifyEnrolment(steps, "123456")).toEqual({ kind: "limited" });
    expect(steps.recordFactorEnrolled).not.toHaveBeenCalled();
  });

  it.each([
    [authError(404, "mfa_factor_not_found"), "expired"],
    [authError(429, "over_request_rate_limit"), "limited"],
    [authError(500, "unexpected_failure"), "unavailable"],
  ])("reads Auth's other answers (%#) without counting them", async (error, kind) => {
    const { steps } = stepsFor();
    steps.mfa.challengeAndVerify.mockResolvedValue({ error });
    expect(await verifyEnrolment(steps, "123456")).toEqual({ kind });
    expect(steps.recordFactorEnrolled).not.toHaveBeenCalled();
    expect(enrolmentFailures.allows(userId)).toBe(true);
  });

  it("signs out locally and says why at sign-in when Auth has locked the factor", async () => {
    const { steps } = stepsFor();
    steps.mfa.challengeAndVerify.mockResolvedValue({
      error: authError(403, "mfa_verification_rejected"),
    });
    expect(await verifyEnrolment(steps, "123456")).toEqual({
      kind: "redirect",
      to: "/login?error=second-factor-locked",
    });
    expect(steps.signOutLocally).toHaveBeenCalledOnce();
    expect(steps.recordFactorEnrolled).not.toHaveBeenCalled();
    expect(enrolmentFailures.allows(userId)).toBe(true);
  });

  it("says unavailable when the use or the audit can't be written or read", async () => {
    const { steps } = stepsFor();
    steps.recordFactorEnrolled.mockRejectedValue(new Error("down"));
    expect(await verifyEnrolment(steps, "123456")).toEqual({ kind: "unavailable" });
    const second = stepsFor().steps;
    second.currentEnrolmentUse.mockRejectedValue(new Error("down"));
    expect(await verifyEnrolment(second, "123456")).toEqual({ kind: "unavailable" });
  });

  it("serves no member outside state enrol", async () => {
    const { steps, calls } = stepsFor("reset-needed");
    expect((await verifyEnrolment(steps, "123456")).kind).toBe("redirect");
    expect(calls).toEqual([]);
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
