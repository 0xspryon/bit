/**
 * The template engine: `{{ V.name }}` placeholders, locked blocks, and the checks that block
 * a save (A10 T3, T5, T7).
 *
 * ## A template is lines
 *
 * A template is a list of parts — the operator's text, and blocks the app inserts — and it
 * renders as **lines**: every text part is one or more lines, every block is whole lines,
 * and the rendered parts are joined with a newline. That is what the editor shows (a block
 * is a whole-line chip between two runs of text), and it is what lets a block move one line
 * at a time.
 *
 * ## Two rules for what is absent
 *
 * - **A block with nothing to say leaves no line.** A target with nothing in scope gets no
 *   scope block — not a blank line where one would be. A block that wants a blank line after
 *   it carries that line itself, so its absence takes the blank line with it.
 * - **A whole-section variable with nothing to say leaves no line either**, when it stands
 *   alone on its line. A section is bit's own words that appear only in some states — the
 *   rule for a second page, the pages already read — and it is a variable rather than a
 *   branch because the template language is not code (the brief's rule). Only a variable
 *   its spec marks `section` does this: an ordinary variable that is empty is an empty value.
 *
 * ## What is not a variable
 *
 * A placeholder naming a variable the template's spec does not declare is **left as it is**,
 * braces and all, and is not flagged: a typo such as `intent.thesys` is plain text, and the
 * missing required variable it should have been is what the check reports (A10 T7).
 */
import type { PromptBlockId, PromptPart, PromptTemplate } from "@bit/contracts";

/** One variable a template may use (A10 T3's variable panel). */
export interface VariableSpec {
  /** Its name, as `{{ V.<name> }}` spells it. */
  readonly name: string;
  /** Save refuses a template that does not use it (T7). */
  readonly required: boolean;
  /** What it holds, in the panel's words. */
  readonly description: string;
  /** What the preview fills it with when the scenario does not say (T5). */
  readonly mock: string;
  /**
   * A whole section of bit's words that appears only in some states. Standing alone on its
   * line and empty, it leaves no line. Its value carries its own trailing blank line when it
   * wants one.
   */
  readonly section?: boolean | undefined;
}

/** One locked block a template carries (A10 T3's dashed chips). */
export interface BlockSpec {
  readonly id: PromptBlockId;
  /** Its chip's label. */
  readonly label: string;
  /** Why it is locked, for the chip's hover. */
  readonly why: string;
}

/** What one template may contain, and what it must. */
export interface TemplateSpec {
  readonly variables: readonly VariableSpec[];
  /** Every block the template carries, exactly once each. */
  readonly blocks: readonly BlockSpec[];
  /**
   * Whether the template may be empty. Only a follow-up's framing may: empty, the operator's
   * message goes as they wrote it, which is what bit has always sent.
   */
  readonly emptyAllowed?: boolean | undefined;
}

/** What a render fills: each variable's value and each block's text ("" for absent). */
export interface RenderValues {
  readonly variables: Readonly<Record<string, string>>;
  readonly blocks: Readonly<Partial<Record<PromptBlockId, string>>>;
}

/**
 * bit's own tag, as anything other than bit could spell it: `<bit_message` or
 * `</bit_message`, any case, with whitespace allowed after `<` and around `/`.
 */
const TAG_SPELLING = /<(\s*\/?\s*bit_message)/gi;

/**
 * A filled value with bit's tag made inert: every `<` that would open `<bit_message` or
 * `</bit_message` becomes `&lt;` (slice 3, fix 1).
 *
 * **Why.** Values are mostly not the operator's: a briefing is what workers recorded, a
 * directive is the goal agent's, a question is a planner's, a continuation note is a
 * transcript summary. Inside bit's tag, a value holding `</bit_message>` would close the
 * tag early — hiding a round's prompt from its replay, or forging the line where bit's words
 * end and the operator's begin. Every variable's and every locked block's value goes through
 * this, so the only `<bit_message` / `</bit_message>` in a message bit sends is the tag the
 * app wrote round it.
 *
 * `&lt;` rather than a zero-width character: it is visible, a model reads it as the angle
 * bracket it stands for, and nothing in it can be mistaken for the tag. Values with no tag
 * spelling in them — every value bit has ever sent — are unchanged byte for byte.
 */
export const neutraliseTag = (value: string): string =>
  value.replace(TAG_SPELLING, "&lt;$1");

