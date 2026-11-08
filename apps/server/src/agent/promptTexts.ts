/**
 * A target's text for each agent definition and brief: its edit, or bit's (goal-loop slice 3).
 *
 * **Every send reads the current text.** The importer's opening, follow-up and resume, the
 * goal agent's opening and resume, a round's opening and brief and a worker's attempt brief
 * are each rendered from what this module answers *at the moment they are sent* — an edit
 * saved a second ago is in the next message, running goals included (no versions, the
 * operator's decision). The read is one plain `SELECT` outside any transaction, and the
 * render happens after it, in the caller, never inside a write.
 *
 * It also builds what Target settings shows of them (A10 T2–T4): where each text comes from
 * (`built_in`, `edited`, or `changed` — bit has shipped new text since the edit), who uses
 * it, and the checks a save must pass.
 */
import {
  type AgentDefinitionDetail,
  type AgentDefinitionDraft,
  type AgentDefinitionSummary,
  type AgentDefinitionView,
  type AgentView,
  type BriefDetail,
  type BriefDraft,
  type BriefSummary,
  type PromptBriefId,
  type PromptMoment,
  type PromptMoments,
  type PromptProblem,
  type PromptState,
  type PromptTemplate,
} from "@bit/contracts";
import {
  BUILT_IN_BRIEFS,
  BUILT_IN_DEFINITIONS,
  briefRevision,
  builtInBrief,
  builtInDefinition,
  builtInMoments,
  definitionRevision,
  momentOf,
  normalise,
  roleSpec,
  sameTemplate,
  validate,
  type BriefSpec,
  type DefinitionSpec,
  type TemplateProblem,
  type TemplateSpec,
} from "@bit/prompts";
import { Effect } from "effect";

import type {
  StoredBriefEdit,
  StoredDefinitionEdit,
} from "../persistence/promptStore";
import type { ObservationStore } from "../persistence/store";
import { BUILT_IN_GOAL_AGENT_DEFINITIONS } from "./registry";

type Store = ObservationStore["Service"];

/** The longest a definition's description may be: one line in a list. */
export const MAX_DESCRIPTION_CHARS = 300;

/* ── Reading the text in use ───────────────────────────────────────────────── */

/** A built-in definition's moment, or a defect: every caller names one bit defines. */
const momentSpecOf = (definitionId: string, moment: PromptMoment) => {
  const definition = builtInDefinition(definitionId);
  const spec =
    definition === undefined ? undefined : momentOf(definition, moment);
  if (spec === undefined)
    throw new Error(`bit defines no moment ${definitionId}.${moment}`);
  return spec;
};

/** The edit's text for one moment, when there is one and it holds that moment. */
const editedMoment = (
  edit: StoredDefinitionEdit | undefined,
  moment: PromptMoment,
): PromptTemplate | undefined => edit?.moments?.[moment];

/**
 * The text in use on this target for one moment of a definition: its edit, or bit's.
 * One read, outside any transaction.
 */
export const definitionText = (
  store: Store,
  targetId: string,
  definitionId: string,
  moment: PromptMoment,
) =>
  Effect.map(
    store.definitionEdit(targetId, definitionId),
    (edit) =>
      editedMoment(edit, moment) ?? momentSpecOf(definitionId, moment).builtIn,
  );

/** The text in use on this target for one brief. One read, outside any transaction. */
export const briefText = (
  store: Store,
  targetId: string,
  briefId: PromptBriefId,
) =>
  Effect.map(store.briefEdit(targetId, briefId), (edit) => {
    if (edit?.text !== null && edit?.text !== undefined) return edit.text;
    const spec = builtInBrief(briefId);
    if (spec === undefined) throw new Error(`bit defines no brief ${briefId}`);
    return spec.builtIn;
  });

/* ── Where a text comes from ───────────────────────────────────────────────── */

