/**
 * The "Agent sessions" list: four kinds of session folded into one shape at read time, then
 * filtered, grouped and paged (A7 U8b).
 *
 * **There is no table behind this**, and the reason is the one the importer-conversation
 * design's S8.2 gives: each kind's index row is written inside its own surface's
 * transaction — a goal session with the goal, an import session with the import, an attempt
 * with its attempt, a planner lineage with its goal's first round — so a shared table would
 * make one write path the owner of four surfaces' invariants, and its subject column would
 * be a nullable tuple with a `CHECK` standing in for a type. This is a *read* concern.
 *
 * Pure on purpose: the route does the reading and the asking of this process's registries
 * and of the narration bus's activity summaries, and this module only decides what the
 * answers *mean* — which of `live`, `ended` and `dormant` each kind's evidence supports
 * (`AgentSessionState` says what each claims), how a finished one ended, which group a row
 * is in — and which of them one page shows.
 *
 * ## Paged here, from every row
 *
 * The four reads return every row of the target but workers' (bounded, below), and the page
 * is cut from their union in memory: liveness is a fact about this process, not a column,
 * so neither "Active" nor "Ended" can be a `WHERE` clause. V2(chat): page in SQL — a keyset
 * over the union, with liveness passed in as a list of held ids — once a target's worker
 * attempts number in the thousands; until then the bound is what keeps a read small, and
 * `workersOmitted` says what it hid.
 */
import {
  GOAL_AGENT_DEFINITION_ID,
  MAIN_AGENT_DEFINITION_ID,
  TRIAGER_DEFINITION_ID,
  WORKER_DEFINITION_ID,
  isCheckSession,
} from "@bit/contracts";
import { IMPORTER_DEFINITION_ID } from "@bit/prompts";

import { definitionLabel } from "../agent/promptTexts";
import {
  AGENT_SESSION_AGENT_LABEL,
  AGENT_SESSION_SECTION_LABEL,
  type AgentSessionActivity,
  type AgentSessionGroup,
  type AgentSessionKind,
  type AgentSessionOutcome,
  type AgentSessionsTab,
  type AgentSessionsView,
  type AgentSessionView,
  type ImporterSessionEndReason,
} from "@bit/contracts";

import {
  stageRole,
  stageWords,
  triageClaimName,
  type PromptRole,
} from "@bit/contracts";

import { ranWithFullAccess, runsWithFullAccess } from "@bit/prompts";
import type { NarrationSubject } from "../run/narration";
import type {
  SessionProvenance,
  StoredStageSession,
} from "../persistence/store";
import type { StoredTriageRun } from "../persistence/triageStore";
import type { StoredReportRun } from "../persistence/reportStore";
import {
  REPORT_REVIEWER_DEFINITION_ID,
  type ReportState,
} from "@bit/contracts";

/**
 * How many planner stage sessions are read (goal port D1): every round adds one per stage,
 * and with Plan automatically rounds start by themselves, so this kind is bounded like
 * workers' attempts.
 */
export const STAGE_SESSIONS_LISTED = 1_000;

/** How many check sessions are read (findings loop F4): one per positive, so bounded. */
export const CHECK_SESSIONS_LISTED = 1_000;

/**
 * How many worker sessions are read. Goal, importer and planner sessions grow by an
 * operator's action; worker attempts grow with every intent the hunt runs, so this is the
 * one kind that is bounded, and `workersOmitted` says what the bound hid. Large enough that
 * Ended's pages reach far back; small enough that one read of the list stays small.
 */
export const WORKER_SESSIONS_LISTED = 1_000;

/**
 * What a goal row's `waiting` says when its goal needs the operator and no question is docked:
 * A8's one generic line. What exactly it needs is on the goal's page.
 */
export const GOAL_ATTENTION_WORDS = "Needs you";

