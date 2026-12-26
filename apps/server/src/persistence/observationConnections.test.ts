/**
 * What an observation reached through its assets (execution contexts, step 2), against a
 * real SQLite file: `connections` from submission through triage to the receipt, the loopback
 * rule, withdrawal, and how a context's state is worked out.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  contextStateOf,
  loopbackRefusalOf,
  type ConnectionShows,
  type ObservationConnectionInput,
  type ObservationOutcome,
  type RecordObservationResult,
  FINDING_REACHED_GUIDANCE,
} from "@bit/contracts";
import { Effect, Layer, Result } from "effect";
import { SqlClient } from "effect/sql";

import type { StoredContext } from "./contextStore";
import { multiCaseInput } from "./fixtures";
import { sqliteLayer } from "./sql";
import { ObservationStore, type AttemptCaller } from "./store";

const directories: string[] = [];
afterEach(() => {
  while (directories.length > 0) {
    const directory = directories.pop();
    if (directory !== undefined)
      rmSync(directory, { recursive: true, force: true });
  }
});

const TARGET = "target-1";
const HOST = { callerScope: `${TARGET}/operator`, targetId: TARGET };
const PREVIEWS = "POST lab.test:80/api/previews";
const OTHER = "GET lab.test:80/api/exports";
const LOOP = "http://127.0.0.1:4310";

const callerOf = (targetId: string, n: number): AttemptCaller => ({
  _tag: "attempt",
  callerScope: `${targetId}/attempt-${String(n)}`,
  targetId,
  intentId: `intent-${String(n)}`,
  attemptId: `attempt-${String(n)}`,
  harnessSessionId: `ses_${String(n)}`,
  workerId: "worker-1",
  attemptFence: 0,
});
/** Two workers of one goal, one of another goal, and one of another target. */
const ONE = callerOf(TARGET, 1);
const TWO = callerOf(TARGET, 2);
const OTHER_GOAL = callerOf(TARGET, 3);
const ELSEWHERE = callerOf("target-2", 4);

let operation = 0;
const nextOperation = () => `op-${String((operation += 1))}`;

type Asset = {
  readonly url: string;
  readonly method?: string;
  readonly relation: "tested" | "used";
};
/** `METHOD host/path`, or a host alone. */
const entry = (text: string): Asset => {
  const [method, rest] = text.includes(" ")
    ? text.split(" ")
    : [undefined, text];
  return {
    url: `http://${rest ?? ""}`,
    ...(method === undefined ? {} : { method }),
    relation: "tested",
  };
};

const room = (
  more: Partial<ObservationConnectionInput> = {},
): ObservationConnectionInput => ({
  via: PREVIEWS,
  kind: "internal_service",
  name: "print room",
  shows: "reached",
  ...more,
});
const files = (more: Partial<ObservationConnectionInput> = {}) =>
  room({ kind: "file_server", name: "app files", ...more });

const makeKit = (
  store: ObservationStore["Service"],
  sql: SqlClient.SqlClient,
) => {
  const inputOf = (
    connections: readonly ObservationConnectionInput[],
    more: Partial<Parameters<typeof multiCaseInput>[0]> & {
      readonly over?: readonly string[];
    } = {},
  ) => {
    const { over, ...rest } = more;
    const operationId = rest.operationId ?? nextOperation();
    return multiCaseInput({
      testedClaim: `claim ${operationId}`,
      assets: (over ?? [PREVIEWS]).map(entry),
      connections,
      ...rest,
      operationId,
    });
  };
  /** Recorded at once, as a positive is where no triager runs. */
  const record = (
    connections: readonly ObservationConnectionInput[],
    more: Parameters<typeof inputOf>[1] & {
      readonly caller?: AttemptCaller;
    } = {},
  ) => {
    const { caller, ...rest } = more;
    return store.recordObservation(caller ?? ONE, inputOf(connections, rest));
  };
  const begin = (
    connections: readonly ObservationConnectionInput[],
    more: Parameters<typeof record>[1] = {},
  ) =>
    Effect.gen(function* () {
      const { caller, ...rest } = more;
      const input = inputOf(connections, rest);
      const begun = yield* store.beginTriage(caller ?? ONE, input);
      if (begun._tag !== "started")
        return yield* Effect.die(new Error(`not started: ${begun._tag}`));
      return { triageId: begun.triageId, input };
    });
  const settle = (
    triageId: string,
    outcome: Parameters<typeof store.settleTriage>[1] = {
      status: "valid",
      reason: "holds",
    },
    kept?: string,
  ) =>
    Effect.gen(function* () {
      const settled = yield* store.settleTriage(triageId, outcome, kept);
      if (settled._tag !== "recorded")
        return yield* Effect.die(new Error(`not recorded: ${settled._tag}`));
      return settled.result;
    });
  /** The contexts as lines: `name kind address: status, impact [evidence]`. */
  const lines = Effect.gen(function* () {
    const byId = new Map(
      (yield* store.surfaceTree(TARGET)).map((node) => [
        node.nodeId,
        node.path,
      ]),
    );
    const all = yield* store.targetContexts(TARGET);
    const named = (from: StoredContext["vantage"]) =>
      "nodeId" in from
        ? (byId.get(from.nodeId) ?? "?")
        : (all.find((each) => each.contextId === from.contextId)?.name ?? "?");
    return all.map((context) => {
      const state = contextStateOf(context);
      const ways = context.waysIn.map(
        (way) =>
          `${named(way.from)}: ${way.evidence
            .map((each) =>
              [
                each.shows,
                ...(each.resource === null ? [] : [each.resource]),
              ].join(" "),
            )
            .join(", ")}`,
      );
      return `${context.name} @${context.address ?? "?"} ${state.status}/${state.impact} <- ${ways.sort().join(" | ")}`;
    });
  });
  const counts = Effect.map(
    sql<{ n: number }>`SELECT
        (SELECT COUNT(*) FROM observations) + (SELECT COUNT(*) FROM observation_triage)
        + (SELECT COUNT(*) FROM assets) + (SELECT COUNT(*) FROM execution_contexts) AS n`,
    (rows) => Number(rows[0]?.n),
  );
  return { store, sql, inputOf, record, begin, settle, lines, counts };
};
type Kit = ReturnType<typeof makeKit>;

