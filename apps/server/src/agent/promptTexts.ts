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
 * **Part by part** (fix 1, M2). A definition's description and each of its moments are
 * stored and tracked on their own: a part nobody edited follows bit's text, bit's later
 * changes included, and "bit's text changed since your edit" is said of the parts that were
 * edited. A stored text is brought in step with bit's locked blocks wherever it is read
 * (`withLockedBlocks`): a block bit added after the edit is inserted at bit's position, so a
 * locked block is never missing from what is sent or from what the editor shows.
 *
 * **Hidden items are not found** (M3): a definition bit does not show yet (`hiddenUntil`) and a
 * brief whose moment does not exist yet answer the same 404 as an id bit never had, on read,
 * save and reset, and the index does not list them.
 *
 * **A row that cannot be read** (L2, L3) is reported as `unreadable`, with the reason in words:
 * every other row and route keeps working, a send that needs it is refused (never silently
 * sent as bit's text), the agent chip falls back to bit's definition, and Reset overwrites it.
 */
import {
  builtInGoalSettings,
  type AgentDefinitionDetail,
  type AgentDefinitionDraft,
  type AgentDefinitionSummary,
  type AgentDefinitionView,
  type AgentView,
  type DefinitionUse as DefinitionUseView,
  type GoalSettings,
  customPrefix,
  definitionSlugProblem,
  goalIsOpen,
  type BriefDetail,
  type BriefDraft,
  type BriefSummary,
  type PromptMoment,
  type PromptMoments,
  type PromptPartName,
  type PromptPartState,
  type PromptProblem,
  type PromptState,
  type PromptTemplate,
  type IntentWorker,
} from "@bit/contracts";
import {
  BUILT_IN_BRIEFS,
  BUILT_IN_DEFINITIONS,
  CUSTOM_ROLES,
  customDefinitionSpec,
  isCustomChallengerId,
  isCustomWorkerId,
  type CustomRole,
  briefRevision,
  builtInBrief,
  builtInDefinition,
  builtInMoments,
  momentOf,
  normalise,
  partRevision,
  roleSpec,
  sameTemplate,
  spellsReservedTag,
  validate,
  withLockedBlocks,
  type BriefSpec,
  type DefinitionSpec,
  type MomentSpec,
  type TemplateProblem,
  type TemplateSpec,
} from "@bit/prompts";
import { Effect } from "effect";

import {
  PromptRowError,
  type DefinitionParts,
  type StoredBriefEdit,
  type StoredDefinitionEdit,
  type StoredPart,
} from "../persistence/promptStore";
import type { ObservationStore } from "../persistence/store";
import { BUILT_IN_GOAL_AGENT_DEFINITIONS } from "./registry";

type Store = ObservationStore["Service"];

/** The longest a definition's description may be: one line in a list. */
export const MAX_DESCRIPTION_CHARS = 300;

/* ── Which definitions and briefs exist here ──────────────────────────────── */

/**
 * A definition this server shows, by id: bit's own, and not one hidden until a later slice
 * (`hiddenUntil`). A hidden one is "not found" on every prompts route, like an unknown id.
 */
export const knownDefinition = (id: string): DefinitionSpec | undefined => {
  const definition = builtInDefinition(id);
  return definition === undefined || definition.hiddenUntil !== undefined
    ? undefined
    : definition;
};

/**
 * A brief this server sends today, by id. A brief whose moment does not exist yet is not in
 * `BUILT_IN_BRIEFS` at all, so it is "not found" here like any other unknown id.
 */
export const knownBrief = (id: string): BriefSpec | undefined =>
  builtInBrief(id);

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

/** A stored moment brought in step with the spec's locked blocks. */
const inStep = (template: PromptTemplate, spec: MomentSpec | BriefSpec) =>
  withLockedBlocks(template, spec, spec.builtIn);

/** The refusal for a row this build cannot read. Logged where it is found. */
const unreadable = (table: string, rowId: string, detail: string) =>
  Effect.andThen(
    Effect.logWarning("a stored prompt edit cannot be read by this build", {
      table,
      rowId,
      detail,
    }),
    Effect.fail(new PromptRowError({ table, rowId, detail })),
  );

/**
 * The text in use on this target for one moment of a definition: its edit, in step with
 * bit's locked blocks, or bit's. One read, outside any transaction. A row that cannot be
 * read refuses the send with a `PromptRowError` that says so in words.
 */
export const definitionText = (
  store: Store,
  targetId: string,
  definitionId: string,
  moment: PromptMoment,
) =>
  Effect.flatMap(store.definitionEdit(targetId, definitionId), (edit) => {
    const spec = momentSpecOf(definitionId, moment);
    if (edit?.unreadable !== undefined)
      return unreadable(
        "agent_definition_edits",
        definitionId,
        edit.unreadable,
      );
    const stored = edit?.moments[moment]?.value;
    return Effect.succeed(
      stored === undefined ? spec.builtIn : inStep(stored, spec),
    );
  });

/**
 * The opening of a role that can have customs, as this target has it (goal-loop slices 4a,
 * 5b): the role's built-in (an edit, or bit's), or a custom's own stored text with its
 * locked blocks in step. A custom with no readable opening is refused — so a challenger's
 * stage is skipped, and a worker's start is refused — rather than sent the built-in's words
 * under the custom's name.
 */
export const customRoleOpeningText = (
  store: Store,
  targetId: string,
  role: CustomRole,
  definitionId: string,
) => {
  const builtIn = CUSTOM_ROLES[role];
  if (definitionId === builtIn)
    return definitionText(store, targetId, definitionId, "opening");
  return Effect.flatMap(
    store.definitionEdit(targetId, definitionId),
    (edit) => {
      const spec = momentSpecOf(builtIn, "opening");
      if (edit === undefined || edit.role !== role || !isCustom(edit))
        return unreadable(
          "agent_definition_edits",
          definitionId,
          `no custom ${role} of that name exists on this target`,
        );
      if (edit.unreadable !== undefined)
        return unreadable(
          "agent_definition_edits",
          definitionId,
          edit.unreadable,
        );
      const stored = edit.moments.opening?.value;
      if (stored === undefined)
        return unreadable(
          "agent_definition_edits",
          definitionId,
          `the custom ${role} has no opening text`,
        );
      return Effect.succeed(inStep(stored, spec));
    },
  );
};

/** A challenger stage's opening as this target has it (goal-loop slice 4a). */
export const challengerOpeningText = (
  store: Store,
  targetId: string,
  definitionId: string,
) => customRoleOpeningText(store, targetId, "challenger", definitionId);

/**
 * A worker's opening as this target has it (goal-loop slice 5b): the built-in worker's (an
 * edit, or bit's) or a custom worker's own. Read at every start, so an edit applies from the
 * next worker bit starts, running chains included.
 */
export const workerOpeningText = (
  store: Store,
  targetId: string,
  definitionId: string,
) => customRoleOpeningText(store, targetId, "worker", definitionId);

/** The text in use on this target for one brief. One read, outside any transaction. */

export const briefText = (
  store: Store,
  targetId: string,
  briefId: BriefSpec["id"],
) =>
  Effect.flatMap(store.briefEdit(targetId, briefId), (edit) => {
    const spec = builtInBrief(briefId);
    if (spec === undefined) throw new Error(`bit defines no brief ${briefId}`);
    if (edit?.unreadable !== undefined)
      return unreadable("brief_edits", briefId, edit.unreadable);
    return Effect.succeed(
      edit?.text === undefined ? spec.builtIn : inStep(edit.text.value, spec),
    );
  });

/* ── Where a text comes from ───────────────────────────────────────────────── */

/** One part's state: bit's, edited, or edited and since changed by bit. */
const partState = (
  part: StoredPart<unknown> | undefined,
  revision: string | undefined,
): PromptState =>
  part === undefined
    ? "built_in"
    : part.basedOnRevision === revision
      ? "edited"
      : "changed";

/** A whole record's state from its parts': changed wins over edited over bit's. */
const overall = (states: readonly PromptState[]): PromptState =>
  states.includes("unreadable")
    ? "unreadable"
    : states.includes("changed")
      ? "changed"
      : states.includes("edited")
        ? "edited"
        : "built_in";

/** Every part of a definition and where its text comes from. */
const partStates = (
  definition: DefinitionSpec,
  edit: StoredDefinitionEdit | undefined,
  salt: string,
): readonly PromptPartState[] => {
  if (edit?.unreadable !== undefined)
    return [
      { part: "description", state: "unreadable" },
      ...definition.moments.map((spec) => ({
        part: spec.moment,
        state: "unreadable" as const,
      })),
    ];
  return [
    {
      part: "description",
      state: partState(
        edit?.description,
        partRevision(definition, "description", salt),
      ),
    },
    ...definition.moments.map((spec) => ({
      part: spec.moment,
      state: partState(
        edit?.moments[spec.moment],
        partRevision(definition, spec.moment, salt),
      ),
    })),
  ];
};

/** Whether any part of the row holds an edit (or the row cannot be read). */
const isEdited = (edit: StoredDefinitionEdit | undefined): boolean =>
  edit !== undefined &&
  (edit.unreadable !== undefined ||
    edit.description !== undefined ||
    Object.keys(edit.moments).length > 0);

/** A definition's label: its role's name, for a built-in. Customs (a later slice) are their id. */
export const definitionLabel = (definitionId: string): string => {
  const definition = builtInDefinition(definitionId);
  return definition === undefined
    ? definitionId
    : roleSpec(definition.role).label;
};

/** Whether bit's built-in goal settings name a definition. */
const builtInDefaultsName = (definitionId: string): boolean => {
  const settings = builtInGoalSettings();
  return (
    settings.defaultWorker.definitionId === definitionId ||
    settings.plannerChain.some((agent) => agent.definitionId === definitionId)
  );
};

/**
 * "Goal defaults · 2 goals", "Built-in defaults", "1 goal", "2 goals · 1 intent", "Not
 * used". Intents count only for a worker (slice 5b): open and claimed ones whose chain names it.
 */
const usedByWords = (
  definitionId: string,
  use: {
    readonly defaults: boolean;
    readonly defaultsSaved: boolean;
    readonly goals: number;
    readonly intents: number;
  },
) => {
  const goals =
    use.goals === 0
      ? ""
      : `${String(use.goals)} goal${use.goals === 1 ? "" : "s"}`;
  const intents =
    use.intents === 0
      ? ""
      : `${String(use.intents)} intent${use.intents === 1 ? "" : "s"}`;
  // With no saved defaults, a new goal copies bit's built-in record, so a definition that
  // record names is used by it.
  const defaults = use.defaults
    ? "Goal defaults"
    : !use.defaultsSaved && builtInDefaultsName(definitionId)
      ? "Built-in defaults"
      : "";
  const words = [defaults, goals, intents].filter((part) => part !== "");
  return words.length === 0 ? "Not used" : words.join(" · ");
};

/** Who on this target uses a definition, in the index's words (A10 T2). */
const usedBy = (store: Store, targetId: string, definition: DefinitionSpec) => {
  switch (definition.role) {
    case "importer":
      return Effect.succeed("Target import");
    case "goal":
      return Effect.succeed("Every goal's chat");
    default:
      return Effect.map(store.definitionUse(targetId, definition.id), (use) =>
        usedByWords(definition.id, use),
      );
  }
};

/** Target settings › Agents and › Briefs, for one target. Hidden items are not listed. */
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
    if (definition.hiddenUntil !== undefined) continue;
    const edit = edits.get(definition.id);
    if (edit?.unreadable !== undefined)
      yield* Effect.logWarning(
        "a stored prompt edit cannot be read by this build",
        { definitionId: definition.id, detail: edit.unreadable },
      );
    const edited = isEdited(edit);
    const parts = partStates(definition, edit, salt);
    definitions.push({
      id: definition.id,
      role: definition.role,
      description: edit?.description?.value ?? definition.description,
      state: overall(parts.map((part) => part.state)),
      parts,
      usedBy: yield* usedBy(store, targetId, definition),
      editedAt: edited ? (edit?.editedAt ?? null) : null,
      editedBy: edited ? (edit?.editedBy ?? null) : null,
      version: edit?.version ?? 0,
      custom: false,
      archived: false,
    });
  }
  // This target's custom challengers and workers (goal-loop slices 4a, 5b), archived ones
  // included: the index's filter decides what shows.
  for (const edit of edits.values()) {
    if (!isCustom(edit)) continue;
    const state: PromptState =
      edit.unreadable === undefined ? "edited" : "unreadable";
    definitions.push({
      id: edit.definitionId,
      role: customRole(edit),
      description: edit.description?.value ?? "",
      state,
      parts: [
        { part: "description", state },
        { part: "opening", state },
      ],
      usedBy: usedByWords(
        edit.definitionId,
        yield* store.definitionUse(targetId, edit.definitionId),
      ),
      editedAt: edit.editedAt,
      editedBy: edit.editedBy,
      version: edit.version,
      custom: true,
      archived: edit.archived,
    });
  }
  const briefs: BriefSummary[] = BUILT_IN_BRIEFS.map((brief) => {
    const edit = briefEdits.get(brief.id);
    const edited = edit?.text !== undefined || edit?.unreadable !== undefined;
    return {
      id: brief.id,
      state:
        edit?.unreadable !== undefined
          ? "unreadable"
          : partState(edit?.text, briefRevision(brief, salt)),
      editedAt: edited ? (edit?.editedAt ?? null) : null,
      editedBy: edited ? (edit?.editedBy ?? null) : null,
      version: edit?.version ?? 0,
    };
  });
  return { targetId, definitions, briefs };
});

