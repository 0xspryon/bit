/**
 * A target's constraints against a real SQLite file (surface tree ST3b-2): every statement
 * of `constraintStore.ts`, every transition and which of them move the revision, who is told
 * of each change, what reaches an intent, what an attempt's prompt was stamped with, the
 * tree's three rules (never pruned, a merge moves them, a split leaves them), and the end
 * `constraint_prohibited`.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Effect, Layer } from "effect";
import { SqlClient } from "effect/sql";

import { attemptEndOf } from "../run/workerChain";
import { derivedConstraintId } from "./constraintStore";
import { multiCaseInput } from "./fixtures";
import { sqliteLayer } from "./sql";
import { ObservationStore, type AttemptCaller } from "./store";

type Store = ObservationStore["Service"];

const directories: string[] = [];
afterEach(() => {
  // Left for the system's own temp cleaning: a test file never deletes recursively here.
  directories.length = 0;
});

const newDatabasePath = () => {
  const directory = mkdtempSync(join(tmpdir(), "bit-constraint-store-"));
  directories.push(directory);
  return join(directory, "hunt.sqlite");
};

const T = "target-1";
const HOST = "shop.test:8080";
const BASE = `http://${HOST}`;
const GOAL = "goal-1";

const caller = (
  attemptId = "attempt-1",
  intentId = "intent-1",
): AttemptCaller => ({
  _tag: "attempt",
  callerScope: `${T}/${attemptId}`,
  targetId: T,
  intentId,
  attemptId,
  harnessSessionId: `ses_${attemptId}`,
  workerId: "worker-1",
  attemptFence: 0,
});

const seed = (
  store: Store,
  attemptId: string,
  intentId: string,
  over: {
    readonly goalId?: string;
    readonly constraints?: Parameters<Store["seedAttempt"]>[0]["constraints"];
  } = {},
) =>
  store.seedAttempt({
    targetId: T,
    goalId: over.goalId ?? GOAL,
    goal: "Orders are private.",
    intentId,
    question: `Question of ${intentId}?`,
    attemptId,
    workerId: "worker-1",
    harnessInstanceId: "pi",
    providerId: "openai",
    modelId: "gpt-5.6-luna",
    modelOptions: null,
    harnessSessionId: `ses_${attemptId}`,
    ...(over.constraints === undefined
      ? {}
      : { constraints: over.constraints }),
  });

/** A store on a fresh file with one running attempt, and the file's own client. */
const withSeeded = <A, E>(
  use: (
    store: Store,
    sql: SqlClient.SqlClient,
  ) => Effect.Effect<A, E, SqlClient.SqlClient>,
): Promise<A> =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const store = yield* ObservationStore;
        const sql = yield* SqlClient.SqlClient;
        yield* seed(store, "attempt-1", "intent-1");
        // The stored request the proposals cite: a proposal cites only a request one of its
        // target's observations stored (ST3c, L2).
        yield* store.recordObservation(
          caller(),
          multiCaseInput({
            operationId: "seed-request-1188",
            requests: [{ caidoId: "1188", kind: "sent" }],
          }),
        );
        // The round whose butler judges.
        yield* sql`INSERT INTO planner_rounds (id, goal_id, target_id, status,
            write_fence, started_at_sequence, budget, started_at)
          VALUES ('round-1', ${GOAL}, ${T}, 'running', 0, 0, 5, 5)`;
        return yield* use(store, sql);
      }).pipe(
        Effect.provide(
          ObservationStore.layerWithClient.pipe(
            Layer.provideMerge(sqliteLayer(newDatabasePath())),
          ),
        ),
      ),
    ),
  );

/** The refusal's reason, or "ok". */
const reasonOf = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.map(Effect.result(effect), (result) =>
    result._tag === "Success"
      ? "ok"
      : ((result.failure as { reason?: string }).reason ?? "failed"),
  );

/** The refusal's sentence, or "ok". */
const detailOf = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.map(Effect.result(effect), (result) =>
    result._tag === "Success"
      ? "ok"
      : ((result.failure as { detail?: string }).detail ?? "failed"),
  );

let operation = 0;
const nextOperation = () => {
  operation += 1;
  return `op-${String(operation)}`;
};

const endpoint = (store: Store, method: string, path: string) =>
  store.recordAsset(caller(), {
    operationId: nextOperation(),
    kind: "endpoint",
    url: `${BASE}${path}`,
    method,
    note: "found while testing",
  });

/** The three endpoints most tests stand on: two under /api/users, one under /admin. */
const tree = (store: Store) =>
  Effect.gen(function* () {
    yield* endpoint(store, "GET", "/api/users/list");
    yield* endpoint(store, "DELETE", "/api/users/purge");
    yield* endpoint(store, "GET", "/admin/panel");
  });

/** Makes an intent name exactly these nodes, by path. */
const name = (
  store: Store,
  sql: SqlClient.SqlClient,
  intentId: string,
  paths: readonly string[],
) =>
  Effect.gen(function* () {
    yield* sql`DELETE FROM intent_nodes WHERE intent_id = ${intentId}`;
    for (const [position, path] of paths.entries()) {
      const node = yield* store.resolveSurfacePath(T, path);
      yield* sql`INSERT INTO intent_nodes (intent_id, node_id, position)
        VALUES (${intentId}, ${node.nodeId}, ${position})`;
    }
  });

const write = (
  store: Store,
  nodePath: string | null,
  rule: string,
  kind: "behavioural" | "policy" = "policy",
) => store.writeConstraint(T, { nodePath, kind, rule, why: null });

const propose = (
  store: Store,
  over: {
    readonly operationId?: string;
    readonly kind?: "behavioural" | "policy";
    readonly nodePath?: string | null;
    readonly rule?: string;
    readonly evidence?: readonly {
      readonly kind: "observation" | "request";
      readonly ref: string;
    }[];
    readonly by?: AttemptCaller;
  } = {},
) => {
  const by = over.by ?? caller();
  return store.proposeConstraint(
    {
      targetId: T,
      callerScope: by.callerScope,
      intentId: by.intentId,
      attemptId: by.attemptId,
      attemptFence: by.attemptFence,
    },
    {
      operationId: over.operationId ?? nextOperation(),
      kind: over.kind ?? "behavioural",
      nodePath:
        over.nodePath === undefined ? `${HOST}/api/users` : over.nodePath,
      rule:
        over.rule ?? "Twenty requests a second per session; a 429 means wait.",
      why: "the 21st request in one second got 429",
      evidence: over.evidence ?? [{ kind: "request", ref: "1188" }],
    },
  );
};

const BUTLER = {
  targetId: T,
  callerScope: `${T}/butler/round-1`,
  goalId: GOAL,
  roundId: "round-1",
  roundFence: 0,
};

const judge = (
  store: Store,
  constraintId: string,
  decision: "approve" | "to_operator" | "duplicate",
  over: {
    readonly duplicateOf?: string;
    readonly remark?: string;
    readonly operationId?: string;
    readonly goalId?: string;
    readonly roundFence?: number;
  } = {},
) =>
  store.judgeConstraint(
    {
      ...BUTLER,
      goalId: over.goalId ?? GOAL,
      roundFence: over.roundFence ?? 0,
    },
    {
      operationId: over.operationId ?? nextOperation(),
      constraintId,
      decision,
      duplicateOf: over.duplicateOf ?? null,
      remark: over.remark ?? null,
    },
  );

const approvedLines = (store: Store) =>
  Effect.map(store.approvedConstraints(T), (list) =>
    list.map((each) => `${each.nodePath ?? "*"} | ${each.kind} | ${each.rule}`),
  );