const withKit = <T, E>(
  use: (kit: Kit) => Effect.Effect<T, E, SqlClient.SqlClient>,
): Promise<T> => {
  const directory = mkdtempSync(join(tmpdir(), "bit-connections-"));
  directories.push(directory);
  return Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const store = yield* ObservationStore;
        const sql = yield* SqlClient.SqlClient;
        for (const [caller, goal] of [
          [ONE, "goal-1"],
          [TWO, "goal-1"],
          [OTHER_GOAL, "goal-2"],
          [ELSEWHERE, "goal-3"],
        ] as const)
          yield* store.seedAttempt({
            targetId: caller.targetId,
            goalId: goal,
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
        return yield* use(makeKit(store, sql));
      }).pipe(
        Effect.provide(
          ObservationStore.layerWithClient.pipe(
            Layer.provideMerge(sqliteLayer(join(directory, "hunt.sqlite"))),
          ),
        ),
      ),
    ),
  );
};

/** The sentence a call was refused with, or "recorded". */
const said = <T, E, R>(effect: Effect.Effect<T, E, R>) =>
  Effect.map(Effect.result(effect), (result) =>
    Result.isFailure(result)
      ? (result.failure as unknown as { detail: string }).detail
      : "recorded",
  );
const REFUSED_END =
  ". Nothing was recorded: fix or drop that connection and send the observation again under the same operation_id";
const idOf = (result: RecordObservationResult, index = 0) =>
  result.connections?.[index]?.context ?? "";

