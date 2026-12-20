/**
 * Harness failures, said so the error reporter can tell them from bit's own bugs (release
 * design §6, error-reporting plan Task 3).
 *
 * A harness process that dies, a process that will not die, and a turn the harness itself
 * ended in failure — a provider error, retries exhausted — are logged at Error with a
 * {@link HarnessFailed} as their cause and annotated `source: harness` and the instance's
 * id, so they can be filtered apart in Rustrak.
 *
 * **Logged with the loggers the harness was built under.** A process's `exit` callback and
 * the narration pump's offer run outside any Effect context, and an `Effect.runPromise`
 * there logs through Effect's default console logger alone — never reaching the reporter.
 * {@link detachedRunner} captures the loggers once, when the harness layer is built, and
 * every such log is run with them.
 */
import { Data, Effect, Logger } from "effect";

import type { HarnessNarration } from "./agentHarness";
import { PROCESS_EXIT_ENTRY } from "./processExit";

/** What failed, in the harness. */
export type HarnessFailureKind =
  "process_exited" | "survived_kill" | "turn_failed";

export class HarnessFailed extends Data.TaggedError("HarnessFailed")<{
  readonly kind: HarnessFailureKind;
  readonly message: string;
  readonly sessionId?: string | undefined;
}> {}

/** The annotations every harness failure carries. */
export const harnessAnnotations = (
  instance: string,
): { readonly source: "harness"; readonly instance: string } => ({
  source: "harness",
  instance,
});

/** `effect`'s logs annotated as a harness failure of `instance`. */
export const asHarnessFailure =
  (instance: string) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
    Effect.annotateLogs(effect, harnessAnnotations(instance));

/**
 * A runner for an effect started from outside an Effect context — a process's callback —
 * with the loggers in force where this was yielded. What it returns is the run's promise,
 * as `Effect.runPromise`'s is.
 */
export const detachedRunner: Effect.Effect<
  <A, E>(effect: Effect.Effect<A, E>) => Promise<A>
> = Effect.map(
  Logger.CurrentLoggers,
  (loggers) =>
    <A, E>(effect: Effect.Effect<A, E>) =>
      Effect.runPromise(
        Effect.provideService(effect, Logger.CurrentLoggers, loggers),
      ),
);

/**
 * The Error log for an error the harness narrated — a provider that refused a call, a
 * turn that ran out of turns or broke, a run whose retries were spent — or `undefined` for
 * any other entry. A process exit is narrated as an error too, but its death is logged
 * where the process's exit is seen, once.
 */
export const failedTurnLog = (
  instance: string,
  sessionId: string,
  entry: HarnessNarration,
): Effect.Effect<void> | undefined => {
  if (entry.detail._tag !== "error" || entry.type === PROCESS_EXIT_ENTRY)
    return undefined;
  const said = entry.detail.message;
  return Effect.logError("a harness turn failed", {
    sessionId,
    cause: new HarnessFailed({ kind: "turn_failed", message: said, sessionId }),
  }).pipe(asHarnessFailure(instance));
};