const constraintEvents = (store: Store) =>
  Effect.map(store.eventsAfter(0), (events) =>
    events
      .filter((event) => event.kind.startsWith("constraint."))
      .map((event) => `${event.kind} ${event.callerScope ?? "-"}`),
  );

describe("a target's constraints", () => {
  test("a new target has none: revision 0, nothing approved, nothing waiting", async () => {
    const read = await withSeeded((store) =>
      Effect.gen(function* () {
        return {
          view: yield* store.constraintsView(T),
          forIntent: yield* store.constraintsForIntent(T, "intent-1"),
          waiting: yield* store.waitingConstraintCount(T),
        };
      }),
    );
    expect(read.view).toEqual({
      targetId: T,
      revision: 0,
      waiting: [],
      approved: [],
      withButler: 0,
      nodePaths: [],
    });
    expect(read.forIntent).toEqual({ revision: 0, given: [], below: 0 });
    expect(read.waiting).toBe(0);
  });

  test("the operator writes one: approved on save, a new revision each, grouped by node in tree order with the whole target first", async () => {
    const read = await withSeeded((store) =>
      Effect.gen(function* () {
        yield* tree(store);
        const deep = yield* write(
          store,
          `${HOST}/api/users`,
          "Never purge users.",
        );
        const admin = yield* write(store, `${HOST}/admin`, "Admin is shared.");
        const whole = yield* write(store, null, "No password resets.");
        const second = yield* write(
          store,
          `${HOST}/api/users`,
          "Five users a run.",
          "behavioural",
        );
        const view = yield* store.constraintsView(T);
        return {
          revisions: [deep, admin, whole, second].map((each) => each.revision),
          groups: view.approved.map((group) => [
            group.nodePath,
            group.constraints.map((each) => each.rule),
          ]),
          first: view.approved[0]?.constraints[0],
          nodePaths: view.nodePaths,
          events: yield* constraintEvents(store),
        };
      }),
    );
    expect(read.revisions).toEqual([1, 2, 3, 4]);
    expect(read.groups).toEqual([
      [null, ["No password resets."]],
      [`${HOST}/admin`, ["Admin is shared."]],
      [`${HOST}/api/users`, ["Never purge users.", "Five users a run."]],
    ]);
    expect(read.first).toMatchObject({
      kind: "policy",
      status: "approved",
      proposer: null,
      decidedBy: "operator",
      blocked: [],
    });
    expect(read.nodePaths[0]).toBe(HOST);
    expect(read.nodePaths).toContain(`${HOST}/api/users`);
    expect(read.events).toEqual(
      Array.from({ length: 4 }, () => `constraint.written ${T}/operator`),
    );
  });

  test("a worker's proposal is pending: only its goal's butler reads it, a behavioural one cites something real, and a retry writes nothing twice", async () => {
    const read = await withSeeded((store, sql) =>
      Effect.gen(function* () {
        yield* tree(store);
        const observed = yield* store.recordObservation(
          caller(),
          multiCaseInput({ operationId: nextOperation() }),
        );
        const uncited = yield* reasonOf(propose(store, { evidence: [] }));
        const unknownObservation = yield* detailOf(
          propose(store, {
            evidence: [{ kind: "observation", ref: "obs_nope" }],
          }),
        );
        const unknownPath = yield* Effect.result(
          propose(store, { nodePath: `${HOST}/api/user` }),
        );
        // A policy needs no citation: it is the operator's to judge.
        const policy = yield* propose(store, {
          kind: "policy",
          evidence: [],
          nodePath: null,
          rule: "Do not test /admin.",
        });
        const saved = yield* propose(store, {
          operationId: "op-same",
          evidence: [
            { kind: "observation", ref: observed.observationId },
            { kind: "request", ref: "1188" },
          ],
        });
        const again = yield* propose(store, {
          operationId: "op-same",
          evidence: [
            { kind: "observation", ref: observed.observationId },
            { kind: "request", ref: "1188" },
          ],
        });
        const conflict = yield* reasonOf(
          propose(store, { operationId: "op-same", rule: "Something else." }),
        );
        const butler = yield* store.constraintsForButler(T, GOAL);
        const otherGoal = yield* store.constraintsForButler(T, "goal-2");
        const view = yield* store.constraintsView(T);
        const forIntent = yield* store.constraintsForIntent(T, "intent-1");
        // A credential that was superseded, and an attempt that has ended, propose nothing;
        // a retry of what was saved is still answered.
        const superseded = yield* reasonOf(
          propose(store, { by: { ...caller(), attemptFence: 1 } }),
        );
        yield* sql`UPDATE attempts SET status = 'completed' WHERE id = 'attempt-1'`;
        const ended = yield* detailOf(propose(store));
        const afterEnd = yield* propose(store, {
          operationId: "op-same",
          evidence: [
            { kind: "observation", ref: observed.observationId },
            { kind: "request", ref: "1188" },
          ],
        });
        return {
          superseded,
          ended,
          afterEnd,
          uncited,
          unknownObservation,
          unknownPath:
            unknownPath._tag === "Failure" &&
            unknownPath.failure._tag === "ConstraintWriteRefused"
              ? unknownPath.failure
              : undefined,
          policy,
          saved,
          again,
          conflict,
          butler,
          otherGoal: otherGoal.pending,
          view,
          forIntent,
          revision: yield* store.constraintsRevision(T),
          observed: observed.observationId,
          events: yield* constraintEvents(store),
        };
      }),
    );
    expect(read.uncited).toBe("evidence");
    expect(read.unknownObservation).toContain("no observation 'obs_nope'");
    expect(read.unknownPath).toMatchObject({
      _tag: "ConstraintWriteRefused",
      reason: "unknown_path",
    });
    expect(read.unknownPath?.nearest).toContain(`${HOST}/api/users`);
    expect(read.unknownPath?.detail).toContain(
      "To put the constraint on the whole target, leave the node out.",
    );
    expect(read.saved).toEqual({
      id: derivedConstraintId(`${T}/attempt-1`, "op-same"),
      status: "pending",
      replayed: false,
    });
    expect(read.again).toEqual({ ...read.saved, replayed: true });
    expect(read.superseded).toBe("stale");
    expect(read.ended).toContain("it is completed");
    expect(read.afterEnd).toEqual({ ...read.saved, replayed: true });
    expect(read.conflict).toBe("conflict");
    expect(
      read.butler.pending.map((each) => [
        each.kind,
        each.nodePath,
        each.rule,
        each.evidence,
        each.attemptId,
      ]),
    ).toEqual([
      ["policy", null, "Do not test /admin.", [], "attempt-1"],
      [
        "behavioural",
        `${HOST}/api/users`,
        "Twenty requests a second per session; a 429 means wait.",
        [
          {
            kind: "observation",
            ref: read.observed,
            goalId: GOAL,
            intentId: "intent-1",
          },
          { kind: "request", ref: "1188" },
        ],
        "attempt-1",
      ],
    ]);
    // Pending: no other goal's butler, no operator, no agent, no revision.
    expect(read.otherGoal).toEqual([]);
    expect(read.view.waiting).toEqual([]);
    expect(read.view.approved).toEqual([]);
    expect(read.view.withButler).toBe(2);
    expect(read.forIntent).toEqual({ revision: 0, given: [], below: 0 });
    expect(read.revision).toBe(0);
    expect(read.events).toEqual([
      `constraint.proposed ${T}/attempt-1`,
      `constraint.proposed ${T}/attempt-1`,
    ]);
  });

  test("the butler judges its own goal's proposals: it approves a behavioural one, never a policy, and hands the rest to the operator", async () => {
    const read = await withSeeded((store) =>
      Effect.gen(function* () {
        yield* tree(store);
        const behavioural = yield* propose(store);
        const policy = yield* propose(store, {
          kind: "policy",
          evidence: [],
          rule: "Never send DELETE here.",
        });
        const twin = yield* propose(store, { rule: "20 rps; 429 = wait." });
        const doubtful = yield* propose(store, { rule: "Maybe 5 rps?" });
        const otherGoal = yield* reasonOf(
          judge(store, behavioural.id, "approve", { goalId: "goal-2" }),
        );
        const superseded = yield* reasonOf(
          judge(store, behavioural.id, "approve", { roundFence: 1 }),
        );
        const policyApproved = yield* detailOf(
          judge(store, policy.id, "approve"),
        );
        const approved = yield* judge(store, behavioural.id, "approve", {
          operationId: "judge-1",
        });
        const replayed = yield* judge(store, behavioural.id, "approve", {
          operationId: "judge-1",
        });
        const twice = yield* reasonOf(judge(store, behavioural.id, "approve"));
        const noDuplicate = yield* reasonOf(judge(store, twin.id, "duplicate"));
        const wrongDuplicate = yield* reasonOf(
          judge(store, twin.id, "duplicate", { duplicateOf: doubtful.id }),
        );
        const duplicate = yield* judge(store, twin.id, "duplicate", {
          duplicateOf: behavioural.id,
          remark: "Says the same as the approved rate limit.",
        });
        const sent = yield* judge(store, policy.id, "to_operator");
        const doubt = yield* judge(store, doubtful.id, "to_operator", {
          remark: "One 429 is not a measured limit.",
        });
        const view = yield* store.constraintsView(T);
        return {
          otherGoal,
          superseded,
          policyApproved,
          approved,
          replayed,
          twice,
          noDuplicate,
          wrongDuplicate,
          statuses: [duplicate.status, sent.status, doubt.status],
          changes: [duplicate.change, sent.change, doubt.change],
          view,
          butler: yield* store.constraintsForButler(T, GOAL),
          waiting: yield* store.waitingConstraintCount(T),
          revision: yield* store.constraintsRevision(T),
          ids: { behavioural: behavioural.id, twin: twin.id },
        };
      }),
    );
    // A round of another goal holds no authority here; a superseded credential neither.
    expect(read.otherGoal).toBe("stale");
    expect(read.superseded).toBe("stale");
    expect(read.policyApproved).toContain("only the operator approves those");
    expect(read.approved).toMatchObject({
      status: "approved",
      replayed: false,
      change: { revision: 1, constraint: { nodePath: `${HOST}/api/users` } },
    });
    expect(read.replayed).toMatchObject({ status: "approved", replayed: true });
    expect(read.replayed.change).toBeUndefined();
    expect(read.twice).toBe("unknown");
    expect(read.noDuplicate).toBe("invalid");
    expect(read.wrongDuplicate).toBe("invalid");
    expect(read.statuses).toEqual([
      "operator_review",
      "operator_review",
      "operator_review",
    ]);
    // Nothing an agent is given changed: no change, and one revision in all.
    expect(read.changes).toEqual([undefined, undefined, undefined]);
    expect(read.revision).toBe(1);
    expect(read.butler.pending).toEqual([]);
    expect(read.waiting).toBe(3);
    expect(
      read.view.waiting.map((each) => [
        each.kind,
        each.rule,
        each.remark,
        each.duplicateOf?.id ?? null,
        each.sentBy,
      ]),
    ).toEqual([
      ["policy", "Never send DELETE here.", null, null, "butler"],
      [
        "behavioural",
        "20 rps; 429 = wait.",
        "Says the same as the approved rate limit.",
        read.ids.behavioural,
        "butler",
      ],
      [
        "behavioural",
        "Maybe 5 rps?",
        "One 429 is not a measured limit.",
        null,
        "butler",
      ],
    ]);
    expect(read.view.waiting[1]?.duplicateOf).toMatchObject({
      rule: "Twenty requests a second per session; a 429 means wait.",
      nodePath: `${HOST}/api/users`,
      decidedBy: "butler",
    });
    expect(read.view.waiting[0]?.proposer).toMatchObject({
      goalId: GOAL,
      goalTitle: "Orders are private.",
      intentId: "intent-1",
      attemptId: "attempt-1",
      attemptNumber: 1,
      harness: "pi",
      model: "gpt-5.6-luna",
    });
    expect(read.view.approved[0]?.constraints[0]).toMatchObject({
      decidedBy: "butler",
      status: "approved",
    });
  });

  test("a proposal cites only its own goal's observations and requests this target stored, and the refusal names the one it would not take (ST3c, L2)", async () => {
    const read = await withSeeded((store) =>
      Effect.gen(function* () {
        yield* tree(store);
        const mine = yield* store.recordObservation(
          caller(),
          multiCaseInput({ operationId: nextOperation() }),
        );
        yield* seed(store, "attempt-9", "intent-9", { goalId: "goal-2" });
        const theirs = caller("attempt-9", "intent-9");
        return {
          crossGoal: yield* detailOf(
            propose(store, {
              by: theirs,
              evidence: [{ kind: "observation", ref: mine.observationId }],
            }),
          ),
          unknownRequest: yield* detailOf(
            propose(store, {
              by: theirs,
              evidence: [{ kind: "request", ref: "no-such-request" }],
            }),
          ),
          // A request is the target's: another goal's worker may cite one it stored.
          request: yield* reasonOf(propose(store, { by: theirs })),
          own: yield* reasonOf(
            propose(store, {
              evidence: [{ kind: "observation", ref: mine.observationId }],
            }),
          ),
          proposed: (yield* store.constraintsForButler(T, "goal-2")).pending
            .length,
        };
      }),
    );
    expect(read.crossGoal).toContain("was recorded for another goal");
    expect(read.crossGoal).toContain("Nothing was saved");
    expect(read.unknownRequest).toContain(
      "no stored request 'no-such-request'",
    );
    expect(read.request).toBe("ok");
    expect(read.own).toBe("ok");
    expect(read.proposed).toBe(1);
  });

  test("a butler judges only its own goal's proposals: another goal's is unknown to it, and stays pending (ST3c, L4: X1)", async () => {
    const read = await withSeeded((store, sql) =>
      Effect.gen(function* () {
        yield* tree(store);
        yield* seed(store, "attempt-8", "intent-8", { goalId: "goal-2" });
        yield* sql`INSERT INTO planner_rounds (id, goal_id, target_id, status,
            write_fence, started_at_sequence, budget, started_at)
          VALUES ('round-2', 'goal-2', ${T}, 'running', 0, 0, 5, 5)`;
        const proposal = yield* propose(store, {});
        const other = yield* reasonOf(
          store.judgeConstraint(
            {
              ...BUTLER,
              goalId: "goal-2",
              roundId: "round-2",
              callerScope: `${T}/butler/round-2`,
            },
            {
              operationId: nextOperation(),
              constraintId: proposal.id,
              decision: "approve",
              duplicateOf: null,
              remark: null,
            },
          ),
        );
        return {
          other,
          still: (yield* store.constraintsForButler(T, GOAL)).pending.map(
            (each) => each.id === proposal.id,
          ),
          revision: yield* store.constraintsRevision(T),
        };
      }),
    );
    expect(read).toEqual({ other: "unknown", still: [true], revision: 0 });
  });

  test("the operator approves, in their own words or not, and rejects with a reason; only an approval moves the revision", async () => {
    const read = await withSeeded((store) =>
      Effect.gen(function* () {
        yield* tree(store);
        const first = yield* propose(store, { kind: "policy", evidence: [] });
        const second = yield* propose(store, {
          kind: "policy",
          evidence: [],
          rule: "Do not create users.",
        });
        const third = yield* propose(store, { rule: "Third." });
        const early = yield* reasonOf(store.approveConstraint(T, first.id));
        for (const each of [first, second, third])
          yield* judge(store, each.id, "to_operator");
        const approved = yield* store.approveConstraint(T, first.id);
        const reworded = yield* store.approveConstraint(T, second.id, {
          rule: "Create at most 5 users a run.",
          why: "The lab's user table is shared.",
        });
        const rejected = yield* store.rejectConstraint(
          T,
          third.id,
          "Not measured.",
        );
        const again = yield* reasonOf(store.approveConstraint(T, first.id));
        const gone = yield* reasonOf(store.approveConstraint(T, third.id));
        return {
          early,
          revisions: [approved.revision, reworded.revision],
          rejected,
          again,
          gone,
          approved: yield* approvedLines(store),
          view: yield* store.constraintsView(T),
          revision: yield* store.constraintsRevision(T),
          events: yield* constraintEvents(store),
        };
      }),
    );
    expect(read.early).toBe("wrong_state");
    expect(read.revisions).toEqual([1, 2]);
    expect(read.again).toBe("wrong_state");
    expect(read.gone).toBe("unknown");
    expect(read.approved).toEqual([
      `${HOST}/api/users | policy | Twenty requests a second per session; a 429 means wait.`,
      `${HOST}/api/users | policy | Create at most 5 users a run.`,
    ]);
    expect(read.view.waiting).toEqual([]);
    expect(read.view.approved[0]?.constraints[1]).toMatchObject({
      why: "The lab's user table is shared.",
      decidedBy: "operator",
    });
    expect(read.revision).toBe(2);
    expect(read.events.slice(-3)).toEqual([
      `constraint.approved ${T}/operator`,
      `constraint.approved ${T}/operator`,
      `constraint.rejected ${T}/operator`,
    ]);
  });
});

