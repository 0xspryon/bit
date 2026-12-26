/**
 * `bit_read_task` and the write gate end to end (goal port slice F): a worker the run
 * supervisor starts, its credential at the real MCP route, and the one task registry both
 * share — as `main.ts` wires them.
 *
 * In order: the worker is offered `read_task`; a write before it is refused, naming the
 * revision; `read_task` answers the intent, its neighbours and the brief bit used to send as
 * the first message; the write then lands; an intent the operator adds beside it is a new
 * revision, which nothing is queued into the worker to say (fix 1, F review M1): its next
 * write is refused, naming the revision, until it reads the task again.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { taskRevisionMessage } from "@bit/prompts";
import {
  Context,
  Effect,
  Layer,
  ManagedRuntime,
  Redacted,
  Stream,
} from "effect";

import { AgentHarness } from "../harness/agentHarness";
import { HarnessResolver } from "../harness/resolver";
import { stubHarness } from "../harness/stubHarness";
import { ControlPlaneEndpoint } from "../http/controlPlane";
import { callerOf, McpCredentials } from "../mcp/credentials";
import { McpCallCounter } from "../mcp/server";
import { multiCaseWireArgs, openStartedGoal } from "../persistence/fixtures";
import { FleetStore, fleetRootsAt } from "../persistence/fleet";
import { operatorScope } from "../persistence/store";
import { TargetStores, withTargetStore } from "../persistence/targetStores";
import { RunNarrations } from "../run/narration";
import { RunSupervisor, WorkerEndpoints } from "../run/supervisor";
import { SessionTasks, taskKey } from "./sessionTasks";
import { seedEveryTargetsTestAgents } from "./testAgents";

const directory = mkdtempSync(join(tmpdir(), "bit-task-gate-"));
const TARGET = "alpha";
const PROTOCOL_VERSION = "2026-07-28";

const fleet = FleetStore.layer(fleetRootsAt(join(directory, "fleet")));
const stores = TargetStores.layer.pipe(Layer.provide(fleet));
const credentials = McpCredentials.layer;
const tasks = SessionTasks.layer;

/** The token the supervisor minted, and every message bit sent the session. */
const seen: { token?: string; prompts: string[] } = { prompts: [] };
const fakeHarness = Layer.succeed(
  AgentHarness,
  stubHarness({
    registerMcpServer: (_sessionId, _name, config) =>
      Effect.sync(() => {
        seen.token = Redacted.value(
          config.headers["authorization"] ?? Redacted.make(""),
        ).replace(/^Bearer /, "");
      }),
    prompt: (_sessionId, text) =>
      Effect.sync(() => {
        seen.prompts.push(text);
        return { delivered: true };
      }),
    waitForIdle: () => Effect.never,
    interruptSession: () => Effect.succeed(true),
    sessionEvents: () => Stream.never,
  }),
);

class Tasks extends Context.Service<Tasks, SessionTasks["Service"]>()(
  "test/Tasks",
) {}

const base = Layer.mergeAll(
  fleet,
  stores,
  credentials,
  tasks,
  // The endpoint reads the same registry the supervisor registers into.
  Layer.unwrap(
    Effect.map(SessionTasks, (shared) =>
      ControlPlaneEndpoint.layer({
        tasks: Layer.succeed(SessionTasks, shared),
      }),
    ),
  ),
).pipe(
  Layer.provideMerge(credentials),
  Layer.provideMerge(McpCallCounter.layer),
  Layer.provideMerge(stores),
  Layer.provideMerge(fleet),
  Layer.provideMerge(tasks),
);

const supervisorLayer = RunSupervisor.layer.pipe(
  Layer.provide(HarnessResolver.single),
  Layer.provide(fakeHarness),
  Layer.provide(RunNarrations.layer),
  Layer.provide(WorkerEndpoints.fromEndpoint),
);

const runtime = ManagedRuntime.make(
  Layer.provideMerge(
    Layer.merge(
      supervisorLayer,
      Layer.effect(
        Tasks,
        Effect.map(SessionTasks, (each) => each),
      ),
    ),
    base,
  ),
);

