/**
 * A goal's settings, and the target's goal defaults they are copied from (A9 H6, A10 T1).
 *
 * **One schema, one validator, one form.** {@link GoalSettings} is what a goal holds
 * (`goals.settings`), what a target's defaults hold (`goal_defaults.settings`) and what the
 * settings form edits, and {@link goalSettingsProblems} is the one validator: every save
 * route on the server runs it, so the server refuses what the form would refuse and the form
 * says why in the same words, next to the field.
 *
 * ## Copied on create, never linked
 *
 * A new goal copies the target's defaults (or the built-in ones, {@link builtInGoalSettings})
 * into its own row and stamps where they came from ({@link SettingsOrigin}). Editing the
 * defaults later never changes a goal that already exists. A goal's own edits apply from its
 * next planner round: a round that is running keeps the chain it started with.
 *
 * ## Agents are references, and where they run is a pill
 *
 * A chain entry names its agent definition by id ({@link ChainAgent.definitionId}) — the
 * words it is given — and carries one {@link ModelPill}: the harness, the model and the
 * thinking level it runs on, the `oc › openai/gpt-5.6-sol › high` chip. Each part is `null`
 * for "the server's default": a target's defaults outlive any one harness configuration, so
 * the built-in record names no harness at all rather than one this server happens to have.
 *
 * Browser-safe: Effect Schema only. No server, Bun, Node or persistence imports.
 */
import { Effect, Schema } from "effect";

import {
  type FamilyNames,
  fallbackFamilyProblem,
  MAIN_AGENT_PAIR,
  modelFamilyOf,
  realModelOf,
  WORKER_PAIR,
} from "./modelFamily";
import { listedModelOf, MODEL_OPTION_DEFAULT_CHOICE } from "./modelOption";
import { TURN_YOLO_OFF_FIRST } from "./yolo";

/** Epoch milliseconds. `Schema.Finite` so NaN and Infinity are refused, not shipped. */
const EpochMillis = Schema.Finite.annotate({
  description: "Epoch milliseconds.",
});

/** The main agent's definition id: the planner's last stage, which promotes the round. */
export const MAIN_AGENT_DEFINITION_ID = "main-agent";
/** The built-in challenger definition. Custom ones (a later slice) are `challenger-…`. */
export const CHALLENGER_DEFINITION_ID = "challenger";
/** The built-in worker definition. Custom ones (a later slice) are `worker-…`. */
export const WORKER_DEFINITION_ID = "worker";
/** The goal agent's definition: the goal chat's agent. */
export const GOAL_AGENT_DEFINITION_ID = "goal-agent";

/** The triager's definition id (findings loop F4): checks a positive against its citations. */
export const TRIAGER_DEFINITION_ID = "triager";

/**
 * The butler's definition id (surface tree ST3b-1): the planner round's housekeeping stage,
 * which runs before the challengers when a worker of the goal runs or a note waits.
 */
export const BUTLER_DEFINITION_ID = "butler";

/**
 * The report reviewer's definition id (findings loop F6b): checks a worker's report against
 * its proofs, read-only, and accepts it or returns it with what is missing.
 */
export const REPORT_REVIEWER_DEFINITION_ID = "report-reviewer";

/**
 * The main agent evaluator's definition id (round fallback1): reads a main agent's run in a
 * round whose goal names a fallback, and says whether its model refused.
 */
export const MAIN_EVALUATOR_DEFINITION_ID = "main-agent-evaluator";

/**
 * The worker evaluator's definition id (round workerfb1): reads the run of a worker that
 * ended without a positive, in a goal that names a fallback worker, and says whether its
 * model refused.
 */
export const WORKER_EVALUATOR_DEFINITION_ID = "worker-evaluator";

/** The most challengers one chain holds, before its main agent. */
export const MAX_CHALLENGERS = 6;
/** The longest one-line brief a challenger takes, in characters. */
export const MAX_BRIEF_CHARS = 300;
export const MIN_INTENTS_PER_ROUND = 1;
export const MAX_INTENTS_PER_ROUND = 50;
export const MIN_CONCURRENT = 1;
export const MAX_CONCURRENT = 20;
/**
 * "Run at most (whole target)" when a target saved none (goal port W1): attempts of all the
 * target's goals at once. One, as the one-worker-per-folder rule it replaces allowed.
 */
export const DEFAULT_TARGET_CONCURRENT = 1;

/** Why a "Run at most (whole target)" value cannot be saved, or `undefined` when it can. */
export const targetConcurrentProblem = (value: number): string | undefined =>
  Number.isInteger(value) && value >= MIN_CONCURRENT && value <= MAX_CONCURRENT
    ? undefined
    : `Run at most (whole target) is a whole number from ${String(MIN_CONCURRENT)} to ${String(MAX_CONCURRENT)}.`;
/** "End as not met after N rounds": at least one. */
export const MIN_NOT_MET_ROUNDS = 1;
export const MAX_NOT_MET_ROUNDS = 20;
/** The built-in "End as not met after" value. */
export const DEFAULT_NOT_MET_ROUNDS = 2;
/** "Hand off after … compactions" (findings loop PC): the range a goal may set. */
export const MIN_HAND_OFF_COMPACTIONS = 1;
export const MAX_HAND_OFF_COMPACTIONS = 50;
/** After this many compactions of its session a worker is asked to hand off, by default. */
export const DEFAULT_HAND_OFF_COMPACTIONS = 5;

/**
 * Where an agent runs: a harness instance, a model in it and a thinking level, each `null`
 * for "the server's default". The `harness › model › thinking` pill (A6, A9, A10).
 *
 * `harness` is an instance id from this server's configuration (`HARNESS_INSTANCES`, or a
 * stock driver's own id), never a driver: two Claude Code instances are two harnesses here.
 * `null` is **the first configured instance** ({@link defaultPillInstance}, decision D4 of
 * the goal port), not "the first ready one": a pill on the server's default never moves to
 * another provider because the first is down; a run on it is refused instead.
 *
 * `thinking` is the value of the model's one reasoning option (`effort` on Claude Code,
 * `thinkingLevel` on Pi): `low`, `high`, `max`, or whatever levels
 * that model offers. Stored as the harness's own id, never a display label, and never the
 * `default` choice: "the model's default" is `null`, one spelling ({@link normalizedPill}).
 */
export const ModelPill = Schema.Struct({
  harness: Schema.NullOr(Schema.String),
  model: Schema.NullOr(Schema.String),
  thinking: Schema.NullOr(Schema.String),
});
export type ModelPill = typeof ModelPill.Type;

/** The server's default harness, model and thinking level. */
export const defaultModelPill = (): ModelPill => ({
  harness: null,
  model: null,
  thinking: null,
});

/**
 * A pill with "the model's default" spelt one way: the `default` choice id
 * (`MODEL_OPTION_DEFAULT_CHOICE`, which every harness's thinking descriptor offers) becomes
 * `null`. Neither Claude Code nor Pi is ever sent `default` as a level, and Pi decides its
 * own level only when told nothing (the resume-at-default probe), so a stored `default`
 * would be a second spelling of `null` for every reader to remember.
 */
export const normalizedPill = (pill: ModelPill): ModelPill =>
  pill.thinking === MODEL_OPTION_DEFAULT_CHOICE
    ? { ...pill, thinking: null }
    : pill;

/**
 * The instance a pill whose harness is `null` runs on: the **first configured** one, ready
 * or not (D4). Shared by the settings check, the pill's words and the planner, so all three
 * name the same instance.
 */
export const defaultPillInstance = <I>(
  instances: readonly I[],
): I | undefined => instances[0];

/** One agent in a planner chain: a challenger, or the main agent last. */
export const ChainAgent = Schema.Struct({
  /** The agent definition, by id. The main agent's is {@link MAIN_AGENT_DEFINITION_ID}. */
  definitionId: Schema.String,
  /** A challenger's one-line brief, on top of its definition. The main agent's is empty. */
  brief: Schema.String,
  pill: ModelPill,
});
export type ChainAgent = typeof ChainAgent.Type;

/** The worker an intent runs when the main agent chose none for it. */
export const WorkerChoice = Schema.Struct({
  definitionId: Schema.String,
  pill: ModelPill,
});
export type WorkerChoice = typeof WorkerChoice.Type;

