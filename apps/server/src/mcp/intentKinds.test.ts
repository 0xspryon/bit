/**
 * Intent kinds over the real tools (findings loop F5): real HTTP against the planner's and
 * the worker's endpoints, a real SQLite file, and a stand-in for the triage service that
 * settles a claim the way a test scripts it (as `triagerTools.test.ts` does).
 *
 * What it pins:
 *
 * - **creation** — one tool per kind; a finding intent links only exploration intents of
 *   its own goal that have an observation; the round's budget counts every kind;
 * - **the read gate** — a finding intent's worker is refused every write until it has read
 *   each linked intent, the refusal names what is unread, and what it read is remembered
 *   across a session reopened by a later attempt and across a server restart, but not by
 *   a new session;
 * - **results** — the field for the intent's kind is required and any other refused;
 *   *markers absent* stands only over a negative control that held; a refused end leaves
 *   the attempt running; and no refusal reads as "end now";
 * - **triage inside `end_attempt`** — a confirmed fact check and a reproduced verification,
 *   through all three outcomes: valid ends the attempt, dismissed refuses the call and the
 *   attempt carries on, couldn't check ends it with the result pending and the intent held.
 *
 * The pure rules are `intentKind.test.ts`; the brief's lines are `goalBriefingKinds.test.ts`.
 */
import { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { CONTESTED_MARK, type TriageCause } from "@bit/contracts";
import {
  Deferred,
  Effect,
  Layer,
  ManagedRuntime,
  Redacted,
  Scope,
} from "effect";

import {
  HELD_RESULT,
  buildGoalBriefing,
  renderGoalBriefing,
} from "../briefing/goalBriefing";
import { ControlPlaneEndpoint } from "../http/controlPlane";
import { intentViewsOf } from "../http/intentViews";
import {
  multiCaseInput,
  multiCaseWireArgs,
  openStartedGoal,
} from "../persistence/fixtures";
import {
  ObservationStore,
  operatorScope,
  type AttemptCaller,
  type TriageSettled,
} from "../persistence/store";
import { TRIAGE_HOLD_KIND } from "../persistence/triageStore";
import { TargetStores } from "../persistence/targetStores";
import { Triage, TriageUnavailable } from "../run/triageApi";
import { McpCredentials } from "./credentials";
import { CreateFactCheckIntent } from "./plannerTools";
import { McpCallCounter } from "./server";

const directory = mkdtempSync(join(tmpdir(), "bit-intent-kinds-"));
const databaseFile = join(directory, "hunt.sqlite");

const TARGET = "target-1";
const GOAL = "goal-1";
const OTHER_GOAL = "goal-other";
const ROUND = "rnd-1";
const HOST = { callerScope: operatorScope(TARGET), targetId: TARGET } as const;

/* ── The stand-in triage service ──────────────────────────────────────────── */

type Scripted =
  | { readonly status: "valid"; readonly reason: string | null }
  | {
      readonly status: "pending";
      readonly cause: TriageCause;
      readonly reason: string | null;
    }
  | { readonly status: "dismissed"; readonly reason: string };

/** What the next triages come to, in order; and how many were run. */
const script: Scripted[] = [];
let checks = 0;

/** When set, a stand-in check waits for it before it settles: a triage held in flight. */
let hold: Promise<void> | undefined;

const standIn = Layer.effect(
  Triage,
  Effect.gen(function* () {
    const store = yield* ObservationStore;
    const flights = new Map<string, Deferred.Deferred<TriageSettled>>();
    return Triage.of({
      check: (_targetId, triageId) =>
        Effect.gen(function* () {
          const flying = flights.get(triageId);
          if (flying !== undefined) return yield* Deferred.await(flying);
          const done = yield* Deferred.make<TriageSettled>();
          flights.set(triageId, done);
          checks += 1;
          if (hold !== undefined)
            yield* Effect.promise(() => hold ?? Promise.resolve());
          const outcome = script.shift();
          if (outcome === undefined)
            return yield* new TriageUnavailable({
              detail: "the test scripted no outcome for this triage",
            });
          const settled = yield* store
            .settleTriage(triageId, outcome)
            .pipe(Effect.orDie);
          flights.delete(triageId);
          yield* Deferred.succeed(done, settled);
          return settled;
        }),
      verdictGiven: () => Effect.void,
      proxyNotLookedUp: () => Effect.succeed(false),
      retriage: () => Effect.void,
      decided: () => Effect.void,
      checking: () => false,
      begin: Effect.void,
      budgetMs: 1_000,
    });
  }),
);

/**
 * One server over the database file: its endpoints, its credentials, and nothing else
 * remembered. Disposing it and making another is a restart — every in-memory read set,
 * session and credential is gone, and only the file is left.
 */
const makeWorld = () => {
  const store = Layer.fresh(ObservationStore.layer(databaseFile));
  const layer = Layer.unwrap(
    Effect.map(Triage, (triage) =>
      ControlPlaneEndpoint.layer({ workers: Layer.succeed(Triage, triage) }),
    ),
  ).pipe(
    Layer.provideMerge(standIn),
    Layer.provideMerge(McpCredentials.layer),
    Layer.provideMerge(McpCallCounter.layer),
    Layer.provideMerge(TargetStores.ofStore(TARGET).pipe(Layer.provide(store))),
    Layer.provideMerge(store),
  );
  return ManagedRuntime.make(layer);
};

let runtime = makeWorld();
/** Credentials live as long as the suite: each is issued into this scope. */
const grants = Effect.runSync(Scope.make());

let plannerUrl = "";
let workerUrl = "";
let roundToken = "";

const withStore = <A, E>(
  use: (store: ObservationStore["Service"]) => Effect.Effect<A, E>,
): Promise<A> => runtime.runPromise(Effect.flatMap(ObservationStore, use));

const readUrls = () =>
  runtime.runPromise(
    Effect.map(ControlPlaneEndpoint, (endpoint) => {
      plannerUrl = endpoint.plannerMcpUrl;
      workerUrl = endpoint.mcpUrl;
    }),
  );

beforeAll(async () => {
  await withStore((store) =>
    Effect.gen(function* () {
      for (const [goalId, title] of [
        [GOAL, "Each account sees only its own records."],
        [OTHER_GOAL, "Coupons are single use."],
      ] as const)
        yield* openStartedGoal(store, HOST, {
          operationId: `op-open-${goalId}`,
          goalId,
          title,
        });
      yield* store.openRound(HOST, {
        goalId: GOAL,
        roundId: ROUND,
        // More than the suite creates: a round out of budget refuses every creation.
        budget: 120,
        harnessInstanceId: "pi",
        providerId: "openai",
        modelId: "gpt-5.6-sol",
        harnessSessionId: "ses_planner",
      });
    }),
  );
  await readUrls();
  roundToken = await runtime.runPromise(
    Effect.flatMap(McpCredentials, (credentials) =>
      credentials
        .issue({
          _tag: "round",
          targetId: TARGET,
          goalId: GOAL,
          roundId: ROUND,
          roundFence: 0,
        })
        .pipe(
          Scope.provide(grants),
          Effect.map((issued) => Redacted.value(issued.token)),
        ),
    ),
  );
});

afterAll(async () => {
  await runtime.dispose();
  rmSync(directory, { recursive: true, force: true });
});

/* ── MCP over HTTP ────────────────────────────────────────────────────────── */

let nextId = 1;
const PROTOCOL_VERSION = "2026-07-28";

interface Answer {
  readonly isError: boolean;
  readonly text: string;
  readonly data: Record<string, unknown>;
}

const call = async (
  url: string,
  token: string,
  name: string,
  args: Record<string, unknown>,
): Promise<Answer> => {
  const response = await fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": PROTOCOL_VERSION,
      "mcp-method": "tools/call",
      "mcp-name": name,
      authorization: `Bearer ${token}`,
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
  const raw = await response.text();
  const body = raw.startsWith("{")
    ? (JSON.parse(raw) as Record<string, unknown>)
    : {};
  const result = body["result"] as
    | {
        content?: Array<{ text?: string }>;
        structuredContent?: Record<string, unknown>;
        isError?: boolean;
      }
    | undefined;
  const error = body["error"] as { message?: string } | undefined;
  const text = result?.content?.[0]?.text ?? error?.message ?? "";
  return {
    isError: result?.isError === true || error !== undefined,
    text,
    data:
      result?.structuredContent ??
      (text.startsWith("{")
        ? (JSON.parse(text) as Record<string, unknown>)
        : {}),
  };
};

/**
 * A planner tool as the round. An intent names nodes of the surface tree (ST2), which this
 * suite is not about: a creation call that does not say `nodes` is sent the empty list a
 * target with no tree takes, and once the target has a tree — the refusal names its hosts —
 * the first host, read first as the round must. A refused call writes nothing.
 */
const planner = async (name: string, args: Record<string, unknown>) => {
  if (!/^create_\w+_intent$/u.test(name) || "nodes" in args)
    return call(plannerUrl, roundToken, name, args);
  const bare = await call(plannerUrl, roundToken, name, { ...args, nodes: [] });
  const host = /this target's: ([^;\s]+?)[;.]? /u.exec(
    bare.isError && bare.data["reason"] === "invalid"
      ? String(bare.data["detail"])
      : "",
  )?.[1];
  if (host === undefined) return bare;
  await call(plannerUrl, roundToken, "read_node_observations", { path: host });
  return call(plannerUrl, roundToken, name, { ...args, nodes: [host] });
};

let operation = 0;
const op = (word: string) => `op-${word}-${String((operation += 1))}`;

/** Every refusal a worker was given in this file, for the last test. */
const refusals: string[] = [];
const refused = (answer: Answer): string => {
  expect(answer.isError).toBe(true);
  // A refusal's detail is a sentence. Read as one, never stringified: an object would
  // become "[object Object]" and pass the "never reads as end now" test below unread.
  const told: unknown = answer.data["detail"] ?? answer.text;
  if (typeof told !== "string")
    throw new Error(
      `a refusal's detail is not a sentence: ${JSON.stringify(told)}`,
    );
  const detail = told;
  refusals.push(detail);
  return detail;
};

/* ── Intents, attempts and workers ────────────────────────────────────────── */

const WORKER = JSON.stringify({
  definitionId: "worker",
  pill: { harness: null, model: null, thinking: null },
  from: "default",
  stage: null,
});

/** An exploration intent of the round's goal, by the planner's own tool. */
const exploration = async (question: string): Promise<string> => {
  const made = await planner("create_exploration_intent", {
    operation_id: op("explore"),
    question,
    anchor_observation_ids: [],
  });
  expect(made.isError).toBe(false);
  expect(made.data["kind"]).toBe("exploration");
  return String(made.data["intent_id"]);
};

interface Worker {
  readonly attemptId: string;
  readonly intentId: string;
  readonly caller: AttemptCaller;
  readonly call: (
    name: string,
    args: Record<string, unknown>,
  ) => Promise<Answer>;
}

let attempts = 0;
/** A running attempt on an intent, with its credential: one worker. */
const worker = async (
  intentId: string,
  options: {
    /** The attempt whose harness session this one reopens. */
    readonly continues?: Worker;
    readonly index?: number;
  } = {},
): Promise<Worker> => {
  attempts += 1;
  const attemptId = `attempt-${String(attempts)}`;
  const session =
    options.continues?.caller.harnessSessionId ?? `ses_${attemptId}`;
  const caller: AttemptCaller = {
    _tag: "attempt",
    callerScope: `${TARGET}/${attemptId}`,
    targetId: TARGET,
    intentId,
    attemptId,
    harnessSessionId: session,
    workerId: `worker-${attemptId}`,
    attemptFence: 0,
  };
  await withStore((store) =>
    store.seedAttempt({
      targetId: TARGET,
      goalId: GOAL,
      goal: "Each account sees only its own records.",
      intentId,
      question: "(the intent's own)",
      attemptId,
      workerId: caller.workerId,
      harnessInstanceId: "claude-code",
      providerId: "anthropic",
      modelId: "claude-haiku-4-5",
      modelOptions: null,
      harnessSessionId: session,
      chain: {
        run: 1,
        index: options.index ?? 0,
        worker: WORKER,
        resumedFrom: null,
      },
      ...(options.continues === undefined
        ? {}
        : { continuesAttemptId: options.continues.attemptId }),
    }),
  );
  const token = await runtime.runPromise(
    Effect.flatMap(McpCredentials, (credentials) =>
      credentials.issue({ ...caller }).pipe(
        Scope.provide(grants),
        Effect.map((issued) => Redacted.value(issued.token)),
      ),
    ),
  );
  return {
    attemptId,
    intentId,
    caller,
    // The URL is read at call time: a restart moves the endpoint.
    call: (name, args) => call(workerUrl, token, name, args),
  };
};

