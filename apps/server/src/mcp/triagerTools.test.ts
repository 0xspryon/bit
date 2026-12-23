/**
 * Triage at the two MCP endpoints it touches (findings loop F4), over real HTTP against a
 * real SQLite file: the worker's `record_observation`, and the triager's `submit_verdict`.
 *
 * `run/triage.test.ts` owns the service — the session, the budget, the cuts, the restart.
 * `persistence/triageStore.test.ts` owns the writes. What neither sees is the worker's side
 * of the call, as the worker's harness receives it:
 *
 * - a positive that cites no stored request is refused **before** a triager is spent, and
 *   any other outcome is not held to the rule;
 * - `valid` answers with the observation and its triage; a dismissal **fails the call**
 *   with the triager's reason and which dismissal it was; the third says to record it
 *   inconclusive, and a fourth positive for that claim is refused without a triager;
 * - the same operation id is answered with the recorded verdict — after it, and *while the
 *   triage runs*, when the retry waits for the one triage and writes nothing itself;
 * - the triager's endpoint lists `submit_verdict` and nothing else, admits only a
 *   triager's credential, and takes one verdict per run; a worker's credential is `401`
 *   there, and a triager's is `401` at the worker's endpoint.
 *
 * The triage service is a stand-in here that settles a claim as the test scripts it, through
 * the real store. The harness follows `mcp/inconclusiveReason.test.ts`.
 */
import { Database } from "bun:sqlite";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  MAX_TRIAGE_DISMISSALS,
  NO_CITED_REQUEST_REFUSAL,
  TRIAGE_STRIKES_REFUSAL,
  TRIAGE_VALID_DETAIL,
  triageDismissedDetail,
  ambiguousIdentityActorRefusal,
  identityGaps,
  noIdentityRequestRefusal,
  triagePendingDetail,
  unknownIdentityActorRefusal,
  type TriageCause,
} from "@bit/contracts";
import { ROLE_TOOLS } from "@bit/prompts";
import {
  Context,
  Deferred,
  Effect,
  Layer,
  ManagedRuntime,
  Redacted,
  Scope,
} from "effect";

import { ControlPlaneEndpoint } from "../http/controlPlane";
import { multiCaseInput, multiCaseWireArgs } from "../persistence/fixtures";
import { ObservationStore, type TriageSettled } from "../persistence/store";
import { TargetStores } from "../persistence/targetStores";
import { Triage, TriageUnavailable } from "../run/triageApi";
import { PROXY_NOT_LOOKED_UP, type VerdictAsked } from "../run/proxyLookup";
import { McpCredentials, type IssuedCredential } from "./credentials";
import { McpCallCounter } from "./server";
import { identityProblem } from "./tools";

const directory = mkdtempSync(join(tmpdir(), "bit-triager-tools-"));
const databaseFile = join(directory, "hunt.sqlite");

const BINDING = {
  _tag: "attempt",
  targetId: "target-1",
  intentId: "intent-1",
  attemptId: "attempt-1",
  harnessSessionId: "ses_test",
  workerId: "worker-1",
} as const;

class WorkerCredential extends Context.Service<
  WorkerCredential,
  IssuedCredential
>()("test/TriagerToolsWorkerCredential") {
  static readonly layer = Layer.effect(
    WorkerCredential,
    Effect.flatMap(McpCredentials, (credentials) =>
      credentials.issue({ ...BINDING, attemptFence: 0 }),
    ),
  );
}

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
/** Held closed by a test that wants a triage to still be running; open otherwise. */
let gate: Deferred.Deferred<void> | undefined;
let verdictsGiven: string[] = [];
/** Runs the stand-in says never looked for the proxy's tools (Follow-ups F, A), once each. */
const notLookedUp = new Set<string>();
/** Each run the endpoint asked that of, in order. */
let lookupAsks: string[] = [];
/** The verdict each of those asks named (Follow-ups K): a tool search counts for one only. */
let lookupVerdicts: VerdictAsked[] = [];

const standIn = Layer.effect(
  Triage,
  Effect.gen(function* () {
    const store = yield* ObservationStore;
    /** One triage per claim: a second caller joins the first, as the real service does. */
    const flights = new Map<string, Deferred.Deferred<TriageSettled>>();
    return Triage.of({
      check: (_targetId, triageId) =>
        Effect.gen(function* () {
          const flying = flights.get(triageId);
          if (flying !== undefined) return yield* Deferred.await(flying);
          const done = yield* Deferred.make<TriageSettled>();
          flights.set(triageId, done);
          checks += 1;
          const outcome = script.shift();
          if (outcome === undefined)
            return yield* new TriageUnavailable({
              detail: "the test scripted no outcome for this triage",
            });
          if (gate !== undefined) yield* Deferred.await(gate);
          const settled = yield* store
            .settleTriage(triageId, outcome)
            .pipe(Effect.orDie);
          flights.delete(triageId);
          yield* Deferred.succeed(done, settled);
          return settled;
        }),
      verdictGiven: (runId) =>
        Effect.sync(() => {
          verdictsGiven.push(runId);
        }),
      proxyNotLookedUp: (runId, asked) =>
        Effect.sync(() => {
          lookupAsks.push(runId);
          lookupVerdicts.push(asked);
          return notLookedUp.delete(runId);
        }),
      retriage: () => Effect.void,
      decided: () => Effect.void,
      checking: () => false,
      begin: Effect.void,
      budgetMs: 1_000,
    });
  }),
);

