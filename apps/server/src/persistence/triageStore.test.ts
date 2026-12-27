/**
 * Citations and triage against a real SQLite file (findings loop F4): every statement of
 * `triageStore.ts` and the two triage writes in `store.ts` — a claim persisted as running,
 * each way it settles, the receipt a recorded one leaves, the dismissal count and where it
 * is kept, a claim recorded pending and what is made of it later, the runs and their one
 * verdict, what a stopped server leaves, and the hold on an intent.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  MAX_TRIAGE_DISMISSALS,
  TRIAGE_STRIKES_REFUSAL,
  builtInGoalSettings,
  triageClaimKey,
} from "@bit/contracts";
import { Effect } from "effect";

import { intentViewsOf } from "../http/intentViews";
import { roundChainOf } from "./chainStore";
import { multiCaseInput } from "./fixtures";
import { LEAVE_KINDS } from "./goalLoopStore";
import {
  ObservationStore,
  callerScopeOf,
  type AttemptCaller,
  type TriagerCaller,
} from "./store";
import { RUN_STOPPED_BY_SERVER, TRIAGE_HOLD_KIND } from "./triageStore";

type Store = ObservationStore["Service"];

const directories: string[] = [];
afterEach(() => {
  // Left for the system's own /tmp cleaning: a test file never deletes recursively here.
  directories.length = 0;
});

const newDatabasePath = () => {
  const directory = mkdtempSync(join(tmpdir(), "bit-triage-store-"));
  directories.push(directory);
  return join(directory, "hunt.sqlite");
};

const onStore = <A, E>(
  path: string,
  use: (store: Store) => Effect.Effect<A, E>,
): Promise<A> =>
  Effect.runPromise(
    Effect.flatMap(ObservationStore, use).pipe(
      Effect.scoped,
      Effect.provide(ObservationStore.layer(path)),
      Effect.orDie,
    ),
  );

/** The refusal's reason and detail, or "ok". */
const refusalOf = <A, E>(effect: Effect.Effect<A, E>) =>
  Effect.map(Effect.result(effect), (result) =>
    result._tag === "Success"
      ? { reason: "ok", detail: "" }
      : {
          reason: (result.failure as { reason?: string }).reason ?? "failed",
          detail: (result.failure as { detail?: string }).detail ?? "",
        },
  );

const T = "acme";
const HOST = { callerScope: `${T}/operator`, targetId: T };
const GOAL = "goal-1";
const INTENT = "intent-1";

const seed = (
  store: Store,
  attemptId: string,
  over: { intentId?: string; index?: number } = {},
) =>
  store.seedAttempt({
    targetId: T,
    goalId: GOAL,
    goal: "Account isolation",
    intentId: over.intentId ?? INTENT,
    question: "Can one account list another's invoices?",
    attemptId,
    workerId: "worker-1",
    harnessInstanceId: "pi-main",
    providerId: "openai",
    modelId: "gpt-5.6-luna",
    modelOptions: null,
    harnessSessionId: `ses_${attemptId}`,
    chain: { run: 1, index: over.index ?? 0, worker: "{}", resumedFrom: null },
  });

const callerFor = (attemptId: string, intentId = INTENT): AttemptCaller => ({
  _tag: "attempt",
  callerScope: callerScopeOf({ _tag: "attempt", targetId: T, attemptId }),
  targetId: T,
  intentId,
  attemptId,
  harnessSessionId: `ses_${attemptId}`,
  workerId: "worker-1",
  attemptFence: 0,
});

const REQUESTS = [
  { caidoId: "5010", kind: "sent" as const },
  {
    caidoId: "4991",
    kind: "referenced" as const,
    whyNotReplayed: "it deletes the cart",
  },
];

const positive = (operationId: string, over: Record<string, unknown> = {}) =>
  multiCaseInput({
    operationId,
    outcome: "positive",
    requests: REQUESTS,
    ...over,
  });

const triager = (triageId: string, runId: string): TriagerCaller => ({
  _tag: "triager",
  callerScope: callerScopeOf({ _tag: "triager", targetId: T, runId }),
  targetId: T,
  triageId,
  runId,
});

const startRun = (
  store: Store,
  triageId: string,
  runId: string,
  trigger: "call" | "restart" | "operator" = "call",
  permissions?: string,
) =>
  store.startTriageRun({
    runId,
    triageId,
    trigger,
    definitionId: "triager",
    harnessSessionId: `ses_${runId}`,
    instanceId: "cc-main",
    driver: "claude-code",
    permissions,
    providerId: "anthropic",
    modelId: "claude-haiku-4-5",
    model: "claude-haiku-4-5",
    thinking: "low",
  });

const eventKinds = (store: Store, prefix: string) =>
  Effect.map(store.eventsAfter(0), (events) =>
    events
      .filter((event) => event.kind.startsWith(prefix))
      .map((event) => event.kind),
  );

/** A claim begun, as `started`. */
const begin = (
  store: Store,
  caller: AttemptCaller,
  operationId: string,
  over: Record<string, unknown> = {},
) =>
  Effect.map(
    store.beginTriage(caller, positive(operationId, over)),
    (begun) => {
      if (begun._tag !== "started")
        throw new Error(`expected a started claim, got ${begun._tag}`);
      return begun.triageId;
    },
  );