/** What every stage of each planner round is given. */
export const BriefingSettings = Schema.Struct({
  /** Observations recorded under the goal. */
  observations: Schema.Boolean,
  /** Completed and rejected intents, with their conditions. */
  closedIntents: Schema.Boolean,
  /** Summaries of every worker attempt. */
  attemptSummaries: Schema.Boolean,
});
export type BriefingSettings = typeof BriefingSettings.Type;

/**
 * The triager a new record names (findings loop F4): bit's built-in definition on the
 * default pill, which for this one role does not mean "the first instance's default model"
 * — {@link defaultTriagerPill} picks a fast model.
 */
export const builtInTriager = (): WorkerChoice => ({
  definitionId: TRIAGER_DEFINITION_ID,
  pill: defaultModelPill(),
});

/**
 * The report reviewer a new record names (findings loop F6b): bit's built-in definition on
 * the default pill, which for this role means what it means for the triager — the highest
 * Haiku, else the highest GLM Flash, else the first model of the first instance
 * ({@link triagerPillFor}, the operator's answer in `findings-boards-review.md`).
 */
export const builtInReportReviewer = (): WorkerChoice => ({
  definitionId: REPORT_REVIEWER_DEFINITION_ID,
  pill: defaultModelPill(),
});

/** The main agent evaluator a new goal starts with: bit's own, on its default model. */
export const builtInMainEvaluator = (): WorkerChoice => ({
  definitionId: MAIN_EVALUATOR_DEFINITION_ID,
  pill: defaultModelPill(),
});

/** The worker evaluator a new goal starts with: bit's own, on its default model. */
export const builtInWorkerEvaluator = (): WorkerChoice => ({
  definitionId: WORKER_EVALUATOR_DEFINITION_ID,
  pill: defaultModelPill(),
});

/**
 * The butler a new record names (surface tree ST3b-1): bit's built-in definition on the
 * default pill, which for this one role means **the main agent's pill**
 * ({@link butlerPillFor}) — housekeeping decides what a worker loses, so it gets the
 * careful model unless the operator picks another.
 */
export const builtInButler = (): WorkerChoice => ({
  definitionId: BUTLER_DEFINITION_ID,
  pill: defaultModelPill(),
});

/**
 * What bit does when a harness compacts one of the goal's sessions (findings loop PC). Both
 * are **stamped on an attempt when it starts**: a change here applies to the attempts
 * started after it, and never to one already running, so every attempt ran under one
 * setting from its first turn to its last.
 */
export const CompactionSettings = Schema.Struct({
  /**
   * *Re-send state after a compaction.* On: after each compaction bit sends the session one
   * message with what it must not lose, in bit's exact words. Off: bit sends no
   * post-compaction message to this goal's sessions, so the harness's own compaction can be
   * read on its own. The marker, the count and the hand-off below happen either way.
   */
  resendState: Schema.Boolean,
  /**
   * *Hand off after … compactions.* The message after an attempt's Nth compaction asks its
   * worker to end now with a handoff summary, so the next worker starts fresh; an attempt
   * still running at its next compaction is wound down. A request its session has not
   * taken is repeated at compactions N+1 and N+2, and at N+3 the attempt is wound down
   * whether or not one was taken (PC fix 2, R2-2). A rule about an attempt's length, not an
   * injection: it holds with {@link resendState} off too.
   */
  handOffAfter: Schema.Finite,
});
export type CompactionSettings = typeof CompactionSettings.Type;

/** The compaction settings a new record names, and a record stored before them reads. */
export const builtInCompaction = (): CompactionSettings => ({
  resendState: true,
  handOffAfter: DEFAULT_HAND_OFF_COMPACTIONS,
});

const GoalSettingsFields = Schema.Struct({
  /** Preselected in a new goal's chat; each goal changes it there (T1, not on H6). */
  goalAgent: ModelPill,
  /** Challengers in order, then the main agent, always last. */
  plannerChain: Schema.Array(ChainAgent),
  /** How many intents the main agent may promote from one round. */
  intentsPerRound: Schema.Finite,
  /** On: every promoted intent arrives as Proposed and waits for Approve. */
  requireApproval: Schema.Boolean,
  /**
   * End as not met after this many rounds in a row where the whole chain finds nothing new.
   * Stored now; the planner chain that counts those rounds is a later slice.
   */
  endAsNotMetAfter: Schema.Finite,
  defaultWorker: WorkerChoice,
  briefing: BriefingSettings,
  /**
   * The goal loop runs by itself (goal-loop slice 6c): a planner round starts every ten
   * minutes after the last one ended and when an intent reaches an outcome, and open intents
   * start their first worker by themselves, at most {@link maxConcurrent} at once.
   */
  planAutomatically: Schema.Boolean,
  /** Run at most this many of the goal's intents at once, when the loop starts them. */
  maxConcurrent: Schema.Finite,
  /**
   * The agent that checks a worker's positive against the requests it cites (findings loop
   * F4), and where it runs. A record stored before it existed reads the built-in one. A
   * change applies to the next positive: one being checked keeps the triager it started with.
   */
  triager: WorkerChoice.pipe(
    Schema.withDecodingDefaultKey(Effect.sync(() => builtInTriager())),
  ),
  /**
   * The agent that reviews a worker's report against its proofs (findings loop F6b), and
   * where it runs. A pill that names nothing runs where the triager's default would
   * ({@link triagerPillFor}). A record stored before it existed reads the built-in one. A
   * change applies to the next review run: one under way keeps the reviewer it started with.
   */
  reportReviewer: WorkerChoice.pipe(
    Schema.withDecodingDefaultKey(Effect.sync(() => builtInReportReviewer())),
  ),
  /**
   * The planner round's housekeeping stage (surface tree ST3b-1): the agent that steers or
   * stops stray workers and resolves housekeeping notes before the challengers run, and
   * where it runs. A pill that names nothing follows the main agent's
   * ({@link butlerPillFor}). A record stored before it existed reads the built-in one. Like
   * the chain, a change applies from the goal's next round.
   */
  butler: WorkerChoice.pipe(
    Schema.withDecodingDefaultKey(Effect.sync(() => builtInButler())),
  ),
  /**
   * *Fallback main agent* (round fallback1): where a second main agent runs after the main
   * agent in every round, to take over what that one declined or was stopped in. `null` is
   * none, and a record stored before it existed reads `null`. It runs the main agent's
   * definition on a model of another family (`modelFamily.ts`). A pill of three `null`s is
   * a fallback on the server's default, not none. Applies from the goal's next round.
   */
  fallbackMain: Schema.NullOr(ModelPill).pipe(
    Schema.withDecodingDefaultKey(Effect.sync((): ModelPill | null => null)),
  ),
  /**
   * The *Main agent evaluator* (round fallback1): the agent that reads a main agent's run
   * and says whether its model refused, and where it runs. Used only where
   * {@link fallbackMain} is set. A pill that names nothing runs where the triager's default
   * would, on another model family than the main agent's ({@link evaluatorPillFor}). A
   * record stored before it existed reads the built-in one. Applies from the next round.
   */
  mainEvaluator: WorkerChoice.pipe(
    Schema.withDecodingDefaultKey(Effect.sync(() => builtInMainEvaluator())),
  ),
  /**
   * *Fallback worker* (round workerfb1): the last worker of every intent's chain, on a model
   * of another family than the default worker's. It runs only when no worker before it gave
   * a real answer. `null` is none, and a record stored before it existed reads `null`. Like
   * the default worker, a change reaches every worker that has not started.
   */
  fallbackWorker: Schema.NullOr(WorkerChoice).pipe(
    Schema.withDecodingDefaultKey(Effect.sync((): WorkerChoice | null => null)),
  ),
  /**
   * The *Worker evaluator* (round workerfb1): the agent that reads the run of a worker that
   * ended without a positive and says whether its model refused, and where it runs. Used
   * only where {@link fallbackWorker} is set. A pill that names nothing runs where the
   * triager's default would, on another family than the worker's ({@link evaluatorPillFor}).
   */
  workerEvaluator: WorkerChoice.pipe(
    Schema.withDecodingDefaultKey(Effect.sync(() => builtInWorkerEvaluator())),
  ),
  /**
   * After a compaction (findings loop PC): whether bit re-sends a session's state, and after
   * how many compactions a worker hands off. A record stored before them reads the built-in
   * ones.
   */
  compaction: CompactionSettings.pipe(
    Schema.withDecodingDefaultKey(Effect.sync(() => builtInCompaction())),
  ),
});
type GoalSettingsShape = typeof GoalSettingsFields.Type;

