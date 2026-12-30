"use client";

import { useActionState, useEffect, useId, useRef, useState } from "react";

import { secondFactorMessages } from "@/app/login/messages";

import styles from "./auth.module.css";

type Outcome = { kind: string; qrImage?: string; secret?: string };
type Action = (previous: Outcome | null, form: FormData) => Promise<Outcome>;

/** Every refusal of a setup code reads the same, whatever the reason was. */
export const startMessages: Record<string, string> = {
  refused: "That setup code didn't work. Check it, or ask an operator for a new one.",
  limited: "Too many setup codes didn't work. Wait 15 minutes, then try again.",
  unavailable: "Setup is temporarily unavailable. Try again shortly.",
  forbidden: "That request couldn't be accepted. Reload this page and try again.",
};
export const verifyMessages: Record<string, string> = {
  wrong: "That code didn't work. Enter the current 6-digit code from your app.",
  limited: "Too many codes didn't work. Wait 15 minutes, then try again.",
  expired:
    "This setup has expired or was replaced by a newer one. Ask an operator for a new setup code and start again.",
  unavailable: startMessages.unavailable,
  forbidden: startMessages.forbidden,
};

/** What the member reads once the factor is verified: the same words /access-denied uses. */
export const awaitingMessage = secondFactorMessages.awaiting;

export const qrUnavailableMessage =
  "The QR code couldn't be shown. Type the key below into your authenticator app instead.";

function Alert({ id, message }: { id: string; message?: string }) {
  return message ? (
    <p id={id} className={styles.error} role="alert">
      {message}
    </p>
  ) : null;
}

/**
 * The new authenticator's QR code and key; the QR's alt text never holds the key or its URI. If
 * the image is refused (an older page's policy, say), the member is pointed to the key.
 */
export function EnrolmentKey({
  qrImage,
  secret,
  qrFailed = false,
}: {
  qrImage: string;
  secret: string;
  qrFailed?: boolean;
}) {
  const [failed, setFailed] = useState(qrFailed);
  return (
    <>
      {failed ? (
        <p className={styles.status} role="status">
          {qrUnavailableMessage}
        </p>
      ) : (
        <>
          {/* A data: image the action returned; plain img, since it is never fetched or optimised. */}
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img
            className={styles.qr}
            src={qrImage}
            alt="QR code to scan with your authenticator app. If you can't scan it, type the key below instead."
            width={200}
            height={200}
            onError={() => setFailed(true)}
          />
        </>
      )}
      <p>
        {failed ? "Type this key into the app:" : "Or type this key into the app:"}{" "}
        <code className={styles.secret}>
          {/* Groups of 4 to read and type; the gaps are CSS, so a copy is the whole key. */}
          {(secret.match(/.{1,4}/g) ?? []).map((group, index) => (
            <span key={index} className={styles.secretGroup}>
              {group}
            </span>
          ))}
        </code>
      </p>
    </>
  );
}

/**
 * The action, always called with no previous state. React posts a form's previous state back with
 * the next submit; this way nothing a step returned, the key above all, is ever posted again.
 */
export function withoutPreviousState(action: Action) {
  return (_previous: Outcome | null, form: FormData) => action(null, form);
}

/**
 * The second step, a form of its own with its own state: it posts the code from the app alone.
 * The key and QR code are props from the first step's answer, never form fields. Focus moves to
 * the step's heading once, when it appears, and to the code field after a refused code.
 */
export function VerifyStep({
  qrImage,
  secret,
  verify,
  initial = null,
}: {
  qrImage: string;
  secret: string;
  verify: Action;
  /** The outcome shown before any post; null on the page, a refusal in tests. */
  initial?: Outcome | null;
}) {
  const [verified, verifyAction, verifying] = useActionState(withoutPreviousState(verify), initial);
  const heading = useRef<HTMLHeadingElement>(null);
  const field = useRef<HTMLInputElement>(null);
  const errorId = useId();
  const error = verified ? verifyMessages[verified.kind] : undefined;

  useEffect(() => heading.current?.focus(), []);
  useEffect(() => {
    if (verified && verified.kind !== "verified") field.current?.focus();
  }, [verified]);

  if (verified?.kind === "verified") {
    return (
      <p className={styles.status} role="status">
        {awaitingMessage}
      </p>
    );
  }

  return (
    <form className={styles.form} action={verifyAction}>
      <h2 className={styles.step} tabIndex={-1} ref={heading}>
        Add the account to your authenticator app
      </h2>
      <EnrolmentKey qrImage={qrImage} secret={secret} />
      <Alert id={errorId} message={error} />
      <label className={styles.field}>
        Code from the app
        <input
          ref={field}
          className={styles.input}
          aria-invalid={error ? true : undefined}
          aria-describedby={error ? errorId : undefined}
          name="code"
          type="text"
          inputMode="numeric"
          autoComplete="one-time-code"
          pattern="\s*(\d\s*){6}"
          maxLength={12}
          required
        />
      </label>
      <button className={styles.button} type="submit" disabled={verifying}>
        Finish setup
      </button>
    </form>
  );
}

/**
 * The two steps. The QR code and key come only from the start's answer, held in this page's
 * memory: reloading the page drops them, and they are never put in the address, stored or posted.
 */
export function EnrolmentForms({
  start,
  verify,
  initial = null,
}: {
  start: Action;
  verify: Action;
  /** The outcome shown before any post; null on the page, a refusal in tests. */
  initial?: Outcome | null;
}) {
  const [started, startAction, starting] = useActionState(withoutPreviousState(start), initial);
  const errorId = useId();
  const error = started ? startMessages[started.kind] : undefined;

  if (started?.kind === "started" && started.qrImage && started.secret) {
    return <VerifyStep qrImage={started.qrImage} secret={started.secret} verify={verify} />;
  }

  return (
    <form className={styles.form} action={startAction}>
      <Alert id={errorId} message={error} />
      <label className={styles.field}>
        Setup code
        <input
          className={styles.input}
          name="code"
          type="text"
          aria-invalid={error ? true : undefined}
          aria-describedby={error ? errorId : undefined}
          autoComplete="off"
          spellCheck={false}
          required
        />
      </label>
      <button className={styles.button} type="submit" disabled={starting}>
        Continue
      </button>
    </form>
  );
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