describe("a positive's claim is persisted as triage running, and nothing else", () => {
  test("no observation, no observation sequence and no observation.recorded: only the claim's row and its own event", async () => {
    const path = newDatabasePath();
    const read = await onStore(path, (store) =>
      Effect.gen(function* () {
        yield* seed(store, "att-1");
        const caller = callerFor("att-1");
        const triageId = yield* begin(store, caller, "op-1");
        return {
          triageId,
          row: yield* store.triage(triageId),
          observations: yield* store.observationsForIntent(INTENT),
          sequence: yield* store.currentSequence,
          events: yield* eventKinds(store, "observation."),
          unchecked: yield* store.uncheckedPositives(INTENT),
          claim: yield* store.triageClaim(triageId),
        };
      }),
    );
    expect(read.triageId).toBe("tri_000001_att-1");
    expect(read.row?.status).toBe("running");
    expect(read.row?.observationId).toBeNull();
    expect(read.row?.goalId).toBe(GOAL);
    expect(read.row?.requests).toEqual([
      { caidoId: "5010", kind: "sent", whyNotReplayed: null },
      {
        caidoId: "4991",
        kind: "referenced",
        whyNotReplayed: "it deletes the cart",
      },
    ]);
    expect(read.observations).toEqual([]);
    expect(read.sequence).toBe(0);
    expect(read.events).toEqual(["observation.triage.started"]);
    // Running holds the intent as pending does.
    expect(read.unchecked).toEqual([
      {
        triageId: read.triageId,
        observationId: null,
        report: false,
        withOperator: false,
      },
    ]);
    expect(JSON.parse(read.claim?.input ?? "{}").testedClaim).toBe(
      positive("op-1").testedClaim,
    );
  });

  test("the same operation id again finds the running claim and starts nothing; other input under it is a conflict", async () => {
    const path = newDatabasePath();
    const read = await onStore(path, (store) =>
      Effect.gen(function* () {
        yield* seed(store, "att-1");
        const caller = callerFor("att-1");
        const triageId = yield* begin(store, caller, "op-1");
        const again = yield* store.beginTriage(caller, positive("op-1"));
        const other = yield* refusalOf(
          store.beginTriage(
            caller,
            positive("op-1", { testedClaim: "Another claim altogether." }),
          ),
        );
        return {
          triageId,
          again,
          other,
          claims: yield* store.triagesForAttempt("att-1"),
        };
      }),
    );
    expect(read.again).toEqual({ _tag: "running", triageId: read.triageId });
    expect(read.other.reason).toBe("conflict");
    expect(read.claims).toHaveLength(1);
  });

  test("a claim is held to what an observation is: a bad address refuses it before a triager is spent, and writes nothing", async () => {
    const path = newDatabasePath();
    const read = await onStore(path, (store) =>
      Effect.gen(function* () {
        yield* seed(store, "att-1");
        const refused = yield* refusalOf(
          store.beginTriage(
            callerFor("att-1"),
            positive("op-1", { addressesDimensions: ["obs_000009_x#u0"] }),
          ),
        );
        return { refused, claims: yield* store.triagesForAttempt("att-1") };
      }),
    );
    expect(read.refused.reason).toBe("invalid");
    expect(read.claims).toEqual([]);
  });
});