/**
 * One thing wrong with a settings record: where, and why, in the form's words.
 *
 * `path` names the field the way the form lays it out, so the form can put the sentence
 * next to it: `plannerChain.0.brief`, `plannerChain.1.pill`, `defaultWorker.definitionId`,
 * `goalAgent`, `intentsPerRound`, or `plannerChain` for the chain as a whole.
 */
export const SettingsProblem = Schema.Struct({
  path: Schema.String,
  message: Schema.String,
});
export type SettingsProblem = typeof SettingsProblem.Type;

/**
 * What a settings record is checked against beyond its own shape: the agent definitions the
 * target can name, and the harness instances this server configures with their model
 * catalogues. Structural, so `HarnessInstanceView` satisfies it without this module
 * importing the API contract.
 */
export interface SettingsCatalogue {
  readonly definitions: readonly AgentDefinitionView[];
  /** In configuration order: the first is what a `null` harness runs on (D4). */
  readonly instances: readonly {
    readonly instanceId: string;
    /** For the warning's words: "Pi is not available right now…". */
    readonly displayName?: string | undefined;
    readonly isDefault: boolean;
    /** Not ready: its listing is a placeholder, so its models are not known right now. */
    readonly ready?: boolean | undefined;
    /** Its catalogue was not read (see `HarnessInstanceView.catalogueKnown`). */
    readonly catalogueKnown?: boolean | undefined;
    readonly defaultModel: string;
    readonly models: readonly {
      readonly id: string;
      /** The model an alias resolves to, which a goal saved under it still finds. */
      readonly reportedAs?: string | undefined;
      /** What the harness says it runs now: `HarnessModelView.runs`. */
      readonly runs?: string | undefined;
      readonly optionDescriptors?:
        | readonly { readonly options: readonly { readonly id: string }[] }[]
        | undefined;
    }[];
  }[];
}

/** A problem, or a warning that does not block a save. */
type Finding = SettingsProblem & { readonly warning?: true };

/** The longest a pill's harness instance id may be. */
export const MAX_PILL_HARNESS_CHARS = 64;
/** The longest a pill's model id may be. */
export const MAX_PILL_MODEL_CHARS = 200;
/** The longest a pill's thinking level may be. */
export const MAX_PILL_THINKING_CHARS = 32;
/** How much of a value a problem message quotes before cutting it short with "…". */
export const QUOTED_VALUE_CHARS = 60;

/** C0 controls, DEL and C1 controls: never part of an id an operator typed or picked. */
const isControl = (code: number): boolean =>
  code <= 0x1f || (code >= 0x7f && code <= 0x9f);

/**
 * Invisible format characters (bidi overrides, zero-width marks, the byte-order mark) and
 * the Unicode line and paragraph separators. Never part of an id, and a bidi override
 * echoed back in a refusal can visually reorder the message around it (review 4).
 */
const INVISIBLE = /[\p{Cf}\p{Zl}\p{Zp}]/u;

/** Whether a character is a control or an invisible format character. */
const isHidden = (char: string): boolean =>
  isControl(char.charCodeAt(0)) || INVISIBLE.test(char);

/** Whether a value holds a control or invisible format character. */
const hasControl = (value: string): boolean => {
  for (let at = 0; at < value.length; at += 1) {
    if (isControl(value.charCodeAt(at))) return true;
  }
  return INVISIBLE.test(value);
};
/** A thinking level is a short token: `low`, `xhigh`, `max`, `default`. Never `.` or `..`. */
const THINKING_TOKEN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/**
 * A value as a problem message quotes it: control characters shown as `?`, and cut to
 * {@link QUOTED_VALUE_CHARS} with "…", so a refusal never echoes a megabyte back.
 */
export const quoted = (value: string): string => {
  // By code point, so a cut never splits a surrogate pair (half an emoji before the "…").
  const visible = Array.from(value, (char) => (isHidden(char) ? "?" : char));
  return visible.length <= QUOTED_VALUE_CHARS
    ? `'${visible.join("")}'`
    : `'${visible.slice(0, QUOTED_VALUE_CHARS).join("")}…'`;
};

/**
 * What is wrong with a pill's shape, whatever the harness's state: each part that is set
 * must be non-empty once trimmed, hold no control characters, and fit its length cap; a
 * thinking level must also be a simple token. Runs before the catalogue check — and before
 * its lenient branch for a harness that is down — so no value of any shape is stored just
 * because there was nothing to check it against.
 */
const pillShapeProblems = (
  pill: ModelPill,
  path: string,
  name: string,
): Finding[] => {
  const found: Finding[] = [];
  const part = (
    value: string | null,
    what: string,
    max: number,
    token: boolean,
  ) => {
    if (value === null) return;
    if (value.trim() === "") {
      found.push({ path, message: `${name}'s ${what} is empty.` });
    } else if (hasControl(value)) {
      found.push({
        path,
        message: `${name}'s ${what} ${quoted(value)} holds control or invisible characters.`,
      });
    } else if (value !== value.trim()) {
      found.push({
        path,
        message: `${name}'s ${what} ${quoted(value)} starts or ends with a space.`,
      });
    } else if (value.length > max) {
      found.push({
        path,
        message: `${name}'s ${what} ${quoted(value)} is over ${String(max)} characters.`,
      });
    } else if (token && !THINKING_TOKEN.test(value)) {
      found.push({
        path,
        message: `${name}'s ${what} ${quoted(value)} is not a thinking level: use letters, digits, '-', '_' or '.'.`,
      });
    }
  };
  part(pill.harness, "harness", MAX_PILL_HARNESS_CHARS, false);
  part(pill.model, "model", MAX_PILL_MODEL_CHARS, false);
  part(pill.thinking, "thinking level", MAX_PILL_THINKING_CHARS, true);
  return found;
};

/**
 * Everything wrong with a pill against the catalogue. A `null` part is the server's default
 * and always valid; a named harness must be configured here, a named model must be in that
 * harness's catalogue, and a thinking level must be one the model offers — none at all when
 * it offers none.
 *
 * **Strict when the harness is up, lenient when it is down** (fix round 2). A harness this
 * server does not configure at all is refused. One that is configured but not ready, or
 * whose catalogue could not be read, has no model list to check against: the choice is
 * kept, and a warning says it is checked again when the harness is back. Refusing it would
 * make every settings record that names that harness unsaveable while it is down, for an
 * edit that has nothing to do with it.
 */