/**
 * {@link neutraliseTag} undone: the text as its author wrote it, for showing them (slice 6a,
 * fix 2). Never for anything an agent reads.
 */
export const restoreTag = (value: string): string =>
  value.replace(/&lt;(\s*\/?\s*bit_message)/gi, "<$1");

/** Whether operator-written text spells bit's tag, which only the app may write. */
export const spellsReservedTag = (value: string): boolean =>
  new RegExp(TAG_SPELLING.source, "i").test(value);

/** One piece of a rendered template, for the preview's tinting (T5). */
export type RenderedSegment =
  | { readonly kind: "text"; readonly text: string }
  | { readonly kind: "variable"; readonly name: string; readonly text: string }
  | {
      readonly kind: "block";
      readonly block: PromptBlockId;
      readonly text: string;
    };

/** The longest a template's text may be, in characters, all parts together. */
export const MAX_TEMPLATE_CHARS = 60_000;

/**
 * A placeholder, as typed: `{{ V.name }}`, the spaces optional — spaces and tabs, never a
 * line break (F5 review 3, L1). A template renders line by line, so a placeholder wrapped
 * over two lines is filled by nothing; counted as "used" here, it let a file pass the check
 * for a required variable and be sent with its braces as typed.
 */
const PLACEHOLDER = /\{\{[^\S\n]*V\.([A-Za-z_][A-Za-z0-9_]*)[^\S\n]*\}\}/g;

/** How a variable is written into a template: the chip's insertion. */
export const placeholder = (name: string): string => `{{ V.${name} }}`;

/** The variable names a piece of text uses, in order, with repeats. */
export const placeholdersIn = (text: string): readonly string[] =>
  [...text.matchAll(PLACEHOLDER)].map((match) => match[1] ?? "");

/** A text part, for writing built-ins. */
export const text = (value: string): PromptPart => ({
  kind: "text",
  text: value,
});

/** A locked block, for writing built-ins. */
export const block = (id: PromptBlockId): PromptPart => ({
  kind: "block",
  block: id,
});

/**
 * One text line's segments, or `undefined` when it is a section variable alone on its line
 * with nothing to say.
 */
const lineSegments = (
  line: string,
  known: ReadonlyMap<string, VariableSpec>,
  values: RenderValues,
): readonly RenderedSegment[] | undefined => {
  const alone = /^\s*\{\{\s*V\.([A-Za-z_][A-Za-z0-9_]*)\s*\}\}\s*$/.exec(line);
  if (alone !== null) {
    const spec = known.get(alone[1] ?? "");
    if (spec?.section === true && (values.variables[spec.name] ?? "") === "")
      return undefined;
  }
  const segments: RenderedSegment[] = [];
  let at = 0;
  for (const match of line.matchAll(PLACEHOLDER)) {
    const name = match[1] ?? "";
    const spec = known.get(name);
    // Not a declared variable: left exactly as typed (T7's `intent.thesys`).
    if (spec === undefined) continue;
    const start = match.index;
    if (start > at)
      segments.push({ kind: "text", text: line.slice(at, start) });
    segments.push({
      kind: "variable",
      name,
      text: neutraliseTag(values.variables[name] ?? ""),
    });
    at = start + match[0].length;
  }
  if (at < line.length) segments.push({ kind: "text", text: line.slice(at) });
  return segments;
};

/**
 * The template rendered as segments: text, filled variables and expanded blocks, with the
 * newlines between lines as text segments. Concatenated, they are exactly {@link render}.
 */
export const renderSegments = (
  template: PromptTemplate,
  spec: Pick<TemplateSpec, "variables">,
  values: RenderValues,
): readonly RenderedSegment[] => {
  const known = new Map(
    spec.variables.map((variable) => [variable.name, variable]),
  );
  const lines: (readonly RenderedSegment[])[] = [];
  for (const part of template) {
    if (part.kind === "block") {
      const value = neutraliseTag(values.blocks[part.block] ?? "");
      if (value !== "")
        lines.push([{ kind: "block", block: part.block, text: value }]);
      continue;
    }
    for (const line of part.text.split("\n")) {
      const segments = lineSegments(line, known, values);
      if (segments !== undefined) lines.push(segments);
    }
  }
  const out: RenderedSegment[] = [];
  lines.forEach((line, index) => {
    if (index > 0) out.push({ kind: "text", text: "\n" });
    out.push(...line);
  });
  return out;
};