/** Built-in, edited, or edited and since changed by bit. */
const stateOf = (
  edit: { readonly basedOnRevision: string | null } | undefined,
  hasText: boolean,
  revision: string,
): PromptState =>
  edit === undefined || !hasText
    ? "built_in"
    : edit.basedOnRevision === revision
      ? "edited"
      : "changed";

const definitionHasText = (edit: StoredDefinitionEdit | undefined): boolean =>
  edit !== undefined && (edit.moments !== null || edit.description !== null);

/** A definition's label: its role's name, for a built-in. Customs (a later slice) are their id. */
export const definitionLabel = (definitionId: string): string => {
  const definition = builtInDefinition(definitionId);
  return definition === undefined
    ? definitionId
    : roleSpec(definition.role).label;
};

/** "Goal defaults · 2 goals", "1 goal", "Not used". */
const usedByWords = (use: {
  readonly defaults: boolean;
  readonly goals: number;
}) => {
  const goals =
    use.goals === 0
      ? ""
      : `${String(use.goals)} goal${use.goals === 1 ? "" : "s"}`;
  if (use.defaults && goals !== "") return `Goal defaults · ${goals}`;
  if (use.defaults) return "Goal defaults";
  return goals === "" ? "Not used" : goals;
};

/** Who on this target uses a definition, in the index's words (A10 T2). */
const usedBy = (store: Store, targetId: string, definition: DefinitionSpec) => {
  switch (definition.role) {
    case "importer":
      return Effect.succeed("Target import");
    case "goal":
      return Effect.succeed("Every goal's chat");
    default:
      return Effect.map(
        store.definitionUse(targetId, definition.id),
        usedByWords,
      );
  }
};

/** Target settings › Agents and › Briefs, for one target. */
export const promptsIndex = Effect.fnUntraced(function* (
  store: Store,
  targetId: string,
  salt: string,
) {
  const edits = new Map(
    (yield* store.definitionEdits(targetId)).map((edit) => [
      edit.definitionId,
      edit,
    ]),
  );
  const briefEdits = new Map(
    (yield* store.briefEdits(targetId)).map((edit) => [edit.briefId, edit]),
  );
  const definitions: AgentDefinitionSummary[] = [];
  for (const definition of BUILT_IN_DEFINITIONS) {
    const edit = edits.get(definition.id);
    const hasText = definitionHasText(edit);
    definitions.push({
      id: definition.id,
      role: definition.role,
      description: edit?.description ?? definition.description,
      state: stateOf(edit, hasText, definitionRevision(definition, salt)),
      usedBy: yield* usedBy(store, targetId, definition),
      editedAt: hasText ? (edit?.editedAt ?? null) : null,
      editedBy: hasText ? (edit?.editedBy ?? null) : null,
    });
  }
  const briefs: BriefSummary[] = BUILT_IN_BRIEFS.map((brief) => {
    const edit = briefEdits.get(brief.id);
    const hasText = edit?.text !== null && edit?.text !== undefined;
    return {
      id: brief.id,
      state: stateOf(edit, hasText, briefRevision(brief, salt)),
      editedAt: hasText ? (edit?.editedAt ?? null) : null,
      editedBy: hasText ? (edit?.editedBy ?? null) : null,
    };
  });
  return { targetId, definitions, briefs };
});

/** One definition as its editor reads it. */
export const definitionDetail = (
  targetId: string,
  definition: DefinitionSpec,
  edit: StoredDefinitionEdit | undefined,
  salt: string,
): AgentDefinitionDetail => {
  const builtIn = builtInMoments(definition);
  const hasText = definitionHasText(edit);
  return {
    targetId,
    id: definition.id,
    role: definition.role,
    description: edit?.description ?? definition.description,
    builtInDescription: definition.description,
    state: stateOf(edit, hasText, definitionRevision(definition, salt)),
    version: edit?.version ?? 0,
    editedAt: hasText ? (edit?.editedAt ?? null) : null,
    editedBy: hasText ? (edit?.editedBy ?? null) : null,
    builtInRevision: definitionRevision(definition, salt),
    basedOnRevision: hasText ? (edit?.basedOnRevision ?? null) : null,
    moments: Object.fromEntries(
      definition.moments.map((spec) => [
        spec.moment,
        editedMoment(edit, spec.moment) ?? spec.builtIn,
      ]),
    ) as PromptMoments,
    builtIn,
  };
};

