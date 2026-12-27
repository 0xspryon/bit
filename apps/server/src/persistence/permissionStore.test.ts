/**
 * What agents may do with a service or files reached through an in-scope host (round
 * contexts4): the contract's one function over every combination and along a chain, and the
 * decisions against a real SQLite file.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  SERVICE_OPTIONS,
  isBeyond,
  servicePermissionOf,
  servicePermissionsOf,
  serviceScopeOf,
  type HeldPermission,
  type OptionSetter,
  type PermissionReason,
  type ServiceOption,
  type ServiceScope,
} from "@bit/contracts";
import { Effect, Layer, Result } from "effect";
import { SqlClient } from "effect/sql";

import {
  makeContextOperations,
  type ConnectionWayIn,
  type WriteConnectionInput,
} from "./contextStore";
import { multiCaseInput } from "./fixtures";
import { sqliteLayer } from "./sql";
import { ObservationStore, type AttemptCaller } from "./store";

const HELD: readonly HeldPermission[] = ["in_scope", ...SERVICE_OPTIONS];
/** Most allowed first; in scope and full access are the same. */
const rank = (holds: HeldPermission) => Math.max(1, HELD.indexOf(holds));

describe("what holds for a service, and why", () => {
  test("over every combination: the scope's exclusion wins, no service is allowed more than the one in front, and otherwise its own option, the scope, the target", () => {
    let seen = 0;
    for (const own of [null, ...SERVICE_OPTIONS])
      for (const scope of ["in", "out", undefined] as const)
        for (const front of [null, ...HELD])
          for (const target of SERVICE_OPTIONS) {
            const { holds, because } = servicePermissionOf({
              own,
              scope,
              front,
              target,
            });
            const said = `${String(own)} ${String(scope)} ${String(front)} ${target}: ${holds} ${because}`;
            seen += 1;
            if (scope === "out") {
              expect(said).toEndWith(": excluded scope_out");
              continue;
            }
            // Never more than the service in front, whatever is set.
            if (front !== null)
              expect(`${said} ${String(rank(holds) >= rank(front))}`).toEndWith(
                " true",
              );
            // What it would have by itself.
            const [alone, why]: [HeldPermission, PermissionReason] =
              own !== null
                ? [own, "own"]
                : scope === "in"
                  ? ["in_scope", "scope_in"]
                  : [target, "target"];
            const limited = front !== null && rank(front) > rank(alone);
            expect(said).toEndWith(
              limited ? `: ${front} front` : `: ${alone} ${why}`,
            );
          }
    expect(seen).toBe(180);
  });

  test("along a chain each is limited by what holds in front of it, in any order they are given", () => {
    const service = (
      id: string,
      frontId: string | null,
      own: ServiceOption | null,
      address: string | null = null,
    ) => ({ id, frontId, own, address });
    const scope: ServiceScope = {
      entries: [entry("in", "acme.test"), entry("out", "pay.acme.test")],
      hostLabels: [],
    };
    const held = (
      services: readonly ReturnType<typeof service>[],
      target: ServiceOption,
    ) =>
      Object.fromEntries(
        [...servicePermissionsOf(services, target, scope)].map(
          ([id, permission]) => [
            id,
            `${permission.holds} ${permission.because}`,
          ],
        ),
      );
    const chain = [
      service("a", null, "report_only"),
      service("b", "a", "full_access"),
      service("c", "b", null),
      service("d", "c", "excluded"),
      service("e", "d", "full_access"),
    ];
    const expected = {
      a: "report_only own",
      b: "report_only front",
      c: "report_only front",
      d: "excluded own",
      e: "excluded front",
    };
    expect(held(chain, "full_access")).toEqual(expected);
    expect(held([...chain].reverse(), "full_access")).toEqual(expected);
    // Excluded by the scope in front excludes what is behind it; in scope there does not
    // carry over.
    expect(
      held(
        [
          service("out", null, "full_access", "pay.acme.test:80"),
          service("behind", "out", "full_access"),
          service("in", null, null, "www.acme.test:80"),
          service("follows", "in", null),
          service("less", null, "excluded", "www.acme.test:81"),
        ],
        "report_only",
      ),
    ).toEqual({
      out: "excluded scope_out",
      behind: "excluded front",
      in: "in_scope scope_in",
      follows: "report_only target",
      less: "excluded own",
    });
    // Two that name each other end, rather than walk for ever.
    expect(
      Object.keys(
        held([service("x", "y", null), service("y", "x", null)], "excluded"),
      ).sort(),
    ).toEqual(["x", "y"]);
  });

  test("the scope is matched by an address's host, never by a loopback one, and what covers nothing decides nothing", () => {
    const scope: ServiceScope = {
      entries: [
        entry("in", "acme.test"),
        entry("out", "127.0.0.1", "host"),
        entry("out", "localhost", "host"),
        entry("in", "10.0.0.0/8", "cidr"),
      ],
      hostLabels: [
        {
          targetId: "t",
          host: "db.acme.test",
          state: "out",
          reason: null,
          setBy: "t/operator",
          setAt: 1,
        },
      ],
    };
    expect(
      [
        "db.acme.test:5432",
        "api.acme.test:80",
        "10.1.2.3:80",
        "127.0.0.1:4310",
        "127.9.9.9:80",
        "[::1]:80",
        "cache:6379",
        null,
      ].map((address) => serviceScopeOf(address, scope)),
    ).toEqual([
      "out",
      "in",
      "in",
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
    ]);
  });

  test("in scope and full access are equal in a chain: neither limits the other", () => {
    const behind = (front: HeldPermission, own: ServiceOption | null) =>
      servicePermissionOf({
        own,
        scope: own === null ? "in" : undefined,
        front,
        target: "excluded",
      });
    expect(behind("in_scope", "full_access")).toEqual({
      holds: "full_access",
      because: "own",
    });
    expect(behind("full_access", null)).toEqual({
      holds: "in_scope",
      because: "scope_in",
    });
  });

  test("an option is beyond only what allows less", () => {
    expect(
      SERVICE_OPTIONS.map((option) =>
        [null, ...HELD].filter((front) => isBeyond(option, front)),
      ),
    ).toEqual([["report_only", "excluded"], ["excluded"], []]);
  });
});

