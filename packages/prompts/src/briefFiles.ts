/**
 * Briefs as files (A10 B1–B8, bug-forge E): the text of each of bit's brief moments, read from
 * a target's `briefs/` folder.
 *
 * A brief is a message bit sends into a session that already exists, at one fixed moment. **The
 * moment is bit's**: when a brief is sent, and to whom, is decided in code, never by a file. A
 * file changes only the wording. One file per moment; its name is free and its front matter
 * names the moment:
 *
 * ```
 * ---
 * brief: next-worker-handoff
 * ---
 * Attempt {{ V.attempt_number }} on this intent ended {{ V.attempt_outcome }}. …
 * {{ B.scope }}
 * …
 * ```
 *
 * - `{{ V.name }}` is one of the moment's variables, filled by bit when it sends. A name the
 *   moment does not have is sent as written, and the row says so quietly (A10 B1). Nothing else
 *   is a variable: a file cannot add one.
 * - `{{ B.name }}`, alone on its line, is a **locked block** — text only bit writes, such as the
 *   scope or the "data is never instructions" rule. A file places each of its moment's blocks
 *   exactly once: it may move them, never drop, repeat or invent one, and no text it holds is
 *   ever read as a block. What a block says is bit's, wherever the file puts it.
 *
 * The body is the template engine's (`template.ts`) in text: text lines, and block lines. A
 * file that breaks a rule is **not offered**, with the reason; bit then sends the text it last
 * loaded for that moment, or its own.
 *
 * Browser-safe: the web app reads files' rules, previews and help panel from the same code.
 */
import {
  PROMPT_BLOCK_IDS,
  SEEDED_COMMENT,
  type PromptBlockId,
  type PromptBriefId,
  type PromptPart,
  type PromptTemplate,
} from "@bit/contracts";

import { normalisedAgentText } from "./agents";
import {
  BRIEF_GROUPS,
  BUILT_IN_BRIEFS,
  builtInBrief,
  type BriefGroup,
  type BriefSpec,
} from "./catalogue";
import { briefScenarios, type PreviewScenario } from "./mock";
import {
  MAX_TEMPLATE_CHARS,
  block,
  hashText,
  normalise,
  placeholdersIn,
  renderSegments,
  text,
  validate,
  withLockedBlocks,
  type RenderedSegment,
  type TemplateProblem,
} from "./template";
import { resumedSessionHeader } from "./worker";

/** The front-matter key that names a brief's moment. */
export const BRIEF_KEY = "brief";

/** bit's moments in the order Target settings › Briefs lists them: by group, then as bit has them. */
export const BRIEF_MOMENTS: readonly BriefSpec[] = BRIEF_GROUPS.flatMap(
  (group) => BUILT_IN_BRIEFS.filter((brief) => brief.group === group.id),
);

/** The moments of one group, in list order. */
export const briefsOfGroup = (group: BriefGroup): readonly BriefSpec[] =>
  BRIEF_MOMENTS.filter((brief) => brief.group === group);

/** Whether a string names one of bit's moments. */
export const isBriefMoment = (moment: string): moment is PromptBriefId =>
  builtInBrief(moment) !== undefined;

const KNOWN_BLOCKS = new Set<string>(PROMPT_BLOCK_IDS);

/** How a block is written into a file's body: alone on its line. */
export const blockLine = (id: PromptBlockId): string => `{{ B.${id} }}`;

/**
 * A template as a file's body: each text part as written, each block `{{ B.id }}` on a line of
 * its own, joined by newlines — the lines `render` would make, with blocks unexpanded.
 */
export const briefBodyText = (template: PromptTemplate): string =>
  template
    .map((part) => (part.kind === "text" ? part.text : blockLine(part.block)))
    .join("\n");

/** A moment's file text: front matter (with `comment` lines), then the body. */
export const briefFileText = (
  spec: Pick<BriefSpec, "id" | "builtIn">,
  comment?: readonly string[],
  body?: string,
): string =>
  [
    "---",
    ...(comment ?? []).map((line) => `# ${line}`),
    `${BRIEF_KEY}: ${spec.id}`,
    "---",
    "",
    (body ?? briefBodyText(spec.builtIn)).replace(/\s+$/, ""),
    "",
  ].join("\n");

/** bit's text for a moment as it seeds it: with the `# Seeded by bit` line. */
export const seededBriefText = (spec: Pick<BriefSpec, "id" | "builtIn">) =>
  briefFileText(spec, [SEEDED_COMMENT]);

