/**
 * The placement guide on a worker session's first `record_observation` (placement guide
 * round, operator 2026-12-22).
 *
 * Measurement 2 of round ptree taught placement two ways: examples in the `node`
 * description, and a bit skill. Pi read the skill every time and placed far better; Claude
 * Code lists bit's skills by name only and never opened it. So the tool hands the guide over
 * itself: the first `record_observation` a worker session sends **records nothing** and is
 * answered with {@link OBSERVATION_PLACEMENT_GUIDE}, and the worker sends the call again.
 * Every later call of that session goes through as it always did.
 *
 * ## Answered before the tool runs
 *
 * The guide is answered in the worker endpoint's auth middleware, after the credential
 * resolved and before protocol dispatch, the way a retired tool is (`mcp/server.ts`). So
 * the first call gets the guide **whatever its arguments**: a call bit would refuse for a
 * schema error (which the decoder answers before any handler) or a missing node gets the
 * guide in place of that refusal, and the worker does not pay twice.
 *
 * ## Guidance, not a refusal
 *
 * The answer is an ordinary tool result, without `isError`: Pi's bit extension turns an
 * `isError` result into a thrown tool error, and Claude Code shows one as a failed call,
 * either of which a worker reads as something to report or work around. It is logged at
 * Info with no cause, so the error reporter (`errors/reporting.ts`, Warning and above that
 * carries a failure) never sends it to Rustrak, and it is no `RecordObservationRefused`.
 *
 * ## In memory, keyed by the attempt's credential
 *
 * The same shape as `mcp/roundReads.ts`: a set in this process's memory, no migration. A
 * session is the attempt caller's attempt, its write fence and its harness session, so a
 * new attempt (a Resume, a retry) or a replacement worker after a recovery is guided again.
 * A server restart forgets the set, which costs a worker one more showing of the guide.
 * Past {@link MAX_GUIDED_SESSIONS} sessions the oldest is forgotten, at the same cost.
 *
 * ## Re-armed by a compaction
 *
 * A compaction can summarise the guide away while the set still counts the session as
 * guided. So the run supervisor, which reads every worker session's one compaction signal
 * (`run/compactions.ts`: Claude Code's `compact_boundary`, Pi's `compaction_end`), calls
 * {@link GuidedSessions.rearm} on a newly recorded compaction, and the session's next
 * `record_observation` is answered with the guide again. One instance is built in `main.ts`
 * ({@link PlacementGuide}) and handed to the worker endpoint as a value, the way the task
 * registry is: one built inside the router's own memo map would be a second set the
 * supervisor never clears.
 */
import { OBSERVATION_PLACEMENT_GUIDE } from "@bit/contracts";
import { Context, Layer } from "effect";

import type { AttemptCaller } from "../persistence/store";

/** How many worker sessions are remembered as guided before the oldest is forgotten. */
export const MAX_GUIDED_SESSIONS = 1024;

/** The worker sessions this process has answered with the guide. */
export interface GuidedSessions {
  /**
   * Whether `caller`'s session has not been shown the guide yet; it counts as shown from
   * this call on. True once per session.
   */
  readonly firstRecord: (caller: AttemptCaller) => boolean;
  /**
   * Forgets every session of `attemptId` (its session was compacted): its next
   * `record_observation` is answered with the guide again. How many were forgotten.
   */
  readonly rearm: (attemptId: string) => number;
}

/** The one guided set of this process: the worker endpoint's and the run supervisor's. */
export class PlacementGuide extends Context.Service<
  PlacementGuide,
  GuidedSessions
>()("bit/mcp/PlacementGuide") {
  static readonly layer = Layer.sync(PlacementGuide, () =>
    makeGuidedSessions(),
  );
}

const sessionKey = (caller: AttemptCaller): string =>
  `${caller.attemptId}#${String(caller.attemptFence)}#${caller.harnessSessionId}`;

/** A fresh, empty set: one per worker endpoint (one per server process). */
export const makeGuidedSessions = (
  limit: number = MAX_GUIDED_SESSIONS,
): GuidedSessions => {
  /*
   * "Has seen the guide" is kept per attempt credential, and that is a known trade-off of
   * this implementation (operator, 2026-12-22): a Claude Code sub-agent shares its worker's
   * connection to bit, and so its credential. If the worker has already seen the guide,
   * the sub-agent's first record_observation goes straight through without it. Review this
   * when bit starts supporting sub-agents.
   *
   * A compaction re-arms it (`rearm`, called by the run supervisor on both harnesses'
   * compaction signal), so a guide a compaction summarised away is shown again.
   */
  const guided = new Set<string>();
  return {
    firstRecord: (caller) => {
      const key = sessionKey(caller);
      if (guided.has(key)) return false;
      guided.add(key);
      // Set iteration is insertion order: the first key is the oldest session.
      while (guided.size > limit) {
        const oldest = guided.values().next().value;
        if (oldest === undefined) break;
        guided.delete(oldest);
      }
      return true;
    },
    rearm: (attemptId) => {
      let forgotten = 0;
      for (const key of [...guided])
        if (key.startsWith(`${attemptId}#`)) {
          guided.delete(key);
          forgotten += 1;
        }
      return forgotten;
    },
  };
};

/** What the first `record_observation` of a session is answered with. */
export const PLACEMENT_GUIDE_ANSWER = [
  "Nothing was recorded yet. This is the first record_observation of your session, and bit answers it once with the guide to placement below. It is guidance, not an error: there is nothing to report or work around.",
  "Read it, then send the same call again under the same operation_id, changing node if the guide changes your mind (a claim that should be two observations is sent as two, the second under a new operation_id). Every later record_observation of your session is recorded as you send it.",
  "",
  OBSERVATION_PLACEMENT_GUIDE,
].join("\n");

/**
 * The answer to a worker's `tools/call` of `record_observation` from a session not yet
 * guided, or `undefined` for any other request: a tool result, without `isError`, carrying
 * {@link PLACEMENT_GUIDE_ANSWER}. Nothing is recorded. The session counts as guided from
 * here on, so the same call sent again goes through.
 */
export const placementGuideAnswer = (
  guided: GuidedSessions,
  caller: AttemptCaller,
  body: unknown,
): Readonly<Record<string, unknown>> | undefined => {
  if (typeof body !== "object" || body === null || Array.isArray(body))
    return undefined;
  const call = body as {
    readonly method?: unknown;
    readonly id?: unknown;
    readonly params?: unknown;
  };
  if (call.method !== "tools/call") return undefined;
  // A notification carries no id and gets no answer.
  if (typeof call.id !== "string" && typeof call.id !== "number")
    return undefined;
  const name =
    typeof call.params === "object" && call.params !== null
      ? (call.params as { readonly name?: unknown }).name
      : undefined;
  if (name !== "record_observation") return undefined;
  if (!guided.firstRecord(caller)) return undefined;
  return {
    jsonrpc: "2.0",
    id: call.id,
    result: { content: [{ type: "text", text: PLACEMENT_GUIDE_ANSWER }] },
  };
};
