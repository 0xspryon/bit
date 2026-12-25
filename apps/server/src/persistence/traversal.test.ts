/**
 * A path traversal is a payload and never an endpoint (round contexts1): which spellings
 * `traversalRefusalOf` takes for one, that no tool records one, and that a positive accepted
 * before the rule existed is kept when its triage settles after it.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  TRAVERSAL_CONNECTION_GUIDANCE,
  traversalRefusalOf,
} from "@bit/contracts";
import { Effect, Layer, Result, Schema } from "effect";
import { SqlClient } from "effect/sql";

import { multiCaseInput } from "./fixtures";
import { sqliteLayer } from "./sql";
import { ObservationStore, TriageInputJson, type AttemptCaller } from "./store";

const H = "http://shop.test:8080";

const TRAVERSALS = [
  // Plain, at any place, and with nothing after it.
  "/api/users/../../admin/keys",
  "/..",
  "/a/..?x=1",
  "/a/..#f",
  // Encoded once, whole or in part, in either case.
  "/api/%2e%2e/admin",
  "/api/.%2E/admin",
  "/api/%2e./admin",
  // An encoded slash, on either side.
  "/api/users/..%2f..%2Fadmin",
  "/api/users%2f..%2fadmin",
  "/api/users/%2e%2e%2fadmin",
  // Encoded twice.
  "/api/%252e%252e/admin",
  "/api/..%252fadmin",
  "/api/%252e%252e%252fadmin",
  // Back slashes, plain and encoded once and twice.
  "/api\\..\\admin",
  "/api/..\\admin",
  "/api/..%5cadmin",
  "/api/..%255Cadmin",
  // A path parameter.
  "/api/..;/admin",
  "/api/..;x=1/admin",
  "/api/..%3b/admin",
  // Cut off by an encoded ? or #, which a backend that decodes it reads as the end.
  "/api/users/..%3f",
  "/api/users/..%23",
  // What `new URL()` drops before it reads the path.
  "/api/.\t./admin",
  "/api/.. ",
];

const ORDINARY = [
  "",
  "/",
  "/a..b",
  "/v1..2",
  "/..a",
  "/a..",
  "/...",
  "/a/./b",
  "/.well-known/x",
  "/compare/main...topic",
  "/files/a%2fb",
  "/a%2e%2eb",
  "/100%",
  "/%zz/..x",
  "/fetch?file=../../etc/passwd",
  "/fetch?file=..%2f..%2fetc",
  "/fetch#/../x",
  "/orders;x=..",
];

const directories: string[] = [];
afterEach(() => {
  while (directories.length > 0) {
    const directory = directories.pop();
    if (directory !== undefined)
      rmSync(directory, { recursive: true, force: true });
  }
});

const TARGET = "target-1";
const CALLER: AttemptCaller = {
  _tag: "attempt",
  callerScope: `${TARGET}/attempt-1`,
  targetId: TARGET,
  intentId: "intent-1",
  attemptId: "attempt-1",
  harnessSessionId: "ses_abc",
  workerId: "worker-1",
  attemptFence: 0,
};

const withSeeded = <A, E>(
  use: (
    store: ObservationStore["Service"],
    sql: SqlClient.SqlClient,
  ) => Effect.Effect<A, E, SqlClient.SqlClient>,
): Promise<A> => {
  const directory = mkdtempSync(join(tmpdir(), "bit-traversal-"));
  directories.push(directory);
  return Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const store = yield* ObservationStore;
        const sql = yield* SqlClient.SqlClient;
        yield* store.seedAttempt({
          targetId: TARGET,
          goalId: "goal-1",
          goal: "Orders are private.",
          intentId: "intent-1",
          question: "Can one shopper read another's order?",
          attemptId: "attempt-1",
          workerId: "worker-1",
          harnessInstanceId: "pi",
          providerId: "openai",
          modelId: "gpt-5.6-luna",
          modelOptions: null,
          harnessSessionId: null,
        });
        return yield* use(store, sql);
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

/** What a write was refused with, or "recorded". */
const outcome = <A, E extends { readonly _tag: string }, R>(
  effect: Effect.Effect<A, E, R>,
) =>
  Effect.map(Effect.result(effect), (result) =>
    Result.isSuccess(result)
      ? "recorded"
      : result.failure._tag === "MutationError"
        ? (result.failure as unknown as { detail: string }).detail
        : `unexpected ${result.failure._tag}`,
  );

