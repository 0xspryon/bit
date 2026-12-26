/**
 * Execution contexts (round contexts1), against a real SQLite file: the six identity rules
 * of `contextStore.ts`, an address that goes when its proof does, and what the surface
 * tree's own moves — merge, split, gRPC declaration, prune — do with a way in.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { contextAddressOf, type ConnectionShows } from "@bit/contracts";
import { Effect, Layer, Result } from "effect";
import { SqlClient } from "effect/sql";

import {
  makeContextOperations,
  type ContextOperations,
  type StoredContext,
  type WriteConnectionInput,
} from "./contextStore";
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

const TARGET = "target-1";
const A = "a.test:80";
const B = "b.test:80";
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
const CALLER = callerOf(TARGET, 1);

let operation = 0;
const nextOperation = () => `op-${String((operation += 1))}`;

type Asset = NonNullable<
  Parameters<typeof multiCaseInput>[0]
>["assets"] extends infer L | undefined
  ? L extends readonly (infer E)[]
    ? E
    : never
  : never;

/** An asset entry from `METHOD host/path`, or a host alone. */
const entry = (text: string, more: Partial<Asset> = {}): Asset => {
  const [method, rest] = text.includes(" ")
    ? text.split(" ")
    : [undefined, text];
  return {
    url: `http://${rest ?? ""}`,
    ...(method === undefined ? {} : { method }),
    relation: "tested",
    ...more,
  };
};

/** Everything a test does, on one seeded target. */
const makeKit = (
  store: Store,
  sql: SqlClient.SqlClient,
  contexts: ContextOperations,
) => {
  /** One observation over some assets: its id, and each asset's id in the order sent. */
  const observe = (
    assets: readonly (string | Asset)[],
    caller: AttemptCaller = CALLER,
  ) =>
    store
      .recordObservation(
        caller,
        multiCaseInput({
          operationId: nextOperation(),
          assets: assets.map((each) =>
            typeof each === "string" ? entry(each) : each,
          ),
        }),
      )
      .pipe(
        Effect.map((result) => ({
          id: result.observationId,
          assets: (result.assets ?? []).map((each) => each.assetId),
        })),
      );
  const paths = Effect.map(
    store.surfaceTree(TARGET),
    (nodes) => new Map(nodes.map((node) => [node.nodeId, node.path])),
  );
  const node = (path: string) =>
    Effect.flatMap(paths, (byId) => {
      const found = [...byId].find(([, each]) => each === path);
      return found === undefined
        ? Effect.die(
            new Error(`no node ${path} among ${[...byId.values()].join("\n")}`),
          )
        : Effect.succeed(found[0]);
    });
  type Said = Partial<
    Pick<
      WriteConnectionInput,
      "context" | "kind" | "name" | "address" | "resource" | "checked"
    >
  > & { readonly shows?: ConnectionShows; readonly position?: number };
  const said = (more: Said) => ({
    targetId: TARGET,
    context: null,
    kind: "internal_service" as const,
    name: "print room",
    address: null,
    ...more,
  });
  const write = (input: WriteConnectionInput) =>
    sql.withTransaction(contexts.writeConnection(input));
  /** Writes one connection of an observation, from the node of its nth asset by path. */
  const connect = (
    from: { readonly id: string; readonly assets: readonly string[] },
    via: string,
    more: Said = {},
    asset = 0,
  ) =>
    Effect.flatMap(node(via), (nodeId) =>
      write({
        shows: "reached",
        resource: null,
        position: 0,
        checked: false,
        ...said(more),
        observationId: from.id,
        via: { from: "node", nodeId, assetId: from.assets[asset] ?? "" },
        at: 10,
      }),
    );
  /** Writes one connection whose way in is another context. */
  const through = (
    from: { readonly id: string },
    contextId: string,
    more: Said = {},
  ) =>
    write({
      shows: "reached",
      resource: null,
      position: 0,
      checked: false,
      ...said(more),
      observationId: from.id,
      via: { from: "context", contextId },
      at: 10,
    });
  const check = (via: string, more: Said = {}) =>
    Effect.flatMap(node(via), (nodeId) =>
      sql.withTransaction(
        contexts.checkConnection({
          ...said(more),
          via: { from: "node", nodeId },
        }),
      ),
    );
  /** An observation of a positive that waits for its check, for a dismissal. */
  const pending = (assets: readonly string[]) =>
    Effect.gen(function* () {
      const begun = yield* store.beginTriage(
        CALLER,
        multiCaseInput({
          operationId: nextOperation(),
          testedClaim: `claim ${String(operation)}`,
          assets: assets.map((each) => entry(each)),
        }),
      );
      if (begun._tag !== "started")
        return yield* Effect.die(new Error(`not started: ${begun._tag}`));
      const settled = yield* store.settleTriage(begun.triageId, {
        status: "pending",
        cause: "proxy_unreachable",
        reason: null,
      });
      if (settled._tag !== "recorded")
        return yield* Effect.die(new Error("not recorded"));
      return {
        id: settled.result.observationId,
        assets: (settled.result.assets ?? []).map((each) => each.assetId),
        dismiss: store.resolvePendingTriage(begun.triageId, {
          status: "dismissed",
          decidedBy: "operator",
          reason: "It was the lab's own page.",
        }),
      };
    });
  /**
   * The target's contexts as lines, with their ways in: `name address`, then
   * `  <path or context name> <- <observation's order>:shows`.
   */
  const lines = Effect.gen(function* () {
    const all = yield* contexts.targetContexts(TARGET);
    const byId = yield* paths;
    const order = (yield* sql<{
      id: string;
    }>`SELECT id FROM observations ORDER BY sequence`).map((row) => row.id);
    const named = (origin: StoredContext["vantage"]) =>
      "nodeId" in origin
        ? (byId.get(origin.nodeId) ?? "?")
        : (all.find((each) => each.contextId === origin.contextId)?.name ??
          "?");
    return all.flatMap((context) => [
      `${named(context.vantage)}: ${context.name} ${context.address ?? "unknown"}`,
      ...context.waysIn
        .map(
          (way) =>
            `  ${named(way.from)} <- ${way.evidence
              .map(
                (each) =>
                  `${String(order.indexOf(each.observationId) + 1)}:${each.shows}${each.counted ? "" : " (dismissed)"}`,
              )
              .join(", ")}`,
        )
        .sort(),
    ]);
  });
  const orphans = sql.unsafe("PRAGMA foreign_key_check");
  return {
    store,
    sql,
    contexts,
    observe,
    paths,
    node,
    connect,
    through,
    check,
    pending,
    lines,
    orphans,
  };
};