describe("one call", () => {
  test("a call without connections answers none; null and empty are none", async () => {
    const read = await withKit(({ record, lines }) =>
      Effect.gen(function* () {
        const without = yield* record([]);
        return { without, lines: yield* lines };
      }),
    );
    expect("connections" in read.without).toBe(false);
    expect(read.lines).toEqual([]);
  });

  test("records what it reached, on a way in this very call makes, and answers its id; a second worker names the id", async () => {
    const read = await withKit(({ record, lines }) =>
      Effect.gen(function* () {
        const first = yield* record([
          room({ address: LOOP, shows: "impact", resource: "GET /tags/{id}" }),
        ]);
        const second = yield* record(
          [
            room({
              context: idOf(first),
              kind: undefined,
              name: undefined,
            } as never),
          ],
          { caller: TWO },
        );
        return { first, second, lines: yield* lines };
      }),
    );
    expect(read.first.connections).toEqual([
      {
        context: idOf(read.first),
        kind: "internal_service",
        name: "print room",
        created: true,
      },
    ]);
    expect(idOf(read.first)).toStartWith("ctx_");
    expect(read.second.connections).toEqual([
      {
        context: idOf(read.first),
        kind: "internal_service",
        name: "print room",
        created: false,
      },
    ]);
    expect(read.lines).toEqual([
      `print room @127.0.0.1:4310 observed/demonstrated <- ${PREVIEWS}: impact GET /tags/{id}, reached`,
    ]);
  });

  test("entries through one way in with one kind and name are one context, whatever the case of the name; the receipt gives the id for each", async () => {
    const read = await withKit(({ record, lines }) =>
      Effect.gen(function* () {
        const result = yield* record([
          files({ resource: "/etc/passwd" }),
          files({ name: " App  files", resource: "/etc/hosts" }),
          files({ name: undefined, kind: undefined, resource: "/x" } as never),
        ]);
        return { result, lines: yield* lines };
      }),
    );
    expect(
      new Set(read.result.connections?.map((each) => each.context)).size,
    ).toBe(1);
    expect(read.result.connections?.map((each) => each.created)).toEqual([
      true,
      false,
      false,
    ]);
    expect(read.lines).toEqual([
      `app files @? observed/unknown <- ${PREVIEWS}: reached /etc/passwd, reached /etc/hosts, reached /x`,
    ]);
  });

  test("an entry with an id or an address is taken first, so one without joins it wherever it stands", async () => {
    const read = await withKit(({ record, lines }) =>
      Effect.gen(function* () {
        const result = yield* record([
          room({ resource: "/a" }),
          room({ address: LOOP, resource: "/b" }),
        ]);
        return { result, lines: yield* lines };
      }),
    );
    expect(idOf(read.result, 0)).toBe(idOf(read.result, 1));
    expect(read.lines).toEqual([
      `print room @127.0.0.1:4310 observed/unknown <- ${PREVIEWS}: reached /a, reached /b`,
    ]);
  });

  test('"new" on a later one makes another; two addresses are two; another kind or name without "new" is refused, and so is one that fits two', async () => {
    const at = async (connections: readonly ObservationConnectionInput[]) =>
      withKit(({ record, lines, counts }) =>
        Effect.gen(function* () {
          const before = yield* counts;
          const answer = yield* said(record(connections));
          return {
            answer,
            wrote: (yield* counts) !== before,
            names: (yield* lines).map((line) => line.split(" <-")[0]),
          };
        }),
      );
    expect(await at([room(), room({ context: "new" })])).toEqual({
      answer: "recorded",
      wrote: true,
      names: [
        "print room @? observed/unknown",
        "print room @? observed/unknown",
      ],
    });
    expect(
      (await at([room({ address: "10.0.0.1:80" }), room({ address: LOOP })]))
        .names,
    ).toEqual([
      "print room @10.0.0.1:80 observed/unknown",
      "print room @127.0.0.1:4310 observed/unknown",
    ]);
    // On whichever of the two it stands.
    for (const pair of [
      [room(), files({ context: "new" })],
      [room({ context: "new" }), files()],
    ])
      expect((await at(pair)).names).toHaveLength(2);
    for (const second of [files(), room({ name: "admin" })])
      expect(await at([room(), second])).toEqual({
        answer: `connections[1]: it goes through the same way in as connections[0] with another kind or name, and does not say whether it is something else: send context: "new" on it when it is, or the same kind and name when it is not${REFUSED_END}`,
        wrote: false,
        names: [],
      });
    expect(
      (await at([room(), room({ context: "new" }), room()])).answer,
    ).toContain("it could mean connections[0] or connections[1]");
  });

  test("a service sent twice is one, by its address or its id and under either name: an entry that gives neither joins it, and one with the address alone needs no name", async () => {
    const triaged = async (
      connections: (
        known: string,
      ) => readonly Partial<ObservationConnectionInput>[],
      known?: Partial<ObservationConnectionInput>,
    ) =>
      withKit(({ record, begin, settle, lines }) =>
        Effect.gen(function* () {
          const first =
            known === undefined ? undefined : yield* record([room(known)]);
          // As a decoded call has it: what an entry leaves out is absent, not undefined.
          const sent = connections(first === undefined ? "" : idOf(first)).map(
            (each) =>
              JSON.parse(
                JSON.stringify(room(each)),
              ) as ObservationConnectionInput,
          );
          const { triageId } = yield* begin(sent);
          const settled = yield* settle(triageId);
          return {
            contexts: settled.connections?.length,
            left: settled.connectionsLeftOut,
            lines: (yield* lines).length,
          };
        }),
      );
    const one = { contexts: 3, left: undefined, lines: 1 };
    expect(
      await triaged(() => [{ address: LOOP }, { address: LOOP }, {}]),
    ).toEqual(one);
    expect(
      await triaged((id) => [{ context: id }, { context: id }, {}], {}),
    ).toEqual(one);
    // Known as the print room, called something else here.
    expect(
      await triaged(
        () => [
          { address: LOOP, name: "tag service" },
          { name: "tag service" },
          { name: "print room" },
        ],
        { address: LOOP },
      ),
    ).toEqual(one);
    expect(
      await triaged(() => [
        { address: LOOP },
        { address: LOOP, name: undefined, kind: undefined } as never,
        { address: LOOP, name: "tag service" },
      ]),
    ).toEqual(one);
  });

  test("a name one entry gives a service holds for it behind another way in of the same call", async () => {
    const read = await withKit(({ record, begin, settle, lines }) =>
      Effect.gen(function* () {
        // Something else is known there, so an entry that joined nothing would be asked which.
        yield* record([files({ via: OTHER })], { over: [OTHER] });
        const { triageId } = yield* begin(
          [
            room({ address: LOOP }),
            room({ via: OTHER, address: LOOP, name: "tag service" }),
            room({ via: OTHER }),
          ],
          { over: [PREVIEWS, OTHER] },
        );
        const settled = yield* settle(triageId);
        return { left: settled.connectionsLeftOut, lines: yield* lines };
      }),
    );
    expect(read.left).toBeUndefined();
    expect(read.lines).toHaveLength(2);
  });

  test("the receipt answers in the order sent, whichever entry was taken first", async () => {
    const result = await withKit(({ record }) =>
      record([files(), room({ address: LOOP, context: "new" })]),
    );
    expect(result.connections?.map((each) => each.name)).toEqual([
      "app files",
      "print room",
    ]);
  });

  test("one address behind two hosts is two services, and each is held to its own way in", async () => {
    const SHOP = "GET shop.test:80/api/tags";
    const read = await withKit(({ record, lines }) =>
      Effect.gen(function* () {
        const over = [PREVIEWS, SHOP];
        const sent = [
          room({ address: LOOP }),
          room({ via: SHOP, address: LOOP }),
        ];
        yield* record(sent, { over });
        const two = yield* lines;
        // Something without an address is known behind the second one only.
        yield* record([files({ via: OTHER })], { over: [OTHER] });
        const held = yield* said(
          record(
            [
              room({ via: SHOP, address: "10.0.0.8:80", context: "new" }),
              room({ via: OTHER, address: "10.0.0.8:80" }),
            ],
            { over: [OTHER, SHOP] },
          ),
        );
        return { two, held };
      }),
    );
    expect(read.two).toEqual([
      `print room @127.0.0.1:4310 observed/unknown <- ${PREVIEWS}: reached`,
      `print room @127.0.0.1:4310 observed/unknown <- ${SHOP}: reached`,
    ]);
    expect(read.held).toStartWith(
      "connections[1]: this way in already reaches",
    );
  });

  test("each word goes with one outcome", async () => {
    const outcomes: readonly ObservationOutcome[] = [
      "positive",
      "negative",
      "inconclusive",
    ];
    const words: readonly ConnectionShows[] = [
      "suggests",
      "reached",
      "impact",
      "not_reached",
    ];
    const answers = await withKit(({ record }) =>
      Effect.forEach(outcomes, (outcome) =>
        Effect.forEach(words, (shows) =>
          Effect.map(
            said(
              record([room({ shows, context: "new" })], {
                outcome,
                ...(outcome === "inconclusive"
                  ? { inconclusiveReason: "tooling_failure" as const }
                  : {}),
              }),
            ),
            (answer) => answer.replace(/^connections\[0\]: (.*?),.*$/u, "$1"),
          ),
        ),
      ),
    );
    expect(answers).toEqual([
      [
        "recorded",
        "recorded",
        "recorded",
        "not_reached goes with a negative outcome",
      ],
      [
        ...["suggests", "reached", "impact"].map(
          (each) => `${each} goes with a positive outcome`,
        ),
        "recorded",
      ],
      words.map(
        () => "an inconclusive observation decided nothing about a way in",
      ),
    ]);
  });

  test("a way in is a node on a listed url, in any spelling node takes, or a recorded context; a refusal names what it takes", async () => {
    const read = await withKit(({ record, lines }) =>
      Effect.gen(function* () {
        const first = yield* record([
          room({ via: "lab.test:80", address: LOOP }),
        ]);
        // The raw path of an endpoint whose id folds into a template.
        const raw = yield* record(
          [files({ via: "GET lab.test:80/api/users/41" })],
          { over: ["GET lab.test:80/api/users/41"] },
        );
        const chained = yield* record([
          room({ via: idOf(first), name: "ledger", address: "10.0.0.7:80" }),
        ]);
        const stray = yield* said(
          record([room({ via: "POST lab.test:80/api/other" })]),
        );
        const unknown = yield* said(record([room({ via: "ctx_nobody" })]));
        return { raw, chained, stray, unknown, lines: yield* lines };
      }),
    );
    expect(read.lines).toEqual([
      "print room @127.0.0.1:4310 observed/unknown <- lab.test:80: reached",
      "app files @? observed/unknown <- GET lab.test:80/api/users/{id}: reached",
      "ledger @10.0.0.7:80 observed/unknown <- print room: reached",
    ]);
    expect(read.stray).toBe(
      `connections[0]: via 'POST lab.test:80/api/other' is not on the path of a url this observation lists. It takes the ctx_… id of a recorded service, or one of: lab.test:80; lab.test:80/api; lab.test:80/api/previews; POST lab.test:80/api/previews${REFUSED_END}`,
    );
    expect(read.unknown).toContain("'ctx_nobody' is no context of this target");
  });

  test("node and via take a node written as the URL that was sent", async () => {
    const read = await withKit(({ record, lines, store }) =>
      Effect.gen(function* () {
        const result = yield* record(
          [room({ via: "POST  http://LAB.test/api/previews" })],
          { node: "POST http://lab.test/api/previews" },
        );
        yield* record([files({ via: "https://lab.test/api" })], {
          assets: [
            {
              url: "https://lab.test/api/x",
              method: "GET",
              relation: "tested",
            },
          ],
          node: "GET https://lab.test/api/x",
        });
        // Only the scheme is forgiven: another port is another host.
        const stray = yield* said(
          record([room({ via: "POST http://lab.test:81/api/previews" })]),
        );
        const about = yield* store.surfaceTree(TARGET);
        return { result, stray, lines: yield* lines, nodes: about.length };
      }),
    );
    expect(read.result.placed).toContain(PREVIEWS);
    expect(read.lines).toEqual([
      `print room @? observed/unknown <- ${PREVIEWS}: reached`,
      "app files @? observed/unknown <- lab.test:443/api: reached",
    ]);
    expect(read.stray).toStartWith(
      "connections[0]: via 'POST lab.test:81/api/previews' is not on the path",
    );
  });

  test("a context of another target is unknown, and a way in that already reaches some lists at most ten", async () => {
    const read = await withKit(({ record }) =>
      Effect.gen(function* () {
        const theirs = yield* record([room()], { caller: ELSEWHERE });
        const foreign = yield* said(record([room({ context: idOf(theirs) })]));
        for (let n = 0; n < 12; n += 1)
          yield* record([room({ context: "new", name: `s${String(n)}` })]);
        return { foreign, many: yield* said(record([room()])) };
      }),
    );
    expect(read.foreign).toContain("is no context of this target");
    expect(read.many.match(/ctx_/gu)).toHaveLength(10);
    expect(read.many).toContain(" and 2 more: send that context's id");
  });
});

