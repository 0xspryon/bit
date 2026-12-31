/**
 * Where an agent is used, and what deleting it does there (A10 T5 "Used by", T7b; bug-forge
 * D). Pure: both read an {@link AgentUsageSnapshot} — the target's records, goal defaults,
 * running and paused goals, their intents' worker lists and the import sessions — so the
 * delete's transaction can run the same plan over a snapshot read inside it.
 *
 * ## What a delete does, place by place (the operator's decisions)
 *
 * - **Challenger rows** naming it are dropped; the stages after them move up.
 * - **Intent worker-list entries** naming it are dropped; an intent left with none uses its
 *   goal's default worker. A running chain's next index moves with the entries before it.
 * - **A setting that must have an agent** — a chain's main agent, a default worker, the goal
 *   chat's goal agent, an import session's importer — falls back to bit's default-named agent
 *   of that role (`main-agent`, `worker`, `goal-agent`, `importer`) when bit holds one other
 *   than the agent deleted. With none, the delete is **refused**, naming each setting.
 * - Running attempts and stages finish on the text they started with: nothing here touches
 *   a session.
 *
 * **Nothing here rewrites history** (bug-forge D fix 1, L1). An ended goal keeps the settings
 * it ended with, so it neither counts nor changes. Attempts and planner stages record the
 * agent they ran as, and nothing here writes them. An import session counts only while this
 * process holds it (`ImportHolds` in `agentSets.ts`): one that ended, or that a crash left
 * open, keeps the importer it ran under — continuing it later is refused by name if that
 * importer is gone (the reopen and the replay check the target's records, bug-forge C3 L-A),
 * which is the honest answer, and a fresh session is one click away.
 *
 * A refusal says what the operator can do about it (fix 1, L2), role by role: pick another
 * main agent or default worker where a picker exists; for the goal agent — chosen by role,
 * not picked — add, name or narrow down to the goal-role definition that would then be
 * chosen, deleting the records of files removed; for the importer, a server restart, after
 * which its sessions no longer hold it. Putting the file back always keeps it.
 */
import {
  builtInGoalSettings,
  type AgentDeletePlace,
  type AgentDeletePlan,
  type ChainAgent,
  type GoalSettings,
  type IntentWorker,
  type PromptRole,
} from "@bit/contracts";

import type {
  AgentDeleteDecision,
  AgentUsageSnapshot,
  StoredAgent,
} from "../persistence/agentSetStore";
import { ROLE_DEFINITION } from "./promptTexts";

/** What a role is called in a sentence. */
const ROLE_WORDS: Record<PromptRole, string> = {
  importer: "importer",
  goal: "goal agent",
  main: "main agent",
  challenger: "challenger",
  worker: "worker",
  triager: "triager",
  butler: "butler",
  report_reviewer: "report reviewer",
  main_evaluator: "main agent evaluator",
  worker_evaluator: "worker evaluator",
};

/** "3 goals", "1 goal". */
const count = (n: number, one: string, many = `${one}s`): string =>
  `${String(n)} ${n === 1 ? one : many}`;

/** A goal as a sentence names it: its title, cut to one short line. */
const goalName = (title: string): string => {
  const line = title.replace(/\s+/g, " ").trim();
  return line.length <= 48 ? line : `${line.slice(0, 47).trimEnd()}…`;
};

/** "a and b", "a, b and c". */
const listed = (items: readonly string[]): string =>
  items.length <= 1
    ? (items[0] ?? "")
    : `${items.slice(0, -1).join(", ")} and ${items.at(-1) ?? ""}`;

/** The goal chat's goal agent among `records`, as `goalAgentOf` chooses it. */
const chosenGoalAgent = (
  records: readonly StoredAgent[],
): StoredAgent | undefined => {
  const goals = records.filter((agent) => agent.role === "goal");
  return goals.length === 1
    ? goals[0]
    : goals.find((agent) => agent.name === ROLE_DEFINITION.goal);
};

/** What one settings record does with `name`. */
interface SettingsUse {
  /** The 1-based challenger rows naming it. */
  readonly challengerRows: readonly number[];
  readonly main: boolean;
  readonly defaultWorker: boolean;
}