let url = "";
let nextId = 1;
let attemptId = "";

const call = async (
  name: string,
  args: Record<string, unknown>,
  as: { readonly url: string; readonly token: string } = {
    url,
    token: seen.token ?? "",
  },
) => {
  const response = await fetch(as.url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": PROTOCOL_VERSION,
      "mcp-method": "tools/call",
      "mcp-name": name,
      authorization: `Bearer ${as.token}`,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: nextId++,
      method: "tools/call",
      params: {
        name,
        arguments: args,
        _meta: {
          "io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION,
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      },
    }),
  });
  const body = (await response.json()) as {
    result?: { isError?: boolean; content?: { text?: string }[] };
  };
  const text = body.result?.content?.[0]?.text ?? "";
  let data: Record<string, unknown> = {};
  try {
    data = JSON.parse(text) as Record<string, unknown>;
  } catch {
    // Prose.
  }
  return { isError: body.result?.isError === true, data, text };
};

const toolNames = async () => {
  const response = await fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": PROTOCOL_VERSION,
      "mcp-method": "tools/list",
      authorization: `Bearer ${seen.token ?? ""}`,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: nextId++,
      method: "tools/list",
      params: {
        _meta: {
          "io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION,
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      },
    }),
  });
  const body = (await response.json()) as {
    result?: { tools?: { name: string }[] };
  };
  return (body.result?.tools ?? []).map((tool) => tool.name);
};

let observation = 0;
const observe = () =>
  call(
    "record_observation",
    multiCaseWireArgs({
      operation_id: `op-observe-${String(++observation)}`,
      tested_claim: "The limiter counts per account.",
    }),
  );

beforeAll(async () => {
  const workspace = join(directory, "work");
  mkdirSync(workspace, { recursive: true });
  await runtime.runPromise(
    Effect.gen(function* () {
      const registry = yield* FleetStore;
      yield* registry.register({
        targetId: TARGET,
        name: TARGET,
        scopeNote: "",
      });
      yield* registry.migrateFleet();
      yield* seedEveryTargetsTestAgents;
      const resolver = yield* TargetStores;
      const host = { callerScope: operatorScope(TARGET), targetId: TARGET };
      yield* withTargetStore(resolver, TARGET, (store) =>
        Effect.gen(function* () {
          yield* openStartedGoal(store, host, {
            operationId: "op-goal",
            goalId: "goal-1",
            title: "Find whether the login limiter can be bypassed.",
          });
          yield* store.addIntent(host, {
            operationId: "op-intent",
            goalId: "goal-1",
            intentId: "intent-1",
            question: "Does the limiter count per account or per address?",
            anchorObservationIds: [],
            addressesDimension: null,
          });
        }),
      );
      const endpoint = yield* ControlPlaneEndpoint;
      url = endpoint.mcpUrl;
      const started = yield* (yield* RunSupervisor).start({
        targetId: TARGET,
        intentId: "intent-1",
        workspace,
        title: "bit: alpha",
      });
      attemptId = started.attemptId;
    }).pipe(Effect.orDie),
  );
});

afterAll(async () => {
  await runtime.dispose();
  rmSync(directory, { recursive: true, force: true });
});