/** One observation under a worker's attempt, written to the store as its tool would. */
const observe = (
  by: Worker,
  outcome: "positive" | "negative" | "inconclusive",
  claim: string,
  /** The stored request it cites: a positive always cites one, any other only when given. */
  caidoId?: string,
): Promise<string> =>
  withStore((store) =>
    Effect.map(
      store.recordObservation(
        by.caller,
        multiCaseInput({
          operationId: op("obs"),
          outcome,
          testedClaim: claim,
          resultLine: `What was seen for: ${claim}`,
          ...(outcome === "inconclusive"
            ? { inconclusiveReason: "other" as const }
            : {}),
          ...(outcome === "positive" || caidoId !== undefined
            ? {
                requests: [
                  {
                    caidoId: caidoId ?? "5012",
                    kind: "sent" as const,
                    identifies: "fixed",
                  },
                ],
              }
            : {}),
        }),
      ),
      (recorded) => recorded.observationId,
    ),
  );

const attemptRow = (attemptId: string) =>
  withStore((store) => store.loadAttempt(attemptId, TARGET));

/** An exploration intent with one observation under it: what a finding intent may link. */
const explored = async (question: string) => {
  const intentId = await exploration(question);
  const by = await worker(intentId);
  const observationId = await observe(
    by,
    "negative",
    `${question} (first look)`,
  );
  return { intentId, observationId, by };
};

const MARKERS = {
  present_markers: ["alice's token returns an invoice whose account is B's"],
  absent_markers: ["the response is 403 or 404 with no invoice fields"],
  negative_controls: ["alice reads her own invoice and gets 200"],
};

const finding = async (linked: readonly string[], question?: string) => {
  const made = await planner("create_finding_intent", {
    operation_id: op("finding"),
    question:
      question ??
      "GET /api/v2/invoices/{id} returns any invoice whose id is sent.",
    ...MARKERS,
    linked_intent_ids: linked,
  });
  return made;
};

const END = {
  reason: "Why this verdict, naming what it rests on.",
  handoff_summary: "What was tried, what was seen and what to try next.",
};

/* ── Creation ─────────────────────────────────────────────────────────────── */

describe("one creation tool per kind", () => {
  test("create_exploration_intent makes an exploration intent, and list_intents names each intent's kind", async () => {
    const intentId = await exploration("Does the list honour ?account=?");
    const listed = await planner("list_intents", {});
    const row = (listed.data["intents"] as Record<string, unknown>[]).find(
      (each) => each["intent_id"] === intentId,
    );
    expect(row?.["kind"]).toBe("exploration");
  });

  test("create_finding_intent is refused while a linked exploration intent has no observation, and accepted once it has one — closure is not required", async () => {
    const intentId = await exploration("Is the single-invoice route scoped?");
    const early = await finding([intentId]);
    expect(early.isError).toBe(true);
    expect(early.data["reason"]).toBe("linked_intents");
    expect(String(early.data["detail"])).toContain(
      `intent ${intentId} has no observation yet`,
    );
    expect(String(early.data["detail"])).toContain("Nothing was created");

    const by = await worker(intentId);
    await observe(by, "negative", "The route answers 403 for another id.");
    // Still open, with its worker still running: an observation is enough.
    expect(
      (await withStore((store) => store.intent(intentId)))?.status,
    ).not.toMatch(/^completed_/);
    const made = await finding([intentId]);
    expect(made.isError).toBe(false);
    expect(made.data["kind"]).toBe("finding");

    const stored = await withStore((store) =>
      store.intent(String(made.data["intent_id"])),
    );
    expect(stored?.kind).toBe("finding");
    expect(stored?.linkedIntentIds).toEqual([intentId]);
    expect(stored?.markers.map((marker) => [marker.id, marker.kind])).toEqual([
      ["P1", "present"],
      ["A1", "absent"],
      ["N1", "negative_control"],
    ]);
  });

  test("a link to another goal's intent is refused, and reads exactly like an unknown one", async () => {
    // An intent of the other goal, with an observation: only its goal is wrong.
    const foreign = "intent-of-other-goal";
    await withStore((store) =>
      Effect.gen(function* () {
        yield* store.seedAttempt({
          targetId: TARGET,
          goalId: OTHER_GOAL,
          goal: "Coupons are single use.",
          intentId: foreign,
          question: "Can SAVE10 be redeemed twice?",
          attemptId: "attempt-foreign",
          workerId: "worker-foreign",
          harnessInstanceId: "claude-code",
          providerId: "anthropic",
          modelId: "claude-haiku-4-5",
          modelOptions: null,
          harnessSessionId: "ses_foreign",
        });
        yield* store.recordObservation(
          {
            _tag: "attempt",
            callerScope: `${TARGET}/attempt-foreign`,
            targetId: TARGET,
            intentId: foreign,
            attemptId: "attempt-foreign",
            harnessSessionId: "ses_foreign",
            workerId: "worker-foreign",
            attemptFence: 0,
          },
          multiCaseInput({ operationId: "op-foreign", outcome: "negative" }),
        );
      }),
    );
    const other = await finding([foreign]);
    expect(other.data["reason"]).toBe("linked_intents");
    const unknown = await finding(["int_does_not_exist"]);
    expect(unknown.data["reason"]).toBe("linked_intents");
    // The same sentence but for the id: nothing of the other goal is named.
    expect(String(other.data["detail"]).replaceAll(foreign, "X")).toBe(
      String(unknown.data["detail"]).replaceAll("int_does_not_exist", "X"),
    );
    expect(String(other.data["detail"])).toContain(
      "is not an intent of this goal",
    );
  });

  test("a finding intent links exploration intents only, at least one, each once", async () => {
    const base = await explored("Does the export honour ?account=?");
    const made = await finding([base.intentId]);
    const onFinding = await finding([String(made.data["intent_id"])]);
    expect(onFinding.data["reason"]).toBe("linked_intents");
    expect(String(onFinding.data["detail"])).toContain("is a finding intent");
    expect((await finding([])).data["reason"]).toBe("linked_intents");
    const twice = await finding([base.intentId, base.intentId]);
    expect(String(twice.data["detail"])).toContain("twice");
  });

  test("a finding intent needs a marker of each kind", async () => {
    const base = await explored("Does paging honour ?account=?");
    for (const missing of [
      "present_markers",
      "absent_markers",
      "negative_controls",
    ] as const) {
      const made = await planner("create_finding_intent", {
        operation_id: op("finding"),
        question: "A claim.",
        ...MARKERS,
        [missing]: [],
        linked_intent_ids: [base.intentId],
      });
      expect(made.isError).toBe(true);
      expect(made.data["reason"]).toBe("markers");
    }
  });

  test("create_fact_check_intent tells the planner what a statement is held to: only what a stored request can show (F5 review 2, N7)", () => {
    // Seen live: a true statement that opened "On the harmless local lab the operator
    // runs at …" was dismissed — no request shows whose lab it is — and read "checked:
    // not confirmed". The planner is the one who can keep such words out.
    expect(CreateFactCheckIntent.description).toContain(
      [
        "A statement contains only",
        "what a stored request can show, because every clause of it is checked against the",
        "requests the worker cites: whose target it is, why it is tested and anything else no",
        "response shows belongs in question, or a true statement reads not confirmed.",
      ].join("\n"),
    );
  });

  test("create_fact_check_intent stores the statement; a blank one is refused", async () => {
    const made = await planner("create_fact_check_intent", {
      operation_id: op("fact"),
      statement: "The host answers 429 above 20 requests per second.",
      question:
        "Measure the rate at which the host answers 429 on a read-only route.",
    });
    expect(made.isError).toBe(false);
    expect(made.data["kind"]).toBe("fact_check");
    const read = await planner("read_intent", {
      intent_id: made.data["intent_id"],
    });
    expect(read.data["statement"]).toBe(
      "The host answers 429 above 20 requests per second.",
    );
    expect(read.data["result"]).toBe("open");
    expect(String(read.data["record"])).toContain("— Fact check");

    const blank = await planner("create_fact_check_intent", {
      operation_id: op("fact"),
      statement: "   ",
      question: "Measure something.",
    });
    expect(blank.data["reason"]).toBe("statement");
  });

  test("create_fact_check_intent names an approved operator fact by fact_id, or none; any other id is refused and nothing is created (surface tree ST4)", async () => {
    const [kept, retired] = await withStore((store) =>
      Effect.gen(function* () {
        const one = yield* store.writeFact(TARGET, "Invoices are in cents.");
        const two = yield* store.writeFact(TARGET, "Gone by now.");
        yield* store.retireFact(TARGET, two.id);
        return [one.id, two.id] as const;
      }),
    );
    const make = (factId: string) =>
      planner("create_fact_check_intent", {
        operation_id: op("fact"),
        statement: "Invoice totals are stored in cents.",
        question: "Read one invoice's total and its rendered amount.",
        fact_id: factId,
      });
    const unknown = await make("fact_nope");
    expect(unknown.data["reason"]).toBe("fact");
    expect(String(unknown.data["detail"])).toContain(
      "fact_id 'fact_nope' is not an approved fact of this target",
    );
    expect((await make(retired)).data["reason"]).toBe("fact");
    const made = await make(kept);
    expect(made.isError).toBe(false);
    const row = new Database(databaseFile, { readonly: true });
    try {
      expect(
        row
          .query("SELECT fact_id FROM intents WHERE id = ?")
          .get(String(made.data["intent_id"])),
      ).toEqual({ fact_id: kept });
    } finally {
      row.close();
    }
  });

  test("read_facts gives the planner every approved fact by node, with its id; a path that names no node is refused (surface tree ST4)", async () => {
    const written = await withStore((store) =>
      store.writeFact(TARGET, "The lab resets at midnight."),
    );
    const all = await planner("read_facts", {});
    expect(all.isError).toBe(false);
    expect(all.data["path"]).toBeNull();
    expect(all.data["applying"]).toContain("On the whole target:");
    expect(all.data["applying"]).toContain(
      `- [${written.id}] The lab resets at midnight.`,
    );
    expect(all.data["below_count"]).toBe(0);
    const nowhere = await planner("read_facts", { path: "nowhere.test/x" });
    expect(nowhere.isError).toBe(true);
    expect(nowhere.data["reason"]).toBe("unknown_path");
    await withStore((store) => store.retireFact(TARGET, written.id));
  });

  test("read_observation and list_observations read a goal the planner's goal is linked to read, naming that goal; unlinked, it reads as unknown and is not listed (surface tree ST4; list_observations since fix 1, RV-M1)", async () => {
    const observationId = await withStore((store) =>
      Effect.gen(function* () {
        yield* store.seedAttempt({
          targetId: TARGET,
          goalId: OTHER_GOAL,
          goal: "Coupons are single use.",
          intentId: "intent-other-linked",
          question: "Can a coupon be used twice?",
          attemptId: "att-other-linked",
          workerId: "worker-1",
          harnessInstanceId: "pi",
          providerId: "openai",
          modelId: "gpt-5.6-luna",
          modelOptions: null,
          harnessSessionId: "ses_att-other-linked",
        });
        const recorded = yield* store.recordObservation(
          {
            _tag: "attempt",
            callerScope: `${TARGET}/att-other-linked`,
            targetId: TARGET,
            intentId: "intent-other-linked",
            attemptId: "att-other-linked",
            harnessSessionId: "ses_att-other-linked",
            workerId: "worker-1",
            attemptFence: 0,
          },
          multiCaseInput({ operationId: "op-other-linked" }),
        );
        return recorded.observationId;
      }),
    );
    const listedGoalOf = async () =>
      (
        (await planner("list_observations", {})).data["observations"] as Array<
          Record<string, unknown>
        >
      )
        .filter((each) => each["observation_id"] === observationId)
        .map((each) => each["goal_id"]);
    const before = await planner("read_observation", {
      observation_id: observationId,
    });
    expect(before.isError).toBe(true);
    expect(await listedGoalOf()).toEqual([]);
    await withStore((store) => store.linkGoalRead(TARGET, GOAL, OTHER_GOAL));
    try {
      const linked = await planner("read_observation", {
        observation_id: observationId,
      });
      expect(linked.isError).toBe(false);
      expect(linked.data["goal_id"]).toBe(OTHER_GOAL);
      // What a fitted briefing's left-out line sends the planner to: it lists the linked
      // goal's observations too, each naming its goal.
      expect(await listedGoalOf()).toEqual([OTHER_GOAL]);
    } finally {
      await withStore((store) =>
        store.unlinkGoalRead(TARGET, GOAL, OTHER_GOAL),
      );
    }
    const after = await planner("read_observation", {
      observation_id: observationId,
    });
    expect(after.isError).toBe(true);
    expect(await listedGoalOf()).toEqual([]);
  });

  test("the round's budget counts every kind, and an operation id is one intent whichever tool it was sent to", async () => {
    const base = await explored("Does the summary honour ?account=?");
    const operationId = op("shared");
    const first = await planner("create_exploration_intent", {
      operation_id: operationId,
      question: "A direction.",
      anchor_observation_ids: [],
    });
    const before = Number(first.data["intents_added"]);
    const made = await finding([base.intentId]);
    expect(Number(made.data["intents_added"])).toBe(before + 1);
    const fact = await planner("create_fact_check_intent", {
      operation_id: op("fact"),
      statement: "A statement.",
      question: "How to check it.",
    });
    expect(Number(fact.data["intents_added"])).toBe(before + 2);
    // The same operation id on another tool is a conflict, never a second intent.
    const reused = await planner("create_fact_check_intent", {
      operation_id: operationId,
      statement: "A statement.",
      question: "A direction.",
    });
    expect(reused.data["reason"]).toBe("conflict");
    // And an exact retry replays, spending nothing.
    const retried = await planner("create_exploration_intent", {
      operation_id: operationId,
      question: "A direction.",
      anchor_observation_ids: [],
    });
    expect(retried.data["replayed"]).toBe(true);
    expect(retried.data["intent_id"]).toBe(first.data["intent_id"]);
  });
});