const withKit = <T, E>(
  use: (
    kit: ReturnType<typeof makeKit>,
  ) => Effect.Effect<T, E, SqlClient.SqlClient>,
): Promise<T> => {
  const directory = mkdtempSync(join(tmpdir(), "bit-contexts-"));
  directories.push(directory);
  return Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const store = yield* ObservationStore;
        const sql = yield* SqlClient.SqlClient;
        for (const [targetId, n] of [
          [TARGET, 1],
          ["target-2", 2],
        ] as const)
          yield* store.seedAttempt({
            targetId,
            goalId: `goal-${String(n)}`,
            goal: "Orders are private.",
            intentId: `intent-${String(n)}`,
            question: "Can one shopper read another's order?",
            attemptId: `attempt-${String(n)}`,
            workerId: "worker-1",
            harnessInstanceId: "pi",
            providerId: "openai",
            modelId: "gpt-5.6-luna",
            modelOptions: null,
            harnessSessionId: null,
          });
        return yield* use(
          makeKit(
            store,
            sql,
            // Nothing here withdraws, so no event is ever appended.
            yield* makeContextOperations({ appendEvent: () => Effect.void }),
          ),
        );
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

/** The sentence a connection is refused with; any other outcome is the test's defect. */
const refusal = <T, E extends { readonly _tag: string }, R>(
  effect: Effect.Effect<T, E, R>,
): Effect.Effect<string, never, R> =>
  Effect.flatMap(Effect.result(effect), (result) =>
    Result.isFailure(result) && result.failure._tag === "ConnectionRefused"
      ? Effect.succeed((result.failure as unknown as { detail: string }).detail)
      : Effect.die(new Error(`expected a refusal: ${JSON.stringify(result)}`)),
  );

describe("an address, in its one stored form", () => {
  const address = (raw: string) => {
    const read = contextAddressOf(raw);
    return "refused" in read ? undefined : read.address;
  };
  test("host:port as an asset's host is reduced, localhost as 127.0.0.1, ::1 apart; what names no port or no host is refused", () => {
    expect(
      [
        "http://127.0.0.1:4310",
        "127.0.0.1:4310",
        " http://LocalHost:4310/tags/1 ",
        "localhost:4310",
        "http://2130706433:4310",
        "https://Print.Internal.",
        "http://print.internal",
        "redis://cache:6379",
        "http://[::1]:80",
        "[::1]:80",
      ].map(address),
    ).toEqual([
      "127.0.0.1:4310",
      "127.0.0.1:4310",
      "127.0.0.1:4310",
      "127.0.0.1:4310",
      "127.0.0.1:4310",
      "print.internal:443",
      "print.internal:80",
      "cache:6379",
      "[::1]:80",
      "[::1]:80",
    ]);
    expect(
      ["10.0.0.1", "print.internal", "redis://cache", "print room", ""].map(
        address,
      ),
    ).toEqual([undefined, undefined, undefined, undefined, undefined]);
  });
});

describe("the identity rules", () => {
  test("1 and 5: a context is its vantage and its address, however spelled and through whichever way in; the same address from another host is another context", async () => {
    const read = await withKit((kit) =>
      Effect.gen(function* () {
        const first = yield* kit.observe([`POST ${A}/previews`]);
        const second = yield* kit.observe([`GET ${A}/shop/out`]);
        const third = yield* kit.observe([`POST ${B}/previews`]);
        const made = yield* kit.connect(first, `POST ${A}/previews`, {
          address: LOOP,
        });
        // Known by its address: no kind or name needed, and "new" cannot make a second.
        const joined = yield* kit.connect(second, `GET ${A}/shop/out`, {
          address: "localhost:4310",
          kind: null,
          name: null,
        });
        const again = yield* kit.connect(first, `POST ${A}/previews`, {
          address: LOOP,
          context: "new",
          position: 1,
          shows: "impact",
        });
        const elsewhere = yield* kit.connect(third, `POST ${B}/previews`, {
          address: LOOP,
        });
        return {
          made,
          joined,
          again,
          elsewhere,
          lines: yield* kit.lines,
        };
      }),
    );
    expect(read.made.created).toBe(true);
    expect(read.joined).toMatchObject({
      contextId: read.made.contextId,
      created: false,
    });
    expect(read.again).toEqual({ ...read.made, created: false });
    expect(read.elsewhere.created).toBe(true);
    expect(read.lines).toEqual([
      `${A}: print room 127.0.0.1:4310`,
      `  GET ${A}/shop/out <- 2:reached`,
      `  POST ${A}/previews <- 1:reached, 1:impact`,
      `${B}: print room 127.0.0.1:4310`,
      `  POST ${B}/previews <- 3:reached`,
    ]);
  });

  test('2 and 3: with no address a context is its way in; once that way in reaches one, a call that names neither an id nor an address known there is refused with the list, and an id or "new" goes through', async () => {
    const read = await withKit((kit) =>
      Effect.gen(function* () {
        const via = `GET ${A}/users/{id}`;
        const one = yield* kit.observe([`GET ${A}/users/1`]);
        const made = yield* kit.connect(one, via, { name: "backend" });
        const bare = yield* refusal(kit.check(via));
        const unknown = yield* refusal(kit.check(via, { address: LOOP }));
        const two = yield* kit.observe([`GET ${A}/users/2`]);
        const written = yield* refusal(kit.connect(two, via));
        const other = yield* kit.connect(two, via, {
          context: "new",
          kind: "file_server",
          name: "app files",
          resource: " /etc/passwd ",
        });
        const both = yield* refusal(kit.check(via));
        yield* kit.connect(two, via, {
          context: made.contextId,
          kind: null,
          name: null,
          position: 1,
        });
        // Another way in on the same host reaches nothing yet: its own context.
        const third = yield* kit.observe([`GET ${A}/avatar`]);
        yield* kit.check(`GET ${A}/avatar`);
        yield* kit.connect(third, `GET ${A}/avatar`, { name: "avatars" });
        const all = yield* kit.contexts.targetContexts(TARGET);
        return {
          made,
          other,
          bare,
          unknown,
          written,
          both,
          lines: yield* kit.lines,
          resource: all[1]?.waysIn[0]?.evidence[0]?.resource,
        };
      }),
    );
    const known = `${read.made.contextId} (backend, internal_service, address unknown)`;
    expect(read.bare).toBe(
      `this way in already reaches ${known}: send that context's id as context if it is what you reached, or context: "new" if it is another one`,
    );
    expect(read.unknown).toBe(read.bare);
    expect(read.written).toBe(read.bare);
    expect(read.both).toContain(
      `${known} and ${read.other.contextId} (app files, file_server, address unknown)`,
    );
    expect(read.resource).toBe("/etc/passwd");
    expect(read.lines).toEqual([
      `${A}: backend unknown`,
      `  GET ${A}/users/{id} <- 1:reached, 2:reached`,
      `${A}: app files unknown`,
      `  GET ${A}/users/{id} <- 2:reached`,
      `${A}: avatars unknown`,
      `  GET ${A}/avatar <- 3:reached`,
    ]);
  });

  test("4: an address learned later keeps the id; one another context there has, or a different one than it has, is refused naming the contexts", async () => {
    const read = await withKit((kit) =>
      Effect.gen(function* () {
        const seen = yield* kit.observe([
          `GET ${A}/users/1`,
          `POST ${A}/previews`,
        ]);
        const users = `GET ${A}/users/{id}`;
        const backend = yield* kit.connect(seen, users, { name: "backend" });
        const room = yield* kit.connect(
          seen,
          `POST ${A}/previews`,
          { address: LOOP, position: 1 },
          1,
        );
        const taken = yield* refusal(
          kit.check(users, { context: backend.contextId, address: LOOP }),
        );
        const later = yield* kit.observe([`GET ${A}/users/2`]);
        const learned = yield* kit.connect(later, users, {
          context: backend.contextId,
          address: "http://10.0.0.7:9000",
        });
        const different = yield* refusal(
          kit.check(users, {
            context: backend.contextId,
            address: "http://10.0.0.8",
          }),
        );
        const theirs = yield* refusal(
          kit.check(users, { context: backend.contextId, address: LOOP }),
        );
        // Known there now, so it is found by the address alone.
        yield* kit.check(users, { address: "10.0.0.7:9000" });
        return {
          backend,
          room,
          taken,
          learned,
          different,
          theirs,
          lines: yield* kit.lines,
        };
      }),
    );
    const roomLabel = `${read.room.contextId} (print room, internal_service, 127.0.0.1:4310)`;
    expect(read.learned).toEqual({ ...read.backend, created: false });
    expect(read.taken).toBe(
      `127.0.0.1:4310 is already ${roomLabel}, so ${read.backend.contextId} (backend, internal_service, address unknown) cannot take it: send ${read.room.contextId} if that is what you reached, or leave address out`,
    );
    const label = `${read.backend.contextId} (backend, internal_service, 10.0.0.7:9000)`;
    expect(read.different).toContain(`${label} is not at 10.0.0.8:80`);
    expect(read.theirs).toContain(
      `${label} is not at 127.0.0.1:4310, which is ${roomLabel}`,
    );
    expect(read.lines[0]).toBe(`${A}: backend 10.0.0.7:9000`);
  });

  test("4: a learned address goes back to unknown when the evidence that gave it is dismissed or withdrawn, and is free for another context; the address a context was created with stays", async () => {
    const read = await withKit((kit) =>
      Effect.gen(function* () {
        const users = `GET ${A}/users/{id}`;
        const one = yield* kit.observe([`GET ${A}/users/1`]);
        const backend = yield* kit.connect(one, users, { name: "backend" });
        const gave = yield* kit.pending([`GET ${A}/users/2`]);
        yield* kit.connect(gave, users, {
          context: backend.contextId,
          address: LOOP,
        });
        const held = yield* kit.lines;
        yield* gave.dismiss;
        const lost = yield* kit.lines;
        // Free again: a second context takes it, created with it this time.
        const created = yield* kit.pending([`POST ${A}/previews`]);
        const room = yield* kit.connect(created, `POST ${A}/previews`, {
          address: LOOP,
        });
        yield* created.dismiss;
        // The first context may still learn another, and lose it by a withdrawal.
        const more = yield* kit.observe([`GET ${A}/users/3`]);
        yield* kit.connect(more, users, {
          context: backend.contextId,
          address: "10.0.0.7:80",
        });
        const relearned = yield* kit.lines;
        yield* kit.sql`UPDATE relationship_evidence
            SET withdrawn_at = 20, withdrawn_reason = 'a typo'
            WHERE observation_id = ${more.id}`;
        return {
          backend,
          room,
          held,
          lost,
          relearned,
          end: yield* kit.lines,
        };
      }),
    );
    expect(read.held[0]).toBe(`${A}: backend 127.0.0.1:4310`);
    expect(read.lost).toEqual([
      `${A}: backend unknown`,
      `  GET ${A}/users/{id} <- 1:reached, 2:reached (dismissed)`,
    ]);
    expect(read.room.created).toBe(true);
    expect(read.relearned[0]).toBe(`${A}: backend 10.0.0.7:80`);
    expect(read.end).toEqual([
      `${A}: backend unknown`,
      `  GET ${A}/users/{id} <- 1:reached, 2:reached (dismissed), 4:reached`,
      `${A}: print room 127.0.0.1:4310`,
      `  POST ${A}/previews <- 3:reached (dismissed)`,
    ]);
  });

  test("4: any one proof holds a learned address, and only a proof of that context: the same address known behind another host does not", async () => {
    const read = await withKit((kit) =>
      Effect.gen(function* () {
        const users = `GET ${A}/users/{id}`;
        const one = yield* kit.observe([`GET ${A}/users/1`]);
        const { contextId } = yield* kit.connect(one, users, {
          name: "backend",
        });
        const learned = yield* kit.pending([`GET ${A}/users/2`]);
        const again = yield* kit.pending([`GET ${A}/users/3`]);
        for (const each of [learned, again])
          yield* kit.connect(each, users, {
            context: contextId,
            address: LOOP,
          });
        const other = yield* kit.observe([`POST ${B}/previews`]);
        yield* kit.connect(other, `POST ${B}/previews`, { address: LOOP });
        yield* learned.dismiss;
        const held = yield* kit.lines;
        yield* again.dismiss;
        return { held, lost: yield* kit.lines };
      }),
    );
    expect(read.held[0]).toBe(`${A}: backend 127.0.0.1:4310`);
    expect(read.lost[0]).toBe(`${A}: backend unknown`);
    expect(read.lost).toContain(`${B}: print room 127.0.0.1:4310`);
  });

  test("6: a known id with a way in on another host, or behind another context, is refused; so is one of another target", async () => {
    const read = await withKit((kit) =>
      Effect.gen(function* () {
        const seen = yield* kit.observe([
          `POST ${A}/previews`,
          `POST ${B}/previews`,
        ]);
        const room = yield* kit.connect(seen, `POST ${A}/previews`, {
          address: LOOP,
        });
        const crossed = yield* refusal(
          kit.check(`POST ${B}/previews`, { context: room.contextId }),
        );
        const behind = yield* refusal(
          kit.through(seen, room.contextId, {
            context: room.contextId,
            position: 1,
          }),
        );
        const via = { from: "context", contextId: room.contextId } as const;
        const foreign = yield* refusal(
          kit.contexts.checkConnection({
            targetId: "target-2",
            via,
            context: null,
            kind: "internal_service",
            name: "x",
            address: null,
          }),
        );
        const unknown = yield* refusal(
          kit.check(`POST ${A}/previews`, { context: "ctx_nope" }),
        );
        return { room, crossed, behind, foreign, unknown };
      }),
    );
    const elsewhere = `${read.room.contextId} was reached from somewhere else than this way in, and a service seen from two places is two contexts: send context: "new" with its kind and name`;
    expect(read.crossed).toBe(elsewhere);
    expect(read.behind).toBe(elsewhere);
    expect(read.foreign).toContain("is no context of this target");
    expect(read.unknown).toContain("'ctx_nope' is no context of this target");
  });

  test("a new context needs a kind and a name, a kind never changes, a file server takes no address, and evidence needs an asset its observation lists; a refusal writes nothing", async () => {
    const read = await withKit((kit) =>
      Effect.gen(function* () {
        const via = `GET ${A}/download`;
        const seen = yield* kit.observe([`GET ${A}/download`]);
        const other = yield* kit.observe([`GET ${A}/other`]);
        const refusals = [
          yield* refusal(kit.connect(seen, via, { name: "  " })),
          yield* refusal(kit.connect(seen, via, { kind: null })),
          yield* refusal(
            kit.connect(seen, via, { kind: "file_server", address: LOOP }),
          ),
          yield* refusal(kit.connect(seen, via, { address: "10.0.0.1" })),
          yield* refusal(
            kit.connect({ id: seen.id, assets: other.assets }, via),
          ),
        ];
        const empty = yield* kit.lines;
        const files = yield* kit.connect(seen, via, {
          kind: "file_server",
          name: "app files",
        });
        refusals.push(
          yield* refusal(
            kit.check(via, {
              context: files.contextId,
              kind: "internal_service",
            }),
          ),
          yield* refusal(
            kit.check(via, {
              context: files.contextId,
              kind: null,
              address: LOOP,
            }),
          ),
        );
        // A caller may catch the refusal and keep the rest of its transaction.
        const kept = yield* kit.sql.withTransaction(
          Effect.gen(function* () {
            yield* kit.sql`UPDATE execution_contexts SET name = 'files'`;
            yield* Effect.result(kit.connect(other, via));
            return true;
          }),
        );
        return { refusals, empty, kept, lines: yield* kit.lines };
      }),
    );
    for (const [index, word] of [
      "needs a kind",
      "needs a kind",
      "a file_server has no address",
      "names no port",
      "on no asset that observation",
      "a context's kind never changes",
      "is a file server and has no address",
    ].entries())
      expect(read.refusals[index]).toContain(word);
    expect(read.empty).toEqual([]);
    expect(read.kept).toBe(true);
    expect(read.lines).toEqual([
      `${A}: files unknown`,
      `  GET ${A}/download <- 1:reached`,
    ]);
  });

  test("a check before the way in is recorded reads the host alone: an address known there passes without a name, an id of another host is refused, and a host nothing recorded reaches nothing", async () => {
    const read = await withKit((kit) =>
      Effect.gen(function* () {
        const seen = yield* kit.observe([`POST ${A}/previews`, `GET ${B}/x`]);
        const room = yield* kit.connect(seen, `POST ${A}/previews`, {
          address: LOOP,
        });
        const check = (
          hostNodeId: string | null,
          more: { context?: string; name?: string; address?: string },
        ) =>
          kit.contexts.checkConnection({
            targetId: TARGET,
            via: { from: "new_node", hostNodeId },
            context: more.context ?? null,
            kind: more.name === undefined ? null : "internal_service",
            name: more.name ?? null,
            address: more.address ?? null,
          });
        const a = yield* kit.node(A);
        yield* check(a, { address: LOOP });
        yield* check(a, { context: room.contextId });
        yield* check(null, { name: "new one" });
        return [
          yield* refusal(check(yield* kit.node(B), { address: LOOP })),
          yield* refusal(
            check(yield* kit.node(B), { context: room.contextId }),
          ),
          yield* refusal(check(null, { context: room.contextId })),
        ];
      }),
    );
    expect(read[0]).toContain("needs a kind");
    expect(read[1]).toContain("was reached from somewhere else");
    expect(read[2]).toContain("was reached from somewhere else");
  });
});

describe("two writers at once", () => {
  test("for one address they end on one context; for an unknown one, two that both saw none stay two", async () => {
    const read = await withKit((kit) =>
      Effect.gen(function* () {
        const one = yield* kit.observe([`POST ${A}/previews`]);
        const two = yield* kit.observe([`POST ${A}/previews`]);
        const via = `POST ${A}/previews`;
        yield* kit.check(via, { address: LOOP });
        const known = yield* Effect.all(
          [one, two].map((each) =>
            kit.connect(each, via, { address: LOOP, checked: true }),
          ),
          { concurrency: "unbounded" },
        );
        const slow = yield* kit.observe([`GET ${B}/users/1`]);
        const slower = yield* kit.observe([`GET ${B}/users/2`]);
        const users = `GET ${B}/users/{id}`;
        yield* kit.check(users);
        const unknown = yield* Effect.all(
          [slow, slower].map((each) =>
            kit.connect(each, users, { name: "backend", checked: true }),
          ),
          { concurrency: "unbounded" },
        );
        // The index holds what the lookup would: a second row of one address is refused.
        const twin = yield* Effect.result(
          kit.sql`INSERT INTO execution_contexts (id, target_id, kind, vantage_node_id,
              name, address, created_by_observation_id, created_at)
            SELECT 'ctx_twin', target_id, kind, vantage_node_id, name, address,
                   created_by_observation_id, created_at
              FROM execution_contexts WHERE address IS NOT NULL`,
        );
        return { known, unknown, twin: twin._tag, lines: yield* kit.lines };
      }),
    );
    expect(new Set(read.known.map((each) => each.contextId)).size).toBe(1);
    expect(read.known.map((each) => each.created).sort()).toEqual([
      false,
      true,
    ]);
    expect(new Set(read.unknown.map((each) => each.contextId)).size).toBe(2);
    expect(read.twin).toBe("Failure");
    expect(read.lines.filter((line) => !line.startsWith(" "))).toEqual([
      `${A}: print room 127.0.0.1:4310`,
      `${B}: backend unknown`,
      `${B}: backend unknown`,
    ]);
  });
});

describe("a chain: a context behind a context", () => {
  test("the first is the second's vantage and way in, by all the same rules; one address behind two contexts is two", async () => {
    const read = await withKit((kit) =>
      Effect.gen(function* () {
        const seen = yield* kit.observe([
          `POST ${A}/previews`,
          `GET ${A}/users/1`,
        ]);
        const room = yield* kit.connect(seen, `POST ${A}/previews`, {
          address: LOOP,
        });
        const other = yield* kit.connect(
          seen,
          `GET ${A}/users/{id}`,
          { name: "backend", position: 1 },
          1,
        );
        const first = yield* kit.through(seen, room.contextId, {
          name: "vault",
          address: "10.0.0.9:80",
          position: 2,
        });
        const same = yield* kit.through(seen, room.contextId, {
          name: null,
          kind: null,
          address: "http://10.0.0.9",
          position: 3,
        });
        const behindOther = yield* kit.through(seen, other.contextId, {
          name: "vault",
          address: "10.0.0.9:80",
          position: 4,
        });
        const listed = yield* refusal(
          kit.through(seen, room.contextId, { position: 5 }),
        );
        return { first, same, behindOther, listed, lines: yield* kit.lines };
      }),
    );
    expect(read.same).toEqual({ ...read.first, created: false });
    expect(read.behindOther.created).toBe(true);
    expect(read.listed).toContain(
      `already reaches ${read.first.contextId} (vault, internal_service, 10.0.0.9:80)`,
    );
    expect(read.lines).toEqual([
      `${A}: print room 127.0.0.1:4310`,
      `  POST ${A}/previews <- 1:reached`,
      `${A}: backend unknown`,
      `  GET ${A}/users/{id} <- 1:reached`,
      "print room: vault 10.0.0.9:80",
      "  print room <- 1:reached, 1:reached",
      "backend: vault 10.0.0.9:80",
      "  backend <- 1:reached",
    ]);
  });
});

describe("the tree's corrections and a way in", () => {
  test("merge: a context both reach keeps one relationship with both proofs, one only the folded node reaches moves, through twins further down and onto the inferred template; no two contexts become one", async () => {
    const read = await withKit((kit) =>
      Effect.gen(function* () {
        const north = yield* kit.observe([
          `POST ${A}/shops/north/print`,
          `GET ${A}/shops/north/files/7`,
        ]);
        const south = yield* kit.observe([
          `POST ${A}/shops/south/print`,
          `GET ${A}/shops/south/files/8`,
        ]);
        const print = (name: string) => `POST ${A}/shops/${name}/print`;
        const files = (name: string) => `GET ${A}/shops/${name}/files/{id}`;
        yield* kit.connect(north, print("north"), { address: LOOP });
        yield* kit.connect(south, print("south"), { address: LOOP });
        yield* kit.connect(south, print("south"), {
          address: "10.0.0.7:80",
          context: "new",
          name: "vault",
          position: 1,
        });
        // Each file endpoint has an unknown context of its own: they stay two.
        yield* kit.connect(
          north,
          files("north"),
          { name: "north files", kind: "file_server", position: 1 },
          1,
        );
        yield* kit.connect(
          south,
          files("south"),
          { name: "south files", kind: "file_server", position: 2 },
          1,
        );
        const before = yield* kit.contexts.targetContexts(TARGET);
        yield* kit.store.mergeSurfaceNodes(TARGET, {
          paths: [`${A}/shops/north`, `${A}/shops/south`],
          name: "shop",
        });
        const after = yield* kit.contexts.targetContexts(TARGET);
        return {
          ids: [before, after].map((all) => all.map((each) => each.contextId)),
          lines: yield* kit.lines,
          relationships: yield* kit.sql`SELECT id FROM context_relationships`,
          orphans: yield* kit.orphans,
        };
      }),
    );
    expect(read.ids[1]).toEqual(read.ids[0] ?? []);
    expect(read.lines).toEqual([
      `${A}: print room 127.0.0.1:4310`,
      `  POST ${A}/shops/{shop}/print <- 1:reached, 2:reached`,
      `${A}: vault 10.0.0.7:80`,
      `  POST ${A}/shops/{shop}/print <- 2:reached`,
      `${A}: north files unknown`,
      `  GET ${A}/shops/{shop}/files/{id} <- 1:reached`,
      `${A}: south files unknown`,
      `  GET ${A}/shops/{shop}/files/{id} <- 2:reached`,
    ]);
    expect(read.relationships).toHaveLength(4);
    expect(read.orphans).toEqual([]);
  });

  test("split: evidence follows its asset, so a relationship that rests on two segments becomes two; one that rests on the moved segment alone moves whole and keeps its id; a way in on the template or on a member goes too, one above it stays", async () => {
    const read = await withKit((kit) =>
      Effect.gen(function* () {
        const via = `GET ${A}/orders/{id}`;
        const stays = yield* kit.observe([`GET ${A}/orders/1`]);
        const moves = yield* kit.observe([
          entry(`GET ${A}/orders/2024`, { members: ["query: url"] }),
        ]);
        const shared = yield* kit.connect(stays, via, { address: LOOP });
        yield* kit.connect(moves, via, { address: LOOP });
        const alone = yield* kit.connect(moves, via, {
          address: "10.0.0.7:80",
          context: "new",
          name: "vault",
          position: 1,
        });
        yield* kit.connect(moves, `${A}/orders/{id}`, {
          address: LOOP,
          position: 2,
          shows: "suggests",
        });
        yield* kit.connect(moves, `${via} query: url`, {
          address: LOOP,
          position: 3,
          shows: "impact",
        });
        yield* kit.connect(moves, `${A}/orders`, {
          address: LOOP,
          position: 4,
          shows: "suggests",
        });
        yield* kit.connect(moves, A, {
          address: LOOP,
          position: 5,
          shows: "suggests",
        });
        yield* kit.store.splitSurfaceTemplate(TARGET, {
          path: `${A}/orders/{id}`,
          segments: ["2024"],
        });
        const lines = yield* kit.lines;
        const all = yield* kit.contexts.targetContexts(TARGET);
        // And back: the merge of what the split divided is one relationship again.
        yield* kit.store.mergeSurfaceNodes(TARGET, {
          paths: [`${A}/orders/2024`, `${A}/orders/{id}`],
        });
        return {
          shared,
          alone,
          lines,
          kept: all.map((each) => each.waysIn.map((way) => way.relationshipId)),
          merged: yield* kit.lines,
          orphans: yield* kit.orphans,
        };
      }),
    );
    expect(read.lines).toEqual([
      `${A}: print room 127.0.0.1:4310`,
      `  GET ${A}/orders/2024 <- 2:reached`,
      `  GET ${A}/orders/2024 query: url <- 2:impact`,
      `  GET ${A}/orders/{id} <- 1:reached`,
      `  ${A} <- 2:suggests`,
      `  ${A}/orders <- 2:suggests`,
      `  ${A}/orders/2024 <- 2:suggests`,
      `${A}: vault 10.0.0.7:80`,
      `  GET ${A}/orders/2024 <- 2:reached`,
    ]);
    expect(read.kept[0]).toContain(read.shared.relationshipId);
    expect(read.kept[1]).toEqual([read.alone.relationshipId]);
    expect(read.merged).toEqual([
      `${A}: print room 127.0.0.1:4310`,
      `  GET ${A}/orders/{id} <- 1:reached, 2:reached`,
      `  GET ${A}/orders/{id} query: url <- 2:impact`,
      `  ${A} <- 2:suggests`,
      `  ${A}/orders <- 2:suggests`,
      `  ${A}/orders/{id} <- 2:suggests`,
      `${A}: vault 10.0.0.7:80`,
      `  GET ${A}/orders/{id} <- 2:reached`,
    ]);
    expect(read.orphans).toEqual([]);
  });

  test("split of every segment: the emptied template goes, and no way in is left on it", async () => {
    const read = await withKit((kit) =>
      Effect.gen(function* () {
        const seen = yield* kit.observe([
          `GET ${A}/orders/1/x`,
          `GET ${A}/orders/2/x`,
        ]);
        const via = `GET ${A}/orders/{id}/x`;
        yield* kit.connect(seen, via, { address: LOOP });
        yield* kit.connect(seen, via, { address: LOOP, position: 1 }, 1);
        yield* kit.connect(seen, `${A}/orders/{id}/x`, {
          address: LOOP,
          position: 2,
        });
        yield* kit.store.splitSurfaceTemplate(TARGET, {
          path: `${A}/orders/{id}`,
          segments: ["1", "2"],
        });
        return {
          lines: yield* kit.lines,
          tree: [...(yield* kit.paths).values()],
          orphans: yield* kit.orphans,
        };
      }),
    );
    expect(read.lines).toEqual([
      `${A}: print room 127.0.0.1:4310`,
      `  GET ${A}/orders/1/x <- 1:reached`,
      `  GET ${A}/orders/2/x <- 1:reached`,
      `  ${A}/orders/1/x <- 1:reached`,
    ]);
    expect(read.tree.filter((path) => path.includes("{id}"))).toEqual([]);
    expect(read.orphans).toEqual([]);
  });

  test("a gRPC declaration takes the asset's evidence to the method, a member's to that member there; another asset's evidence stays, and a way in on the prefix or the host does too", async () => {
    const read = await withKit((kit) =>
      Effect.gen(function* () {
        const rest = `POST ${A}/api/{id}/acme.Orders/Get`;
        const url = (id: number) =>
          `POST ${A}/api/${String(id)}/acme.Orders/Get`;
        const seen = yield* kit.observe([
          entry(url(1), { members: ["body: url", "cookie: session"] }),
          url(2),
        ]);
        const at = (via: string, position: number, asset = 0) =>
          kit.connect(seen, via, { address: LOOP, position }, asset);
        yield* at(rest, 0);
        yield* at(rest, 1, 1);
        yield* at(`${rest} body: url`, 2);
        yield* at(`${A}/api/{id}/acme.Orders`, 3);
        yield* at(`${A}/api/{id}`, 4);
        yield* at(`${A} cookie: session`, 5);
        yield* kit.store.recordAsset(CALLER, {
          operationId: nextOperation(),
          kind: "endpoint",
          url: `http://${A}/api/1/acme.Orders/Get`,
          method: "POST",
          note: "it answers gRPC-web",
          operation: { protocol: "grpc", key: "/acme.Orders/Get" },
        });
        const first = yield* kit.lines;
        yield* kit.store.recordAsset(CALLER, {
          operationId: nextOperation(),
          kind: "endpoint",
          url: `http://${A}/api/2/acme.Orders/Get`,
          method: "POST",
          note: "so does this one",
          operation: { protocol: "grpc", key: "/acme.Orders/Get" },
        });
        return {
          first,
          second: yield* kit.lines,
          orphans: yield* kit.orphans,
        };
      }),
    );
    const method = `${A}/api/{id} grpc:/acme.Orders/Get`;
    expect([...read.first].sort()).toEqual(
      [
        `${A}: print room 127.0.0.1:4310`,
        `  ${method} <- 1:reached, 1:reached`,
        `  ${method} body: url <- 1:reached`,
        `  POST ${A}/api/{id}/acme.Orders/Get <- 1:reached`,
        `  ${A}/api/{id} <- 1:reached`,
        `  ${A} cookie: session <- 1:reached`,
      ].sort(),
    );
    expect([...read.second].sort()).toEqual(
      [
        `${A}: print room 127.0.0.1:4310`,
        `  ${method} <- 1:reached, 1:reached, 1:reached`,
        `  ${method} body: url <- 1:reached`,
        `  ${A}/api/{id} <- 1:reached`,
        `  ${A} cookie: session <- 1:reached`,
      ].sort(),
    );
    expect(read.orphans).toEqual([]);
  });

  test("prune: a node with a way in on it, and the host a context is seen from, are not empty; the same nodes without one go", async () => {
    const read = await withKit((kit) =>
      Effect.gen(function* () {
        // Each host's one endpoint is re-hung on its gRPC method, which empties the REST
        // nodes above it; on A a way in is held there by another observation's asset.
        const seen = yield* kit.observe([
          `POST ${A}/acme.Orders/Get`,
          `POST ${B}/acme.Orders/Get`,
          `GET ${A}/login`,
        ]);
        yield* kit.connect(
          seen,
          `POST ${A}/acme.Orders/Get`,
          { address: LOOP },
          2,
        );
        for (const host of [A, B])
          yield* kit.store.recordAsset(CALLER, {
            operationId: nextOperation(),
            kind: "endpoint",
            url: `http://${host}/acme.Orders/Get`,
            method: "POST",
            note: "gRPC",
            operation: { protocol: "grpc", key: "/acme.Orders/Get" },
          });
        // A host nothing hangs on any more, but one context is seen from.
        yield* kit.sql`INSERT INTO surface_nodes
            (id, target_id, parent_id, level, key, protocol, created_at)
          VALUES ('nod_lone', ${TARGET}, NULL, 'host', 'lone.test:80', NULL, 1),
                 ('nod_leaf', ${TARGET}, 'nod_lone', 'namespace', '/x', 'rest', 1)`;
        yield* kit.sql`INSERT INTO execution_contexts (id, target_id, kind, vantage_node_id,
            name, created_by_observation_id, created_at)
          VALUES ('ctx_lone', ${TARGET}, 'file_server', 'nod_lone', 'files', ${seen.id}, 1)`;
        // Retiring the rule that held the leaf prunes it, and asks the host in turn.
        const rule = yield* kit.store.writeConstraint(TARGET, {
          nodePath: "lone.test:80/x",
          kind: "policy",
          rule: "Slowly.",
          why: null,
        });
        yield* kit.store.retireConstraint(TARGET, rule.id);
        return {
          tree: [...(yield* kit.paths).values()],
          orphans: yield* kit.orphans,
        };
      }),
    );
    expect(read.tree).toContain(`POST ${A}/acme.Orders/Get`);
    expect(read.tree).not.toContain(`POST ${B}/acme.Orders/Get`);
    expect(read.tree).not.toContain(`${B}/acme.Orders`);
    expect(read.tree).toContain("lone.test:80");
    expect(read.tree).not.toContain("lone.test:80/x");
    expect(read.orphans).toEqual([]);
  });
});
