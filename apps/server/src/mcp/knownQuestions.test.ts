/**
 * The record-time list of known questions (encv D2), over real HTTP against a real SQLite
 * file: a worker whose untested dimension is about a node another attempt of its goal
 * already asked about — that node, or a member of the same name anywhere on the target — is
 * shown those questions once per call, with nothing written, and its retry under the same
 * operation id is recorded as sent. Its own attempt's questions are never shown to it.
 *
 * The harness follows `mcp/inconclusiveReason.test.ts`.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Context, Effect, Layer, ManagedRuntime, Redacted } from "effect";

import { ControlPlaneEndpoint } from "../http/controlPlane";
import { multiCaseWireArgs } from "../persistence/fixtures";
import { ObservationStore, operatorScope } from "../persistence/store";
import { TargetStores } from "../persistence/targetStores";
import { AttemptEnds } from "../run/steering";
import { McpCredentials, type IssuedCredential } from "./credentials";
import { McpCallCounter } from "./server";
import { ASSET_MEMBERS_DESCRIPTION } from "@bit/contracts";

import {
  knownQuestionsDetail,
  questionSubjectOf,
  RECORD_OBSERVATION_DESCRIPTION,
  SHOWN_QUESTIONS_ATTEMPTS,
  shownCallsMemory,
} from "./tools";

const directory = mkdtempSync(join(tmpdir(), "bit-known-questions-"));
const databaseFile = join(directory, "hunt.sqlite");

const BINDING = {
  _tag: "attempt",
  targetId: "target-1",
  intentId: "intent-1",
  attemptId: "attempt-1",
  harnessSessionId: "ses_test",
  workerId: "worker-1",
} as const;

const OTHER = {
  _tag: "attempt",
  targetId: "target-1",
  intentId: "intent-2",
  attemptId: "attempt-2",
  harnessSessionId: "ses_other",
  workerId: "worker-2",
} as const;

/** The third attempt's: the worker of an intent made to take a question on (fun, R1-M1). */
const THIRD = {
  _tag: "attempt",
  targetId: "target-1",
  intentId: "intent-3",
  attemptId: "attempt-3",
  harnessSessionId: "ses_third",
  workerId: "worker-3",
} as const;

/** A second attempt on the first attempt's intent (fun fix 1, L1: Q2). */
const FOURTH = {
  ...BINDING,
  attemptId: "attempt-4",
  harnessSessionId: "ses_fourth",
  workerId: "worker-4",
} as const;

class FourthCredential extends Context.Service<
  FourthCredential,
  IssuedCredential
>()("test/KnownQuestionsFourthCredential") {
  static readonly layer = Layer.effect(
    FourthCredential,
    Effect.flatMap(McpCredentials, (credentials) =>
      credentials.issue({ ...FOURTH, attemptFence: 0 }),
    ),
  );
}

class ThirdCredential extends Context.Service<
  ThirdCredential,
  IssuedCredential
>()("test/KnownQuestionsThirdCredential") {
  static readonly layer = Layer.effect(
    ThirdCredential,
    Effect.flatMap(McpCredentials, (credentials) =>
      credentials.issue({ ...THIRD, attemptFence: 0 }),
    ),
  );
}

class TestCredential extends Context.Service<
  TestCredential,
  IssuedCredential
>()("test/KnownQuestionsCredential") {
  static readonly layer = Layer.effect(
    TestCredential,
    Effect.flatMap(McpCredentials, (credentials) =>
      credentials.issue({ ...BINDING, attemptFence: 0 }),
    ),
  );
}

/** The second attempt's: another worker of the same goal. */
class OtherCredential extends Context.Service<
  OtherCredential,
  IssuedCredential
>()("test/KnownQuestionsOtherCredential") {
  static readonly layer = Layer.effect(
    OtherCredential,
    Effect.flatMap(McpCredentials, (credentials) =>
      credentials.issue({ ...OTHER, attemptFence: 0 }),
    ),
  );
}