const store = Layer.fresh(ObservationStore.layer(databaseFile));

const testLayer = Layer.unwrap(
  Effect.map(Triage, (triage) =>
    Layer.mergeAll(
      ControlPlaneEndpoint.layer({
        workers: Layer.succeed(Triage, triage),
      }),
      WorkerCredential.layer,
    ),
  ),
).pipe(
  Layer.provideMerge(standIn),
  Layer.provideMerge(McpCredentials.layer),
  Layer.provideMerge(McpCallCounter.layer),
  Layer.provideMerge(
    TargetStores.ofStore(BINDING.targetId).pipe(Layer.provide(store)),
  ),
  Layer.provideMerge(store),
);

const runtime = ManagedRuntime.make(testLayer);

let workerUrl = "";
let triagerUrl = "";
let workerToken = "";

beforeAll(async () => {
  await runtime.runPromise(
    Effect.gen(function* () {
      const observations = yield* ObservationStore;
      yield* observations.seedAttempt({
        ...BINDING,
        goalId: "goal-1",
        goal: "Coupons are single use.",
        question: "Can SAVE10 be redeemed twice?",
        harnessInstanceId: "claude-code",
        providerId: "anthropic",
        modelId: "claude-haiku-4-5",
        modelOptions: null,
      });
      const endpoint = yield* ControlPlaneEndpoint;
      workerUrl = endpoint.mcpUrl;
      triagerUrl = endpoint.triagerMcpUrl;
      workerToken = Redacted.value((yield* WorkerCredential).token);
    }),
  );
});

afterAll(async () => {
  await runtime.dispose();
});

/*
 * Every test records under the one attempt. An attempt's dismissals on overlapping requests
 * are counted together however each claim is worded (Follow-ups L, fui R1-p1; Follow-ups M,
 * ful R1-L1), read from the dismissed rows, so a test that dismisses cites requests no other
 * dismissing test cites; a result's count is reset here, as a fresh attempt would start.
 */
beforeEach(() => {
  const db = new Database(databaseFile);
  db.run("DELETE FROM triage_dismissals");
  db.close();
});

/* ── MCP over HTTP ────────────────────────────────────────────────────────── */

let nextId = 1;
const PROTOCOL_VERSION = "2026-07-28";

interface Answer {
  readonly status: number;
  readonly isError: boolean;
  readonly text: string;
  readonly data: Record<string, unknown>;
}

const rpc = async (
  url: string,
  token: string,
  method: "tools/call" | "tools/list",
  params: Record<string, unknown>,
  name?: string,
): Promise<{ status: number; body: Record<string, unknown> }> => {
  const response = await fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": PROTOCOL_VERSION,
      "mcp-method": method,
      ...(name === undefined ? {} : { "mcp-name": name }),
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: nextId++,
      method,
      params: {
        ...params,
        _meta: {
          "io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION,
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      },
    }),
  });
  const text = await response.text();
  return {
    status: response.status,
    body: text.startsWith("{")
      ? (JSON.parse(text) as Record<string, unknown>)
      : {},
  };
};

const call = async (
  url: string,
  token: string,
  name: string,
  args: Record<string, unknown>,
): Promise<Answer> => {
  const { status, body } = await rpc(
    url,
    token,
    "tools/call",
    { name, arguments: args },
    name,
  );
  const result = body["result"] as
    | {
        content?: Array<{ text?: string }>;
        structuredContent?: Record<string, unknown>;
        isError?: boolean;
      }
    | undefined;
  const error = body["error"] as { message?: string } | undefined;
  const text = error?.message ?? result?.content?.[0]?.text ?? "";
  return {
    status,
    isError: result?.isError === true || error !== undefined,
    text,
    data:
      result?.structuredContent ??
      (text.startsWith("{")
        ? (JSON.parse(text) as Record<string, unknown>)
        : {}),
  };
};

const toolNames = async (url: string, token: string) => {
  const { status, body } = await rpc(url, token, "tools/list", {});
  const tools =
    (body["result"] as { tools?: Array<{ name: string }> } | undefined)
      ?.tools ?? [];
  return { status, names: tools.map((tool) => tool.name) };
};

const record = (args: Record<string, unknown>) =>
  call(workerUrl, workerToken, "record_observation", args);

const CITED = [{ caido_id: "5010", kind: "sent", identifies: "fixed" }];
/** The strikes test's own request: its three dismissals leave 5010's count alone. */
const STRUCK = [{ caido_id: "5012", kind: "sent", identifies: "fixed" }];

/** A positive with its own claim text. */
const positive = (
  operation_id: string,
  claim: string,
  over: Record<string, unknown> = {},
) =>
  multiCaseWireArgs({
    operation_id,
    outcome: "positive",
    tested_claim: claim,
    requests: CITED,
    ...over,
  });

const onStore = <A, E>(
  body: (
    observations: ObservationStore["Service"],
  ) => Effect.Effect<A, E, never>,
) => runtime.runPromise(Effect.flatMap(ObservationStore, body));