const usesIn = (settings: GoalSettings, name: string): SettingsUse => {
  const chain = settings.plannerChain;
  const last = chain.at(-1);
  return {
    challengerRows: chain
      .slice(0, -1)
      .flatMap((agent, index) =>
        agent.definitionId === name ? [index + 1] : [],
      ),
    main: last?.definitionId === name,
    defaultWorker: settings.defaultWorker.definitionId === name,
  };
};

const used = (use: SettingsUse): boolean =>
  use.challengerRows.length > 0 || use.main || use.defaultWorker;

/** The kinds of setting one record uses it as, in words: "main agent", "planner chain". */
const kindsOf = (use: SettingsUse): string[] => [
  ...(use.challengerRows.length > 0 ? ["planner chain"] : []),
  ...(use.main ? ["main agent"] : []),
  ...(use.defaultWorker ? ["default worker"] : []),
];

const intentEntries = (
  intent: AgentUsageSnapshot["intents"][number],
  name: string,
): number =>
  [...intent.workers, ...intent.suggestedWorkers].filter(
    (worker) => worker.definitionId === name,
  ).length;

/** The import sessions of `snapshot` that run as `name` and that this process holds. */
const heldSessionsOf = (
  snapshot: AgentUsageSnapshot,
  name: string,
  held: ReadonlySet<string>,
) =>
  snapshot.importSessions.filter(
    (session) =>
      session.agentId === name && !session.ended && held.has(session.importId),
  );

/** Where `agent` is used: entries for T5's Used by, and the short form for a row (T7). */
export const usageOf = (
  snapshot: AgentUsageSnapshot,
  agent: Pick<StoredAgent, "name" | "role">,
  held: ReadonlySet<string>,
): { readonly usedBy: readonly string[]; readonly short: string | null } => {
  const usedBy: string[] = [];
  const short: string[] = [];
  const defaults = usesIn(
    snapshot.defaults?.settings ?? builtInGoalSettings(),
    agent.name,
  );
  if (used(defaults)) {
    usedBy.push(`Goal defaults · ${kindsOf(defaults).join(", ")}`);
    short.push("Goal defaults");
  }
  const goals = snapshot.goals
    .map((goal) => usesIn(goal.settings, agent.name))
    .filter(used);
  if (goals.length > 0) {
    const kinds = [...new Set(goals.flatMap(kindsOf))];
    usedBy.push(`${count(goals.length, "goal")} · ${kinds.join(", ")}`);
    short.push(count(goals.length, "goal"));
  }
  if (
    agent.role === "goal" &&
    chosenGoalAgent(snapshot.records)?.name === agent.name &&
    snapshot.goals.length > 0
  ) {
    usedBy.push(`${count(snapshot.goals.length, "goal")} · goal chat`);
    if (goals.length === 0) short.push(count(snapshot.goals.length, "goal"));
  }
  const intents = snapshot.intents.filter(
    (intent) => intentEntries(intent, agent.name) > 0,
  );
  if (intents.length > 0) {
    usedBy.push(`${count(intents.length, "intent")} · worker lists`);
    short.push(count(intents.length, "intent"));
  }
  const imports = heldSessionsOf(snapshot, agent.name, held);
  if (imports.length > 0) {
    usedBy.push(`${count(imports.length, "import session")} · importer`);
    short.push(count(imports.length, "import session"));
  }
  return {
    usedBy,
    short: short.length === 0 ? null : short.join(" · "),
  };
};

/** bit's default-named agent of `role`, if bit holds one other than `name`. */
const fallbackFor = (
  records: readonly StoredAgent[],
  role: PromptRole,
  name: string,
): string | undefined => {
  const fallback = ROLE_DEFINITION[role];
  return fallback !== name &&
    records.some((agent) => agent.name === fallback && agent.role === role)
    ? fallback
    : undefined;
};

/**
 * Why a delete is refused, and what the operator can do about it (fix 1, L2): what each
 * role's setting allows. A main agent and a default worker have pickers; the goal agent is
 * chosen by role (the only goal-role definition, or the one named `goal-agent`), so the
 * advice is the definition that would then be chosen; an import session's importer cannot
 * be changed, so it is ending the sessions. Putting the file back keeps the agent.
 */
