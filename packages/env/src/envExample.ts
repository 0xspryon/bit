/**
 * The repository's `.env.example`, rendered from the catalogue.
 *
 * Generated rather than written, so it cannot fall behind: `envExample.test.ts` compares
 * the committed file with this output, and `bun run --cwd packages/env env:example`
 * rewrites it. Every line is commented out, so copying the file to `.env` changes nothing
 * until a line is uncommented — an empty value would read as unset anyway, but a reader
 * should not have to know that.
 */
import { ENTRIES, type EnvEntry } from "./catalogue";
import { expectedOf, shownDefault } from "./load";

const block = (entry: EnvEntry<unknown>): string => {
  const fallback = shownDefault(entry);
  const notes = [
    expectedOf(entry.type),
    fallback === undefined ? "no default" : `default ${fallback}`,
    ...(entry.secret ? ["secret: deleted from the environment once read"] : []),
  ];
  return [
    `# ${entry.description}`,
    `# ${notes.join("; ")}.`,
    `# ${entry.name}=`,
  ].join("\n");
};

export const renderEnvExample = (): string =>
  [
    "# Every environment variable bit reads. Generated from packages/env/src/catalogue.ts",
    "# by `bun run --cwd packages/env env:example`; edit the catalogue, not this file.",
    "#",
    "# Unset (or empty) means the default. A value that does not read as its type stops",
    "# startup with a sentence naming the variable. None of these is passed to an agent.",
    "",
    ENTRIES.map(block).join("\n\n"),
    "",
  ].join("\n");