/* ── The read gate ────────────────────────────────────────────────────────── */

const ASSET = {
  kind: "host",
  url: "http://shop.test:8080/",
  method: null,
  note: "found on the way",
};

describe("a finding intent's worker reads each linked intent before its first write", () => {
  test("every write is refused naming what is unread; each read is remembered; then the writes go through", async () => {
    const one = await explored("Does GET /invoices honour ?account=?");
    const two = await explored("Does the export honour ?account= too?");
    const made = await finding([one.intentId, two.intentId]);
    const intentId = String(made.data["intent_id"]);
    const first = await worker(intentId);

    const asset = await first.call("record_asset", {
      operation_id: op("asset"),
      ...ASSET,
    });
    expect(asset.data["reason"]).toBe("intents_unread");
    const detail = refused(asset);
    expect(detail).toContain(`Still unread: ${one.intentId}, ${two.intentId}`);
    expect(detail).toContain("read_intent(intent_id)");
    expect(detail).toContain("your attempt carries on");

    // An end with a verdict is a write too.
    const end = await first.call("end_attempt", {
      operation_id: op("end"),
      verdict: "inconclusive",
      inconclusive_reason: "out_of_time",
      finding_result: "inconclusive",
      ...END,
    });
    expect(end.data["reason"]).toBe("intents_unread");
    refused(end);
    expect((await attemptRow(first.attemptId))?.end_at).toBeNull();

    // Reading one: it comes back in full, and only the other is still asked for.
    const read = await first.call("read_intent", { intent_id: one.intentId });
    expect(read.isError).toBe(false);
    expect(String(read.data["record"])).toContain(one.observationId);
    // The whole record, not its line: a worker has no read_observation.
    expect(String(read.data["record"])).toContain(`### ${one.observationId}`);
    const again = await first.call("record_asset", {
      operation_id: op("asset"),
      ...ASSET,
    });
    expect(refused(again)).toContain(`Still unread: ${two.intentId}.`);

    await first.call("read_intent", { intent_id: two.intentId });
    const written = await first.call("record_asset", {
      operation_id: op("asset"),
      ...ASSET,
    });
    expect(written.isError).toBe(false);
  });

  test("record_observation and propose_constraint are held by the gate too, each naming what is unread; once read, both go through (F5 review 1, L3 and L6; the proposal since ST3b-2, where register_fact went)", async () => {
    const one = await explored("Does the audit log honour ?account=?");
    const made = await finding([one.intentId]);
    const by = await worker(String(made.data["intent_id"]));
    const observation = multiCaseWireArgs({
      operation_id: op("obs"),
      outcome: "negative",
    });
    const early = await by.call("record_observation", observation);
    expect(early.data["reason"]).toBe("intents_unread");
    expect(refused(early)).toContain(`Still unread: ${one.intentId}.`);
    const proposal = {
      operation_id: op("constraint"),
      kind: "policy",
      rule: "Never delete an invoice on shop.test.",
      why: "The program's page forbids destructive requests.",
    };
    // A proposal nobody judged yet is with its goal's butler.
    const withButler = () =>
      withStore((store) => store.constraintsView(TARGET)).then(
        (view) => view.withButler,
      );
    const before = await withButler();
    const unread = await by.call("propose_constraint", proposal);
    expect(unread.data["reason"]).toBe("intents_unread");
    const detail = refused(unread);
    expect(detail).toContain(`Still unread: ${one.intentId}.`);
    expect(detail).toContain(
      "Then send this proposal again under the same operation_id.",
    );
    // Nothing of either was written.
    expect(
      (await withStore((store) => store.observationsForIntent(by.intentId)))
        .length,
    ).toBe(0);
    expect(await withButler()).toBe(before);

    await by.call("read_intent", { intent_id: one.intentId });
    const saved = await by.call("propose_constraint", proposal);
    expect(saved.isError ? refused(saved) : "saved").toBe("saved");
    expect(saved.data["status"]).toBe("pending");
    expect(await withButler()).toBe(before + 1);
    const recorded = await by.call("record_observation", observation);
    expect(recorded.data["reason"]).not.toBe("intents_unread");
  });

  test("an end with no verdict is let through the gate while the goal winds down, and keeps nothing a result would: marker results are refused with it (F5 review 1, L3)", async () => {
    const one = await explored("Does the refund route honour ?account=?");
    const made = await finding([one.intentId]);
    const intentId = String(made.data["intent_id"]);
    const by = await worker(intentId);
    const windDownEnd = (extra: Record<string, unknown>) =>
      by.call("end_attempt", {
        operation_id: op("end"),
        reason: "The goal is winding down.",
        handoff_summary: "Read nothing yet; start from the linked intent.",
        ...extra,
      });
    // Outside a wind-down an end needs a verdict, read or not.
    expect(refused(await windDownEnd({}))).toContain("verdict is missing");
    await withStore((store) =>
      store.recordAttemptWindDown({
        attemptId: by.attemptId,
        why: "paused",
        message: "wrap up",
      }),
    );
    // It has read nothing. With marker results: refused, and nothing is kept of them.
    const withMarkers = await windDownEnd({
      marker_results: results("not_observed", "observed", "observed"),
    });
    expect(withMarkers.data["reason"]).toBe("invalid");
    expect(refused(withMarkers)).toBe(
      "An end without a verdict carries no result, and marker_results was given with no verdict. Nothing was recorded and your attempt is still running. Give the verdict your evidence supports together with finding_result and marker_results, or leave marker_results out while your goal winds down and say what you saw of each marker in handoff_summary.",
    );
    expect((await attemptRow(by.attemptId))?.end_at).toBeNull();
    // A verdict with them is a write: the gate holds it.
    const withVerdict = await windDownEnd({
      verdict: "negative",
      finding_result: "markers_absent",
      marker_results: results("not_observed", "observed", "observed"),
    });
    expect(withVerdict.data["reason"]).toBe("intents_unread");
    refused(withVerdict);
    // Without either: the wind-down's own end, never held back.
    const bare = await windDownEnd({});
    expect(bare.isError).toBe(false);
    const row = await attemptRow(by.attemptId);
    expect(row?.end_at).not.toBeNull();
    expect(row?.end_verdict).toBeNull();
    expect(row?.end_result).toBeNull();
    expect(row?.end_marker_results).toBeNull();
    // The page shows no marker result from it.
    const stored = await withStore((store) => store.intent(intentId));
    if (stored === undefined) throw new Error("no intent");
    const [view] = await withStore((store) => intentViewsOf(store, [stored]));
    expect(view?.markers?.map((marker) => marker.result ?? null)).toEqual([
      null,
      null,
      null,
    ]);
  });

  test("its own intent reads without a gate; an intent it does not build on is refused", async () => {
    const one = await explored("Does the cart honour ?account=?");
    const stranger = await explored("An intent nothing links.");
    const made = await finding([one.intentId]);
    const by = await worker(String(made.data["intent_id"]));
    const own = await by.call("read_intent", { intent_id: by.intentId });
    expect(own.isError).toBe(false);
    expect(own.data["kind"]).toBe("finding");
    expect(String(own.data["record"])).toContain("P1 (present)");
    const other = await by.call("read_intent", {
      intent_id: stranger.intentId,
    });
    expect(other.data["reason"]).toBe("not_yours");
    expect(String(other.data["detail"])).toContain(one.intentId);
  });

  test("an exploration intent's worker is never held by the gate", async () => {
    const intentId = await exploration("An ordinary question.");
    const by = await worker(intentId);
    const written = await by.call("record_asset", {
      operation_id: op("asset"),
      ...ASSET,
    });
    expect(written.isError).toBe(false);
  });

  test("the reads survive a session reopened by a later attempt, and a server restart; a new session reads again", async () => {
    const one = await explored("Does search honour ?account=?");
    const made = await finding([one.intentId]);
    const intentId = String(made.data["intent_id"]);
    const first = await worker(intentId);
    await first.call("read_intent", { intent_id: one.intentId });

    // A Resume (or an unpause) reopens the same harness session under a new attempt,
    // once the attempt before it has settled: the session has read it, so the new
    // attempt writes at once.
    const settle = (attemptId: string) =>
      withStore((store) => store.settleAttempt(attemptId, "interrupted"));
    await settle(first.attemptId);
    const resumed = await worker(intentId, { continues: first });
    const afterResume = await resumed.call("record_asset", {
      operation_id: op("asset"),
      ...ASSET,
    });
    expect(afterResume.isError).toBe(false);
    // And a second reopen, of that one.
    await settle(resumed.attemptId);
    const reopened = await worker(intentId, { continues: resumed });
    expect(
      (
        await reopened.call("record_asset", {
          operation_id: op("asset"),
          ...ASSET,
        })
      ).isError,
    ).toBe(false);

    // The chain's next worker is a new session: nothing read, so it is held.
    const next = await worker(intentId, { index: 1 });
    const held = await next.call("record_asset", {
      operation_id: op("asset"),
      ...ASSET,
    });
    expect(refused(held)).toContain(`Still unread: ${one.intentId}.`);

    // A restart: the server is gone, and a new one opens the same file.
    await runtime.dispose();
    runtime = makeWorld();
    await readUrls();
    const token = async (caller: AttemptCaller) =>
      runtime.runPromise(
        Effect.flatMap(McpCredentials, (credentials) =>
          credentials.issue({ ...caller }).pipe(
            Scope.provide(grants),
            Effect.map((issued) => Redacted.value(issued.token)),
          ),
        ),
      );
    roundToken = await runtime.runPromise(
      Effect.flatMap(McpCredentials, (credentials) =>
        credentials
          .issue({
            _tag: "round",
            targetId: TARGET,
            goalId: GOAL,
            roundId: ROUND,
            roundFence: 0,
          })
          .pipe(
            Scope.provide(grants),
            Effect.map((issued) => Redacted.value(issued.token)),
          ),
      ),
    );
    // The session that had read is not asked again...
    const afterRestart = await call(
      workerUrl,
      await token(reopened.caller),
      "record_asset",
      { operation_id: op("asset"), ...ASSET },
    );
    expect(afterRestart.isError).toBe(false);
    // ...and the one that had not is still held: a restart opens nothing.
    const stillHeld = await call(
      workerUrl,
      await token(next.caller),
      "record_asset",
      { operation_id: op("asset"), ...ASSET },
    );
    expect(stillHeld.data["reason"]).toBe("intents_unread");
  });
});

/* ── The result, beside the verdict ───────────────────────────────────────── */

const results = (present: string, absent: string, control: string) => [
  { marker: "P1", result: present, note: "request 5012" },
  { marker: "A1", result: absent, note: "request 5012" },
  { marker: "N1", result: control, note: "request 5010" },
];

/** A finding intent with a worker that has read what it builds on. */
const readyFindingWorker = async () => {
  const base = await explored(`A lead (${op("lead")}).`);
  const made = await finding([base.intentId]);
  const intentId = String(made.data["intent_id"]);
  const by = await worker(intentId);
  await by.call("read_intent", { intent_id: base.intentId });
  return { intentId, by, base };
};

