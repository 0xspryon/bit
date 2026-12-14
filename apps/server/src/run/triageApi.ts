/**
 * The triage service as its callers name it (findings loop F4): the tag, what it offers and
 * the one failure it has. Its own module, apart from `run/triage.ts`, for
 * `run/steering.ts`'s reason: the MCP toolkits name it, and the implementation imports the
 * supervisor's endpoints, which import the control plane, which builds those toolkits — a
 * cycle. The composition root hands the built service across as a value.
 */
import type { TriageTrigger } from "@bit/contracts";
import { Context, Effect, Layer, Schema } from "effect";

import type { TriageSettled } from "../persistence/store";
import type { VerdictAsked } from "./proxyLookup";

/** How long one run of the triager may take before the claim is recorded pending. */
export const TRIAGE_BUDGET_MS = 240_000;

/** A triage this process could not run or read at all. */
export class TriageUnavailable extends Schema.TaggedError<TriageUnavailable>()(
  "TriageUnavailable",
  {
    detail: Schema.String,
    /** A check of this claim is already running: nothing is wrong, and nothing was started. */
    busy: Schema.optional(Schema.Boolean),
  },
) {
  override get message(): string {
    return this.detail;
  }
}

export class Triage extends Context.Service<
  Triage,
  {
    /**
     * Runs the triage of a claim `beginTriage` just wrote — or joins the one in flight for
     * it — and waits for what it came to. Interrupting the wait (the worker's harness gave
     * up on the call) does not stop the triage: a retry under the same operation id comes
     * back here and waits for the same one.
     */
    readonly check: (
      targetId: string,
      triageId: string,
      /**
       * The worker attempt whose positive this is, when the caller holds it (the tool
       * does): a Stop of that attempt then cuts this triage from its first instant, before
       * its claim has even been read back (F4 review 1, N6).
       */
      attemptId?: string,
    ) => Effect.Effect<TriageSettled, TriageUnavailable>;
    /** A triager called `submit_verdict`: its run reads the verdict now, not at turn end. */
    readonly verdictGiven: (runId: string) => Effect.Effect<void>;
    /**
     * Whether a triager's verdict is to be refused: the run's first verdict call, of any
     * kind, from a session that has not read the cited requests with a successful proxy
     * call — or, for `proxy_unreachable`, made no successful call but bit's own
     * (Follow-ups F, A; Follow-ups J, R1-L2; Follow-ups K; Follow-ups L; `proxyLookup.ts`).
     * Never fails: a session it cannot read is not refused.
     */
    readonly proxyNotLookedUp: (
      runId: string,
      asked: VerdictAsked,
    ) => Effect.Effect<boolean>;
    /**
     * Checks a pending claim again from its stored evidence, in the background: the
     * operator's Re-triage, or the one automatic re-triage at startup. Answers once the
     * run's row is written — or why it was not started.
     *
     * `requested` is what the caller records of the request itself — the operator's
     * Event-log entry. It runs **after** this service has taken the claim for one check
     * and before that check starts, so two requests at once write one entry, for the one
     * run there is, and a request that is refused writes none (F4 review 1, N3).
     */
    readonly retriage: <E = never>(
      targetId: string,
      triageId: string,
      trigger: Exclude<TriageTrigger, "call">,
      requested?: Effect.Effect<unknown, E>,
    ) => Effect.Effect<void, TriageUnavailable | E>;
    /**
     * The operator settled a pending claim (Mark valid, Dismiss): a re-check of it still
     * running is stopped, and its intent's chain is told.
     */
    readonly decided: (input: {
      readonly targetId: string;
      readonly triageId: string;
      readonly intentId: string;
    }) => Effect.Effect<void>;
    /** Whether a check of this claim is running in this process right now. */
    readonly checking: (triageId: string) => boolean;
    /**
     * Startup, after the sweep: records pending what a stopped server left running, gives
     * each such claim its one automatic re-triage, and has every intent a triage holds
     * looked at once.
     */
    readonly begin: Effect.Effect<void>;
    /** The budget one run is given, in milliseconds. */
    readonly budgetMs: number;
  }
>()("bit/run/Triage") {
  /**
   * A process with no harness to run a triager in: nothing is checked, nothing is in
   * flight, and startup finds nothing of its to pick up. No worker runs there either, so no
   * positive reaches it.
   */
  static readonly unavailable: Layer.Layer<Triage> = Layer.sync(Triage, () =>
    Triage.of(noTriage),
  );
}

/** {@link Triage.unavailable}'s service, for a caller that takes the service optionally. */
export const noTriage: Triage["Service"] = {
  check: () =>
    Effect.fail(
      new TriageUnavailable({
        detail:
          "this server has no agent harness, so there is no triager to check a positive with",
      }),
    ),
  verdictGiven: () => Effect.void,
  proxyNotLookedUp: () => Effect.succeed(false),
  retriage: () =>
    Effect.fail(
      new TriageUnavailable({
        detail:
          "This server has no agent harness, so there is no triager to check this positive with.",
      }),
    ),
  decided: () => Effect.void,
  checking: () => false,
  begin: Effect.void,
  budgetMs: TRIAGE_BUDGET_MS,
};
