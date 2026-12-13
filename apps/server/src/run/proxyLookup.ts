/**
 * A triager that never looked at the evidence may not give a verdict on it, once (Follow-ups F,
 * A; Follow-ups J, R1-L2).
 *
 * Claude Code lists MCP tools such as the proxy's by name only, behind its tool search, until
 * they are searched for. Seen live (ST5b F1): a Haiku report triager answered
 * `couldnt_check` / `proxy_unreachable` after 9 s — "the caido read tools are not loaded in
 * this session" — having called nothing but `submit_verdict`. Its report then waited for the
 * operator on `review_failed` and the worker stayed parked.
 *
 * So the first such verdict from a session that made **no tool call but bit's own** is
 * refused, once, with a line telling it to look its proxy tools up first. What counts as
 * looking is any other call — a proxy read, anything, and a tool search only where the rule
 * below allows it — read from the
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
 *
 * **Every verdict, not only `proxy_unreachable`** (Follow-ups J, R1-L2). Follow-ups I made
 * an untied session a *dismissal* — "no cited request ties this session to its actor" — and
 * a triager that read nothing can say that as easily as "the tools are gone": a lazy
 * dismissal of valid work, sent back to the worker as if it were a judgement, and after
 * three of them the worker drops a true claim. A `valid` from a session that read nothing
 * is worse still: an unchecked claim recorded as checked, which a report then rests on.
 * And `request_not_found` says the history was read and the ids were not there. So the
 * first verdict of a run, of any kind, from a session that made no call but bit's own is
 * refused once; the rules below are unchanged. A session that did look is asked too — one
 * messages read, at most {@link MESSAGES_READ_TIMEOUT}, on each run's first verdict — and is
 * taken at once.
 *
 * **A tool search is a look only for `proxy_unreachable`** (Follow-ups K, fuj R1-L1). The
 * harness's own tool search — Claude Code's `ToolSearch`, Pi's `tool_search` — lists tools and
 * reads no evidence. Nearly every Claude Code triager calls it first, because the proxy's tools
 * are deferred, so counting it let a triager that searched and then answered `valid` or
 * `dismissed` unread through. For those, and for `request_not_found`, which says the history
 * was read, it no longer counts. For `proxy_unreachable` it still does: a triager that searched
 * and found nothing may say so. Only the harnesses' tool names appear here; bit's code names no
 * proxy tool.
 *
 * The run's one question is marked as asked in the same step that finds it unasked, before
 * anything that can yield — the check of a taken verdict, then the read of its messages —
 * so two verdict calls of one run that arrive together cannot both be refused,
 * even when the scheduler switches fibres between two operations: the second finds the
 * question asked and is taken (Follow-ups F review 1, L1; Follow-ups G review 1, R1-L1). A
 * read that fails or is slow spends that question too; the guard does not ask again.
 */
import type { TriagerCause, TriageVerdict } from "@bit/contracts";
import { Deferred, Duration, Effect, Option } from "effect";

import type { HarnessFailure, MessageEntry } from "../harness/agentHarness";

/** How long a verdict call waits for the session's messages before it is taken unread. */
const MESSAGES_READ_TIMEOUT = Duration.seconds(3);

/** The one line a refused triager reads, as `submit_verdict`'s refusal detail. */
export const PROXY_NOT_LOOKED_UP =
  "you have made no call to the proxy's tools in this session, so no verdict was taken: every verdict rests on the cited requests as the proxy stores them. If the proxy's tools are not in your tool list, look them up with your tool search, if you have one, then read the cited requests and answer again; answer couldnt_check with cause proxy_unreachable only if they are still missing or fail";

/** bit's own tool on a triager's endpoint: a call to it is not a look at the proxy. */
const OWN_TOOL = "submit_verdict";

/** The harnesses' own tool search: Claude Code's `ToolSearch`, Pi's `tool_search`. */
const HARNESS_TOOL_SEARCH: ReadonlySet<string> = new Set([
  "ToolSearch",
  "tool_search",
]);

/** What a verdict call answers, as far as the guard asks. */
export interface VerdictAsked {
  readonly verdict: TriageVerdict;
  readonly cause: TriagerCause | null;
}

/**
 * Whether a tool search counts as having looked, for this verdict: only for
 * `proxy_unreachable`, which a triager that searched and found nothing may give. Every other
 * verdict rests on the cited requests as read.
 */
export const searchCounts = (asked: VerdictAsked): boolean =>
  asked.verdict === "couldnt_check" && asked.cause === "proxy_unreachable";

/**
 * Whether a session's messages hold a tool call other than bit's own — and other than the
 * harness's tool search, unless `search` says it counts. A call the harness did not name
 * counts: it was a call, and refusing on a missing name would be the guard's error.
 */
export const madeOtherToolCall = (
  messages: readonly MessageEntry[],
  search: boolean,
): boolean =>
  messages.some((entry) =>
    entry.parts.some(
      (part) =>
        part._tag === "toolCall" &&
        (part.tool === undefined ||
          (!part.tool.endsWith(OWN_TOOL) &&
            (search || !HARNESS_TOOL_SEARCH.has(part.tool)))),
    ),
  );

interface Watched {
  readonly read: Effect.Effect<readonly MessageEntry[], HarnessFailure>;
  /** Done once the run's verdict is taken: a later call is answered with it, not refused. */
  readonly given: Deferred.Deferred<void>;
  /** The run's one question was asked: a later verdict is never refused. */
  asked: boolean;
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
   * Whether this run's verdict is to be refused now: its first verdict call, of any kind,
   * from a session that made no call but bit's own (and, but for `proxy_unreachable`, its
   * harness's tool search), before any verdict of the run was taken.
   */
  readonly refuse: (
    runId: string,
    asked: VerdictAsked,
  ) => Effect.Effect<boolean>;
}

export const makeProxyLookups = (): ProxyLookups => {
  const runs = new Map<string, Watched>();
  return {
    watch: (runId, read, given) =>
      Effect.sync(() => {
        runs.set(runId, { read, given, asked: false });
      }),
    forget: (runId) =>
      Effect.sync(() => {
        runs.delete(runId);
      }),
    refuse: (runId, asked) =>
      Effect.gen(function* () {
        const run = runs.get(runId);
        if (run === undefined || run.asked) return false;
        // Marked before anything that can yield — the check of a taken verdict, then the
        // read: the scheduler may switch fibres at any operation once a fibre's budget runs
        // out, so a call that arrives meanwhile must already find the question asked.
        run.asked = true;
        if (yield* Deferred.isDone(run.given)) return false;
        const messages = yield* run.read.pipe(
          Effect.timeoutOption(MESSAGES_READ_TIMEOUT),
          Effect.orElseSucceed(() => Option.none()),
        );
        return (
          Option.isSome(messages) &&
          !madeOtherToolCall(messages.value, searchCounts(asked))
        );
      }),
  };
};