describe("the result goes in end_attempt, in the field its intent's kind names", () => {
  test("an exploration intent takes no result: refused with the agreed sentence, the attempt still running, then ended with a verdict only", async () => {
    const intentId = await exploration("An exploration to end.");
    const by = await worker(intentId);
    await observe(by, "negative", "Nothing was found.");
    const withResult = await by.call("end_attempt", {
      operation_id: op("end"),
      verdict: "negative",
      finding_result: "markers_absent",
      ...END,
    });
    expect(refused(withResult)).toBe(
      `Intent ${intentId} is an exploration intent and takes no result. Keep recording what you find with \`record_observation\`. When you have finished testing, call \`end_attempt\` with your verdict only.`,
    );
    const row = await attemptRow(by.attemptId);
    expect(row?.status).toBe("running");
    expect(row?.end_at).toBeNull();

    const ended = await by.call("end_attempt", {
      operation_id: op("end"),
      verdict: "negative",
      ...END,
    });
    expect(ended.isError).toBe(false);
    expect((await attemptRow(by.attemptId))?.end_result).toBeNull();
  });

  test("a finding intent: its field is required, and another kind's is refused naming finding_result", async () => {
    const { by, intentId } = await readyFindingWorker();
    const missing = await by.call("end_attempt", {
      operation_id: op("end"),
      verdict: "negative",
      ...END,
    });
    expect(refused(missing)).toContain(
      `Intent ${intentId} is a finding intent, so its end needs finding_result beside the verdict`,
    );
    const wrong = await by.call("end_attempt", {
      operation_id: op("end"),
      verdict: "negative",
      fact_check_result: "not_confirmed",
      ...END,
    });
    const detail = refused(wrong);
    expect(detail).toContain("its result goes in finding_result");
    expect(detail).toContain("not fact_check_result");
    expect((await attemptRow(by.attemptId))?.end_at).toBeNull();
  });

  test("markers absent without a passing negative control is refused, naming the inconclusive reason to use; with one it is accepted and stored", async () => {
    const { by, intentId } = await readyFindingWorker();
    const absent = (markerResults: unknown) =>
      by.call("end_attempt", {
        operation_id: op("end"),
        verdict: "negative",
        finding_result: "markers_absent",
        marker_results: markerResults,
        ...END,
      });

    // The control ran and did not hold: the setup did not work.
    const failed = refused(
      await absent(results("not_observed", "observed", "not_observed")),
    );
    expect(failed).toContain(
      "'markers_absent' counts only when the negative control showed your setup worked, and N1 did not hold",
    );
    expect(failed).toContain(
      "finding_result 'inconclusive' and inconclusive_reason 'precondition_unreachable'",
    );
    // The control never ran.
    const unchecked = refused(
      await absent(results("not_observed", "observed", "not_checked")),
    );
    expect(unchecked).toContain("N1 was not checked");
    expect(unchecked).toContain("'rate_limited', 'missing_account'");
    // No results at all.
    expect(refused(await absent(undefined))).toContain(
      "N1 has no result in marker_results",
    );
    // Each refusal wrote nothing, and the attempt runs on.
    const before = await attemptRow(by.attemptId);
    expect(before?.status).toBe("running");
    expect(before?.end_at).toBeNull();
    expect(before?.end_result).toBeNull();

    // The control held, but the attempt has recorded nothing that cites a request: the
    // worker's word alone is not enough (F5 review 1, L7).
    const uncited = await absent(
      results("not_observed", "observed", "observed"),
    );
    expect(uncited.data["reason"]).toBe("invalid");
    expect(refused(uncited)).toBe(
      "finding_result 'markers_absent' is a claim about what the target answered, so it rests on stored proxy requests, and this attempt has recorded no observation that cites one. Nothing was recorded and your attempt is still running. Record what you saw of the markers and the negative control with record_observation — outcome 'negative', listing in requests the stored requests that show it — then call end_attempt with finding_result 'markers_absent' again under a new operation_id. If there is no stored request to cite, the test did not decide the claim: that is verdict 'inconclusive' with finding_result 'inconclusive' and the inconclusive_reason that names what stopped you ('tooling_failure' when the proxy stored nothing).",
    );
    // An observation with no request under it does not count either.
    await observe(by, "negative", "The id of another account answered 403.");
    expect(
      refused(await absent(results("not_observed", "observed", "observed"))),
    ).toContain("has recorded no observation that cites one");
    expect((await attemptRow(by.attemptId))?.end_at).toBeNull();
    // The rules about the control are told first: a failed control is still the refusal.
    expect(
      refused(
        await absent(results("not_observed", "observed", "not_observed")),
      ),
    ).toContain("N1 did not hold");

    // One that cites a stored request: accepted.
    await observe(
      by,
      "negative",
      "The id of another account answered 403; her own answered 200.",
      "5010",
    );
    const accepted = await absent(
      results("not_observed", "observed", "observed"),
    );
    expect(accepted.isError).toBe(false);
    const after = await attemptRow(by.attemptId);
    expect(after?.end_verdict).toBe("negative");
    expect(after?.end_result).toBe("markers_absent");
    expect(JSON.parse(after?.end_marker_results ?? "[]")).toEqual(
      results("not_observed", "observed", "observed"),
    );
    // The planner unfolds it: the result, per marker, under its attempt.
    const read = await planner("read_intent", { intent_id: intentId });
    const record = String(read.data["record"]);
    expect(record).toContain("negative · markers_absent");
    expect(record).toContain("N1: observed — request 5010");
  });

  test("the page's view of a finding intent: its markers with the newest report, what it builds on, and its result", async () => {
    const { by, intentId, base } = await readyFindingWorker();
    await observe(by, "negative", "Another account's id answered 403.", "5010");
    await by.call("end_attempt", {
      operation_id: op("end"),
      verdict: "negative",
      finding_result: "markers_absent",
      marker_results: results("not_observed", "observed", "observed"),
      ...END,
    });
    const view = async (id: string) => {
      const stored = await withStore((store) => store.intent(id));
      if (stored === undefined) throw new Error(`no intent ${id}`);
      const [only] = await withStore((store) => intentViewsOf(store, [stored]));
      if (only === undefined) throw new Error(`no view of ${id}`);
      return only;
    };
    const finding = await view(intentId);
    expect(finding.kind).toBe("finding");
    expect(
      finding.markers?.map((marker) => [
        marker.id,
        marker.result,
        marker.note,
        marker.attemptNumber,
      ]),
    ).toEqual([
      ["P1", "not_observed", "request 5012", 1],
      ["A1", "observed", "request 5012", 1],
      ["N1", "observed", "request 5010", 1],
    ]);
    expect(finding.linkedIntents?.map((each) => each.intentId)).toEqual([
      base.intentId,
    ]);
    expect(finding.linkedIntents?.[0]?.observations).toEqual([
      {
        observationId: base.observationId,
        outcome: "negative",
        line: expect.stringContaining("What was seen for"),
      },
    ]);
    // Its attempt carries the result it gave, for its chip.
    expect(finding.attemptList[0]?.end?.result).toBe("markers_absent");
    // The intent is still claimed here (no chain ran): its result reads open until it ends.
    expect(finding.result?.state).toBe("open");
    // The exploration intent it builds on names it; an exploration intent has no kind.
    const lead = await view(base.intentId);
    expect(lead.kind).toBeUndefined();
    expect(lead.usedBy).toEqual([intentId]);
    expect(lead.markers).toBeUndefined();
  });

  test("the inconclusive reason the refusal names is accepted, with a control that did not hold", async () => {
    const { by } = await readyFindingWorker();
    const ended = await by.call("end_attempt", {
      operation_id: op("end"),
      verdict: "inconclusive",
      inconclusive_reason: "precondition_unreachable",
      finding_result: "inconclusive",
      marker_results: results("not_checked", "not_checked", "not_observed"),
      ...END,
    });
    expect(ended.isError).toBe(false);
    const row = await attemptRow(by.attemptId);
    expect(row?.end_result).toBe("inconclusive");
    expect(row?.end_inconclusive_reason).toBe("precondition_unreachable");
  });

  test("a finding intent's positive end carries no finding_result, needs its positive observation, and needs an accepted report (F6b-1)", async () => {
    const { by } = await readyFindingWorker();
    const end = () =>
      by.call("end_attempt", {
        operation_id: op("end"),
        verdict: "positive",
        ...END,
      });
    expect(refused(await end())).toContain(
      "a positive verdict needs at least one positive observation",
    );
    await observe(
      by,
      "positive",
      "alice's token returned account B's invoice.",
    );
    // No report yet: refused, saying to submit one; the attempt still runs.
    expect(refused(await end())).toContain(
      "a finding intent ends Positive only on a report bit's reviewer accepted, and you have submitted none",
    );
    // One under review: refused, naming it.
    const markers =
      (await withStore((store) => store.intent(by.caller.intentId)))?.markers ??
      [];
    const receipt = await withStore((store) =>
      store.beginReport(
        by.caller,
        {
          operationId: op("report"),
          claim: "alice reads B's invoice.",
          impact: "Any invoice is readable.",
          limitations: "GET only.",
          markerResults: markers.map((marker) => ({
            marker: marker.id,
            result: marker.kind === "absent" ? "not_observed" : "observed",
            requestIds: ["5012"],
          })),
          citedRequests: ["5012"],
          reportBody: "## Steps",
          proofPaths: [],
        },
        {
          reportId: `rpt_${op("r")}`,
          snapshotFolder: "/fleet/reports/x",
          proofFiles: [],
          harnessSessionId: by.caller.harnessSessionId,
        },
      ),
    );
    // In flight (F6c): the attempt cannot end; the worker waits, or ends its turn and is
    // parked.
    const inFlight = refused(await end());
    expect(inFlight).toContain(
      `your report ${receipt.reportId} is still with the triager, and an attempt cannot end while its report is in flight`,
    );
    expect(inFlight).toContain(
      "end your turn now without calling end_attempt: bit wakes this same session with the verdict",
    );
    expect((await attemptRow(by.attemptId))?.end_at).toBeNull();
    // Accepted: the end is taken, with the kind's positive result.
    await withStore((store) =>
      Effect.gen(function* () {
        for (const [stage, verdict] of [
          ["triage", "valid"],
          ["review", "accepted"],
        ] as const) {
          const runId = op(`run-${stage}`);
          yield* store.startReportRun({
            runId,
            reportId: receipt.reportId,
            stage,
            trigger: "submit",
            definitionId: null,
            harnessSessionId: null,
            instanceId: null,
            driver: null,
            providerId: null,
            modelId: null,
            model: null,
            thinking: null,
          });
          yield* store.recordReportRunVerdict({
            runId,
            reportId: receipt.reportId,
            verdict,
            reason: "Shown.",
            cause: null,
          });
          yield* store.finishReportRun(runId);
          yield* store.settleReportRun(runId, (id) => `/work/${id}`);
        }
      }),
    );
    // Accepted, and its worker has not read the verdict (F6c). Giving the claim up now is
    // refused: it reads the verdict first.
    const givenUp = refused(
      await by.call("end_attempt", {
        operation_id: op("end"),
        verdict: "inconclusive",
        inconclusive_reason: "out_of_time",
        finding_result: "inconclusive",
        marker_results: results("not_checked", "not_checked", "not_observed"),
        ...END,
      }),
    );
    expect(givenUp).toContain(
      `your report ${receipt.reportId} has a verdict you have not read yet`,
    );
    expect((await attemptRow(by.attemptId))?.end_at).toBeNull();
    const owed = await withStore((store) =>
      store.owedWakesOfIntent(by.caller.intentId),
    );
    expect(owed.map((wake) => wake.verdict)).toEqual(["accepted"]);
    // A Positive end is what the acceptance asks for: taken unread, and it delivers it.
    const before = checks;
    const ended = await end();
    expect(ended.isError).toBe(false);
    expect(
      await withStore((store) => store.owedWakesOfIntent(by.caller.intentId)),
    ).toEqual([]);
    // A finding intent's positive is not a triaged result: its report was checked (F6b-1).
    expect(checks).toBe(before);
    expect((await attemptRow(by.attemptId))?.end_result).toBe("confirmed");
  });
});

/* ── Triage inside end_attempt ────────────────────────────────────────────── */

/** A fact-check or verification intent with a worker that recorded a positive. */
const checked = async (kind: "fact_check" | "verification") => {
  let intentId: string;
  if (kind === "fact_check") {
    const made = await planner("create_fact_check_intent", {
      operation_id: op("fact"),
      statement: `Invoice totals are in cents (${op("s")}).`,
      question: "Compare a stored total with its PDF.",
    });
    intentId = String(made.data["intent_id"]);
  } else {
    // Verification intents are the operator's (F7): no tool makes one, so the host does.
    intentId = `int_verify_${op("v")}`;
    await withStore((store) =>
      store.addIntent(HOST, {
        operationId: op("verify"),
        goalId: GOAL,
        intentId,
        question: `Do the markers still hold (${intentId})?`,
        anchorObservationIds: [],
        addressesDimension: null,
        kind: "verification",
      }),
    );
  }
  const by = await worker(intentId);
  const positive = await observe(by, "positive", `What ${intentId} claims.`);
  const field =
    kind === "fact_check" ? "fact_check_result" : "verification_result";
  const value = kind === "fact_check" ? "confirmed" : "reproduced";
  const end = (operationId: string) =>
    by.call("end_attempt", {
      operation_id: operationId,
      verdict: "positive",
      [field]: value,
      ...END,
    });
  return { intentId, by, positive, end, value };
};

const claims = (attemptId: string) =>
  withStore((store) => store.triagesForAttempt(attemptId));