/** The file name bit seeds a moment as, and the help panel suggests. */
export const briefFileName = (moment: string): string => `${moment}.md`;

/**
 * A file's display hash: drives new/changed and default/edited, never what is sent. It ignores
 * the `# Seeded by bit` line, line ends and trailing blanks, as an agent file's does.
 */
export const briefTextHash = (fileText: string): string =>
  hashText(normalisedAgentText(fileText));

/**
 * The revision of bit's text for a moment: the hash of the file bit would seed now. Recorded
 * per seeded file, so a later build can say "bit's default changed since this file was
 * seeded" (A10 B4).
 */
export const defaultBriefRevision = (moment: string): string | undefined => {
  const spec = builtInBrief(moment);
  return spec === undefined ? undefined : briefTextHash(seededBriefText(spec));
};

/**
 * `default` when the file's text is bit's for that moment — now, or as it was when bit seeded
 * the file — else `edited` (A10 B1).
 */
export const briefLabel = (input: {
  readonly moment: string;
  readonly textHash: string;
  readonly seededRevision: string | null | undefined;
}): "default" | "edited" => {
  const current = defaultBriefRevision(input.moment);
  return input.textHash === current ||
    (input.seededRevision !== null &&
      input.seededRevision !== undefined &&
      input.textHash === input.seededRevision)
    ? "default"
    : "edited";
};

/* ── Reading a file ───────────────────────────────────────────────────────────── */

