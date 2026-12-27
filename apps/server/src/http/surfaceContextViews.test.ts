/**
 * What was reached through a target's hosts, as the browser reads it (round contexts3),
 * against a real SQLite file: one goal's view and the whole target's, a chain, what a
 * dismissal and a withdrawal leave, and what one observation connects.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { ObservationConnectionInput } from "@bit/contracts";
import { Effect } from "effect";

import { multiCaseInput, openStartedGoal } from "../persistence/fixtures";
import {
  ObservationStore,
  operatorScope,
  type AttemptCaller,
} from "../persistence/store";
import { observationConnections, surfaceContexts } from "./surfaceContextViews";

const directories: string[] = [];
afterEach(() => {
  while (directories.length > 0) {
    const directory = directories.pop();
    if (directory !== undefined)
      rmSync(directory, { recursive: true, force: true });
  }
});

type Store = ObservationStore["Service"];
const TARGET = "target-1";
const HOST = { callerScope: operatorScope(TARGET), targetId: TARGET };
const PREVIEWS = "POST lab.test:80/api/previews";
const OUT = "GET lab.test:80/shop/out";

const callerOf = (n: number): AttemptCaller => ({
  _tag: "attempt",
  callerScope: `${TARGET}/attempt-${String(n)}`,
  targetId: TARGET,
  intentId: `intent-${String(n)}`,
  attemptId: `attempt-${String(n)}`,
  harnessSessionId: `ses_${String(n)}`,
  workerId: "worker-1",
  attemptFence: 0,
});
/** The worker of goal-1, and one of goal-2, which neither goal reads of the other. */
const ONE = callerOf(1);
const TWO = callerOf(2);

const withStore = <T, E>(
  use: (store: Store) => Effect.Effect<T, E, ObservationStore>,
) => {
  const directory = mkdtempSync(join(tmpdir(), "bit-context-views-"));
  directories.push(directory);
  return Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const store = yield* ObservationStore;
        for (const [caller, goalId] of [
          [ONE, "goal-1"],
          [TWO, "goal-2"],
        ] as const) {
          yield* openStartedGoal(store, HOST, {
            operationId: `open-${goalId}`,
            goalId,
            title: `Title of ${goalId}`,
          });
          yield* store.seedAttempt({
            targetId: TARGET,
            goalId,
            goal: "Orders are private.",
            intentId: caller.intentId,
            question: "Does the preview fetch what it is told to?",
            attemptId: caller.attemptId,
            workerId: "worker-1",
            harnessInstanceId: "pi",
            providerId: "openai",
            modelId: "gpt-5.6-luna",
            modelOptions: null,
            harnessSessionId: null,
          });
        }
        return yield* use(store);
      }).pipe(
        Effect.provide(ObservationStore.layer(join(directory, "hunt.sqlite"))),
      ),
    ),
  );
};

let operation = 0;
const inputOf = (
  connections: readonly ObservationConnectionInput[],
  claim: string,
) =>
  multiCaseInput({
    operationId: `op-${String((operation += 1))}`,
    testedClaim: claim,
    outcome: "positive",
    assets: [PREVIEWS, OUT].map((node) => ({
      url: `http://${node.split(" ")[1] ?? ""}`,
      method: node.split(" ")[0] ?? "",
      relation: "tested",
    })),
    connections,
  });
const record = (
  store: Store,
  claim: string,
  connections: readonly ObservationConnectionInput[],
  caller = ONE,
) =>
  Effect.map(
    store.recordObservation(caller, inputOf(connections, claim)),
    (result) => ({
      id: result.observationId,
      contextId: result.connections?.[0]?.context ?? "",
    }),
  );

const room = (
  more: Partial<ObservationConnectionInput> = {},
): ObservationConnectionInput => ({
  via: PREVIEWS,
  kind: "internal_service",
  name: "print room",
  address: "http://127.0.0.1:4310",
  shows: "reached",
  ...more,
});