describe("which URLs hold a traversal", () => {
  test("a .. segment in the raw path: plain, encoded once or twice, with an encoded or back slash, with a path parameter", () => {
    expect(
      TRAVERSALS.filter(
        (path) => traversalRefusalOf(`${H}${path}`) === undefined,
      ),
    ).toEqual([]);
    // Whatever stands before the path: no port, a user, a scheme in capitals.
    for (const base of [
      "https://h",
      "HTTP://u:p@h:1",
      "http:\\\\h",
      "http://[::1]:80",
    ])
      expect(traversalRefusalOf(`${base}/a/../b`)).toBeDefined();
  });

  test("near misses are ordinary: dots inside a name, a query, a fragment, a host", () => {
    expect(
      ORDINARY.filter(
        (path) => traversalRefusalOf(`${H}${path}`) !== undefined,
      ),
    ).toEqual([]);
    expect(traversalRefusalOf("http://a..b/x")).toBeUndefined();
  });

  test("the refusal names the URL and says what to send instead", () => {
    expect(traversalRefusalOf(`${H}/a/../b`)?.detail).toBe(
      `'${H}/a/../b' has a .. segment in its path, which is a payload and not an endpoint; list the endpoint the payload was sent to, with one ordinary value for the whole payload, like /api/users/7 for /api/users/../../admin/keys, and keep the payload in the case and in the request you cite`,
    );
  });
});

describe("no tool records a traversal", () => {
  test("record_asset, the importer and an observation's assets refuse every spelling and write nothing; the near misses are recorded", async () => {
    let n = 0;
    const read = await withSeeded((store, sql) =>
      Effect.gen(function* () {
        const send = (url: string) =>
          Effect.gen(function* () {
            n += 1;
            const id = String(n);
            const base = { kind: "endpoint", url, method: "GET" } as const;
            const input = multiCaseInput({
              operationId: `obs-${id}`,
              testedClaim: `claim ${id}`,
              assets: [
                { url: `${H}/ordinary-${id}`, method: "GET", relation: "used" },
                { url, method: "GET", relation: "tested" },
              ],
            });
            return [
              yield* outcome(
                store.recordAsset(CALLER, {
                  ...base,
                  operationId: `asset-${id}`,
                  note: "seen",
                }),
              ),
              yield* outcome(
                store.importAsset(
                  { callerScope: `${TARGET}/operator`, targetId: TARGET },
                  {
                    ...base,
                    operationId: `import-${id}`,
                    sourceUrl: "https://program.test",
                    note: "row 1",
                  },
                ),
              ),
              yield* outcome(store.recordObservation(CALLER, input)),
              // A positive is refused before a triage run is spent on it.
              yield* outcome(
                store.beginTriage(CALLER, {
                  ...input,
                  operationId: `tri-${id}`,
                }),
              ),
            ];
          });
        const refused = yield* Effect.forEach(TRAVERSALS, (path) =>
          send(`${H}${path}`),
        );
        const rows = yield* sql<{ n: number }>`SELECT
            (SELECT COUNT(*) FROM assets) + (SELECT COUNT(*) FROM observations)
            + (SELECT COUNT(*) FROM observation_triage)
            + (SELECT COUNT(*) FROM surface_nodes) AS n`;
        const taken = yield* Effect.forEach(ORDINARY, (path) =>
          send(`${H}${path}`),
        );
        return { refused, rows: rows[0]?.n, taken };
      }),
    );
    for (const [index, answers] of read.refused.entries()) {
      const detail = traversalRefusalOf(
        `${H}${TRAVERSALS[index] ?? ""}`,
      )?.detail;
      // The importer has no `connections` to send anything to.
      const more = `${detail ?? ""}. ${TRAVERSAL_CONNECTION_GUIDANCE}`;
      const inList = `assets[1]: ${more}. Nothing was recorded: fix or drop that entry and send the observation again`;
      expect(answers).toEqual([more, detail ?? "", inList, inList]);
    }
    expect(read.rows).toBe(0);
    expect(new Set(read.taken.flat())).toEqual(new Set(["recorded"]));
  });
});