const stored = () =>
  onStore((observations) =>
    Effect.all({
      observations: observations.observationsForIntent(BINDING.intentId),
      triages: observations.triagesForAttempt(BINDING.attemptId),
    }),
  );

describe("record_observation: a positive cites what it rests on", () => {
  test("a positive with no cited request is refused by name before any triager runs, and nothing is written", async () => {
    const before = checks;
    for (const requests of [undefined, null, []]) {
      const refused = await record(
        positive("op-uncited", "An uncited claim.", { requests }),
      );
      expect(refused.isError).toBe(true);
      expect(refused.data["reason"]).toBe("invalid");
      expect(refused.data["detail"]).toBe(NO_CITED_REQUEST_REFUSAL);
    }
    expect(NO_CITED_REQUEST_REFUSAL).toContain("requests");
    expect(checks).toBe(before);
    const { observations, triages } = await stored();
    expect(observations).toHaveLength(0);
    expect(triages).toHaveLength(0);
  });

  test("a positive whose node is off its url paths is refused before any triager runs, and nothing is written (ptree)", async () => {
    const before = checks;
    const { observations: was } = await stored();
    const refused = await record(
      positive("op-misplaced", "SAVE10 redeems twice on one order.", {
        node: "127.0.0.1:9/checkout",
      }),
    );
    expect(refused.isError).toBe(true);
    expect(refused.data["reason"]).toBe("invalid");
    expect(refused.text).toContain(
      "node '127.0.0.1:9/checkout' is not on the path of a url this observation lists",
    );
    expect(refused.text).toContain("- POST 127.0.0.1:9/login");
    expect(checks).toBe(before);
    const { observations: now } = await stored();
    expect(now.length).toBe(was.length);
  });

  test("a negative or inconclusive outcome needs no citation, is not triaged, and may cite", async () => {
    const before = checks;
    const negative = await record(
      multiCaseWireArgs({
        operation_id: "op-negative",
        outcome: "negative",
        requests: null,
      }),
    );
    expect(negative.isError).toBe(false);
    expect("triage" in negative.data).toBe(false);
    const inconclusive = await record(
      multiCaseWireArgs({
        operation_id: "op-inconclusive",
        outcome: "inconclusive",
        inconclusive_reason: "rate_limited",
        requests: [
          { caido_id: 4991, kind: "referenced", why_not_replayed: "throttled" },
        ],
      }),
    );
    expect(inconclusive.isError).toBe(false);
    expect(checks).toBe(before);
    const { observations } = await stored();
    const cited = observations.find(
      (each) => each.observationId === inconclusive.data["observation_id"],
    );
    // A numeric id is stored as the string the proxy's tools take.
    expect(cited?.requests).toEqual([
      { caidoId: "4991", kind: "referenced", whyNotReplayed: "throttled" },
    ]);
    expect(cited?.triage).toBeUndefined();
  });

  test("a positive with an authenticated actor and no cited request marked identifies for it is refused before any triager runs, saying what to send and cite (Follow-ups M, item 1)", async () => {
    const before = checks;
    const earlier = await stored();
    const refused = await record(
      positive("op-untied", "An untied claim.", {
        requests: [{ caido_id: "5010", kind: "sent" }],
      }),
    );
    expect(refused.isError).toBe(true);
    expect(refused.data["reason"]).toBe("invalid");
    expect(refused.data["detail"]).toBe(
      noIdentityRequestRefusal([{ id: "fixed", account: "alice" }]),
    );
    for (const words of [
      "identity endpoint",
      "with that actor's session",
      '"identifies": "fixed"',
      "no_identity_endpoint",
    ])
      expect(String(refused.data["detail"])).toContain(words);
    // A mark naming no actor of the cases is refused on any outcome.
    const stray = await record(
      multiCaseWireArgs({
        operation_id: "op-stray-mark",
        outcome: "negative",
        requests: [{ caido_id: "5010", kind: "sent", identifies: "mallory" }],
      }),
    );
    expect(stray.isError).toBe(true);
    expect(stray.data["detail"]).toBe(
      unknownIdentityActorRefusal(["mallory"], ["fixed"]),
    );
    expect(checks).toBe(before);
    const { observations, triages } = await stored();
    expect(observations).toHaveLength(earlier.observations.length);
    expect(triages).toHaveLength(earlier.triages.length);
  });

  test("the rule reads every case's actors: one with no account needs none, one of another account needs its own (Follow-ups M, item 1)", () => {
    const cases = [
      {
        actors: [
          { id: "attacker", account: "bob" },
          { id: "owner", account: "alice" },
        ],
      },
      { actors: [{ id: "anon", account: null }] },
    ];
    const marked = (identifies: readonly string[]) => ({
      outcome: "positive",
      cases,
      requests: identifies.map((actor, index) => ({
        caidoId: String(7000 + index),
        identifies: actor,
      })),
    });
    expect(identityProblem(marked(["attacker", "owner"]))).toBeUndefined();
    expect(identityProblem(marked(["attacker"]))).toBe(
      noIdentityRequestRefusal([{ id: "owner", account: "alice" }]),
    );
    expect(identityProblem({ ...marked([]), outcome: "negative" })).toBe(
      undefined,
    );
    // One identity request ties a session, whatever id another case gave its actor.
    expect(
      identityProblem({
        outcome: "positive",
        cases: [
          { actors: [{ id: "attacker", account: "bob" }] },
          { actors: [{ id: "bob", account: "Bob" }] },
        ],
        requests: [{ caidoId: "7001", identifies: "attacker" }],
      }),
    ).toBeUndefined();
  });

  test("an actor logged out in one case and signed in in another has one account, and its mark identifies it (fun, R1-L2); accounts match whatever their case (fun, R1-L8, R9)", () => {
    // The logged-out case first, so the mark's account is not read off it.
    const loggedOutFirst = [
      { actors: [{ id: "attacker", account: null }] },
      { actors: [{ id: "attacker", account: "alice" }] },
    ];
    expect(
      identityProblem({
        outcome: "positive",
        cases: loggedOutFirst,
        requests: [{ caidoId: "7001", identifies: "attacker" }],
      }),
    ).toBeUndefined();
    expect(
      identityProblem({
        outcome: "positive",
        cases: [
          ...loggedOutFirst,
          { actors: [{ id: "owner", account: "alice" }] },
        ],
        requests: [{ caidoId: "7001", identifies: "attacker" }],
      }),
    ).toBeUndefined();
    // A blank account is logged out too.
    expect(
      identityProblem({
        outcome: "negative",
        cases: [
          { actors: [{ id: "attacker", account: " " }] },
          { actors: [{ id: "attacker", account: "alice" }] },
        ],
        requests: [{ caidoId: "7001", identifies: "attacker" }],
      }),
    ).toBeUndefined();
    // One account however it is cased: not ambiguous.
    expect(
      identityProblem({
        outcome: "positive",
        cases: [
          { actors: [{ id: "attacker", account: "Alice" }] },
          { actors: [{ id: "attacker", account: "alice" }] },
        ],
        requests: [{ caidoId: "7001", identifies: "attacker" }],
      }),
    ).toBeUndefined();
    // Logged out and two accounts is still two accounts.
    expect(
      identityProblem({
        outcome: "positive",
        cases: [
          ...loggedOutFirst,
          { actors: [{ id: "attacker", account: "bob" }] },
        ],
        requests: [{ caidoId: "7001", identifies: "attacker" }],
      }),
    ).toBe(
      ambiguousIdentityActorRefusal([
        { id: "attacker", accounts: ["alice", "bob"] },
      ]),
    );
  });

  test("a mark covers the account it identifies, not every case's actor of that id; an id that acts as two accounts cannot be marked (encv R1-L1)", () => {
    // Two cases, two different accounts behind one actor id: one mark cannot tie both.
    const twoAccounts = [
      { actors: [{ id: "attacker", account: "alice" }] },
      { actors: [{ id: "attacker", account: "bob" }] },
    ];
    expect(
      identityProblem({
        outcome: "positive",
        cases: twoAccounts,
        requests: [{ caidoId: "7001", identifies: "attacker" }],
      }),
    ).toBe(
      ambiguousIdentityActorRefusal([
        { id: "attacker", accounts: ["alice", "bob"] },
      ]),
    );
    // Refused on any outcome, as a mark naming no actor is.
    expect(
      identityProblem({
        outcome: "negative",
        cases: twoAccounts,
        requests: [{ caidoId: "7001", identifies: "attacker" }],
      }),
    ).toContain("acts as alice and bob");
    // Distinct ids, one identity request each: covered.
    expect(
      identityProblem({
        outcome: "positive",
        cases: [
          { actors: [{ id: "attacker_alice", account: "alice" }] },
          { actors: [{ id: "attacker_bob", account: "bob" }] },
        ],
        requests: [
          { caidoId: "7001", identifies: "attacker_alice" },
          { caidoId: "7002", identifies: "attacker_bob" },
        ],
      }),
    ).toBeUndefined();
    // A mark on alice's actor does not cover bob's under another id.
    expect(
      identityProblem({
        outcome: "positive",
        cases: [
          { actors: [{ id: "attacker", account: "alice" }] },
          { actors: [{ id: "other", account: "bob" }] },
        ],
        requests: [{ caidoId: "7001", identifies: "attacker" }],
      }),
    ).toBe(noIdentityRequestRefusal([{ id: "other", account: "bob" }]));
    // The report side: a mark whose account is known covers by account only.
    expect(
      identityGaps(
        [
          { id: "attacker", account: "alice" },
          { id: "attacker", account: "bob" },
        ],
        [{ caidoId: "7001", actorId: "attacker", account: "alice" }],
      ),
    ).toEqual([{ id: "attacker", account: "bob" }]);
    // One whose account bit cannot tell covers the id it names.
    expect(
      identityGaps(
        [{ id: "attacker", account: "alice" }],
        [{ caidoId: "7001", actorId: "attacker", account: null }],
      ),
    ).toEqual([]);
  });
});