describe("where a constraint reaches", () => {
  test("an intent is given the constraints on its nodes' chains and on the whole target, each once, and counts those below", async () => {
    const read = await withSeeded((store, sql) =>
      Effect.gen(function* () {
        yield* tree(store);
        yield* write(store, `${HOST}/api/users/list`, "On the list node.");
        yield* write(store, `${HOST}/api/users`, "On users.");
        yield* write(store, HOST, "On the host.");
        yield* write(store, `${HOST}/admin`, "On admin.");
        yield* write(store, null, "On the whole target.");
        const line = (each: { nodePath: string | null; rule: string }) =>
          `${each.nodePath ?? "*"} | ${each.rule}`;
        const forNodes = (paths: readonly string[]) =>
          Effect.gen(function* () {
            yield* name(store, sql, "intent-1", paths);
            const got = yield* store.constraintsForIntent(T, "intent-1");
            return { given: got.given.map(line), below: got.below };
          });
        const read = (path?: string) =>
          Effect.map(store.readConstraints(T, path), (got) => ({
            node: got.node,
            applying: got.applying.map(line),
            below: got.below.map(line),
          }));
        return {
          host: yield* forNodes([HOST]),
          users: yield* forNodes([`${HOST}/api/users`]),
          // Two nodes of one chain: each constraint once.
          both: yield* forNodes([
            `${HOST}/api/users/list`,
            `${HOST}/api/users`,
          ]),
          none: yield* forNodes([]),
          readUsers: yield* read(`${HOST}/api/users`),
          readAll: yield* read(),
          readUnknown: yield* Effect.result(
            store.readConstraints(T, `${HOST}/api/user`),
          ),
        };
      }),
    );
    expect(read.host).toEqual({
      given: ["* | On the whole target.", `${HOST} | On the host.`],
      below: 3,
    });
    expect(read.users).toEqual({
      given: [
        "* | On the whole target.",
        `${HOST} | On the host.`,
        `${HOST}/api/users | On users.`,
      ],
      below: 1,
    });
    expect(read.both).toEqual({
      given: [
        "* | On the whole target.",
        `${HOST} | On the host.`,
        `${HOST}/api/users | On users.`,
        `${HOST}/api/users/list | On the list node.`,
      ],
      below: 0,
    });
    // An intent that names no node is about the whole target, and is given only its rules.
    expect(read.none).toEqual({
      given: ["* | On the whole target."],
      below: 0,
    });
    expect(read.readUsers).toEqual({
      node: `${HOST}/api/users`,
      applying: read.users.given,
      below: [`${HOST}/api/users/list | On the list node.`],
    });
    expect(read.readAll.node).toBeNull();
    expect(read.readAll.applying).toEqual([
      "* | On the whole target.",
      `${HOST} | On the host.`,
      `${HOST}/admin | On admin.`,
      `${HOST}/api/users | On users.`,
      `${HOST}/api/users/list | On the list node.`,
    ]);
    expect(read.readUnknown).toMatchObject({
      _tag: "Failure",
      failure: { _tag: "SurfaceRefused", reason: "unknown_path" },
    });
  });

  test("each change names the running attempts to tell: an approval and a move where it now reaches, a retirement and a move where it no longer does, an edit where the wording changed, a deletion nobody", async () => {
    const read = await withSeeded((store, sql) =>
      Effect.gen(function* () {
        yield* tree(store);
        // attempt-1 on the host, attempt-2 on /api/users, attempt-3 on /admin, and one
        // that has ended.
        yield* seed(store, "attempt-2", "intent-2");
        yield* seed(store, "attempt-3", "intent-3");
        yield* seed(store, "attempt-4", "intent-4");
        yield* name(store, sql, "intent-1", [HOST]);
        yield* name(store, sql, "intent-2", [`${HOST}/api/users`]);
        yield* name(store, sql, "intent-3", [`${HOST}/admin`]);
        yield* name(store, sql, "intent-4", [`${HOST}/api/users`]);
        yield* sql`UPDATE attempts SET status = 'completed' WHERE id = 'attempt-4'`;
        const told = (change: {
          readonly notices: readonly {
            readonly attemptId: string;
            readonly what: string;
          }[];
        }) => change.notices.map((each) => `${each.attemptId} ${each.what}`);
        const proposal = yield* propose(store, {
          nodePath: `${HOST}/api/users/list`,
        });
        const approved = yield* judge(store, proposal.id, "approve");
        const written = yield* write(store, `${HOST}/api/users`, "On users.");
        const sameWording = yield* store.editConstraint(T, written.id, {
          rule: "On users.",
        });
        const whyOnly = yield* store.editConstraint(T, written.id, {
          rule: "On users.",
          why: "Because.",
        });
        const edited = yield* store.editConstraint(T, written.id, {
          rule: "On users, reworded.",
        });
        const sameNode = yield* store.moveConstraint(
          T,
          written.id,
          `${HOST}/api/users`,
        );
        const lifted = yield* store.moveConstraint(T, written.id, HOST);
        const whole = yield* store.moveConstraint(T, written.id, null);
        const sunk = yield* store.moveConstraint(
          T,
          written.id,
          `${HOST}/admin`,
        );
        const unknown = yield* Effect.result(
          store.moveConstraint(T, written.id, `${HOST}/nope`),
        );
        const view = yield* store.constraintsView(T);
        const retired = yield* store.retireConstraint(T, written.id);
        const twice = yield* reasonOf(store.retireConstraint(T, written.id));
        const other = yield* write(store, null, "Whole target.");
        const deleted = yield* store.deleteConstraint(T, other.id);
        return {
          approved: told(approved.change ?? { notices: [] }),
          written: told(written),
          sameWording: [sameWording.revision, told(sameWording)],
          whyOnly: [whyOnly.revision, told(whyOnly)],
          edited: [edited.revision, told(edited), edited.constraint.rule],
          sameNode: [sameNode.revision, told(sameNode)],
          lifted: [lifted.revision, told(lifted), lifted.constraint.nodePath],
          whole: [whole.revision, told(whole), whole.constraint.nodePath],
          sunk: [sunk.revision, told(sunk)],
          unknown: unknown._tag === "Failure" ? unknown.failure : undefined,
          reached: view.approved.map((group) => [
            group.nodePath,
            group.constraints.map((each) => each.runningReached),
          ]),
          retired: [retired.revision, told(retired)],
          twice,
          // A deletion answers no change to tell (ST3c, simplicity).
          deleted: [deleted.revision, "notices" in deleted],
          left: yield* approvedLines(store),
          revision: yield* store.constraintsRevision(T),
        };
      }),
    );
    // On a node below both running attempts' nodes: it reaches neither.
    expect(read.approved).toEqual([]);
    expect(read.written).toEqual(["attempt-2 applies"]);
    expect(read.sameWording).toEqual([2, []]);
    // A new why alone is no revision, and nothing a worker reads changed (ST3c, N1).
    expect(read.whyOnly).toEqual([2, []]);
    expect(read.edited).toEqual([
      3,
      ["attempt-2 changed"],
      "On users, reworded.",
    ]);
    expect(read.sameNode).toEqual([3, []]);
    // Lifted to the host: the host-anchored worker now inherits it, and so does the one on
    // /admin; the one on /api/users already had it.
    expect(read.lifted).toEqual([
      4,
      ["attempt-1 applies", "attempt-3 applies"],
      HOST,
    ]);
    // Every running worker is under the one host, so the whole target reaches nobody new.
    expect(read.whole).toEqual([5, [], null]);
    expect(read.sunk).toEqual([6, ["attempt-1 lifted", "attempt-2 lifted"]]);
    expect(read.unknown).toMatchObject({
      _tag: "ConstraintWriteRefused",
      reason: "unknown_path",
    });
    expect(read.reached).toEqual([
      [`${HOST}/admin`, [1]],
      [`${HOST}/api/users/list`, [0]],
    ]);
    expect(read.retired).toEqual([7, ["attempt-3 lifted"]]);
    expect(read.twice).toBe("unknown");
    // A deleted rule is told to no agent, and deleting an approved one is a revision.
    expect(read.deleted).toEqual([9, false]);
    expect(read.left).toEqual([
      `${HOST}/api/users/list | behavioural | Twenty requests a second per session; a 429 means wait.`,
    ]);
    expect(read.revision).toBe(9);
  });

  test("deleting one that waits moves no revision, and takes its citations and the duplicate mark that named it", async () => {
    const read = await withSeeded((store, sql) =>
      Effect.gen(function* () {
        yield* tree(store);
        const approved = yield* write(store, null, "Approved.");
        const twin = yield* propose(store);
        yield* judge(store, twin.id, "duplicate", { duplicateOf: approved.id });
        const pending = yield* propose(store);
        const tooEarly = yield* reasonOf(store.deleteConstraint(T, pending.id));
        yield* store.deleteConstraint(T, approved.id);
        const afterApproved = yield* store.constraintsView(T);
        const waiting = yield* store.deleteConstraint(T, twin.id);
        const evidence = yield* sql<{
          n: number;
        }>`SELECT COUNT(*) AS n FROM constraint_evidence
            WHERE constraint_id = ${twin.id}`;
        return {
          tooEarly,
          duplicateOf: afterApproved.waiting[0]?.duplicateOf,
          revisions: [afterApproved.revision, waiting.revision],
          evidence: evidence[0]?.n,
          rules: [...(yield* store.constraintRules(T)).keys()],
          pending: pending.id,
        };
      }),
    );
    expect(read.tooEarly).toBe("wrong_state");
    expect(read.duplicateOf).toBeNull();
    expect(read.revisions).toEqual([2, 2]);
    expect(read.evidence).toBe(0);
    expect(read.rules).toEqual([read.pending]);
  });
});