describe("a claim accepted before the rule settles after it", () => {
  test("the positive keeps its verdict, its other links and its node; the traversal alone is left out and the receipt says so; a retry of the call replays", async () => {
    const payload = `${H}/api/users/../../admin/keys`;
    const input = (url: string) =>
      multiCaseInput({
        operationId: "op-old",
        node: "GET shop.test:8080/api/users/{id}",
        assets: [
          { url: `${H}/api/users/7`, method: "GET", relation: "tested" },
          { url, method: "GET", relation: "tested" },
        ],
      });
    const read = await withSeeded((store, sql) =>
      Effect.gen(function* () {
        const begun = yield* store.beginTriage(
          CALLER,
          input(`${H}/api/users/8`),
        );
        if (begun._tag !== "started")
          return yield* Effect.die(new Error(begun._tag));
        // The row as the version before stored it.
        yield* sql`UPDATE observation_triage
            SET input = ${Schema.encodeSync(TriageInputJson)(input(payload))}
            WHERE id = ${begun.triageId}`;
        const settled = yield* store.settleTriage(begun.triageId, {
          status: "valid",
          reason: "holds",
        });
        const replayed = yield* store.beginTriage(
          CALLER,
          input(`${H}/api/users/8`),
        );
        return {
          settled,
          replayed: replayed._tag,
          triage: yield* store.triage(begun.triageId),
          assets: yield* sql<{
            identity: string;
          }>`SELECT identity FROM assets ORDER BY identity`,
          tree: (yield* store.surfaceTree(TARGET)).map((node) => node.path),
        };
      }),
    );
    if (read.settled._tag !== "recorded")
      throw new Error(`not recorded: ${read.settled._tag}`);
    const { result } = read.settled;
    expect(result.triage?.status).toBe("valid");
    expect(result.triage?.detail).toContain("valid. It is recorded.");
    expect(result.triage?.detail).toContain(
      `It is linked to no asset for ${payload}`,
    );
    expect(result.assets?.map((each) => each.identity)).toEqual([
      `GET ${H}/api/users/7`,
    ]);
    expect(result.placed).toContain("GET shop.test:8080/api/users/{id}");
    expect(result.placed).not.toContain("not placed");
    expect(read.triage?.status).toBe("valid");
    expect(read.replayed).toBe("replayed");
    expect(read.assets).toEqual([{ identity: `GET ${H}/api/users/7` }]);
    expect(read.tree).not.toContain("GET shop.test:8080/admin/keys");
  });

  test.each([
    { status: "valid", reason: "holds" },
    { status: "pending", cause: "timed_out", reason: null },
  ] as const)(
    "one whose only asset is the traversal is kept too, linked to nothing and unplaced: $status",
    async (outcome) => {
      const read = await withSeeded((store, sql) =>
        Effect.gen(function* () {
          const input = (url: string) =>
            multiCaseInput({
              operationId: "op-old",
              node: "shop.test:8080",
              assets: [{ url, method: "GET", relation: "tested" }],
            });
          const begun = yield* store.beginTriage(CALLER, input(`${H}/x`));
          if (begun._tag !== "started")
            return yield* Effect.die(new Error(begun._tag));
          yield* sql`UPDATE observation_triage
            SET input = ${Schema.encodeSync(TriageInputJson)(input(`${H}/..%2fadmin`))}
            WHERE id = ${begun.triageId}`;
          const settled = yield* store.settleTriage(begun.triageId, outcome);
          const assets = yield* sql`SELECT id FROM assets`;
          return { settled, assets };
        }),
      );
      if (read.settled._tag !== "recorded")
        throw new Error(`not recorded: ${read.settled._tag}`);
      expect(read.settled.result.triage?.status).toBe(outcome.status);
      expect(read.settled.result.placed).toContain("not placed");
      expect(read.assets).toEqual([]);
    },
  );
});
