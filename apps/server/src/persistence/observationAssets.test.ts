/**
 * An observation's asset links (goal port G1), against a real SQLite file: `record_observation`
 * resolves `assets` with `assetIdentityOf` in its own transaction, records an asset it has not
 * seen with a discovery for the attempt, collapses duplicates, refuses the whole call on a URL
 * it cannot read or a link across targets, and the reads give the links back on both sides.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Effect, Layer } from "effect";
import { SqlClient } from "effect/sql";

import { multiCaseInput } from "./fixtures";
import { sqliteLayer } from "./sql";
import { ObservationStore, type AttemptCaller } from "./store";

type Store = ObservationStore["Service"];

const directories: string[] = [];
afterEach(() => {
  while (directories.length > 0) {
    const directory = directories.pop();
    if (directory !== undefined)
      rmSync(directory, { recursive: true, force: true });
  }
});

const newDatabasePath = () => {
  const directory = mkdtempSync(join(tmpdir(), "bit-observation-assets-"));
  directories.push(directory);
  return join(directory, "hunt.sqlite");
};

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
        yield* store.seedAttempt({
          targetId: TARGET,
          goalId: "goal-1",
          goal: "Coupons apply once per order.",
          intentId: "intent-1",
          question: "Does POST /cart/coupon accept a used coupon?",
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
            Layer.provideMerge(sqliteLayer(newDatabasePath())),
          ),
        ),
      ),
    ),
  );

const COUPON = "http://shop.test:8080/cart/coupon?code=SAVE10";
const LOGIN = "http://shop.test:8080/login";

/** What a test reads back of the file after a call. */
const tables = (sql: SqlClient.SqlClient) =>
  Effect.gen(function* () {
    const count = (table: string) =>
      Effect.map(
        sql<{ n: number }>`SELECT COUNT(*) AS n FROM ${sql(table)}`,
        (rows) => rows[0]?.n ?? -1,
      );
    return {
      observations: yield* count("observations"),
      assets: yield* count("assets"),
      discoveries: yield* count("asset_discoveries"),
      links: yield* count("observation_assets"),
      receipts: yield* count("command_receipts"),
      sequence: yield* Effect.map(
        sql<{ value: number }>`SELECT value FROM sequence_cursor`,
        (rows) => rows[0]?.value ?? 0,
      ),
    };
  });

