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
import { Cause, Data, Effect, Logger } from "effect";

import { ReportedCause } from "../errors/reportedCause";
import type { HarnessNarration } from "./agentHarness";
import { PROCESS_EXIT_ENTRY } from "./processExit";

/** What failed, in the harness. */
export type HarnessFailureKind =
  "process_exited" | "survived_kill" | "turn_failed" | "models_unlisted";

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

/**
 * The failures that are the harness's own (er): its process or its provider refused the
 * call, or it was not ready. A bit-side failure (the target's store, the role folder, a
 * credential) is reported too where an opener hands it over, but not tagged
 * `source: harness`.
 */
export const HARNESS_SIDE_FAILURES: ReadonlySet<string> = new Set([
  "HarnessTransportError",
  "HarnessDecodeError",
  "HarnessNotReady",
]);

/** Whether `failure` is one of {@link HARNESS_SIDE_FAILURES}. */
export const isHarnessSide = (failure: unknown): boolean =>
  typeof failure === "object" &&
  failure !== null &&
  "_tag" in failure &&
  typeof failure._tag === "string" &&
  HARNESS_SIDE_FAILURES.has(failure._tag);

/**
 * The log that says a session would not open — or would not take its first message — with
 * the refusal handed to the error reporter beside it (er fix 1, M3), as the importer's
 * (a157e5f3): through {@link ReportedCause}, so the console keeps its one line, and
 * annotated with the instance, and `source: harness` when the refusal is the harness's.
 *
 * Every opener of a harness session says its refusal this way: a worker's start, a
 * planner stage, a triage run, a report review run, the goal chat and the importer. An
 * expired or missing key is ordinary use (the z.ai keys last 24 h), and without the cause
 * the reporter, which forwards only logs that carry a failure, never saw it.
 *
 * `failure` is the typed failure, or a whole cause (a worker's start hands its exit's);
 * `undefined` logs the line alone and reports nothing.
 */
export const logRefusedOpen = (
  message: string,
  fields: Readonly<Record<string, unknown>>,
  instance: string,
  failure: { readonly _tag: string } | Cause.Cause<unknown> | undefined,
): Effect.Effect<void> => {
  const log = Effect.logWarning(message, fields);
  if (failure === undefined) return log;
  const cause = Cause.isCause(failure) ? failure : Cause.fail(failure);
  const harnessSide = Cause.isCause(failure)
    ? failure.reasons.some(
        (reason) => Cause.isFailReason(reason) && isHarnessSide(reason.error),
      )
    : isHarnessSide(failure);
  return log.pipe(
    Effect.provideService(ReportedCause, cause),
    Effect.annotateLogs(
      harnessSide ? harnessAnnotations(instance) : { instance },
    ),
  );
};

/**
 * The warning that an instance did not list its models, said **once per run of failures**
 * (er fix 1, L1): the first failure is a Warning, tagged as a harness failure of
 * `instance` and reported; every failure after it, until a listing succeeds, is a Debug
 * line. A broken instance was asked on every model ask — the picker, the settings, a
 * session's start — and sent 35 events in five minutes, each a repeat nothing new caused.
 * What the UI shows does not change: an unread catalogue is unread however often it is
 * said.
 */
export const modelListingWarning = (instance: string) => {
  let failing = false;
  return {
    /** One failed listing: reported if it is the first since the last success. */
    failed: (
      message: string,
      fields: Readonly<Record<string, unknown>>,
    ): Effect.Effect<void> =>
      Effect.suspend(() => {
        if (failing) return Effect.logDebug(message, fields);
        failing = true;
        return Effect.logWarning(message, fields).pipe(
          asHarnessFailure(instance),
        );
      }),
    /** A listing that succeeded: the next failure is news again. */
    listed: Effect.sync(() => {
      failing = false;
    }),
  };
};
