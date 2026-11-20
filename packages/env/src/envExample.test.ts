import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { ENV_NAMES } from "./catalogue";
import { renderEnvExample } from "./envExample";

const committed = readFileSync(
  join(import.meta.dir, "..", "..", "..", ".env.example"),
  "utf8",
);

describe(".env.example", () => {
  test("is what the catalogue renders, so it cannot fall behind", () => {
    // On failure: `bun run --cwd packages/env env:example`, then commit the file.
    expect(committed).toBe(renderEnvExample());
  });

  test("lists every variable, commented out", () => {
    for (const name of ENV_NAMES) {
      expect(committed).toContain(`\n# ${name}=\n`);
    }
  });
});