describe("a worker's task, through the MCP route (goal port slice F)", () => {
  test("it is offered read_task, and its first message only points at it", async () => {
    expect(await toolNames()).toContain("read_task");
    expect(seen.prompts[0]).toContain("bit_read_task");
    expect(seen.prompts[0]).not.toContain("count per account");
  });

  test("a write before the task is read is refused, naming the revision", async () => {
    const refused = await observe();
    expect(refused.isError).toBe(true);
    expect(refused.data["reason"]).toBe("task_unread");
    expect(String(refused.data["detail"])).toContain("revision 1");
  });

  test("read_task answers the intent, its neighbours and the brief, and opens the gate", async () => {
    const read = await call("read_task", {});
    expect(read.isError).toBe(false);
    expect(read.data["revision"]).toBe(1);
    const task = read.data["task"] as Record<string, unknown>;
    expect((task["intent"] as { question: string }).question).toBe(
      "Does the limiter count per account or per address?",
    );
    expect(
      String(task["briefing"]).endsWith(
        "Does the limiter count per account or per address?",
      ),
    ).toBe(true);
    expect((task["graph"] as { neighbours: unknown[] }).neighbours).toEqual([]);
    const landed = await observe();
    expect(landed.isError).toBe(false);
  });

  test("an intent added beside it is revision 2: nothing is sent to the worker, and its next write waits for its read", async () => {
    const sentBefore = seen.prompts.length;
    await runtime.runPromise(
      Effect.flatMap(TargetStores, (resolver) =>
        withTargetStore(resolver, TARGET, (store) =>
          store.addIntent(
            { callerScope: operatorScope(TARGET), targetId: TARGET },
            {
              operationId: "op-intent-2",
              goalId: "goal-1",
              intentId: "intent-2",
              question: "Does a password reset clear the counter?",
              anchorObservationIds: [],
              addressesDimension: null,
            },
          ),
        ),
      ).pipe(Effect.orDie),
    );
    const refused = await observe();
    expect(refused.data["reason"]).toBe("task_unread");
    expect(String(refused.data["detail"])).toContain("revision 2");
    const read = await call("read_task", {});
    expect(read.data["revision"]).toBe(2);
    // One line each since ST4b (item 2): the line opens with the intent's id.
    expect(
      (
        (read.data["task"] as Record<string, unknown>)["graph"] as {
          neighbours: string[];
        }
      ).neighbours.map((each) => each.split(" · ")[0]),
    ).toEqual(["- intent-2"]);
    expect((await observe()).isError).toBe(false);
    // Told by the refusal alone: no "revision N is out" was queued into the running worker,
    // where it would have started a turn after its final answer.
    expect(seen.prompts.slice(sentBefore)).toEqual([]);
    expect(seen.prompts).not.toContain(taskRevisionMessage(2));
    void attemptId;
  });
});

describe("the goal agent's task, through the MCP route", () => {
  test("what agents may do with a reached service is set only once its task is read (contexts4)", async () => {
    const caller = {
      _tag: "goal",
      targetId: TARGET,
      goalId: "goal-1",
      goalSessionId: "gas-1",
    } as const;
    const seenBy = await runtime.runPromise(
      Effect.gen(function* () {
        const resolver = yield* TargetStores;
        yield* withTargetStore(resolver, TARGET, (store) =>
          store.recordGoalSession({
            goalSessionId: caller.goalSessionId,
            goalId: caller.goalId,
            targetId: TARGET,
            harnessSessionId: "ses_goal",
            harnessInstanceId: "pi",
            model: "m",
          }),
        );
        // Its credential lives as long as this scope.
        const issued = yield* (yield* McpCredentials).issueWithoutExpiry(
          caller,
        );
        yield* (yield* Tasks).register({
          key: taskKey(callerOf(issued.grant)),
          role: "goal",
          read: Effect.succeed({ task: {}, fingerprint: "one" }),
        });
        const as = {
          url: (yield* ControlPlaneEndpoint).goalMcpUrl,
          token: Redacted.value(issued.token),
        };
        const set = Effect.promise(() =>
          call(
            "set_service_permission",
            { option: "excluded", operator_words: "Leave them alone." },
            as,
          ),
        );
        const held = withTargetStore(resolver, TARGET, (store) =>
          Effect.map(store.targetPermissions(TARGET), (now) => now.target),
        );
        const unread = yield* set;
        const before = yield* held;
        const read = yield* Effect.promise(() => call("read_task", {}, as));
        const taken = yield* set;
        return {
          unread: [unread.isError, unread.data["reason"]],
          before,
          read: read.isError,
          taken: taken.isError,
          after: yield* held,
        };
      }).pipe(Effect.scoped, Effect.orDie),
    );
    expect(seenBy).toEqual({
      unread: [true, "task_unread"],
      before: "report_only",
      read: false,
      taken: false,
      after: "excluded",
    });
  });
});
