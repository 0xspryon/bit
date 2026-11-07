/**
 * A goal's settings, and the target's goal defaults they are copied from.
 *
 * **One schema, one validator, one UI component.** {@link GoalSettings} is what a goal
 * holds (`goals.settings`), what a target's defaults hold (`goal_defaults.settings`) and
 * what the settings form edits, and {@link goalSettingsProblems} is the one validator: the
 * schema runs it as its check, so the server refuses what the form would refuse and the
 * form says why in the same words.
 *
 * ## Copied on create, never linked
 *
 * A new goal copies the target's defaults (or the built-in ones, {@link builtInGoalSettings})
 * into its own row and stamps where they came from ({@link SettingsOrigin}). Editing the
 * defaults later never changes a goal that already exists, and resolution — built-in, then
 * target defaults, then the goal — happens only at creation.
 *
 * ## Agents are references
 *
 * A chain entry names its agent definition by id ({@link ChainAgent.agentDefinitionId}).
 * The definitions are the server's; a settings record naming one the server no longer
 * defines is kept as it is and flagged ({@link missingAgentDefinitions}), never dropped and
 * never a failure to create a goal.
 *
 * ## The harness and the model
 *
 * {@link AgentChoice} names a harness *instance* id and a model id, each `null` for "the
 * server's default": a target's defaults outlive any one harness configuration, so the
 * built-in record names no harness at all rather than one this server happens to have.
 *
 * Browser-safe: Effect Schema only. No server, Bun, Node or persistence imports.
 */
import { Schema } from "effect";

/** Epoch milliseconds. `Schema.Finite` so NaN and Infinity are refused, not shipped. */
const EpochMillis = Schema.Finite.annotate({
  description: "Epoch milliseconds.",
});

/** The main agent's definition id: the planner, always last in a chain. */
export const MAIN_AGENT_DEFINITION_ID = "planner";
/** The definition a challenger added from the form starts as. */
export const CHALLENGER_DEFINITION_ID = "challenger";

/** The most challengers one chain holds, before its main agent. */
export const MAX_CHALLENGERS = 6;
/** The longest instruction a challenger takes, in characters: one line to a paragraph. */
export const MAX_INSTRUCTION_CHARS = 2000;
export const MIN_INTENTS_PER_ROUND = 1;
export const MAX_INTENTS_PER_ROUND = 50;
export const MIN_CONCURRENT = 1;
export const MAX_CONCURRENT = 20;

/** A harness instance and a model in it; `null` is "the server's default" for either. */
export const AgentChoice = Schema.Struct({
  harness: Schema.NullOr(Schema.String),
  model: Schema.NullOr(Schema.String),
});
export type AgentChoice = typeof AgentChoice.Type;

/** One agent in a planner chain: a challenger, or the main agent last. */
export const ChainAgent = Schema.Struct({
  /** The agent definition, by id. The main agent's is {@link MAIN_AGENT_DEFINITION_ID}. */
  agentDefinitionId: Schema.String,
  harness: Schema.NullOr(Schema.String),
  model: Schema.NullOr(Schema.String),
  /** What this agent is asked to do. The main agent's is empty: its prompt is the round's. */
  instruction: Schema.String,
});
export type ChainAgent = typeof ChainAgent.Type;

/** What the first agent of each planner round is given. */
export const BriefingSettings = Schema.Struct({
  observations: Schema.Boolean,
  closedIntents: Schema.Boolean,
  attemptSummaries: Schema.Boolean,
});
export type BriefingSettings = typeof BriefingSettings.Type;

const GoalSettingsFields = Schema.Struct({
  /** Preselects the harness and model of a goal chat's first message. */
  goalAgent: AgentChoice,
  /** Challengers in order, then the main agent, always last. */
  plannerChain: Schema.Array(ChainAgent),
  intentsPerRound: Schema.Finite,
  requireApproval: Schema.Boolean,
  /** The worker a run uses when nothing chose one for its intent. */
  workerDefault: AgentChoice,
  briefing: BriefingSettings,
  planAutomatically: Schema.Boolean,
  maxConcurrent: Schema.Finite,
});
type GoalSettingsShape = typeof GoalSettingsFields.Type;

/**
 * Everything wrong with a settings record, as sentences. Empty means valid.
 *
 * **The one validator.** {@link GoalSettings} runs it as its check, the server's decode of
 * a save is therefore this function, and the form calls it to say the same sentences before
 * anything is sent.
 */