describe("a positive goes through its check", () => {
  test("a connection that breaks a rule is refused before a triage run is spent; one that fits is written when the triage settles, and a retry replays the receipt", async () => {
    const read = await withKit(
      ({ store, begin, settle, inputOf, lines, counts }) =>
        Effect.gen(function* () {
          const before = yield* counts;
          const refused = yield* said(
            store.beginTriage(ONE, inputOf([room({ address: "nowhere" })])),
          );
          const untouched = (yield* counts) === before;
          const begun = yield* begin([room({ address: LOOP })]);
          const meanwhile = yield* lines;
          const result = yield* settle(begun.triageId);
          const again = yield* store.beginTriage(ONE, begun.input);
          return {
            refused,
            untouched,
            meanwhile,
            result,
            again,
            lines: yield* lines,
          };
        }),
    );
    expect(read.refused).toStartWith(
      "connections[0]: the address 'nowhere' names no port",
    );
    expect(read.untouched).toBe(true);
    expect(read.meanwhile).toEqual([]);
    expect(read.result.connections).toHaveLength(1);
    expect(read.again).toEqual({
      _tag: "replayed",
      result: { ...read.result, replayed: true },
    });
    expect(read.lines).toHaveLength(1);
  });

  test("a positive waiting for its check counts and is marked; dismissing it takes its proof back", async () => {
    const read = await withKit(({ store, begin, settle, lines }) =>
      Effect.gen(function* () {
        const { triageId } = yield* begin([room({ shows: "impact" })]);
        yield* settle(triageId, {
          status: "pending",
          cause: "timed_out",
          reason: null,
        });
        const waiting = (yield* store.targetContexts(TARGET)).map(
          (each) => each.waysIn[0]?.evidence[0]?.waiting,
        );
        const before = yield* lines;
        yield* store.resolvePendingTriage(triageId, {
          status: "dismissed",
          decidedBy: "operator",
          reason: "The lab's own page.",
        });
        return { waiting, before, after: yield* lines };
      }),
    );
    expect(read.waiting).toEqual([true]);
    expect(read.before[0]).toContain("observed/demonstrated");
    expect(read.after[0]).toContain("unproven/unknown");
  });

  test("two positives of one worker checked at once are one context, and the second one's receipt says so; those of two workers stay two", async () => {
    const both = (
      second: AttemptCaller,
      more: Partial<ObservationConnectionInput>,
    ) =>
      withKit(({ begin, settle, lines }) =>
        Effect.gen(function* () {
          const a = yield* begin([room()]);
          const b = yield* begin([room({ name: "the printer", ...more })], {
            caller: second,
          });
          const first = yield* settle(a.triageId);
          const later = yield* settle(b.triageId);
          return { first, later, lines: yield* lines };
        }),
      );
    const own = await both(ONE, {});
    expect(idOf(own.later)).toBe(idOf(own.first));
    expect(own.later.connections?.[0]).toEqual({
      context: idOf(own.first),
      kind: "internal_service",
      name: "print room",
      created: false,
      note: `Your observation ${own.first.observationId} recorded this one while this observation was being checked, so it was joined and not recorded twice.`,
    });
    expect(own.lines).toHaveLength(1);
    expect((await both(TWO, {})).lines).toHaveLength(2);
    // Another kind, "new", or an address under another name says it is something else.
    expect((await both(ONE, { kind: "file_server" })).lines).toHaveLength(2);
    expect((await both(ONE, { context: "new" })).lines).toHaveLength(2);
    expect((await both(ONE, { address: LOOP })).lines).toHaveLength(2);
    // Under the same name, the address is what the first one lacked.
    expect(
      (await both(ONE, { address: LOOP, name: "print room" })).lines,
    ).toEqual([
      `print room @127.0.0.1:4310 observed/unknown <- ${PREVIEWS}: reached, reached`,
    ]);
  });

  test("two that the worker recorded meanwhile, or one from before the check, are not joined on a guess", async () => {
    const read = await withKit(({ sql, record, begin, settle, lines }) =>
      Effect.gen(function* () {
        const { triageId } = yield* begin([room({ name: "c" })]);
        yield* record([room({ name: "a" })]);
        yield* record([room({ name: "b", context: "new" })]);
        yield* settle(triageId);
        const three = (yield* lines).length;
        // The only one of its kind there, but older than the check: a merge of two nodes can
        // bring one here while the check runs.
        const late = yield* begin([files({ via: OTHER, name: "d" })], {
          over: [OTHER],
        });
        yield* record([files({ via: OTHER, name: "e" })], { over: [OTHER] });
        yield* sql`UPDATE execution_contexts SET created_at = 1`;
        yield* settle(late.triageId);
        return { three, all: (yield* lines).length };
      }),
    );
    expect(read).toEqual({ three: 3, all: 5 });
  });

  test("one whose observation was dismissed meanwhile is not joined", async () => {
    const read = await withKit(({ store, begin, settle, lines }) =>
      Effect.gen(function* () {
        const a = yield* begin([room()]);
        const b = yield* begin([room({ name: "the printer" })]);
        yield* settle(a.triageId, {
          status: "pending",
          cause: "proxy_unreachable",
          reason: null,
        });
        yield* store.resolvePendingTriage(a.triageId, {
          status: "dismissed",
          decidedBy: "operator",
          reason: "no",
        });
        yield* settle(b.triageId);
        return yield* lines;
      }),
    );
    expect(read.map((line) => line.split(" <-")[0])).toEqual([
      "print room @? unproven/unknown",
      "the printer @? observed/unknown",
    ]);
  });

  test("a context with its address made meanwhile is joined", async () => {
    const read = await withKit(({ record, begin, settle, lines }) =>
      Effect.gen(function* () {
        const { triageId } = yield* begin([room({ address: LOOP, name: "b" })]);
        const first = yield* record([room({ address: LOOP })], { caller: TWO });
        const later = yield* settle(triageId);
        return { first, later, lines: yield* lines };
      }),
    );
    expect(idOf(read.later)).toBe(idOf(read.first));
    expect(read.lines).toHaveLength(1);
  });

  test("a connection that no longer fits is left out, the positive and the other connections kept, and the receipt says so", async () => {
    const read = await withKit(({ store, record, begin, settle, lines }) =>
      Effect.gen(function* () {
        const known = yield* record([room()]);
        const { triageId, input } = yield* begin([
          room({ context: idOf(known), address: LOOP }),
          files({ context: "new" }),
        ]);
        // Another worker learned another address of it while this one was checked.
        yield* record(
          [room({ context: idOf(known), address: "10.0.0.9:80" })],
          {
            caller: TWO,
          },
        );
        const result = yield* settle(triageId);
        const again = yield* store.beginTriage(ONE, input);
        return { known, result, again: again._tag, lines: yield* lines };
      }),
    );
    expect(read.result.triage?.status).toBe("valid");
    expect(read.result.connections?.map((each) => each.name)).toEqual([
      "app files",
    ]);
    expect(read.result.connectionsLeftOut).toEqual([
      `connections[0] was not recorded: ${idOf(read.known)} (print room, internal_service, 10.0.0.9:80) is not at 127.0.0.1:4310: leave address out if you mean that context, or send context: "new" for the one at 127.0.0.1:4310. The observation is recorded; do not send it again for this.`,
    ]);
    expect(read.again).toBe("replayed");
    expect(read.lines).toHaveLength(2);
  });

  test("a way in follows a merge made while the positive was checked", async () => {
    const read = await withKit(({ store, record, begin, settle, lines }) =>
      Effect.gen(function* () {
        for (const segment of ["red", "blue"])
          yield* record([], { over: [`GET lab.test:80/shop/${segment}`] });
        const { triageId } = yield* begin(
          [files({ via: "GET lab.test:80/shop/red" })],
          { over: ["GET lab.test:80/shop/red"] },
        );
        yield* store.mergeSurfaceNodes(TARGET, {
          paths: ["lab.test:80/shop/red", "lab.test:80/shop/blue"],
          name: "colour",
        } as never);
        return { result: yield* settle(triageId), lines: yield* lines };
      }),
    );
    expect(read.result.connectionsLeftOut).toBeUndefined();
    expect(read.lines).toEqual([
      "app files @? observed/unknown <- GET lab.test:80/shop/{colour}: reached",
    ]);
  });

  test("a claim bit can only store bare is stored without its connections", async () => {
    const read = await withKit(({ begin, settle, lines }) =>
      Effect.gen(function* () {
        const { triageId } = yield* begin([room()]);
        const result = yield* settle(
          triageId,
          { status: "pending", cause: "triager_failed", reason: null },
          "the disk was full",
        );
        return { result, lines: yield* lines };
      }),
    );
    expect("connections" in read.result).toBe(false);
    expect(read.result.triage?.detail).toContain(
      "without its asset links, node, connections and addressed questions",
    );
    expect(read.lines).toEqual([]);
  });
});