/** One definition as its editor reads it, its stored moments in step with bit's blocks. */
export const definitionDetail = (
  targetId: string,
  definition: DefinitionSpec,
  edit: StoredDefinitionEdit | undefined,
  salt: string,
): AgentDefinitionDetail => {
  const parts = partStates(definition, edit, salt);
  const edited = isEdited(edit);
  return {
    targetId,
    id: definition.id,
    role: definition.role,
    description: edit?.description?.value ?? definition.description,
    builtInDescription: definition.description,
    state: overall(parts.map((part) => part.state)),
    version: edit?.version ?? 0,
    editedAt: edited ? (edit?.editedAt ?? null) : null,
    editedBy: edited ? (edit?.editedBy ?? null) : null,
    unreadable: edit?.unreadable ?? null,
    moments: Object.fromEntries(
      definition.moments.map((spec) => {
        const stored = edit?.moments[spec.moment]?.value;
        return [
          spec.moment,
          stored === undefined ? spec.builtIn : inStep(stored, spec),
        ];
      }),
    ) as PromptMoments,
    builtIn: builtInMoments(definition),
    parts,
    custom: false,
    archived: false,
  };
};

/* ── Custom challengers and workers (goal-loop slices 4a, 5b, A10 T8/T9) ───── */

/**
 * Whether a stored row is a custom definition of this target: a `challenger-…` stored as a
 * challenger, or a `worker-…` stored as a worker. Its role is its row's, and its tools are
 * that role's — never anything its text says.
 */