const pillProblems = (
  given: ModelPill,
  path: string,
  name: string,
  instances: SettingsCatalogue["instances"],
  previous: ModelPill | undefined,
): Finding[] => {
  const shape = pillShapeProblems(given, path, name);
  if (shape.length > 0) return shape;
  const pill = normalizedPill(given);
  const instance =
    pill.harness === null
      ? defaultPillInstance(instances)
      : instances.find((each) => each.instanceId === pill.harness);
  if (instance === undefined) {
    if (
      pill.harness === null &&
      pill.model === null &&
      pill.thinking === null
    ) {
      return [];
    }
    if (pill.harness === null) {
      return [
        {
          path,
          message: `${name} names a model, but this server configures no harness to run it on.`,
        },
      ];
    }
    // D3: an instance taken out of the configuration is a down instance for a record that
    // already named it. Unchanged, the pill is kept with a warning, so the rest of the
    // record stays saveable; a run on it is refused naming it, never moved. A pill changed
    // in this save must name an instance this server configures.
    const unchanged =
      previous !== undefined && samePill(normalizedPill(previous), pill);
    return [
      unchanged
        ? {
            path,
            message: `${name} names the harness ${quoted(pill.harness)}, which this server no longer configures; this choice is kept, and a run on it is refused until it is configured again or the pill is changed.`,
            warning: true,
          }
        : {
            path,
            message: `${name} names the harness ${quoted(pill.harness)}, which this server does not configure.`,
          },
    ];
  }
  if (instance.ready === false || instance.catalogueKnown === false) {
    const chose =
      pill.harness !== null || pill.model !== null || pill.thinking !== null;
    return chose
      ? [
          {
            path,
            message:
              instance.ready === false
                ? `${instance.displayName ?? instance.instanceId} is not available right now; this choice is kept and checked again when it is.`
                : // Ready, but its list could not be asked for (fup, item 1): nothing to
                  // check against, so the choice is kept and runs as stored.
                  `${instance.displayName ?? instance.instanceId} could not be asked which models it offers, so this choice could not be checked; it is kept, and runs as stored.`,
            warning: true,
          },
        ]
      : [];
  }
  const modelId = pill.model ?? instance.defaultModel;
  const model = listedModelOf(instance.models, modelId);
  /*
   * A stored pill whose level the model no longer offers (fun, R1-L6) — the harness now
   * says otherwise, or a level was saved while it was down — is kept with a warning, as an
   * instance taken out of the configuration is (D3): its runs go without a level, and the
   * operator reads that where they set it, not in a server log. A level set in this save
   * must be one the model offers.
   */
  const unchanged =
    previous !== undefined && samePill(normalizedPill(previous), pill);
  if (pill.model !== null && model === undefined) {
    const who = instance.displayName ?? instance.instanceId;
    /*
     * A stored model the harness no longer lists (fuq, R1-M1) is kept with a warning, the
     * way a stored level it no longer offers is: the list is the harness's answer of the
     * last few seconds, and a save that leaves this pill alone must not be refused for
     * what the harness says today. Its runs name the model as stored, and go without a
     * level, which nothing listed vouches for. A model picked in this save must be listed.
     */
    /*
     * Only its level changed (fuq review 1, Q1-n3): the model is the stored one and would be
     * kept, so the sentence says that the level change is what makes it a change.
     */
    const before =
      previous === undefined ? undefined : normalizedPill(previous);
    const levelOnly =
      !unchanged &&
      before !== undefined &&
      before.harness === pill.harness &&
      before.model === pill.model;
    return [
      unchanged
        ? {
            path,
            message: `${name} names the model ${quoted(pill.model)}, which ${who} does not list now; it is kept, and runs on it name it as stored${pill.thinking === null ? "" : " and go without a thinking level"} until it is changed.`,
            warning: true,
          }
        : levelOnly
          ? {
              path,
              message: `${name} changes the thinking level of ${quoted(pill.model)}, which ${who} does not list now: a model it no longer lists is kept only as it was saved, so its level cannot be changed. Put the level back to ${before.thinking === null ? "none" : quoted(before.thinking)}, or pick a model ${who} lists.`,
            }
          : {
              path,
              message: `${name} names the model ${quoted(pill.model)}, which ${who} does not list.`,
            },
    ];
  }
  if (pill.thinking === null) return [];
  const levels = model?.optionDescriptors?.[0]?.options.map((each) => each.id);
  const kept = unchanged
    ? `; it is kept, and runs on it go without a thinking level until it is changed`
    : "";
  if (levels === undefined || levels.length === 0) {
    return [
      {
        path,
        message: `${name} sets the thinking level ${quoted(pill.thinking)}, but ${quoted(modelId)} offers no thinking levels${kept}.`,
        ...(unchanged ? { warning: true } : {}),
      },
    ];
  }
  return levels.includes(pill.thinking)
    ? []
    : [
        {
          path,
          message: `${name} sets the thinking level ${quoted(pill.thinking)}, which ${quoted(modelId)} does not offer (it offers ${levels.slice(0, 8).join(", ")}${levels.length > 8 ? ", …" : ""})${kept}.`,
          ...(unchanged ? { warning: true } : {}),
        },
      ];
};

/** A fallback and the agent it stands in for, as {@link fallbackProblems} compares them. */
interface FallbackPair {
  /** Where the fallback's pill is in the record. */
  readonly path: string;
  readonly names: FamilyNames;
  readonly given: ModelPill;
  readonly mainGiven: ModelPill;
  /** The two as they are stored now, when a save replaces a record. */
  readonly before: ModelPill | undefined;
  readonly mainBefore: ModelPill | undefined;
  /** When it is checked again: "when a round opens". */
  readonly checkedAgain: string;
  /** What becomes of one kept against the rule: "and skipped in every round". */
  readonly keptMeans: string;
}

/**
 * A fallback's pill, and that its model is of another family than the one of the agent it
 * stands in for (rounds fallback1 and workerfb1). A save that leaves both choices as they
 * were stored is warned and not refused, as for every other pill: what the harness says
 * today must not hold back an unrelated change, and the run finds the same problem. So is
 * one whose harness is down or has not said which models it runs: that is when a fallback
 * is wanted.
 */
const fallbackProblems = (
  pair: FallbackPair,
  instances: SettingsCatalogue["instances"],
): Finding[] => {
  const { given, mainGiven, before, mainBefore, names, path } = pair;
  const own = pillProblems(
    given,
    path,
    `The ${names.fallback}`,
    instances,
    before,
  );
  if (own.some((each) => each.warning !== true)) return own;
  const instanceOf = (pill: ModelPill) =>
    pill.harness === null
      ? defaultPillInstance(instances)
      : instances.find((each) => each.instanceId === pill.harness);
  const choiceOf = (pill: ModelPill) => {
    const instance = instanceOf(pill);
    const model = pill.model ?? instance?.defaultModel ?? "";
    return { model, real: realModelOf(instance?.models ?? [], model) };
  };
  const problem = fallbackFamilyProblem(
    choiceOf(mainGiven),
    choiceOf(given),
    names,
  );
  if (problem === undefined) return own;
  const askLater =
    problem.reason === "unknown_model"
      ? [given, mainGiven]
          .map(instanceOf)
          .find(
            (each) =>
              each !== undefined &&
              (each.ready === false || each.catalogueKnown === false),
          )
      : undefined;
  if (askLater !== undefined)
    return [
      ...own,
      {
        path,
        message: `${askLater.displayName ?? askLater.instanceId} does not say now which model it runs, so bit cannot check that the ${names.fallback} is of another family than the ${names.main}. The choice is kept, and checked ${pair.checkedAgain}.`,
        warning: true,
      },
    ];
  const unchanged =
    before !== undefined &&
    samePill(normalizedPill(before), normalizedPill(given)) &&
    mainBefore !== undefined &&
    samePill(normalizedPill(mainBefore), normalizedPill(mainGiven));
  return [
    ...own,
    {
      path,
      message: unchanged
        ? `${problem.message} It is kept as saved, ${pair.keptMeans} until this changes.`
        : problem.message,
      ...(unchanged ? { warning: true as const } : {}),
    },
  ];
};

/**
 * Everything wrong with a settings record. Empty means valid.
 *
 * **The one validator.** Every save route on the server runs it — goal defaults, a goal's
 * settings, Save as defaults — and refuses with its problems (`GoalSettingsInvalid`, a typed
 * 400); the form runs the same function to mark each field before anything is sent.
 *
 * Without `catalogue` it checks the record's own rules. With it, it also checks that every
 * definition id is one the target can name and every pill names a harness, model and
 * thinking level this server has. The server always passes one; it is optional only so a
 * reader of a stored record can ask the structural question alone.
 */
export const goalSettingsProblems = (
  settings: GoalSettingsShape,
  catalogue?: SettingsCatalogue,
  scope: SettingsCheckScope = {},
): readonly SettingsProblem[] =>
  goalSettingsCheck(settings, catalogue, scope).problems;

/**
 * Which parts of a record a check covers. A goal's own Settings tab (H6) does not show the
 * goal agent — it is picked in the Chat tab's composer and checked there — so a save of a
 * goal's settings passes `goalAgent: false`; goal defaults (T1) show it and check it.
 */
export interface SettingsCheckScope {
  readonly goalAgent?: boolean;
  /**
   * The record as it is stored now, when a save replaces one: a pill naming an instance no
   * longer configured is a warning while it is unchanged from this, and refused once it is
   * changed (D3). Absent: every such pill is refused.
   */
  readonly previous?: GoalSettingsShape | undefined;
  /**
   * The goal is in YOLO mode (round yolo1), which needs a fallback main agent of another
   * family: a change that removes it, or makes the two one family, is refused with
   * {@link TURN_YOLO_OFF_FIRST}.
   */
  readonly inYolo?: boolean | undefined;
}