describe("what a running claim's triage comes to, written once", () => {
  test("valid: the observation is written now with its citations and its triage, the call has a receipt, and a retry replays it", async () => {
    const path = newDatabasePath();
    const read = await onStore(path, (store) =>
      Effect.gen(function* () {
        yield* seed(store, "att-1");
        const caller = callerFor("att-1");
        const triageId = yield* begin(store, caller, "op-1");
        const settled = yield* store.settleTriage(triageId, {
          status: "valid",
          reason: "5010 returns account B's totals.",
        });
        const retry = yield* store.beginTriage(caller, positive("op-1"));
        return {
          settled,
          retry,
          row: yield* store.triage(triageId),
          observations: yield* store.observationsForIntent(INTENT),
          triages: yield* store.observationTriages(T),
          events: yield* eventKinds(store, "observation."),
          unchecked: yield* store.uncheckedPositives(INTENT),
        };
      }),
    );
    expect(read.settled._tag).toBe("recorded");
    if (read.settled._tag !== "recorded") throw new Error("unreachable");
    const observationId = read.settled.result.observationId;
    expect(observationId).toBe("obs_000001_att-1");
    expect(read.settled.result.triage?.status).toBe("valid");
    expect(read.row?.status).toBe("valid");
    expect(read.row?.observationId).toBe(observationId);
    expect(read.row?.decidedBy).toBe("triager");
    expect(read.observations.map((each) => each.observationId)).toEqual([
      observationId,
    ]);
    expect(read.observations[0]?.requests).toEqual([
      { caidoId: "5010", kind: "sent", whyNotReplayed: null },
      {
        caidoId: "4991",
        kind: "referenced",
        whyNotReplayed: "it deletes the cart",
      },
    ]);
    expect(read.observations[0]?.triage).toEqual({
      triageId: read.row?.triageId ?? "",
      status: "valid",
      cause: null,
      decidedBy: "triager",
    });
    expect(read.triages.get(observationId)?.status).toBe("valid");
    expect(read.retry._tag).toBe("replayed");
    if (read.retry._tag === "replayed") {
      expect(read.retry.result.replayed).toBe(true);
      expect(read.retry.result.observationId).toBe(observationId);
      expect(read.retry.result.triage?.status).toBe("valid");
    }
    expect(read.events).toEqual([
      "observation.triage.started",
      "observation.recorded",
      "observation.triage.valid",
    ]);
    expect(read.unchecked).toEqual([]);
  });

  test("pending: the observation is recorded with its cause, holds the intent, and a retry replays 'recorded, awaiting a check'", async () => {
    const path = newDatabasePath();
    const read = await onStore(path, (store) =>
      Effect.gen(function* () {
        yield* seed(store, "att-1");
        const caller = callerFor("att-1");
        const triageId = yield* begin(store, caller, "op-1");
        const settled = yield* store.settleTriage(triageId, {
          status: "pending",
          cause: "proxy_unreachable",
          reason: "The proxy's tools did not answer.",
        });
        return {
          settled,
          retry: yield* store.beginTriage(caller, positive("op-1")),
          row: yield* store.triage(triageId),
          observations: yield* store.observationsForIntent(INTENT),
          unchecked: yield* store.uncheckedPositives(INTENT),
          outcomes: yield* store.attemptOutcomes("att-1"),
        };
      }),
    );
    expect(read.settled._tag).toBe("recorded");
    if (read.settled._tag !== "recorded") throw new Error("unreachable");
    expect(read.settled.result.triage).toMatchObject({
      status: "pending",
      cause: "proxy_unreachable",
    });
    expect(read.row?.status).toBe("pending");
    expect(read.row?.cause).toBe("proxy_unreachable");
    expect(read.observations).toHaveLength(1);
    expect(read.observations[0]?.triage?.status).toBe("pending");
    expect(read.unchecked).toHaveLength(1);
    // Recorded as positive: an end_attempt Positive may rest on it.
    expect(read.outcomes).toEqual(["positive"]);
    expect(read.retry._tag).toBe("replayed");
  });

  test("dismissed: no observation, the row is the triage record, the count goes up, and a retry gets the same dismissal without a second count", async () => {
    const path = newDatabasePath();
    const read = await onStore(path, (store) =>
      Effect.gen(function* () {
        yield* seed(store, "att-1");
        const caller = callerFor("att-1");
        const triageId = yield* begin(store, caller, "op-1");
        const settled = yield* store.settleTriage(triageId, {
          status: "dismissed",
          reason: "5010 is alice reading her own summary.",
        });
        const retry = yield* store.beginTriage(caller, positive("op-1"));
        const second = yield* store.settleTriage(triageId, {
          status: "valid",
          reason: "late",
        });
        return {
          settled,
          retry,
          second,
          row: yield* store.triage(triageId),
          observations: yield* store.observationsForIntent(INTENT),
          sequence: yield* store.currentSequence,
          events: yield* eventKinds(store, "observation."),
          unchecked: yield* store.uncheckedPositives(INTENT),
        };
      }),
    );
    expect(read.settled).toMatchObject({
      _tag: "dismissed",
      reason: "5010 is alice reading her own summary.",
      dismissal: 1,
    });
    expect(read.retry).toMatchObject({
      _tag: "dismissed",
      reason: "5010 is alice reading her own summary.",
      dismissal: 1,
    });
    // A second settlement reads the first: nothing is written again.
    expect(read.second).toMatchObject({ _tag: "dismissed", dismissal: 1 });
    expect(read.row?.status).toBe("dismissed");
    expect(read.row?.observationId).toBeNull();
    expect(read.row?.dismissal).toBe(1);
    expect(read.row?.testedClaim).toBe(positive("op-1").testedClaim);
    expect(read.observations).toEqual([]);
    expect(read.sequence).toBe(0);
    expect(read.events).toEqual([
      "observation.triage.started",
      "observation.triage.dismissed",
    ]);
    expect(read.unchecked).toEqual([]);
  });

  test("the third dismissal in an attempt on the same requests is the last, however each claim was worded: a fourth positive on them is refused outright; the next attempt starts again (Follow-ups L, fui R1-p1)", async () => {
    const path = newDatabasePath();
    const read = await onStore(path, (store) =>
      Effect.gen(function* () {
        yield* seed(store, "att-1");
        yield* seed(store, "att-2");
        const caller = callerFor("att-1");
        const dismissals: number[] = [];
        // One claim, then reworded, then another, all on the same requests: each its own
        // key, all one count.
        for (const [operationId, testedClaim] of [
          ["op-1", positive("x").testedClaim],
          ["op-2", "Alice reads Bob's invoice 5010 with her own session."],
          ["op-3", "A different claim entirely."],
        ] as const) {
          const triageId = yield* begin(store, caller, operationId, {
            testedClaim,
          });
          const settled = yield* store.settleTriage(triageId, {
            status: "dismissed",
            reason: `no (${operationId})`,
          });
          if (settled._tag === "dismissed") dismissals.push(settled.dismissal);
        }
        const fourth = yield* refusalOf(
          store.beginTriage(
            caller,
            positive("op-4", { testedClaim: "Yet another wording." }),
          ),
        );
        const nextAttempt = yield* store.beginTriage(
          callerFor("att-2"),
          positive("op-5"),
        );
        return {
          dismissals,
          fourth,
          nextAttempt: nextAttempt._tag,
          claims: (yield* store.triagesForAttempt("att-1")).map(
            (claim) => claim.dismissal,
          ),
        };
      }),
    );
    expect(read.dismissals).toEqual([1, 2, 3]);
    expect(MAX_TRIAGE_DISMISSALS).toBe(3);
    expect(read.fourth).toEqual({
      reason: "invalid",
      detail: TRIAGE_STRIKES_REFUSAL,
    });
    expect(read.nextAttempt).toBe("started");
    // Three dismissed: the refused fourth wrote nothing.
    expect(read.claims).toEqual([1, 2, 3]);
  });

  test("a positive on requests of its own keeps its own count: only dismissals whose cited requests overlap the claim's count (Follow-ups M, ful R1-L1)", async () => {
    const path = newDatabasePath();
    const read = await onStore(path, (store) =>
      Effect.gen(function* () {
        yield* seed(store, "att-1");
        const caller = callerFor("att-1");
        const control = [{ caidoId: "6020", kind: "sent" as const }];
        // Three controls, each on its own request, each dismissed once.
        const dismissals: number[] = [];
        for (const [operationId, id] of [
          ["op-c1", "6020"],
          ["op-c2", "6021"],
          ["op-c3", "6022"],
        ] as const) {
          const triageId = yield* begin(store, caller, operationId, {
            testedClaim: `Control ${id} is refused.`,
            requests: [{ caidoId: id, kind: "sent" }],
          });
          const settled = yield* store.settleTriage(triageId, {
            status: "dismissed",
            reason: `no (${operationId})`,
          });
          if (settled._tag === "dismissed") dismissals.push(settled.dismissal);
        }
        // The main claim, on its own requests, is still checked: 1 of 3.
        const main = yield* begin(store, caller, "op-main");
        const first = yield* store.settleTriage(main, {
          status: "dismissed",
          reason: "no",
        });
        // A control reworded over 6020 again counts on 6020's dismissal: 2 of 3.
        const again = yield* begin(store, caller, "op-c1b", {
          testedClaim: "Control 6020 is refused, reworded.",
          requests: control,
        });
        const second = yield* store.settleTriage(again, {
          status: "dismissed",
          reason: "still no",
        });
        // A claim citing 6020 and 6021 overlaps three dismissed claims: refused.
        const both = yield* refusalOf(
          store.beginTriage(
            caller,
            positive("op-both", {
              testedClaim: "Both controls are refused.",
              requests: [
                { caidoId: "6020", kind: "sent" },
                { caidoId: "6021", kind: "sent" },
              ],
            }),
          ),
        );
        return { dismissals, first, second, both };
      }),
    );
    expect(read.dismissals).toEqual([1, 1, 1]);
    expect(read.first).toMatchObject({ _tag: "dismissed", dismissal: 1 });
    expect(read.second).toMatchObject({ _tag: "dismissed", dismissal: 2 });
    expect(read.both).toEqual({
      reason: "invalid",
      detail: TRIAGE_STRIKES_REFUSAL,
    });
  });

  test("the count survives a Resume: an attempt that reopened the session counts onto the attempt that opened it", async () => {
    const path = newDatabasePath();
    const read = await onStore(path, (store) =>
      Effect.gen(function* () {
        yield* seed(store, "att-1");
        const first = callerFor("att-1");
        for (const operationId of ["op-1", "op-2"]) {
          const triageId = yield* begin(store, first, operationId);
          yield* store.settleTriage(triageId, {
            status: "dismissed",
            reason: "no",
          });
        }
        yield* store.settleAttempt("att-1", "interrupted");
        yield* seed(store, "att-2");
        // As a Resume that reopened att-1's session writes it (bug-forge C4, `0029`).
        yield* Effect.sync(() => {
          const raw = new Database(path);
          raw.run(
            "UPDATE attempts SET continues_attempt_id = 'att-1' WHERE id = 'att-2'",
          );
          raw.close();
        });
        const resumed = callerFor("att-2");
        const triageId = yield* begin(store, resumed, "op-3");
        const third = yield* store.settleTriage(triageId, {
          status: "dismissed",
          reason: "still no",
        });
        const fourth = yield* refusalOf(
          store.beginTriage(resumed, positive("op-4")),
        );
        // A fresh worker on the intent (no reopened session) starts its own count.
        yield* seed(store, "att-3");
        const fresh = yield* store.beginTriage(
          callerFor("att-3"),
          positive("op-5"),
        );
        return { third, fourth, fresh: fresh._tag };
      }),
    );
    expect(read.third).toMatchObject({ _tag: "dismissed", dismissal: 3 });
    expect(read.fourth.detail).toBe(TRIAGE_STRIKES_REFUSAL);
    expect(read.fresh).toBe("started");
    expect(triageClaimKey("  Varying the X-Client-Id: header! ")).toBe(
      "varying the x client id header",
    );
  });

  test("a claim is settled even after its attempt has settled: a stop mid-triage records it pending, not lost", async () => {
    const path = newDatabasePath();
    const read = await onStore(path, (store) =>
      Effect.gen(function* () {
        yield* seed(store, "att-1");
        const triageId = yield* begin(store, callerFor("att-1"), "op-1");
        yield* store.settleAttempt("att-1", "interrupted");
        const settled = yield* store.settleTriage(triageId, {
          status: "pending",
          cause: "triager_failed",
          reason: "its worker's attempt ended while the triager ran",
        });
        return {
          settled: settled._tag,
          observations: (yield* store.observationsForIntent(INTENT)).length,
        };
      }),
    );
    expect(read).toEqual({ settled: "recorded", observations: 1 });
  });
});