export const isCustom = (edit: StoredDefinitionEdit): boolean =>
  (edit.role === "challenger" && isCustomChallengerId(edit.definitionId)) ||
  (edit.role === "worker" && isCustomWorkerId(edit.definitionId));

/** A custom row's role. Only called on a row {@link isCustom} admits. */
export const customRole = (edit: StoredDefinitionEdit): CustomRole =>
  edit.role === "worker" ? "worker" : "challenger";

const roleBase = (role: CustomRole): DefinitionSpec => {
  const base = builtInDefinition(CUSTOM_ROLES[role]);
  if (base === undefined) throw new Error(`bit defines no ${role}`);
  return base;
};

/** A custom definition's spec, from its row. */
export const customSpec = (edit: StoredDefinitionEdit): DefinitionSpec =>
  customDefinitionSpec(
    customRole(edit),
    edit.definitionId,
    edit.description?.value ?? "",
  );

/**
 * A custom definition as its editor reads it: its own description and opening (its role's
 * built-in text only if the row has none), always `edited`, never reset to a built-in.
 */
export const customDetail = (
  targetId: string,
  edit: StoredDefinitionEdit,
): AgentDefinitionDetail => {
  const role = customRole(edit);
  const base = roleBase(role);
  const opening = momentSpecOf(CUSTOM_ROLES[role], "opening");
  const state: PromptState =
    edit.unreadable === undefined ? "edited" : "unreadable";
  const stored = edit.moments.opening?.value;
  return {
    targetId,
    id: edit.definitionId,
    role,
    description: edit.description?.value ?? "",
    builtInDescription: base.description,
    state,
    version: edit.version,
    editedAt: edit.editedAt,
    editedBy: edit.editedBy,
    unreadable: edit.unreadable ?? null,
    moments: {
      opening: stored === undefined ? opening.builtIn : inStep(stored, opening),
    },
    builtIn: builtInMoments(base),
    parts: [
      { part: "description", state },
      { part: "opening", state },
    ],
    custom: true,
    archived: edit.archived,
  };
};