/** The template rendered: what bit sends, before the tag goes round it. */
export const render = (
  template: PromptTemplate,
  spec: Pick<TemplateSpec, "variables">,
  values: RenderValues,
): string =>
  renderSegments(template, spec, values)
    .map((segment) => segment.text)
    .join("");

/** One thing wrong with a template, before it is put in the wire's words. */
export type TemplateProblem =
  | { readonly kind: "missing_variable"; readonly name: string }
  | { readonly kind: "empty" }
  | { readonly kind: "too_long"; readonly chars: number }
  | { readonly kind: "missing_block"; readonly name: PromptBlockId }
  | { readonly kind: "duplicate_block"; readonly name: PromptBlockId }
  | { readonly kind: "unknown_block"; readonly name: PromptBlockId }
  | { readonly kind: "reserved_tag" };

/** How many characters a template's own text holds, blocks not counted. */
export const templateChars = (template: PromptTemplate): number =>
  template.reduce(
    (sum, part) => sum + (part.kind === "text" ? part.text.length : 0),
    0,
  );

/**
 * Every problem that blocks saving this template (A10 T7). Empty when it may be saved.
 *
 * - A required variable the text never uses.
 * - An empty prompt: no text but whitespace. Locked blocks alone do not count — they cannot
 *   be removed, so a prompt that is nothing but them tells the agent nothing of its own.
 *   A follow-up's framing may be empty ({@link TemplateSpec.emptyAllowed}).
 * - A block missing, twice, or not this template's. The editor cannot produce these — a
 *   block cannot be deleted or typed — so they are a crafted request, refused all the same.
 * - Text longer than {@link MAX_TEMPLATE_CHARS}.
 * - Text that spells bit's own tag (`<bit_message`, `</bit_message`): the tag round a message
 *   is the app's, and an operator's template that wrote one could end bit's words early.
 *
 * An unknown variable is **not** a problem: it stays plain text.
 */
export const validate = (
  template: PromptTemplate,
  spec: TemplateSpec,
): readonly TemplateProblem[] => {
  const problems: TemplateProblem[] = [];
  const used = new Set(
    template.flatMap((part) =>
      part.kind === "text" ? placeholdersIn(part.text) : [],
    ),
  );
  const empty = template.every(
    (part) => part.kind === "block" || part.text.trim() === "",
  );
  if (empty && spec.emptyAllowed !== true) problems.push({ kind: "empty" });
  // A required variable is reported even in an empty template only when it is not the
  // empty-allowed kind: there, empty means "no framing", which needs no variable.
  if (!(empty && spec.emptyAllowed === true)) {
    for (const variable of spec.variables) {
      if (variable.required && !used.has(variable.name))
        problems.push({ kind: "missing_variable", name: variable.name });
    }
  }
  const counts = new Map<PromptBlockId, number>();
  for (const part of template) {
    if (part.kind !== "block") continue;
    counts.set(part.block, (counts.get(part.block) ?? 0) + 1);
  }
  const declared = new Set(spec.blocks.map((item) => item.id));
  for (const item of spec.blocks) {
    const count = counts.get(item.id) ?? 0;
    // An empty-allowed template that is empty carries no blocks at all.
    if (
      count === 0 &&
      !(empty && spec.emptyAllowed === true && template.length === 0)
    )
      problems.push({ kind: "missing_block", name: item.id });
    if (count > 1) problems.push({ kind: "duplicate_block", name: item.id });
  }
  for (const id of counts.keys()) {
    if (!declared.has(id)) problems.push({ kind: "unknown_block", name: id });
  }
  const chars = templateChars(template);
  if (chars > MAX_TEMPLATE_CHARS) problems.push({ kind: "too_long", chars });
  if (
    template.some(
      (part) => part.kind === "text" && spellsReservedTag(part.text),
    )
  )
    problems.push({ kind: "reserved_tag" });
  return problems;
};