describe("a run of the triager, and its one verdict", () => {
  test("a run is a row before its session; its verdict is taken once, while it is open, and only with what the verdict needs", async () => {
    const path = newDatabasePath();
    const read = await onStore(path, (store) =>
      Effect.gen(function* () {
        yield* seed(store, "att-1");
        const triageId = yield* begin(store, callerFor("att-1"), "op-1");
        const run = yield* startRun(store, triageId, "trun_1", "call", "reads");
        const second = yield* refusalOf(startRun(store, triageId, "trun_2"));
        const caller = triager(triageId, "trun_1");
        const wrongId = yield* refusalOf(
          store.recordTriageVerdict(caller, {
            observationId: "obs_somebody_else",
            verdict: "valid",
            reason: "fine",
            cause: null,
          }),
        );
        const noReason = yield* refusalOf(
          store.recordTriageVerdict(caller, {
            observationId: triageId,
            verdict: "valid",
            reason: "   ",
            cause: null,
          }),
        );
        const noCause = yield* refusalOf(
          store.recordTriageVerdict(caller, {
            observationId: triageId,
            verdict: "couldnt_check",
            reason: "could not read it",
            cause: null,
          }),
        );
        const misplaced = yield* refusalOf(
          store.recordTriageVerdict(caller, {
            observationId: triageId,
            verdict: "valid",
            reason: "fine",
            cause: "proxy_unreachable",
          }),
        );
        const taken = yield* store.recordTriageVerdict(caller, {
          observationId: triageId,
          verdict: "dismissed",
          reason: "5010 shows the caller's own data.",
          cause: null,
        });
        const again = yield* store.recordTriageVerdict(caller, {
          observationId: triageId,
          verdict: "valid",
          reason: "changed my mind",
          cause: null,
        });
        yield* store.finishTriageRun("trun_1");
        const closed = yield* refusalOf(
          store.recordTriageVerdict(triager(triageId, "trun_1"), {
            observationId: triageId,
            verdict: "valid",
            reason: "late",
            cause: null,
          }),
        );
        return {
          run,
          second: second.reason,
          wrongId: wrongId.reason,
          noReason: noReason.reason,
          noCause: noCause.reason,
          misplaced: misplaced.reason,
          taken,
          again,
          closed: closed.reason,
          stored: yield* store.triageRun("trun_1"),
          claim: yield* store.triage(triageId),
          listed: yield* store.triageRuns(T, 10),
          count: yield* store.triageRunCount(T),
        };
      }),
    );
    expect(read.run.number).toBe(1);
    expect(read.second).toBe("check_running");
    expect(read.wrongId).toBe("invalid");
    expect(read.noReason).toBe("reason_required");
    expect(read.noCause).toBe("invalid");
    expect(read.misplaced).toBe("invalid");
    expect(read.taken).toMatchObject({ verdict: "dismissed", replayed: false });
    // The first verdict stands.
    expect(read.again).toMatchObject({ verdict: "dismissed", replayed: true });
    // Answered again even once the run closed: the verdict is on the row.
    expect(read.closed).toBe("ok");
    expect(read.stored).toMatchObject({
      verdict: "dismissed",
      reason: "5010 shows the caller's own data.",
      instanceId: "cc-main",
      driver: "claude-code",
      permissions: "reads",
      model: "claude-haiku-4-5",
      thinking: "low",
      trigger: "call",
    });
    expect(read.stored?.endedAt).not.toBeNull();
    // A verdict on the run does not settle the claim: the triage service does.
    expect(read.claim?.status).toBe("running");
    expect(read.claim?.runCount).toBe(1);
    expect(read.claim?.runs).toHaveLength(1);
    expect(read.listed.map((each) => each.run.runId)).toEqual(["trun_1"]);
    expect(read.listed[0]).toMatchObject({
      attemptId: "att-1",
      intentId: INTENT,
      goalId: GOAL,
    });
    expect(read.count).toBe(1);
  });

  test("a run that ended without a verdict takes none afterwards, and says why it ended", async () => {
    const path = newDatabasePath();
    const read = await onStore(path, (store) =>
      Effect.gen(function* () {
        yield* seed(store, "att-1");
        const triageId = yield* begin(store, callerFor("att-1"), "op-1");
        yield* startRun(store, triageId, "trun_1");
        yield* store.finishTriageRun("trun_1", {
          cause: "timed_out",
          reason: "no verdict within 240 seconds",
        });
        const late = yield* refusalOf(
          store.recordTriageVerdict(triager(triageId, "trun_1"), {
            observationId: triageId,
            verdict: "valid",
            reason: "late",
            cause: null,
          }),
        );
        return { late: late.reason, run: yield* store.triageRun("trun_1") };
      }),
    );
    expect(read.late).toBe("run_closed");
    expect(read.run).toMatchObject({
      // Started without what it would run with: NULL, read by the dated rule (Follow-ups L).
      permissions: null,
      verdict: null,
      cause: "timed_out",
      reason: "no verdict within 240 seconds",
    });
  });
});

