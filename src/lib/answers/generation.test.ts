import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  answerGenerator,
  checkedGeneration,
  disabledGenerator,
  generation,
  type GenerationInput,
} from "./generation";

const folder = join(process.cwd(), "src", "lib", "answers");
/** Every file of the module that is not a test, in any subfolder, with its source. */
const sources = readdirSync(folder, { recursive: true, encoding: "utf8" })
  .filter((name) => /\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name))
  .map((name) => ({ name, source: readFileSync(join(folder, name), "utf8") }));

const input: GenerationInput = {
  faq: { id: "f1", version: 3, question: "How do I book leave?", answer: "Use the leave form." },
  passages: [
    {
      policyId: "p1",
      slug: "leave",
      title: "Leave",
      versionId: "v1",
      sectionId: "s1",
      heading: "Booking",
      body: "Book leave two weeks ahead.",
    },
  ],
  citations: [{ kind: "faq", id: "f1", version: 3 }],
};

describe("the generation switch", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it("is off, and its generator generates nothing", async () => {
    expect(generation).toEqual({ enabled: false });
    expect(checkedGeneration(generation)).toBe(generation);
    const generator = answerGenerator();
    expect(generator).toBe(disabledGenerator);
    expect(generator.enabled).toBe(false);
    await expect(generator.generate(input)).resolves.toEqual({ text: "", citations: [] });
    expect(Object.isFrozen(disabledGenerator)).toBe(true);
  });

  it("refuses to be switched on with no provider, with an error that says what to do", () => {
    for (const check of [
      () => checkedGeneration({ enabled: true }),
      () => answerGenerator({ enabled: true }),
    ]) {
      expect(check).toThrow(
        "Answer generation is switched on, but no provider is configured: switch it off in src/lib/answers/generation.ts.",
      );
    }
  });

  it("refuses any other shape", () => {
    for (const value of [
      undefined,
      null,
      false,
      "off",
      {},
      { enabled: "false" },
      { enabled: 0 },
      { enabled: false, provider: "any" },
    ]) {
      expect(() => checkedGeneration(value)).toThrow(/\{ enabled: boolean \} and nothing else/);
    }
  });

  it("keeps the setting frozen, so no module can switch it on at run time", () => {
    expect(Object.isFrozen(generation)).toBe(true);
    expect(() => {
      (generation as { enabled: boolean }).enabled = true;
    }).toThrow(TypeError);
    expect(generation.enabled).toBe(false);
  });

  it("checks the setting when the module loads, so importing it switched on throws", async () => {
    const [own] = sources.filter((file) => file.name === "generation.ts");
    const switchedOn = own!.source.replace(
      "export const generation: Generation = Object.freeze({ enabled: false });",
      "export const generation: Generation = Object.freeze({ enabled: true });",
    );
    expect(switchedOn).not.toBe(own!.source);
    const scratch = mkdtempSync(join(tmpdir(), "generation-"));
    try {
      const copy = join(scratch, "generation.mts");
      writeFileSync(copy, switchedOn);
      // A fresh Node process loads the switched-on copy as a server would, and must fail to load.
      const loaded = spawnSync(process.execPath, [copy], { encoding: "utf8" });
      expect(loaded.status).not.toBe(0);
      expect(loaded.stderr).toContain(
        "Answer generation is switched on, but no provider is configured",
      );
      // The unchanged module loads cleanly the same way, so the failure is the check and not Node.
      writeFileSync(copy, own!.source);
      expect(spawnSync(process.execPath, [copy], { encoding: "utf8" }).status).toBe(0);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });

  it("is never switched on by an environment variable", async () => {
    for (const name of [
      "GENERATION",
      "GENERATION_ENABLED",
      "ANSWER_GENERATION",
      "ANSWER_GENERATION_ENABLED",
      "ENABLE_GENERATION",
    ]) {
      vi.stubEnv(name, "true");
    }
    vi.resetModules();
    const loaded = await import("./generation");
    expect(loaded.generation).toEqual({ enabled: false });
    expect(loaded.answerGenerator().enabled).toBe(false);
    for (const file of sources) expect(file.source).not.toMatch(/process\.env|import\.meta\.env/);
  });
});

describe("the generation module", () => {
  it("has files to check", () => {
    expect(sources.map((file) => file.name)).toContain("generation.ts");
  });

  it("imports nothing but its own files: no provider package and no network code", () => {
    for (const { name, source } of sources) {
      const imported = [
        ...source.matchAll(/\bfrom\s+["']([^"']+)["']/g),
        ...source.matchAll(/\bimport\s*\(\s*["']([^"']+)["']/g),
        ...source.matchAll(/\bimport\s+["']([^"']+)["']/g),
        ...source.matchAll(/\brequire\s*\(\s*["']([^"']+)["']/g),
      ].map((found) => found[1]!);
      const outside = imported.filter(
        (path) =>
          !/^\.\.?\//.test(path) ||
          relative(folder, resolve(folder, dirname(name), path)).startsWith(".."),
      );
      expect(outside).toEqual([]);
    }
  });

  it("names no endpoint, key or network call", () => {
    for (const { source } of sources) {
      for (const pattern of [
        /\bfetch\s*\(/,
        /XMLHttpRequest|WebSocket|EventSource/,
        /\b(?:node:)?(?:https?|http2|net|tls|dns|dgram)\b["']/,
        /undici|axios/,
        /[a-z][a-z0-9+.-]*:\/\//i,
        /api[_-]?key|secret|bearer|authorization|\btoken\b/i,
      ]) {
        expect(source).not.toMatch(pattern);
      }
    }
  });

  it("is not given a provider package by the project", () => {
    const project = JSON.parse(readFileSync(join(process.cwd(), "package.json"), "utf8")) as {
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
    };
    const packages = Object.keys({ ...project.dependencies, ...project.devDependencies });
    const providers =
      /^(?:openai|@google\/(?:generative-ai|genai)|@google-cloud\/vertexai|cohere-ai|@mistralai\/|groq-sdk|together-ai|replicate|ollama|@huggingface\/inference|@aws-sdk\/client-bedrock|@azure\/openai|ai$|@ai-sdk\/|langchain|@langchain\/|llamaindex)/;
    expect(packages.filter((name) => providers.test(name))).toEqual([]);
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
