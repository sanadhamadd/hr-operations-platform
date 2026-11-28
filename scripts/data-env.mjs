// Makes sure the local MongoDB container has a root password of its own.
//
// The password lives in .env.data at the repository root, which Git ignores. It is not kept in
// .env, because Next.js loads .env into the application's environment, and the root password
// must never reach the application. The first run generates it; later runs check it. Nothing
// here ever prints the password or the file's contents.
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const fileName = ".env.data";
const key = "MONGODB_ROOT_PASSWORD";
const minimumLength = 24;

const path = join(process.cwd(), fileName);

if (!existsSync(path)) {
  const password = randomBytes(32).toString("base64url");
  writeFileSync(path, `${key}=${password}\n`, { mode: 0o600, flag: "wx" });
  console.log(`Created ${fileName} with a new local MongoDB root password.`);
  process.exit(0);
}

const line = readFileSync(path, "utf8")
  .split(/\r?\n/)
  .find((entry) => entry.startsWith(`${key}=`));
const value = line?.slice(key.length + 1);

if (!value || value.length < minimumLength || /\s/.test(value)) {
  console.error(
    `${key} in ${fileName} must be at least ${minimumLength} characters without spaces. ` +
      `Delete ${fileName} to generate a new one.`,
  );
  process.exit(1);
}