describe("what an attempt was given", () => {
  test("a new attempt is stamped with the constraints its prompt holds, and the difference to now never names a deleted one", async () => {
    const read = await withSeeded((store) =>
      Effect.gen(function* () {
        yield* tree(store);
        const kept = yield* write(store, null, "Kept.");
        const edited = yield* write(store, HOST, "Before the edit.");
        const retired = yield* write(store, HOST, "To be retired.");
        const deleted = yield* write(store, HOST, "To be deleted.");
        const before = yield* store.constraintsForIntent(T, "intent-1");
        yield* seed(store, "attempt-2", "intent-1", {
          constraints: { revision: before.revision, constraints: before.given },
        });
        yield* store.editConstraint(T, edited.id, { rule: "After the edit." });
        yield* store.retireConstraint(T, retired.id);
        yield* store.deleteConstraint(T, deleted.id);
        yield* write(store, HOST, "New since.");
        const row = yield* store.loadAttempt("attempt-2", T);
        const first = yield* store.loadAttempt("attempt-1", T);
        const got = yield* store.constraintsForAttempt(
          T,
          "attempt-2",
          "intent-1",
        );
        return {
          stamped: row?.constraints_revision,
          unstamped: first?.constraints_revision,
          prompt: got.prompt.map((each) => each.rule),
          now: got.now.given.map((each) => each.rule),
          kept: kept.id,
        };
      }),
    );
    expect(read.stamped).toBe(4);
    expect(read.unstamped).toBeNull();
    // The copy without the deleted one, which is told to no agent.
    expect(read.prompt).toEqual([
      "Kept.",
      "Before the edit.",
      "To be retired.",
    ]);
    expect(read.now).toEqual(["Kept.", "After the edit.", "New since."]);
  });
});