export const goalSettingsProblems = (
  settings: GoalSettingsShape,
): readonly string[] => {
  const problems: string[] = [];
  const chain = settings.plannerChain;
  const last = chain.at(-1);
  if (last === undefined) {
    problems.push("The planner chain needs its main agent.");
  } else if (last.agentDefinitionId !== MAIN_AGENT_DEFINITION_ID) {
    problems.push(
      "The main agent must be the last agent in the planner chain.",
    );
  }
  const mains = chain.filter(
    (agent) => agent.agentDefinitionId === MAIN_AGENT_DEFINITION_ID,
  ).length;
  if (mains > 1) {
    problems.push("A planner chain has exactly one main agent.");
  }
  if (chain.length - 1 > MAX_CHALLENGERS) {
    problems.push(
      `A planner chain holds at most ${String(MAX_CHALLENGERS)} challengers.`,
    );
  }
  chain.forEach((agent, index) => {
    if (agent.agentDefinitionId.trim() === "") {
      problems.push(`Agent ${String(index + 1)} names no agent definition.`);
    }
    if (agent.instruction.length > MAX_INSTRUCTION_CHARS) {
      problems.push(
        `Agent ${String(index + 1)}'s instruction is over ${String(MAX_INSTRUCTION_CHARS)} characters.`,
      );
    }
  });
  const whole = (value: number, min: number, max: number) =>
    Number.isInteger(value) && value >= min && value <= max;
  if (
    !whole(
      settings.intentsPerRound,
      MIN_INTENTS_PER_ROUND,
      MAX_INTENTS_PER_ROUND,
    )
  ) {
    problems.push(
      `Intents per round is a whole number from ${String(MIN_INTENTS_PER_ROUND)} to ${String(MAX_INTENTS_PER_ROUND)}.`,
    );
  }
  if (!whole(settings.maxConcurrent, MIN_CONCURRENT, MAX_CONCURRENT)) {
    problems.push(
      `Intents at once is a whole number from ${String(MIN_CONCURRENT)} to ${String(MAX_CONCURRENT)}.`,
    );
  }
  return problems;
};

/** A goal's settings, or a target's goal defaults: the same record. */
export const GoalSettings = GoalSettingsFields.check(
  Schema.makeFilter((settings: GoalSettingsShape) => {
    const problems = goalSettingsProblems(settings);
    return problems.length === 0 ? undefined : problems.join(" ");
  }),
);
export type GoalSettings = typeof GoalSettings.Type;

/** The main agent of a chain: the last entry, which validation guarantees is the planner. */
export const mainAgentOf = (settings: GoalSettings): ChainAgent | undefined =>
  settings.plannerChain.at(-1);

/** The challengers of a chain: everything before the main agent. */
export const challengersOf = (settings: GoalSettings): readonly ChainAgent[] =>
  settings.plannerChain.slice(0, -1);

/**
 * The built-in defaults: the main agent alone on the server's default harness and model.
 *
 * Every value describes what this build does when nothing is configured, rather than what a
 * later build will: intents arrive `open` (no approval step), nothing plans on its own, and
 * one run goes at a time per target. Five intents per round is the planner's own default
 * budget (`DEFAULT_ROUND_BUDGET`).
 *
 * What a target with no defaults of its own copies, what "Start from built-in defaults"
 * copies, and what "Reset to built-in defaults" puts back. Migration `0004` writes a literal
 * snapshot of this record into every goal that existed before settings did; it is a copy
 * frozen there, so changing this function changes new goals only.
 */
export const builtInGoalSettings = (): GoalSettings => ({
  goalAgent: { harness: null, model: null },
  plannerChain: [
    {
      agentDefinitionId: MAIN_AGENT_DEFINITION_ID,
      harness: null,
      model: null,
      instruction: "",
    },
  ],
  intentsPerRound: 5,
  requireApproval: false,
  workerDefault: { harness: null, model: null },
  briefing: {
    observations: true,
    closedIntents: true,
    attemptSummaries: false,
  },
  planAutomatically: false,
  maxConcurrent: 1,
});

/** Where a goal's settings came from. Stamped at creation, and again by a reset. */
export const SettingsOrigin = Schema.Union([
  Schema.Literal("built_in"),
  Schema.Struct({
    /** The defaults version that was copied. */
    defaultsVersion: Schema.Int,
    /** When it was copied. */
    copiedAt: EpochMillis,
  }),
]);
export type SettingsOrigin = typeof SettingsOrigin.Type;

/**
 * The parts of a settings record, as the form groups them and the defaults strip names
 * what changed ("changed since: planner chain").
 */
export const GoalSettingsSection = Schema.Literals([
  "goal_agent",
  "planner_chain",
  "planner",
  "workers",
  "briefing",
  "running",
]);
export type GoalSettingsSection = typeof GoalSettingsSection.Type;

const sectionValue = (
  settings: GoalSettings,
  section: GoalSettingsSection,
): unknown => {
  switch (section) {
    case "goal_agent":
      return settings.goalAgent;
    case "planner_chain":
      return settings.plannerChain;
    case "planner":
      return [settings.intentsPerRound, settings.requireApproval];
    case "workers":
      return settings.workerDefault;
    case "briefing":
      return settings.briefing;
    case "running":
      return [settings.planAutomatically, settings.maxConcurrent];
  }
};

/** The sections in which two settings records differ, in the form's order. */
export const changedSections = (
  from: GoalSettings,
  to: GoalSettings,
): readonly GoalSettingsSection[] =>
  GoalSettingsSection.literals.filter(
    (section) =>
      JSON.stringify(sectionValue(from, section)) !==
      JSON.stringify(sectionValue(to, section)),
  );