const hub = Layer.fresh(AttemptEnds.layer);

const testLayer = Layer.unwrap(
  Effect.map(AttemptEnds, (ends) =>
    Layer.mergeAll(
      ControlPlaneEndpoint.layer({
        workers: Layer.succeed(AttemptEnds, ends),
      }),
      TestCredential.layer,
      OtherCredential.layer,
      ThirdCredential.layer,
      FourthCredential.layer,
    ),
  ),
).pipe(
  Layer.provideMerge(hub),
  Layer.provideMerge(McpCredentials.layer),
  Layer.provideMerge(McpCallCounter.layer),
  Layer.provideMerge(
    TargetStores.ofStore(BINDING.targetId).pipe(
      Layer.provide(ObservationStore.layer(databaseFile)),
    ),
  ),
  Layer.provideMerge(ObservationStore.layer(databaseFile)),
);

const runtime = ManagedRuntime.make(testLayer);

let url = "";
let token = "";
let otherToken = "";
let thirdToken = "";
let fourthToken = "";

beforeAll(async () => {
  await runtime.runPromise(
    Effect.gen(function* () {
      const store = yield* ObservationStore;
      for (const binding of [BINDING, OTHER])
        yield* store.seedAttempt({
          ...binding,
          goalId: "goal-1",
          goal: "Carts are private.",
          question: `Question of ${binding.intentId}.`,
          harnessInstanceId: "claude-code",
          providerId: "anthropic",
          modelId: "claude-haiku-4-5",
          modelOptions: null,
        });
      const endpoint = yield* ControlPlaneEndpoint;
      url = endpoint.mcpUrl;
      token = Redacted.value((yield* TestCredential).token);
      otherToken = Redacted.value((yield* OtherCredential).token);
      thirdToken = Redacted.value((yield* ThirdCredential).token);
      fourthToken = Redacted.value((yield* FourthCredential).token);
    }),
  );
});

afterAll(async () => {
  await runtime.dispose();
  rmSync(directory, { recursive: true, force: true });
});

let nextId = 1;
const PROTOCOL_VERSION = "2026-07-28";

interface Answer {
  readonly isError: boolean;
  /** The first text block: an encoded result, a refusal, or the decoder's message. */
  readonly text: string;
  /** The text as JSON, when it is JSON: a result, or a refusal's `reason` and `detail`. */
  readonly data: Record<string, unknown>;
}

const call = async (
  name: "record_observation" | "end_attempt",
  args: Record<string, unknown>,
  bearer = token,
): Promise<Answer> => {
  const response = await fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": PROTOCOL_VERSION,
      "mcp-method": "tools/call",
      "mcp-name": name,
      authorization: `Bearer ${bearer}`,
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
    result?: {
      content?: Array<{ text?: string }>;
      structuredContent?: Record<string, unknown>;
      isError?: boolean;
    };
    error?: { message?: string };
  };
  const text = body.error?.message ?? body.result?.content?.[0]?.text ?? "";
  return {
    isError: body.result?.isError === true || body.error !== undefined,
    text,
    data:
      body.result?.structuredContent ??
      (text.startsWith("{")
        ? (JSON.parse(text) as Record<string, unknown>)
        : {}),
  };
};

const CART = "http://127.0.0.1:9/cart";

/** A negative observation (no triage) about the cart, with the members and questions given. */
const observation = (
  operationId: string,
  members: readonly string[],
  untested: readonly unknown[],
) =>
  multiCaseWireArgs({
    operation_id: operationId,
    outcome: "negative",
    requests: [],
    assets: [
      { url: CART, method: "GET", relation: "tested", members: [...members] },
    ],
    node: "GET 127.0.0.1:9/cart",
    untested_dimensions: [...untested],
  });