/** What `unionAgentSessions` needs from the four reads and from this process's registries. */
export interface AgentSessionSources {
  readonly goals: readonly {
    /** The goal-agent session (slice 6a): a goal has several, each its own row. */
    readonly goalSessionId?: string | undefined;
    /** When it was ended from the picker, or null while it is open. */
    readonly endedAt?: number | null | undefined;
    readonly goalId: string;
    readonly goalName: string;
    readonly harnessSessionId: string;
    readonly harnessInstanceId: string | null;
    /** What the conversation was recorded as running on, or null (`0030`; older rows). */
    readonly model: string | null;
    readonly openedAt: number;
    /** The goal's status: an ended goal says how a conversation not held ended. */
    readonly goalStatus?: string | undefined;
    /**
     * Whether the goal waits on the operator (the store's `goalAttention`, the one
     * derivation). Puts the goal's conversation under Needs you even when no question is
     * docked in it.
     */
    readonly attention?: { readonly needed: boolean } | undefined;
  }[];
  /** The goal conversation registry's answer for one session, or `undefined` when not held. */
  readonly goalLive: (
    goalSessionId: string,
  ) => { readonly sessionId: string; readonly model: string } | undefined;
  readonly importers: readonly {
    /** The agent definition the session runs as (`import_sessions.agent_id`). */
    readonly agentId?: string | undefined;
    readonly harnessSessionId: string;
    readonly harnessInstanceId: string | null;
    readonly model: string;
    readonly openedAt: number;
    readonly latestImportId: string;
    /** Every import id the session has had, each a subject its narration went out under. */
    readonly importIds?: readonly string[] | undefined;
    /**
     * Whether this process **holds** the session: its scope, credential and MCP registration
     * are live. True between turns too, which is the point — slice 2 made the session outlive
     * a turn. Not "a run is in flight", which is a lower bound that calls an idle conversation
     * "not running".
     */
    readonly held: boolean;
    readonly endedAt: number | null;
    readonly endedReason: ImporterSessionEndReason | null;
    readonly entriesIn: number;
    readonly entriesOut: number;
    readonly assets: number;
    /**
     * Whether this server still defines the agent the session runs as
     * (`importSessionAgent`). A message to one it does not is refused, so the row does not
     * say a message carries it on. Absent: defined.
     */
    readonly agentDefined?: boolean | undefined;
  }[];
  /**
   * Whether this server runs a harness instance, by id. A message to an importer session
   * recorded on an instance it does not run is refused (`importerReopenFor`), so the row
   * does not offer it. Absent: every instance is taken as run.
   */
  readonly instanceRun?: ((instanceId: string) => boolean) | undefined;
  /**
   * Which driver a harness instance this server configures is (`claude-code`, `pi`), for
   * the full-access mark (slice 6b, goal port P8). Absent, or `undefined`
   * for an instance it does not configure: Claude Code's row of the map stands
   * (`runsWithFullAccess`).
   */
  readonly driverOf?: ((instanceId: string) => string | undefined) | undefined;
  readonly workers: {
    readonly sessions: readonly {
      readonly attemptId: string;
      readonly question: string;
      /** The attempt's intent and goal, its surface (bug-forge 7). Absent: no surface known. */
      readonly intentId?: string | undefined;
      readonly goalId?: string | undefined;
      /** Whether the goal is still in the file; false opens the attempt on its own. */
      readonly goalPresent?: boolean | undefined;
      /** The goal's title, which the crumb names as a planner stage row's does. */
      readonly goalName?: string | null | undefined;
      readonly harnessSessionId: string;
      readonly harnessInstanceId: string | null;
      readonly model: string;
      /** The recorded halves of {@link model}, for {@link chosenModel}. */
      readonly provenance?: SessionProvenance | undefined;
      readonly status: string;
      readonly startedAt: number;
      readonly endedAt?: number | null | undefined;
    }[];
    readonly total: number;
  };
  readonly planners?:
    | readonly {
        readonly goalId: string;
        readonly goalName: string;
        readonly harnessSessionId: string;
        readonly createdAt: number;
        readonly round: {
          readonly roundId: string;
          readonly status: string;
          readonly harnessInstanceId: string | null;
          readonly model: string | null;
          readonly provenance?: SessionProvenance | null | undefined;
          readonly startedAt: number;
          readonly endedAt: number | null;
          readonly disposition: string | null;
        } | null;
      }[]
    | undefined;
  /**
   * Every planner stage session of the target's rounds (slice 6c §7, goal port D1): the main
   * agent's and each challenger's, each its own row with its role and round. Bounded like
   * workers' (`STAGE_SESSIONS_LISTED`).
   */
  readonly stages?: readonly StoredStageSession[] | undefined;
  /**
   * Every run of the triager on the target's positives (findings loop F4, A7 E9), newest
   * first and bounded ({@link CHECK_SESSIONS_LISTED}): each a check session of its own.
   */
  readonly checks?:
    | readonly {
        readonly run: StoredTriageRun;
        /** What its claim is: a positive observation, or an attempt's result (F5). */
        readonly subject?: "observation" | "result" | undefined;
        readonly observationId: string | null;
        readonly attemptId: string;
        readonly intentId: string;
        readonly goalId: string | null;
        readonly goalName?: string | null | undefined;
        readonly dismissal: number | null;
        /** How many runs its claim has had. */
        readonly runs: number;
        /** Whether its claim is still pending now, whatever this run came to. */
        readonly pending: boolean;
        /** Whether it was left unchecked in YOLO mode (round yolo1). */
        readonly unchecked?: boolean | undefined;
      }[]
    | undefined;
  /** Whether a check of this claim runs in this process right now. Absent: none does. */
  readonly checking?: ((triageId: string) => boolean) | undefined;
  /**
   * Every run of the triager or the reviewer on the target's reports (findings loop F6b-2,
   * A7 E9), newest first and bounded ({@link CHECK_SESSIONS_LISTED}): each a check session.
   */
  readonly reportChecks?:
    | readonly {
        readonly run: StoredReportRun;
        readonly attemptId: string;
        readonly intentId: string;
        readonly goalId: string;
        readonly goalName?: string | null | undefined;
        readonly reportState: ReportState;
        /** Whether it was left unchecked in YOLO mode (round yolo1). */
        readonly unchecked?: boolean | undefined;
        readonly findingId: string | null;
        /** How many runs the report's stage has had. */
        readonly runs: number;
        /** Which return or dismissal of its worker session the report was. */
        readonly count: number | null;
      }[]
    | undefined;
  /** Whether a check of this report runs in this process right now. Absent: none does. */
  readonly reportChecking?: ((reportId: string) => boolean) | undefined;
  /**
   * What a subject has been doing, from the narration bus's summaries
   * (`run/sessionActivity.ts`); never a harness call. Absent: no summaries.
   */
  readonly activity?:
    | ((subject: NarrationSubject) => AgentSessionActivity | undefined)
    | undefined;
  /**
   * What a subject's agent is waiting on the operator for, in the list's words, or `undefined`
   * (A7-Q): from the narration bus's questions (`RunNarrations.waiting`), never a harness
   * call. Absent: nobody waits.
   */
  readonly waiting?:
    ((subject: NarrationSubject) => string | undefined) | undefined;
}