function entry(
  effect: "in" | "out",
  value: string,
  kind: "subtree" | "host" | "cidr" = "subtree",
): ServiceScope["entries"][number] {
  return {
    entryId: `ent_${value}`,
    targetId: "t",
    effect,
    kind,
    value,
    source: "operator",
    note: null,
    createdAt: 1,
  };
}

/* ── The store ───────────────────────────────────────────────────────────────── */

const directories: string[] = [];
afterEach(() => {
  while (directories.length > 0) {
    const directory = directories.pop();
    if (directory !== undefined)
      rmSync(directory, { recursive: true, force: true });
  }
});

const TARGET = "target-1";
const OPERATOR: OptionSetter = { by: "operator" };
const AGENT: OptionSetter = {
  by: "goal_agent",
  goalId: "goal-1",
  goalSessionId: "gas-1",
  words: "You can read the print room.",
};

/** One attempt per number: 1 and 2 on the first target, 3 on the second. */
const targetOf = (n: number) => (n === 3 ? "target-2" : TARGET);
const callerOf = (n: number): AttemptCaller => ({
  _tag: "attempt",
  callerScope: `${targetOf(n)}/attempt-${String(n)}`,
  targetId: targetOf(n),
  intentId: `intent-${String(n)}`,
  attemptId: `attempt-${String(n)}`,
  harnessSessionId: `ses_${String(n)}`,
  workerId: "worker-1",
  attemptFence: 0,
});

let operation = 0;

/**
 * A target with two hosts: behind `a.test` a print room and, through that, an archive;
 * behind `b.test` a queue with an address the scope can cover. Attempt 1's intent names an
 * endpoint of `a.test`, attempt 2's one of `b.test`.
 */
