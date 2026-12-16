import { createHash } from "node:crypto";
import { mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { localModel } from "./index";
import { modelFolder } from "./local";

/*
 * `npm run embeddings:fetch`: fetches the local model's files once, by hand. It is never run by an
 * install, a test, the evaluation or CI. Each file comes from the model's pinned revision on the
 * official model host, following a redirect only to that host's own file servers, and is kept
 * only if its hash is the one localModel records; anything else is deleted and the fetch fails.
 */

const host = "huggingface.co";
/** The host's own subdomains and file servers, which its download links redirect to. */
const officialSuffixes = [".huggingface.co", ".hf.co"];

/** Whether `url` is on the model host, its subdomains or its file servers, over https. */
export function isOfficialHost(url: URL): boolean {
  return (
    url.protocol === "https:" &&
    (url.hostname === host || officialSuffixes.some((suffix) => url.hostname.endsWith(suffix)))
  );
}

/** Where a file of the pinned revision is downloaded from. */
export function fileUrl(file: string): URL {
  return new URL(`https://${host}/${localModel.repository}/resolve/${localModel.revision}/${file}`);
}

async function download(file: string, fetcher: typeof fetch): Promise<Buffer> {
  let url = fileUrl(file);
  for (let hops = 0; hops < 3; hops++) {
    const response = await fetcher(url, { redirect: "manual" });
    if (response.status >= 300 && response.status < 400) {
      const next = new URL(response.headers.get("location") ?? "", url);
      if (!isOfficialHost(next)) throw new Error(`${file} redirects off the model host.`);
      url = next;
      continue;
    }
    if (!response.ok) throw new Error(`${file} could not be fetched (HTTP ${response.status}).`);
    return Buffer.from(await response.arrayBuffer());
  }
  throw new Error(`${file} redirects too many times.`);
}

/**
 * Fetches every file into `directory`. A file is written beside its final name and moved there
 * only once its hash matches, so a partial or wrong file never takes the place of a good one.
 */
export async function fetchModel(directory: string, fetcher: typeof fetch = fetch): Promise<void> {
  const folder = modelFolder(directory);
  for (const [file, expected] of Object.entries(localModel.files)) {
    const bytes = await download(file, fetcher);
    const actual = createHash("sha256").update(bytes).digest("hex");
    if (actual !== expected) {
      throw new Error(`${file} does not match its pinned hash; nothing was kept.`);
    }
    const target = join(folder, file);
    const partial = `${target}.partial`;
    mkdirSync(dirname(target), { recursive: true });
    try {
      writeFileSync(partial, bytes);
      renameSync(partial, target);
    } finally {
      rmSync(partial, { force: true });
    }
    console.log(`${file}: ${bytes.length} bytes, hash checked.`);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const directory = process.env.EMBEDDING_MODEL_DIR || join(process.cwd(), ".models");
  fetchModel(directory).then(
    () => console.log(`The embedding model is in ${directory}.`),
    (error: unknown) => {
      console.error(
        `The embedding model was not fetched: ${error instanceof Error ? error.message : error}`,
      );
      process.exitCode = 1;
    },
  );
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