for (const kind of ["fact_check", "verification"] as const)
  describe(`a positive ${kind} result is triaged inside end_attempt`, () => {
    test("valid: the attempt ends with its result, and no observation is written for it", async () => {
      const { intentId, by, positive, end, value } = await checked(kind);
      const before = (
        await withStore((store) => store.observationsForIntent(intentId))
      ).length;
      script.push({ status: "valid", reason: "5012 shows it." });
      const ran = checks;
      const ended = await end(op("end"));
      expect(ended.isError).toBe(false);
      expect(checks).toBe(ran + 1);
      const row = await attemptRow(by.attemptId);
      expect(row?.end_verdict).toBe("positive");
      expect(row?.end_result).toBe(value);
      // The result is not an observation: nothing new under the intent.
      expect(
        (await withStore((store) => store.observationsForIntent(intentId)))
          .length,
      ).toBe(before);
      const claim = (await claims(by.attemptId)).find(
        (each) => each.subject === "result",
      );
      expect(claim?.status).toBe("valid");
      expect(claim?.observationId).toBe(positive);
      expect(claim?.requests.map((each) => each.caidoId)).toEqual(["5012"]);
      // The row rests on the observation; it is not that observation's own triage (F5
      // review 1, L6). The observation was recorded with no triage of its own, so every
      // read keyed by observation id still says it has none.
      const read = (
        await withStore((store) => store.observationsForIntent(intentId))
      ).find((each) => each.observationId === positive);
      expect(read?.triage).toBeUndefined();
      expect(read?.requests?.map((each) => each.caidoId)).toEqual(["5012"]);
      expect(
        (await withStore((store) => store.observationTriages(TARGET))).has(
          positive,
        ),
      ).toBe(false);
      // Nothing holds the intent.
      expect(
        await withStore((store) => store.uncheckedPositives(intentId)),
      ).toEqual([]);
    });

    test("dismissed: the call is refused with the triager's reason and the attempt stays alive; a retry is not checked twice, nor is a new call over the same requests — only one over a new request is (F5 review 1, F2)", async () => {
      const { by, end, intentId } = await checked(kind);
      script.push({
        status: "dismissed",
        reason: "Request 5012 was sent by bob, not alice.",
      });
      const ran = checks;
      const operationId = op("end");
      const first = await end(operationId);
      expect(first.data["reason"]).toBe("triage_dismissed");
      const detail = refused(first);
      expect(detail).toContain("Request 5012 was sent by bob, not alice.");
      expect(detail).toContain("dismissal 1 of 3");
      expect(detail).toContain(
        "Your attempt was NOT ended and is still running",
      );
      const row = await attemptRow(by.attemptId);
      expect(row?.status).toBe("running");
      expect(row?.end_at).toBeNull();
      expect(row?.end_result).toBeNull();

      // The same operation id: the same dismissal, and no second check.
      const retried = await end(operationId);
      expect(retried.data["reason"]).toBe("triage_dismissed");
      expect(checks).toBe(ran + 1);

      // The statement is fixed, and the worker is told so with the dismissal.
      expect(detail).toContain(
        kind === "fact_check"
          ? "The statement is fixed: you cannot change, narrow or rescope it"
          : "What you were asked to reproduce is fixed: you cannot change, narrow or rescope it",
      );

      // A new operation id over the same requests, with the claim narrowed in the reason
      // — the reviewer's live route. It is not checked: a valid scripted for it would
      // stand, so none may be taken.
      script.push({
        status: "valid",
        reason: "matching the rescoped claim; the other clause is not claimed",
      });
      const reworded = await by.call("end_attempt", {
        operation_id: op("end"),
        verdict: "positive",
        [kind === "fact_check" ? "fact_check_result" : "verification_result"]:
          kind === "fact_check" ? "confirmed" : "reproduced",
        ...END,
        reason:
          "Confirmed, rescoped to the part the requests show. The other clause is NOT claimed.",
      });
      expect(reworded.data["reason"]).toBe("invalid");
      const same = refused(reworded);
      expect(same).toContain(
        "The triager already dismissed this result over the requests cited now",
      );
      expect(same).toContain("you cannot change, narrow or rescope it");
      expect(checks).toBe(ran + 1);
      expect(script).toHaveLength(1);
      // Refused, not counted: still one dismissal, no end, nothing confirmed.
      const still = await attemptRow(by.attemptId);
      expect(still?.end_at).toBeNull();
      expect(
        (await claims(by.attemptId)).filter(
          (each) => each.subject === "result",
        ),
      ).toHaveLength(1);
      expect(
        (await withStore((store) => store.intent(intentId)))?.status,
      ).not.toBe("completed_positive");

      // New evidence — a positive citing a request the triager has not seen — is a new
      // check, and the scripted valid is taken by it.
      await observe(by, "positive", "The rest of it, shown.", "5020");
      const second = await end(op("end"));
      expect(second.isError).toBe(false);
      expect(checks).toBe(ran + 2);
      expect((await attemptRow(by.attemptId))?.end_verdict).toBe("positive");
      const final = (await claims(by.attemptId)).filter(
        (each) => each.subject === "result",
      );
      expect(final.map((each) => each.status)).toEqual(["dismissed", "valid"]);
      expect(final[1]?.requests.map((each) => each.caidoId)).toEqual([
        "5012",
        "5020",
      ]);
    });

    test("couldn't check: the attempt ends, the result is pending, and the intent is held open", async () => {
      const { intentId, by, end, value } = await checked(kind);
      script.push({
        status: "pending",
        cause: "proxy_unreachable",
        reason: "the proxy's tools failed",
      });
      const ended = await end(op("end"));
      expect(ended.isError).toBe(false);
      expect(String(ended.data["next"])).toContain("still awaiting triage");
      const row = await attemptRow(by.attemptId);
      expect(row?.end_verdict).toBe("positive");
      expect(row?.end_result).toBe(value);
      const claim = (await claims(by.attemptId)).find(
        (each) => each.subject === "result",
      );
      expect(claim?.status).toBe("pending");
      expect(claim?.cause).toBe("proxy_unreachable");
      // A pending result is not a pending observation (F5 review 1, L6): the one it
      // rests on reads as it did, by its id and target-wide.
      expect(
        (
          await withStore((store) => store.observationsForIntent(intentId))
        ).find((each) => each.observationId === claim?.observationId)?.triage,
      ).toBeUndefined();
      expect(
        (await withStore((store) => store.observationTriages(TARGET))).has(
          claim?.observationId ?? "",
        ),
      ).toBe(false);
      // What the chain reads before it records an outcome: the intent stays open.
      const held = await withStore((store) =>
        store.uncheckedPositives(intentId),
      );
      expect(held.map((each) => each.triageId)).toEqual([
        claim?.triageId ?? "",
      ]);
      // As its chain then leaves it (the supervisor's endChain): it waits for no worker.
      await withStore((store) =>
        store.recordChainEvent({
          intentId,
          kind: TRIAGE_HOLD_KIND,
          payload: { triages: held.map((each) => each.triageId) },
        }),
      );

      // The planner's brief names what holds it as the result (F5 review 1, L1): the
      // observation the result rests on was recorded valid, and is not what is unchecked.
      const briefing = await withStore((store) =>
        buildGoalBriefing(GOAL).pipe(
          Effect.provideService(ObservationStore, store),
        ),
      );
      const lines = briefing.rendered.split("\n");
      const at = lines.findIndex((line) => line.startsWith(`- ${intentId} `));
      if (kind === "fact_check") {
        expect(lines[at]).toContain("· triage pending —");
        expect(lines[at + 1]).toBe(
          `  held open: ${HELD_RESULT} has not been checked by the triager (triage pending). It reaches no result until the operator settles that.`,
        );
        expect(lines[at + 1]).not.toContain("obs_");
      }
      // Fitted to a task, its one short line keeps the hold (ST4b, ST3c review 2 O4).
      expect(
        briefing.briefing.intents.find((each) => each.intentId === intentId)
          ?.triagePending,
      ).toBeDefined();
      const short = renderGoalBriefing({
        ...briefing.briefing,
        listed: {
          observationIds: [],
          questionAddresses: [],
          intentIds: [intentId],
        },
      })
        .split("\n")
        .find((line) => line.startsWith(`- ${intentId} · `));
      expect(short).toContain(" · held open: triage pending · ");
      // And so does the page's history line of the hold, once the chain has held it.
      expect(HELD_RESULT).toBe("the result its worker ended with");

      // The operator dismisses it later: the worker's Positive no longer counts, though
      // its positive observation still stands.
      await withStore((store) =>
        store.resolvePendingTriage(claim?.triageId ?? "", {
          status: "dismissed",
          decidedBy: "operator",
          reason: "The PDF shows another currency.",
        }),
      );
      expect(
        await withStore((store) => store.chainRunOutcomes(intentId, 1)),
      ).toEqual([]);
      expect(
        await withStore((store) => store.attemptOutcomes(by.attemptId)),
      ).toEqual(["positive"]);
    });
  });