describe("the subject of a question's about (encv D2)", () => {
  test("a member's spelling, or the member at the end of a path, is the member; any other path is the node", () => {
    expect(questionSubjectOf("Cookie: session")).toEqual({
      member: "cookie: session",
      path: "Cookie: session",
    });
    expect(questionSubjectOf("GET a.test:80/cart query: ref")).toEqual({
      member: "query: ref",
      path: "GET a.test:80/cart query: ref",
    });
    expect(questionSubjectOf("GET a.test:80/cart")).toEqual({
      path: "GET a.test:80/cart",
    });
    // A response's member (fun, R1-L5), its two-word kind spelled loosely.
    expect(
      questionSubjectOf("GET a.test:80/api/me Response-Body: avatar"),
    ).toEqual({
      member: "response body: avatar",
      path: "GET a.test:80/api/me Response-Body: avatar",
    });
  });

  test("the list names each question by address, text, node and status, at most ten, and says what to do", () => {
    const detail = knownQuestionsDetail(
      Array.from({ length: 12 }, (_, index) => ({
        address: `obs_${String(index)}#u0`,
        dimension: `Question ${String(index)}?`,
        about: "127.0.0.1:9 cookie: session",
        status: "uninvestigated" as const,
        raisedBy: { observationId: `obs_${String(index)}`, position: 0 },
      })) as never,
    );
    expect(detail).toContain(
      "- [obs_0#u0] Question 0? (about 127.0.0.1:9 cookie: session; uninvestigated)",
    );
    expect(detail).not.toContain("Question 10?");
    expect(detail).toContain("… and 2 more");
    expect(detail).toContain(
      "send the observation again under the same operation_id",
    );
  });
});

describe("record_observation shows the known questions once per call (encv D2)", () => {
  test("another attempt's question about the same member is shown, nothing is written, and the retry is recorded; the first worker's own questions are never in its way", async () => {
    const first = await call(
      "record_observation",
      observation(
        "obs-first",
        ["cookie: session"],
        [
          {
            question: "Is the session cookie signed?",
            about: "cookie: session",
          },
        ],
      ),
    );
    expect(first.isError ? first.text : "recorded").toBe("recorded");
    const address = `${String(first.data["observation_id"])}#u0`;

    // Its own attempt's question is never in its way.
    const own = await call(
      "record_observation",
      observation(
        "obs-own",
        ["cookie: session"],
        [
          {
            question: "Does the cookie hold a user id?",
            about: "cookie: session",
          },
        ],
      ),
    );
    expect(own.isError ? own.text : "recorded").toBe("recorded");

    const asked = observation(
      "obs-other",
      ["Cookie: session"],
      [
        {
          question: "Is the session cookie forgeable?",
          about: "cookie: session",
        },
        "Is the cart cached?",
      ],
    );
    const shown = await call("record_observation", asked, otherToken);
    expect(shown.isError).toBe(true);
    expect(shown.data["reason"]).toBe("known_questions");
    const detail = String(shown.data["detail"]);
    expect(detail).toContain(
      `- [${address}] Is the session cookie signed? (about 127.0.0.1:9 cookie: session; uninvestigated)`,
    );
    expect(detail).toContain("Does the cookie hold a user id?");
    expect(
      (
        await runtime.runPromise(
          Effect.flatMap(ObservationStore, (store) =>
            store.observationsForIntent(OTHER.intentId),
          ),
        )
      ).length,
    ).toBe(0);
    // Once per call: the same call again is recorded as sent.
    const again = await call("record_observation", asked, otherToken);
    expect(again.isError ? again.text : "recorded").toBe("recorded");
    // Per call, not per attempt (fun, R1-L8, R3): the attempt's next call about the member
    // is shown the list again.
    const next = await call(
      "record_observation",
      observation(
        "obs-other-next",
        ["cookie: session"],
        [
          {
            question: "Is the session cookie bound to the client's address?",
            about: "cookie: session",
          },
        ],
      ),
      otherToken,
    );
    expect(next.isError ? String(next.data["reason"]) : "recorded").toBe(
      "known_questions",
    );

    // A question with no about, or about a node nobody asked about, is never stopped.
    const plain = await call(
      "record_observation",
      observation(
        "obs-plain",
        ["query: q"],
        [
          "Is search rate limited?",
          { question: "Is q reflected?", about: "query: q" },
        ],
      ),
      otherToken,
    );
    expect(plain.isError ? plain.text : "recorded").toBe("recorded");
  });
});