const refusalReason = (
  snapshot: AgentUsageSnapshot,
  agent: StoredAgent,
): string => {
  const name = agent.name;
  const role = agent.role;
  const words = ROLE_WORDS[role];
  const fallback = ROLE_DEFINITION[role];
  const itself =
    fallback === name ? `that is ${name} itself` : `bit holds no ${fallback}`;
  const back = `Or put ${agent.file} back in the folder and Refresh to keep ${name}. Nothing on disk changes either way.`;
  const addNamed = `add a definition named ${fallback} with role ${role} to the folder and Refresh`;
  switch (role) {
    case "goal": {
      const others = snapshot.records
        .filter((each) => each.role === "goal" && each.name !== name)
        .map((each) => each.name);
      // Every goal-role record counts, its file there or missing, until it is deleted
      // (bug-forge C3, D review 2 L-B): moving a file out is not enough.
      if (others.length === 0)
        return `Deleting it would leave these goals' chats with no goal agent: bit chooses the only definition with role goal, or the one named ${fallback}, and none would be left. Add another definition with role goal to the folder and Refresh, then delete: as the only goal agent it is chosen. ${back}`;
      const narrowDown = `remove all but one of ${listed(others)} from the folder, Refresh, and delete the records of the ones removed once they show file missing — a goal-role record counts until it is deleted —`;
      return name === fallback
        ? `Deleting it would leave these goals' chats with no goal agent bit can choose: bit chooses the sole goal-role definition or the one named ${fallback}, and with ${listed(others)} left neither holds. To leave one, ${narrowDown} then delete ${name}. ${back}`
        : `Deleting it would leave these goals' chats with no goal agent bit can choose: bit chooses the sole goal-role definition or the one named ${fallback}, and with ${listed(others)} left neither holds. Name one of them ${fallback} and Refresh, or ${narrowDown} then delete. ${back}`;
    }
    case "importer":
      // There is no control that ends a held import session (bug-forge C3, D review 2 L-B):
      // a session counts while this server holds it, and no longer after a restart — and a
      // session whose importer is gone is then not continued.
      return `Deleting it would leave these import sessions with no importer: bit falls back to its default-named importer, and ${itself}. An import session's importer cannot be changed, and it counts while this server holds the session: after the server restarts it no longer does, and the delete goes through (a session whose importer is gone is not continued; a new one starts on another importer)${fallback === name ? "" : `. Or ${addNamed}, then delete`}. ${back}`;
    default: {
      // "Pick another" only where the picker has another to pick (bug-forge C3, D review 2 N-2):
      // a picker offers only a loaded record, never a file-missing, not-offered or
      // claimed-twice one (`agentMenu.ts`; bug-forge C3 fix 1, N2).
      const pickable = snapshot.records.some(
        (each) =>
          each.role === role &&
          each.name !== name &&
          (each.state ?? "loaded") === "loaded",
      );
      const what = role === "worker" ? "default worker" : words;
      const pick = pickable
        ? `Pick another ${what} in each`
        : `Add another definition with role ${role} to the folder, Refresh and pick it as the ${what} in each`;
      return `Deleting it would leave these settings with no ${words}: bit falls back to its default-named ${words}, and ${itself}. ${pick}${fallback === name ? "" : `, or ${addNamed}`}, then delete. ${back}`;
    }
  }
};

/** A settings record with `name` taken out, or `undefined` where it needs a missing fallback. */
const rewritten = (
  settings: GoalSettings,
  name: string,
  fallbacks: { readonly main?: string; readonly worker?: string },
): GoalSettings => {
  const chain = settings.plannerChain;
  const last = chain.at(-1);
  const challengers = chain
    .slice(0, -1)
    .filter((agent) => agent.definitionId !== name);
  const main: ChainAgent[] =
    last === undefined
      ? []
      : [
          last.definitionId === name && fallbacks.main !== undefined
            ? { ...last, definitionId: fallbacks.main }
            : last,
        ];
  return {
    ...settings,
    plannerChain: [...challengers, ...main],
    defaultWorker:
      settings.defaultWorker.definitionId === name &&
      fallbacks.worker !== undefined
        ? { ...settings.defaultWorker, definitionId: fallbacks.worker }
        : settings.defaultWorker,
  };
};

/** "The Challenger 1 row is dropped", "The Challenger 1 and Challenger 3 rows are dropped". */
const rowsDropped = (rows: readonly number[]): string =>
  rows.length === 1
    ? `The Challenger ${String(rows[0])} row is dropped`
    : `The ${listed(rows.map((row) => `Challenger ${String(row)}`))} rows are dropped`;