describe("a loopback address no scope covers is no asset", () => {
  const LOOPBACK = [
    "http://127.0.0.1:4310/tags",
    "http://127.9.9.9/tags",
    "http://localhost:4310/tags",
    "http://LOCALHOST./tags",
    "http://[::1]:4310/tags",
    "http://2130706433/tags",
  ];
  const ORDINARY = [
    "http://10.0.0.7/tags",
    "http://192.168.1.4:8080/tags",
    "http://a.localhost:4310/tags",
    "http://127.0.0.1.lab.test/tags",
    "http://[fd00::1]/tags",
  ];
  /** What each tool answers for one URL. */
  const send = ({ store, inputOf }: Kit, url: string) =>
    Effect.gen(function* () {
      const listed = {
        assets: [
          entry(PREVIEWS),
          { url, method: "GET", relation: "used" as const },
        ],
      };
      return [
        yield* said(
          store.recordAsset(ONE, {
            operationId: nextOperation(),
            kind: "endpoint",
            url,
            method: "GET",
            note: "seen",
          }),
        ),
        yield* said(
          store.recordAsset(ONE, {
            operationId: nextOperation(),
            kind: "host",
            url,
            method: null,
            note: "seen",
          }),
        ),
        yield* said(store.recordObservation(ONE, inputOf([], listed))),
        yield* said(store.beginTriage(ONE, inputOf([], listed))),
      ];
    });
  const scoped = (
    kit: Kit,
    value: string,
    kind: "host" | "subtree" | "cidr" = "host",
  ) =>
    kit.store.addScopeEntry(HOST, {
      effect: "in",
      kind,
      value,
      source: "operator",
    });

  test("with something in scope every spelling is refused by both tools and nothing is written; private ranges and names below localhost are taken", async () => {
    const read = await withKit((kit) =>
      Effect.gen(function* () {
        yield* scoped(kit, "lab.test");
        const before = yield* kit.counts;
        const refused = yield* Effect.forEach(LOOPBACK, (url) =>
          send(kit, url),
        );
        const untouched = (yield* kit.counts) === before;
        const taken = yield* Effect.forEach(ORDINARY, (url) => send(kit, url));
        const names = yield* kit.store.observationNodeCandidates(TARGET, [
          { ...entry("GET 127.0.0.1:4310/tags") },
        ]);
        return { refused, untouched, taken, names };
      }),
    );
    for (const [index, answers] of read.refused.entries()) {
      const own = loopbackRefusalOf(LOOPBACK[index] ?? "");
      const listed = `assets[1]: ${own}. Nothing was recorded: fix or drop that entry and send the observation again`;
      expect(answers).toEqual([own, own, listed, listed]);
    }
    expect(read.untouched).toBe(true);
    expect(new Set(read.taken.flat())).toEqual(new Set(["recorded"]));
    expect(read.names).toEqual([]);
  });

  test("with nothing in scope it is taken, and so it is where the scope covers it, by entry, by block or by a label, localhost for 127.0.0.1 too", async () => {
    const answers = (
      prepare: (kit: Kit) => Effect.Effect<unknown, unknown>,
      url = "http://127.0.0.1:4310/tags",
    ) =>
      withKit((kit) =>
        Effect.gen(function* () {
          yield* prepare(kit);
          return new Set(yield* send(kit, url));
        }),
      );
    const TAKEN = new Set(["recorded"]);
    expect(await answers(() => Effect.void)).toEqual(TAKEN);
    // Only something out of scope: nothing is authorised yet, so no agent has a block.
    expect(
      await answers((kit) =>
        kit.store.addScopeEntry(HOST, {
          effect: "out",
          kind: "host",
          value: "blog.test",
          source: "operator",
        }),
      ),
    ).toEqual(TAKEN);
    expect(await answers((kit) => scoped(kit, "127.0.0.1"))).toEqual(TAKEN);
    expect(await answers((kit) => scoped(kit, "127.0.0.0/8", "cidr"))).toEqual(
      TAKEN,
    );
    expect(
      await answers(
        (kit) => scoped(kit, "127.0.0.1"),
        "http://localhost:4310/tags",
      ),
    ).toEqual(TAKEN);
    for (const host of ["127.0.0.1", "localhost"])
      expect(
        await answers((kit) =>
          kit.store.setHostScopeLabel(HOST, { host, state: "in" }),
        ),
      ).toEqual(TAKEN);
    // ::1 is an address of its own.
    expect(
      (await answers((kit) => scoped(kit, "127.0.0.1"), "http://[::1]/tags"))
        .size,
    ).toBe(2);
  });

  test("a label that puts a host in scope makes the rule hold, and one on the loopback asset itself lifts it", async () => {
    const TAGS = "GET 127.0.0.1:4310/tags";
    const read = await withKit(({ store, record }) =>
      Effect.gen(function* () {
        const listed = yield* record([], { over: [TAGS] });
        yield* store.setHostScopeLabel(HOST, { host: "lab.test", state: "in" });
        const held = yield* said(record([], { over: [TAGS] }));
        yield* store.setAssetScopeLabel(HOST, {
          assetId: listed.assets?.[0]?.assetId ?? "",
          state: "in",
        });
        return { held, lifted: yield* said(record([], { over: [TAGS] })) };
      }),
    );
    expect(read.held).toStartWith("assets[0]: 'http://127.0.0.1:4310/tags' is");
    expect(read.lifted).toBe("recorded");
  });

  test("a positive sent before the scope covered nothing there keeps its verdict and its other links; the entry and the connection through it are left out", async () => {
    const read = await withKit((kit) =>
      Effect.gen(function* () {
        const { triageId } = yield* kit.begin(
          [
            room({ via: "GET 127.0.0.1:4310/tags", name: "ledger" }),
            room({ name: "print room" }),
          ],
          { over: [PREVIEWS, "GET 127.0.0.1:4310/tags"], node: PREVIEWS },
        );
        yield* scoped(kit, "lab.test");
        return {
          result: yield* kit.settle(triageId),
          lines: yield* kit.lines,
        };
      }),
    );
    expect(read.result.triage?.status).toBe("valid");
    expect(read.result.triage?.detail).toContain(
      "It is linked to no asset for http://127.0.0.1:4310/tags, because it is a loopback address that nothing in scope covers. Do not send the observation again for this.",
    );
    expect(read.result.assets?.map((each) => each.identity)).toEqual([
      "POST http://lab.test:80/api/previews",
    ]);
    expect(read.result.connectionsLeftOut?.[0]).toStartWith(
      "connections[0] was not recorded: via 'GET 127.0.0.1:4310/tags' is not on the path of a url this observation is recorded with",
    );
    expect(read.lines).toEqual([
      `print room @? observed/unknown <- ${PREVIEWS}: reached`,
    ]);
  });
});