/**
 * A custom's parts as saved: its description and its opening are always its own, whatever
 * they equal, so a custom never silently starts following bit's challenger text.
 */
export const customParts = (checked: {
  readonly description: string;
  readonly moments: Readonly<Partial<Record<PromptMoment, PromptTemplate>>>;
}): DefinitionParts => ({
  description: { value: checked.description, basedOnRevision: null },
  opening:
    checked.moments.opening === undefined
      ? null
      : { value: checked.moments.opening, basedOnRevision: null },
  followUp: null,
  resume: null,
});

/**
 * Why a New agent definition submission cannot be created, as problems the dialog shows by
 * its fields (A10 T9), or the custom's full id when it can. Uniqueness is checked against
 * the built-ins and every row of this target, archived customs included.
 */
export const newDefinitionProblems = (
  draft: {
    readonly role: CustomRole;
    readonly slug: string;
    readonly description: string;
    readonly copyFrom: string;
  },
  edits: readonly StoredDefinitionEdit[],
):
  | { readonly _tag: "ok"; readonly id: string }
  | {
      readonly _tag: "invalid";
      readonly problems: readonly PromptProblem[];
    } => {
  const problems: PromptProblem[] = [];
  const slugProblem = definitionSlugProblem(draft.slug);
  const id = `${customPrefix(draft.role)}${draft.slug}`;
  if (slugProblem !== undefined)
    problems.push({ kind: "description", name: "slug", message: slugProblem });
  else if (
    builtInDefinition(id) !== undefined ||
    edits.some((edit) => edit.definitionId === id)
  )
    problems.push({
      kind: "description",
      name: "slug",
      message: `${id} already exists on this target. Choose another name.`,
    });
  const description = draft.description.trim();
  if (description === "")
    problems.push({
      kind: "description",
      message: "The description is empty.",
    });
  else if (
    description.length > MAX_DESCRIPTION_CHARS ||
    description.includes("\n")
  )
    problems.push({
      kind: "description",
      message: `The description is one line of at most ${String(MAX_DESCRIPTION_CHARS)} characters.`,
    });
  // The role's built-in, or an active custom of the same role: the copy always starts with
  // every locked block and a prompt known to work (A10 T9).
  const source =
    draft.copyFrom === CUSTOM_ROLES[draft.role]
      ? true
      : edits.some(
          (edit) =>
            edit.definitionId === draft.copyFrom &&
            isCustom(edit) &&
            customRole(edit) === draft.role &&
            !edit.archived,
        );
  if (!source)
    problems.push({
      kind: "description",
      name: "copyFrom",
      message: `'${draft.copyFrom}' is not a ${draft.role} this target has to copy from.`,
    });
  return problems.length > 0
    ? { _tag: "invalid", problems }
    : { _tag: "ok", id };
};