describe("record_observation's asset links (goal port G1)", () => {
  test("an unseen endpoint is recorded with a discovery for this attempt and linked as tested; a known one is only linked; reads give the links back on both sides", async () => {
    const read = await withSeeded((store, sql) =>
      Effect.gen(function* () {
        // The login endpoint is already known: a record_asset found it.
        const known = yield* store.recordAsset(CALLER, {
          operationId: "asset-login",
          kind: "endpoint",
          url: LOGIN,
          method: "POST",
          note: "the login form posts here",
        });
        const recorded = yield* store.recordObservation(
          CALLER,
          multiCaseInput({
            operationId: "op-obs",
            assets: [
              { url: COUPON, method: "post", relation: "tested" },
              { url: LOGIN, method: "POST", relation: "used" },
            ],
          }),
        );
        const plain = yield* store.recordObservation(
          CALLER,
          multiCaseInput({ operationId: "op-plain" }),
        );
        const discoveries = yield* sql<{
          asset_id: string;
          operation_id: string;
          intent_id: string;
          attempt_id: string;
          discovered_as: string;
          note: string;
        }>`SELECT asset_id, operation_id, intent_id, attempt_id, discovered_as, note
            FROM asset_discoveries ORDER BY discovered_at, operation_id`;
        const events = yield* sql<{
          kind: string;
          operation: string;
        }>`SELECT kind,
            operation FROM events ORDER BY sequence`;
        const enrich = yield* sql<{
          n: number;
        }>`SELECT COUNT(*) AS n FROM outbox
            WHERE request_type = 'asset.enrich'`;
        return {
          known,
          recorded,
          plain,
          discoveries,
          events,
          enrich: enrich[0]?.n,
          observations: yield* store.observationsForIntent("intent-1"),
          forGoal: yield* store.observationsForGoal("goal-1"),
          byAsset: yield* store.assetObservations(TARGET),
          tested: yield* store.testedAssetsForGoal("goal-1"),
        };
      }),
    );
    const [coupon, login] = read.recorded.assets ?? [];
    expect(coupon).toMatchObject({
      kind: "endpoint",
      identity: "POST http://shop.test:8080/cart/coupon",
      relation: "tested",
      created: true,
      scopeState: "out",
    });
    expect(login).toMatchObject({
      assetId: read.known.assetId,
      identity: "POST http://shop.test:8080/login",
      relation: "used",
      created: false,
    });
    // Testing it is finding it: one discovery for the new asset, this attempt's, with the
    // URL as sent (query string kept as provenance); none added to the known one.
    expect(
      read.discoveries.map((row) => [row.operation_id, row.asset_id]),
    ).toEqual([
      ["asset-login", read.known.assetId],
      ["op-obs", coupon?.assetId ?? ""],
    ]);
    expect(read.discoveries[1]).toMatchObject({
      intent_id: "intent-1",
      attempt_id: "attempt-1",
      discovered_as: COUPON,
    });
    expect(read.discoveries[1]?.note).toContain(read.recorded.observationId);
    expect(read.events.map((event) => event.kind)).toEqual([
      "attempt.started",
      "asset.recorded",
      "asset.recorded",
      "observation.recorded",
      "observation.recorded",
    ]);
    expect(read.enrich).toBe(2);
    // The record carries its links, tested first; one recorded without them has none.
    const [withLinks, without] = read.observations;
    expect(withLinks?.assets).toEqual([
      {
        assetId: coupon?.assetId ?? "",
        kind: "endpoint",
        identity: "POST http://shop.test:8080/cart/coupon",
        relation: "tested",
      },
      {
        assetId: read.known.assetId,
        kind: "endpoint",
        identity: "POST http://shop.test:8080/login",
        relation: "used",
      },
    ]);
    expect(without !== undefined && "assets" in without).toBe(false);
    expect(read.plain.assets).toBeUndefined();
    expect(read.forGoal[0]?.assets).toEqual(withLinks?.assets);
    // The asset side: which observations tested or used it; and the goal's tested set.
    expect(
      read.byAsset
        .get(coupon?.assetId ?? "")
        ?.map((ref) => [
          ref.observationId,
          ref.relation,
          ref.outcome,
          ref.goalId,
        ]),
    ).toEqual([[read.recorded.observationId, "tested", "positive", "goal-1"]]);
    expect(
      read.byAsset.get(read.known.assetId)?.map((ref) => ref.relation),
    ).toEqual(["used"]);
    expect([...read.tested]).toEqual([coupon?.assetId ?? ""]);
  });

  test("a method makes an endpoint, none (absent or null) the host; duplicates under one relation collapse, the same asset tested and used is two links", async () => {
    const read = await withSeeded((store, sql) =>
      Effect.gen(function* () {
        const recorded = yield* store.recordObservation(
          CALLER,
          multiCaseInput({
            operationId: "op-obs",
            assets: [
              {
                url: "http://SHOP.test:8080/cart?x=1",
                method: "get",
                relation: "tested",
              },
              {
                url: "http://shop.test:8080/cart#top",
                method: "GET",
                relation: "tested",
              },
              {
                url: "http://shop.test:8080/cart",
                method: "GET",
                relation: "used",
              },
              { url: "http://shop.test:8080/", relation: "used" },
              {
                url: "http://shop.test:8080/anything",
                method: null,
                relation: "used",
              },
            ],
          }),
        );
        const assets = yield* sql<{
          kind: string;
          identity: string;
        }>`SELECT kind,
            identity FROM assets ORDER BY identity`;
        return { recorded, assets, counts: yield* tables(sql) };
      }),
    );
    expect(
      (read.recorded.assets ?? []).map((link) => [
        link.kind,
        link.identity,
        link.relation,
      ]),
    ).toEqual([
      ["endpoint", "GET http://shop.test:8080/cart", "tested"],
      ["endpoint", "GET http://shop.test:8080/cart", "used"],
      ["host", "shop.test:8080", "used"],
    ]);
    expect(read.assets).toEqual([
      { kind: "endpoint", identity: "GET http://shop.test:8080/cart" },
      { kind: "host", identity: "shop.test:8080" },
    ]);
    expect(read.counts.links).toBe(3);
    expect(read.counts.discoveries).toBe(2);
  });

  test("one URL it cannot read refuses the whole observation with record_asset's sentence, naming the entry: nothing is recorded, not even the entries before it", async () => {
    const read = await withSeeded((store, sql) =>
      Effect.gen(function* () {
        const before = yield* tables(sql);
        const refused = yield* Effect.flip(
          store.recordObservation(
            CALLER,
            multiCaseInput({
              operationId: "op-bad",
              assets: [
                { url: COUPON, method: "POST", relation: "tested" },
                { url: "/cart/coupon", method: "POST", relation: "used" },
              ],
            }),
          ),
        );
        const noPort = yield* Effect.flip(
          store.recordObservation(
            CALLER,
            multiCaseInput({
              operationId: "op-bad-2",
              assets: [{ url: "ftp://shop.test/x", relation: "tested" }],
            }),
          ),
        );
        return { before, refused, noPort, after: yield* tables(sql) };
      }),
    );
    expect(read.refused._tag).toBe("MutationError");
    if (read.refused._tag === "MutationError") {
      expect(read.refused.reason).toBe("invalid");
      expect(read.refused.detail).toContain("assets[1]");
      expect(read.refused.detail).toContain(
        "'/cart/coupon' is not an absolute URL; send one like http://127.0.0.1:8080/login",
      );
      expect(read.refused.detail).toContain("Nothing was recorded");
    }
    if (read.noPort._tag === "MutationError")
      expect(read.noPort.detail).toContain("include the port");
    expect(read.after).toEqual(read.before);
  });

  test("a link to another target's asset is refused, and the whole observation with it", async () => {
    const read = await withSeeded((store, sql) =>
      Effect.gen(function* () {
        // A misfiled row: the asset this call records lands under another target (the
        // trigger stands in for a write path that would get the target wrong).
        yield* sql`CREATE TEMP TRIGGER misfile AFTER INSERT ON assets
          BEGIN UPDATE assets SET target_id = 'target-2' WHERE id = NEW.id; END`;
        const before = yield* tables(sql);
        const refused = yield* Effect.flip(
          store.recordObservation(
            CALLER,
            multiCaseInput({
              operationId: "op-cross",
              assets: [{ url: COUPON, method: "POST", relation: "tested" }],
            }),
          ),
        );
        yield* sql`DROP TRIGGER misfile`;
        return { before, refused, after: yield* tables(sql) };
      }),
    );
    expect(read.refused._tag).toBe("MutationError");
    if (read.refused._tag === "MutationError") {
      expect(read.refused.reason).toBe("invalid");
      expect(read.refused.detail).toContain(
        "belongs to target 'target-2' and this observation to target 'target-1'; an observation links only assets of its own target",
      );
    }
    expect(read.after).toEqual(read.before);
  });

  test("a retry under the same operation id replays the links it made and writes none; the same id with other links is a conflict", async () => {
    const read = await withSeeded((store, sql) =>
      Effect.gen(function* () {
        const input = multiCaseInput({
          operationId: "op-obs",
          assets: [{ url: COUPON, method: "POST", relation: "tested" }],
        });
        const first = yield* store.recordObservation(CALLER, input);
        const counts = yield* tables(sql);
        const replay = yield* store.recordObservation(CALLER, input);
        const conflict = yield* Effect.flip(
          store.recordObservation(CALLER, {
            ...input,
            assets: [{ url: LOGIN, method: "POST", relation: "tested" }],
          }),
        );
        return { first, replay, conflict, counts, after: yield* tables(sql) };
      }),
    );
    expect(read.replay.replayed).toBe(true);
    expect(read.replay.assets).toEqual(read.first.assets);
    expect(read.after).toEqual(read.counts);
    expect(read.conflict._tag === "MutationError" && read.conflict.reason).toBe(
      "conflict",
    );
  });
});
