/**
 * Agent definition files: reading a folder, and seeding one (goal port slice F).
 *
 * A file is `*.md` with YAML front matter — `name`, `role`, `description` — and its body is
 * the agent's persona. Nothing else in the front matter is read: a `model` or `tools` key is
 * refused rather than ignored, so a file cannot look as if it chose either (the pill picks
 * the model; the role, in code, decides the tools and the credential).
 *
 * **A folder is read only when the operator asks** (Refresh, or a new path): this module is
 * the read, `agentSets.ts` keeps what it found. Reading never writes, and seeding never
 * overwrites: a folder that already exists is the operator's and bit writes nothing into it.
 */
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  statSync,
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
import type { AgentFileSpec } from "@bit/prompts";
import { Schema } from "effect";

/** One agent of a loaded set: its fields and its persona, and the file it came from. */
export interface LoadedAgent extends AgentFileSpec {
  readonly file: string;
}

/** What reading a folder found. */
export type FolderRead =
  | {
      readonly _tag: "read";
      readonly agents: readonly LoadedAgent[];
      readonly problems: readonly AgentFileProblem[];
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
        "no front matter: the file must start with a line '---', then name, role and description, then '---'",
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
      problem: `role ${typeof role === "string" ? `'${role}' is not one of bit's roles` : "is missing"}: worker, challenger, main, goal or importer`,
    };
  if (typeof description !== "string" || description.trim() === "")
    return { problem: "description is missing" };
  const oneLine = description.trim().replace(/\s+/g, " ");
  if (oneLine.length > MAX_AGENT_DESCRIPTION_CHARS)
    return {
      problem: `description is ${String(oneLine.length)} characters; at most ${String(MAX_AGENT_DESCRIPTION_CHARS)}`,
    };
  const persona = (match[2] ?? "").trim();
  if (persona === "")
    return { problem: "the body is empty: it is the agent's persona" };
  return { name, role, description: oneLine, persona, file };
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
  for (const file of names) {
    let text: string;
    try {
      const path = join(folder, file);
      if (!statSync(path).isFile()) continue;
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
  const counts = new Map<string, number>();
  for (const agent of parsed)
    counts.set(agent.name, (counts.get(agent.name) ?? 0) + 1);
  const agents: LoadedAgent[] = [];
  for (const agent of parsed) {
    if ((counts.get(agent.name) ?? 0) > 1) {
      problems.push({
        file: agent.file,
        problem: `the name '${agent.name}' is used by ${String(counts.get(agent.name))} files: none of them is offered until one name is left`,
      });
    } else agents.push(agent);
  }
  problems.sort((a, b) => a.file.localeCompare(b.file));
  return { _tag: "read", agents, problems };
};

/** One agent as a file's text: front matter, then the persona. `comment` goes in as YAML comments. */
export const agentFileText = (
  agent: AgentFileSpec,
  comment?: readonly string[],
): string =>
  [
    "---",
    ...(comment ?? []).map((line) => `# ${line}`),
    `name: ${agent.name}`,
    `role: ${agent.role}`,
    `description: ${JSON.stringify(agent.description)}`,
    "---",
    "",
    agent.persona.trim(),
    "",
  ].join("\n");

/** Where a target's own agent definitions folder is: its workspace's, else its data folder's. */
export const defaultAgentFolder = (input: {
  readonly workspacePath: string | undefined;
  readonly dataDirectory: string;
}): string =>
  join(input.workspacePath ?? input.dataDirectory, AGENT_FOLDER_NAME);

/**
 * Makes `folder` and writes `files` into it — **only when the folder does not exist yet**.
 * An existing folder is the operator's: nothing is written into it, whatever it holds.
 * Each file is written exclusively, so even a folder made between the check and the write
 * keeps what it has. Throws on a filesystem failure; the caller says what it was.
 */
export const seedAgentFolder = (
  folder: string,
  files: readonly { readonly file: string; readonly text: string }[],
): "seeded" | "exists" => {
  if (existsSync(folder)) return "exists";
  mkdirSync(folder, { recursive: true });
  for (const { file, text } of files) {
    try {
      writeFileSync(join(folder, file), text, { flag: "wx" });
    } catch (cause) {
      if ((cause as { code?: string }).code !== "EEXIST") throw cause;
    }
  }
  return "seeded";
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