/** What a check finds: `problems` refuse a save, `warnings` are shown and do not. */
export interface SettingsCheck {
  readonly problems: readonly SettingsProblem[];
  readonly warnings: readonly SettingsProblem[];
}

/** {@link goalSettingsProblems}, with the warnings a lenient pill check leaves as well. */
export const goalSettingsCheck = (
  settings: GoalSettingsShape,
  catalogue?: SettingsCatalogue,
  scope: SettingsCheckScope = {},
): SettingsCheck => {
  const problems: Finding[] = [];
  const add = (path: string, message: string) =>
    problems.push({ path, message });
  const chain = settings.plannerChain;
  const last = chain.at(-1);
  /**
   * An agent's role, from the target's loaded set (goal port slice F: a name says nothing
   * about a role). With no catalogue — the form before the server's lists have loaded —
   * no role is judged at all, and the server's check, which always has one, decides
   * (slice F fix 1: a custom name was briefly flagged until then).
   */
  const roleOf = (id: string): AgentDefinitionView["role"] | undefined =>
    catalogue?.definitions.find((definition) => definition.id === id)?.role;
  const isMain = (id: string) =>
    roleOf(id) === "main" ||
    (catalogue !== undefined &&
      roleOf(id) === undefined &&
      id === MAIN_AGENT_DEFINITION_ID);
  if (last === undefined) {
    add("plannerChain", "The planner chain needs its main agent.");
  } else if (catalogue !== undefined && !isMain(last.definitionId)) {
    add(
      "plannerChain",
      roleOf(last.definitionId) === undefined && catalogue !== undefined
        ? `The planner chain ends with ${quoted(last.definitionId)}, which is not in this target's loaded agent definitions: its main agent must be.`
        : "The main agent must be the last agent in the planner chain.",
    );
  }
  if (chain.filter((agent) => isMain(agent.definitionId)).length > 1) {
    add("plannerChain", "A planner chain has exactly one main agent.");
  }
  if (
    last !== undefined &&
    catalogue !== undefined &&
    roleOf(last.definitionId) === undefined &&
    last.definitionId === MAIN_AGENT_DEFINITION_ID
  ) {
    add(
      `plannerChain.${String(chain.length - 1)}.definitionId`,
      `The main agent ${quoted(last.definitionId)} is not in this target's loaded agent definitions.`,
    );
  }
  if (chain.length - 1 > MAX_CHALLENGERS) {
    add(
      "plannerChain",
      `A planner chain holds at most ${String(MAX_CHALLENGERS)} challengers.`,
    );
  }
  chain.slice(0, -1).forEach((agent, index) => {
    const name = `Challenger ${String(index + 1)}`;
    const at = `plannerChain.${String(index)}`;
    if (isMain(agent.definitionId)) return;
    const role = roleOf(agent.definitionId);
    if (catalogue === undefined) {
      // No roles are judged without the loaded set (`roleOf`).
    } else if (role === undefined) {
      add(
        `${at}.definitionId`,
        `${name} names ${quoted(agent.definitionId)}, which is not in this target's loaded agent definitions.`,
      );
    } else if (role !== "challenger") {
      add(
        `${at}.definitionId`,
        `${name} names ${quoted(agent.definitionId)}, a ${role} agent, not a challenger.`,
      );
    }
    if (agent.brief.trim() === "") {
      add(`${at}.brief`, `${name} needs a one-line brief.`);
    } else if (/[\r\n]/.test(agent.brief)) {
      add(`${at}.brief`, `${name}'s brief is one line.`);
    }
    if (agent.brief.length > MAX_BRIEF_CHARS) {
      add(
        `${at}.brief`,
        `${name}'s brief is over ${String(MAX_BRIEF_CHARS)} characters.`,
      );
    }
    if (catalogue !== undefined) {
      problems.push(
        ...pillProblems(
          agent.pill,
          `${at}.pill`,
          name,
          catalogue.instances,
          scope.previous?.plannerChain[index]?.pill,
        ),
      );
    }
  });
  if (last?.definitionId === MAIN_AGENT_DEFINITION_ID) {
    const at = `plannerChain.${String(chain.length - 1)}`;
    if (last.brief !== "") {
      add(
        `${at}.brief`,
        "The main agent takes no brief: its brief is the round's.",
      );
    }
    if (catalogue !== undefined) {
      problems.push(
        ...pillProblems(
          last.pill,
          `${at}.pill`,
          "The main agent",
          catalogue.instances,
          scope.previous?.plannerChain.at(-1)?.pill,
        ),
      );
    }
  }
  const workerRole = roleOf(settings.defaultWorker.definitionId);
  if (catalogue === undefined) {
    // No roles are judged without the loaded set (`roleOf`).
  } else if (workerRole === undefined) {
    add(
      "defaultWorker.definitionId",
      `The default worker names ${quoted(settings.defaultWorker.definitionId)}, which is not in this target's loaded agent definitions.`,
    );
  } else if (workerRole !== "worker") {
    add(
      "defaultWorker.definitionId",
      `The default worker names ${quoted(settings.defaultWorker.definitionId)}, a ${workerRole} agent, not a worker.`,
    );
  }
  if (catalogue !== undefined) {
    problems.push(
      ...pillProblems(
        settings.defaultWorker.pill,
        "defaultWorker.pill",
        "The default worker",
        catalogue.instances,
        scope.previous?.defaultWorker.pill,
      ),
      // A goal's own save leaves the goal agent out of the catalogue check (H6 does not
      // show it), but never out of the shape check: nothing of any shape is stored
      // (review 4).
      ...(scope.goalAgent === false
        ? pillShapeProblems(settings.goalAgent, "goalAgent", "The goal agent")
        : pillProblems(
            settings.goalAgent,
            "goalAgent",
            "The goal agent",
            catalogue.instances,
            scope.previous?.goalAgent,
          )),
    );
  }
  const triagerRole = roleOf(settings.triager.definitionId);
  if (catalogue === undefined) {
    // No roles are judged without the loaded set (`roleOf`).
  } else if (triagerRole === undefined) {
    add(
      "triager.definitionId",
      `The triager names ${quoted(settings.triager.definitionId)}, which is not in this target's loaded agent definitions.`,
    );
  } else if (triagerRole !== "triager") {
    add(
      "triager.definitionId",
      `The triager names ${quoted(settings.triager.definitionId)}, a ${triagerRole} agent, not a triager.`,
    );
  }
  if (catalogue !== undefined) {
    problems.push(
      ...pillProblems(
        settings.triager.pill,
        "triager.pill",
        "The triager",
        catalogue.instances,
        scope.previous?.triager.pill,
      ),
    );
  }
  const reviewerRole = roleOf(settings.reportReviewer.definitionId);
  if (catalogue === undefined) {
    // No roles are judged without the loaded set (`roleOf`).
  } else if (reviewerRole === undefined) {
    add(
      "reportReviewer.definitionId",
      `The report reviewer names ${quoted(settings.reportReviewer.definitionId)}, which is not in this target's loaded agent definitions.`,
    );
  } else if (reviewerRole !== "report_reviewer") {
    add(
      "reportReviewer.definitionId",
      `The report reviewer names ${quoted(settings.reportReviewer.definitionId)}, a ${reviewerRole} agent, not a report reviewer.`,
    );
  }
  if (catalogue !== undefined) {
    problems.push(
      ...pillProblems(
        settings.reportReviewer.pill,
        "reportReviewer.pill",
        "The report reviewer",
        catalogue.instances,
        scope.previous?.reportReviewer.pill,
      ),
    );
  }
  const butlerRole = roleOf(settings.butler.definitionId);
  if (catalogue === undefined) {
    // No roles are judged without the loaded set (`roleOf`).
  } else if (butlerRole === undefined) {
    add(
      "butler.definitionId",
      `The butler names ${quoted(settings.butler.definitionId)}, which is not in this target's loaded agent definitions.`,
    );
  } else if (butlerRole !== "butler") {
    add(
      "butler.definitionId",
      `The butler names ${quoted(settings.butler.definitionId)}, a ${butlerRole} agent, not a butler.`,
    );
  }
  // Its pill is checked as it will run (`butlerPillFor`): one that names nothing is the main
  // agent's, which the chain's own check covers, so it is not judged a second time here.
  const butlerPill = settings.butler.pill;
  if (
    catalogue !== undefined &&
    (butlerPill.harness !== null ||
      butlerPill.model !== null ||
      butlerPill.thinking !== null)
  ) {
    problems.push(
      ...pillProblems(
        butlerPill.harness !== null || butlerPill.model !== null
          ? butlerPill
          : {
              ...(settings.plannerChain.at(-1)?.pill ?? defaultModelPill()),
              thinking: butlerPill.thinking,
            },
        "butler.pill",
        "The butler",
        catalogue.instances,
        scope.previous?.butler.pill,
      ),
    );
  }
  const evaluatorRole = roleOf(settings.mainEvaluator.definitionId);
  if (catalogue === undefined) {
    // No roles are judged without the loaded set (`roleOf`).
  } else if (evaluatorRole === undefined) {
    // Without a fallback no evaluator runs: a target whose set was loaded before the role
    // existed keeps saving its goals, as the round it changes nothing for keeps running.
    if (settings.fallbackMain !== null)
      add(
        "mainEvaluator.definitionId",
        `The main agent evaluator names ${quoted(settings.mainEvaluator.definitionId)}, which is not in this target's loaded agent definitions.`,
      );
  } else if (evaluatorRole !== "main_evaluator") {
    add(
      "mainEvaluator.definitionId",
      `The main agent evaluator names ${quoted(settings.mainEvaluator.definitionId)}, a ${evaluatorRole} agent, not a main agent evaluator.`,
    );
  }
  if (scope.inYolo === true && settings.fallbackMain === null)
    add("fallbackMain", TURN_YOLO_OFF_FIRST);
  if (catalogue !== undefined && settings.fallbackMain !== null) {
    problems.push(
      ...pillProblems(
        settings.mainEvaluator.pill,
        "mainEvaluator.pill",
        "The main agent evaluator",
        catalogue.instances,
        scope.previous?.mainEvaluator.pill,
      ),
    );
    problems.push(
      ...fallbackProblems(
        {
          path: "fallbackMain",
          names: MAIN_AGENT_PAIR,
          given: settings.fallbackMain,
          mainGiven: last?.pill ?? defaultModelPill(),
          before: scope.previous?.fallbackMain ?? undefined,
          mainBefore: scope.previous?.plannerChain.at(-1)?.pill,
          checkedAgain: "when a round opens",
          keptMeans: "and skipped in every round",
        },
        catalogue.instances,
      ).map((found) =>
        scope.inYolo === true && found.warning !== true
          ? { ...found, message: `${found.message} ${TURN_YOLO_OFF_FIRST}` }
          : found,
      ),
    );
  }
  // The fallback worker and its evaluator (round workerfb1): the same two checks, against
  // the default worker. Both are the evaluator's concern only while a fallback is set.
  const fallbackWorker = settings.fallbackWorker;
  if (catalogue !== undefined && fallbackWorker !== null) {
    const role = roleOf(fallbackWorker.definitionId);
    if (role !== "worker")
      add(
        "fallbackWorker.definitionId",
        role === undefined
          ? `The fallback worker names ${quoted(fallbackWorker.definitionId)}, which is not in this target's loaded agent definitions.`
          : `The fallback worker names ${quoted(fallbackWorker.definitionId)}, a ${role} agent, not a worker.`,
      );
    problems.push(
      ...fallbackProblems(
        {
          path: "fallbackWorker.pill",
          names: WORKER_PAIR,
          given: fallbackWorker.pill,
          mainGiven: settings.defaultWorker.pill,
          before: scope.previous?.fallbackWorker?.pill,
          mainBefore: scope.previous?.defaultWorker.pill,
          checkedAgain: "when its turn comes",
          keptMeans:
            "and will not run after a refusal by a model of its own family",
        },
        catalogue.instances,
      ),
      ...pillProblems(
        settings.workerEvaluator.pill,
        "workerEvaluator.pill",
        "The worker evaluator",
        catalogue.instances,
        scope.previous?.workerEvaluator.pill,
      ),
    );
  }
  const workerEvaluatorRole = roleOf(settings.workerEvaluator.definitionId);
  if (catalogue === undefined) {
    // No roles are judged without the loaded set (`roleOf`).
  } else if (workerEvaluatorRole === undefined) {
    if (fallbackWorker !== null)
      add(
        "workerEvaluator.definitionId",
        `The worker evaluator names ${quoted(settings.workerEvaluator.definitionId)}, which is not in this target's loaded agent definitions.`,
      );
  } else if (workerEvaluatorRole !== "worker_evaluator") {
    add(
      "workerEvaluator.definitionId",
      `The worker evaluator names ${quoted(settings.workerEvaluator.definitionId)}, a ${workerEvaluatorRole} agent, not a worker evaluator.`,
    );
  }
  const whole = (value: number, min: number, max: number) =>
    Number.isInteger(value) && value >= min && value <= max;
  if (
    !whole(
      settings.intentsPerRound,
      MIN_INTENTS_PER_ROUND,
      MAX_INTENTS_PER_ROUND,
    )
  ) {
    add(
      "intentsPerRound",
      `Intents per round is a whole number from ${String(MIN_INTENTS_PER_ROUND)} to ${String(MAX_INTENTS_PER_ROUND)}.`,
    );
  }
  if (
    !whole(settings.endAsNotMetAfter, MIN_NOT_MET_ROUNDS, MAX_NOT_MET_ROUNDS)
  ) {
    add(
      "endAsNotMetAfter",
      `End as not met after is a whole number of rounds from ${String(MIN_NOT_MET_ROUNDS)} to ${String(MAX_NOT_MET_ROUNDS)}.`,
    );
  }
  if (!whole(settings.maxConcurrent, MIN_CONCURRENT, MAX_CONCURRENT)) {
    add(
      "maxConcurrent",
      `Intents at once is a whole number from ${String(MIN_CONCURRENT)} to ${String(MAX_CONCURRENT)}.`,
    );
  }
  if (
    !whole(
      settings.compaction.handOffAfter,
      MIN_HAND_OFF_COMPACTIONS,
      MAX_HAND_OFF_COMPACTIONS,
    )
  ) {
    add(
      "compaction.handOffAfter",
      `Hand off after is a whole number of compactions from ${String(MIN_HAND_OFF_COMPACTIONS)} to ${String(MAX_HAND_OFF_COMPACTIONS)}.`,
    );
  }
  const strip = ({ path, message }: Finding): SettingsProblem => ({
    path,
    message,
  });
  return {
    problems: problems.filter((each) => each.warning !== true).map(strip),
    warnings: problems.filter((each) => each.warning === true).map(strip),
  };
};

