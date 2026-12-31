/**
 * What bit says to an agent, and which agents a target has (goal port slice F).
 *
 * **bit's text is code.** Every opening, follow-up, resume and brief is bit's built-in
 * template (`@bit/prompts`): the in-app editor and its stored edits are gone, and a target can
 * no longer change what bit says. The functions that read "a target's text" keep their shape
 * — an Effect over the target's store — so a caller reads exactly what it read before when
 * nobody had edited anything.
 *
 * **Agents are files, copied into records.** A target's agents are the records its scans
 * stored from its agent definitions folder (`agentSets.ts`): pickers list them, settings are
 * checked against them, and a session's persona is read from the stored copy — a record whose
 * file went missing included, until the operator deletes it (A10 T7). A name the set does
 * not hold is refused by name where it is needed ({@link agentNamed}); bit never falls back
 * to a built-in in its place.
 */
import {
  agentNameProblem,
  type AgentDefinitionView,
  type AgentView,
  type PromptMoment,
  type PromptRole,
  type PromptTemplate,
} from "@bit/contracts";
import {
  agentLabel,
  briefTemplate,
  builtInBrief,
  builtInDefinition,
  roleSpec,
  type BriefSpec,
} from "@bit/prompts";
import { Effect, Schema } from "effect";

import type { StoredAgent } from "../persistence/agentSetStore";
import type { ObservationStore } from "../persistence/store";

type Store = ObservationStore["Service"];

/** A built-in definition's moment: bit's text, or a defect — every caller names one bit has. */
const builtInMoment = (definitionId: string, moment: PromptMoment) => {
  const spec = builtInDefinition(definitionId)?.moments.find(
    (each) => each.moment === moment,
  );
  if (spec === undefined)
    throw new Error(`bit defines no ${moment} for ${definitionId}`);
  return spec.builtIn;
};

/**
 * bit's text for one moment of a role's built-in definition. `definitionId` names the role's
 * built-in (`importer`, `goal-agent`, `main-agent`, `challenger`, `worker`), never an agent
 * file: what bit says is the role's, whoever the agent is.
 */
export const definitionText = (
  _store: Store,
  _targetId: string,
  definitionId: string,
  moment: PromptMoment,
): Effect.Effect<PromptTemplate> =>
  Effect.succeed(builtInMoment(definitionId, moment));

/**
 * The target's text for one brief (bug-forge E, A10 B1): the stored copy its last scan read
 * from `briefs/` — kept, and still sent, while its file is missing or not offered — or bit's
 * own text when the target holds none. Read at each send, so a session gets a Refresh's text
 * from its next brief on. **When** the brief is sent is the caller's, never the file's.
 *
 * A store that cannot be read sends bit's text and says so in the log: a brief is never
 * withheld for want of the operator's wording.
 */
export const briefText = (
  store: Store,
  targetId: string,
  briefId: BriefSpec["id"],
): Effect.Effect<PromptTemplate> => {
  const spec = builtInBrief(briefId);
  if (spec === undefined) throw new Error(`bit defines no brief ${briefId}`);
  return store.briefRecord(targetId, briefId).pipe(
    Effect.map((record) => briefTemplate(briefId, record?.body)),
    Effect.catchCause((cause) =>
      Effect.as(
        Effect.logWarning(
          "a target's stored brief could not be read; bit sends its own text",
          { targetId, briefId, cause },
        ),
        spec.builtIn,
      ),
    ),
  );
};

/** A role's built-in definition id: whose opening is its protocol. */
export const ROLE_DEFINITION: Record<PromptRole, string> = {
  importer: "importer",
  goal: "goal-agent",
  main: "main-agent",
  challenger: "challenger",
  worker: "worker",
  triager: "triager",
  butler: "butler",
  report_reviewer: "report-reviewer",
  main_evaluator: "main-agent-evaluator",
  worker_evaluator: "worker-evaluator",
};

/** An agent a session needs is not in the target's loaded set, or has another role. */
export class AgentUnavailable extends Schema.TaggedError<AgentUnavailable>()(
  "AgentUnavailable",
  {
    agentName: Schema.String,
    role: Schema.String,
    detail: Schema.String,
  },
) {
  override get message(): string {
    return this.detail;
  }
}

/** What a role is called in a refusal. */
const roleWords = (role: PromptRole): string =>
  ({
    importer: "importer",
    goal: "goal agent",
    main: "planner main agent",
    challenger: "challenger",
    worker: "worker",
    triager: "triager",
    butler: "butler",
    report_reviewer: "report reviewer",
    main_evaluator: "main agent evaluator",
    worker_evaluator: "worker evaluator",
  })[role];

/** The target's loaded agents: the set its last Refresh read, or none before the first. */
export const loadedAgents = (
  store: Store,
  targetId: string,
): Effect.Effect<
  readonly StoredAgent[],
  Effect.Error<ReturnType<Store["agentSet"]>>
> => Effect.map(store.agentSet(targetId), (set) => set?.agents ?? []);

/**
 * The agent of this name and role in the target's loaded set, or {@link AgentUnavailable}
 * naming it: never another agent in its place.
 */