describe("a positive recorded pending, and what is made of it later", () => {
  const pendingClaim = (store: Store, attemptId = "att-1") =>
    Effect.gen(function* () {
      yield* seed(store, attemptId);
      const triageId = yield* begin(store, callerFor(attemptId), "op-1");
      const settled = yield* store.settleTriage(triageId, {
        status: "pending",
        cause: "proxy_unreachable",
        reason: null,
      });
      if (settled._tag !== "recorded") throw new Error("not recorded");
      return { triageId, observationId: settled.result.observationId };
    });

  test("Mark valid: it stands, by the operator, with its own Event-log entry; a second decision is refused", async () => {
    const path = newDatabasePath();
    const read = await onStore(path, (store) =>
      Effect.gen(function* () {
        const { triageId, observationId } = yield* pendingClaim(store);
        const marked = yield* store.resolvePendingTriage(triageId, {
          status: "valid",
          decidedBy: "operator",
          reason: null,
        });
        const again = yield* refusalOf(
          store.resolvePendingTriage(triageId, {
            status: "dismissed",
            decidedBy: "operator",
            reason: "changed my mind",
          }),
        );
        return {
          marked,
          again: again.reason,
          row: yield* store.triage(triageId),
          triages: yield* store.observationTriages(T),
          observationId,
          events: yield* eventKinds(store, "observation.triage."),
          unchecked: yield* store.uncheckedPositives(INTENT),
        };
      }),
    );
    expect(read.marked.status).toBe("valid");
    expect(read.again).toBe("not_pending");
    expect(read.row).toMatchObject({
      status: "valid",
      cause: null,
      decidedBy: "operator",
    });
    expect(read.triages.get(read.observationId)).toMatchObject({
      status: "valid",
      decidedBy: "operator",
    });
    expect(read.events).toEqual([
      "observation.triage.started",
      "observation.triage.pending",
      "observation.triage.marked_valid",
    ]);
    expect(read.unchecked).toEqual([]);
  });

  test("Dismiss needs a reason; with one, the observation leaves every read and the row stays as the record for the next worker", async () => {
    const path = newDatabasePath();
    const read = await onStore(path, (store) =>
      Effect.gen(function* () {
        const { triageId, observationId } = yield* pendingClaim(store);
        const empty = yield* refusalOf(
          store.resolvePendingTriage(triageId, {
            status: "dismissed",
            decidedBy: "operator",
            reason: "  ",
          }),
        );
        const before = (yield* store.observationsForIntent(INTENT)).length;
        yield* store.resolvePendingTriage(triageId, {
          status: "dismissed",
          decidedBy: "operator",
          reason: "The response is the caller's own invoice.",
        });
        return {
          empty: empty.reason,
          before,
          after: yield* store.observationsForIntent(INTENT),
          outcomes: yield* store.attemptOutcomes("att-1"),
          chain: yield* store.chainRunOutcomes(INTENT, 1),
          observationId,
          row: yield* store.triage(triageId),
          late: yield* store.lateDismissalsOf("att-1"),
          triages: (yield* store.observationTriages(T)).size,
          events: yield* eventKinds(store, "observation.triage."),
          unchecked: yield* store.uncheckedPositives(INTENT),
        };
      }),
    );
    expect(read.empty).toBe("reason_required");
    expect(read.before).toBe(1);
    expect(read.after).toEqual([]);
    expect(read.outcomes).toEqual([]);
    expect(read.chain).toEqual([]);
    // The row is still on disk, for the record under its attempt; no read counts it.
    const raw = new Database(path, { readonly: true });
    expect(
      raw
        .query("SELECT COUNT(*) AS n FROM observations WHERE id = ?")
        .get(read.observationId),
    ).toEqual({ n: 1 });
    expect(
      raw
        .query("SELECT COUNT(*) AS n FROM counted_observations WHERE id = ?")
        .get(read.observationId),
    ).toEqual({ n: 0 });
    raw.close();
    expect(read.row).toMatchObject({
      status: "dismissed",
      decidedBy: "operator",
      reason: "The response is the caller's own invoice.",
    });
    // The row keeps the observation it had, for its record under the attempt.
    expect(read.row?.observationId).not.toBeNull();
    expect(read.late).toEqual([
      {
        testedClaim: positive("op-1").testedClaim,
        reason: "The response is the caller's own invoice.",
        decidedBy: "operator",
        uncheckedAt: null,
      },
    ]);
    expect(read.triages).toBe(0);
    expect(read.events).toEqual([
      "observation.triage.started",
      "observation.triage.pending",
      "observation.triage.operator_dismissed",
    ]);
    expect(read.unchecked).toEqual([]);
  });

  test("Re-triage: asked once at a time, logged; a re-check that cannot check either moves only the cause", async () => {
    const path = newDatabasePath();
    const read = await onStore(path, (store) =>
      Effect.gen(function* () {
        const { triageId } = yield* pendingClaim(store);
        yield* store.recordRetriageRequested(triageId);
        const run = yield* startRun(store, triageId, "trun_1", "operator");
        const busy = yield* refusalOf(store.recordRetriageRequested(triageId));
        yield* store.finishTriageRun("trun_1", {
          cause: "request_not_found",
          reason: "4991 is not in this project's history",
        });
        yield* store.resolvePendingTriage(triageId, {
          status: "pending",
          cause: "request_not_found",
          reason: "4991 is not in this project's history",
        });
        return {
          run: run.number,
          busy: busy.reason,
          row: yield* store.triage(triageId),
          events: yield* eventKinds(store, "observation.triage."),
          unchecked: (yield* store.uncheckedPositives(INTENT)).length,
        };
      }),
    );
    expect(read.run).toBe(1);
    expect(read.busy).toBe("check_running");
    expect(read.row).toMatchObject({
      status: "pending",
      cause: "request_not_found",
      reason: "4991 is not in this project's history",
      runCount: 1,
    });
    expect(read.events).toEqual([
      "observation.triage.started",
      "observation.triage.pending",
      "observation.triage.retriage_requested",
      "observation.triage.pending",
    ]);
    expect(read.unchecked).toBe(1);
  });

  test("a re-check by the triager: valid stands it, dismissed takes it out of every read", async () => {
    const path = newDatabasePath();
    const read = await onStore(path, (store) =>
      Effect.gen(function* () {
        const one = yield* pendingClaim(store, "att-1");
        yield* store.resolvePendingTriage(one.triageId, {
          status: "valid",
          decidedBy: "triager",
          reason: "5010 shows it.",
        });
        yield* seed(store, "att-2", { intentId: "intent-2" });
        const triageId = yield* Effect.map(
          store.beginTriage(callerFor("att-2", "intent-2"), positive("op-9")),
          (begun) => (begun._tag === "started" ? begun.triageId : ""),
        );
        yield* store.settleTriage(triageId, {
          status: "pending",
          cause: "timed_out",
          reason: null,
        });
        yield* store.resolvePendingTriage(triageId, {
          status: "dismissed",
          decidedBy: "triager",
          reason: "5010 is the caller's own data.",
        });
        return {
          first: (yield* store.triage(one.triageId))?.status,
          firstSeen: (yield* store.observationsForIntent(INTENT)).length,
          second: (yield* store.triage(triageId))?.status,
          secondSeen: (yield* store.observationsForIntent("intent-2")).length,
          events: yield* eventKinds(store, "observation.triage."),
        };
      }),
    );
    expect(read.first).toBe("valid");
    expect(read.firstSeen).toBe(1);
    expect(read.second).toBe("dismissed");
    expect(read.secondSeen).toBe(0);
    expect(read.events.slice(-1)).toEqual(["observation.triage.dismissed"]);
  });
});