describe("what was reached through a host", () => {
  test("one goal's view: state, way in by path, what was reached, one line per observation with the strongest it showed, newest first; a service behind it names the one in front", async () => {
    const read = await withStore((store) =>
      Effect.gen(function* () {
        const first = yield* record(store, "first", [
          room({ resource: "GET /tags/{id}" }),
          room({ shows: "impact", resource: "GET /tags/7" }),
        ]);
        const second = yield* record(store, "second", [
          room({ context: first.contextId, resource: "GET /tags/{id}" }),
          {
            via: first.contextId,
            kind: "internal_service",
            name: "database",
            shows: "suggests",
            resource: "a table",
          },
        ]);
        return {
          first,
          second,
          view: yield* surfaceContexts(store, TARGET, "goal-1"),
          own: yield* observationConnections(store, TARGET, second.id),
        };
      }),
    );
    expect(read.view.goalId).toBe("goal-1");
    const [front, behind] = read.view.contexts;
    expect({ ...front, waysIn: undefined }).toEqual({
      contextId: read.first.contextId,
      kind: "internal_service",
      name: "print room",
      address: "127.0.0.1:4310",
      behind: { path: "lab.test:80" },
      status: "observed",
      impact: "demonstrated",
      reached: ["GET /tags/{id}", "GET /tags/7"],
      waysIn: undefined,
      permission: {
        own: null,
        holds: "report_only",
        because: "target",
        history: [],
      },
    } as never);
    expect(front?.waysIn).toHaveLength(1);
    expect(front?.waysIn[0]?.from).toEqual({ path: PREVIEWS });
    expect(
      front?.waysIn[0]?.observations.map((each) => [
        each.claim,
        each.shows,
        each.goalTitle,
        each.dismissed,
        each.withdrawn,
      ]),
    ).toEqual([
      ["second", "reached", "Title of goal-1", null, null],
      ["first", "impact", "Title of goal-1", null, null],
    ]);
    expect(behind).toMatchObject({
      name: "database",
      address: null,
      behind: { contextId: read.first.contextId },
      status: "suspected",
      impact: "unknown",
      // Only pointed to: nothing was reached there.
      reached: [],
      waysIn: [{ from: { contextId: read.first.contextId } }],
    });
    expect(read.own).toEqual([
      {
        contextId: read.first.contextId,
        name: "print room",
        shows: "reached",
        resource: "GET /tags/{id}",
        through: { path: PREVIEWS },
        withdrawnReason: null,
      },
      {
        contextId: behind?.contextId ?? "",
        name: "database",
        shows: "suggests",
        resource: "a table",
        through: { contextId: read.first.contextId, name: "print room" },
        withdrawnReason: null,
      },
    ]);
  });

  test("one that only another goal's observations speak of has no status in this goal's view, and neither has its way in; the whole target takes every goal's", async () => {
    const read = await withStore((store) =>
      Effect.gen(function* () {
        const { contextId } = yield* record(store, "theirs", [room()], TWO);
        const theirs = yield* surfaceContexts(store, TARGET, "goal-1");
        yield* record(store, "mine", [
          room({ context: contextId, via: OUT, shows: "suggests" }),
        ]);
        return {
          theirs,
          mine: yield* surfaceContexts(store, TARGET, "goal-1"),
          whole: yield* surfaceContexts(store, TARGET, null),
        };
      }),
    );
    expect(read.theirs.contexts[0]).toMatchObject({
      name: "print room",
      address: "127.0.0.1:4310",
      status: null,
      impact: null,
      reached: [],
      waysIn: [{ from: { path: PREVIEWS }, status: null, observations: [] }],
    });
    expect(read.mine.contexts[0]).toMatchObject({
      status: "suspected",
      impact: "unknown",
      waysIn: [{ status: null, observations: [] }, { status: "suspected" }],
    });
    expect(read.whole.goalId).toBeNull();
    expect(read.whole.contexts[0]).toMatchObject({
      status: "observed",
      waysIn: [
        {
          status: "observed",
          observations: [{ claim: "theirs", goalTitle: "Title of goal-2" }],
        },
        {
          status: "suspected",
          observations: [{ claim: "mine", goalTitle: "Title of goal-1" }],
        },
      ],
    });
  });

  test("a goal that reads another takes its evidence too, and no longer once the link is gone", async () => {
    const read = await withStore((store) =>
      Effect.gen(function* () {
        yield* record(store, "theirs", [room()], TWO);
        const seenBy = surfaceContexts(store, TARGET, "goal-1");
        yield* store.linkGoalRead(TARGET, "goal-1", "goal-2");
        const linked = yield* seenBy;
        yield* store.unlinkGoalRead(TARGET, "goal-1", "goal-2");
        return { linked, unlinked: yield* seenBy };
      }),
    );
    expect(read.linked.contexts[0]).toMatchObject({
      status: "observed",
      waysIn: [
        {
          status: "observed",
          observations: [{ claim: "theirs", goalTitle: "Title of goal-2" }],
        },
      ],
    });
    expect(read.unlinked.contexts[0]).toMatchObject({ status: null });
  });

  test.each([
    { first: "impact", second: "reached", take: 0, impact: "unknown" },
    { first: "impact", second: "reached", take: 1, impact: "demonstrated" },
  ] as const)(
    "an observation with $first on one endpoint and $second on another, part $take withdrawn, the two merged: it still stands, for what is left",
    async ({ first, second, take, impact }) => {
      const nodes = ["north", "south"].map((at) => `GET lab.test:80/s/${at}/p`);
      const read = await withStore((store) =>
        Effect.gen(function* () {
          const { observationId } = yield* store.recordObservation(ONE, {
            ...inputOf(
              [first, second].map((shows, at) =>
                room({ via: nodes[at] ?? "", context: "new", shows }),
              ),
              "both",
            ),
            assets: nodes.map((node) => ({
              url: `http://${node.slice(4)}`,
              method: "GET",
              relation: "tested" as const,
            })),
          });
          const before = yield* surfaceContexts(store, TARGET, "goal-1");
          const withdraw = (relationshipId: string, reason: string) =>
            store.withdrawConnection(HOST, {
              relationshipId,
              observationId,
              reason,
            });
          yield* withdraw(
            before.contexts[0]?.waysIn.find(
              (way) => "path" in way.from && way.from.path === nodes[take],
            )?.relationshipId ?? "",
            "Not this one.",
          );
          yield* store.mergeSurfaceNodes(TARGET, {
            paths: ["lab.test:80/s/north", "lab.test:80/s/south"],
            name: "shop",
          });
          const merged = yield* surfaceContexts(store, TARGET, "goal-1");
          yield* withdraw(
            merged.contexts[0]?.waysIn[0]?.relationshipId ?? "",
            "Nor the other.",
          );
          return {
            merged,
            after: yield* surfaceContexts(store, TARGET, "goal-1"),
          };
        }),
      );
      expect(read.merged.contexts[0]).toMatchObject({
        status: "observed",
        impact,
        waysIn: [
          {
            status: "observed",
            observations: [
              { shows: take === 0 ? second : first, withdrawn: null },
            ],
          },
        ],
      });
      expect(read.merged.contexts[0]?.waysIn).toHaveLength(1);
      // Only with all of it taken back is it withdrawn.
      const [after] = read.after.contexts[0]?.waysIn ?? [];
      expect(after?.status).toBe("unproven");
      expect(after?.observations[0]?.withdrawn).not.toBeNull();
    },
  );

  test("a withdrawn observation stays listed with its reason and stops counting; a dismissed one says who and why; a waiting positive says so and counts", async () => {
    const read = await withStore((store) =>
      Effect.gen(function* () {
        const taken = yield* record(store, "taken", [
          room({ resource: "GET /a" }),
        ]);
        const claim = yield* store.beginTriage(
          ONE,
          inputOf([room({ context: taken.contextId })], "waiting"),
        );
        if (claim._tag !== "started") throw new Error(claim._tag);
        yield* store.settleTriage(claim.triageId, {
          status: "pending",
          cause: "timed_out",
          reason: null,
        });
        const relationshipId =
          (yield* store.targetContexts(TARGET))[0]?.waysIn[0]?.relationshipId ??
          "";
        const done = yield* store.withdrawConnection(HOST, {
          relationshipId,
          observationId: taken.id,
          reason: " the shop's own copy ",
        });
        const waiting = yield* surfaceContexts(store, TARGET, "goal-1");
        yield* store.resolvePendingTriage(claim.triageId, {
          status: "dismissed",
          decidedBy: "operator",
          reason: "It was cached.",
        });
        return {
          done,
          taken,
          waiting,
          after: yield* surfaceContexts(store, TARGET, "goal-1"),
          own: yield* observationConnections(store, TARGET, taken.id),
        };
      }),
    );
    expect(read.done.contextId).toBe(read.taken.contextId);
    const listed = (view: typeof read.after) =>
      view.contexts[0]?.waysIn[0]?.observations;
    expect(read.waiting.contexts[0]).toMatchObject({
      status: "observed",
      reached: [],
    });
    expect(listed(read.waiting)).toMatchObject([
      { claim: "waiting", waiting: true, dismissed: null },
      {
        claim: "taken",
        waiting: false,
        withdrawn: {
          at: read.done.withdrawnAt,
          reason: "the shop's own copy",
        },
      },
    ]);
    expect(read.after.contexts[0]).toMatchObject({
      status: "unproven",
      impact: "unknown",
    });
    expect(listed(read.after)?.[0]).toMatchObject({
      claim: "waiting",
      waiting: false,
      dismissed: { decidedBy: "operator", reason: "It was cached." },
      withdrawn: null,
    });
    expect(read.own[0]?.withdrawnReason).toBe("the shop's own copy");
  });

  test("what holds is sent beside a service's own option, where the one in front or the scope decides otherwise", async () => {
    const view = await withStore((store) =>
      Effect.gen(function* () {
        const { contextId } = yield* record(store, "first", [room()]);
        yield* record(store, "second", [
          {
            via: contextId,
            kind: "internal_service",
            name: "database",
            shows: "suggests",
          },
          room({
            context: "new",
            name: "status board",
            address: "http://10.0.0.12:8080",
          }),
        ]);
        const ids = new Map(
          (yield* surfaceContexts(store, TARGET, null)).contexts.map((each) => [
            each.name,
            each.contextId,
          ]),
        );
        const set = (
          name: string | null,
          option: "full_access" | "report_only" | "excluded",
        ) =>
          store.setServicePermission(TARGET, {
            contextId: name === null ? null : (ids.get(name) ?? ""),
            option,
            by: { by: "operator" },
          });
        yield* set(null, "full_access");
        yield* set("database", "full_access");
        yield* set("print room", "excluded");
        yield* set("status board", "report_only");
        yield* store.addScopeEntry(HOST, {
          effect: "out",
          kind: "host",
          value: "10.0.0.12",
          source: "operator",
        });
        return yield* surfaceContexts(store, TARGET, null);
      }),
    );
    expect(view.target.option).toBe("full_access");
    expect(
      Object.fromEntries(
        view.contexts.map(({ name, permission }) => [
          name,
          `${String(permission.own)}: ${permission.holds} ${permission.because}`,
        ]),
      ),
    ).toEqual({
      "print room": "excluded: excluded own",
      database: "full_access: excluded front",
      "status board": "report_only: excluded scope_out",
    });
  });

  test("a target with none answers an empty list", async () => {
    const read = await withStore((store) =>
      surfaceContexts(store, TARGET, null),
    );
    expect(read).toEqual({
      goalId: null,
      target: { option: "report_only", lastSet: null },
      contexts: [],
    });
  });
});