describe("the tree keeps its constraints", () => {
  const TEMPLATE = `${HOST}/orders/{id}`;

  const orders = (store: Store) =>
    Effect.gen(function* () {
      yield* endpoint(store, "GET", "/orders/101");
      yield* endpoint(store, "GET", "/orders/102");
    });

  const paths = (store: Store) =>
    Effect.map(store.surfaceTree(T), (nodes) => nodes.map((node) => node.path));

  test("a node that holds a live constraint is not pruned when its last asset leaves; without one it is", async () => {
    const read = await withSeeded((store) =>
      Effect.gen(function* () {
        yield* orders(store);
        const bare = yield* Effect.gen(function* () {
          yield* store.splitSurfaceTemplate(T, {
            path: TEMPLATE,
            segments: ["101", "102"],
          });
          return yield* paths(store);
        });
        return { bare };
      }),
    );
    const held = await withSeeded((store) =>
      Effect.gen(function* () {
        yield* orders(store);
        // Pending: no agent is given it, and its node still stays.
        yield* propose(store, { nodePath: TEMPLATE });
        yield* store.splitSurfaceTemplate(T, {
          path: TEMPLATE,
          segments: ["101", "102"],
        });
        return {
          paths: yield* paths(store),
          butler: (yield* store.constraintsForButler(T, GOAL)).pending.map(
            (each) => each.nodePath,
          ),
        };
      }),
    );
    expect(read.bare).not.toContain(TEMPLATE);
    expect(held.paths).toContain(TEMPLATE);
    expect(held.paths).toContain(`${HOST}/orders/101`);
    // A split leaves the constraint on the template.
    expect(held.butler).toEqual([TEMPLATE]);
  });

  test("only a live constraint holds its node: retiring, rejecting or deleting the one that held it prunes it, and a retired one keeps the node's path (ST3c, L5)", async () => {
    const split = (store: Store) =>
      store.splitSurfaceTemplate(T, {
        path: TEMPLATE,
        segments: ["101", "102"],
      });
    const rowOf = (sql: SqlClient.SqlClient, id: string) =>
      Effect.map(
        sql<{
          node_id: string | null;
          node_path: string | null;
          status: string;
        }>`SELECT node_id, node_path, status FROM constraints WHERE id = ${id}`,
        (rows) =>
          rows.map(
            (row) =>
              `${row.status} node=${row.node_id === null ? "-" : "set"} path=${row.node_path ?? "-"}`,
          )[0] ?? "deleted",
      );
    const read = await withSeeded((store, sql) =>
      Effect.gen(function* () {
        yield* orders(store);
        // Retired before the split: it no longer holds the template.
        const retired = yield* write(store, TEMPLATE, "Orders are shared.");
        yield* store.retireConstraint(T, retired.id);
        yield* split(store);
        const afterSplit = yield* paths(store);
        // The intent it blocked is still named, by the path its node had.
        yield* sql`UPDATE attempts SET end_constraint_id = ${retired.id}, end_at = 7
                    WHERE id = 'attempt-1'`;
        const told = yield* store.constraintsRetiredSince(GOAL, 0);
        return {
          afterSplit,
          retired: yield* rowOf(sql, retired.id),
          told: told.map((each) => each.nodePath),
        };
      }),
    );
    expect(read.afterSplit).not.toContain(TEMPLATE);
    expect(read.retired).toBe(`retired node=- path=${TEMPLATE}`);
    expect(read.told).toEqual([TEMPLATE]);

    const each: Record<string, unknown> = {};
    for (const how of ["retire", "delete", "reject", "move"] as const)
      each[how] = await withSeeded((store, sql) =>
        Effect.gen(function* () {
          yield* orders(store);
          const id =
            how === "reject"
              ? (yield* propose(store, { nodePath: TEMPLATE })).id
              : (yield* write(store, TEMPLATE, `Held for ${how}.`)).id;
          if (how === "reject") yield* judge(store, id, "to_operator");
          yield* split(store);
          const held = (yield* paths(store)).includes(TEMPLATE);
          if (how === "retire") yield* store.retireConstraint(T, id);
          if (how === "delete") yield* store.deleteConstraint(T, id);
          if (how === "reject") yield* store.rejectConstraint(T, id, "no");
          // ST3c fix 1, RV-L5: moved off the node it alone held, it leaves it to go.
          if (how === "move")
            yield* store.moveConstraint(T, id, `${HOST}/orders/101`);
          return {
            held,
            after: (yield* paths(store)).includes(TEMPLATE),
            row: yield* rowOf(sql, id),
          };
        }),
      );
    expect(each).toEqual({
      retire: {
        held: true,
        after: false,
        row: `retired node=- path=${TEMPLATE}`,
      },
      delete: { held: true, after: false, row: "deleted" },
      reject: {
        held: true,
        after: false,
        row: `rejected node=- path=${TEMPLATE}`,
      },
      move: { held: true, after: false, row: "approved node=set path=-" },
    });
  });

  test("a gRPC method a rule alone held goes when the rule is retired, with the chain above it nothing else holds (ST3c fix 1, RV-T1: R2)", async () => {
    // A gateway serves the method under a tenant: three tenants make a template, and a split
    // leaves the template's method held by its rule alone.
    const asGrpc = (store: Store, tenant: string) =>
      store.recordAsset(caller(), {
        operationId: nextOperation(),
        kind: "endpoint",
        url: `${BASE}/t/${tenant}/acme.v1.Orders/Get`,
        method: "POST",
        note: "found while testing",
        operation: { protocol: "grpc", key: "/acme.v1.Orders/Get" },
      });
    const METHOD = `${HOST}/t/{id} grpc:/acme.v1.Orders/Get`;
    const read = await withSeeded((store) =>
      Effect.gen(function* () {
        for (const tenant of ["101", "102", "103"])
          yield* asGrpc(store, tenant);
        const rule = yield* write(store, METHOD, "Never Get order 0.");
        yield* store.splitSurfaceTemplate(T, {
          path: `${HOST}/t/{id}`,
          segments: ["101", "102", "103"],
        });
        const held = (yield* paths(store)).filter((path) =>
          path.startsWith(`${HOST}/t/{id}`),
        );
        yield* store.retireConstraint(T, rule.id);
        return {
          held,
          after: (yield* paths(store)).filter((path) =>
            path.startsWith(`${HOST}/t/{id}`),
          ),
        };
      }),
    );
    expect(read.held).toContain(METHOD);
    expect(read.after).toEqual([]);
  });

  test("a split leaves a constraint below the template where it is, with its node", async () => {
    const read = await withSeeded((store) =>
      Effect.gen(function* () {
        yield* endpoint(store, "GET", "/orders/101/items");
        yield* endpoint(store, "GET", "/orders/102/items");
        yield* write(store, `${TEMPLATE}/items`, "Items are read-only.");
        yield* store.splitSurfaceTemplate(T, {
          path: TEMPLATE,
          segments: ["101", "102"],
        });
        return {
          paths: yield* paths(store),
          approved: yield* approvedLines(store),
        };
      }),
    );
    expect(read.approved).toEqual([
      `${TEMPLATE}/items | policy | Items are read-only.`,
    ]);
    expect(read.paths).toContain(`${TEMPLATE}/items`);
    expect(read.paths).toContain(`${HOST}/orders/101/items`);
  });

  test("a merge moves a constraint to the node that survives, with no revision and nobody to tell", async () => {
    const read = await withSeeded((store) =>
      Effect.gen(function* () {
        yield* endpoint(store, "GET", "/shops/north/stock");
        yield* endpoint(store, "GET", "/shops/south/stock");
        yield* write(store, `${HOST}/shops/north`, "North is shared.");
        yield* write(
          store,
          `${HOST}/shops/south/stock`,
          "South stock is live.",
        );
        const revision = yield* store.constraintsRevision(T);
        yield* store.mergeSurfaceNodes(T, {
          paths: [`${HOST}/shops/north`, `${HOST}/shops/south`],
          name: "shop",
        });
        return {
          approved: yield* approvedLines(store),
          revision: [revision, yield* store.constraintsRevision(T)],
          paths: yield* paths(store),
        };
      }),
    );
    expect(read.approved).toEqual([
      `${HOST}/shops/{shop} | policy | North is shared.`,
      `${HOST}/shops/{shop}/stock | policy | South stock is live.`,
    ]);
    expect(read.revision).toEqual([2, 2]);
    expect(read.paths).not.toContain(`${HOST}/shops/north`);
  });
  test("an endpoint declared a gRPC method takes its constraints to the method: a new revision, the running attempts newly reached told, and the old node pruned (ST3b-2 review 1, M1)", async () => {
    const GET = "/acme.v1.Orders/Get";
    const asGrpc = (store: Store, method: string) =>
      store.recordAsset(caller(), {
        operationId: nextOperation(),
        kind: "endpoint",
        url: `${BASE}${GET}`,
        method,
        note: "found while testing",
        operation: { protocol: "grpc", key: GET },
      });
    const read = await withSeeded((store, sql) =>
      Effect.gen(function* () {
        // The same method reached with GET is already declared: its node exists, and a
        // second running attempt names it.
        yield* asGrpc(store, "GET");
        const method = (yield* paths(store)).find((path) =>
          path.endsWith(`grpc:${GET}`),
        );
        yield* seed(store, "attempt-2", "intent-2");
        yield* name(store, sql, "intent-2", [method ?? ""]);
        // POST is a plain endpoint so far, with a rule and a proposal on its node.
        yield* endpoint(store, "POST", GET);
        const operation = `POST ${HOST}${GET}`;
        yield* name(store, sql, "intent-1", [operation]);
        const rule = yield* write(store, operation, "Never Get id 0.");
        yield* propose(store, { nodePath: operation });
        const revision = yield* store.constraintsRevision(T);
        const declared = yield* asGrpc(store, "POST");
        const changes = (
          declared as {
            readonly constraintChanges?: readonly {
              readonly id: string;
              readonly revision: number;
              readonly constraint: { readonly nodePath: string | null };
              readonly notices: readonly {
                readonly attemptId: string;
                readonly what: string;
              }[];
            }[];
          }
        ).constraintChanges;
        return {
          method,
          rule: rule.id,
          revision: [revision, yield* store.constraintsRevision(T)],
          changes: (changes ?? []).map(
            (each) =>
              `${each.id} r${String(each.revision)} @${each.constraint.nodePath ?? "*"} ${each.notices.map((n) => `${n.attemptId}=${n.what}`).join(",")}`,
          ),
          paths: yield* paths(store),
          given: [
            (yield* store.constraintsForIntent(T, "intent-1")).given.map(
              (each) => each.id,
            ),
            (yield* store.constraintsForIntent(T, "intent-2")).given.map(
              (each) => each.id,
            ),
          ],
          read: (yield* store.readConstraints(T, method)).applying.map(
            (each) => each.id,
          ),
          pending: (yield* store.constraintsForButler(T, GOAL)).pending.map(
            (each) => each.nodePath,
          ),
        };
      }),
    );
    expect(read.revision).toEqual([1, 2]);
    // Only the attempt it reaches and did not before is told: the one whose intent moved
    // with it keeps it.
    expect(read.changes).toEqual([
      `${read.rule} r2 @${read.method ?? ""} attempt-2=applies`,
    ]);
    expect(read.given).toEqual([[read.rule], [read.rule]]);
    expect(read.read).toEqual([read.rule]);
    expect(read.pending).toEqual([read.method ?? null]);
    expect(read.paths).not.toContain(`POST ${HOST}${GET}`);
  });

  test("a split keeps a node below the template that holds a constraint, with the constraint on it (ST3b-2 review 1, L4: X10)", async () => {
    const read = await withSeeded((store) =>
      Effect.gen(function* () {
        yield* orders(store);
        yield* write(store, `GET ${TEMPLATE}`, "Read orders slowly.");
        yield* store.splitSurfaceTemplate(T, {
          path: TEMPLATE,
          segments: ["101", "102"],
        });
        return {
          paths: yield* paths(store),
          approved: yield* approvedLines(store),
        };
      }),
    );
    expect(read.approved).toEqual([
      `GET ${TEMPLATE} | policy | Read orders slowly.`,
    ]);
    expect(read.paths).toContain(`GET ${TEMPLATE}`);
    expect(read.paths).toContain(`GET ${HOST}/orders/101`);
  });
});