describe("what a stopped server leaves of triage", () => {
  test("its open runs are closed, its running claims are named, and each interrupted claim is offered one automatic re-triage — never two", async () => {
    const path = newDatabasePath();
    const read = await onStore(path, (store) =>
      Effect.gen(function* () {
        yield* seed(store, "att-1");
        const caller = callerFor("att-1");
        // One the stop caught in its call, one whose re-check it cut, one merely pending.
        const inCall = yield* begin(store, caller, "op-1");
        yield* startRun(store, inCall, "trun_1");
        const recheck = yield* begin(store, caller, "op-2");
        yield* store.settleTriage(recheck, {
          status: "pending",
          cause: "proxy_unreachable",
          reason: null,
        });
        yield* startRun(store, recheck, "trun_2", "operator");
        const quiet = yield* begin(store, caller, "op-3");
        yield* store.settleTriage(quiet, {
          status: "pending",
          cause: "timed_out",
          reason: null,
        });

        const left = yield* store.interruptedTriages(T);
        // What startup does with a claim caught in its call: recorded pending.
        for (const triageId of left.running)
          yield* store.settleTriage(triageId, {
            status: "pending",
            cause: "triager_failed",
            reason: RUN_STOPPED_BY_SERVER,
          });
        const again = yield* store.autoRetriageable([
          ...left.running,
          ...left.retriage,
        ]);
        // Its one automatic re-triage starts, and the server stops again mid-way.
        for (const [index, triageId] of again.entries())
          yield* startRun(
            store,
            triageId,
            `trun_auto_${String(index)}`,
            "restart",
          );
        const second = yield* store.interruptedTriages(T);
        const secondAgain = yield* store.autoRetriageable([
          ...second.running,
          ...second.retriage,
        ]);
        const third = yield* refusalOf(
          startRun(store, inCall, "trun_auto_x", "restart"),
        );
        // Asked directly about claims that had theirs, the list offers neither again —
        // whatever the caller thought had been interrupted.
        const askedAgain = yield* store.autoRetriageable([
          inCall,
          recheck,
          quiet,
        ]);
        return {
          askedAgain,
          inCall,
          recheck,
          quiet,
          left,
          again,
          second,
          secondAgain,
          third: third.reason,
          runs: (yield* store.triageRuns(T, 20)).map((each) => ({
            id: each.run.runId,
            ended: each.run.endedAt !== null,
            cause: each.run.cause,
            reason: each.run.reason,
          })),
          statuses: (yield* store.triagesForAttempt("att-1")).map(
            (each) => `${each.status}:${String(each.autoRetriaged)}`,
          ),
        };
      }),
    );
    expect(read.left.running).toEqual([read.inCall]);
    expect(read.left.retriage).toEqual([read.recheck]);
    // The claim that was merely pending is the operator's: no automatic re-triage.
    expect(read.again).toEqual([read.inCall, read.recheck]);
    expect(read.again).not.toContain(read.quiet);
    // After the second stop nothing is left running and nothing is offered again.
    expect(read.second.running).toEqual([]);
    expect(read.second.retriage).toEqual([]);
    expect(read.secondAgain).toEqual([]);
    expect(read.askedAgain).toEqual([read.quiet]);
    expect(read.third).toBe("invalid");
    expect(read.runs.every((run) => run.ended)).toBe(true);
    expect(read.runs.find((run) => run.id === "trun_1")).toMatchObject({
      cause: "triager_failed",
      reason: RUN_STOPPED_BY_SERVER,
    });
    expect(read.statuses).toEqual([
      "pending:true",
      "pending:true",
      "pending:false",
    ]);
  });
});

