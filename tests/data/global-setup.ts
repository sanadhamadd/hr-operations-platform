import type { TestProject } from "vitest/node";

import { createMongoClient } from "@/lib/data/internal/connection";

import { rootUrlFromEnvironment } from "./environment";

declare module "vitest" {
  export interface ProvidedContext {
    mongoRootUrl: string;
  }
}

const timeoutMs = 120_000;

/** Waits until the container accepts the root user and has a writable primary. */
export default async function setup(project: TestProject) {
  const rootUrl = rootUrlFromEnvironment();
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;

  while (Date.now() < deadline) {
    const client = createMongoClient(rootUrl, { serverSelectionTimeoutMS: 2_000 });
    try {
      const hello = await client.db("admin").command({ hello: 1 });
      if (hello.isWritablePrimary) {
        project.provide("mongoRootUrl", rootUrl);
        return;
      }
    } catch (error) {
      lastError = error;
    } finally {
      await client.close();
    }
    await new Promise((resolve) => setTimeout(resolve, 1_000));
  }

  throw new Error(
    `MongoDB was not ready within ${timeoutMs / 1000} s. Start it with \`npm run data:start\`.`,
    { cause: lastError },
  );
}
