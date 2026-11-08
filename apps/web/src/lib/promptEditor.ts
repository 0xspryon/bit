/**
 * The editor's arithmetic for Target settings › Agents and › Briefs (A10 T3–T7), kept out of
 * the components so it can be tested as plain functions.
 *
 * A template is a list of parts that renders as **lines** (`@bit/prompts`): text parts are
 * runs of lines, a locked block is whole lines between them. So a block moves **one line**
 * at a time — up takes the last line of the text above it and puts it below the block — and
 * a text part is edited as a textarea whose value is its lines.
 */
import type {
  PromptBlockId,
  PromptPart,
  PromptState,
  PromptTemplate,
} from "@bit/contracts";
import {
  normalise,
  placeholder,
  validate,
  type TemplateProblem,
  type TemplateSpec,
  type VariableSpec,
} from "@bit/prompts";

/** The index's State column (A10 T2). */
export const promptStateLabel = (state: PromptState): string =>
  state === "built_in"
    ? "Built-in"
    : state === "edited"
      ? "Built-in · edited"
      : "bit's text changed since your edit";

/** Who saved, in the editor's words: the one operator is "you". */
export const editorName = (by: string | null): string =>
  by === null || by === "operator" ? "you" : by;

/** "3 Nov", as the index's Edited column and the editor's header write it. */
export const dayLabel = (at: number): string =>
  new Date(at).toLocaleDateString(undefined, {
    day: "numeric",
    month: "short",
  });