describe("record_observation: what the triage came to is the call's answer", () => {
  test("valid: the observation is recorded with its triage, and the same operation id is answered again without a second triage", async () => {
    script.push({
      status: "valid",
      reason: "5010 shows the second redemption.",
    });
    const before = checks;
    const args = positive("op-valid", "SAVE10 redeems twice on one order.");
    const recorded = await record(args);
    expect(recorded.isError).toBe(false);
    expect(recorded.data["replayed"]).toBe(false);
    expect(recorded.data["triage"]).toEqual({
      status: "valid",
      detail: TRIAGE_VALID_DETAIL,
    });
    expect(checks).toBe(before + 1);
    // The triaged positive is placed on its node too, and the receipt says so (ptree).
    expect(String(recorded.data["placed"])).toStartWith(
      "placed on POST 127.0.0.1:9/login: covers 1 endpoint, you tested 1.",
    );
    const again = await record(args);
    expect(again.isError).toBe(false);
    expect(again.data["replayed"]).toBe(true);
    expect(again.data["observation_id"]).toBe(recorded.data["observation_id"]);
    expect(again.data["triage"]).toEqual(recorded.data["triage"]);
    expect(checks).toBe(before + 1);
    // Other input under that id is a conflict, not a second claim.
    const other = await record(
      positive("op-valid", "SAVE10 redeems twice on one order.", {
        requests: [{ caido_id: "9999", kind: "sent", identifies: "fixed" }],
      }),
    );
    expect(other.isError).toBe(true);
    expect(other.data["reason"]).toBe("conflict");
    expect(checks).toBe(before + 1);
  });

  test("pending: recorded with its cause, the worker is told it holds the intent and to carry on", async () => {
    script.push({
      status: "pending",
      cause: "proxy_unreachable",
      reason: "The proxy MCP did not answer.",
    });
    const recorded = await record(
      positive("op-pending", "SAVE10 survives a cancelled order."),
    );
    expect(recorded.isError).toBe(false);
    expect(recorded.data["triage"]).toEqual({
      status: "pending",
      cause: "proxy_unreachable",
      detail: triagePendingDetail("proxy_unreachable"),
    });
    const { observations } = await stored();
    const observation = observations.find(
      (each) => each.observationId === recorded.data["observation_id"],
    );
    expect(observation?.triage?.status).toBe("pending");
  });

  test("dismissed: the call fails with the triager's reason and which dismissal it is; nothing is recorded; a retry gets the same answer and counts nothing", async () => {
    const claim = "SAVE10 applies to another account's cart.";
    script.push({
      status: "dismissed",
      reason: "5010 is the owner's own cart.",
    });
    const before = (await stored()).observations.length;
    // Its own request: the next test's three dismissals start from none.
    const args = positive("op-dismissed-1", claim, {
      requests: [{ caido_id: "5011", kind: "sent", identifies: "fixed" }],
    });
    const refused = await record(args);
    expect(refused.isError).toBe(true);
    expect(refused.data["reason"]).toBe("triage_dismissed");
    expect(refused.data["detail"]).toBe(
      triageDismissedDetail("5010 is the owner's own cart.", 1),
    );
    expect(String(refused.data["detail"])).toContain(
      "5010 is the owner's own cart.",
    );
    const checked = checks;
    const again = await record(args);
    expect(again.isError).toBe(true);
    expect(again.data["detail"]).toBe(refused.data["detail"]);
    expect(checks).toBe(checked);
    const { observations, triages } = await stored();
    expect(observations.length).toBe(before);
    expect(
      triages
        .filter((each) => each.testedClaim === claim)
        .map((each) => `${each.status}:${String(each.dismissal)}`),
    ).toEqual(["dismissed:1"]);
  });

  test("the third dismissal says to record it inconclusive · triage_dismissed, and a fourth positive for the claim is refused without a triager", async () => {
    const claim = "SAVE10 stacks with itself.";
    const details: string[] = [];
    for (let attempt = 1; attempt <= MAX_TRIAGE_DISMISSALS; attempt += 1) {
      script.push({
        status: "dismissed",
        reason: `Not shown, try ${String(attempt)}.`,
      });
      const refused = await record(
        positive(`op-strike-${String(attempt)}`, claim, { requests: STRUCK }),
      );
      expect(refused.isError).toBe(true);
      expect(refused.data["reason"]).toBe("triage_dismissed");
      details.push(String(refused.data["detail"]));
    }
    expect(details).toEqual([
      triageDismissedDetail("Not shown, try 1.", 1),
      triageDismissedDetail("Not shown, try 2.", 2),
      triageDismissedDetail("Not shown, try 3.", 3),
    ]);
    // The first two say it may be fixed; only the third says what to record instead.
    expect(details[0]).not.toContain("triage_dismissed");
    expect(details[1]).not.toContain("triage_dismissed");
    expect(details[2]).toContain("inconclusive");
    expect(details[2]).toContain("triage_dismissed");
    const checked = checks;
    const fourth = await record(
      positive("op-strike-4", claim, { requests: STRUCK }),
    );
    expect(fourth.isError).toBe(true);
    expect(fourth.data["detail"]).toBe(TRIAGE_STRIKES_REFUSAL);
    expect(TRIAGE_STRIKES_REFUSAL).toContain("triage_dismissed");
    expect(checks).toBe(checked);
    // What the worker is told to do is accepted: inconclusive, with that reason, uncounted.
    const inconclusive = await record(
      multiCaseWireArgs({
        operation_id: "op-strike-inconclusive",
        outcome: "inconclusive",
        inconclusive_reason: "triage_dismissed",
        tested_claim: claim,
        requests: STRUCK,
      }),
    );
    expect(inconclusive.isError).toBe(false);
    expect(checks).toBe(checked);
  });

  test("a retry under the same operation id while the triage runs waits for that one triage: one check, one observation, replayed", async () => {
    gate = await runtime.runPromise(Deferred.make<void>());
    script.push({ status: "valid", reason: "Shown." });
    const before = checks;
    const args = positive("op-inflight", "SAVE10 redeems after expiry.");
    const first = record(args);
    // The claim is persisted as triage running before the triager is asked.
    for (let tries = 0; tries < 200 && checks === before; tries += 1)
      await new Promise((resolve) => setTimeout(resolve, 5));
    expect(checks).toBe(before + 1);
    const during = await stored();
    const running = during.triages.find(
      (each) => each.testedClaim === "SAVE10 redeems after expiry.",
    );
    expect(running?.status).toBe("running");
    expect(running?.observationId).toBeNull();
    const second = record(args);
    // Neither has answered: the worker's call is held until the verdict.
    const raced = await Promise.race([
      first.then(() => "answered"),
      second.then(() => "answered"),
      new Promise((resolve) => setTimeout(() => resolve("waiting"), 150)),
    ]);
    expect(raced).toBe("waiting");
    await runtime.runPromise(Deferred.succeed(gate, undefined));
    gate = undefined;
    const [one, two] = await Promise.all([first, second]);
    expect(one.isError).toBe(false);
    expect(two.isError).toBe(false);
    expect(one.data["observation_id"]).toBe(two.data["observation_id"]);
    expect(
      [one.data["replayed"], two.data["replayed"]].map(String).sort(),
    ).toEqual(["false", "true"]);
    expect(checks).toBe(before + 1);
    const after = await stored();
    expect(
      after.observations.filter(
        (each) => each.testedClaim === "SAVE10 redeems after expiry.",
      ),
    ).toHaveLength(1);
  });

  test("a triage this process could not run fails the call saying to send it again under the same operation id", async () => {
    // Nothing scripted: the stand-in answers unavailable.
    const refused = await record(
      positive("op-unavailable", "SAVE10 redeems in another currency."),
    );
    expect(refused.isError).toBe(true);
    expect(refused.data["reason"]).toBe("unavailable");
    expect(String(refused.data["detail"])).toContain(
      "under the same operation_id",
    );
  });
});

