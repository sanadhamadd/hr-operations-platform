import { describe, expect, it, vi } from "vitest";

// The module is server-only; outside Next.js the marker package would throw.
vi.mock("server-only", () => ({}));

const { endUserSessions } = await import("./admin");

const userId = "8f14e45f-ceea-4e7a-9b6c-0a1b2c3d4e5f";

/** A client whose rpc answers once, recording what it was asked. */
function clientAnswering(answer: { error: { code?: string; message: string } | null }) {
  const calls: unknown[][] = [];
  const client = {
    rpc: async (...args: unknown[]) => {
      calls.push(args);
      return answer;
    },
  };
  return { client: client as never, calls };
}

describe("endUserSessions (B's T8b2 note 7)", () => {
  it("calls end_user_sessions for the account and nothing else", async () => {
    const { client, calls } = clientAnswering({ error: null });
    await expect(endUserSessions(client, userId)).resolves.toBeUndefined();
    expect(calls).toEqual([["end_user_sessions", { target_user_id: userId }]]);
  });

  it("throws on an rpc error, naming its code but no token or URL", async () => {
    const { client } = clientAnswering({
      error: {
        code: "PGRST301",
        message: "JWT eyJhbGciOiJIUzI1NiJ9.secret rejected at https://project.example.com/rest/v1",
      },
    });
    const error = await endUserSessions(client, userId).then(
      () => new Error("resolved"),
      (thrown: Error) => thrown,
    );
    expect(error.message).toBe("The sessions could not be ended: PGRST301.");
    expect(error.message).not.toMatch(/eyJ|https?:|example\.com|secret/);
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
