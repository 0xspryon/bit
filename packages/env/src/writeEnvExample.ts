/**
 * Writes `.env.example` at the repository root from the catalogue.
 *
 * `bun run --cwd packages/env env:example`. The test beside it fails until this has been
 * run after a catalogue change.
 */
import { writeFileSync } from "node:fs";
import { join } from "node:path";

import { renderEnvExample } from "./envExample";

const target = join(import.meta.dir, "..", "..", "..", ".env.example");
writeFileSync(target, renderEnvExample());
console.log(`wrote ${target}`);