/** One brief as its editor reads it. */
export const briefDetail = (
  targetId: string,
  brief: BriefSpec,
  edit: StoredBriefEdit | undefined,
  salt: string,
): BriefDetail => {
  const hasText = edit?.text !== null && edit?.text !== undefined;
  return {
    targetId,
    id: brief.id,
    state: stateOf(edit, hasText, briefRevision(brief, salt)),
    version: edit?.version ?? 0,
    editedAt: hasText ? (edit?.editedAt ?? null) : null,
    editedBy: hasText ? (edit?.editedBy ?? null) : null,
    builtInRevision: briefRevision(brief, salt),
    basedOnRevision: hasText ? (edit?.basedOnRevision ?? null) : null,
    text: edit?.text ?? brief.builtIn,
    builtIn: brief.builtIn,
  };
};

/* ── The checks a save must pass (A10 T7) ──────────────────────────────────── */

const blockWords = (name: string): string =>
  ({
    scope: "the scope block",
    data_rule: "the data rule",
    output_format: "the output format",
    continuation: "the continuation block",
    directive: "the directive block",
  })[name] ?? `the '${name}' block`;

/** One template problem in the editor's words. */
export const problemWords = (
  problem: TemplateProblem,
  spec: TemplateSpec,
  moment?: PromptMoment,
): PromptProblem => {
  const at = moment === undefined ? {} : { moment };
  switch (problem.kind) {
    case "missing_variable": {
      const variable = spec.variables.find(
        (item) => item.name === problem.name,
      );
      return {
        kind: "missing_variable",
        ...at,
        name: problem.name,
        message: `Missing required variable {{ V.${problem.name} }}.${variable === undefined ? "" : ` ${variable.description}.`}`,
      };
    }
    case "empty":
      return {
        kind: "empty",
        ...at,
        message:
          "The prompt is empty. Locked blocks alone don't tell the agent what to do.",
      };
    case "too_long":
      return {
        kind: "too_long",
        ...at,
        message: `The prompt is ${String(problem.chars)} characters; the most one may hold is 60,000.`,
      };
    case "missing_block":
      return {
        kind: "missing_block",
        ...at,
        name: problem.name,
        message: `${blockWords(problem.name)} is missing. Locked blocks can't be removed.`,
      };
    case "duplicate_block":
      return {
        kind: "duplicate_block",
        ...at,
        name: problem.name,
        message: `${blockWords(problem.name)} appears more than once.`,
      };
    case "unknown_block":
      return {
        kind: "unknown_block",
        ...at,
        name: problem.name,
        message: `${blockWords(problem.name)} is not one this text carries.`,
      };
  }
};

/** What a definition draft becomes, or every problem that refuses it. */
export const checkDefinitionDraft = (
  definition: DefinitionSpec,
  draft: AgentDefinitionDraft,
):
  | {
      readonly _tag: "ok";
      readonly description: string;
      readonly moments: PromptMoments;
      /** Whether the draft is bit's text exactly: saved as a reset, not as an edit. */
      readonly isBuiltIn: boolean;
    }
  | {
      readonly _tag: "invalid";
      readonly problems: readonly PromptProblem[];
    } => {
  const problems: PromptProblem[] = [];
  const description = draft.description.trim();
  if (description === "")
    problems.push({
      kind: "description",
      message: "The description is empty.",
    });
  if (description.length > MAX_DESCRIPTION_CHARS || description.includes("\n"))
    problems.push({
      kind: "description",
      message: `The description is one line of at most ${String(MAX_DESCRIPTION_CHARS)} characters.`,
    });
  const moments: Partial<Record<PromptMoment, PromptTemplate>> = {};
  for (const [moment, template] of Object.entries(draft.moments) as [
    PromptMoment,
    PromptTemplate | undefined,
  ][]) {
    if (template === undefined) continue;
    if (momentOf(definition, moment) === undefined)
      problems.push({
        kind: "unknown_moment",
        moment,
        message: `${definition.id} has no ${moment} text.`,
      });
  }
  for (const spec of definition.moments) {
    const template = normalise(
      draft.moments[spec.moment] ?? spec.builtIn,
      spec,
    );
    moments[spec.moment] = template;
    for (const problem of validate(template, spec))
      problems.push(problemWords(problem, spec, spec.moment));
  }
  if (problems.length > 0) return { _tag: "invalid", problems };
  const isBuiltIn =
    description === definition.description &&
    definition.moments.every((spec) =>
      sameTemplate(moments[spec.moment] ?? [], normalise(spec.builtIn, spec)),
    );
  return {
    _tag: "ok",
    description,
    moments: moments as PromptMoments,
    isBuiltIn,
  };
};

