import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { fetchModel, fileUrl, isOfficialHost } from "./fetch";
import { createFakeEmbedder, isVectorOf, localModel, searchableKinds, vectorFilter } from "./index";
import { loadLocalEmbedder, modelFolder, openExtractor, verifyModelFiles } from "./local";

/*
 * The embedders, the vector filter, and the rules that keep the model off the network: it is
 * fetched only by hand, from its pinned revision on the official host, kept only with its pinned
 * hashes, and loaded from local files only.
 */

const cosine = (a: number[], b: number[]) => a.reduce((sum, v, i) => sum + v * b[i]!, 0);
const directories: string[] = [];
const scratch = () => {
  const directory = mkdtempSync(join(tmpdir(), "embeddings-"));
  directories.push(directory);
  return directory;
};

afterEach(() => {
  vi.unstubAllGlobals();
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

describe("the fake embedder", () => {
  const fake = createFakeEmbedder();

  it("gives the same unit-length vector for the same text, every time", async () => {
    const [a] = await fake.embedPassages(["Annual leave carry over"]);
    expect(await fake.embedQuery("annual  LEAVE carry over")).toEqual(a);
    expect(Math.hypot(...a!)).toBeCloseTo(1, 10);
    expect(isVectorOf(fake, a)).toBe(true);
  });

  it("puts texts that share words nearer than texts that share none", async () => {
    const [leave, holiday, kitchen] = await fake.embedPassages([
      "how much annual leave do I get",
      "annual leave allowance",
      "who cleans the kitchen",
    ]);
    expect(cosine(leave!, holiday!)).toBeGreaterThan(cosine(leave!, kitchen!));
  });

  it("still gives a valid vector for text without words", async () => {
    expect(isVectorOf(fake, await fake.embedQuery("?!"))).toBe(true);
  });
});

describe("a vector", () => {
  it("is only one of the embedder's when its length and every value fit", () => {
    const embedder = { dimensions: 3 };
    expect(isVectorOf(embedder, [0, 1, 0])).toBe(true);
    expect(isVectorOf(embedder, [0, 1])).toBe(false);
    expect(isVectorOf(embedder, [0, Number.NaN, 0])).toBe(false);
    expect(isVectorOf(embedder, "0,1,0")).toBe(false);
  });
});

describe("the vector filter", () => {
  it("limits a search to searchable kinds, one model, and the reader's audiences", () => {
    expect(vectorFilter("m1", ["all", "d1"])).toEqual({
      $and: [
        { kind: { $in: [...searchableKinds] } },
        { embeddingModel: { $eq: "m1" } },
        { audiences: { $in: ["all", "d1"] } },
      ],
    });
  });

  it("keeps the kind and model limits for a reader of every audience", () => {
    expect(vectorFilter("m1", null)).toEqual({
      $and: [{ kind: { $in: [...searchableKinds] } }, { embeddingModel: { $eq: "m1" } }],
    });
  });
});

describe("the local model's files", () => {
  const fill = (directory: string, change: (file: string) => string | null = () => "x") => {
    for (const file of Object.keys(localModel.files)) {
      const content = change(file);
      if (content === null) continue;
      const path = join(modelFolder(directory), file);
      mkdirSync(join(path, ".."), { recursive: true });
      writeFileSync(path, content);
    }
  };

  it("are refused when one is missing", () => {
    const directory = scratch();
    fill(directory, (file) => (file === "tokenizer.json" ? null : "x"));
    expect(() => verifyModelFiles(directory)).toThrow(/missing tokenizer.json/);
  });

  it("are refused when one is not the pinned file", () => {
    const directory = scratch();
    fill(directory);
    expect(() => verifyModelFiles(directory)).toThrow(/not the pinned file/);
  });

  it("name the revision in the model id, so a new revision embeds everything again", () => {
    expect(localModel.id).toBe(`bge-small-en-v1.5-q8@${localModel.revision.slice(0, 12)}`);
  });

  it("are pinned by a full SHA-256 each, at a commit rather than a branch", () => {
    expect(localModel.revision).toMatch(/^[0-9a-f]{40}$/);
    for (const hash of Object.values(localModel.files)) expect(hash).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe("loading the model", () => {
  // The first call loads the model runtime, which takes seconds on a busy machine; the limit is for
  // that load, not for anything this test checks.
  const runtimeLoad = 30_000;

  it(
    "never fetches, even when the files are not there",
    async () => {
      const fetcher = vi.fn(async () => {
        throw new Error("A fetch was attempted.");
      });
      vi.stubGlobal("fetch", fetcher);
      await expect(openExtractor(scratch())).rejects.toThrow();
      expect(fetcher).not.toHaveBeenCalled();
    },
    runtimeLoad,
  );

  it("checks the hashes before the runtime opens anything", async () => {
    await expect(loadLocalEmbedder(scratch())).rejects.toThrow(/embeddings:fetch/);
  });
});

describe("fetching the model", () => {
  const response = (status: number, body = "", location?: string) =>
    new Response(status >= 300 && status < 400 ? null : body, {
      status,
      headers: location ? { location } : {},
    });

  it("asks only for the pinned revision on the official host", () => {
    for (const file of Object.keys(localModel.files)) {
      const url = fileUrl(file);
      expect(url.origin).toBe("https://huggingface.co");
      expect(url.pathname).toContain(`/resolve/${localModel.revision}/`);
    }
    expect(isOfficialHost(new URL("https://cdn-lfs.hf.co/x"))).toBe(true);
    expect(isOfficialHost(new URL("https://cdn-lfs.huggingface.co/x"))).toBe(true);
    expect(isOfficialHost(new URL("https://evilhuggingface.co/x"))).toBe(false);
    expect(isOfficialHost(new URL("http://huggingface.co/x"))).toBe(false);
    expect(isOfficialHost(new URL("https://huggingface.co.example.com/x"))).toBe(false);
    expect(isOfficialHost(new URL("https://evilhf.co/x"))).toBe(false);
  });

  it("refuses a redirect off the official host", async () => {
    const directory = scratch();
    const fetcher = vi.fn(async () => response(302, "", "https://example.com/model"));
    await expect(fetchModel(directory, fetcher as typeof fetch)).rejects.toThrow(
      /off the model host/,
    );
    expect(existsSync(modelFolder(directory))).toBe(false);
  });

  it("keeps nothing when a file does not match its hash", async () => {
    const directory = scratch();
    const fetcher = vi.fn(async () => response(200, "not the model"));
    await expect(fetchModel(directory, fetcher as typeof fetch)).rejects.toThrow(/pinned hash/);
    expect(existsSync(modelFolder(directory))).toBe(false);
  });

  it("keeps a file whose hash matches, after following the host's own redirect", async () => {
    const directory = scratch();
    const first = Object.keys(localModel.files)[0]!;
    const body = "pinned";
    const pinned = { ...localModel.files };
    // The real hashes cannot be met offline, so this checks the path with one rewritten pin.
    (localModel as { files: Record<string, string> }).files = {
      [first]: createHash("sha256").update(body).digest("hex"),
    };
    try {
      const fetcher = vi.fn(async (url: URL | string) =>
        String(url).includes("huggingface.co")
          ? response(302, "", "https://cas-bridge.xethub.hf.co/file")
          : response(200, body),
      );
      await fetchModel(directory, fetcher as unknown as typeof fetch);
      expect(readFileSync(join(modelFolder(directory), first), "utf8")).toBe(body);
      expect(readdirSync(modelFolder(directory))).toEqual([first]);
    } finally {
      (localModel as { files: Record<string, string> }).files = pinned;
    }
  });
});

describe("the model's installation and fetch", () => {
  const root = process.cwd();

  it("skips the runtime's GPU download at install", () => {
    const npmrc = readFileSync(join(root, ".npmrc"), "utf8");
    expect(npmrc).toMatch(/^onnxruntime-node-install=skip$/m);
  });

  it("has no GPU provider installed beside the runtime", () => {
    const runtime = join(root, "node_modules", "onnxruntime-node", "bin");
    const files = existsSync(runtime) ? readdirSync(runtime, { recursive: true }).map(String) : [];
    expect(files.filter((file) => /providers_(cuda|tensorrt)/.test(file))).toEqual([]);
  });

  it("is fetched only by its own command, never by an install, a test or CI", () => {
    const { scripts } = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as {
      scripts: Record<string, string>;
    };
    const callers = Object.entries(scripts)
      .filter(([, command]) => /embeddings[:/]fetch/.test(command))
      .map(([name]) => name);
    expect(callers).toEqual(["embeddings:fetch"]);
    const workflows = join(root, ".github", "workflows");
    for (const file of existsSync(workflows) ? readdirSync(workflows) : []) {
      expect(readFileSync(join(workflows, file), "utf8")).not.toMatch(/embeddings[:/]fetch/);
    }
  });
});

// Run only where the model has been fetched by hand; CI never has it.
const modelDirectory = process.env.EMBEDDING_MODEL_DIR || join(process.cwd(), ".models");
describe.skipIf(!existsSync(modelFolder(modelDirectory)))("the local model", () => {
  it("gives unit-length vectors, nearer for a question and its answer", async () => {
    const embedder = await loadLocalEmbedder(modelDirectory);
    const [answer, other] = await embedder.embedPassages([
      "Annual leave\n\nYou get 25 days of annual leave a year.",
      "Kitchen\n\nCleaners come every evening.",
    ]);
    const question = await embedder.embedQuery("how many holiday days do I have");
    expect(Math.hypot(...question)).toBeCloseTo(1, 4);
    expect(answer).toHaveLength(localModel.dimensions);
    expect(cosine(question, answer!)).toBeGreaterThan(cosine(question, other!));
  }, 60_000);
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
