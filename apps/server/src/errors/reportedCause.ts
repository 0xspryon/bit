/**
 * A cause handed to the error reporter **without being printed** (release design §6).
 *
 * The 5xx line in `http/serverFaults.ts` is one console line by design (bug-forge C2), and
 * passing the cause as a log argument would print Effect's fifty-line pretty form under it.
 * Provided around the log and read by `reporting.ts`'s logger only, so the console logger
 * never sees it.
 *
 * Its own module, free of the Sentry SDK, so the listener's middleware does not load the
 * SDK into every test that builds a listener.
 */
import { Context, type Cause } from "effect";

export const ReportedCause = Context.Reference<
  Cause.Cause<unknown> | undefined
>("bit/errors/ReportedCause", { defaultValue: () => undefined });