/** What a brief draft becomes, or every problem that refuses it. */
export const checkBriefDraft = (
  brief: BriefSpec,
  draft: BriefDraft,
):
  | {
      readonly _tag: "ok";
      readonly text: PromptTemplate;
      readonly isBuiltIn: boolean;
    }
  | {
      readonly _tag: "invalid";
      readonly problems: readonly PromptProblem[];
    } => {
  const text = normalise(draft.text, brief);
  const problems = validate(text, brief).map((problem) =>
    problemWords(problem, brief),
  );
  if (problems.length > 0) return { _tag: "invalid", problems };
  return {
    _tag: "ok",
    text,
    isBuiltIn: sameTemplate(text, normalise(brief.builtIn, brief)),
  };
};

/* ── The definitions other surfaces list ───────────────────────────────────── */

/**
 * The agent definitions one target's goal settings may name, with this target's
 * descriptions. **The one lookup** every settings save is checked against
 * (`goalSettingsCheck`'s catalogue): today bit's built-ins for every target; a target's own
 * challengers and workers join here when slices 4 and 5 add them.
 */
export const agentDefinitionsFor = (
  store: Store,
  targetId: string,
): Effect.Effect<
  readonly AgentDefinitionView[],
  Effect.Error<ReturnType<Store["definitionEdits"]>>
> =>
  Effect.map(store.definitionEdits(targetId), (edits) => {
    const byId = new Map(edits.map((edit) => [edit.definitionId, edit]));
    return BUILT_IN_GOAL_AGENT_DEFINITIONS.map((definition) => ({
      ...definition,
      description:
        byId.get(definition.id)?.description ?? definition.description,
    }));
  });

/**
 * The agents an importer conversation can run as on this target, as the agent chip lists
 * them: this target's definitions whose role the importer's session admits. Today that is
 * the importer's built-in, so the chip shows one agent.
 */
export const importerAgentsFor = (
  store: Store,
  targetId: string,
): Effect.Effect<
  readonly AgentView[],
  Effect.Error<ReturnType<Store["definitionEdits"]>>
> =>
  // Read through this target's rows so a custom importer — none exists before a later
  // slice — would join here and nowhere else. An archived one would not.
  Effect.map(store.definitionEdits(targetId), (edits) => {
    const archived = new Set(
      edits.filter((edit) => edit.archived).map((edit) => edit.definitionId),
    );
    return BUILT_IN_DEFINITIONS.filter(
      (definition) =>
        definition.role === "importer" && !archived.has(definition.id),
    ).map((definition) => ({
      id: definition.id,
      label: definitionLabel(definition.id),
      // From the role, never from the text: a prompt cannot change what it can write.
      writes: roleSpec(definition.role).writes,
    }));
  });

/** A built-in definition this server defines, by id. */
export const knownDefinition = (id: string): DefinitionSpec | undefined =>
  builtInDefinition(id);

/** A built-in brief this server defines, by id. */
export const knownBrief = (id: string): BriefSpec | undefined =>
  builtInBrief(id);