describe("a question the call or its own intent takes on is not other work (fun, R1-M1)", () => {
  test("a worker whose intent addresses a question is never shown it, whether or not its call names it; another attempt's question on the member still is", async () => {
    const raised = await call(
      "record_observation",
      observation(
        "obs-csrf",
        ["cookie: csrf"],
        [{ question: "What does csrf encode?", about: "cookie: csrf" }],
      ),
    );
    expect(raised.isError ? raised.text : "recorded").toBe("recorded");
    const raisedBy = String(raised.data["observation_id"]);
    const address = `${raisedBy}#u0`;

    // An intent made to take that question on, and its worker.
    await runtime.runPromise(
      Effect.gen(function* () {
        const store = yield* ObservationStore;
        yield* store.addIntent(
          { callerScope: operatorScope("target-1"), targetId: "target-1" },
          {
            operationId: "op-intent-csrf",
            goalId: "goal-1",
            intentId: THIRD.intentId,
            question: "What does csrf encode?",
            anchorObservationIds: [raisedBy],
            addressesDimension: address,
          },
        );
        yield* store.seedAttempt({
          ...THIRD,
          goalId: "goal-1",
          goal: "Carts are private.",
          question: "What does csrf encode?",
          harnessInstanceId: "claude-code",
          providerId: "anthropic",
          modelId: "claude-haiku-4-5",
          modelOptions: null,
        });
      }),
    );
    const third = thirdToken;

    // Its call names the question it takes on, with a follow-up about the same member.
    const addressing = await call(
      "record_observation",
      {
        ...observation(
          "obs-csrf-decoded",
          ["cookie: csrf"],
          [
            {
              question: "Is csrf bound to the session?",
              about: "cookie: csrf",
            },
          ],
        ),
        addresses_dimensions: [address],
      },
      third,
    );
    expect(addressing.isError ? addressing.text : "recorded").toBe("recorded");
    // A later call of its own that names no address: its intent's question is still its own.
    const unnamed = await call(
      "record_observation",
      observation(
        "obs-csrf-again",
        ["cookie: csrf"],
        [{ question: "Does csrf change per login?", about: "cookie: csrf" }],
      ),
      third,
    );
    expect(unnamed.isError ? unnamed.text : "recorded").toBe("recorded");

    // Another attempt's question on the member is other work, and is shown.
    const other = observation(
      "obs-csrf-enforced",
      ["cookie: csrf"],
      [{ question: "Is csrf enforced on writes?", about: "cookie: csrf" }],
    );
    const otherShown = await call("record_observation", other, otherToken);
    expect(otherShown.data["reason"]).toBe("known_questions");
    const otherAgain = await call("record_observation", other, otherToken);
    expect(otherAgain.isError ? otherAgain.text : "recorded").toBe("recorded");
    const shown = await call(
      "record_observation",
      {
        ...observation(
          "obs-csrf-third",
          ["cookie: csrf"],
          [{ question: "Is csrf checked on writes?", about: "cookie: csrf" }],
        ),
        addresses_dimensions: [address],
      },
      third,
    );
    expect(shown.data["reason"]).toBe("known_questions");
    const detail = String(shown.data["detail"]);
    expect(detail).toContain("Is csrf enforced on writes?");
    expect(detail).not.toContain(`[${address}]`);
    expect(detail).toContain("elsewhere in this goal");
    expect(detail).toContain("Keep every dimension that asks something new.");
  });
});