describe("an observation its own attempt's result check contests is marked, not dismissed (F5 review 1, L8 / M3)", () => {
  test("a result dismissed over a request a valid observation cites marks that observation contested wherever it is read; a later check that stands takes the mark away", async () => {
    const made = await planner("create_fact_check_intent", {
      operation_id: op("fact"),
      statement: "The route documents 30 a minute, and enforces it.",
      question: "Read the limits route, then send 40 requests in a minute.",
    });
    const intentId = String(made.data["intent_id"]);
    const by = await worker(intentId);
    // The observation goes through its own triage, which calls it valid.
    script.push({ status: "valid", reason: "185 shows the documented limit." });
    const recorded = await by.call(
      "record_observation",
      multiCaseWireArgs({
        operation_id: op("obs"),
        tested_claim: "The limits route documents 30 a minute, per account.",
        requests: [{ caido_id: "185", kind: "sent", identifies: "fixed" }],
      }),
    );
    expect(recorded.isError).toBe(false);
    const observationId = String(recorded.data["observation_id"]);
    const read = async () =>
      (await withStore((store) => store.observationsForIntent(intentId))).find(
        (each) => each.observationId === observationId,
      );
    expect((await read())?.triage).toEqual({
      triageId: expect.any(String),
      status: "valid",
      cause: null,
      decidedBy: "triager",
    });

    // The result over the same request is dismissed: the two checks do not agree.
    script.push({
      status: "dismissed",
      reason:
        "185 shows the limit documented; no cited request shows it enforced.",
    });
    const end = (operationId: string) =>
      by.call("end_attempt", {
        operation_id: operationId,
        verdict: "positive",
        fact_check_result: "confirmed",
        ...END,
      });
    refused(await end(op("end")));
    const contested = (await read())?.triage?.contested;
    expect(contested).toEqual({
      triageId: expect.any(String),
      reason:
        "185 shows the limit documented; no cited request shows it enforced.",
      decidedBy: "triager",
      // The requests of its own it shares with the dismissed check (F6a review 2, L1).
      requestIds: ["185"],
    });
    // It is not dismissed: it still counts, with its own triage as it was.
    expect((await read())?.triage?.status).toBe("valid");
    expect(
      await withStore((store) => store.attemptOutcomes(by.attemptId)),
    ).toEqual(["positive"]);

    // Every reader of the observation has the mark. A worker's list and read:
    const attempt = await by.call("read_attempt", {
      attempt_id: by.attemptId,
    });
    const line = (
      attempt.data["observations"] as Record<string, unknown>[]
    ).find((each) => each["observation_id"] === observationId);
    expect(String(line?.["triage"])).toBe(
      `triage: valid · ${CONTESTED_MARK}: the triager dismissed the result its attempt ended with over a request this observation cites. Read why before you build on it (read_attempt lists the dismissal and its reason), and check it yourself`,
    );
    // The worker's own read of the intent prints the same words, once: the line used to
    // open "- triage: triage: valid" (F5 review 2, N6).
    const own = String(
      (await by.call("read_intent", { intent_id: intentId })).data["record"],
    );
    expect(own).toContain(`\n- triage: valid · ${CONTESTED_MARK}: the triager`);
    expect(own).not.toContain("triage: triage");
    // list_attempts says it on the attempt's own row (F5 review 2, L4): fix round 1's
    // report said it did, and it did not.
    const listed = (
      (await by.call("list_attempts", {})).data["attempts"] as Record<
        string,
        unknown
      >[]
    ).find((each) => each["attempt_id"] === by.attemptId);
    expect(listed?.["observations_contested"]).toEqual([
      `An observation this attempt recorded (${observationId}: "The limits route documents 30 a minute, per account.") is ${CONTESTED_MARK}: the triager dismissed the result the attempt ended with over a request it cites — 185 shows the limit documented; no cited request shows it enforced. It still stands as an observation; check it yourself before you build on it.`,
    ]);
    // The planner's read of the intent, one line each, and its brief.
    const planned = await planner("read_intent", { intent_id: intentId });
    expect(String(planned.data["record"])).toContain(
      `- ${observationId} · positive · `,
    );
    expect(
      String(planned.data["record"])
        .split("\n")
        .find((each) => each.startsWith(`- ${observationId} `)),
    ).toEndWith(` · ${CONTESTED_MARK}`);
    const briefed = async () =>
      (
        await withStore((store) =>
          buildGoalBriefing(GOAL).pipe(
            Effect.provideService(ObservationStore, store),
          ),
        )
      ).rendered
        .split("\n")
        .find((each) => each.startsWith(`- ${observationId} `)) ?? "";
    expect(await briefed()).toContain(` · ${CONTESTED_MARK}`);
    // And the page's view of the intent carries it on the observation.
    const stored = await withStore((store) => store.intent(intentId));
    if (stored === undefined) throw new Error("no intent");
    const [view] = await withStore((store) => intentViewsOf(store, [stored]));
    expect(view?.attemptList[0]?.result).toBeNull();

    // A positive recorded afterwards, over a request no dismissed check held, is not.
    script.push({
      status: "valid",
      reason: "190–230 show 429 after the 30th.",
    });
    const more = await by.call(
      "record_observation",
      multiCaseWireArgs({
        operation_id: op("obs"),
        tested_claim: "The 31st request in a minute answers 429.",
        requests: [{ caido_id: "230", kind: "sent", identifies: "fixed" }],
      }),
    );
    const laterId = String(more.data["observation_id"]);
    const all = await withStore((store) =>
      store.observationsForIntent(intentId),
    );
    expect(
      all.find((each) => each.observationId === laterId)?.triage?.contested,
    ).toBeUndefined();

    // The result is checked again over the new request too, and stands: the two checks
    // agree now, so the first observation is no longer contested.
    script.push({ status: "valid", reason: "185 and 230 show both clauses." });
    expect((await end(op("end"))).isError).toBe(false);
    expect((await read())?.triage?.contested).toBeUndefined();
    expect(
      "observations_contested" in
        ((
          (await by.call("list_attempts", {})).data["attempts"] as Record<
            string,
            unknown
          >[]
        ).find((each) => each["attempt_id"] === by.attemptId) ?? {}),
    ).toBe(false);
    expect(await briefed()).not.toContain(CONTESTED_MARK);
  });

  test("the mark follows the harness session, as the guard, the gate and the dismissal count do: a result dismissed after a reopen marks the earlier attempt's observation over the same request, and no other session's (F5 review 2, L5)", async () => {
    const made = await planner("create_fact_check_intent", {
      operation_id: op("fact"),
      statement: "The route documents 30 a minute, and enforces it.",
      question: "Read the limits route, then send 40 requests in a minute.",
    });
    const intentId = String(made.data["intent_id"]);
    const positive = async (by: Worker, claim: string) => {
      script.push({
        status: "valid",
        reason: "185 shows the documented limit.",
      });
      const recorded = await by.call(
        "record_observation",
        multiCaseWireArgs({
          operation_id: op("obs"),
          tested_claim: claim,
          requests: [{ caido_id: "185", kind: "sent", identifies: "fixed" }],
        }),
      );
      expect(recorded.isError).toBe(false);
      return String(recorded.data["observation_id"]);
    };
    const contestedOf = async (observationId: string) =>
      (await withStore((store) => store.observationsForIntent(intentId))).find(
        (each) => each.observationId === observationId,
      )?.triage?.contested;
    const settle = (by: Worker) =>
      withStore((store) => store.settleAttempt(by.attemptId, "interrupted"));

    // Another session of the chain that cites the same request, before any of it: its
    // observation is never this session's to mark.
    const other = await worker(intentId);
    const others = await positive(other, "The route documents 30 a minute.");
    await settle(other);

    // Attempt 1 records a valid positive over request 185 and ends nothing: its goal is
    // paused. The unpause reopens the same harness session under a new attempt, which
    // cites the same request again and ends "confirmed".
    const first = await worker(intentId, { index: 1 });
    const before = await positive(first, "The route documents 30 a minute.");
    await settle(first);
    const resumed = await worker(intentId, { continues: first, index: 1 });
    const after = await positive(
      resumed,
      "The route documents 30 a minute (read again after the pause).",
    );
    script.push({
      status: "dismissed",
      reason:
        "185 shows the limit documented; no cited request shows it enforced.",
    });
    refused(
      await resumed.call("end_attempt", {
        operation_id: op("end"),
        verdict: "positive",
        fact_check_result: "confirmed",
        ...END,
      }),
    );

    // The attempt that ended: marked, as before.
    const own = await contestedOf(after);
    if (own === undefined)
      throw new Error("the ending attempt's is not marked");
    expect(own).toEqual({
      triageId: expect.any(String),
      reason:
        "185 shows the limit documented; no cited request shows it enforced.",
      decidedBy: "triager",
      // The requests of its own it shares with the dismissed check (F6a review 2, L1).
      requestIds: ["185"],
    });
    // The attempt it continued — the same worker, the same session, the same request:
    // marked too, and told which attempt's result check it was.
    expect(await contestedOf(before)).toEqual({
      ...own,
      byAttemptId: resumed.attemptId,
    });
    // A session of its own is not this one's: not marked.
    expect(await contestedOf(others)).toBeUndefined();

    // What an agent reads says whose result it was.
    const attempt = await resumed.call("read_attempt", {
      attempt_id: first.attemptId,
    });
    expect(
      String(
        (attempt.data["observations"] as Record<string, unknown>[]).find(
          (each) => each["observation_id"] === before,
        )?.["triage"],
      ),
    ).toBe(
      `triage: valid · ${CONTESTED_MARK}: the triager dismissed the result attempt ${resumed.attemptId} ended with, in the same worker session, over a request this observation cites. Read why before you build on it (read_attempt lists the dismissal and its reason), and check it yourself`,
    );
    // The planner's read of that one observation says the same.
    const alone = await planner("read_observation", {
      observation_id: before,
    });
    expect(alone.isError).toBe(false);
    expect(String(alone.data["triage"])).toContain(
      `${CONTESTED_MARK}: the triager dismissed the result attempt ${resumed.attemptId} ended with, in the same worker session,`,
    );
    // And list_attempts, on the row of each attempt of the session — never on the other
    // session's, though it cites the same request.
    const rows = (await resumed.call("list_attempts", {})).data[
      "attempts"
    ] as Record<string, unknown>[];
    const row = (by: Worker) =>
      rows.find((each) => each["attempt_id"] === by.attemptId);
    const numberOf = (by: Worker) => String(row(by)?.["number"]);
    expect(row(first)?.["observations_contested"]).toEqual([
      `An observation this attempt recorded (${before}: "The route documents 30 a minute.") is ${CONTESTED_MARK}: the triager dismissed the result attempt ${numberOf(resumed)} ended with, in the same worker session, over a request it cites — 185 shows the limit documented; no cited request shows it enforced. It still stands as an observation; check it yourself before you build on it.`,
    ]);
    expect(row(resumed)?.["observations_contested"]).toHaveLength(1);
    expect("observations_contested" in (row(other) ?? {})).toBe(false);
  });
});

describe("the contested mark looks up the session's later attempts (F5 review 2, L5)", () => {
  test("the earlier attempt's observation stays marked when the later attempt's own was dismissed afterwards: the result check is still its session's", async () => {
    const made = await planner("create_fact_check_intent", {
      operation_id: op("fact"),
      statement: "The route documents 30 a minute, and enforces it.",
      question: "Read the limits route, then send 40 requests in a minute.",
    });
    const intentId = String(made.data["intent_id"]);
    const record = (by: Worker, claim: string) =>
      by.call(
        "record_observation",
        multiCaseWireArgs({
          operation_id: op("obs"),
          tested_claim: claim,
          requests: [{ caido_id: "185", kind: "sent", identifies: "fixed" }],
        }),
      );
    // Attempt 1: a valid positive over request 185, then a pause.
    const first = await worker(intentId);
    script.push({ status: "valid", reason: "185 shows the documented limit." });
    const before = String(
      (await record(first, "The route documents 30 a minute.")).data[
        "observation_id"
      ],
    );
    await withStore((store) =>
      store.settleAttempt(first.attemptId, "interrupted"),
    );
    // Attempt 2, the same session: its own positive over 185 could not be checked, and
    // its "confirmed" over that request is dismissed.
    const resumed = await worker(intentId, { continues: first });
    script.push({
      status: "pending",
      cause: "proxy_unreachable",
      reason: "the proxy's tools failed",
    });
    expect(
      (await record(resumed, "The route documents 30 a minute (again)."))
        .isError,
    ).toBe(false);
    script.push({ status: "dismissed", reason: "185 shows it documented." });
    refused(
      await resumed.call("end_attempt", {
        operation_id: op("end"),
        verdict: "positive",
        fact_check_result: "confirmed",
        ...END,
      }),
    );
    // The operator then dismisses attempt 2's pending positive: attempt 2 has no
    // observation left, and its result check is still on record.
    const pending = (await claims(resumed.attemptId)).find(
      (each) => each.subject !== "result",
    );
    await withStore((store) =>
      store.resolvePendingTriage(pending?.triageId ?? "", {
        status: "dismissed",
        decidedBy: "operator",
        reason: "It is the owner's own request.",
      }),
    );
    const left = await withStore((store) =>
      store.observationsForIntent(intentId),
    );
    expect(left.map((each) => each.observationId)).toEqual([before]);
    // Attempt 1's observation cites the request that check was over: still marked.
    expect(left[0]?.triage?.contested).toEqual({
      triageId: expect.any(String),
      reason: "185 shows it documented.",
      decidedBy: "triager",
      // The requests of its own it shares with the dismissed check (F6a review 2, L1).
      requestIds: ["185"],
      byAttemptId: resumed.attemptId,
    });
  });
  test("a session reopened twice: the third attempt's dismissed result marks the first attempt's observation and the second's, each naming the third, and never another session's (F5 review 3, L3)", async () => {
    const made = await planner("create_fact_check_intent", {
      operation_id: op("fact"),
      statement: "The route documents 30 a minute, and enforces it.",
      question: "Read the limits route, then send 40 requests in a minute.",
    });
    const intentId = String(made.data["intent_id"]);
    const positive = async (by: Worker, claim: string) => {
      script.push({
        status: "valid",
        reason: "185 shows the documented limit.",
      });
      const recorded = await by.call(
        "record_observation",
        multiCaseWireArgs({
          operation_id: op("obs"),
          tested_claim: claim,
          requests: [{ caido_id: "185", kind: "sent", identifies: "fixed" }],
        }),
      );
      expect(recorded.isError).toBe(false);
      return String(recorded.data["observation_id"]);
    };
    const settle = (by: Worker) =>
      withStore((store) => store.settleAttempt(by.attemptId, "interrupted"));
    const contestedOf = async (observationId: string) =>
      (await withStore((store) => store.observationsForIntent(intentId))).find(
        (each) => each.observationId === observationId,
      )?.triage?.contested;

    // Another session of the chain, citing the same request.
    const other = await worker(intentId);
    const others = await positive(other, "The route documents 30 a minute.");
    await settle(other);

    // Attempt 1 is paused; attempt 2 reopens its session and is paused too; attempt 3
    // reopens it again and ends "confirmed" over the same request, which is dismissed.
    const first = await worker(intentId, { index: 1 });
    const one = await positive(first, "The route documents 30 a minute.");
    await settle(first);
    const second = await worker(intentId, { continues: first, index: 1 });
    const two = await positive(second, "The route documents 30 a minute (2).");
    await settle(second);
    const third = await worker(intentId, { continues: second, index: 1 });
    const three = await positive(third, "The route documents 30 a minute (3).");
    script.push({ status: "dismissed", reason: "185 shows it documented." });
    refused(
      await third.call("end_attempt", {
        operation_id: op("end"),
        verdict: "positive",
        fact_check_result: "confirmed",
        ...END,
      }),
    );

    const own = await contestedOf(three);
    if (own === undefined)
      throw new Error("the ending attempt's is not marked");
    expect(own).toEqual({
      triageId: expect.any(String),
      reason: "185 shows it documented.",
      decidedBy: "triager",
      // The requests of its own it shares with the dismissed check (F6a review 2, L1).
      requestIds: ["185"],
    });
    // Two reopens back and one: the same session, so the same mark, naming the third.
    for (const earlier of [one, two])
      expect(await contestedOf(earlier)).toEqual({
        ...own,
        byAttemptId: third.attemptId,
      });
    expect(await contestedOf(others)).toBeUndefined();

    // list_attempts, read from the first attempt of the session: each of the three rows
    // tells its own, and the other session's row tells none.
    const rows = (await third.call("list_attempts", {})).data[
      "attempts"
    ] as Record<string, unknown>[];
    const row = (by: Worker) =>
      rows.find((each) => each["attempt_id"] === by.attemptId);
    for (const by of [first, second, third])
      expect(row(by)?.["observations_contested"]).toHaveLength(1);
    expect(String(row(first)?.["observations_contested"])).toContain(
      `the triager dismissed the result attempt ${String(row(third)?.["number"])} ended with, in the same worker session,`,
    );
    expect("observations_contested" in (row(other) ?? {})).toBe(false);
  });
});