/** The problems whose field is `path` or lies under it: a form row's own sentences. */
export const problemsAt = (
  problems: readonly SettingsProblem[],
  path: string,
): readonly string[] =>
  problems
    .filter((each) => each.path === path || each.path.startsWith(`${path}.`))
    .map((each) => each.message);

/**
 * A goal's settings, or a target's goal defaults: the same record.
 *
 * **Shape only.** The rules ({@link goalSettingsProblems}) are not a schema check, so a save
 * that breaks them reaches the route and is refused with every problem named
 * (`GoalSettingsInvalid`) instead of failing the payload's decode with an empty 400, and a
 * stored record written under older rules still reads.
 */
export const GoalSettings = GoalSettingsFields;
export type GoalSettings = typeof GoalSettings.Type;

/** Whether two pills name the same harness, model and thinking level. */
const samePill = (left: ModelPill, right: ModelPill): boolean =>
  left.harness === right.harness &&
  left.model === right.model &&
  left.thinking === right.thinking;

/**
 * A record with every pill {@link normalizedPill normalised}: what a save stores, so a
 * `default` sent by any client reads back as `null`.
 */
export const normalizedGoalSettings = <S extends GoalSettingsShape>(
  settings: S,
): S => ({
  ...settings,
  goalAgent: normalizedPill(settings.goalAgent),
  plannerChain: settings.plannerChain.map((agent) => ({
    ...agent,
    pill: normalizedPill(agent.pill),
  })),
  defaultWorker: {
    ...settings.defaultWorker,
    pill: normalizedPill(settings.defaultWorker.pill),
  },
  triager: {
    ...settings.triager,
    pill: normalizedPill(settings.triager.pill),
  },
  reportReviewer: {
    ...settings.reportReviewer,
    pill: normalizedPill(settings.reportReviewer.pill),
  },
  butler: {
    ...settings.butler,
    pill: normalizedPill(settings.butler.pill),
  },
  fallbackMain:
    settings.fallbackMain === null
      ? null
      : normalizedPill(settings.fallbackMain),
  mainEvaluator: {
    ...settings.mainEvaluator,
    pill: normalizedPill(settings.mainEvaluator.pill),
  },
  fallbackWorker:
    settings.fallbackWorker === null
      ? null
      : {
          ...settings.fallbackWorker,
          pill: normalizedPill(settings.fallbackWorker.pill),
        },
  workerEvaluator: {
    ...settings.workerEvaluator,
    pill: normalizedPill(settings.workerEvaluator.pill),
  },
});