describe("what a worker noticed on the way is asked for once, in its protocol (fun, R1-L4)", () => {
  test("record_observation's description and the members field say how to name a member, not the noticing ask", () => {
    const text = RECORD_OBSERVATION_DESCRIPTION.replace(/\s+/g, " ");
    expect(text).toContain("list it in that entry's members by kind and name");
    for (const needle of [
      "noticed on the way",
      "looks encoded, hashed or signed",
    ]) {
      expect(text).not.toContain(needle);
      expect(ASSET_MEMBERS_DESCRIPTION).not.toContain(needle);
    }
  });
});

describe("what the known questions leave out, and how long a showing is remembered (fun fix 1, L1: Q2-Q4)", () => {
  test("a question the call itself addresses is not shown to it, from an attempt whose intent addresses nothing (Q2)", async () => {
    // Another attempt on the first attempt's intent: an intent may answer its own questions.
    await runtime.runPromise(
      Effect.flatMap(ObservationStore, (store) =>
        store.seedAttempt({
          ...FOURTH,
          goalId: "goal-1",
          goal: "Carts are private.",
          question: `Question of ${FOURTH.intentId}.`,
          harnessInstanceId: "claude-code",
          providerId: "anthropic",
          modelId: "claude-haiku-4-5",
          modelOptions: null,
        }),
      ),
    );
    const raised = await call(
      "record_observation",
      observation(
        "obs-lang",
        ["cookie: lang"],
        [{ question: "Is lang reflected unescaped?", about: "cookie: lang" }],
      ),
    );
    expect(raised.isError ? raised.text : "recorded").toBe("recorded");
    const address = `${String(raised.data["observation_id"])}#u0`;
    const answering = await call(
      "record_observation",
      {
        ...observation(
          "obs-lang-answer",
          ["cookie: lang"],
          [{ question: "Is lang stored per account?", about: "cookie: lang" }],
        ),
        addresses_dimensions: [address],
      },
      fourthToken,
    );
    expect(answering.isError ? answering.text : "recorded").toBe("recorded");
  });

  test("an attempt's end forgets the calls it was shown a list for, so the same call is shown it again (Q3)", async () => {
    const asked = observation(
      "obs-csrf-rotated",
      ["cookie: csrf"],
      [{ question: "Is csrf rotated per request?", about: "cookie: csrf" }],
    );
    const first = await call("record_observation", asked, otherToken);
    expect(first.data["reason"]).toBe("known_questions");
    const ended = await call(
      "end_attempt",
      {
        operation_id: "end-q3",
        verdict: "negative",
        reason: "Both writes were refused 409.",
        handoff_summary: "Tried two writes: 409 both times.",
      },
      otherToken,
    );
    expect(ended.isError ? ended.text : "ended").toBe("ended");
    const again = await call("record_observation", asked, otherToken);
    expect(again.data["reason"]).toBe("known_questions");
  });

  test("past the cap, the attempt shown a list longest ago is forgotten; a newer showing keeps an attempt (Q4)", () => {
    const memory = shownCallsMemory();
    memory.remember("a-0", "op");
    memory.remember("a-1", "op");
    for (let index = 2; index < SHOWN_QUESTIONS_ATTEMPTS; index += 1)
      memory.remember(`a-${String(index)}`, "op");
    // Shown again: now the newest.
    memory.remember("a-0", "op-2");
    expect([memory.has("a-0", "op"), memory.has("a-1", "op")].join()).toBe(
      "true,true",
    );
    memory.remember("a-new", "op");
    expect(
      [
        memory.has("a-0", "op"),
        memory.has("a-1", "op"),
        memory.has("a-new", "op"),
      ].join(),
    ).toBe("true,false,true");
    memory.forget("a-new");
    expect(memory.has("a-new", "op")).toBe(false);
  });
});
