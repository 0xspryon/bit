/**
 * Agent definition files: reading `agents/`, and seeding it (goal port slice F; A10 T2–T4,
 * bug-forge D).
 *
 * A file is `*.md` with YAML front matter — `name`, `role`, `description` — and its body is
 * the agent's standing instructions, its system prompt. Nothing else in the front matter is
 * read: a `model` or `tools` key is refused rather than ignored, so a file cannot look as if
 * it chose either (the pill picks the model; the role, in code, decides the tools and the
 * credential). Comment lines (`# …`) in the front matter are kept for the read-only view.
 *
 * **A folder is read only by a scan** (10 s after launch, Refresh, a new path): this module
 * is the read, `agentSets.ts` keeps what it found. Reading never writes; seeding writes only
 * into an `agents/` folder with no `.md` file, and each file exclusively, never over one.
 */
import {
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { isAbsolute, join } from "node:path";

import {
  AGENT_FOLDER_NAME,
  AGENT_NAME,
  MAX_AGENT_DESCRIPTION_CHARS,
  PromptRole,
  type AgentFileProblem,
} from "@bit/contracts";
import { agentFileText, type AgentFileSpec } from "@bit/prompts";
import { Schema } from "effect";

export { agentFileText };

/** One agent read from a file: its fields, its body, the file and the file's whole text. */
export interface LoadedAgent extends AgentFileSpec {
  readonly file: string;
  /** The file's text as read, for the hashes and the read-only view. */
  readonly text: string;
}

/** What reading a folder found. */
export type FolderRead =
  | {
      readonly _tag: "read";
      readonly agents: readonly LoadedAgent[];
      readonly problems: readonly AgentFileProblem[];
      /** Names two or more files claim, with those files: none of them is offered. */
      readonly claimed: ReadonlyMap<string, readonly string[]>;
      /** How many `.md` files the folder holds, valid or not. */
      readonly markdownFiles: number;
    }
  | { readonly _tag: "unreadable"; readonly detail: string };

const isRole = Schema.is(PromptRole);

/** The keys a file's front matter may hold. */
const KEYS = new Set(["name", "role", "description"]);

/** One file's text, as an agent or as the reason it is not one. */
export const parseAgentFile = (
  file: string,
  text: string,
): LoadedAgent | { readonly problem: string } => {
  const unmarked = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const normalised = unmarked.replace(/\r\n/g, "\n");
  const match = /^---\n([\s\S]*?)\n---(?:\n|$)([\s\S]*)$/.exec(normalised);
  if (match === null)
    return {
      problem:
        "no front matter: a definition starts with front matter naming its name, role and description",
    };
  let front: unknown;
  try {
    front = Bun.YAML.parse(match[1] ?? "");
  } catch (cause) {
    return {
      problem: `the front matter is not valid YAML: ${cause instanceof Error ? cause.message : String(cause)}`,
    };
  }
  if (front === null || typeof front !== "object" || Array.isArray(front))
    return { problem: "the front matter is not a set of keys" };
  const fields = front as Record<string, unknown>;
  const extra = Object.keys(fields).filter((key) => !KEYS.has(key));
  if (extra.length > 0)
    return {
      problem: `the front matter names ${extra.map((key) => `'${key}'`).join(", ")}, which a file cannot set: only name, role and description (the model is the pill's, the tools are the role's)`,
    };
  const { name, role, description } = fields;
  if (typeof name !== "string" || !AGENT_NAME.test(name))
    return {
      problem: `name ${typeof name === "string" ? `'${name}'` : "is missing or not text"}: a name is a–z, 0–9 and hyphens, at most 64, with no hyphen first or last`,
    };
  if (typeof role !== "string" || !isRole(role))
    return {
      problem:
        typeof role === "string"
          ? `role '${role}': a role is importer, goal, main, challenger, worker, triager, report_reviewer, main_evaluator, worker_evaluator or butler`
          : "no role: front matter needs name, role and description",
    };
  if (typeof description !== "string" || description.trim() === "")
    return {
      problem: "no description: front matter needs name, role and description",
    };
  const oneLine = description.trim().replace(/\s+/g, " ");
  if (oneLine.length > MAX_AGENT_DESCRIPTION_CHARS)
    return {
      problem: `description is ${String(oneLine.length)} characters; at most ${String(MAX_AGENT_DESCRIPTION_CHARS)}`,
    };
  const persona = (match[2] ?? "").trim();
  if (persona === "")
    return {
      problem: "the body is empty: it is the agent's standing instructions",
    };
  return { name, role, description: oneLine, persona, file, text };
};

/**
 * Reads every `*.md` file directly in `folder`. A file that is not an agent is listed with
 * why; every file sharing a name with another is listed too, and none of them is offered —
 * which one is meant is the operator's to say.
 */
export const readAgentFolder = (folder: string): FolderRead => {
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
  const parsed: LoadedAgent[] = [];
  const problems: AgentFileProblem[] = [];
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
      });
      continue;
    }
    const one = parseAgentFile(file, text);
    if ("problem" in one) problems.push({ file, problem: one.problem });
    else parsed.push(one);
  }
  const byName = new Map<string, string[]>();
  for (const agent of parsed)
    byName.set(agent.name, [...(byName.get(agent.name) ?? []), agent.file]);
  const agents: LoadedAgent[] = [];
  const claimed = new Map<string, readonly string[]>();
  for (const agent of parsed) {
    const files = byName.get(agent.name) ?? [];
    if (files.length > 1) {
      claimed.set(agent.name, files);
      const others = files.filter((file) => file !== agent.file);
      const first = files[0] === agent.file;
      problems.push({
        file: agent.file,
        problem: `duplicate name '${agent.name}': ${others.join(", ")} ${others.length === 1 ? "claims" : "claim"} it too.${first ? " Neither is offered until one changes." : ""}`,
      });
    } else agents.push(agent);
  }
  problems.sort((a, b) => a.file.localeCompare(b.file));
  return {
    _tag: "read",
    agents,
    problems,
    claimed,
    markdownFiles,
  };
};

