/**
 * Brief files: reading `briefs/` (A10 B1–B8, bug-forge E). The rules of one file are
 * `@bit/prompts`' `parseBriefFile`, shared with the web's help panel and preview; this module
 * is the folder: every `*.md` file directly in it, and a moment two files name.
 *
 * Reading never writes. Seeding is `seedAgentFolder` (`agentFiles.ts`): it writes only into a
 * folder with no `.md` file, each file exclusively, never over one.
 */
import { readFileSync, readdirSync, statSync } from "node:fs";
import { isAbsolute, join } from "node:path";

import type { BriefFileProblem } from "@bit/contracts";
import { parseBriefFile, type ParsedBrief } from "@bit/prompts";

/** What reading `briefs/` found. */
export type BriefFolderRead =
  | {
      readonly _tag: "read";
      /** One brief per moment: the files bit can use. */
      readonly briefs: readonly ParsedBrief[];
      readonly problems: readonly BriefFileProblem[];
      /** Moments two or more usable files name, with those files: neither is used. */
      readonly claimed: ReadonlyMap<string, readonly string[]>;
      /** How many `.md` files the folder holds, valid or not. */
      readonly markdownFiles: number;
    }
  | { readonly _tag: "unreadable"; readonly detail: string };

/**
 * Reads every `*.md` file directly in `folder`. A file bit cannot use is listed with why
 * (and the moment it names, when it names one); two files naming one moment are both listed,
 * and neither is used — which one is meant is the operator's to say.
 */
export const readBriefFolder = (folder: string): BriefFolderRead => {
  if (!isAbsolute(folder))
    return {
      _tag: "unreadable",
      detail: `'${folder}' is not an absolute path`,
    };
  let names: string[];
  try {
    if (!statSync(folder).isDirectory())
      return { _tag: "unreadable", detail: `'${folder}' is not a folder` };
    names = readdirSync(folder)
      .filter((name) => name.endsWith(".md"))
      .sort();
  } catch (cause) {
    const code = (cause as { code?: string }).code;
    return {
      _tag: "unreadable",
      detail:
        code === "ENOENT"
          ? `'${folder}' does not exist`
          : `'${folder}' could not be read (${code ?? String(cause)})`,
    };
  }
  const parsed: ParsedBrief[] = [];
  const problems: BriefFileProblem[] = [];
  let markdownFiles = 0;
  for (const file of names) {
    let text: string;
    try {
      const path = join(folder, file);
      if (!statSync(path).isFile()) continue;
      markdownFiles += 1;
      text = readFileSync(path, "utf8");
    } catch (cause) {
      problems.push({
        file,
        problem: `could not be read (${(cause as { code?: string }).code ?? String(cause)})`,
        moment: null,
      });
      continue;
    }
    const one = parseBriefFile(file, text);
    if ("problem" in one)
      problems.push({ file, problem: one.problem, moment: one.moment ?? null });
    else parsed.push(one);
  }
  const byMoment = new Map<string, string[]>();
  for (const brief of parsed)
    byMoment.set(brief.moment, [
      ...(byMoment.get(brief.moment) ?? []),
      brief.file,
    ]);
  const briefs: ParsedBrief[] = [];
  const claimed = new Map<string, readonly string[]>();
  for (const brief of parsed) {
    const files = byMoment.get(brief.moment) ?? [];
    if (files.length > 1) {
      claimed.set(brief.moment, files);
      const others = files.filter((file) => file !== brief.file);
      problems.push({
        file: brief.file,
        problem: `two files for one moment: ${others.join(", ")} ${others.length === 1 ? "names" : "name"} ${brief.moment} too. Neither is used until one changes.`,
        moment: brief.moment,
      });
    } else briefs.push(brief);
  }
  problems.sort((a, b) => a.file.localeCompare(b.file));
  return { _tag: "read", briefs, problems, claimed, markdownFiles };
};
