import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// This file sits one level below the package root in both src/ and dist/.
export const PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

export const PACKAGE_VERSION: string = JSON.parse(
  readFileSync(resolve(PACKAGE_ROOT, "package.json"), "utf-8")
).version;