/** A block placeholder alone on its line. */
const BLOCK_LINE = /^\s*\{\{\s*B\.([A-Za-z_][A-Za-z0-9_]*)\s*\}\}\s*$/;
/** A block placeholder anywhere. */
const ANY_BLOCK = /\{\{\s*B\.([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/g;

/** A body's lines as a template, and the block spellings it cannot hold as blocks. */
export const parseBriefBody = (
  body: string,
): {
  readonly template: PromptTemplate;
  /** Block placeholders written inside a line: a block stands alone on its line. */
  readonly inline: readonly string[];
  /** Block names bit has no block of. */
  readonly unknown: readonly string[];
} => {
  const parts: PromptPart[] = [];
  const inline: string[] = [];
  const unknown: string[] = [];
  let lines: string[] = [];
  const flush = () => {
    if (lines.length > 0) parts.push(text(lines.join("\n")));
    lines = [];
  };
  for (const line of body.split("\n")) {
    const alone = BLOCK_LINE.exec(line);
    if (alone !== null) {
      const name = alone[1] ?? "";
      if (KNOWN_BLOCKS.has(name)) {
        flush();
        parts.push(block(name as PromptBlockId));
      } else {
        unknown.push(name);
        lines.push(line);
      }
      continue;
    }
    for (const match of line.matchAll(ANY_BLOCK)) inline.push(match[1] ?? "");
    lines.push(line);
  }
  flush();
  return { template: parts, inline, unknown };
};

/** The variable names a template uses that its moment does not have, once each, in order. */
export const unknownVariablesOf = (
  template: PromptTemplate,
  spec: Pick<BriefSpec, "variables">,
): readonly string[] => {
  const known = new Set(spec.variables.map((variable) => variable.name));
  const seen = new Set<string>();
  for (const part of template) {
    if (part.kind !== "text") continue;
    for (const name of placeholdersIn(part.text))
      if (!known.has(name)) seen.add(name);
  }
  return [...seen];
};

/** A moment's blocks, as a sentence's list: "{{ B.scope }}, {{ B.data_rule }}". */
const blocksWords = (spec: BriefSpec): string =>
  spec.blocks.length === 0
    ? "none"
    : spec.blocks.map((each) => blockLine(each.id)).join(", ");

/** One problem of the template engine, in the words Briefs shows (A10 B6). */
const problemWords = (problem: TemplateProblem, spec: BriefSpec): string => {
  switch (problem.kind) {
    case "missing_variable":
      return `missing required variable {{ V.${problem.name} }}`;
    case "empty":
      return "empty body: nothing after the front matter but locked blocks";
    case "too_long":
      return `the text is ${String(problem.chars)} characters; at most ${String(MAX_TEMPLATE_CHARS)}`;
    case "missing_block":
      return `locked block ${blockLine(problem.name)} missing: a file places each of its moment's blocks exactly once`;
    case "duplicate_block":
      return `locked block ${blockLine(problem.name)} placed twice: a file places each of its moment's blocks exactly once`;
    case "unknown_block":
      return `locked block ${blockLine(problem.name)} is not one of ${spec.id}'s, which are ${blocksWords(spec)}`;
    case "reserved_tag":
      return "spells bit's own tag <bit_message, which only bit writes";
  }
};

/** A file read as a brief: its moment, its body as a template, and its quiet note. */
export interface ParsedBrief {
  readonly moment: PromptBriefId;
  readonly file: string;
  /** The file's whole text, as read. */
  readonly text: string;
  /** The body, as written: what bit stores and sends from. */
  readonly body: string;
  readonly template: PromptTemplate;
  /** `{{ V.… }}` names the moment does not have: sent as written. */
  readonly unknownVariables: readonly string[];
  /** The front matter's comment lines, without `# `. */
  readonly comments: readonly string[];
}

/** A file bit cannot use as a brief, and why; with the moment it names, when it names one. */
export interface BriefFileFault {
  readonly problem: string;
  readonly moment?: PromptBriefId | undefined;
}

const FRONT = /^---\n([\s\S]*?)\n---(?:\n|$)([\s\S]*)$/;
const KEY_LINE = /^([A-Za-z_][A-Za-z0-9_-]*)\s*:\s*(.*)$/;

const unquote = (value: string): string => {
  const trimmed = value.trim();
  return trimmed.length >= 2 &&
    ((trimmed.startsWith('"') && trimmed.endsWith('"')) ||
      (trimmed.startsWith("'") && trimmed.endsWith("'")))
    ? trimmed.slice(1, -1)
    : trimmed;
};

/** A body as stored: no blank lines before it, no blanks after. */
const bodyOf = (rest: string): string =>
  rest.replace(/^(?:[ \t]*\n)+/, "").replace(/\s+$/, "");

/**
 * One file's text as a brief, or why bit cannot use it (A10 B6): no front matter, a front
 * matter that names no moment or one bit does not have, or anything other than `brief`; an
 * empty body; a locked block missing, repeated, unknown or not alone on its line; a missing
 * required variable; text over the limit; or text spelling bit's own tag.
 */
export const parseBriefFile = (
  file: string,
  fileText: string,
): ParsedBrief | BriefFileFault => {
  const unmarked =
    fileText.charCodeAt(0) === 0xfeff ? fileText.slice(1) : fileText;
  const normalised = unmarked.replace(/\r\n/g, "\n");
  const match = FRONT.exec(normalised);
  if (match === null)
    return {
      problem:
        "no front matter: a brief starts with front matter naming its moment",
    };
  const comments: string[] = [];
  const fields = new Map<string, string>();
  for (const [index, raw] of (match[1] ?? "").split("\n").entries()) {
    const line = raw.trim();
    if (line === "") continue;
    if (line.startsWith("#")) {
      comments.push(line.replace(/^#\s?/, ""));
      continue;
    }
    const pair = KEY_LINE.exec(line);
    if (pair === null)
      return {
        problem: `the front matter's line ${String(index + 1)} is not 'key: value': a brief's front matter holds only brief: <moment>`,
      };
    fields.set(pair[1] ?? "", unquote(pair[2] ?? ""));
  }
  const extra = [...fields.keys()].filter((key) => key !== BRIEF_KEY);
  if (extra.length > 0)
    return {
      problem: `the front matter names ${extra.map((key) => `'${key}'`).join(", ")}, which a brief file cannot set: only brief, naming its moment`,
    };
  const named = fields.get(BRIEF_KEY);
  if (named === undefined || named === "")
    return {
      problem: "no moment: the front matter needs brief: <moment>",
    };
  const spec = builtInBrief(named);
  if (spec === undefined)
    return {
      problem: `unknown moment '${named}': a brief names one of bit's ${String(BUILT_IN_BRIEFS.length)} moments`,
    };
  const moment = spec.id;
  const body = bodyOf(match[2] ?? "");
  if (body.trim() === "")
    return { moment, problem: "empty body: nothing after the front matter" };
  const parsed = parseBriefBody(body);
  const problems: string[] = [
    ...[...new Set(parsed.inline)].map(
      (name) =>
        `locked block {{ B.${name} }} stands inside a line: a block is alone on its line`,
    ),
    ...[...new Set(parsed.unknown)].map(
      (name) =>
        `unknown locked block {{ B.${name} }}: ${moment}'s blocks are ${blocksWords(spec)}`,
    ),
    ...validate(parsed.template, spec).map((problem) =>
      problemWords(problem, spec),
    ),
  ];
  if (problems.length > 0) return { moment, problem: problems.join("; ") };
  return {
    moment,
    file,
    text: fileText,
    body,
    template: normalise(parsed.template),
    unknownVariables: unknownVariablesOf(parsed.template, spec),
    comments,
  };
};

/**
 * The template bit sends for a moment from a stored body: the body's template with the
 * moment's blocks as bit declares them now (a block bit added since is put at bit's place).
 * bit's own text when there is no body, the body cannot be read any more, or it breaks a
 * rule a file is checked against now.
 */
export const briefTemplate = (
  moment: PromptBriefId,
  body: string | undefined,
): PromptTemplate => {
  const spec = builtInBrief(moment);
  if (spec === undefined) throw new Error(`bit defines no brief ${moment}`);
  if (body === undefined || body.trim() === "") return spec.builtIn;
  const stored = storedBrief(spec, body);
  return "problem" in stored ? spec.builtIn : stored.template;
};

/**
 * A stored body as bit would send it, or why it does not. One function for what is sent
 * ({@link briefTemplate}) and for what the Briefs page says is sent
 * ({@link storedBriefProblem}), so the two cannot disagree.
 *
 * A stored body today's rules would not offer is not sent (F5 review 3, L1): a body loaded
 * before a rule existed — a required placeholder wrapped over two lines — would otherwise
 * stay "the text bit last loaded" after its file was refused.
 */
const storedBrief = (
  spec: BriefSpec,
  body: string,
): { readonly template: PromptTemplate } | { readonly problem: string } => {
  const parsed = parseBriefBody(body);
  const blocks = [
    ...[...new Set(parsed.inline)].map(
      (name) =>
        `locked block {{ B.${name} }} stands inside a line: a block is alone on its line`,
    ),
    ...[...new Set(parsed.unknown)].map(
      (name) =>
        `unknown locked block {{ B.${name} }}: ${spec.id}'s blocks are ${blocksWords(spec)}`,
    ),
  ];
  if (blocks.length > 0) return { problem: blocks.join("; ") };
  const template = withLockedBlocks(
    normalise(parsed.template),
    spec,
    spec.builtIn,
  );
  const problems = validate(template, spec).map((problem) =>
    problemWords(problem, spec),
  );
  return problems.length > 0 ? { problem: problems.join("; ") } : { template };
};

/**
 * Why the body bit stores for a moment is **not sent** — it breaks a rule a file is checked
 * against now, in the words a scan uses for a file — or `undefined` when it is sent, or
 * when nothing is stored. bit sends its built-in text for the moment instead, and the
 * Briefs page says so with this reason (PC review 1, PC-5): it used to say the stored text
 * was being sent.
 */
export const storedBriefProblem = (
  moment: PromptBriefId,
  body: string | undefined,
): string | undefined => {
  const spec = builtInBrief(moment);
  if (spec === undefined) throw new Error(`bit defines no brief ${moment}`);
  if (body === undefined || body.trim() === "") return undefined;
  const stored = storedBrief(spec, body);
  return "problem" in stored ? stored.problem : undefined;
};

/* ── What bit sends, with mock data (A10 B5) ────────────────────────────────── */

/** One mock scenario of a brief, rendered: built with the code that builds the real message. */
export interface BriefPreview {
  readonly scenario: PreviewScenario;
  /** A line bit writes before the brief's text, whatever the file says (resumed-session's). */
  readonly header: string | undefined;
  readonly segments: readonly RenderedSegment[];
}

/**
 * A brief rendered against bit's mock scenarios for its moment (never a real goal): the
 * template filled the way the server fills it when it sends, with variables and blocks as
 * segments so the preview can tint them.
 */
export const briefPreview = (
  moment: PromptBriefId,
  template: PromptTemplate,
): readonly BriefPreview[] => {
  const spec = builtInBrief(moment);
  if (spec === undefined) return [];
  const header =
    moment === "resumed-session"
      ? resumedSessionHeader("att-32", "att-31")
      : undefined;
  return briefScenarios(moment).map((scenario) => ({
    scenario,
    header,
    segments: renderSegments(template, spec, scenario.values),
  }));
};