/** "planner chain", "goal agent": a section as the strip says it. */
export const sectionLabel = (section: GoalSettingsSection): string => {
  switch (section) {
    case "goal_agent":
      return "goal agent";
    case "planner_chain":
      return "planner chain";
    case "planner":
      return "planner";
    case "workers":
      return "workers";
    case "briefing":
      return "briefing";
    case "running":
      return "while running";
  }
};

/** An agent definition a chain may name, as the browser sees it. */
export const ChainAgentDefinitionView = Schema.Struct({
  id: Schema.String,
  /** Its name on the pill: "Challenger". */
  label: Schema.String,
  /** True for the main agent's definition, which only the last chain entry uses. */
  main: Schema.Boolean,
});
export type ChainAgentDefinitionView = typeof ChainAgentDefinitionView.Type;

/**
 * The definition ids a settings record names that the server does not define, once each,
 * in chain order. Empty when every reference resolves.
 */
export const missingAgentDefinitions = (
  settings: GoalSettings,
  definitions: readonly ChainAgentDefinitionView[],
): readonly string[] => {
  const known = new Set(definitions.map((definition) => definition.id));
  const missing: string[] = [];
  for (const agent of settings.plannerChain) {
    if (!known.has(agent.agentDefinitionId)) {
      if (!missing.includes(agent.agentDefinitionId)) {
        missing.push(agent.agentDefinitionId);
      }
    }
  }
  return missing;
};

/** A target's goal defaults, as the defaults page reads them. */
export const GoalDefaultsView = Schema.Struct({
  targetId: Schema.String,
  /** What a new goal copies: the target's saved defaults, or the built-in ones. */
  settings: GoalSettings,
  /** `0` while the target has never saved defaults; each save adds one. */
  version: Schema.Int,
  /** When the last save was. Null while `version` is `0`. */
  updatedAt: Schema.NullOr(EpochMillis),
  /** Who saved last: `"operator"`. Null while `version` is `0`. */
  updatedBy: Schema.NullOr(Schema.String),
  /** The built-in record, for "Reset to built-in defaults". */
  builtIn: GoalSettings,
  /** The definitions a chain can name, in the pill's order. */
  definitions: Schema.Array(ChainAgentDefinitionView),
  /**
   * The app-wide ceiling on a rendered goal briefing, in characters: the server's configured
   * `GOAL_BRIEFING_MAX_CHARS`. Shown by the Briefing section, never set there.
   */
  briefingCeilingChars: Schema.Int,
});
export type GoalDefaultsView = typeof GoalDefaultsView.Type;

/** One goal's settings, as its Settings tab reads them. */
export const GoalSettingsView = Schema.Struct({
  goalId: Schema.String,
  settings: GoalSettings,
  /** Bumped by every save, reset and save-as-defaults of this goal's settings. */
  version: Schema.Int,
  origin: SettingsOrigin,
  /** The sections that differ from what the goal was given at its origin. */
  changedSince: Schema.Array(GoalSettingsSection),
  /** The target's defaults version now, so the strip can say the goal is behind them. */
  defaultsVersion: Schema.Int,
  definitions: Schema.Array(ChainAgentDefinitionView),
  /** See {@link GoalDefaultsView.briefingCeilingChars}. */
  briefingCeilingChars: Schema.Int,
});
export type GoalSettingsView = typeof GoalSettingsView.Type;

/** A save of a settings record, guarded by the version the editor started from. */
export const GoalSettingsDraft = Schema.Struct({
  settings: GoalSettings,
  /** The version the edit started from. A save over a later one is refused. */
  version: Schema.Int,
});
export type GoalSettingsDraft = typeof GoalSettingsDraft.Type;

/** A reset of a goal's settings to the target's defaults, guarded like a save. */
export const GoalSettingsResetDraft = Schema.Struct({
  version: Schema.Int,
});
export type GoalSettingsResetDraft = typeof GoalSettingsResetDraft.Type;

/** "Save as defaults": the goal's saved settings become the target's defaults. */
export const SaveAsDefaultsDraft = Schema.Struct({
  /** The goal's settings version the operator is looking at. */
  goalVersion: Schema.Int,
  /** The defaults version the operator last saw. A save over a later one is refused. */
  defaultsVersion: Schema.Int,
});
export type SaveAsDefaultsDraft = typeof SaveAsDefaultsDraft.Type;

/** What "Save as defaults" answers: both records, as they now stand. */
export const SaveAsDefaultsResult = Schema.Struct({
  goal: GoalSettingsView,
  defaults: GoalDefaultsView,
});
export type SaveAsDefaultsResult = typeof SaveAsDefaultsResult.Type;

/** Where a new goal's settings come from. */
export const GoalSettingsSource = Schema.Literals(["defaults", "built_in"]);
export type GoalSettingsSource = typeof GoalSettingsSource.Type;

/** Pins a goal to the top of the list, or unpins it. */
export const GoalPinDraft = Schema.Struct({ pinned: Schema.Boolean });
export type GoalPinDraft = typeof GoalPinDraft.Type;
