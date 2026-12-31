/**
 * Every live session's task, its revision, and the gate on its bit write tools (goal port
 * slice F).
 *
 * A session whose task bit holds — a worker, a challenger stage, a round's main agent, a
 * goal-agent session — is registered here before its first prompt is sent, with a `read`
 * that builds its task from bit's state now. `bit_read_task` answers that task and a
 * **revision**: a number that moves when the task changes in a way that matters to the
 * session, decided by the task's **fingerprint** — the part of it the session's work depends
 * on, which the caller defines (`TaskContent.fingerprint`).
 *
 * **The gate.** A gated tool runs only when the session has read the current revision. Every
 * gated call re-reads the task, so a change is seen the moment it matters — at the session's
 * next write — and refused with a sentence that names the revision to read.
 * **A session's own writes do not close its gate**: a gated write that ran on an open gate
 * takes the fingerprint after it as read, so a main agent adding intents is not told its own
 * graph changed. (A change by someone else landing inside that same write is taken with it —
 * the one window this leaves open, and the next change reopens the question.)
 *
 * **"Revision N is out" never starts a turn of its own** (slice F fix 1, F review M1). It
 * used to be queued into the session as soon as a watcher saw the change; a session in the
 * middle of a turn met the gate's refusal first, re-read, finished — and then took the stale
 * queued notice as one more turn, so its last reply became a no-op line. Now:
 *
 * - a session **mid-turn** is told nothing: the gate refuses its next write and names the
 *   revision, which is what actually informs it;
 * - a session that has gone **idle** is woken by nothing: a worker or a planner stage that is
 *   idle has finished (its attempt or stage ends with its turn), and an idle goal agent is
 *   waiting for the operator, so bit expects no work of either until something is sent;
 * - the notice goes only **with a message bit is sending that session anyway** — the
 *   operator's next word to a goal agent, bit's own note to it — and only while the session
 *   has not read the revision ({@link SessionTasks.noticeFor}). A revision it already read,
 *   or was already told of, is dropped.
 *
 * **A registration is its own** (goal port B1, F review 2 L1). `register` answers a
 * {@link TaskRegistration} whose `release` removes that registration and no other: a goal
 * session reopened under the same id while its old session was still closing registers
 * afresh, and the old close's release then finds a newer registration under the key and
 * leaves it — the reopened agent's writes stay gated.
 *
 * **Revisions keep rising per key** (B1, F review 2 nit): a key registered again — a goal
 * session reopened — starts one past the last revision its earlier registration reached, so
 * an agent's transcript never holds two different "revision 1"s.
 *
 * Memory only, as credentials are: a restart mints new credentials, registers again, and
 * every gate starts closed — the resume note tells the agent to read its task.
 */
import { createHash } from "node:crypto";

import { taskRevisionMessage, taskUnreadRefusal } from "@bit/prompts";
import { Context, Effect, Layer } from "effect";

import type { CallerContext } from "../persistence/store";

/**
 * The most characters a tool's answer reaches a Claude Code agent whole (ST3c, item 9):
 * past it the CLI writes the answer to a file and hands the model a 2,000-character preview
 * (`R0`, CLI 0.3.310). `briefing/goalBriefing.ts`' `TASK_BRIEFING_MAX_CHARS` keeps a
 * planner's task under it; this is what the log measures against.
 */
export const CLAUDE_CODE_INLINE_MAX_CHARS = 50_000;

/**
 * Every task read, logged with its size (ST3c, item 9), so a round planned from a preview
 * can be told from one planned from the task: over {@link CLAUDE_CODE_INLINE_MAX_CHARS} it
 * is a warning. The size is of the answer's JSON, which is what the agent's harness gets.
 */
const logTaskSize = (
  session: TaskSession,
  answer: { readonly revision: number; readonly task: unknown },
): Effect.Effect<void> => {
  const chars = JSON.stringify(answer).length;
  const fields = {
    key: session.key,
    role: session.role,
    revision: answer.revision,
    chars,
  };
  return chars > CLAUDE_CODE_INLINE_MAX_CHARS
    ? Effect.logWarning(
        "a session read a task over Claude Code's inline limit: on Claude Code it reaches the agent as a 2,000-character preview",
        { ...fields, limit: CLAUDE_CODE_INLINE_MAX_CHARS },
      )
    : Effect.logInfo("a session read its task", fields);
};

/** What a task read answers, before bit adds the revision. */
export interface TaskContent {
  /** The task as the agent reads it (JSON). */
  readonly task: Readonly<Record<string, unknown>>;
  /** The part of it whose change makes a new revision. */
  readonly fingerprint: string;
}