/** A row before it is placed on a page: everything but its group and its title. */
export type AgentSessionRow = Omit<AgentSessionView, "group" | "title">;

/** The newest of several activity summaries, so a session with several subjects shows its latest. */
const newest = (
  summaries: readonly (AgentSessionActivity | undefined)[],
): AgentSessionActivity | null =>
  summaries.reduce<AgentSessionActivity | null>(
    (best, each) =>
      each !== undefined && (best === null || each.at > best.at) ? each : best,
    null,
  );

const ENDED_IMPORTER_FAILURES: ReadonlySet<ImporterSessionEndReason> = new Set([
  "refused",
  "process_gone",
  "open_failed",
]);

/**
 * Folds the four reads into rows.
 *
 * A row's `waiting` is the question its agent is waiting on the operator for (A7-Q), only
 * while this process holds the session: a request lives as long as the session's process
 * does. It is what the Needs you group, the toggle, the hidden-line counts and the rail's
 * warning count turn on.
 *
 * The importer and, since goal-loop slice 4b, the goal agent ask questions
 * (`operatorQuestions`); goal rows read `waiting` as importer rows do. V2(chat): worker and
 * planner rows never have one yet; a planner waiting for its plan to be approved is not a
 * question and is not reported either.
 */
export const unionAgentSessions = (
  sources: AgentSessionSources,
): { readonly rows: AgentSessionRow[]; readonly workersOmitted: number } => {
  const activity = sources.activity ?? (() => undefined);
  const waitingOn = sources.waiting ?? (() => undefined);
  const instanceRun = sources.instanceRun ?? (() => true);
  /**
   * A row's model as it was chosen (bug-forge 7), from the provider and model its row recorded:
   * the harness split it (`modelProvenance`), and the split is the driver's — a Claude Code
   * instance has one provider and the model is `model_id`; Pi routes `provider/model`. An
   * instance this server does not configure keeps the recorded join, rather than a guess.
   */
  const chosenModel = (
    instanceId: string | null,
    provenance: SessionProvenance | null | undefined,
    recorded: string | null,
  ): string | null => {
    if (provenance === null || provenance === undefined) return recorded;
    const driver =
      instanceId === null ? undefined : sources.driverOf?.(instanceId);
    if (driver === "claude-code") return provenance.modelId;
    if (driver === "pi")
      return `${provenance.providerId}/${provenance.modelId}`;
    return recorded;
  };

  const fullAccess = (role: PromptRole, instanceId: string | null) =>
    runsWithFullAccess(
      role,
      instanceId === null ? undefined : sources.driverOf?.(instanceId),
    );

  /**
   * Whether a check or a stage that ran did so with full access (Follow-ups L, fuh R1-L3):
   * what it recorded at its start, else the map as it stood then — never today's map
   * alone, which would show a Pi check that ran with a shell as confined. Its driver is the
   * one it recorded where it did, else its instance's.
   */
  const ranFull = (
    role: PromptRole,
    session: {
      readonly driver?: string | null;
      readonly instanceId: string | null;
      readonly permissions: string | null;
      readonly startedAt: number;
    },
  ) =>
    ranWithFullAccess(
      role,
      session.driver ??
        (session.instanceId === null
          ? undefined
          : sources.driverOf?.(session.instanceId)),
      session,
    );

  const goals = sources.goals.map((goal): AgentSessionRow => {
    // One row per goal-agent session (slice 6a); a row from before 0011 is keyed by its goal.
    const goalSessionId = goal.goalSessionId ?? goal.goalId;
    const held = sources.goalLive(goalSessionId);
    const endedHere = goal.endedAt !== undefined && goal.endedAt !== null;
    // The registry holds a session; the index names the one the goal's conversation was last
    // opened on. They agree whenever the registry holds anything (opening records the id), and
    // a mismatch would be a held session that is not the indexed one — not live *as listed*.
    const live =
      !endedHere &&
      held !== undefined &&
      held.sessionId === goal.harnessSessionId;
    const subjectOf = {
      _tag: "goal",
      goalId: goal.goalId,
      goalSessionId,
    } as const;
    const doing = newest([activity(subjectOf)]);
    return {
      definition: definitionLabel(GOAL_AGENT_DEFINITION_ID),
      kind: "goal",
      fullAccess: fullAccess("goal", goal.harnessInstanceId),
      key: `goal:${goalSessionId}`,
      goalSessionId,
      sessionId: goal.harnessSessionId,
      subject: goal.goalName,
      subjectId: goal.goalId,
      harnessInstanceId: goal.harnessInstanceId,
      // What the registry holds if it holds this session, else what the row recorded. Null is a
      // row written before `0030`, which stored no model and is not backfilled with a guess.
      model: live ? held.model : goal.model,
      startedAt: goal.openedAt,
      // A goal conversation has no ending of its own: the goal's status is its authority and
      // ending a goal interrupts nothing (`plan/goalConversation.ts`). So a goal row is live
      // or dormant, never ended.
      // Ended from the picker (slice 6a) is final, like an importer's operator end.
      state: live ? "live" : endedHere ? "ended" : "dormant",
      detail: null,
      tally: null,
      surface: { section: "goals", place: "Chat", gone: false },
      lastActivityAt: Math.max(goal.openedAt, doing?.at ?? 0),
      activity: doing,
      waiting:
        (live ? waitingOn(subjectOf) : undefined) ??
        (goal.attention?.needed === true && !endedHere
          ? GOAL_ATTENTION_WORDS
          : null),
      // A conversation this server does not hold has ended only if its goal has: a met goal
      // completed it, an abandoned one stopped it, and a message to either is refused
      // (`plan/goalConversation.ts` answers `goal_not_active`). An active goal's conversation
      // did not end — a restart let it go, or cut its turn short — so it has no outcome,
      // and a message carries it on.
      outcome: live
        ? null
        : endedHere
          ? "stopped"
          : goal.goalStatus === "completed_met" ||
              goal.goalStatus === "completed_not_met"
            ? "completed"
            : goal.goalStatus === "ended"
              ? "stopped"
              : null,
      resumable:
        !live &&
        !endedHere &&
        (goal.goalStatus === undefined ||
          goal.goalStatus === "running" ||
          goal.goalStatus === "paused"),
    };
  });

  const importers = sources.importers.map((session): AgentSessionRow => {
    const doing = newest(
      (session.importIds ?? [session.latestImportId]).map((importId) =>
        activity({ _tag: "import", importId }),
      ),
    );
    // Three readings, and `ended` is only the one that is final. An operator's end is the one
    // end that refuses every write and is never reopened (`0027`); a shutdown, a refused
    // prompt or a failed open recorded that *a* period closed, and a message to the session
    // opens a fresh one. So those read `dormant` — this server does not hold it — with the
    // recorded reason beside it, never `ended`. A held session beats a stored ending: the
    // ending is for the session's *latest* authority period and a held one means a newer is open.
    const state = session.held
      ? "live"
      : session.endedReason === "operator"
        ? "ended"
        : "dormant";
    const wrote = session.entriesIn + session.entriesOut + session.assets > 0;
    const failed =
      session.endedReason !== null &&
      ENDED_IMPORTER_FAILURES.has(session.endedReason);
    // Only an operator's end ended it; a refused prompt or a failed open failed it. One a
    // shutdown let go, or that recorded no reason, did not end at all: no outcome, whether
    // or not it wrote anything — the tally says that.
    const outcome: AgentSessionOutcome | null =
      state === "live"
        ? null
        : failed
          ? "failed"
          : session.endedReason === "operator"
            ? wrote
              ? "stopped"
              : "empty"
            : null;
    return {
      definition: definitionLabel(session.agentId ?? IMPORTER_DEFINITION_ID),
      kind: "importer",
      fullAccess: fullAccess("importer", session.harnessInstanceId),
      key: `importer:${session.latestImportId}`,
      sessionId: session.harnessSessionId,
      subject: "Scope import",
      subjectId: session.latestImportId,
      harnessInstanceId: session.harnessInstanceId,
      model: session.model,
      startedAt: session.openedAt,
      state,
      detail: session.held ? null : session.endedReason,
      tally: {
        entriesIn: session.entriesIn,
        entriesOut: session.entriesOut,
        assets: session.assets,
      },
      surface: { section: "assets", place: "Auto-load", gone: false },
      lastActivityAt: Math.max(
        session.endedAt ?? session.openedAt,
        doing?.at ?? 0,
      ),
      activity: doing,
      // The newest run's question; an older run's request went with its session.
      waiting: session.held
        ? (waitingOn({ _tag: "import", importId: session.latestImportId }) ??
          null)
        : null,
      outcome,
      // Only an operator's end is final; anything else not held is carried on by the next
      // message — unless the send would refuse it: an agent this server no longer defines,
      // or a harness instance it no longer runs (`importerReopenFor`).
      resumable:
        state === "dormant" &&
        session.agentDefined !== false &&
        (session.harnessInstanceId === null ||
          instanceRun(session.harnessInstanceId)),
    };
  });

  const workers = sources.workers.sessions.map((attempt): AgentSessionRow => {
    const doing = newest([
      activity({ _tag: "attempt", attemptId: attempt.attemptId }),
    ]);
    const live = attempt.status === "running";
    return {
      definition: definitionLabel(WORKER_DEFINITION_ID),
      kind: "worker",
      fullAccess: fullAccess("worker", attempt.harnessInstanceId),
      key: `worker:${attempt.attemptId}`,
      sessionId: attempt.harnessSessionId,
      subject: attempt.question,
      subjectId: attempt.attemptId,
      // Its surface (A7: every session opens there): the goal's Intents tab, the intent
      // open and the attempt in view. A goal no longer in the file leaves the attempt alone.
      ...(attempt.goalId !== undefined &&
      attempt.intentId !== undefined &&
      attempt.goalPresent !== false
        ? { goalId: attempt.goalId, intentId: attempt.intentId }
        : {}),
      harnessInstanceId: attempt.harnessInstanceId,
      model:
        chosenModel(
          attempt.harnessInstanceId,
          attempt.provenance,
          attempt.model,
        ) ?? attempt.model,
      startedAt: attempt.startedAt,
      // `running` is the only status that still has authority; `uncertain` is terminal for
      // authority too (see `AttemptExecutionStatus`), so it is `ended` with the word beside it.
      state: live ? "live" : "ended",
      detail: attempt.status,
      tally: null,
      // Its goal's Intents tab, struck through when the goal is gone (bug-forge 7). The crumb
      // names the goal, as a planner stage row's does (fix 1, L2): two goals' workers must
      // not read as one place. "Intents" only when no title is known (a gone goal).
      surface:
        attempt.goalId === undefined
          ? { section: "workers", place: "Attempt", gone: false }
          : {
              section: "goals",
              place:
                attempt.goalName === undefined ||
                attempt.goalName === null ||
                attempt.goalName === ""
                  ? "Intents"
                  : attempt.goalName,
              gone: attempt.goalPresent === false,
            },
      lastActivityAt: Math.max(
        attempt.endedAt ?? attempt.startedAt,
        doing?.at ?? 0,
      ),
      activity: doing,
      waiting: null,
      outcome: live ? null : attemptOutcome(attempt.status),
      // An attempt is prompted once; a failed one is replaced, never carried on.
      resumable: false,
    };
  });

  const planners = (sources.planners ?? []).map((lineage): AgentSessionRow => {
    const round = lineage.round;
    const doing =
      round === null
        ? null
        : newest([activity({ _tag: "round", roundId: round.roundId })]);
    const live = round?.status === "running";
    return {
      definition: definitionLabel(MAIN_AGENT_DEFINITION_ID),
      kind: "planner",
      // The lineage is the main agent's session; a challenger stage is not listed.
      fullAccess: fullAccess("main", round?.harnessInstanceId ?? null),
      key: `planner:${lineage.goalId}`,
      sessionId: lineage.harnessSessionId,
      subject: lineage.goalName,
      subjectId: lineage.goalId,
      harnessInstanceId: round?.harnessInstanceId ?? null,
      model:
        round === null
          ? null
          : chosenModel(round.harnessInstanceId, round.provenance, round.model),
      startedAt: lineage.createdAt,
      // The lineage is resumed by the goal's next round, so between rounds it is not running
      // and nothing ended it for good: dormant, with the last round's status beside it — its
      // disposition only when it settled: an uncertain or interrupted round's plan is not
      // what it ended on.
      state: live ? "live" : "dormant",
      detail:
        round === null
          ? null
          : round.status === "settled"
            ? (round.disposition?.replaceAll("_", " ") ?? round.status)
            : round.status,
      tally: null,
      surface: { section: "goals", place: "Plan", gone: false },
      lastActivityAt: Math.max(
        round?.endedAt ?? round?.startedAt ?? lineage.createdAt,
        doing?.at ?? 0,
      ),
      activity: doing,
      // V2(chat): a planner waiting for its plan to be approved is A7-Q's to report; no
      // round status says so today, so the planner is never in Needs you yet.
      waiting: null,
      outcome: live
        ? null
        : round === null
          ? "empty"
          : attemptOutcome(round.status),
      resumable: false,
    };
  });

  /*
   * Each round's stage sessions (slice 6c §7, goal port D1): a round's main agent, each
   * challenger, its butler (surface tree ST3b-1) and its fallback main agent run in fresh sessions of their own, so each is a row — its round and role as
   * its name, its goal as the place it lives, and its "full access" mark from what it ran
   * with (`ROLE_PERMISSIONS` at its start: on either harness the main agent is marked, and
   * its challengers and butler are not since Follow-ups H).
   */
  const stages = (sources.stages ?? []).map((stage): AgentSessionRow => {
    const live = stage.status === "running" && stage.roundStatus === "running";
    const doing = live
      ? newest([activity({ _tag: "round", roundId: stage.roundId })])
      : null;
    const role = stageRole(stage.role);
    return {
      definition: definitionLabel(stage.definitionId),
      kind: "planner",
      fullAccess: ranFull(role, {
        instanceId: stage.harnessInstanceId,
        permissions: stage.permissions,
        startedAt: stage.startedAt,
      }),
      key: `stage:${stage.roundId}:${String(stage.stage)}`,
      sessionId: stage.harnessSessionId,
      // The session is the round's stage, and it lives under its goal: the name says which
      // round and role (shown whole: the web never cuts a stage's name, the crumb's goal gives
      // way first — goal port G1, D1 review L2), the crumb names the goal.
      subject: `Round ${String(stage.roundNumber)} · ${stageWords({ stage: stage.stage, kind: stage.role })}`,
      subjectId: stage.goalId,
      roundId: stage.roundId,
      round: stage.roundNumber,
      stageRole: stage.role,
      harnessInstanceId: stage.harnessInstanceId,
      model: chosenModel(
        stage.harnessInstanceId,
        stage.provenance,
        stage.model,
      ),
      startedAt: stage.startedAt,
      state: live ? "live" : "ended",
      detail: stage.status === "done" || live ? null : stage.status,
      tally: null,
      surface: { section: "goals", place: stage.goalName, gone: false },
      lastActivityAt: Math.max(
        stage.endedAt ?? stage.startedAt,
        doing?.at ?? 0,
      ),
      activity: doing,
      waiting: null,
      outcome: live
        ? null
        : stage.status === "done"
          ? "completed"
          : stage.status === "skipped"
            ? "failed"
            : stage.roundStatus === "uncertain"
              ? "unknown"
              : "stopped",
      resumable: false,
    };
  });

  /*
   * Each run of the triager (findings loop F4, A7 E9): a session of its own, named for what
   * it checked. Live only while this process runs it; its outcome is its verdict — a run
   * that gave none failed, or was stopped with its worker. It never waits on the operator:
   * the intent it left pending does.
   */
  const checks = (sources.checks ?? []).map((check): AgentSessionRow => {
    const { run } = check;
    const live =
      run.endedAt === null && (sources.checking?.(run.triageId) ?? false);
    return {
      definition: definitionLabel(run.definitionId ?? TRIAGER_DEFINITION_ID),
      kind: "triager",
      // What its run recorded (F4 review 2, N2; Follow-ups L): a Pi check keeps its mark
      // after its instance is removed from the instances file, and one from before
      // Follow-ups H keeps the full access it ran with.
      fullAccess: ranFull("triager", run),
      key: `triage:${run.runId}`,
      sessionId: run.harnessSessionId ?? "",
      // A result is named as the result, never by the observation it rests on (L1).
      subject: `Triage · ${triageClaimName({ ...check, triageId: run.triageId })}`,
      subjectId: run.runId,
      ...(check.goalId === null ? {} : { goalId: check.goalId }),
      intentId: check.intentId,
      harnessInstanceId: run.instanceId,
      model: run.model,
      startedAt: run.startedAt,
      state: live ? "live" : "ended",
      detail: live
        ? null
        : (run.verdict ??
          (run.cause === "timed_out" ? "timed out" : "no verdict")),
      tally: null,
      surface: {
        section: "goals",
        place: check.goalName ?? "a goal that is gone",
        gone: check.goalName === null || check.goalName === undefined,
      },
      lastActivityAt: run.endedAt ?? run.startedAt,
      activity: null,
      waiting: null,
      outcome: live
        ? null
        : run.verdict !== null
          ? "completed"
          : run.cause === "timed_out"
            ? "stopped"
            : "failed",
      resumable: false,
      check: {
        runId: run.runId,
        triageId: run.triageId,
        attemptId: check.attemptId,
        observationId: check.observationId,
        ...(check.subject === "result" ? { subject: "result" as const } : {}),
        verdict: run.verdict,
        cause: run.cause,
        dismissal: run.verdict === "dismissed" ? check.dismissal : null,
        run: run.number,
        runs: check.runs,
        claimPending: check.pending,
        ...(check.unchecked === true ? { unchecked: true as const } : {}),
      },
    };
  });

  /*
   * Each run on a report (findings loop F6b-2, A7 E9): a triage run is the triager's row, a
   * review run the report reviewer's. Live only while this process checks the report; its
   * outcome is its verdict — a run that gave none failed, or the server stopped it.
   */
  const reportChecks = (sources.reportChecks ?? []).map(
    (check): AgentSessionRow => {
      const { run } = check;
      const live =
        run.endedAt === null &&
        (sources.reportChecking?.(run.reportId) ?? false);
      const role: PromptRole =
        run.stage === "review" ? "report_reviewer" : "triager";
      return {
        definition: definitionLabel(
          run.definitionId ??
            (run.stage === "review"
              ? REPORT_REVIEWER_DEFINITION_ID
              : TRIAGER_DEFINITION_ID),
        ),
        kind: run.stage === "review" ? "report_reviewer" : "triager",
        fullAccess: ranFull(role, run),
        key: `report-run:${run.runId}`,
        sessionId: run.harnessSessionId ?? "",
        subject: `${run.stage === "review" ? "Report review" : "Triage"} · ${run.reportId}`,
        subjectId: run.runId,
        goalId: check.goalId,
        intentId: check.intentId,
        harnessInstanceId: run.instanceId,
        model: run.model,
        startedAt: run.startedAt,
        state: live ? "live" : "ended",
        detail: live
          ? null
          : (run.verdict?.replace("_", " ") ??
            (run.endedAt === null ? "stopped" : "no verdict")),
        tally: null,
        surface: {
          section: "goals",
          place: check.goalName ?? "a goal that is gone",
          gone: check.goalName === null || check.goalName === undefined,
        },
        lastActivityAt: run.endedAt ?? run.startedAt,
        activity: null,
        waiting: null,
        outcome: live
          ? null
          : run.verdict !== null
            ? "completed"
            : run.endedAt === null
              ? "stopped"
              : "failed",
        resumable: false,
        reportCheck: {
          runId: run.runId,
          reportId: run.reportId,
          stage: run.stage,
          attemptId: check.attemptId,
          verdict: run.verdict,
          reason: run.reason,
          reportState: check.reportState,
          ...(check.unchecked === true ? { unchecked: true as const } : {}),
          findingId: check.findingId,
          // Only the run that sent it back carries which return or dismissal it was.
          count:
            run.verdict === "returned" || run.verdict === "dismissed"
              ? check.count
              : null,
          run: run.number,
          runs: check.runs,
        },
      };
    },
  );

  return {
    rows: [
      ...goals,
      ...importers,
      ...workers,
      ...planners,
      ...stages,
      ...checks,
      ...reportChecks,
    ],
    workersOmitted: Math.max(
      0,
      sources.workers.total - sources.workers.sessions.length,
    ),
  };
};

