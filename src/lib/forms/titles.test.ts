import { describe, expect, it } from "vitest";

import { clashingTitles, readAs } from "./titles";

describe("titles that clash", () => {
  it("reads a title without its case or extra spaces", () => {
    expect(readAs("  Leave   Request ")).toBe("leave request");
  });

  it("reads an accented letter the same however it is written", () => {
    const composed = "Caf\u00e9 allowance";
    const decomposed = "Cafe\u0301 allowance";
    expect(composed).not.toBe(decomposed);
    expect(readAs(decomposed)).toBe(readAs(composed));
    const clashes = clashingTitles([
      { key: "cafe", title: composed },
      { key: "cafe-2", title: decomposed },
    ]);
    expect(clashes(composed)).toBe(true);
  });

  it("says a title clashes only when another form's title reads the same", () => {
    const clashes = clashingTitles([
      { key: "leave", title: "Leave request" },
      { key: "leave-2027", title: " leave  REQUEST" },
      { key: "equipment", title: "Equipment" },
      // The same form twice is still one form.
      { key: "address", title: "Address change" },
      { key: "address", title: "Address change" },
    ]);
    expect(clashes("Leave request")).toBe(true);
    expect(clashes("LEAVE REQUEST")).toBe(true);
    expect(clashes("Equipment")).toBe(false);
    expect(clashes("Address change")).toBe(false);
    expect(clashes("Not listed")).toBe(false);
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