describe("an attempt that ends constraint_prohibited", () => {
  const end = (
    store: Store,
    by: AttemptCaller,
    over: Record<string, unknown>,
  ) =>
    store.recordAttemptEnd(by, {
      operationId: nextOperation(),
      verdict: "inconclusive",
      reason: "The only way to test this is the DELETE the rule forbids.",
      handoffSummary: "Nothing was sent; the rule stands in the way.",
      ...over,
    });

  test("names an approved constraint of the target, and nothing else names one", async () => {
    const read = await withSeeded((store) =>
      Effect.gen(function* () {
        yield* tree(store);
        yield* seed(store, "attempt-2", "intent-2");
        const rule = yield* write(store, null, "Never send DELETE.");
        const retired = yield* write(store, null, "Old rule.");
        yield* store.retireConstraint(T, retired.id);
        const missing = yield* detailOf(
          end(store, caller(), { inconclusiveReason: "constraint_prohibited" }),
        );
        const misplaced = yield* detailOf(
          end(store, caller(), {
            inconclusiveReason: "rate_limited",
            constraintId: rule.id,
          }),
        );
        const unknown = yield* detailOf(
          end(store, caller(), {
            inconclusiveReason: "constraint_prohibited",
            constraintId: "con_nope",
          }),
        );
        const notStanding = yield* detailOf(
          end(store, caller(), {
            inconclusiveReason: "constraint_prohibited",
            constraintId: retired.id,
          }),
        );
        const still = yield* store.loadAttempt("attempt-1", T);
        const ended = yield* end(store, caller(), {
          inconclusiveReason: "constraint_prohibited",
          constraintId: rule.id,
        });
        // An end that names none is as it always was.
        yield* end(store, caller("attempt-2", "intent-2"), {
          inconclusiveReason: "rate_limited",
        });
        const row = yield* store.loadAttempt("attempt-1", T);
        const other = yield* store.loadAttempt("attempt-2", T);
        const view = yield* store.constraintsView(T);
        const standing = attemptEndOf(
          row ?? {},
          yield* store.constraintRules(T),
        );
        yield* store.deleteConstraint(T, rule.id);
        const after = yield* store.loadAttempt("attempt-1", T);
        const deleted = attemptEndOf(
          after ?? {},
          yield* store.constraintRules(T),
        );
        return {
          missing,
          misplaced,
          unknown,
          notStanding,
          stillRunning: still?.end_at ?? null,
          verdict: ended.verdict,
          row: row?.end_constraint_id,
          other: other?.end_constraint_id,
          blocked: view.approved[0]?.constraints[0]?.blocked,
          standing: standing?.constraint,
          deleted: deleted?.constraint,
          plain: attemptEndOf(other ?? {})?.constraint,
          rule: rule.id,
        };
      }),
    );
    expect(read.missing).toContain("constraint_id is missing");
    expect(read.misplaced).toContain(
      "constraint_id was given with inconclusive_reason rate_limited",
    );
    expect(read.unknown).toContain(
      "'con_nope' is not an approved constraint of this target",
    );
    expect(read.notStanding).toContain("it was retired and no longer applies");
    // Four refusals wrote nothing.
    expect(read.stillRunning).toBeNull();
    expect(read.verdict).toBe("inconclusive");
    expect(read.row).toBe(read.rule);
    expect(read.other).toBeNull();
    expect(read.blocked).toEqual([
      {
        intentId: "intent-1",
        question: "Question of intent-1?",
        goalId: GOAL,
        goalTitle: "Orders are private.",
      },
    ]);
    expect(read.standing).toEqual({
      id: read.rule,
      rule: "Never send DELETE.",
    });
    // The id stays on the attempt; the rule is gone: "a deleted constraint".
    expect(read.deleted).toEqual({ id: read.rule, rule: null });
    expect(read.plain).toBeUndefined();
  });

  test("a retired constraint is told to the goal's next round with the intents it blocked; a deleted one is told to nobody", async () => {
    const read = await withSeeded((store) =>
      Effect.gen(function* () {
        yield* tree(store);
        yield* seed(store, "attempt-2", "intent-2");
        yield* seed(store, "attempt-3", "intent-3", { goalId: "goal-2" });
        const onNode = yield* write(
          store,
          `${HOST}/api/users`,
          "Never send DELETE.",
        );
        const whole = yield* write(store, null, "Never log in as admin.");
        const idle = yield* write(store, null, "Blocked nothing.");
        yield* end(store, caller(), {
          inconclusiveReason: "constraint_prohibited",
          constraintId: onNode.id,
        });
        yield* end(store, caller("attempt-2", "intent-2"), {
          inconclusiveReason: "constraint_prohibited",
          constraintId: whole.id,
        });
        const standing = yield* store.whatChangedSince(GOAL);
        yield* store.retireConstraint(T, onNode.id);
        yield* store.retireConstraint(T, idle.id);
        yield* store.deleteConstraint(T, whole.id);
        const told = yield* store.whatChangedSince(GOAL);
        const other = yield* store.whatChangedSince("goal-2");
        return {
          standing: standing.constraintsRetired,
          told: told.constraintsRetired,
          other: other.constraintsRetired,
          later: yield* store.constraintsRetiredSince(GOAL, Date.now() + 1000),
          onNode: onNode.id,
        };
      }),
    );
    // While it stands, nothing is told.
    expect(read.standing).toBeUndefined();
    // Retired: the one that blocked an intent of this goal, with that intent. The retired
    // one that blocked nothing and the deleted one are not here.
    expect(read.told).toEqual([
      {
        constraintId: read.onNode,
        rule: "Never send DELETE.",
        nodePath: `${HOST}/api/users`,
        intents: [{ intentId: "intent-1", question: "Question of intent-1?" }],
      },
    ]);
    // Another goal's round is told nothing of it: no intent of its own was blocked.
    expect(read.other).toBeUndefined();
    // And a round briefed after the retirement is not told it again.
    expect(read.later).toEqual([]);
  });
});