/**
 * How a worker attempt's or a planner round's final status reads as an outcome. `uncertain`
 * is nobody knowing how it ended, which is not a failure: `unknown`.
 */
export const attemptOutcome = (status: string): AgentSessionOutcome =>
  status === "succeeded" || status === "settled"
    ? "completed"
    : status === "interrupted"
      ? "stopped"
      : status === "uncertain"
        ? "unknown"
        : "failed";

/* ── Grouping and paging ──────────────────────────────────────────────────── */

/** What one read asks for, decoded: the route fills the defaults. */
export interface AgentSessionsPageQuery {
  readonly tab: AgentSessionsTab;
  readonly needsYou: boolean;
  readonly agent: AgentSessionKind | undefined;
  readonly q: string;
  readonly page: number;
  readonly pageSize: number;
  readonly timeZone: string;
  /** The Hide checks toggle turned off: check sessions are listed among the rest. */
  readonly showChecks?: boolean | undefined;
}

/** The order Active's groups are drawn in (A7 E1): what each needs from the operator. */
const ACTIVE_GROUPS = ["needs_you", "running", "idle"] as const;

/**
 * Which Active group a live row is in. Waiting beats everything; then a turn in flight; a
 * worker attempt or a planner round is one prompt, so a live one with nothing narrated yet
 * is running, while a conversation held between turns is idle.
 */
