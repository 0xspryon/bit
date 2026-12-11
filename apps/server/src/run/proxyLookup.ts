/**
 * A triager that never looked for the proxy's tools may not say they are gone (Follow-ups F, A).
 *
 * Claude Code lists MCP tools such as the proxy's by name only, behind its tool search, until
 * they are searched for. Seen live (ST5b F1): a Haiku report triager answered
 * `couldnt_check` / `proxy_unreachable` after 9 s — "the caido read tools are not loaded in
 * this session" — having called nothing but `submit_verdict`. Its report then waited for the
 * operator on `review_failed` and the worker stayed parked.
 *
 * So the first such verdict from a session that made **no tool call but bit's own** is
 * refused, once, with a line telling it to look its proxy tools up first. What counts as
 * looking is any other call — a tool search, a proxy read, anything — read from the
 * session's own messages ({@link AgentHarness.messages}), which is the one view of the
 * session both triage services already hold while its verdict call is in flight. The guard
 * is harness-neutral: a Pi triager whose proxy tools are listed outright passes it as soon
 * as it has read one request.
 *
 * **Once, not always.** A triager whose harness has no tool search and no proxy tool has
 * nothing to call; refused every time, its turn would end with no verdict and the claim
 * would read "triager failed" instead of the true "proxy unreachable". The second such
 * verdict of a run is taken. A messages read that fails or is slow never blocks a verdict:
 * the guard is a nudge, not a gate, and bit's own record of the call is the verdict itself.
 */
import { Deferred, Duration, Effect, Option } from "effect";

import type { HarnessFailure, MessageEntry } from "../harness/agentHarness";

/** How long a verdict call waits for the session's messages before it is taken unread. */
const MESSAGES_READ_TIMEOUT = Duration.seconds(3);

/** The one line a refused triager reads, as `submit_verdict`'s refusal detail. */
export const PROXY_NOT_LOOKED_UP =
  "you have made no call to the proxy's tools in this session, so no verdict was taken. If they are not in your tool list, look them up with your tool search, if you have one, then read the cited requests; answer couldnt_check with cause proxy_unreachable only if they are still missing or fail";

/** bit's own tool on a triager's endpoint: a call to it is not a look at the proxy. */
const OWN_TOOL = "submit_verdict";

/**
 * Whether a session's messages hold a tool call other than bit's own. A call the harness did
 * not name counts: it was a call, and refusing on a missing name would be the guard's error.
 */
export const madeOtherToolCall = (messages: readonly MessageEntry[]): boolean =>
  messages.some((entry) =>
    entry.parts.some(
      (part) =>
        part._tag === "toolCall" &&
        (part.tool === undefined || !part.tool.endsWith(OWN_TOOL)),
    ),
  );

interface Watched {
  readonly read: Effect.Effect<readonly MessageEntry[], HarnessFailure>;
  /** Done once the run's verdict is taken: a later call is answered with it, not refused. */
  readonly given: Deferred.Deferred<void>;
  refused: boolean;
}

/** The guard of one triage service: its open runs, by run id. */
export interface ProxyLookups {
  /** A run's session is open: its messages can be read until {@link forget}. */
  readonly watch: (
    runId: string,
    read: Effect.Effect<readonly MessageEntry[], HarnessFailure>,
    given: Deferred.Deferred<void>,
  ) => Effect.Effect<void>;
  readonly forget: (runId: string) => Effect.Effect<void>;
  /**
   * Whether this run's `proxy_unreachable` is to be refused now: its first, from a session
   * that made no call but bit's own, before any verdict of the run was taken.
   */
  readonly refuse: (runId: string) => Effect.Effect<boolean>;
}

export const makeProxyLookups = (): ProxyLookups => {
  const runs = new Map<string, Watched>();
  return {
    watch: (runId, read, given) =>
      Effect.sync(() => {
        runs.set(runId, { read, given, refused: false });
      }),
    forget: (runId) =>
      Effect.sync(() => {
        runs.delete(runId);
      }),
    refuse: (runId) =>
      Effect.gen(function* () {
        const run = runs.get(runId);
        if (run === undefined || run.refused) return false;
        if (yield* Deferred.isDone(run.given)) return false;
        const messages = yield* run.read.pipe(
          Effect.timeoutOption(MESSAGES_READ_TIMEOUT),
          Effect.orElseSucceed(() => Option.none()),
        );
        if (Option.isNone(messages) || madeOtherToolCall(messages.value))
          return false;
        run.refused = true;
        return true;
      }),
  };
};
