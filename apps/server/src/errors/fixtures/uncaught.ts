/**
 * A process that reports to the recorder whose DSN it is given and then lets a defect
 * escape the Effect runtime, the way a failed boot does in `main.ts`
 * (`reporting.test.ts`). Its one argument says how the defect escapes:
 *
 * - `rejection`: an `Effect.runPromise` nobody awaits, so an unhandled rejection;
 * - `thrown`: a failed `runPromiseExit` thrown from a timer, so an uncaught exception.
 */
import { Cause, Effect, Exit } from "effect";

import { initErrorReporting, reportingLayer } from "../reporting";

const reporter = await initErrorReporting({
  dsn: process.env["RECORDER_DSN"],
  release: "bit@fixture",
  environment: "test",
});

const defect = Effect.die(new Error("a defect nobody caught")).pipe(
  Effect.provide(reportingLayer(reporter)),
);

if (process.argv[2] === "rejection") {
  void Effect.runPromise(defect);
} else {
  const exit = await Effect.runPromiseExit(defect);
  setTimeout(() => {
    if (Exit.isFailure(exit)) throw Cause.squash(exit.cause);
  }, 0);
}