const makeKit = Effect.gen(function* () {
  const store = yield* ObservationStore;
  const sql = yield* SqlClient.SqlClient;
  const contexts = yield* makeContextOperations({
    appendEvent: () => Effect.void,
  });
  for (const n of [1, 2, 3])
    yield* store.seedAttempt({
      targetId: targetOf(n),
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
  const reach = Effect.fnUntraced(function* (
    n: number,
    host: string,
    said: Pick<WriteConnectionInput, "name" | "address">,
    through?: string,
  ) {
    const targetId = targetOf(n);
    const observed = yield* store.recordObservation(
      callerOf(n),
      multiCaseInput({
        operationId: `op-${String((operation += 1))}`,
        assets: [
          { url: `http://${host}/fetch`, method: "POST", relation: "tested" },
        ],
      }),
    );
    const nodes = yield* store.surfaceTree(targetId);
    const node = nodes.find((each) => each.path.includes(`${host}:80/fetch`));
    const via: ConnectionWayIn =
      through === undefined
        ? {
            from: "node",
            nodeId: node?.nodeId ?? "",
            assetId: observed.assets?.[0]?.assetId ?? "",
          }
        : { from: "context", contextId: through };
    const written = yield* sql.withTransaction(
      contexts.writeConnection({
        targetId,
        observationId: observed.observationId,
        position: 0,
        context: null,
        kind: "internal_service",
        shows: "reached",
        resource: null,
        checked: false,
        at: 10,
        via,
        ...said,
      }),
    );
    return { contextId: written.contextId, nodeId: node?.nodeId ?? "" };
  });
  const print = yield* reach(1, "a.test", {
    name: "print room",
    address: "127.0.0.1:4310",
  });
  const archive = yield* reach(
    1,
    "a.test",
    { name: "archive", address: "10.0.0.9:80" },
    print.contextId,
  );
  const queue = yield* reach(2, "b.test", {
    name: "queue",
    address: "queue.acme.test:80",
  });
  const elsewhere = yield* reach(3, "c.test", {
    name: "elsewhere",
    address: null,
  });
  // An intent recorded without a node stands on the target's first host.
  yield* sql`DELETE FROM intent_nodes`;
  for (const [n, nodeId] of [
    [1, print.nodeId],
    [2, queue.nodeId],
  ] as const)
    yield* sql`INSERT INTO intent_nodes (intent_id, node_id, position)
      VALUES (${`intent-${String(n)}`}, ${nodeId}, 0)`;
  yield* store.recordGoalSession({
    goalSessionId: "gas-1",
    goalId: "goal-1",
    targetId: TARGET,
    harnessSessionId: "ses_g",
    harnessInstanceId: "pi",
    model: "m",
  });
  const set = (
    contextId: string | null,
    option: ServiceOption | null,
    by: OptionSetter = OPERATOR,
  ) => store.setServicePermission(TARGET, { contextId, option, by });
  const held = Effect.map(store.targetPermissions(TARGET), (now) => [
    now.target,
    ...now.services.map(
      (each) =>
        `${each.name}: ${each.permission.holds} ${each.permission.because}`,
    ),
  ]);
  return {
    store,
    sql,
    set,
    held,
    reach,
    print: print.contextId,
    archive: archive.contextId,
    queue: queue.contextId,
    elsewhere: elsewhere.contextId,
  };
});

const withKit = <T, E>(
  use: (
    kit: Effect.Success<typeof makeKit>,
  ) => Effect.Effect<T, E, SqlClient.SqlClient>,
): Promise<T> => {
  const directory = mkdtempSync(join(tmpdir(), "bit-permissions-"));
  directories.push(directory);
  return Effect.runPromise(
    Effect.scoped(
      Effect.flatMap(makeKit, use).pipe(
        Effect.provide(
          ObservationStore.layerWithClient.pipe(
            Layer.provideMerge(sqliteLayer(join(directory, "hunt.sqlite"))),
          ),
        ),
      ),
    ),
  );
};

const refusal = <T, E extends { readonly _tag: string }, R>(
  effect: Effect.Effect<T, E, R>,
): Effect.Effect<string, never, R> =>
  Effect.flatMap(Effect.result(effect), (result) =>
    Result.isFailure(result) && result.failure._tag === "OptionRefused"
      ? Effect.succeed((result.failure as unknown as { detail: string }).detail)
      : Effect.die(new Error(`expected a refusal: ${JSON.stringify(result)}`)),
  );

describe("the options a target holds", () => {
  test("every target starts at report_only with nothing set; the newest row holds, and the rest is the history, newest first, with who and their words", async () => {
    const read = await withKit((kit) =>
      Effect.gen(function* () {
        const start = yield* kit.store.targetPermissions(TARGET);
        yield* kit.set(kit.print, "excluded");
        yield* kit.set(kit.print, "full_access", AGENT);
        yield* kit.set(null, "excluded");
        const now = yield* kit.store.targetPermissions(TARGET);
        const held = yield* kit.held;
        yield* kit.set(kit.print, null);
        return {
          start,
          now,
          held,
          after: yield* kit.held,
          rows: (yield* kit.sql`SELECT * FROM context_permissions`).length,
          events: yield* kit.sql<{
            caller_scope: string;
            payload: string;
          }>`SELECT caller_scope, payload FROM events WHERE kind = 'permission.set'
              ORDER BY sequence`,
          other: (yield* kit.store.targetPermissions("target-2")).revision,
        };
      }),
    );
    expect(read.start).toMatchObject({
      revision: 0,
      target: "report_only",
      targetLastSet: null,
      anySet: false,
    });
    expect(read.held).toEqual([
      "excluded",
      "print room: full_access own",
      "archive: excluded target",
      "queue: excluded target",
    ]);
    expect(
      read.now.services[0]?.history.map(({ option, setBy }) => [option, setBy]),
    ).toEqual([
      ["full_access", AGENT],
      ["excluded", OPERATOR],
    ]);
    expect(read.now.targetLastSet).toMatchObject({
      option: "excluded",
      setBy: OPERATOR,
    });
    expect(read.after[1]).toBe("print room: excluded target");
    expect(read.rows).toBe(4);
    expect(read.events.map((event) => event.caller_scope)).toEqual([
      `${TARGET}/operator`,
      `${TARGET}/goal/goal-1/gas-1`,
      `${TARGET}/operator`,
      `${TARGET}/operator`,
    ]);
    expect(JSON.parse(read.events[1]?.payload ?? "")).toMatchObject({
      service: "print room",
      option: "full_access",
      setBy: AGENT,
    });
    expect(read.other).toBe(0);
  });

  test("a read_only from before stays in the history; were one the newest, it would hold as report_only", async () => {
    const read = await withKit((kit) =>
      Effect.gen(function* () {
        const old = (contextId: string | null, at: number) =>
          kit.sql`INSERT INTO context_permissions (target_id, context_id, decision,
                set_by, set_at)
              VALUES (${TARGET}, ${contextId}, 'read_only', 'operator', ${at})`;
        yield* old(kit.print, 1);
        yield* old(kit.queue, 2);
        yield* old(null, 3);
        const newest = yield* kit.held;
        yield* kit.set(null, "full_access");
        yield* kit.set(kit.print, "excluded");
        const { services } = yield* kit.store.targetPermissions(TARGET);
        return {
          newest,
          now: yield* kit.held,
          history: services[0]?.history.map((each) => each.option),
        };
      }),
    );
    expect(read.newest).toEqual([
      "report_only",
      "print room: report_only own",
      "archive: report_only target",
      "queue: report_only own",
    ]);
    expect(read.now).toEqual([
      "full_access",
      "print room: excluded own",
      "archive: excluded front",
      "queue: report_only own",
    ]);
    expect(read.history).toEqual(["excluded", "read_only"]);
  });

  test("setting what is set already writes nothing and tells nobody", async () => {
    const read = await withKit((kit) =>
      Effect.gen(function* () {
        const same = [
          yield* kit.set(null, "report_only"),
          yield* kit.set(kit.print, null),
        ];
        yield* kit.set(kit.print, "excluded");
        same.push(yield* kit.set(kit.print, "excluded", AGENT));
        return {
          same: same.map(({ changed, attemptIds }) => [changed, attemptIds]),
          rows: (yield* kit.sql`SELECT * FROM context_permissions`).length,
        };
      }),
    );
    expect(read).toEqual({ same: Array(3).fill([false, []]), rows: 1 });
  });

  test("the operator's scope decides over what is set, which holds again when the entry goes; an entry for this machine's own loopback decides nothing", async () => {
    const read = await withKit((kit) =>
      Effect.gen(function* () {
        const operator = {
          callerScope: `${TARGET}/operator`,
          targetId: TARGET,
        };
        const add = (effect: "in" | "out", value: string) =>
          kit.store.addScopeEntry(operator, {
            effect,
            kind: "host",
            value,
            source: "operator",
          });
        yield* add("out", "127.0.0.1");
        yield* add("in", "queue.acme.test");
        const inScope = yield* kit.held;
        yield* kit.set(kit.queue, "full_access");
        const own = yield* kit.held;
        yield* kit.store.setHostScopeLabel(operator, {
          host: "queue.acme.test",
          state: "out",
          reason: null,
        });
        const out = yield* kit.held;
        const refused = [
          yield* refusal(kit.set(kit.queue, "report_only", AGENT)),
          yield* refusal(kit.set(kit.queue, null)),
        ];
        yield* kit.store.clearHostScopeLabel(operator, "queue.acme.test");
        return { inScope, own, out, refused, again: yield* kit.held };
      }),
    );
    expect(read.inScope).toEqual([
      "report_only",
      "print room: report_only target",
      "archive: report_only target",
      "queue: in_scope scope_in",
    ]);
    expect(read.own[3]).toBe("queue: full_access own");
    expect(read.out[3]).toBe("queue: excluded scope_out");
    expect(read.refused).toEqual(
      Array(2).fill(
        "Not set: “queue” is excluded by the target's scope, and that is changed there.",
      ),
    );
    expect(read.again[3]).toBe("queue: full_access own");
  });

  test("a service is never allowed more than the one in front: refused when it is set, and a choice made before is kept and holds again", async () => {
    const read = await withKit((kit) =>
      Effect.gen(function* () {
        const beyond = yield* refusal(kit.set(kit.archive, "full_access"));
        yield* kit.set(null, "full_access");
        yield* kit.set(kit.archive, "full_access");
        yield* kit.set(null, "report_only");
        const limited = yield* kit.held;
        yield* kit.set(kit.print, "excluded");
        const excluded = yield* kit.held;
        const less = yield* refusal(kit.set(kit.archive, "report_only"));
        yield* kit.set(kit.print, "full_access");
        return { beyond, limited, excluded, less, again: yield* kit.held };
      }),
    );
    expect(read.beyond).toBe(
      "Not set: “archive” is reached through “print room”, which is Report only. It can't be allowed more than that.",
    );
    expect(read.limited[2]).toBe("archive: report_only front");
    expect(read.excluded[2]).toBe("archive: excluded front");
    expect(read.less).toContain("“print room”, which is Excluded.");
    expect(read.again[2]).toBe("archive: full_access own");
  });

  test("another target's service is unknown, as one that never was, and the target itself can't follow anything; nothing is written", async () => {
    const read = await withKit((kit) =>
      Effect.gen(function* () {
        return {
          refused: [
            yield* refusal(kit.set(kit.elsewhere, "full_access")),
            yield* refusal(kit.set("ctx_nope", "full_access", AGENT)),
            yield* refusal(kit.set(null, null)),
          ].map((each) => each.replace(kit.elsewhere, "ctx_nope")),
          rows: (yield* kit.sql`SELECT * FROM context_permissions`).length,
          events: (yield* kit.sql`SELECT * FROM events
            WHERE kind = 'permission.set'`).length,
        };
      }),
    );
    expect(read.refused).toEqual([
      "Not set: 'ctx_nope' is no service of this target.",
      "Not set: 'ctx_nope' is no service of this target.",
      "Not set: the target itself always has an option. Only a service can follow it.",
    ]);
    expect([read.rows, read.events]).toEqual([0, 0]);
  });
});

describe("who a set option reaches", () => {
  test("the target's reaches every running worker of the target; a service's those on the host its chain starts at; nobody when what holds stays the same", async () => {
    const read = await withKit((kit) =>
      Effect.gen(function* () {
        const told = (change: { readonly attemptIds: readonly string[] }) =>
          change.attemptIds;
        const service = told(yield* kit.set(kit.queue, "excluded"));
        // The last of a chain is on the host the chain starts at.
        const vault = yield* kit.reach(
          1,
          "a.test",
          { name: "vault", address: null },
          kit.archive,
        );
        const third = told(yield* kit.set(vault.contextId, "excluded"));
        const chained = told(yield* kit.set(kit.archive, "excluded"));
        // It had what the target gives; giving it the same as its own changes nothing.
        const same = told(yield* kit.set(kit.print, "report_only"));
        const target = told(yield* kit.set(null, "full_access"));
        yield* kit.sql`UPDATE attempts SET status = 'completed'
          WHERE id = 'attempt-2'`;
        const ended = told(yield* kit.set(null, "excluded"));
        return { service, third, chained, same, target, ended };
      }),
    );
    expect(read).toEqual({
      service: ["attempt-2"],
      third: ["attempt-1"],
      chained: ["attempt-1"],
      same: [],
      target: ["attempt-1", "attempt-2"],
      ended: ["attempt-1"],
    });
  });

  test("what was set since a revision, and whether it reaches one attempt", async () => {
    const read = await withKit((kit) =>
      Effect.gen(function* () {
        const { revision } = yield* kit.set(kit.queue, "excluded");
        const quiet = yield* kit.store.permissionsSetSince(TARGET, revision);
        yield* kit.set(kit.print, "full_access");
        yield* kit.set(kit.print, "excluded");
        const since = yield* kit.store.permissionsSetSince(TARGET, revision);
        const reaches = (attemptId: string) =>
          kit.store.permissionsReachedSince(TARGET, attemptId, revision);
        const service = [
          yield* reaches("attempt-1"),
          yield* reaches("attempt-2"),
        ];
        yield* kit.set(null, "full_access");
        return {
          quiet: [quiet.target, quiet.services.length],
          since: [since.target, since.services.map((each) => each.name)],
          service,
          target: yield* reaches("attempt-2"),
        };
      }),
    );
    expect(read).toEqual({
      quiet: [false, 0],
      since: [false, ["print room"]],
      service: [true, false],
      target: true,
    });
  });

  test("a goal session knows what was set before it was opened and what it set itself; an older change it was not told of stays owed", async () => {
    const read = await withKit((kit) =>
      Effect.gen(function* () {
        const told = Effect.map(
          kit.store.goalSessionById("gas-1"),
          (session) => session?.permissionsTold,
        );
        const opened = yield* told;
        const own = yield* kit.set(kit.queue, "excluded", AGENT);
        const afterOwn = yield* told;
        yield* kit.set(null, "excluded");
        const last = yield* kit.set(kit.queue, "full_access", AGENT);
        const owed = yield* told;
        yield* kit.store.recordGoalSessionPermissionsTold(
          "gas-1",
          last.revision,
        );
        yield* kit.store.recordGoalSessionPermissionsTold("gas-1", 1);
        yield* kit.store.recordGoalSession({
          goalSessionId: "gas-2",
          goalId: "goal-1",
          targetId: TARGET,
          harnessSessionId: "ses_h",
          harnessInstanceId: "pi",
          model: "m",
        });
        return {
          opened,
          own: afterOwn === own.revision,
          owed: owed === own.revision,
          told: (yield* told) === last.revision,
          second:
            (yield* kit.store.goalSessionById("gas-2"))?.permissionsTold ===
            last.revision,
        };
      }),
    );
    expect(read).toEqual({
      opened: 0,
      own: true,
      owed: true,
      told: true,
      second: true,
    });
  });
});