describe("a goal that ends (ST3c, L6 and item 16)", () => {
  test("a worker still in its ended goal's wind-down proposes: the rule goes to the operator as the goal's end sends one; a paused goal's waits for its butler (ST3c fix 1, RV-L6)", async () => {
    const read = await withSeeded((store, sql) =>
      Effect.gen(function* () {
        const rowOf = (id: string) =>
          Effect.map(
            sql<{
              status: string;
              remark: string | null;
              sent_by: string | null;
            }>`SELECT status, remark, sent_by FROM constraints WHERE id = ${id}`,
            (rows) => rows[0],
          );
        yield* sql`UPDATE goals SET status = 'paused' WHERE id = ${GOAL}`;
        const paused = yield* propose(store, { nodePath: null });
        yield* store.endGoal(
          { callerScope: "host/shop", targetId: T },
          {
            operationId: "op-end",
            goalId: GOAL,
            status: "ended",
            endedBy: "operator",
            reason: "",
          },
        );
        // Its attempt still runs, winding down.
        const attempt = yield* sql<{
          status: string;
        }>`SELECT status FROM attempts WHERE id = 'attempt-1'`;
        const late = yield* propose(store, {
          nodePath: null,
          rule: "The export is rate limited to one a minute.",
        });
        const view = yield* store.constraintsView(T);
        return {
          attempt: attempt[0]?.status,
          paused: paused.status,
          late,
          lateRow: yield* rowOf(late.id),
          waiting: view.waiting.map((row) => [row.id, row.sentBy]),
          withButler: view.withButler,
        };
      }),
    );
    expect(read.attempt).toBe("running");
    expect(read.paused).toBe("pending");
    expect(read.late).toMatchObject({
      status: "operator_review",
      replayed: false,
    });
    expect(read.lateRow).toEqual({
      status: "operator_review",
      remark: "its goal ended before its butler judged it",
      sent_by: "goal_end",
    });
    // Both reach the operator — the paused one went with the goal's end — and none waits
    // for a butler that will not come.
    expect(read.waiting.map(([, sentBy]) => sentBy)).toEqual([
      "goal_end",
      "goal_end",
    ]);
    expect(read.withButler).toBe(0);
  });

  test("its pending proposals go to the operator, saying why, and its waiting notes close; a paused goal's wait, and nothing else moves", async () => {
    const read = await withSeeded((store, sql) =>
      Effect.gen(function* () {
        // goal-2, another goal of the target, with its own proposal: untouched by goal-1's end.
        yield* seed(store, "attempt-8", "intent-8", { goalId: "goal-2" });
        const mine = yield* propose(store, { nodePath: null });
        const theirs = yield* propose(store, {
          nodePath: null,
          rule: "The export is rate limited to one a minute.",
          by: caller("attempt-8", "intent-8"),
        });
        const writer = (goalId: string) => ({
          callerScope: `goal/${goalId}`,
          targetId: T,
          goalId,
        });
        const note = yield* store.sendNote(writer(GOAL), {
          operationId: "note-1",
          text: "Stop testing the export.",
          intentIds: [],
        });
        yield* store.sendNote(writer("goal-2"), {
          operationId: "note-2",
          text: "Look at refunds.",
          intentIds: [],
        });
        // Paused first: a paused goal's proposals and notes wait (accepted in the brief).
        yield* sql`UPDATE goals SET status = 'paused' WHERE id = ${GOAL}`;
        const statusOf = (id: string) =>
          Effect.map(
            sql<{
              status: string;
              remark: string | null;
              sent_by: string | null;
            }>`SELECT status, remark, sent_by FROM constraints WHERE id = ${id}`,
            (rows) => rows[0],
          );
        const paused = yield* statusOf(mine.id);
        yield* store.endGoal(
          { callerScope: "host/shop", targetId: T },
          {
            operationId: "op-end",
            goalId: GOAL,
            status: "ended",
            endedBy: "operator",
            reason: "",
          },
        );
        const notes = yield* sql<{
          goal_id: string;
          state: string;
          outcome_reason: string | null;
        }>`SELECT goal_id, state, outcome_reason FROM planner_notes ORDER BY goal_id`;
        const ended = yield* sql<{
          payload: string;
        }>`SELECT payload FROM events WHERE kind = 'goal.ended'`;
        return {
          paused,
          mine: yield* statusOf(mine.id),
          theirs: yield* statusOf(theirs.id),
          notes,
          noteId: note.noteId,
          event: JSON.parse(ended[0]?.payload ?? "null") as unknown,
          inbox: yield* store.plannerNotes(GOAL),
          // The operator's card says who sent it (0045): the goal's end, not the butler.
          view: (yield* store.constraintsView(T)).waiting.map((row) => ({
            id: row.id,
            sentBy: row.sentBy,
            remark: row.remark,
          })),
          mineId: mine.id,
        };
      }),
    );
    expect(read.paused).toEqual({
      status: "pending",
      remark: null,
      sent_by: null,
    });
    expect(read.mine).toEqual({
      status: "operator_review",
      remark: "its goal ended before its butler judged it",
      sent_by: "goal_end",
    });
    expect(read.theirs).toEqual({
      status: "pending",
      remark: null,
      sent_by: null,
    });
    expect(read.view).toEqual([
      {
        id: read.mineId,
        sentBy: "goal_end",
        remark: "its goal ended before its butler judged it",
      },
    ]);
    expect(read.notes).toEqual([
      {
        goal_id: GOAL,
        state: "goal_ended",
        outcome_reason: "The goal ended before it was acted on.",
      },
      { goal_id: "goal-2", state: "waiting", outcome_reason: null },
    ]);
    expect(read.inbox[0]).toMatchObject({
      state: "goal_ended",
      resolution: null,
    });
    expect(read.event).toMatchObject({
      notesClosed: [read.noteId],
      proposalsToOperator: [expect.any(String)],
    });
  });
});