/**
 * Where a definition is used (A10 T8): Goal defaults' chain and default worker, each open
 * goal's, and — for a worker (slice 5b) — every open or claimed intent whose chain names it.
 * `runningIntents` are the intents a worker runs now: an archived worker keeps running there.
 */
export const definitionUsage = Effect.fnUntraced(function* (
  store: Store,
  targetId: string,
  definitionId: string,
  runningGoals: ReadonlySet<string>,
  /**
   * The attempts a worker runs now (slice 5b fix 1, L2): a use is "running" only where a
   * worker of **this** definition runs — the one its attempt recorded it ran as.
   */
  runningAttempts: readonly { readonly attemptId: string }[] = [],
) {
  const uses: DefinitionUseView[] = [];
  // Which goals and intents a worker of this definition runs in right now.
  const runningHere: { goalId: string; intentId: string }[] = [];
  for (const running of runningAttempts) {
    const row = yield* store.loadAttempt(running.attemptId, targetId);
    if (row === undefined || row.definition_id !== definitionId) continue;
    const intent = yield* store.intent(row.intent_id);
    if (intent !== undefined)
      runningHere.push({ goalId: intent.goalId, intentId: intent.intentId });
  }
  const named = (settings: GoalSettings) => {
    const positions: { readonly position: string; readonly worker: boolean }[] =
      [];
    settings.plannerChain.forEach((agent, index) => {
      if (agent.definitionId !== definitionId) return;
      positions.push({
        position:
          index === settings.plannerChain.length - 1
            ? "Main agent"
            : `Planner chain · Challenger ${String(index + 1)}`,
        worker: false,
      });
    });
    if (settings.defaultWorker.definitionId === definitionId)
      positions.push({ position: "Default worker", worker: true });
    return positions;
  };
  const defaults = yield* store.goalDefaults(targetId);
  if (defaults !== undefined)
    for (const { position } of named(defaults.settings))
      uses.push({
        kind: "defaults",
        goalId: null,
        goalTitle: null,
        position,
        running: false,
      });
  for (const goal of yield* store.goals()) {
    if (!goalIsOpen(goal.status)) continue;
    const stored = yield* Effect.result(store.goalSettings(goal.goalId));
    if (stored._tag === "Failure") continue;
    for (const { position, worker } of named(stored.success.settings))
      uses.push({
        kind: "goal",
        goalId: goal.goalId,
        goalTitle: goal.title,
        position,
        // A chain stage runs while the goal's round does; a default worker while a worker
        // of this definition runs one of the goal's intents.
        running: worker
          ? runningHere.some((each) => each.goalId === goal.goalId)
          : runningGoals.has(goal.goalId),
      });
  }
  for (const intent of yield* store.intentsNaming(targetId, definitionId)) {
    const workers = chainWorkersOf(intent.workers);
    const suggested = chainWorkersOf(intent.suggested_workers);
    // The chain as it runs: the main agent's workers (the goal's default worker when it
    // chose none — counted under the goal above), then the operator's suggested ones.
    const chain: readonly (IntentWorker | undefined)[] = [
      ...(workers.length === 0 ? [undefined] : workers),
      ...suggested,
    ];
    const numbers = chain.flatMap((worker, index) =>
      worker?.definitionId === definitionId ? [index + 1] : [],
    );
    uses.push({
      kind: "intent",
      goalId: intent.goal_id,
      goalTitle: intent.goal_title,
      position: `${numbers.length === 1 ? "Worker" : "Workers"} ${numbers.join(", ")} of a${intent.status === "open" ? "n open" : " claimed"} intent`,
      running: runningHere.some((each) => each.intentId === intent.intent_id),
      intentId: intent.intent_id,
      question: intent.question,
    });
  }
  return uses;
});