/**
 * The `.md` files directly in `folder` — the old layout's, outside `agents/` — by name. bit
 * does not read them (no migration); Agents says they are ignored. Empty when the folder
 * cannot be listed: that is said elsewhere.
 */
export const topLevelMarkdown = (folder: string): readonly string[] => {
  try {
    return readdirSync(folder, { withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.endsWith(".md"))
      .map((entry) => entry.name)
      .sort();
  } catch {
    return [];
  }
};

/** Where a target's own agent definitions folder is: its workspace's, else its data folder's. */
export const defaultAgentFolder = (input: {
  readonly workspacePath: string | undefined;
  readonly dataDirectory: string;
}): string =>
  join(input.workspacePath ?? input.dataDirectory, AGENT_FOLDER_NAME);

/**
 * Seeds `agents/` (A10 T4): makes it if needed and, **only when it holds no `.md` file**,
 * writes `files` into it. A folder holding any `.md` file — valid or not — is the
 * operator's, and nothing is written. Each file is written exclusively, so a file made
 * between the check and the write is kept. Answers the files written (empty: not seeded).
 * Throws on a filesystem failure; the caller says what it was.
 */
export const seedAgentFolder = (
  folder: string,
  files: readonly { readonly file: string; readonly text: string }[],
): readonly string[] => {
  mkdirSync(folder, { recursive: true });
  if (readdirSync(folder).some((name) => name.endsWith(".md"))) return [];
  const written: string[] = [];
  for (const { file, text } of files) {
    try {
      writeFileSync(join(folder, file), text, { flag: "wx" });
      written.push(file);
    } catch (cause) {
      if ((cause as { code?: string }).code !== "EEXIST") throw cause;
    }
  }
  return written;
};

/**
 * bit's default definitions that were added after folders already existed (findings loop
 * F4: the triager; surface tree ST3b-1: the butler; F6b: the report reviewer; round fallback1:
 * the main agent evaluator; workerfb1: the worker evaluator). {@link seedAgentFolder} writes nothing into a folder that holds
 * any `.md` file, so a target that predates one of these would never get it — and a goal's
 * settings name it by default.
 */
export const LATER_DEFAULT_NAMES: readonly string[] = [
  "triager",
  "butler",
  // Findings loop F6b: a goal's settings name the report reviewer by default.
  "report-reviewer",
  // Round fallback1: a goal that names a fallback main agent names it by default.
  "main-agent-evaluator",
  // Round workerfb1: and one that names a fallback worker, the worker evaluator.
  "worker-evaluator",
];

/**
 * Writes each of `files` into `folder` **only where no file of that name is there**, each
 * exclusively, and never over anything: the one write bit makes into a folder that already
 * holds definitions, for a default that did not exist when the folder was seeded. The
 * caller passes only defaults the target has no record of, so a definition the operator
 * removed on purpose stays removed for as long as its record is kept. Answers the files
 * written. Throws on a filesystem failure; the caller says what it was.
 */
export const seedLaterDefaults = (
  folder: string,
  files: readonly { readonly file: string; readonly text: string }[],
): readonly string[] => {
  const written: string[] = [];
  for (const { file, text } of files) {
    try {
      writeFileSync(join(folder, file), text, { flag: "wx" });
      written.push(file);
    } catch (cause) {
      if ((cause as { code?: string }).code !== "EEXIST") throw cause;
    }
  }
  return written;
};

/**
 * Brings each of `files` up to bit's newer default text **only while the file still holds
 * what bit seeded** (Follow-ups L, fui R1-n2): `asSeeded` is asked of the text read now, just
 * before the write, so a file the operator edited is never written. The write goes to a
 * temporary file beside it and is renamed over it, so a reader never sees half a file. A file
 * that is gone is skipped.
 *
 * A file bit cannot read, write or rename is **skipped too** and the scan goes on (Follow-ups
 * M, ful R1-L3): one unreadable older default once made the whole agents scan unusable — the
 * last records kept and a new custom file not loaded — where before only that file was not
 * offered. The file is left as it was, its temporary copy removed if one was written, and
 * the caller logs `skipped`. Answers the files written and the ones skipped, with why.
 */
export const refreshSeededFiles = (
  folder: string,
  files: readonly {
    readonly file: string;
    readonly text: string;
    readonly asSeeded: (text: string) => boolean;
  }[],
): {
  readonly written: readonly string[];
  readonly skipped: readonly {
    readonly file: string;
    readonly detail: string;
  }[];
} => {
  const written: string[] = [];
  const skipped: { file: string; detail: string }[] = [];
  for (const { file, text, asSeeded } of files) {
    const path = join(folder, file);
    const temporary = join(folder, `.${file}.bit-refresh`);
    let wroteTemporary = false;
    try {
      let now: string;
      try {
        now = readFileSync(path, "utf8");
      } catch (cause) {
        if ((cause as { code?: string }).code === "ENOENT") continue;
        throw cause;
      }
      if (!asSeeded(now)) continue;
      wroteTemporary = true;
      writeFileSync(temporary, text);
      renameSync(temporary, path);
      written.push(file);
    } catch (cause) {
      skipped.push({ file, detail: String(cause) });
      if (wroteTemporary)
        try {
          unlinkSync(temporary);
        } catch {
          // Never written, or renamed already: nothing is left behind.
        }
    }
  }
  return { written, skipped };
};

/**
 * A copy written beside a taken file is a second agent, so it gets a name of its own —
 * `<name>-from-bit-N`, shortened to fit {@link AGENT_NAME} — or the folder would refuse both
 * it and the operator's file as a duplicate name (fix 1, F review L2).
 */
const renamedCopy = (text: string, attempt: number): string => {
  const suffix = `-from-bit-${String(attempt)}`;
  return text.replace(
    /^name: (.+)$/m,
    (_line, name: string) =>
      `name: ${name
        .trim()
        .slice(0, 64 - suffix.length)
        .replace(/-+$/, "")}${suffix}`,
  );
};

/**
 * Writes `files` into `folder`, making it if needed, **never over an existing file**: a name
 * taken already is written as `<stem>.from-bit-<n>.md` instead (the migration path's export,
 * which must lose nothing and overwrite nothing). Answers the file names actually written.
 */
export const writeNewAgentFiles = (
  folder: string,
  files: readonly { readonly file: string; readonly text: string }[],
): readonly string[] => {
  mkdirSync(folder, { recursive: true });
  const written: string[] = [];
  for (const { file, text } of files) {
    const stem = file.replace(/\.(md|txt)$/, "");
    const extension = file.slice(stem.length) || ".md";
    for (let attempt = 0; ; attempt += 1) {
      const name =
        attempt === 0
          ? file
          : `${stem}.from-bit-${String(attempt)}${extension}`;
      try {
        writeFileSync(
          join(folder, name),
          attempt === 0 || extension !== ".md"
            ? text
            : renamedCopy(text, attempt),
          { flag: "wx" },
        );
        written.push(name);
        break;
      } catch (cause) {
        if ((cause as { code?: string }).code !== "EEXIST") throw cause;
      }
    }
  }
  return written;
};