/** The main agent of a chain: the last entry, which validation guarantees is the main agent. */
export const mainAgentOf = (settings: GoalSettings): ChainAgent | undefined =>
  settings.plannerChain.at(-1);

/** The challengers of a chain: everything before the main agent. */
export const challengersOf = (settings: GoalSettings): readonly ChainAgent[] =>
  settings.plannerChain.slice(0, -1);

/**
 * The pill a butler actually runs on (surface tree ST3b-1): its own when it names a harness
 * or a model, else **the main agent's** — with the butler's own thinking level kept when it
 * set only that. One function for the round, the settings check's words and the form's pill.
 */
export const butlerPillFor = (
  settings: Pick<GoalSettings, "butler" | "plannerChain">,
): ModelPill => {
  const pill = settings.butler.pill;
  if (pill.harness !== null || pill.model !== null) return pill;
  const main = settings.plannerChain.at(-1)?.pill ?? defaultModelPill();
  return pill.thinking === null ? main : { ...main, thinking: pill.thinking };
};

/** The main agent's chain entry on the server's defaults. */
export const builtInMainAgent = (): ChainAgent => ({
  definitionId: MAIN_AGENT_DEFINITION_ID,
  brief: "",
  pill: defaultModelPill(),
});

/** A challenger as "Add challenger" makes it: the built-in definition, no brief yet. */
export const newChallenger = (
  pill: ModelPill = defaultModelPill(),
): ChainAgent => ({
  definitionId: CHALLENGER_DEFINITION_ID,
  brief: "",
  pill,
});

/**
 * The built-in defaults: the main agent alone on the server's default harness and model.
 *
 * Every value describes what this build does when nothing is configured: intents arrive
 * `open` (no approval step), the loop plans and runs by itself, and one run goes at a time. Five
 * intents per round is the planner's own default budget (`DEFAULT_ROUND_BUDGET`); two
 * empty rounds in a row is the operator's default for "End as not met".
 *
 * What a target with no defaults of its own copies, what "Start from built-in defaults"
 * copies, and what "Reset to built-in defaults" puts back. Migration `0004` writes a literal
 * snapshot of this record into every goal that existed before settings did; it is a copy
 * frozen there, so changing this function changes new goals only.
 */
export const builtInGoalSettings = (): GoalSettings => ({
  goalAgent: defaultModelPill(),
  plannerChain: [builtInMainAgent()],
  intentsPerRound: 5,
  requireApproval: false,
  endAsNotMetAfter: DEFAULT_NOT_MET_ROUNDS,
  defaultWorker: {
    definitionId: WORKER_DEFINITION_ID,
    pill: defaultModelPill(),
  },
  briefing: {
    observations: true,
    closedIntents: true,
    attemptSummaries: false,
  },
  // On since goal-loop slice 6c (the operator's decision of 2026-11-09): a new goal runs
  // its loop by itself. Goals that exist, and a target's saved defaults, keep their value.
  planAutomatically: true,
  maxConcurrent: 1,
  triager: builtInTriager(),
  reportReviewer: builtInReportReviewer(),
  butler: builtInButler(),
  fallbackMain: null,
  mainEvaluator: builtInMainEvaluator(),
  fallbackWorker: null,
  workerEvaluator: builtInWorkerEvaluator(),
  compaction: builtInCompaction(),
});

/**
 * The chain entries that share a model with another entry, by index. "Same model as the
 * main agent — a second look from the same model adds little" (H6): both rows are marked.
 *
 * `resolve` turns a pill into the model it will actually run on, so a pill on the server's
 * default compares as that default. Without it, an unset model compares by its harness.
 */
export const sameModelIndices = (
  chain: readonly ChainAgent[],
  resolve: (pill: ModelPill) => string = (pill) =>
    pill.model ?? `default:${pill.harness ?? ""}`,
): ReadonlyMap<number, readonly number[]> => {
  const keys = chain.map((agent) => resolve(agent.pill));
  const shared = new Map<number, readonly number[]>();
  keys.forEach((key, index) => {
    const others = keys.flatMap((other, at) =>
      at !== index && other === key ? [at] : [],
    );
    if (others.length > 0) shared.set(index, others);
  });
  return shared;
};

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
 * The parts of a settings record, as the form groups them and the defaults strip names what
 * changed ("changed since: planner chain").
 */
export const GoalSettingsSection = Schema.Literals([
  "goal_agent",
  "planner_chain",
  "planner",
  "workers",
  "triage",
  // Apart from triage (findings loop F6b-2, A15 S2): the strip says "changed since: report
  // reviewer" when only the reviewer moved.
  "report_review",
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
      // The butler is the chain's stage before the challengers (surface tree ST3b-1).
      // Its evaluator and its fallback main agent are the stages after it (round fallback1).
      return [
        settings.plannerChain,
        settings.butler,
        settings.fallbackMain,
        settings.mainEvaluator,
      ];
    case "planner":
      return [
        settings.intentsPerRound,
        settings.requireApproval,
        settings.endAsNotMetAfter,
      ];
    case "workers":
      return [
        settings.defaultWorker,
        settings.fallbackWorker,
        settings.workerEvaluator,
        settings.compaction,
      ];
    case "triage":
      return settings.triager;
    case "report_review":
      return settings.reportReviewer;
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
    case "triage":
      return "triager";
    case "report_review":
      return "report reviewer";
    case "briefing":
      return "briefing";
    case "running":
      return "while running";
  }
};

/** What kind of agent a definition is for. */
export const AgentDefinitionRole = Schema.Literals([
  "challenger",
  "main",
  "worker",
  "goal",
  "triager",
  "butler",
  "report_reviewer",
  "main_evaluator",
  "worker_evaluator",
]);
export type AgentDefinitionRole = typeof AgentDefinitionRole.Type;

/** An agent definition a settings record may name, as the browser sees it. */
export const AgentDefinitionView = Schema.Struct({
  /** The agent's name, from its file's front matter (goal port slice F). */
  id: Schema.String,
  role: AgentDefinitionRole,
  /** What the agent does, from its file, for the pickers. */
  description: Schema.String,
  /**
   * What a picker's row shows beside it (A10 T1, bug-forge D): `default`, `edited` or
   * `custom` (`AgentLabel`), the scan's `new`/`changed` mark, and the file it was read from.
   * Absent where the server did not say.
   */
  label: Schema.optionalKey(Schema.Literals(["default", "edited", "custom"])),
  mark: Schema.optionalKey(Schema.NullOr(Schema.Literals(["new", "changed"]))),
  file: Schema.optionalKey(Schema.NullOr(Schema.String)),
  /**
   * `file_missing`, `claimed_twice` or `file_not_offered` (A10 T7): it still runs on its
   * stored text where it is already chosen, but pickers do not offer it for a new pick.
   * `loaded` or absent: offered.
   */
  state: Schema.optionalKey(
    Schema.Literals([
      "loaded",
      "file_missing",
      "claimed_twice",
      "file_not_offered",
    ]),
  ),
});
export type AgentDefinitionView = typeof AgentDefinitionView.Type;