/** An intent's stored workers (JSON), as far as they read; a row that does not, none. */
const chainWorkersOf = (json: string | null): readonly IntentWorker[] => {
  if (json === null) return [];
  try {
    const parsed: unknown = JSON.parse(json);
    return Array.isArray(parsed)
      ? parsed.filter(
          (each): each is IntentWorker =>
            typeof each === "object" &&
            each !== null &&
            typeof (each as { definitionId?: unknown }).definitionId ===
              "string",
        )
      : [];
  } catch {
    return [];
  }
};

/** One brief as its editor reads it. */
export const briefDetail = (
  targetId: string,
  brief: BriefSpec,
  edit: StoredBriefEdit | undefined,
  salt: string,
): BriefDetail => {
  const edited = edit?.text !== undefined || edit?.unreadable !== undefined;
  return {
    targetId,
    id: brief.id,
    state:
      edit?.unreadable !== undefined
        ? "unreadable"
        : partState(edit?.text, briefRevision(brief, salt)),
    version: edit?.version ?? 0,
    editedAt: edited ? (edit?.editedAt ?? null) : null,
    editedBy: edited ? (edit?.editedBy ?? null) : null,
    unreadable: edit?.unreadable ?? null,
    builtInRevision: briefRevision(brief, salt),
    basedOnRevision: edit?.text?.basedOnRevision ?? null,
    text:
      edit?.text === undefined ? brief.builtIn : inStep(edit.text.value, brief),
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
    case "reserved_tag":
      return {
        kind: "reserved_tag",
        ...at,
        message:
          "The text spells <bit_message, bit's own tag. Only the app writes it, round every message; rephrase that part.",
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
      readonly moments: Readonly<Partial<Record<PromptMoment, PromptTemplate>>>;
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
  if (spellsReservedTag(description))
    problems.push({
      kind: "reserved_tag",
      message:
        "The description spells <bit_message, bit's own tag. Only the app writes it.",
    });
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
  const moments: Partial<Record<PromptMoment, PromptTemplate>> = {};
  for (const spec of definition.moments) {
    // In step with the spec's blocks before it is checked, so a block bit added since the
    // editor opened is never reported missing.
    const template = normalise(
      inStep(draft.moments[spec.moment] ?? spec.builtIn, spec),
      spec,
    );
    moments[spec.moment] = template;
    for (const problem of validate(template, spec))
      problems.push(problemWords(problem, spec, spec.moment));
  }
  if (problems.length > 0) return { _tag: "invalid", problems };
  return { _tag: "ok", description, moments };
};

/**
 * The parts a checked draft stores: a part that is bit's text exactly is `null` and follows
 * bit; an edited part keeps the revision of bit's text it first started from when it was
 * already edited, so saving never quietly clears "bit's text changed since your edit".
 */
export const draftParts = (
  definition: DefinitionSpec,
  checked: {
    readonly description: string;
    readonly moments: Readonly<Partial<Record<PromptMoment, PromptTemplate>>>;
  },
  current: StoredDefinitionEdit | undefined,
  salt: string,
): DefinitionParts => {
  const readable = current?.unreadable === undefined ? current : undefined;
  const moment = (name: PromptMoment): StoredPart<PromptTemplate> | null => {
    const spec = momentOf(definition, name);
    const value = checked.moments[name];
    if (spec === undefined || value === undefined) return null;
    if (sameTemplate(value, normalise(spec.builtIn, spec))) return null;
    return {
      value,
      basedOnRevision:
        readable?.moments[name]?.basedOnRevision ??
        partRevision(definition, name, salt) ??
        null,
    };
  };
  return {
    description:
      checked.description === definition.description
        ? null
        : {
            value: checked.description,
            basedOnRevision:
              readable?.description?.basedOnRevision ??
              partRevision(definition, "description", salt) ??
              null,
          },
    opening: moment("opening"),
    followUp: moment("followUp"),
    resume: moment("resume"),
  };
};

/** Whether a set of parts holds no edit at all: everything follows bit. */
export const noEdits = (parts: DefinitionParts): boolean =>
  parts.description === null &&
  parts.opening === null &&
  parts.followUp === null &&
  parts.resume === null;

/**
 * The parts left after "Use bit's new text" on `names`: those parts follow bit again, and
 * every other part keeps its edit exactly as stored.
 */
export const partsWithout = (
  current: StoredDefinitionEdit | undefined,
  names: readonly PromptPartName[],
): DefinitionParts => {
  const readable = current?.unreadable === undefined ? current : undefined;
  const keep = <A>(name: PromptPartName, part: StoredPart<A> | undefined) =>
    names.includes(name) || part === undefined ? null : part;
  return {
    description: keep("description", readable?.description),
    opening: keep("opening", readable?.moments.opening),
    followUp: keep("followUp", readable?.moments.followUp),
    resume: keep("resume", readable?.moments.resume),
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
  const text = normalise(inStep(draft.text, brief), brief);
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
 * (`goalSettingsCheck`'s catalogue): today bit's built-ins for every target — the challenger
 * included, since a goal's settings may name it though no editor shows it yet; a target's
 * own challengers and workers join here when slices 4 and 5 add them.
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
    return [
      ...BUILT_IN_GOAL_AGENT_DEFINITIONS.map((definition) => ({
        ...definition,
        description:
          byId.get(definition.id)?.description?.value ?? definition.description,
      })),
      // This target's custom challengers and workers (goal-loop slices 4a, 5b). An archived
      // one is listed too, so a chain that already names it stays valid; pickers leave it
      // out.
      ...edits
        .filter((edit) => isCustom(edit) && edit.unreadable === undefined)
        .map((edit) => ({
          id: edit.definitionId,
          role: customRole(edit),
          description: edit.description?.value ?? "",
          builtIn: false,
          archived: edit.archived,
        })),
    ];
  });

/**
 * The agents an importer conversation can run as on this target, as the agent chip lists
 * them: this target's definitions whose role the importer's session admits. Today that is
 * the importer's built-in, so the chip shows one agent. A row that cannot be read does not
 * take the chip down: the definition is listed as bit's, and the row is logged.
 */
export const importerAgentsFor = (
  store: Store,
  targetId: string,
): Effect.Effect<
  readonly AgentView[],
  Effect.Error<ReturnType<Store["definitionEdits"]>>
> =>
  Effect.flatMap(store.definitionEdits(targetId), (edits) =>
    Effect.gen(function* () {
      for (const edit of edits) {
        if (edit.unreadable !== undefined)
          yield* Effect.logWarning(
            "a stored prompt edit cannot be read by this build; the agent chip lists bit's definition",
            { definitionId: edit.definitionId, detail: edit.unreadable },
          );
      }
      const archived = new Set(
        edits
          .filter((edit) => edit.archived && edit.unreadable === undefined)
          .map((edit) => edit.definitionId),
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
    }),
  );

/**
 * Why a worker definition cannot be put on an intent here, or `undefined` when it can (goal-
 * loop slice 5b): Suggest a worker…, Resume in another worker… and the main agent's
 * `add_intent` all check it. It must be a worker definition this target has — the built-in
 * or one of its customs — and an archived one is refused unless `kept`: an archived worker
 * keeps running where it already is, and is never added anywhere new.
 */
export const workerChoiceProblem = (
  definitions: readonly AgentDefinitionView[],
  definitionId: string,
  kept = false,
): string | undefined => {
  const definition = definitions.find(
    (each) => each.id === definitionId && each.role === "worker",
  );
  if (definition === undefined)
    return `'${definitionId}' is not a worker definition this target has.`;
  if (definition.archived && !kept)
    return `'${definitionId}' is archived: it keeps running where it is already used, but it cannot be added anywhere new. Restore it in Target settings › Agents first.`;
  return undefined;
};