/**
 * A stored template with its locked blocks as the spec declares them now (rule 3: a locked
 * block can never be missing).
 *
 * An edit saved before bit added a block lacks it, and one saved before bit retired a block
 * carries it. So, at render time and when the editor loads:
 *
 * - a block the spec no longer declares is dropped, and a repeated one keeps its first place;
 * - a declared block the template lacks is put **at bit's position**: right after the nearest
 *   block before it in bit's text that the template has, else right before the nearest one
 *   after it, else after as many text parts as precede it in bit's text (so a block that
 *   follows bit's first paragraph follows the edit's first paragraph), or last when the edit
 *   has fewer.
 *
 * The operator's text is never touched, and a template already in step comes back as it is.
 * An empty-allowed template with no parts (a follow-up with no framing) stays empty.
 */
export const withLockedBlocks = (
  template: PromptTemplate,
  spec: Pick<TemplateSpec, "blocks" | "emptyAllowed">,
  builtIn: PromptTemplate,
): PromptTemplate => {
  if (template.length === 0 && spec.emptyAllowed === true) return template;
  const declared = new Set(spec.blocks.map((item) => item.id));
  const seen = new Set<PromptBlockId>();
  const out: PromptPart[] = [];
  for (const part of template) {
    if (part.kind === "block") {
      if (!declared.has(part.block) || seen.has(part.block)) continue;
      seen.add(part.block);
    }
    out.push(part);
  }
  const order = builtIn.flatMap((part) =>
    part.kind === "block" ? [part.block] : [],
  );
  for (const item of spec.blocks) {
    if (seen.has(item.id)) continue;
    const at = order.indexOf(item.id);
    const before = order
      .slice(0, Math.max(at, 0))
      .reverse()
      .find((id) => seen.has(id));
    const after = order.slice(at + 1).find((id) => seen.has(id));
    const indexOf = (id: PromptBlockId) =>
      out.findIndex((part) => part.kind === "block" && part.block === id);
    // `at` indexes bit's blocks; this counts bit's text parts before the block itself.
    const inBuiltIn = builtIn.findIndex(
      (part) => part.kind === "block" && part.block === item.id,
    );
    const textsBefore = builtIn
      .slice(0, Math.max(inBuiltIn, 0))
      .filter((part) => part.kind === "text").length;
    const afterTexts = (() => {
      let seenTexts = 0;
      for (let index = 0; index < out.length; index++) {
        if (seenTexts === textsBefore) return index;
        if (out[index]?.kind === "text") seenTexts += 1;
      }
      return out.length;
    })();
    const position =
      before !== undefined
        ? indexOf(before) + 1
        : after !== undefined
          ? indexOf(after)
          : afterTexts;
    out.splice(position, 0, block(item.id));
    seen.add(item.id);
  }
  return out;
};

/**
 * A template in its one canonical form: adjacent text parts merged, and an empty-allowed
 * template with no words in it reduced to no parts at all.
 *
 * Saved and compared in this form, so two templates that render alike are stored alike and
 * "is this an edit?" is a comparison of values rather than of how the editor split them.
 */
export const normalise = (
  template: PromptTemplate,
  spec?: Pick<TemplateSpec, "emptyAllowed">,
): PromptTemplate => {
  const out: PromptPart[] = [];
  for (const part of template) {
    const last = out[out.length - 1];
    if (part.kind === "text" && last?.kind === "text") {
      out[out.length - 1] = text(`${last.text}\n${part.text}`);
    } else {
      out.push(part);
    }
  }
  if (
    spec?.emptyAllowed === true &&
    out.every((part) => part.kind === "text" && part.text.trim() === "")
  )
    return [];
  return out;
};

/** Whether two templates are the same, part for part. */
export const sameTemplate = (a: PromptTemplate, b: PromptTemplate): boolean =>
  a.length === b.length &&
  a.every((part, index) => {
    const other = b[index];
    if (other === undefined || other.kind !== part.kind) return false;
    return part.kind === "text"
      ? other.kind === "text" && other.text === part.text
      : other.kind === "block" && other.block === part.block;
  });

/**
 * A short, stable hash of some text: cyrb53, as 14 hex digits.
 *
 * The revision of a built-in is its text's hash, **computed rather than hand-bumped**, so
 * changing bit's words changes the revision without anyone remembering to. Not a security
 * property: a collision would only hide "bit's text changed" for one edit.
 */
export const hashText = (value: string): string => {
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index);
    h1 = Math.imul(h1 ^ code, 2654435761);
    h2 = Math.imul(h2 ^ code, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507);
  h1 ^= Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507);
  h2 ^= Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  const n = 4294967296 * (2097151 & h2) + (h1 >>> 0);
  return n.toString(16).padStart(14, "0");
};
