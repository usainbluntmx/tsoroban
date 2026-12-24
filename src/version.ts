import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const pkgPath = join(here, "..", "..", "package.json");

export const VERSION: string = (
  JSON.parse(readFileSync(pkgPath, "utf8")) as { version: string }
).version;