export const activeGroup = (
  row: AgentSessionRow,
): (typeof ACTIVE_GROUPS)[number] => {
  if (row.waiting !== null) return "needs_you";
  if (row.activity !== null) return row.activity.running ? "running" : "idle";
  return row.kind === "worker" || row.kind === "planner" ? "running" : "idle";
};

/**
 * The calendar day a time falls on in a time zone, as `YYYY-MM-DD`. An unknown zone is
 * read as UTC rather than refused: the grouping is a convenience, the rows are the answer.
 */
export const dayIn = (at: number, timeZone: string): string =>
  dayFormatter(timeZone)(at);

/**
 * {@link dayIn} for one zone, built once: an `Intl.DateTimeFormat` costs tens of
 * microseconds to construct and almost nothing to use, so a read builds one and formats
 * every row's day with it (A7 U8b review: one per row was 75 ms of a 2,000-row read).
 */
export const dayFormatter = (timeZone: string): ((at: number) => string) => {
  const make = (zone: string) =>
    new Intl.DateTimeFormat("en-CA", {
      timeZone: zone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    });
  let format: Intl.DateTimeFormat;
  try {
    format = make(timeZone);
  } catch {
    format = make("UTC");
  }
  return (at) => format.format(at);
};

const matchesText = (row: AgentSessionRow, q: string): boolean => {
  if (q === "") return true;
  const needle = q.toLowerCase();
  // V2(chat): an importer session's harness title is read only for the rows a page shows
  // (`titles=1`), so the text filter does not find one by its title — only by where it
  // lives ("Auto-load", "Scope") and its agent. Searching titles means reading every
  // session's from its harness on each keystroke, or storing them, which S9 refused.
  return [
    row.subject,
    AGENT_SESSION_SECTION_LABEL[row.surface.section],
    row.surface.place,
    AGENT_SESSION_AGENT_LABEL[row.kind],
    row.model ?? "",
  ].some((field) => field.toLowerCase().includes(needle));
};