const credentialScope = Scope.makeUnsafe();

describe("what an agent reads of triage afterwards", () => {
  test("read_attempt gives each observation's triage line and cited requests, and the dismissals as records of their own", async () => {
    const read = await call(workerUrl, workerToken, "read_attempt", {
      attempt_id: BINDING.attemptId,
    });
    expect(read.isError).toBe(false);
    const observations = read.data["observations"] as Array<
      Record<string, unknown>
    >;
    const valid = observations.find(
      (each) => each["tested_claim"] === "SAVE10 redeems twice on one order.",
    );
    expect(valid?.["triage"]).toBe("triage: valid");
    expect(valid?.["cited_requests"]).toBe("5010 (sent, identifies fixed)");
    const pending = observations.find(
      (each) => each["tested_claim"] === "SAVE10 survives a cancelled order.",
    );
    expect(pending?.["triage"]).toBe(
      "triage pending (no proxy access) — its intent stays open until it is checked",
    );
    // A negative was never triaged: no line, and no citation it did not give.
    const negative = observations.find(
      (each) => each["outcome"] === "negative",
    );
    expect("triage" in (negative ?? {})).toBe(false);
    expect("cited_requests" in (negative ?? {})).toBe(false);
    // No dismissed positive is among the observations: that claim is there only as the
    // inconclusive the worker recorded after its third dismissal.
    expect(
      observations
        .filter((each) => each["tested_claim"] === "SAVE10 stacks with itself.")
        .map(
          (each) =>
            `${String(each["outcome"])}:${String(each["inconclusive_reason"])}`,
        ),
    ).toEqual(["inconclusive:triage_dismissed"]);
    expect(observations.map((each) => each["tested_claim"])).not.toContain(
      "SAVE10 applies to another account's cart.",
    );
    const dismissals = read.data["triage_dismissals"] as string[];
    expect(
      dismissals.filter((line) => line.includes("SAVE10 stacks with itself.")),
    ).toEqual([
      "dismissed (1 of 3) by the triager: “SAVE10 stacks with itself.” — Not shown, try 1. [cited: 5012 (sent, identifies fixed)]",
      "dismissed (2 of 3) by the triager: “SAVE10 stacks with itself.” — Not shown, try 2. [cited: 5012 (sent, identifies fixed)]",
      "dismissed (3 of 3) by the triager: “SAVE10 stacks with itself.” — Not shown, try 3. [cited: 5012 (sent, identifies fixed)]",
    ]);
    // Nothing was dismissed after it was recorded yet: no attempt names one.
    const listed = await call(workerUrl, workerToken, "list_attempts", {});
    const attempts = listed.data["attempts"] as Array<Record<string, unknown>>;
    expect(attempts.some((each) => "positives_dismissed" in each)).toBe(false);
  });

  test("a positive dismissed after it was recorded is named, with its reason, by list_attempts and read_attempt alike (F4 review 1, L1)", async () => {
    // A positive of its own, recorded awaiting a check, then dismissed from the card.
    script.push({
      status: "pending",
      cause: "proxy_unreachable",
      reason: "The proxy MCP did not answer.",
    });
    const claim = "SAVE10 redeems on a refunded order.";
    const recorded = await record(positive("op-late-dismissed", claim));
    expect(recorded.isError).toBe(false);
    const triageId = (await stored()).triages.find(
      (each) => each.testedClaim === claim,
    )?.triageId;
    await onStore((observations) =>
      observations.resolvePendingTriage(triageId ?? "", {
        status: "dismissed",
        decidedBy: "operator",
        reason: "5010 is the buyer's own refund.",
      }),
    );
    const LINE =
      'A positive this attempt recorded ("SAVE10 redeems on a refunded order.") was dismissed afterwards by the operator, so it does not count: 5010 is the buyer\'s own refund.';
    const listed = await call(workerUrl, workerToken, "list_attempts", {});
    expect(listed.isError).toBe(false);
    const mine = (
      listed.data["attempts"] as Array<Record<string, unknown>>
    ).find((each) => each["attempt_id"] === BINDING.attemptId);
    // Only what was dismissed afterwards: the in-call dismissals above were this worker's
    // own failed tool results, and are not repeated here.
    expect(mine?.["positives_dismissed"]).toEqual([LINE]);
    const read = await call(workerUrl, workerToken, "read_attempt", {
      attempt_id: BINDING.attemptId,
    });
    expect(
      (read.data["attempt"] as Record<string, unknown>)["positives_dismissed"],
    ).toEqual([LINE]);
    // And it is no observation any more.
    expect(
      (read.data["observations"] as Array<Record<string, unknown>>).map(
        (each) => each["tested_claim"],
      ),
    ).not.toContain(claim);
  });
});