/** One session, as its opener registers it. */
export interface TaskSession {
  /** {@link taskKey} of its credential's caller. */
  readonly key: string;
  readonly role:
    "worker" | "challenger" | "main" | "fallback" | "goal" | "butler";
  readonly read: Effect.Effect<TaskContent, unknown>;
}

interface State {
  readonly session: TaskSession;
  revision: number;
  /** The fingerprint of {@link revision}; `undefined` before the first read. */
  fingerprint: string | undefined;
  /** The revision the session last read; `undefined` before it read any. */
  readRevision: number | undefined;
  /** The last revision a message bit sent it carried the notice of; `undefined`, none. */
  toldRevision: number | undefined;
}

/** One registration, as {@link SessionTasks.register} answers it. */
export interface TaskRegistration {
  /** Removes this registration — never a newer one under the same key. */
  readonly release: Effect.Effect<void>;
}

/**
 * The "revision N is out" notice for one message, as {@link SessionTasks.noticeFor} answers
 * it: the text to carry, and `told`, which the caller runs once the harness accepted the
 * message (F review 2 L2) — a message refused leaves the revision untold, so the next one
 * carries it.
 */
export interface TaskNotice {
  readonly text: string;
  readonly told: Effect.Effect<void>;
}

/** The registry's key for a caller: one per session. */
export const taskKey = (caller: CallerContext): string => {
  switch (caller._tag) {
    case "attempt":
      return `attempt:${caller.attemptId}`;
    case "round":
      return `${caller.fallback === true ? "fallback" : "round"}:${caller.roundId}`;
    case "challenger":
      return `challenger:${caller.roundId}:${String(caller.stage)}`;
    // One butler per round (surface tree ST3b-1).
    case "butler":
      return `butler:${caller.roundId}`;
    // An evaluator has no task (round fallback1): its key names its run and nothing reads it.
    case "evaluator":
      return `evaluator:${caller.roundId}:${String(caller.judges)}`;
    case "worker_evaluator":
      return `worker_evaluator:${caller.runId}`;
    case "goal":
      return `goal:${caller.goalSessionId}`;
    case "importer":
      return `importer:${caller.callerScope}`;
    // A triager has no task (findings loop F4): its key names its run and nothing reads it.
    case "triager":
      return `triager:${caller.runId}`;
    // Nor has a report reviewer (findings loop F6b-1).
    case "reviewer":
      return `reviewer:${caller.runId}`;
  }
};

/** A stable fingerprint of any JSON value. */
export const fingerprintOf = (value: unknown): string =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex");

/** Why a task cannot be read: the session is not registered, or bit's state could not be. */
export interface TaskUnavailable {
  readonly _tag: "TaskUnavailable";
  readonly detail: string;
}

export class SessionTasks extends Context.Service<
  SessionTasks,
  {
    /**
     * Registers a session, its gate closed. A second register under one key replaces it, and
     * starts one revision past the first's last (this module's header).
     */
    readonly register: (
      session: TaskSession,
    ) => Effect.Effect<TaskRegistration>;
    /** `bit_read_task`: the task now, with its revision; the session's gate opens on it. */
    readonly read: (
      key: string,
    ) => Effect.Effect<
      { readonly revision: number; readonly task: TaskContent["task"] },
      TaskUnavailable
    >;
    /**
     * Runs a gated write: refused (with the agent's sentence) unless the session has read the
     * current revision. A key nobody registered is not gated — a session opened before this
     * registry existed, or by a test that does not use it.
     */
    readonly gated: <A, E, R>(
      key: string,
      write: Effect.Effect<A, E, R>,
    ) => Effect.Effect<
      | { readonly _tag: "ran"; readonly value: A }
      | { readonly _tag: "refused"; readonly detail: string },
      E,
      R
    >;
    /**
     * The "revision N is out" notice for a message bit is about to send this session, or
     * `undefined` when there is none to carry (this module's header): the session has read
     * an earlier revision, not the current one, and no message bit sent it since the change
     * carried the notice. Re-reads the task first, so a change not yet seen counts. The
     * caller puts the text in the message it sends and runs `told` once the harness accepted
     * it; until then the revision stays untold.
     */
    readonly noticeFor: (key: string) => Effect.Effect<TaskNotice | undefined>;
  }