/**
 * One page of the list: the tab's rows, filtered, in display order, cut to the page, each
 * with its group, and every count the page draws.
 *
 * - **Tab counts and the waiting count are unfiltered** (A7 E2), so no filter makes them jump.
 * - The agent and text filters narrow the tab; the **Needs you** toggle narrows it further,
 *   and what it hides is counted by group for the "N more … hidden" line.
 * - Active is grouped Needs you, Running, Idle and answered whole: it is what is running
 *   now, never long. Ended is grouped by the day of its last activity in the browser's
 *   zone, newest first. All is Active's groups, then Ended's days.
 * - A group's count is over the whole filtered tab, so a day that runs onto the next page
 *   keeps its full count there, and the page names it again.
 */
export const pageAgentSessions = (
  union: {
    readonly rows: readonly AgentSessionRow[];
    readonly workersOmitted: number;
  },
  query: AgentSessionsPageQuery,
): Omit<AgentSessionsView, "sessions"> & {
  readonly sessions: readonly (AgentSessionRow & { readonly group: string })[];
} => {
  const all = union.rows;
  const isActive = (row: AgentSessionRow) => row.state === "live";
  const counts = {
    active: all.filter(isActive).length,
    ended: all.filter((row) => !isActive(row)).length,
    all: all.length,
    needsYou: all.filter((row) => row.waiting !== null).length,
  };
  const inTab = all.filter((row) =>
    query.tab === "active"
      ? isActive(row)
      : query.tab === "ended"
        ? !isActive(row)
        : true,
  );
  const filtered = inTab.filter(
    (row) =>
      (query.agent === undefined || row.kind === query.agent) &&
      matchesText(row, query.q.trim()),
  );
  // Hide checks (findings loop F4, A7 E9): on unless turned off, and never against an
  // agent filter that names a check kind — choosing Triager shows them regardless.
  const hideChecks =
    query.showChecks !== true &&
    (query.agent === undefined || !isCheckSession(query.agent));
  const narrowed = hideChecks
    ? filtered.filter((row) => !isCheckSession(row.kind))
    : filtered;
  const hiddenChecks = filtered.length - narrowed.length;
  const day = dayFormatter(query.timeZone);
  const grouped = narrowed.map((row) => ({
    ...row,
    group: isActive(row) ? activeGroup(row) : `day:${day(row.lastActivityAt)}`,
  }));
  const shown = query.needsYou
    ? grouped.filter((row) => row.waiting !== null)
    : grouped;
  const hiddenRows = query.needsYou
    ? grouped.filter((row) => row.waiting === null)
    : [];
  const hidden = {
    running: hiddenRows.filter((row) => row.group === "running").length,
    idle: hiddenRows.filter((row) => row.group === "idle").length,
    ended: hiddenRows.filter((row) => row.group.startsWith("day:")).length,
    ...(hiddenChecks === 0 ? {} : { checks: hiddenChecks }),
  };
  const rank = (group: string): number => {
    const at = ACTIVE_GROUPS.indexOf(group as (typeof ACTIVE_GROUPS)[number]);
    return at === -1 ? ACTIVE_GROUPS.length : at;
  };
  const ordered = [...shown].sort(
    (a, b) =>
      rank(a.group) - rank(b.group) ||
      b.lastActivityAt - a.lastActivityAt ||
      b.startedAt - a.startedAt ||
      (a.key < b.key ? -1 : a.key > b.key ? 1 : 0),
  );
  const total = ordered.length;
  // Active is answered in one piece; Ended and All are paged.
  const pageSize = query.tab === "active" ? Math.max(total, 1) : query.pageSize;
  const pages = Math.max(1, Math.ceil(total / pageSize));
  const page =
    query.tab === "active"
      ? 1
      : Math.min(pages, Math.max(1, Math.floor(query.page)));
  const sessions = ordered.slice((page - 1) * pageSize, page * pageSize);
  const full = new Map<string, number>();
  for (const row of ordered)
    full.set(row.group, (full.get(row.group) ?? 0) + 1);
  const groups: AgentSessionGroup[] = [];
  for (const row of sessions) {
    if (groups.at(-1)?.key !== row.group) {
      groups.push({ key: row.group, count: full.get(row.group) ?? 0 });
    }
  }
  return {
    sessions,
    groups,
    counts,
    total,
    page,
    pageSize: query.tab === "active" ? query.pageSize : pageSize,
    hidden,
    workersOmitted: union.workersOmitted,
  };
};
