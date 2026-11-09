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
  PromptRole,
  PromptState,
  PromptTemplate,
} from "@bit/contracts";
import {
  builtInDefinition,
  customRoleOf,
  normalise,
  render,
  roleSpec,
  wrapBitMessage,
  type BitMessageKind,
  type PreviewScenario,
  type RenderValues,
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
      : state === "unreadable"
        ? "Can't be read"
        : "bit's text changed since your edit";

/**
 * What the Agents index's search reads for one definition (A10 T2): its name, its role's
 * name, its description, and bit's own text for it — every moment's text parts. A target's
 * edited text is not on the index.
 */
export const definitionSearchText = (
  id: string,
  role: PromptRole,
  description: string,
): string => {
  // A custom searches by its role's built-in text (challenger-…, worker-…).
  const definition = builtInDefinition(customRoleOf(id) ?? id);
  const words = (definition?.moments ?? []).flatMap((moment) =>
    moment.builtIn.flatMap((part) => (part.kind === "text" ? [part.text] : [])),
  );
  return [id, roleSpec(role).label, description, ...words].join("\n");
};

/** Whether a search query matches some text: every word of it, any case. */
export const matchesSearch = (query: string, text: string): boolean => {
  const words = query
    .toLowerCase()
    .split(/\s+/)
    .filter((word) => word !== "");
  const haystack = text.toLowerCase();
  return words.every((word) => haystack.includes(word));
};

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
    case "reserved_tag":
      return "The text spells <bit_message, bit's own tag. Only the app writes it, round every message; rephrase that part.";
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

/** One piece of a text part for the editor's highlight layer: plain text, or a variable chip. */
export type HighlightPiece =
  | { readonly kind: "text"; readonly text: string }
  | { readonly kind: "variable"; readonly text: string; readonly name: string };

/**
 * A text part split for the highlight layer behind its textarea (A10 T3's inline chips):
 * each `{{ V.name }}` naming a variable the spec declares is a chip; anything else — an
 * unknown variable included — is plain text, exactly as `render` treats it.
 */
export const highlightPieces = (
  value: string,
  known: ReadonlySet<string>,
): readonly HighlightPiece[] => {
  const pieces: HighlightPiece[] = [];
  let at = 0;
  for (const match of value.matchAll(
    /\{\{\s*V\.([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/g,
  )) {
    const name = match[1] ?? "";
    if (!known.has(name)) continue;
    if (match.index > at)
      pieces.push({ kind: "text", text: value.slice(at, match.index) });
    pieces.push({ kind: "variable", text: match[0], name });
    at = match.index + match[0].length;
  }
  if (at < value.length) pieces.push({ kind: "text", text: value.slice(at) });
  return pieces;
};

/**
 * A keyup that says where the operator put the cursor. Tab and the bare modifier keys do
 * not: Tab's keyup lands in the field focus moved **to**, which must not become the place a
 * variable chip inserts (fix 1, M5).
 */
export const keyMovesCursor = (key: string): boolean =>
  !["Tab", "Shift", "Control", "Alt", "Meta", "Escape"].includes(key);

/** How a round's briefing figures in a preview's count (T5). */
export type PreviewBriefing =
  | { readonly kind: "variable" }
  | { readonly kind: "after"; readonly chars: number };

/**
 * What a preview sends against one scenario, and its sizes (T5): the tagged message, and —
 * for a planner round — the briefing's share of it. One function, so the preview's count and
 * the side panel's breakdown cannot disagree.
 */
export const previewSize = (input: {
  readonly template: PromptTemplate;
  readonly spec: TemplateSpec;
  readonly kind: BitMessageKind;
  readonly scenario: PreviewScenario | undefined;
  readonly briefing: PreviewBriefing | undefined;
}): {
  readonly values: RenderValues;
  readonly framing: string;
  readonly sent: string;
  readonly briefingChars: number;
  readonly total: number;
} => {
  const values = input.scenario?.values ?? { variables: {}, blocks: {} };
  const framing = render(input.template, input.spec, values);
  const sent = wrapBitMessage({
    kind: input.kind,
    framing,
    operatorMessage: input.scenario?.operatorMessage,
  });
  const briefing = input.briefing;
  const briefingChars =
    briefing === undefined
      ? 0
      : briefing.kind === "after"
        ? briefing.chars
        : (values.variables["briefing"] ?? "").length;
  const total =
    sent.length +
    (briefing?.kind === "after" && briefing.chars > 0 ? briefing.chars + 1 : 0);
  return { values, framing, sent, briefingChars, total };
};