describe("the chain counts a fact check or a verification Positive only beside the kind's own result (F5 review 1, F1)", () => {
  for (const kind of ["fact_check", "verification"] as const)
    test(`${kind}: a Positive end whose result is not the kind's positive one counts as nothing — a row no tool writes, held all the same`, async () => {
      const { intentId, by, end, value } = await checked(kind);
      script.push({ status: "valid", reason: "5012 shows it." });
      expect((await end(op("end"))).isError).toBe(false);
      const outcomes = () =>
        withStore((store) => store.chainRunOutcomes(intentId, 1));
      expect(await outcomes()).toEqual(["positive"]);
      // The tools never write these: a second connection does, as a bad row would be.
      const raw = new Database(databaseFile);
      try {
        const set = (result: string | null) =>
          raw
            .query("UPDATE attempts SET end_result = ? WHERE id = ?")
            .run(result, by.attemptId);
        // No result beside the Positive verdict.
        set(null);
        expect(await outcomes()).toEqual([]);
        // The other kind's positive result.
        set(kind === "fact_check" ? "reproduced" : "confirmed");
        expect(await outcomes()).toEqual([]);
        // A negative result beside a Positive verdict.
        set(kind === "fact_check" ? "not_confirmed" : "not_reproduced");
        expect(await outcomes()).toEqual([]);
        set(value);
        expect(await outcomes()).toEqual(["positive"]);
      } finally {
        raw.close();
      }
    });
});

describe("every read of an attempt is told its intent's kind (F5 review 2, L3)", () => {
  /*
   * The rule is pinned where it lives (`positiveVerdictVoided`, `unendedOutcomes`) and was
   * not pinned where it is called: drop the kind from a read's call and an unended
   * fact-check attempt that recorded a positive reads "positive" to the next worker, the
   * planner and the goal agent — a statement nobody confirmed. One test per read, each
   * beside the same attempt on an exploration intent, where a positive observation is a
   * result. (`read_graph`, the goal agent's, is in `goalTools.test.ts`.)
   */
  const unended = async () => {
    const made = await planner("create_fact_check_intent", {
      operation_id: op("fact"),
      statement: "The route documents 30 a minute.",
      question: "Read the limits route.",
    });
    expect(made.isError).toBe(false);
    const fact = await worker(String(made.data["intent_id"]));
    await observe(fact, "positive", "The route documents 30 a minute.");
    const explore = await worker(await exploration("What does the route say?"));
    await observe(explore, "positive", "The route documents 30 a minute.");
    return { fact, explore };
  };

  test("list_attempts: an unended fact-check attempt that recorded a positive has no result; on an exploration intent it reads positive", async () => {
    const { fact, explore } = await unended();
    const listed = async (by: Worker) => {
      const answer = await by.call("list_attempts", {});
      expect(answer.isError).toBe(false);
      return (answer.data["attempts"] as Record<string, unknown>[]).find(
        (each) => each["attempt_id"] === by.attemptId,
      );
    };
    const row = await listed(fact);
    expect(row?.["observation_count"]).toBe(1);
    expect(row?.["result"]).toBeNull();
    expect((await listed(explore))?.["result"]).toBe("positive");
  });

  test("read_attempt: the same attempt has no result there either, and its observation is still listed as the knowledge it is", async () => {
    const { fact, explore } = await unended();
    const read = async (by: Worker) => {
      const answer = await by.call("read_attempt", {
        attempt_id: by.attemptId,
      });
      expect(answer.isError).toBe(false);
      return answer.data;
    };
    const shown = await read(fact);
    expect((shown["attempt"] as Record<string, unknown>)["result"]).toBeNull();
    expect(
      (shown["observations"] as Record<string, unknown>[]).map(
        (each) => each["outcome"],
      ),
    ).toEqual(["positive"]);
    expect(
      ((await read(explore))["attempt"] as Record<string, unknown>)["result"],
    ).toBe("positive");
  });

  test("a Positive end with no result beside it — a row no tool writes — reads as no result in list_attempts and on the page", async () => {
    // `end_attempt` refuses a fact check's Positive without `confirmed`, so the row is
    // written by hand: an upgrade, a repair or a bug would be the only way to one. The
    // reads hold the rule for it all the same, as the chain's SQL does.
    const { fact, explore } = await unended();
    const database = new Database(databaseFile);
    try {
      for (const by of [fact, explore])
        database
          .query(
            "UPDATE attempts SET status = 'succeeded', ended_at = ?, end_verdict = 'positive', end_reason = 'It shows it.', end_at = ? WHERE id = ?",
          )
          .run(1_800_000_000_000, 1_800_000_000_000, by.attemptId);
    } finally {
      database.close();
    }
    const listed = async (by: Worker) =>
      (
        (await by.call("list_attempts", {})).data["attempts"] as Record<
          string,
          unknown
        >[]
      ).find((each) => each["attempt_id"] === by.attemptId)?.["result"];
    const paged = async (by: Worker) => {
      const stored = await withStore((store) => store.intent(by.intentId));
      if (stored === undefined) throw new Error("no intent");
      const [view] = await withStore((store) => intentViewsOf(store, [stored]));
      return view?.attemptList.find((each) => each.attemptId === by.attemptId)
        ?.result;
    };
    expect(await listed(fact)).toBeNull();
    expect(await paged(fact)).toBeNull();
    // An exploration intent has no such rule: its worker's Positive is its result.
    expect(await listed(explore)).toBe("positive");
    expect(await paged(explore)).toBe("positive");
  });
});

