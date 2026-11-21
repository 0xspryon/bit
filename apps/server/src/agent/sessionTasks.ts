/**
 * Every live session's task, its revision, and the gate on its bit write tools (goal port
 * slice F).
 *
 * A session whose task bit holds — a worker, a challenger stage, a round's main agent, a
 * goal-agent session — is registered here when its credential is minted, with a `read` that
 * builds its task from bit's state now. `bit_read_task` answers that task and a **revision**:
 * a number that moves when the task changes in a way that matters to the session, decided by
 * the task's **fingerprint** — the part of it the session's work depends on, which the
 * caller defines (`TaskContent.fingerprint`).
 *
 * **The gate.** A gated tool runs only when the session has read the current revision. Every
 * gated call re-reads the task, so a change the watcher has not seen yet still closes it.
 * **A session's own writes do not close its gate**: a gated write that ran on an open gate
 * takes the fingerprint after it as read, so a main agent adding intents is not told its own
 * graph changed. (A change by someone else landing inside that same write is taken with it —
 * the one window this leaves open, and the next change reopens the question.)
 *
 * **The watcher.** Every {@link WATCH_EVERY}, each session whose gate is open has its task
 * fingerprinted; one that moved gets the next revision and a short tagged "revision N is
 * out" message through the `deliver` it registered. A session whose gate is already closed
 * is not polled: it has a message waiting, and its next read takes in whatever came since.
 *
 * Memory only, as credentials are: a restart mints new credentials, registers again, and
 * every gate starts closed — the resume note tells the agent to read its task.
 */
import { createHash } from "node:crypto";

import { taskRevisionMessage, taskUnreadRefusal } from "@bit/prompts";
import { Context, Duration, Effect, Layer, Schedule } from "effect";

import type { CallerContext } from "../persistence/store";

/** How often the watcher looks at the open gates. */
export const WATCH_EVERY = Duration.seconds(2);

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
  readonly role: "worker" | "challenger" | "main" | "goal";
  readonly read: Effect.Effect<TaskContent, unknown>;
  /** How a "revision N is out" message reaches it; absent, no message is sent. */
  readonly deliver?:
    ((text: string) => Effect.Effect<void, unknown>) | undefined;
}

interface State {
  readonly session: TaskSession;
  revision: number;
  /** The fingerprint of {@link revision}; `undefined` before the first read. */
  fingerprint: string | undefined;
  /** The revision the session last read; `undefined` before it read any. */
  readRevision: number | undefined;
}

/** The registry's key for a caller: one per session. */
export const taskKey = (caller: CallerContext): string => {
  switch (caller._tag) {
    case "attempt":
      return `attempt:${caller.attemptId}`;
    case "round":
      return `round:${caller.roundId}`;
    case "challenger":
      return `challenger:${caller.roundId}:${String(caller.stage)}`;
    case "goal":
      return `goal:${caller.goalSessionId}`;
    case "importer":
      return `importer:${caller.callerScope}`;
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
    /** Registers a session, its gate closed. A second register under one key replaces it. */
    readonly register: (session: TaskSession) => Effect.Effect<void>;
    readonly unregister: (key: string) => Effect.Effect<void>;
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
    /** The watcher's one pass, exposed for tests. */
    readonly watchOnce: Effect.Effect<void>;
  }
>()("bit/agent/SessionTasks") {
  /** The registry, and its watcher in the layer's scope. */
  static readonly layer = Layer.effect(
    SessionTasks,
    Effect.gen(function* () {
      const states = new Map<string, State>();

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
          return { revision: state.revision, task: content.task };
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
          if (
            after._tag === "Success" &&
            state.readRevision === state.revision
          ) {
            state.fingerprint = after.success.fingerprint;
          }
          return { _tag: "ran" as const, value };
        });

      const watchOnce = Effect.suspend(() =>
        Effect.forEach(
          [...states.values()],
          (state) =>
            state.readRevision !== state.revision ||
            state.session.deliver === undefined
              ? Effect.void
              : Effect.gen(function* () {
                  const content = yield* Effect.result(contentOf(state));
                  if (content._tag === "Failure") return;
                  // Still the registered session, and still open: a read or a close may
                  // have happened while the task was being read.
                  if (states.get(state.session.key) !== state) return;
                  if (state.readRevision !== state.revision) return;
                  if (!observe(state, content.success.fingerprint)) return;
                  yield* Effect.logInfo(
                    "a session's task has a new revision; it is told and its write tools wait for its read",
                    { key: state.session.key, revision: state.revision },
                  );
                  const deliver = state.session.deliver;
                  if (deliver !== undefined)
                    yield* deliver(taskRevisionMessage(state.revision)).pipe(
                      Effect.catchCause((cause) =>
                        Effect.logWarning(
                          "a task's new revision could not be told to its session; its gate stays closed",
                          { key: state.session.key, cause },
                        ),
                      ),
                    );
                }),
          { discard: true },
        ),
      );

      yield* Effect.forkScoped(
        Effect.repeat(
          Effect.suspend(() => watchOnce),
          Schedule.spaced(WATCH_EVERY),
        ),
      );

      return SessionTasks.of({
        register: (session) =>
          Effect.sync(() => {
            states.set(session.key, {
              session,
              revision: 1,
              fingerprint: undefined,
              readRevision: undefined,
            });
          }),
        unregister: (key) =>
          Effect.sync(() => {
            states.delete(key);
          }),
        read,
        gated,
        watchOnce: Effect.suspend(() => watchOnce),
      });
    }),
  );

  /** No sessions: every key is ungated and has no task. For tests and servers without one. */
  static readonly none = Layer.succeed(
    SessionTasks,
    SessionTasks.of({
      register: () => Effect.void,
      unregister: () => Effect.void,
      read: () =>
        Effect.fail({
          _tag: "TaskUnavailable",
          detail: "this server holds no tasks",
        }),
      gated: (_key, write) =>
        Effect.map(write, (value) => ({ _tag: "ran" as const, value })),
      watchOnce: Effect.void,
    }),
  );
}