describe("the hold on an intent", () => {
  test("an intent a triage hold left open is not one the loop starts; once nothing of it is unchecked its claim goes back to the attempt that held it", async () => {
    const path = newDatabasePath();
    const read = await onStore(path, (store) =>
      Effect.gen(function* () {
        yield* seed(store, "att-1");
        const triageId = yield* begin(store, callerFor("att-1"), "op-1");
        yield* store.settleTriage(triageId, {
          status: "pending",
          cause: "proxy_unreachable",
          reason: null,
        });
        yield* store.claimIntent(HOST, INTENT, "att-1");
        yield* store.settleAttempt("att-1", "succeeded");
        yield* store.endChain({
          intentId: INTENT,
          heldBy: "att-1",
          status: "open",
          kind: TRIAGE_HOLD_KIND,
          payload: { chainRun: 1, triages: [triageId] },
        });
        const heldIntent = yield* store.intent(INTENT);
        const dispatchable = yield* store.dispatchableIntents(GOAL);
        const held = yield* store.triageHeldIntents(T, LEAVE_KINDS);
        // Still unchecked: nothing is given back.
        const early = yield* store.reclaimTriageHeld(INTENT, LEAVE_KINDS);
        yield* store.resolvePendingTriage(triageId, {
          status: "valid",
          decidedBy: "operator",
          reason: null,
        });
        const reclaimed = yield* store.reclaimTriageHeld(INTENT, LEAVE_KINDS);
        const after = yield* store.intent(INTENT);
        // Once reclaimed it is the chain's again: a second reclaim finds nothing to do.
        const twice = yield* store.reclaimTriageHeld(INTENT, LEAVE_KINDS);
        return {
          held: heldIntent?.status,
          dispatchable: dispatchable.map((each) => each.intentId),
          heldList: held,
          early,
          reclaimed,
          after: [after?.status, after?.claimedByAttemptId],
          twice,
        };
      }),
    );
    expect(read.held).toBe("open");
    expect(read.dispatchable).toEqual([]);
    expect(read.heldList).toEqual([INTENT]);
    expect(read.early).toBeUndefined();
    expect(read.reclaimed).toEqual({ attemptId: "att-1", targetId: T });
    expect(read.after).toEqual(["claimed", "att-1"]);
    expect(read.twice).toBeUndefined();
  });

  test("an intent its chain left open for another reason is never reclaimed", async () => {
    const path = newDatabasePath();
    const read = await onStore(path, (store) =>
      Effect.gen(function* () {
        yield* seed(store, "att-1");
        yield* store.claimIntent(HOST, INTENT, "att-1");
        yield* store.settleAttempt("att-1", "interrupted");
        yield* store.endChain({
          intentId: INTENT,
          heldBy: "att-1",
          status: "open",
          kind: "intent.chain.paused",
          payload: { why: "stopped by the operator" },
        });
        return {
          reclaimed: yield* store.reclaimTriageHeld(INTENT, LEAVE_KINDS),
          // Nor is it among the intents startup looks at for triage.
          held: yield* store.triageHeldIntents(T, LEAVE_KINDS),
        };
      }),
    );
    expect(read.reclaimed).toBeUndefined();
    expect(read.held).toEqual([]);
  });
});