describe("a finding intent's worker, which writes the report next (round contexts3)", () => {
  test("a positive that reached something is told where it belongs in the report; a negative, one with no connection and any other kind of intent are not", async () => {
    const read = await withKit(({ record, sql }) =>
      Effect.gen(function* () {
        const exploring = yield* record([room()]);
        yield* sql`UPDATE intents SET kind = 'finding' WHERE id = ${TWO.intentId}`;
        return [
          exploring,
          yield* record([room({ context: idOf(exploring) })], { caller: TWO }),
          yield* record([], { caller: TWO }),
          yield* record(
            [room({ context: idOf(exploring), shows: "not_reached" })],
            { caller: TWO, outcome: "negative" },
          ),
        ].map((each) => each.inYourReport);
      }),
    );
    expect(read).toEqual([
      undefined,
      FINDING_REACHED_GUIDANCE,
      undefined,
      undefined,
    ]);
  });
});

describe("the operator takes a connection back", () => {
  test("one observation's part stops counting with its reason kept, the observation stays, and an address only it gave goes; a second time, a blank reason and another target are refused", async () => {
    const read = await withKit(({ store, sql, record, lines }) =>
      Effect.gen(function* () {
        const first = yield* record([
          room({ shows: "impact", resource: "/a" }),
          room({ resource: "/b" }),
        ]);
        const later = yield* record([
          room({ context: idOf(first), address: LOOP, shows: "suggests" }),
        ]);
        const before = yield* lines;
        const relationshipId =
          (yield* store.targetContexts(TARGET))[0]?.waysIn[0]?.relationshipId ??
          "";
        const take = (
          observationId: string,
          reason = "it was the lab's own page",
          host = HOST,
        ) =>
          said(
            store.withdrawConnection(host, {
              relationshipId,
              observationId,
              reason,
            }),
          );
        const blank = yield* take(first.observationId, "  ");
        const foreign = yield* take(first.observationId, "no", {
          ...HOST,
          targetId: "target-2",
        });
        const done = yield* take(first.observationId);
        const one = yield* lines;
        yield* take(later.observationId);
        const twice = yield* take(first.observationId);
        return {
          relationshipId,
          contextId: idOf(first),
          taken: [first.observationId, later.observationId],
          events: yield* sql<{
            caller_scope: string;
            subject_id: string;
            payload: string;
          }>`SELECT caller_scope, subject_id, payload FROM events
              WHERE kind = 'connection.withdrawn' ORDER BY sequence`,
          before,
          blank,
          foreign,
          done,
          one,
          both: yield* lines,
          twice,
          evidence: (yield* store.targetContexts(
            TARGET,
          ))[0]?.waysIn[0]?.evidence.map((each) => [
            each.counted,
            each.withdrawnReason,
          ]),
          observations: (yield* store.observationsForGoal("goal-1")).length,
        };
      }),
    );
    const ways = `<- ${PREVIEWS}: impact /a, reached /b, suggests`;
    expect(read.before).toEqual([
      `print room @127.0.0.1:4310 observed/demonstrated ${ways}`,
    ]);
    expect(read.blank).toBe(
      "Not withdrawn: it needs a reason, which stays with the observation.",
    );
    expect(read.foreign).toBe(
      "Not withdrawn: this observation has no part in this connection on this target.",
    );
    expect(read.done).toBe("recorded");
    expect(read.one).toEqual([
      `print room @127.0.0.1:4310 suspected/unknown ${ways}`,
    ]);
    expect(read.both).toEqual([`print room @? unproven/unknown ${ways}`]);
    expect(read.twice).toBe(
      "Not withdrawn: it was taken back already, with the reason “it was the lab's own page”.",
    );
    // One event for each that was taken back, none for a refusal, in the change's own
    // transaction: every open page follows it (round contexts3).
    expect(
      read.events.map((each) => ({
        ...each,
        payload: JSON.parse(each.payload) as unknown,
      })),
    ).toEqual(
      read.taken.map((observationId) => ({
        caller_scope: "target-1/operator",
        subject_id: observationId,
        payload: {
          observationId,
          reached: "print room",
          reachedId: read.contextId,
          wayIn: read.relationshipId,
          reason: "it was the lab's own page",
        },
      })),
    );
    expect(read.evidence).toEqual([
      [true, "it was the lab's own page"],
      [true, "it was the lab's own page"],
      [true, "it was the lab's own page"],
    ]);
    expect(read.observations).toBe(2);
  });
});

