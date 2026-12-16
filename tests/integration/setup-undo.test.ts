import { describe, expect, it } from "vitest";

import { createUndo, undoingOnFailure } from "./global-setup";

/* The suite's clean-up of what its setup made, without any service: every step is a stand-in. */

describe("the integration setup's clean-up", () => {
  it("undoes everything made so far, newest first, when setup throws", async () => {
    const undone: string[] = [];
    const undo = createUndo();
    const failure = new Error("the application did not start");
    await expect(
      undoingOnFailure(undo, async () => {
        undo.add("per-run database", () => undone.push("database"));
        undo.add("fixture HR account", () => undone.push("fixture HR"));
        undo.add("aged-session accounts", async () => void undone.push("aged"));
        throw failure;
      }),
    ).rejects.toBe(failure);
    expect(undone).toEqual(["aged", "fixture HR", "database"]);
  });

  it("still drops the database when removing the fixture HR fails, and names what failed", async () => {
    const undone: string[] = [];
    const undo = createUndo();
    const error = await undoingOnFailure(undo, async () => {
      undo.add("per-run database", () => undone.push("database"));
      undo.add("fixture HR account", () => {
        throw new Error("sign-in service down");
      });
      undo.add("aged-session accounts", () => {
        throw new Error("sign-in service down");
      });
      throw new Error("port in use");
    }).catch((caught: unknown) => caught);
    expect(undone).toEqual(["database"]);
    expect(error).toBeInstanceOf(AggregateError);
    const combined = error as AggregateError;
    expect(combined.message).toMatch(/setup failed, and so did its clean-up/);
    expect(combined.message).toMatch(/aged-session accounts, fixture HR account\./);
    expect((combined.errors[0] as Error).message).toBe("port in use");
    expect(combined.errors[1]).toBeInstanceOf(AggregateError);
  });

  it("runs every step at teardown and names each one that failed", async () => {
    const undone: string[] = [];
    const undo = createUndo();
    const teardown = await undoingOnFailure(undo, async () => {
      undo.add("per-run database", () => {
        throw new Error("drop refused");
      });
      undo.add("fixture HR account", () => undone.push("fixture HR"));
      undo.add("application server", () => {
        throw new Error("still running");
      });
      return () => undo.run();
    });
    expect(undone).toEqual([]);
    const error = await teardown().catch((caught: unknown) => caught);
    expect(undone).toEqual(["fixture HR"]);
    expect(error).toBeInstanceOf(AggregateError);
    expect((error as AggregateError).message).toBe(
      "The integration teardown failed: application server, per-run database.",
    );
    expect((error as AggregateError).errors.map((e) => (e as Error).message)).toEqual([
      "still running",
      "drop refused",
    ]);
    // Each step runs once: a second teardown has nothing left to undo.
    await expect(undo.run()).resolves.toBeUndefined();
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