export const agentNamed = (
  store: Store,
  targetId: string,
  name: string,
  role: PromptRole,
) =>
  Effect.flatMap(loadedAgents(store, targetId), (agents) => {
    const problem = agentNameProblem(name, role, agents, roleWords(role));
    const agent = agents.find((each) => each.name === name);
    return problem === undefined && agent !== undefined
      ? Effect.succeed(agent)
      : Effect.fail(
          new AgentUnavailable({
            agentName: name,
            role,
            detail:
              problem ??
              `No agent '${name}' is in this target's loaded agent definitions.`,
          }),
        );
  });

/**
 * Whether a target still holds the importer an import session runs as (bug-forge C3, phase
 * D review 2 L-A): a record of that name with the importer role, whatever its file's state
 * (a missing file still runs on its stored copy). `true` for a target with no records yet —
 * nothing was ever loaded, so nothing was deleted — and when the records cannot be read.
 */
export const importerAgentHeld = (
  store: Store,
  targetId: string,
  agentId: string,
): Effect.Effect<boolean> =>
  Effect.map(loadedAgents(store, targetId), (agents) =>
    agents.length === 0
      ? true
      : agents.some(
          (agent) => agent.name === agentId && agent.role === "importer",
        ),
  ).pipe(Effect.orElseSucceed(() => true));

/**
 * The agents one target's goal settings may name: its loaded set, in the order pickers list
 * roles. **The one lookup** every settings save, Suggest, Resume and `create_exploration_intent` checks
 * against.
 */
export const agentDefinitionsFor = (
  store: Store,
  targetId: string,
): Effect.Effect<
  readonly AgentDefinitionView[],
  Effect.Error<ReturnType<Store["agentSet"]>>
> =>
  Effect.map(loadedAgents(store, targetId), (agents) =>
    (
      [
        "challenger",
        "main",
        "worker",
        "goal",
        "triager",
        "butler",
        // A goal's report reviewer (findings loop F6b-1).
        "report_reviewer",
        // Who says whether a main agent was refused (round fallback1).
        "main_evaluator",
        // The same of a worker (round workerfb1).
        "worker_evaluator",
      ] as const
    ).flatMap((role) =>
      agents
        .filter((agent) => agent.role === role)
        .map((agent) => ({
          id: agent.name,
          role,
          description: agent.description,
          // What a picker's row shows (A10 T1), and whether it is offered for a new pick.
          label: agentLabel({
            name: agent.name,
            textHash: agent.textHash ?? "",
            seededRevision: agent.seededRevision ?? undefined,
          }),
          mark: agent.mark ?? null,
          file: agent.file,
          state: agent.state ?? "loaded",
        })),
    ),
  );

/**
 * The agents an importer conversation can run as on this target: its loaded importer
 * agents. What each can write is its role's, never its file's.
 */
export const importerAgentsFor = (
  store: Store,
  targetId: string,
): Effect.Effect<
  readonly AgentView[],
  Effect.Error<ReturnType<Store["agentSet"]>>
> =>
  Effect.map(loadedAgents(store, targetId), (agents) =>
    agents
      // A file-missing importer runs on where it was chosen, but is not offered (A10 T7).
      .filter(
        (agent) =>
          agent.role === "importer" && (agent.state ?? "loaded") === "loaded",
      )
      .map((agent) => ({
        id: agent.name,
        label: agent.name,
        writes: roleSpec("importer").writes,
      })),
  );

/**
 * Why a worker cannot be put on an intent here, or `undefined` when it can: Suggest a
 * worker…, Resume in another worker… and the main agent's `create_exploration_intent` all check it. It must
 * be a worker of the target's loaded set.
 */
export const workerChoiceProblem = (
  definitions: readonly AgentDefinitionView[],
  definitionId: string,
): string | undefined =>
  agentNameProblem(
    definitionId,
    "worker",
    definitions.map((each) => ({ name: each.id, role: each.role })),
    "worker",
  );

/** An agent's label where a session row names it: its name. */
export const definitionLabel = (definitionId: string): string => definitionId;

/**
 * The goal agent a goal-agent session runs as: the target's one loaded agent of role
 * `goal`, or — when it has several — the one named `goal-agent`. None, or several with none
 * of that name, is refused by name: bit never picks one for the operator.
 */
export const goalAgentOf = (store: Store, targetId: string) =>
  Effect.flatMap(loadedAgents(store, targetId), (agents) => {
    const goals = agents.filter((agent) => agent.role === "goal");
    const chosen =
      goals.length === 1
        ? goals[0]
        : goals.find((agent) => agent.name === ROLE_DEFINITION.goal);
    return chosen !== undefined
      ? Effect.succeed(chosen)
      : Effect.fail(
          new AgentUnavailable({
            agentName: ROLE_DEFINITION.goal,
            role: "goal",
            detail:
              goals.length === 0
                ? "This target's loaded agent definitions have no goal agent: add a file with role goal to its agent definitions folder and press Refresh in Target settings › Agents."
                : `This target's loaded agent definitions have ${String(goals.length)} goal agents (${goals.map((agent) => `'${agent.name}'`).join(", ")}) and none is named '${ROLE_DEFINITION.goal}': keep one, or name the one to use '${ROLE_DEFINITION.goal}', and press Refresh.`,
          }),
        );
  });