>()("bit/agent/SessionTasks") {
  /** The registry. */
  static readonly layer = Layer.sync(SessionTasks, () => {
    const states = new Map<string, State>();
    /** The last revision each key reached, across its registrations (the header's nit). */
    const reached = new Map<string, number>();

    const contentOf = (state: State) =>
      Effect.mapError(state.session.read, (cause): TaskUnavailable => ({
        _tag: "TaskUnavailable",
        detail: `bit could not read this session's task: ${cause instanceof Error ? cause.message : String((cause as { message?: unknown }).message ?? cause)}`,
      }));

    /** Takes in a fingerprint: a new one is the next revision. */
    const observe = (state: State, fingerprint: string): boolean => {
      if (state.fingerprint === undefined) {
        state.fingerprint = fingerprint;
        return false;
      }
      if (state.fingerprint === fingerprint) return false;
      state.fingerprint = fingerprint;
      state.revision += 1;
      reached.set(state.session.key, state.revision);
      return true;
    };

    const read = (key: string) =>
      Effect.gen(function* () {
        const state = states.get(key);
        if (state === undefined)
          return yield* Effect.fail<TaskUnavailable>({
            _tag: "TaskUnavailable",
            detail:
              "bit holds no task for this session: it has ended, or it was opened before tasks were held",
          });
        const content = yield* contentOf(state);
        observe(state, content.fingerprint);
        state.readRevision = state.revision;
        const answer = { revision: state.revision, task: content.task };
        yield* logTaskSize(state.session, answer);
        return answer;
      });

    const gated = <A, E, R>(key: string, write: Effect.Effect<A, E, R>) =>
      Effect.gen(function* () {
        const state = states.get(key);
        if (state === undefined)
          return { _tag: "ran" as const, value: yield* write };
        const before = yield* Effect.result(contentOf(state));
        if (before._tag === "Success")
          observe(state, before.success.fingerprint);
        if (state.readRevision !== state.revision)
          return {
            _tag: "refused" as const,
            detail: taskUnreadRefusal(state.revision),
          };
        const value = yield* write;
        // Its own write: the task after it is what it has read (this module's header).
        const after = yield* Effect.result(contentOf(state));
        if (after._tag === "Success" && state.readRevision === state.revision) {
          state.fingerprint = after.success.fingerprint;
        }
        return { _tag: "ran" as const, value };
      });

    const noticeFor = (key: string) =>
      Effect.gen(function* () {
        const state = states.get(key);
        if (state === undefined) return undefined;
        const content = yield* Effect.result(contentOf(state));
        if (states.get(key) !== state) return undefined;
        if (content._tag === "Success")
          observe(state, content.success.fingerprint);
        if (
          state.readRevision === undefined ||
          state.readRevision >= state.revision ||
          state.toldRevision === state.revision
        )
          return undefined;
        const revision = state.revision;
        yield* Effect.logInfo(
          "a session's task has a new revision it has not read; the message bit is sending it carries the notice",
          { key, revision },
        );
        return {
          text: taskRevisionMessage(revision),
          // Told once accepted, and never backwards: a later revision told meanwhile stays.
          told: Effect.sync(() => {
            if ((state.toldRevision ?? 0) < revision)
              state.toldRevision = revision;
          }),
        };
      });

    return SessionTasks.of({
      register: (session) =>
        Effect.sync((): TaskRegistration => {
          const revision = (reached.get(session.key) ?? 0) + 1;
          reached.set(session.key, revision);
          const state: State = {
            session,
            revision,
            fingerprint: undefined,
            readRevision: undefined,
            toldRevision: undefined,
          };
          states.set(session.key, state);
          return {
            release: Effect.sync(() => {
              if (states.get(session.key) !== state) return;
              states.delete(session.key);
              // Only a goal session is opened again under its key (a reopened goal chat); an
              // attempt, a round and a challenger stage are one session each, so their last
              // revision is dropped with them rather than kept for the process's life (goal
              // port W1, B1 review nit).
              if (session.role !== "goal") reached.delete(session.key);
            }),
          };
        }),
      read,
      gated,
      noticeFor,
    });
  });

  /** No sessions: every key is ungated and has no task. For tests and servers without one. */
  static readonly none = Layer.succeed(
    SessionTasks,
    SessionTasks.of({
      register: () => Effect.succeed({ release: Effect.void }),
      read: () =>
        Effect.fail({
          _tag: "TaskUnavailable",
          detail: "this server holds no tasks",
        }),
      gated: (_key, write) =>
        Effect.map(write, (value) => ({ _tag: "ran" as const, value })),
      noticeFor: () => Effect.succeed(undefined),
    }),
  );
}