describe("contextStateOf, over every combination", () => {
  const SHOWS: readonly ConnectionShows[] = [
    "suggests",
    "reached",
    "impact",
    "not_reached",
  ];
  const evidence = (
    shows: ConnectionShows,
    standing: "counts" | "dismissed" | "withdrawn" = "counts",
  ) => ({
    shows,
    counted: standing !== "dismissed",
    withdrawnAt: standing === "withdrawn" ? 5 : null,
  });
  const subsets = Array.from({ length: 16 }, (_, bits) =>
    SHOWS.filter((_, index) => (bits >> index) & 1),
  );
  /** The design's table, spelled out. */
  const expected = (shown: readonly ConnectionShows[]) => {
    const got = shown.includes("reached") || shown.includes("impact");
    const not = shown.includes("not_reached");
    return got && not
      ? "disputed"
      : got
        ? "observed"
        : not
          ? "not reached"
          : shown.includes("suggests")
            ? "suspected"
            : "unproven";
  };

  test("one way in: every set of words, and the same set dismissed or withdrawn says nothing", () => {
    for (const shown of subsets) {
      const status = expected(shown);
      expect(
        contextStateOf({
          waysIn: [{ evidence: shown.map((each) => evidence(each)) }],
        }),
      ).toEqual({
        status,
        impact: !shown.includes("impact")
          ? "unknown"
          : status === "observed"
            ? "demonstrated"
            : "disputed",
        waysIn: [status],
      });
      for (const gone of ["dismissed", "withdrawn"] as const)
        for (const other of subsets)
          expect(
            contextStateOf({
              waysIn: [
                {
                  evidence: [
                    ...shown.map((each) => evidence(each)),
                    ...other.map((each) => evidence(each, gone)),
                  ],
                },
              ],
            }).status,
          ).toBe(status);
    }
  });

  test("two ways in: the stronger one's status, and impact only from an observed one before a disputed one", () => {
    const order = [
      "observed",
      "disputed",
      "suspected",
      "not reached",
      "unproven",
    ];
    for (const one of subsets)
      for (const two of subsets) {
        const ways = [expected(one), expected(two)];
        const harmed = [one, two].flatMap((shown, index) =>
          shown.includes("impact") ? [ways[index]] : [],
        );
        expect(
          contextStateOf({
            waysIn: [one, two].map((shown) => ({
              evidence: shown.map((each) => evidence(each)),
            })),
          }),
        ).toEqual({
          status: order.find((each) => ways.includes(each)) as never,
          impact: harmed.includes("observed")
            ? "demonstrated"
            : harmed.includes("disputed")
              ? "disputed"
              : "unknown",
          waysIn: ways as never,
        });
      }
    expect(contextStateOf({ waysIn: [] })).toEqual({
      status: "unproven",
      impact: "unknown",
      waysIn: [],
    });
  });
});