/** How long ago, roughly, for the conflict banner: "2 min ago". */
export const agoLabel = (at: number, now: number): string => {
  const seconds = Math.max(0, Math.round((now - at) / 1000));
  if (seconds < 60) return "just now";
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${String(minutes)} min ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${String(hours)} h ago`;
  return `on ${dayLabel(at)}`;
};

const text = (value: string): PromptPart => ({ kind: "text", text: value });

/**
 * Moves the block at `index` one line up or down.
 *
 * Up: the last line of the text part above moves below the block (the part goes when that
 * was its only line); a block directly above swaps places. Down is the mirror. A block
 * already at the edge stays. Adjacent text parts are merged afterwards.
 */
export const moveBlock = (
  template: PromptTemplate,
  index: number,
  direction: "up" | "down",
): PromptTemplate => {
  const parts = [...template];
  const moving = parts[index];
  if (moving?.kind !== "block") return template;
  const neighbourAt = direction === "up" ? index - 1 : index + 1;
  const neighbour = parts[neighbourAt];
  if (neighbour === undefined) return template;
  if (neighbour.kind === "block") {
    parts[neighbourAt] = moving;
    parts[index] = neighbour;
    return parts;
  }
  const lines = neighbour.text.split("\n");
  const line = (direction === "up" ? lines.pop() : lines.shift()) ?? "";
  const rest: PromptPart[] = lines.length === 0 ? [] : [text(lines.join("\n"))];
  const replaced: PromptPart[] =
    direction === "up"
      ? [...rest, moving, text(line)]
      : [text(line), moving, ...rest];
  const from = Math.min(index, neighbourAt);
  parts.splice(from, 2, ...replaced);
  return normalise(parts);
};

/** Whether the block at `index` can move that way. */
export const canMove = (
  template: PromptTemplate,
  index: number,
  direction: "up" | "down",
): boolean =>
  template[index]?.kind === "block" &&
  (direction === "up" ? index > 0 : index < template.length - 1);

/** The template with one text part's text replaced. */
export const setText = (
  template: PromptTemplate,
  index: number,
  value: string,
): PromptTemplate =>
  template.map((part, at) =>
    at === index && part.kind === "text" ? text(value) : part,
  );

/**
 * The template with `value` typed into text part `index` between `start` and `end` — or,
 * when no part is named, appended to the last text part (a new one at the end when there is
 * none). Answers the part and the cursor after the insertion, for the editor to focus.
 */
export const insertText = (
  template: PromptTemplate,
  value: string,
  at:
    | { readonly index: number; readonly start: number; readonly end: number }
    | undefined,
): {
  readonly template: PromptTemplate;
  readonly index: number;
  readonly cursor: number;
} => {
  const target =
    at !== undefined && template[at.index]?.kind === "text"
      ? at
      : (() => {
          let last = -1;
          template.forEach((part, index) => {
            if (part.kind === "text") last = index;
          });
          if (last < 0) return undefined;
          const part = template[last];
          const length = part?.kind === "text" ? part.text.length : 0;
          return { index: last, start: length, end: length };
        })();
  if (target === undefined) {
    const parts = [...template, text(value)];
    return { template: parts, index: parts.length - 1, cursor: value.length };
  }
  const part = template[target.index];
  const current = part?.kind === "text" ? part.text : "";
  const next =
    current.slice(0, target.start) + value + current.slice(target.end);
  return {
    template: setText(template, target.index, next),
    index: target.index,
    cursor: target.start + value.length,
  };
};

/** A text part added at `slot` (0 = before the first part), for a gap between blocks. */
export const addTextAt = (
  template: PromptTemplate,
  slot: number,
): PromptTemplate => [
  ...template.slice(0, slot),
  text(""),
  ...template.slice(slot),
];

/** The slots with no text part beside them: before a leading block, between two, after a last. */
export const textGaps = (template: PromptTemplate): readonly number[] => {
  const gaps: number[] = [];
  for (let slot = 0; slot <= template.length; slot++) {
    const before = template[slot - 1];
    const after = template[slot];
    if (before?.kind !== "text" && after?.kind !== "text") {
      if (before !== undefined || after !== undefined) gaps.push(slot);
    }
  }
  return gaps;
};

/** A problem in the editor's words (A10 T7). */
export const problemMessage = (
  problem: TemplateProblem,
  spec: Pick<TemplateSpec, "variables" | "blocks">,
): string => {
  switch (problem.kind) {
    case "missing_variable": {
      const variable = spec.variables.find(
        (each) => each.name === problem.name,
      );
      return `Missing required variable ${placeholder(problem.name)}.${variable === undefined ? "" : ` ${variable.description}.`}`;
    }
    case "empty":
      return "The prompt is empty. Locked blocks alone don't tell the agent what to do.";
    case "too_long":
      return `The text is ${problem.chars.toLocaleString()} characters, more than a prompt may hold.`;
    case "missing_block":
      return `The locked block “${blockLabel(spec, problem.name)}” is missing. Reload to put it back.`;
    case "duplicate_block":
      return `The locked block “${blockLabel(spec, problem.name)}” is there twice.`;
    case "unknown_block":
      return `“${problem.name}” is not a block this text can carry.`;
  }
};

/** A block's chip label, from the spec. */
export const blockLabel = (
  spec: Pick<TemplateSpec, "blocks">,
  id: PromptBlockId,
): string => spec.blocks.find((each) => each.id === id)?.label ?? id;

/** Every problem of one template, with the spec's variables named. */
export const problemsOf = (
  template: PromptTemplate,
  spec: TemplateSpec,
): readonly TemplateProblem[] => validate(template, spec);

/** The required variables a template does not use: the panel's "required · missing". */
export const missingVariables = (
  problems: readonly TemplateProblem[],
): ReadonlySet<string> =>
  new Set(
    problems.flatMap((problem) =>
      problem.kind === "missing_variable" ? [problem.name] : [],
    ),
  );

/**
 * A template as plain text for Compare: text parts as they are, a block as one bracketed
 * line naming it.
 */
export const plainText = (
  template: PromptTemplate,
  spec: Pick<TemplateSpec, "blocks">,
): string =>
  template
    .map((part) =>
      part.kind === "text" ? part.text : `[${blockLabel(spec, part.block)}]`,
    )
    .join("\n");

/** One variable's line in the panel: "required", "optional", "required · missing". */
export const variableTag = (
  variable: VariableSpec,
  missing: ReadonlySet<string>,
): string =>
  !variable.required
    ? "optional"
    : missing.has(variable.name)
      ? "required · missing"
      : "required";

/** Whether two templates differ, once both are in their saved form. */
export const differs = (
  a: PromptTemplate,
  b: PromptTemplate,
  spec?: Pick<TemplateSpec, "emptyAllowed">,
): boolean =>
  JSON.stringify(normalise(a, spec)) !== JSON.stringify(normalise(b, spec));