describe("the triager's endpoint", () => {
  const openRun = (claim: string, operationId: string, runId: string) =>
    runtime.runPromise(
      Effect.gen(function* () {
        const observations = yield* ObservationStore;
        const credentials = yield* McpCredentials;
        const worker = yield* credentials.resolve(workerToken);
        if (worker === undefined || worker._tag !== "attempt")
          throw new Error("no worker credential");
        const begun = yield* observations.beginTriage(
          worker,
          multiCaseInput({
            operationId,
            outcome: "positive",
            testedClaim: claim,
            requests: [{ caidoId: "5010", kind: "sent" }],
          }),
        );
        if (begun._tag !== "started")
          throw new Error(`expected a started claim, got ${begun._tag}`);
        yield* observations.startTriageRun({
          runId,
          triageId: begun.triageId,
          trigger: "call",
          definitionId: "triager",
          harnessSessionId: `ses_${runId}`,
          instanceId: "claude-code",
          driver: "claude-code",
          providerId: "anthropic",
          modelId: "claude-haiku-4-5",
          model: "claude-haiku-4-5",
          thinking: "low",
        });
        // Held open for the file: the test revokes a run's credential itself.
        const issued = yield* credentials
          .issue(
            {
              _tag: "triager",
              targetId: BINDING.targetId,
              triageId: begun.triageId,
              runId,
            },
            60_000,
          )
          .pipe(Scope.provide(credentialScope));
        return {
          triageId: begun.triageId,
          token: Redacted.value(issued.token),
        };
      }),
    );

  test("it lists submit_verdict and nothing else; a worker's credential is 401 there, and a triager's is 401 at the worker's endpoint", async () => {
    const run = await openRun(
      "SAVE10 redeems for a deleted user.",
      "op-endpoint-list",
      "trun_list",
    );
    const listed = await toolNames(triagerUrl, run.token);
    expect(listed.status).toBe(200);
    expect(listed.names).toEqual([...ROLE_TOOLS.triager]);
    expect(listed.names).toEqual(["submit_verdict"]);
    // No worker can accept its own claim.
    expect((await toolNames(triagerUrl, workerToken)).status).toBe(401);
    expect(
      (
        await call(triagerUrl, workerToken, "submit_verdict", {
          observation_id: run.triageId,
          verdict: "valid",
          reason: "mine is fine",
        })
      ).status,
    ).toBe(401);
    // And a triager reaches none of a worker's tools.
    expect((await toolNames(workerUrl, run.token)).status).toBe(401);
    expect((await call(workerUrl, run.token, "list_assets", {})).status).toBe(
      401,
    );
  });

  test("one verdict per run: it is taken, the service is told, a second call replays it, and a revoked run's credential is 401", async () => {
    const run = await openRun(
      "SAVE10 redeems on a refunded order.",
      "op-endpoint-verdict",
      "trun_verdict",
    );
    verdictsGiven = [];
    // Another claim's id is not this run's to judge.
    const wrong = await call(triagerUrl, run.token, "submit_verdict", {
      observation_id: "tri_999999_other",
      verdict: "valid",
      reason: "fine",
    });
    expect(wrong.isError).toBe(true);
    // couldnt_check names its cause, or it is refused.
    const noCause = await call(triagerUrl, run.token, "submit_verdict", {
      observation_id: run.triageId,
      verdict: "couldnt_check",
      reason: "could not read it",
    });
    expect(noCause.isError).toBe(true);
    expect(noCause.data["reason"]).toBe("invalid");
    expect(verdictsGiven).toEqual([]);
    const taken = await call(triagerUrl, run.token, "submit_verdict", {
      observation_id: run.triageId,
      verdict: "dismissed",
      reason: "5010 is a 409, not a second redemption.",
      cause: null,
    });
    expect(taken.isError).toBe(false);
    expect(taken.data["verdict"]).toBe("dismissed");
    expect(taken.data["replayed"]).toBe(false);
    expect(verdictsGiven).toEqual(["trun_verdict"]);
    // A second verdict does not replace the first.
    const second = await call(triagerUrl, run.token, "submit_verdict", {
      observation_id: run.triageId,
      verdict: "valid",
      reason: "on reflection, fine",
    });
    expect(second.data["verdict"]).toBe("dismissed");
    expect(second.data["replayed"]).toBe(true);
    const row = await onStore((observations) =>
      observations.triageRun("trun_verdict"),
    );
    expect(row?.verdict).toBe("dismissed");
    expect(row?.reason).toBe("5010 is a 409, not a second redemption.");
    // The run ends: its credential goes with it.
    await runtime.runPromise(
      Effect.flatMap(McpCredentials, (credentials) =>
        credentials.revokeTriageRun("trun_verdict"),
      ),
    );
    expect((await toolNames(triagerUrl, run.token)).status).toBe(401);
  });

  test("a proxy_unreachable from a session that never looked for the proxy's tools is refused with the one line, and nothing is taken; the next is (Follow-ups F, A)", async () => {
    const run = await openRun(
      "SAVE10 redeems after its expiry.",
      "op-endpoint-lookup",
      "trun_lookup",
    );
    verdictsGiven = [];
    lookupAsks = [];
    lookupVerdicts = [];
    notLookedUp.add("trun_lookup");
    const refused = await call(triagerUrl, run.token, "submit_verdict", {
      observation_id: run.triageId,
      verdict: "couldnt_check",
      reason: "the caido read tools are not loaded in this session",
      cause: "proxy_unreachable",
    });
    expect(refused.isError).toBe(true);
    expect(refused.data["reason"]).toBe("invalid");
    expect(refused.data["detail"]).toBe(PROXY_NOT_LOOKED_UP);
    expect(verdictsGiven).toEqual([]);
    expect(
      (await onStore((observations) => observations.triageRun("trun_lookup")))
        ?.verdict ?? null,
    ).toBeNull();
    const taken = await call(triagerUrl, run.token, "submit_verdict", {
      observation_id: run.triageId,
      verdict: "couldnt_check",
      reason: "the proxy's tools are not there after a tool search",
      cause: "proxy_unreachable",
    });
    expect(taken.isError).toBe(false);
    expect(taken.data["verdict"]).toBe("couldnt_check");
    expect(verdictsGiven).toEqual(["trun_lookup"]);
    expect(lookupAsks).toEqual(["trun_lookup", "trun_lookup"]);
    expect(lookupVerdicts).toEqual([
      { verdict: "couldnt_check", cause: "proxy_unreachable" },
      { verdict: "couldnt_check", cause: "proxy_unreachable" },
    ]);
  });

  test("every verdict asks, not only proxy_unreachable: a dismissed, a valid and a request_not_found from a session that never looked are each refused once with the one line, then taken (Follow-ups J, R1-L2)", async () => {
    const cases = [
      {
        verdict: "dismissed",
        reason: "no cited request ties sid=9f2 to the second account",
        cause: null,
      },
      { verdict: "valid", reason: "5010 shows the redemption", cause: null },
      {
        verdict: "couldnt_check",
        reason: "5010 is not in this project's history",
        cause: "request_not_found",
      },
    ] as const;
    for (const [index, each] of cases.entries()) {
      const runId = `trun_lookup_${each.verdict}_${index}`;
      const run = await openRun(
        `SAVE10 redeems on closed account ${index}.`,
        `op-endpoint-lookup-${index}`,
        runId,
      );
      verdictsGiven = [];
      lookupAsks = [];
      lookupVerdicts = [];
      notLookedUp.add(runId);
      const refused = await call(triagerUrl, run.token, "submit_verdict", {
        observation_id: run.triageId,
        ...each,
      });
      expect(`${each.verdict}: ${String(refused.data["detail"])}`).toBe(
        `${each.verdict}: ${PROXY_NOT_LOOKED_UP}`,
      );
      expect(verdictsGiven).toEqual([]);
      expect(
        (await onStore((observations) => observations.triageRun(runId)))
          ?.verdict ?? null,
      ).toBeNull();
      const taken = await call(triagerUrl, run.token, "submit_verdict", {
        observation_id: run.triageId,
        ...each,
      });
      expect(taken.isError).toBe(false);
      expect(taken.data["verdict"]).toBe(each.verdict);
      expect(verdictsGiven).toEqual([runId]);
      expect(lookupAsks).toEqual([runId, runId]);
      // The guard is told which verdict it is asked of (Follow-ups K).
      const asked = { verdict: each.verdict, cause: each.cause };
      expect(lookupVerdicts).toEqual([asked, asked]);
    }
  });
});