describe("what the triage of a result is held to", () => {
  test("a negative result is not triaged", async () => {
    const made = await planner("create_fact_check_intent", {
      operation_id: op("fact"),
      statement: "The limit is per token.",
      question: "Measure with two tokens from one address.",
    });
    const by = await worker(String(made.data["intent_id"]));
    await observe(by, "negative", "Two tokens shared one budget.");
    const ran = checks;
    const ended = await by.call("end_attempt", {
      operation_id: op("end"),
      verdict: "negative",
      fact_check_result: "not_confirmed",
      ...END,
    });
    expect(ended.isError).toBe(false);
    expect(checks).toBe(ran);
    expect((await attemptRow(by.attemptId))?.end_result).toBe("not_confirmed");
  });

  test("a result that fails its rules is refused before a triager is spent on it", async () => {
    const { by } = await checked("fact_check");
    const ran = checks;
    // The result and the verdict disagree.
    const mismatch = await by.call("end_attempt", {
      operation_id: op("end"),
      verdict: "negative",
      fact_check_result: "confirmed",
      ...END,
    });
    expect(refused(mismatch)).toContain("goes with verdict 'positive'");
    expect(checks).toBe(ran);
  });

  test("one result is checked at a time: during a running check a retry under the same operation id waits for it and is answered replayed, and a call under a new one is refused, starting nothing (F5 review 1, L2)", async () => {
    const { by, end } = await checked("fact_check");
    const ran = checks;
    let release: () => void = () => undefined;
    hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    script.push({ status: "valid", reason: "5012 shows it." });
    const operationId = op("end");
    try {
      const first = end(operationId);
      // The claim is with the triager.
      for (let tries = 0; tries < 200; tries += 1) {
        if (
          (await claims(by.attemptId)).some(
            (each) => each.subject === "result" && each.status === "running",
          ) &&
          checks === ran + 1
        )
          break;
        await Bun.sleep(10);
      }
      expect(checks).toBe(ran + 1);

      // A new operation id: refused as a conflict naming the first, and nothing started.
      const second = await end(op("end"));
      expect(second.data["reason"]).toBe("conflict");
      const detail = refused(second);
      expect(detail).toBe(
        `The triager is still checking the result this attempt gave under operation ${operationId}, and one result is checked at a time. This call recorded nothing and started no second check; your attempt is still running. Wait for that call's answer. If it was cut off, send the same call again under operation_id ${operationId}: it is answered with what the check came to.`,
      );
      // So is an end that would not be triaged: the attempt's end is being decided.
      const other = await by.call("end_attempt", {
        operation_id: op("end"),
        verdict: "negative",
        fact_check_result: "not_confirmed",
        ...END,
      });
      expect(other.data["reason"]).toBe("conflict");
      refused(other);
      expect(checks).toBe(ran + 1);
      expect(
        (await claims(by.attemptId)).filter(
          (each) => each.subject === "result",
        ),
      ).toHaveLength(1);
      expect((await attemptRow(by.attemptId))?.end_at).toBeNull();

      // The same operation id: it waits for the check in flight.
      const retry = end(operationId);
      await Bun.sleep(30);
      release();
      const [answered, joined] = await Promise.all([first, retry]);
      expect(answered.isError).toBe(false);
      expect(answered.data["replayed"]).toBe(false);
      // The retry wrote nothing itself, and says so.
      expect(joined.isError).toBe(false);
      expect(joined.data["replayed"]).toBe(true);
      expect(checks).toBe(ran + 1);
      expect(
        (await claims(by.attemptId)).filter(
          (each) => each.subject === "result",
        ),
      ).toHaveLength(1);
      expect((await attemptRow(by.attemptId))?.end_result).toBe("confirmed");
    } finally {
      release();
      hold = undefined;
    }
  });

  test("a result whose only positive was dismissed by the operator while it was checked is voided, not dismissed: said as the operator's, counted as none of the three, and no bar to a later check (F5 review 1, N3 and L6)", async () => {
    const made = await planner("create_fact_check_intent", {
      operation_id: op("fact"),
      statement: "Exports are scoped to the caller's account.",
      question: "Request another account's export.",
    });
    const intentId = String(made.data["intent_id"]);
    const by = await worker(intentId);
    // Its positive could not be checked: recorded, pending, the operator's to settle.
    script.push({
      status: "pending",
      cause: "proxy_unreachable",
      reason: "the proxy's tools failed",
    });
    const recorded = await by.call(
      "record_observation",
      multiCaseWireArgs({
        operation_id: op("obs"),
        requests: [{ caido_id: "5012", kind: "sent", identifies: "fixed" }],
      }),
    );
    expect(recorded.isError).toBe(false);
    const positive = (await claims(by.attemptId)).find(
      (each) => each.subject === "observation",
    );
    expect(positive?.status).toBe("pending");

    const ran = checks;
    let release: () => void = () => undefined;
    hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    // The triager would have called the result valid.
    script.push({ status: "valid", reason: "5012 shows it." });
    const end = (operationId: string) =>
      by.call("end_attempt", {
        operation_id: operationId,
        verdict: "positive",
        fact_check_result: "confirmed",
        ...END,
      });
    const operationId = op("end");
    let first: Answer;
    try {
      const sent = end(operationId);
      for (let tries = 0; tries < 200 && checks === ran; tries += 1)
        await Bun.sleep(10);
      // While it is checked, the operator dismisses the observation under it.
      await withStore((store) =>
        store.resolvePendingTriage(positive?.triageId ?? "", {
          status: "dismissed",
          decidedBy: "operator",
          reason: "5012 is alice's own export.",
        }),
      );
      release();
      first = await sent;
    } finally {
      release();
      hold = undefined;
    }
    // Its own reason code: `triage_dismissed` means the triager dismissed the result, and
    // nobody did (F5 review 2, N2).
    expect(first.data["reason"]).toBe("result_voided");
    const detail = refused(first);
    expect(detail).toBe(
      "Not checked to its end: the positive observation this result rested on was dismissed by the operator while the result was with the triager (5012 is alice's own export.) That is not the triager's verdict on your result, and it counts as none of its 3 dismissals. Your attempt was NOT ended and is still running, and nothing was recorded. If other requests show it, record them with record_observation as a positive, citing them, then call end_attempt with fact_check_result again under a new operation_id. Without a positive observation that stands, the result is fact_check_result 'not_confirmed' with verdict 'negative', or with verdict 'inconclusive' when you could not decide.",
    );
    expect(detail).not.toContain("The triager dismissed this result");
    expect(detail).not.toContain("dismissal 1 of 3");
    // The row: dismissed, by the operator, with no dismissal number; no end written.
    const voided = (await claims(by.attemptId)).find(
      (each) => each.subject === "result",
    );
    expect(voided?.status).toBe("dismissed");
    expect(voided?.decidedBy).toBe("operator");
    expect(voided?.dismissal).toBeNull();
    expect((await attemptRow(by.attemptId))?.end_at).toBeNull();
    // And its own event: never recorded as the triager's dismissal.
    const logged = (await withStore((store) => store.eventsAfter(0))).filter(
      (event) => event.subjectId === voided?.triageId,
    );
    expect(logged.map((event) => event.kind)).toEqual([
      "observation.triage.started",
      "observation.triage.voided",
    ]);
    // The same call again is answered the same way, and checks nothing.
    const replayed = await end(operationId);
    expect(replayed.data["reason"]).toBe("result_voided");
    expect(refused(replayed)).toBe(detail);
    expect(checks).toBe(ran + 1);

    // A new positive over the very same request, and the result is checked again: the
    // voided row is no evidence that request was ever checked, so nothing bars it — and
    // a real dismissal now is the first of three, not the second.
    script.push({ status: "valid", reason: "5012 shows account B's rows." });
    const again = await by.call(
      "record_observation",
      multiCaseWireArgs({
        operation_id: op("obs"),
        tested_claim: "The export held account B's rows.",
        requests: [{ caido_id: "5012", kind: "sent", identifies: "fixed" }],
      }),
    );
    expect(again.isError).toBe(false);
    // Nor does a voided row contest an observation: nobody ruled on the request.
    const standing = (
      await withStore((store) => store.observationsForIntent(intentId))
    ).find((each) => each.observationId === again.data["observation_id"]);
    expect(standing?.triage?.status).toBe("valid");
    expect(standing?.triage?.contested).toBeUndefined();
    script.push({ status: "dismissed", reason: "5012 shows her own rows." });
    const second = refused(await end(op("end")));
    expect(second).toContain("The triager dismissed this result");
    expect(second).toContain("dismissal 1 of 3");
    // The voided check, the new observation's own, and this one.
    expect(checks).toBe(ran + 3);
  });

  test("an observation worded exactly as the result's claim does not share the result's three dismissals (F5 review 1, N4)", async () => {
    const statement = `Refunds are capped at the order total (${op("s")}).`;
    const made = await planner("create_fact_check_intent", {
      operation_id: op("fact"),
      statement,
      question: "Refund more than an order's total.",
    });
    const by = await worker(String(made.data["intent_id"]));
    await observe(by, "positive", "A refund above the total was refused.");
    // An observation spelled as the result's own claim, dismissed twice.
    for (const number of [1, 2]) {
      script.push({ status: "dismissed", reason: "5012 shows no refund." });
      const dismissed = await by.call(
        "record_observation",
        multiCaseWireArgs({
          operation_id: op("obs"),
          tested_claim: `Fact check confirmed: ${statement}`,
          requests: [{ caido_id: "5012", kind: "sent", identifies: "fixed" }],
        }),
      );
      expect(String(dismissed.data["detail"])).toContain(
        `dismissal ${String(number)} of 3`,
      );
    }
    // The result's own count starts at one.
    script.push({ status: "dismissed", reason: "5012 shows no cap." });
    const detail = refused(
      await by.call("end_attempt", {
        operation_id: op("end"),
        verdict: "positive",
        fact_check_result: "confirmed",
        ...END,
      }),
    );
    expect(detail).toContain("dismissal 1 of 3");
  });

  /**
   * A fact check whose positive observation **and** whose result both could not be checked:
   * two pending claims on one ended attempt, each the operator's to settle.
   */
  const twoPending = async () => {
    const made = await planner("create_fact_check_intent", {
      operation_id: op("fact"),
      statement: `Carts are per account (${op("s")}).`,
      question: "Read another account's cart.",
    });
    const intentId = String(made.data["intent_id"]);
    const by = await worker(intentId);
    const pending = {
      status: "pending" as const,
      cause: "proxy_unreachable" as const,
      reason: "the proxy's tools failed",
    };
    script.push(pending);
    await by.call(
      "record_observation",
      multiCaseWireArgs({
        operation_id: op("obs"),
        requests: [{ caido_id: "5012", kind: "sent", identifies: "fixed" }],
      }),
    );
    script.push(pending);
    const ended = await by.call("end_attempt", {
      operation_id: op("end"),
      verdict: "positive",
      fact_check_result: "confirmed",
      ...END,
    });
    expect(ended.isError).toBe(false);
    const rows = await claims(by.attemptId);
    const observation = rows.find((each) => each.subject === "observation");
    const result = rows.find((each) => each.subject === "result");
    if (observation === undefined || result === undefined)
      throw new Error("expected one claim of each subject");
    expect([observation.status, result.status]).toEqual(["pending", "pending"]);
    const decide = (
      triageId: string,
      status: "valid" | "dismissed",
    ): Promise<{ readonly _tag: string; readonly reason?: string }> =>
      runtime.runPromise(
        Effect.flatMap(ObservationStore, (store) =>
          store
            .resolvePendingTriage(
              triageId,
              status === "valid"
                ? { status, decidedBy: "operator", reason: null }
                : { status, decidedBy: "operator", reason: "Not shown." },
            )
            .pipe(
              Effect.match({
                onFailure: (failure) => ({
                  _tag: "refused",
                  reason: (failure as { reason?: string }).reason ?? "",
                }),
                onSuccess: () => ({ _tag: "done" }),
              }),
            ),
        ),
      );
    const outcomes = () =>
      withStore((store) => store.chainRunOutcomes(intentId, 1));
    return { intentId, by, observation, result, decide, outcomes };
  };

  test("Mark valid on a result whose positive observation was dismissed is refused: it would confirm nothing (F5 review 1, N9)", async () => {
    const { observation, result, decide, outcomes } = await twoPending();
    expect(await decide(observation.triageId, "dismissed")).toEqual({
      _tag: "done",
    });
    expect(await decide(result.triageId, "valid")).toEqual({
      _tag: "refused",
      reason: "nothing_under_it",
    });
    // Still pending, for the one action that is true of it.
    expect(
      (await withStore((store) => store.triage(result.triageId)))?.status,
    ).toBe("pending");
    expect(await decide(result.triageId, "dismissed")).toEqual({
      _tag: "done",
    });
    expect(await outcomes()).toEqual([]);
  });

  test("two pending claims on one attempt, in every order: only both valid is a Positive", async () => {
    const orders: readonly (readonly [
      "observation" | "result",
      "valid" | "dismissed",
    ])[][] = [
      [
        ["observation", "valid"],
        ["result", "valid"],
      ],
      [
        ["result", "valid"],
        ["observation", "valid"],
      ],
      [
        ["observation", "valid"],
        ["result", "dismissed"],
      ],
      [
        ["result", "dismissed"],
        ["observation", "valid"],
      ],
      // The result marked valid first, its observation dismissed after: void.
      [
        ["result", "valid"],
        ["observation", "dismissed"],
      ],
      [
        ["result", "dismissed"],
        ["observation", "dismissed"],
      ],
    ];
    for (const steps of orders) {
      const { observation, result, decide, outcomes } = await twoPending();
      for (const [which, status] of steps)
        expect(
          await decide(
            which === "observation" ? observation.triageId : result.triageId,
            status,
          ),
        ).toEqual({ _tag: "done" });
      expect({ steps, outcomes: await outcomes() }).toEqual({
        steps,
        outcomes: steps.every(([, status]) => status === "valid")
          ? ["positive"]
          : [],
      });
    }
  });

  test("the same-evidence guard stops the same requests in the same session — across a reopen too — and nothing wider: one more request, or the chain's next worker, is checked again (F5 review 2, L1)", async () => {
    const { by, end, intentId } = await checked("fact_check");
    const confirmed = (as: Worker) =>
      as.call("end_attempt", {
        operation_id: op("end"),
        verdict: "positive",
        fact_check_result: "confirmed",
        ...END,
      });
    const cited = async (attemptId: string) =>
      (await claims(attemptId))
        .filter((each) => each.subject === "result")
        .map((each) => each.requests.map((request) => request.caidoId));
    script.push({ status: "dismissed", reason: "5012 shows part of it." });
    expect(refused(await end(op("end")))).toContain("dismissal 1 of 3");
    const ran = checks;

    // The session reopened by a later attempt (a pause, a Resume): the same worker, and
    // the same request cited again. The guard follows the session — no check.
    await withStore((store) =>
      store.settleAttempt(by.attemptId, "interrupted"),
    );
    const resumed = await worker(intentId, { continues: by });
    await observe(resumed, "positive", "The same request, said again.", "5012");
    const again = await confirmed(resumed);
    expect(again.data["reason"]).toBe("invalid");
    expect(refused(again)).toContain(
      "The triager already dismissed this result over the requests cited now",
    );
    expect(checks).toBe(ran);
    expect(await cited(resumed.attemptId)).toEqual([]);

    // One more request id is all a new check takes — bit compares ids, and cannot tell
    // a replay of the same request from new evidence. It is checked again, over the old
    // request and the new one together, and the triager's verdict is what decides.
    await observe(resumed, "positive", "The same request, replayed.", "5013");
    script.push({ status: "dismissed", reason: "Nor does 5013 show it." });
    expect(refused(await confirmed(resumed))).toContain("dismissal 2 of 3");
    expect(checks).toBe(ran + 1);
    expect(await cited(resumed.attemptId)).toEqual([["5012", "5013"]]);

    // The chain's next worker is a session of its own: the first request, cited again,
    // gets a fresh check and three fresh dismissals.
    await withStore((store) =>
      store.settleAttempt(resumed.attemptId, "interrupted"),
    );
    const next = await worker(intentId, { index: 1 });
    await observe(next, "positive", "The first request, cited again.", "5012");
    script.push({
      status: "dismissed",
      reason: "5012 still shows part of it.",
    });
    expect(refused(await confirmed(next))).toContain("dismissal 1 of 3");
    expect(checks).toBe(ran + 2);
    expect(await cited(next.attemptId)).toEqual([["5012"]]);
  });

  test("a result's dismissals are counted across a session a later attempt reopened: the third is the third (F5 review 1, L6)", async () => {
    const { by, end, intentId } = await checked("fact_check");
    for (const number of [1, 2]) {
      if (number > 1) await observe(by, "positive", "Another look.", "5040");
      script.push({ status: "dismissed", reason: "It does not show it." });
      expect(refused(await end(op("end")))).toContain(
        `dismissal ${String(number)} of 3`,
      );
    }
    // A Resume reopens the same harness session under a new attempt.
    await withStore((store) =>
      store.settleAttempt(by.attemptId, "interrupted"),
    );
    const resumed = await worker(intentId, { continues: by });
    await observe(resumed, "positive", "A third look.", "5050");
    script.push({ status: "dismissed", reason: "Nor does this." });
    const third = refused(
      await resumed.call("end_attempt", {
        operation_id: op("end"),
        verdict: "positive",
        fact_check_result: "confirmed",
        ...END,
      }),
    );
    expect(third).toContain("dismissal 3 of 3");
    expect(third).toContain("That was the last check of this result");
  });

  test("the third dismissal names the result that can still be given, and a fourth call is not checked", async () => {
    const { by, end } = await checked("fact_check");
    const ran = checks;
    for (const number of [1, 2, 3]) {
      // Each check is over a request the triager has not seen: the same ones are not
      // checked twice (F5 review 1, F2).
      if (number > 1)
        await observe(
          by,
          "positive",
          `Another look (${String(number)}).`,
          `50${String(number)}0`,
        );
      script.push({ status: "dismissed", reason: "It does not show it." });
      const detail = refused(await end(op("end")));
      expect(detail).toContain(`dismissal ${String(number)} of 3`);
      if (number === 3)
        expect(detail).toContain(
          "fact_check_result 'not_confirmed' with verdict 'inconclusive' and inconclusive_reason 'triage_dismissed'",
        );
    }
    const fourth = refused(await end(op("end")));
    expect(fourth).toContain("dismissed this result 3 times");
    expect(checks).toBe(ran + 3);
    expect((await attemptRow(by.attemptId))?.end_at).toBeNull();
    // And what it names is accepted.
    const ended = await by.call("end_attempt", {
      operation_id: op("end"),
      verdict: "inconclusive",
      inconclusive_reason: "triage_dismissed",
      fact_check_result: "not_confirmed",
      ...END,
    });
    expect(ended.isError).toBe(false);
  });
});

/* ── No refusal reads as "end now" ────────────────────────────────────────── */

describe("every refusal a worker was given here leaves the attempt running, in words", () => {
  test("none tells the worker to end or stop now", () => {
    expect(refusals.length).toBeGreaterThan(15);
    for (const given of refusals) {
      // Ending the *turn* is how a worker waits for its report's verdict (findings loop
      // F6c): the attempt stays, parked, and that sentence says so in as many words. It
      // is the one "end … now" a refusal may hold; anything else still fails here.
      const detail = given.replace(
        /\bend your turn now without calling end_attempt\b/gi,
        "wait",
      );
      const endNow =
        /\b(end|stop|finish|wrap up)\b[^.]{0,40}\bnow\b/i.test(detail) ||
        /\byou must end\b|\bend the attempt\b/i.test(detail) ||
        /\bcall end_attempt\b(?! (again|with))/i.test(detail);
      expect({ detail, endNow }).toEqual({ detail, endNow: false });
    }
  });
});