describe("a positive bit gave up checking, in YOLO mode (round yolo1)", () => {
  test("it lets its intent go and counts as inconclusive, closes no goal, and stands as a positive once the operator marks it valid", async () => {
    const path = newDatabasePath();
    const read = await onStore(path, (store) =>
      Effect.gen(function* () {
        yield* seed(store, "att-1");
        const pending = (operationId: string) =>
          Effect.gen(function* () {
            const triageId = yield* begin(
              store,
              callerFor("att-1"),
              operationId,
            );
            const settled = yield* store.settleTriage(triageId, {
              status: "pending",
              cause: "proxy_unreachable",
              reason: null,
            });
            if (settled._tag !== "recorded") throw new Error("not recorded");
            return { triageId, observationId: settled.result.observationId };
          });
        const claim = yield* pending("op-1");
        yield* store.claimIntent(HOST, INTENT, "att-1");
        yield* store.settleAttempt("att-1", "succeeded");
        yield* store.endChain({
          intentId: INTENT,
          heldBy: "att-1",
          status: "open",
          kind: TRIAGE_HOLD_KIND,
          payload: { chainRun: 1, triages: [claim.triageId] },
        });
        const outcomes = () =>
          Effect.all([
            store.attemptOutcomes("att-1"),
            store.chainRunOutcomes(INTENT, 1),
          ]);
        const held = {
          outcomes: yield* outcomes(),
          reclaimed: yield* store.reclaimTriageHeld(INTENT, LEAVE_KINDS),
        };
        yield* store.turnOnYolo(HOST, GOAL, { by: "switch" });
        yield* store.markUnchecked(
          { kind: "triage_pending", id: claim.triageId },
          "bit tried twice and could not check it",
        );
        const given = {
          outcomes: yield* outcomes(),
          holds: yield* store.uncheckedPositives(INTENT),
          reclaimed: yield* store.reclaimTriageHeld(INTENT, LEAVE_KINDS),
          view: (yield* store.observationTriages(T)).get(claim.observationId),
          // What the two pages read of it (round yolo1).
          row: (yield* store.targetObservationsPage({ page: 1, pageSize: 25 }))
            .observations[0]?.triage,
          intent: (yield* intentViewsOf(store, [
            (yield* store.intent(INTENT)) ?? (yield* Effect.die("no intent")),
          ]))[0],
        };
        yield* store.openRound(HOST, {
          goalId: GOAL,
          roundId: "r1",
          budget: 3,
          harnessInstanceId: null,
          providerId: null,
          modelId: null,
          harnessSessionId: null,
          chain: roundChainOf(builtInGoalSettings()),
        });
        const close = yield* refusalOf(
          store.recordRoundDisposition(
            {
              _tag: "round",
              callerScope: callerScopeOf({
                _tag: "round",
                targetId: T,
                roundId: "r1",
                fallback: undefined,
              }),
              targetId: T,
              goalId: GOAL,
              roundId: "r1",
              roundFence: 0,
              fallback: undefined,
            },
            "objective_met",
            "The invoices are listed.",
            { observationIds: [claim.observationId] },
          ),
        );
        yield* store.resolvePendingTriage(claim.triageId, {
          status: "valid",
          decidedBy: "operator",
          reason: null,
        });
        return {
          held,
          given,
          close,
          marked: {
            outcomes: yield* outcomes(),
            decision: (yield* store.decisionsOf(GOAL))[0],
          },
        };
      }),
    );
    expect(read.held.outcomes).toEqual([["positive"], ["positive"]]);
    expect(read.held.reclaimed).toBeUndefined();
    expect(read.given.outcomes).toEqual([["inconclusive"], ["inconclusive"]]);
    expect(read.given.holds).toEqual([]);
    expect(read.given.reclaimed).toEqual({ attemptId: "att-1", targetId: T });
    expect(read.given.view).toMatchObject({
      status: "pending",
      unchecked: true,
    });
    expect(read.given.row).toMatchObject({
      status: "pending",
      unchecked: true,
    });
    expect(read.given.intent?.triagePending).toBeUndefined();
    expect(read.given.intent?.triageUnchecked).toMatchObject([
      { status: "pending", uncheckedAt: expect.any(Number) },
    ]);
    expect(read.close.reason).toBe("close_basis");
    expect(read.close.detail).toContain("is an unchecked positive");
    expect(read.marked.outcomes).toEqual([["positive"], ["positive"]]);
    expect(read.marked.decision).toMatchObject({
      decision: "unchecked",
      overruledBy: "observation.triage.marked_valid",
    });
  });

  test("a Positive end that rests on it alone counts as inconclusive; one with a checked positive beside it stays positive", async () => {
    const outcomesWith = async (checkedToo: boolean) => {
      const path = newDatabasePath();
      await onStore(path, (store) =>
        Effect.gen(function* () {
          yield* seed(store, "att-1");
          yield* store.turnOnYolo(HOST, GOAL, { by: "switch" });
          const triageId = yield* begin(store, callerFor("att-1"), "op-1");
          yield* store.settleTriage(triageId, {
            status: "pending",
            cause: "timed_out",
            reason: null,
          });
          if (checkedToo) {
            const other = yield* begin(store, callerFor("att-1"), "op-2", {
              testedClaim: "A second account lists them too.",
            });
            yield* store.settleTriage(other, {
              status: "valid",
              reason: "The replay shows it.",
            });
          }
          yield* store.markUnchecked(
            { kind: "triage_pending", id: triageId },
            "bit tried twice and could not check it",
          );
        }),
      );
      const file = new Database(path);
      file.run("UPDATE attempts SET end_verdict = 'positive'");
      file.close();
      return onStore(path, (store) => store.chainRunOutcomes(INTENT, 1));
    };
    expect(await outcomesWith(false)).toEqual(["inconclusive"]);
    expect(await outcomesWith(true)).toEqual(["positive"]);
  });
});

describe("every read of observations goes through the counted view", () => {
  test("no statement outside a write names the observations table", () => {
    const files = [
      "store.ts",
      "workerChainStore.ts",
      "goalLoopStore.ts",
      "factStore.ts",
      "triageStore.ts",
      "chainStore.ts",
      "goalSessionStore.ts",
      "plannerChannelsStore.ts",
    ];
    // The one exception is a read for the operator's own pages that must list a dismissed
    // record too (the Observations page and its rail count, the Event log's links, round
    // obev). It says so in the statement, so a stray read cannot pass by accident.
    const OPERATOR_READ = "/* operator read: dismissed included */";
    const strays = files.flatMap((file) =>
      readFileSync(join(import.meta.dir, file), "utf8")
        .split("\n")
        .flatMap((line, index) =>
          /\b(FROM|JOIN) observations\b/.test(line) &&
          !line.includes(`FROM observations ${OPERATOR_READ}`)
            ? [`${file}:${String(index + 1)}: ${line.trim()}`]
            : [],
        ),
    );
    expect(strays).toEqual([]);
  });

  test("the operator-read mark is only ever on a read of the observations table", () => {
    const OPERATOR_READ = "/* operator read: dismissed included */";
    const marked = readFileSync(join(import.meta.dir, "store.ts"), "utf8")
      .split("\n")
      .filter((line) => line.includes(OPERATOR_READ));
    expect(marked.length).toBeGreaterThan(0);
    expect(
      marked.filter(
        (line) => !line.includes(`FROM observations ${OPERATOR_READ}`),
      ),
    ).toEqual([]);
  });

  test("the view holds a column added to observations after it was created", async () => {
    const path = newDatabasePath();
    await onStore(path, (store) =>
      Effect.gen(function* () {
        yield* seed(store, "att-1");
        yield* store.recordObservation(
          callerFor("att-1"),
          multiCaseInput({ operationId: "op-1", outcome: "negative" }),
        );
      }),
    );
    const raw = new Database(path);
    raw.run("ALTER TABLE observations ADD COLUMN later_column TEXT");
    raw.run("UPDATE observations SET later_column = 'here'");
    expect(
      raw.query("SELECT later_column AS value FROM counted_observations").all(),
    ).toEqual([{ value: "here" }]);
    raw.close();
  });
});