/** One intent with `name`'s entries dropped, and its running chain's next index moved. */
const withoutWorker = (
  intent: AgentUsageSnapshot["intents"][number],
  name: string,
) => {
  const chain: readonly IntentWorker[] = [
    ...intent.workers,
    ...intent.suggestedWorkers,
  ];
  const before =
    intent.chainNext === null
      ? 0
      : chain
          .slice(0, intent.chainNext)
          .filter((worker) => worker.definitionId === name).length;
  const workers = intent.workers.filter(
    (worker) => worker.definitionId !== name,
  );
  const suggestedWorkers = intent.suggestedWorkers.filter(
    (worker) => worker.definitionId !== name,
  );
  return {
    intentId: intent.intentId,
    workers,
    suggestedWorkers,
    chainNext:
      intent.chainNext === null
        ? null
        : Math.min(
            intent.chainNext - before,
            workers.length + suggestedWorkers.length,
          ),
  };
};

/**
 * What deleting `agent` would do (T7b), and the writes it makes: the dialog's places and
 * refusal, and the decision the store's transaction applies. `folder` is `agents/`'s path,
 * for the dialog's words.
 */
export const planAgentDelete = (
  snapshot: AgentUsageSnapshot,
  agent: StoredAgent,
  context: {
    /** `agents/`'s path, for the dialog's words. */
    readonly folder: string;
    /** The open import sessions this process holds (`ImportHolds`). */
    readonly held: ReadonlySet<string>;
    /** Other targets reading the same folder, for the dialog. */
    readonly otherTargets: readonly string[];
  },
): {
  readonly plan: AgentDeletePlan;
  readonly decision: AgentDeleteDecision<AgentDeletePlan>;
} => {
  const name = agent.name;
  const places: AgentDeletePlace[] = [];
  const refused: AgentDeletePlace[] = [];
  const mainFallback = fallbackFor(snapshot.records, "main", name);
  const workerFallback = fallbackFor(snapshot.records, "worker", name);
  const fallbackWords = (role: PromptRole, fallback: string) =>
    `Falls back to ${fallback}, bit's default ${ROLE_WORDS[role]}.`;

  // Goal defaults.
  const defaultsSettings = snapshot.defaults?.settings ?? builtInGoalSettings();
  const defaultsUse = usesIn(defaultsSettings, name);
  if (defaultsUse.challengerRows.length > 0)
    places.push({
      where: "Goal defaults · Planner chain",
      what: `${rowsDropped(defaultsUse.challengerRows)}. New goals start without it.`,
    });
  if (defaultsUse.main)
    (mainFallback === undefined ? refused : places).push({
      where: "Goal defaults · Main agent",
      what:
        mainFallback === undefined
          ? `Uses ${name}.`
          : fallbackWords("main", mainFallback),
    });
  if (defaultsUse.defaultWorker)
    (workerFallback === undefined ? refused : places).push({
      where: "Goal defaults · Default worker",
      what:
        workerFallback === undefined
          ? `Uses ${name}.`
          : fallbackWords("worker", workerFallback),
    });

  // Running and paused goals.
  const goalUses = snapshot.goals
    .map((goal) => ({ goal, use: usesIn(goal.settings, name) }))
    .filter(({ use }) => used(use));
  const challengerGoals = goalUses.filter(
    ({ use }) => use.challengerRows.length > 0,
  );
  if (challengerGoals.length > 0) {
    // One goal is named in `where`; its rows need no title of their own.
    const rows = challengerGoals.flatMap(({ goal, use }) =>
      use.challengerRows.map((row) =>
        challengerGoals.length === 1
          ? `Challenger ${String(row)}`
          : `${goalName(goal.title)} · Challenger ${String(row)}`,
      ),
    );
    places.push({
      where:
        challengerGoals.length === 1
          ? `${goalName(challengerGoals[0]?.goal.title ?? "")} · Planner chain`
          : `${count(challengerGoals.length, "goal")} · Planner chain`,
      what: `${listed(rows)}: ${rows.length === 1 ? "the row is dropped and the stages after it move up" : `${rows.length === 2 ? "both" : "all"} rows are dropped and the stages after them move up`}.`,
    });
  }
  const settingPlace = (
    uses: typeof goalUses,
    setting: string,
    role: PromptRole,
    fallback: string | undefined,
  ) => {
    if (uses.length === 0) return;
    const titles = uses.map(({ goal }) => goalName(goal.title));
    (fallback === undefined ? refused : places).push({
      where:
        uses.length === 1
          ? `${titles[0] ?? ""} · ${setting}`
          : `${count(uses.length, "goal")} · ${setting}`,
      what:
        fallback === undefined
          ? uses.length === 1
            ? `Uses ${name}.`
            : `${listed(titles)}.`
          : fallbackWords(role, fallback),
    });
  };
  settingPlace(
    goalUses.filter(({ use }) => use.main),
    "Main agent",
    "main",
    mainFallback,
  );
  settingPlace(
    goalUses.filter(({ use }) => use.defaultWorker),
    "Default worker",
    "worker",
    workerFallback,
  );

  // Intents' worker lists.
  const intents = snapshot.intents.filter(
    (intent) => intentEntries(intent, name) > 0,
  );
  const intentWrites = intents.map((intent) => withoutWorker(intent, name));
  if (intents.length > 0) {
    const emptied = intents.filter((_intent, index) => {
      const write = intentWrites[index];
      return (
        write !== undefined &&
        write.workers.length === 0 &&
        write.suggestedWorkers.length === 0
      );
    });
    const questions = emptied.map((intent) => `${goalName(intent.question)}`);
    places.push({
      where: `${count(intents.length, "intent")} · worker lists`,
      what: `Its entries are dropped.${
        questions.length === 0
          ? ""
          : ` ${listed(questions)} ${questions.length === 1 ? "is" : "are"} left with none and ${questions.length === 1 ? "uses its" : "use their"} goal's default worker.`
      }`,
    });
  }

  // The goal chat's goal agent.
  if (agent.role === "goal") {
    const before = chosenGoalAgent(snapshot.records);
    const after = chosenGoalAgent(
      snapshot.records.filter((each) => each.name !== name),
    );
    if (before?.name === name && snapshot.goals.length > 0) {
      const where = `${count(snapshot.goals.length, "goal")} · Goal chat`;
      if (after === undefined)
        refused.push({
          where,
          what: `${listed(snapshot.goals.map((goal) => goalName(goal.title)))}.`,
        });
      else
        places.push({
          where,
          what:
            after.name === ROLE_DEFINITION.goal
              ? fallbackWords("goal", after.name)
              : `Falls back to ${after.name}, the only goal agent left.`,
        });
    }
  }

  // Import sessions this process holds; an ended or orphaned one keeps its name (L1, L2).
  const importFallback = fallbackFor(snapshot.records, "importer", name);
  const openImports = heldSessionsOf(snapshot, name, context.held);
  if (openImports.length > 0)
    (importFallback === undefined ? refused : places).push({
      where: `${count(openImports.length, "import session")} · Importer`,
      what:
        importFallback === undefined
          ? `Opened as ${name}.`
          : `Continue as ${importFallback}, bit's default importer.`,
    });

  const deletable = agent.state === "file_missing";
  const refusal =
    refused.length === 0
      ? null
      : { reason: refusalReason(snapshot, agent), places: refused };
  const plan: AgentDeletePlan = {
    name,
    role: agent.role,
    state: agent.state ?? "loaded",
    file: agent.file,
    folder: context.folder,
    deletable,
    otherTargets: context.otherTargets,
    places,
    refusal,
  };
  if (refusal !== null || !deletable)
    return { plan, decision: { _tag: "refused", refusal: plan } };

  const fallbacks = {
    ...(mainFallback === undefined ? {} : { main: mainFallback }),
    ...(workerFallback === undefined ? {} : { worker: workerFallback }),
  };
  return {
    plan,
    decision: {
      _tag: "delete",
      defaults: used(defaultsUse)
        ? rewritten(defaultsSettings, name, fallbacks)
        : undefined,
      goals: goalUses.map(({ goal }) => ({
        goalId: goal.goalId,
        settings: rewritten(goal.settings, name, fallbacks),
      })),
      intents: intentWrites,
      importSessions:
        importFallback === undefined
          ? []
          : openImports.map(
              (session) => [session.importId, importFallback] as const,
            ),
      payload: { name, role: agent.role, file: agent.file, places },
    },
  };
};