/**
 * The definition ids a settings record names that the server does not define, once each, in
 * chain order and then the worker. Empty when every reference resolves.
 */
export const missingAgentDefinitions = (
  settings: GoalSettings,
  definitions: readonly AgentDefinitionView[],
): readonly string[] => {
  const known = new Set(definitions.map((definition) => definition.id));
  const named = [
    ...settings.plannerChain.map((agent) => agent.definitionId),
    settings.defaultWorker.definitionId,
    settings.triager.definitionId,
    settings.reportReviewer.definitionId,
    settings.butler.definitionId,
    // Runs only beside a fallback main agent (round fallback1).
    ...(settings.fallbackMain === null
      ? []
      : [settings.mainEvaluator.definitionId]),
    // The fallback worker, and the evaluator that runs only beside one (round workerfb1).
    ...(settings.fallbackWorker === null
      ? []
      : [
          settings.fallbackWorker.definitionId,
          settings.workerEvaluator.definitionId,
        ]),
  ];
  return named.filter(
    (id, index) => !known.has(id) && named.indexOf(id) === index,
  );
};

/** A target's goal defaults, as Target settings › Goal defaults reads them. */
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
  /**
   * "Run at most (whole target)" (goal port W1): how many attempts of all this target's
   * goals run at once, beside each goal's own "Run at most". Saved on its own route.
   */
  targetMaxConcurrent: Schema.Int,
  /** The definitions a record can name. */
  definitions: Schema.Array(AgentDefinitionView),
  /**
   * What the check leaves as warnings: a choice naming a harness that is not available right
   * now, kept and checked again when it is. Shown beside the field; never blocks a save.
   */
  warnings: Schema.Array(SettingsProblem),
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
  definitions: Schema.Array(AgentDefinitionView),
  /** See {@link GoalDefaultsView.warnings}. The goal agent is not checked here (H6). */
  warnings: Schema.Array(SettingsProblem),
  /** The target's "Run at most (whole target)" (goal port W1), said beside the goal's own. */
  targetMaxConcurrent: Schema.Int,
});
export type GoalSettingsView = typeof GoalSettingsView.Type;

/** A target's "Run at most (whole target)" (goal port W1), as Target settings reads it. */
export const TargetRunLimitView = Schema.Struct({
  targetId: Schema.String,
  maxConcurrent: Schema.Int,
  /** When it was last saved; null while the target uses the default. */
  updatedAt: Schema.NullOr(EpochMillis),
});
export type TargetRunLimitView = typeof TargetRunLimitView.Type;

/** A save of a target's "Run at most (whole target)". */
export const TargetRunLimitDraft = Schema.Struct({
  maxConcurrent: Schema.Finite,
});
export type TargetRunLimitDraft = typeof TargetRunLimitDraft.Type;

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

/**
 * The server's ceiling on a rendered goal briefing, in characters (`GOAL_BRIEFING_MAX_CHARS`
 * in `@bit/env`). Shown read-only by H6 and T1: a briefing over it is refused, never cut.
 */
export const BriefingCeilingView = Schema.Struct({
  maxChars: Schema.Int,
});
export type BriefingCeilingView = typeof BriefingCeilingView.Type;

/**
 * A model's version as numbers, read after `family` in its id: `claude-haiku-4-5` and
 * `anthropic/claude-haiku-4.5` are both `[4, 5]`, `glm-5.3-flash` is `[5, 3]`. An id that
 * names the family with no number — an alias such as `haiku` — is `[]`, the lowest.
 */
const versionAfter = (
  id: string,
  family: RegExp,
): readonly number[] | undefined => {
  const match = family.exec(id.toLowerCase());
  if (match === null) return undefined;
  const numbers = /^[-_. ]?(\d+(?:[-_.]\d+)*)/.exec(
    id.toLowerCase().slice(match.index + match[0].length),
  );
  return numbers === null
    ? []
    : (numbers[1] ?? "").split(/[-_.]/).map((part) => Number(part));
};

const higher = (left: readonly number[], right: readonly number[]): boolean => {
  for (let at = 0; at < Math.max(left.length, right.length); at += 1) {
    const a = left[at] ?? -1;
    const b = right[at] ?? -1;
    if (a !== b) return a > b;
  }
  return false;
};

/**
 * Where a triager whose pill names nothing runs (findings loop F4; the operator's round-3
 * decision): the **highest Haiku** any configured instance lists, else the **highest GLM
 * Flash**, else the first model of the first instance — at `low` thinking where the model
 * offers that level. A check that runs on every positive wants a fast, cheap model.
 *
 * An instance that is not ready, or whose catalogue was not read, is passed over for the
 * first two; ties go to the instance configured first. `undefined` only with no instance.
 */
export const defaultTriagerPill = (
  instances: SettingsCatalogue["instances"],
): ModelPill | undefined => {
  const usable = instances.filter(
    (instance) => instance.ready !== false && instance.catalogueKnown !== false,
  );
  const best = (family: RegExp) => {
    let found:
      | {
          readonly harness: string;
          readonly model: string;
          readonly version: readonly number[];
        }
      | undefined;
    for (const instance of usable)
      for (const model of instance.models) {
        const version = versionAfter(model.id, family);
        if (version === undefined) continue;
        if (found === undefined || higher(version, found.version))
          found = { harness: instance.instanceId, model: model.id, version };
      }
    return found;
  };
  // GLM Flash: `glm-5.3-flash`, `opencode/glm-5.3-flash-free` — the version sits between.
  const flash = (() => {
    let found:
      | {
          readonly harness: string;
          readonly model: string;
          readonly version: readonly number[];
        }
      | undefined;
    for (const instance of usable)
      for (const model of instance.models) {
        const id = model.id.toLowerCase();
        if (!/glm/.test(id) || !/flash/.test(id)) continue;
        const version = versionAfter(id, /glm/) ?? [];
        if (found === undefined || higher(version, found.version))
          found = { harness: instance.instanceId, model: model.id, version };
      }
    return found;
  })();
  const picked = best(/haiku/) ?? flash;
  const first = instances[0];
  const harness = picked?.harness ?? first?.instanceId;
  if (harness === undefined) return undefined;
  const instance = instances.find((each) => each.instanceId === harness);
  const model =
    picked?.model ?? first?.models[0]?.id ?? first?.defaultModel ?? null;
  const levels =
    instance?.models
      .find((each) => each.id === model)
      ?.optionDescriptors?.[0]?.options.map((each) => each.id) ?? [];
  return {
    harness,
    model,
    thinking: levels.includes("low") ? "low" : null,
  };
};

/**
 * The pill a triager actually runs on: its own when it names a harness or a model, else
 * {@link defaultTriagerPill}'s. A pill that names only a thinking level keeps it on the
 * default model when that model offers it.
 */
export const triagerPillFor = (
  pill: ModelPill,
  instances: SettingsCatalogue["instances"],
): ModelPill => {
  if (pill.harness !== null || pill.model !== null) return pill;
  const chosen = defaultTriagerPill(instances);
  if (chosen === undefined) return pill;
  return pill.thinking === null
    ? chosen
    : { ...chosen, thinking: pill.thinking };
};

/**
 * The pill an evaluator runs on (rounds fallback1 and workerfb1): its own when it names a
 * harness or a model, else the triager's default among the models of **another family** than
 * the one of the agent it reads, whose own family would read its refusals with the same eyes.
 * Where no such model is configured, or that family cannot be told, the triager's default.
 */
export const evaluatorPillFor = (
  pill: ModelPill,
  instances: SettingsCatalogue["instances"],
  judgedFamily: string | undefined,
): ModelPill => {
  const others =
    judgedFamily === undefined
      ? []
      : instances
          .filter(
            (instance) =>
              instance.ready !== false && instance.catalogueKnown !== false,
          )
          .map((instance) => ({
            ...instance,
            models: instance.models.filter((model) => {
              const real = realModelOf(instance.models, model.id);
              const family =
                real === undefined ? undefined : modelFamilyOf(real);
              return family !== undefined && family !== judgedFamily;
            }),
          }))
          .filter((instance) => instance.models.length > 0);
  return triagerPillFor(pill, others.length > 0 ? others : instances);
};
