/**
 * Typed inconclusive reasons (findings loop F1): the contract, and the two tools that hold a
 * worker to it, over real HTTP against a real SQLite file.
 *
 * An inconclusive result names why from a closed list — `record_observation`'s outcome and
 * `end_attempt`'s verdict — and no other result carries a reason. What this file pins:
 *
 * - the contract: the list, the wire field both ways, absent and null read as one, and the
 *   pairing rule as one function for both tools;
 * - each tool's two refusals — a reason missing, a reason misplaced — as sentences the worker
 *   can act on, with nothing written;
 * - the retry under the same operation id succeeding, and an exact retry of an accepted call
 *   being answered again.
 *
 * The harness follows `mcp/endAttemptSignal.test.ts`.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  EndAttemptInput,
  EndAttemptInputWire,
  GivenInconclusiveReason,
  INCONCLUSIVE_REASONS,
  INCONCLUSIVE_REASON_LABELS,
  INCONCLUSIVE_REASON_MEANINGS,
  InconclusiveReason,
  Observation,
  RETIRED_INCONCLUSIVE_REASONS,
  RecordObservationInput,
  RecordObservationInputWire,
  inconclusiveReasonLines,
  inconclusiveReasonProblem,
  intentInconclusiveReason,
  withInconclusiveReason,
} from "@bit/contracts";
import {
  Context,
  Effect,
  Layer,
  ManagedRuntime,
  Redacted,
  Schema,
} from "effect";
import { Tool } from "effect/ai";

import { ControlPlaneEndpoint } from "../http/controlPlane";
import { multiCaseInput, multiCaseWireArgs } from "../persistence/fixtures";
import {
  ObservationStore,
  attemptEndReasonRefusal,
  observationReasonRefusal,
} from "../persistence/store";
import { TargetStores } from "../persistence/targetStores";
import { AttemptEnds } from "../run/steering";
import { McpCredentials, type IssuedCredential } from "./credentials";
import { graphObservationWire } from "./goalTools";
import { observationWire, readGoalObservation } from "./plannerTools";
import { McpCallCounter } from "./server";
import {
  END_ATTEMPT_DESCRIPTION,
  EndAttempt,
  RECORD_OBSERVATION_DESCRIPTION,
  RecordObservation,
} from "./tools";

/* ── The contract ─────────────────────────────────────────────────────────── */

const REASONS = [
  "rate_limited",
  "missing_account",
  "precondition_unreachable",
  "tooling_failure",
  "out_of_time",
  // Since the triager can produce it (findings loop F4).
  "triage_dismissed",
  // What a constraint forbids (surface tree ST3b-2).
  "constraint_prohibited",
  "other",
] as const;
/**
 * Given before F6c by a worker whose report could not be reviewed; nothing gives it now —
 * that worker is parked and woken with the operator's decision. A stored row still has it.
 */
const RETIRED = "report_with_operator";

describe("the inconclusive reasons (contract)", () => {
  test("the list is the eight reasons a worker may give, in order; the retired one decodes for a stored row and no tool takes it (F6c); nothing else decodes", () => {
    expect(INCONCLUSIVE_REASONS).toEqual([...REASONS]);
    expect(RETIRED_INCONCLUSIVE_REASONS).toEqual([RETIRED]);
    const decode = Schema.decodeUnknownResult(InconclusiveReason);
    const given = Schema.decodeUnknownResult(GivenInconclusiveReason);
    for (const reason of REASONS) {
      expect(decode(reason)._tag).toBe("Success");
      expect(given(reason)._tag).toBe("Success");
    }
    expect(decode(RETIRED)._tag).toBe("Success");
    expect(given(RETIRED)._tag).toBe("Failure");
    for (const other of ["triage-dismissed", "rate-limited", "", "null", 7])
      expect(decode(other)._tag).toBe("Failure");
  });

  test("each reason has a meaning and a label, and prints as one line", () => {
    expect(Object.keys(INCONCLUSIVE_REASON_MEANINGS).sort()).toEqual(
      [...REASONS, RETIRED].sort(),
    );
    expect(INCONCLUSIVE_REASON_LABELS).toEqual({
      rate_limited: "Rate-limited",
      missing_account: "Missing account",
      precondition_unreachable: "Precondition unreachable",
      tooling_failure: "Tooling failure",
      out_of_time: "Out of time",
      triage_dismissed: "Triage dismissed",
      constraint_prohibited: "Constraint prohibited",
      report_with_operator: "Report with the operator",
      other: "Other",
    });
    expect(inconclusiveReasonLines()).toEqual([
      "  rate_limited — the target throttled or blocked the requests before the test could decide",
      "  missing_account — the test needs an account, role or credential this attempt does not have",
      "  precondition_unreachable — the state the test needs could not be set up or reached",
      "  tooling_failure — a tool, proxy or the environment failed; nothing was learned about the target",
      "  out_of_time — the attempt ended before the test could finish",
      "  triage_dismissed — the triager dismissed this claim as a positive three times: the stored requests do not show it",
      "  constraint_prohibited — an approved constraint forbids what the test needs",
      "  other — none of the above; the free text must say what",
    ]);
  });

  test("the pairing rule: required with inconclusive, refused with anything else", () => {
    expect(inconclusiveReasonProblem("inconclusive", "other")).toBeUndefined();
    expect(inconclusiveReasonProblem("inconclusive", undefined)).toBe(
      "missing",
    );
    expect(inconclusiveReasonProblem("inconclusive", null)).toBe("missing");
    for (const result of ["positive", "negative", null, undefined]) {
      expect(inconclusiveReasonProblem(result, undefined)).toBeUndefined();
      expect(inconclusiveReasonProblem(result, null)).toBeUndefined();
      expect(inconclusiveReasonProblem(result, "rate_limited")).toBe(
        "misplaced",
      );
    }
  });

  test("a result word carries its reason after it, and reads as before without one", () => {
    expect(withInconclusiveReason("inconclusive", "rate_limited")).toBe(
      "inconclusive (rate-limited)",
    );
    expect(withInconclusiveReason("Inconclusive", "missing_account")).toBe(
      "Inconclusive (missing account)",
    );
    expect(withInconclusiveReason("inconclusive", undefined)).toBe(
      "inconclusive",
    );
    expect(withInconclusiveReason("inconclusive", null)).toBe("inconclusive");
    expect(withInconclusiveReason("positive", undefined)).toBe("positive");
  });

  test("an intent's reason is its latest run's newest inconclusive end, and only when it is completed inconclusive", () => {
    const ends = [
      // An earlier run's end is not read.
      {
        chainRun: 1,
        endAt: 90,
        verdict: "inconclusive",
        inconclusiveReason: "rate_limited" as const,
      },
      {
        chainRun: 2,
        endAt: 10,
        verdict: "inconclusive",
        inconclusiveReason: "missing_account" as const,
      },
      {
        chainRun: 2,
        endAt: 20,
        verdict: "inconclusive",
        inconclusiveReason: "out_of_time" as const,
      },
      // A later negative end, an end without a reason and an unended attempt name none.
      { chainRun: 2, endAt: 30, verdict: "negative", inconclusiveReason: null },
      {
        chainRun: 2,
        endAt: 40,
        verdict: "inconclusive",
        inconclusiveReason: null,
      },
      { chainRun: 2, endAt: null, verdict: null, inconclusiveReason: null },
    ];
    expect(intentInconclusiveReason("completed_inconclusive", ends)).toBe(
      "out_of_time",
    );
    for (const status of ["completed_negative", "completed_positive", "open"])
      expect(intentInconclusiveReason(status, ends)).toBeUndefined();
    // Its latest run named none: the earlier run's reason is not borrowed.
    expect(
      intentInconclusiveReason("completed_inconclusive", [
        ends[0]!,
        {
          chainRun: 2,
          endAt: 5,
          verdict: "negative",
          inconclusiveReason: null,
        },
      ]),
    ).toBeUndefined();
    expect(
      intentInconclusiveReason("completed_inconclusive", []),
    ).toBeUndefined();
  });
});

describe("the wire field, both ways (contract)", () => {
  const observationArgs = (overrides: Record<string, unknown>) =>
    multiCaseWireArgs({ outcome: "inconclusive", ...overrides });

  test("record_observation: inconclusive_reason decodes to inconclusiveReason and encodes back", () => {
    const decoded = Schema.decodeUnknownSync(RecordObservationInputWire)(
      observationArgs({ inconclusive_reason: "rate_limited" }),
    );
    expect(decoded.inconclusiveReason).toBe("rate_limited");
    const encoded = Schema.encodeSync(RecordObservationInputWire)(
      decoded,
    ) as Record<string, unknown>;
    expect(encoded["inconclusive_reason"]).toBe("rate_limited");
    expect("inconclusiveReason" in encoded).toBe(false);
    // The domain schema reads the camelCase key.
    expect(
      Schema.decodeUnknownSync(RecordObservationInput)(
        multiCaseInput({ outcome: "inconclusive" }),
      ).inconclusiveReason,
    ).toBe("other");
  });

  test('record_observation: absent, null and the word "null" are one representation, and a value off the list is refused by name', () => {
    for (const args of [
      observationArgs({}),
      observationArgs({ inconclusive_reason: null }),
      // What a z.ai model sends for an empty field (F1 review 1, L2).
      observationArgs({ inconclusive_reason: "null" }),
      observationArgs({ inconclusive_reason: " NULL\n" }),
    ]) {
      const decoded = Schema.decodeUnknownSync(RecordObservationInputWire)(
        args,
      );
      expect("inconclusiveReason" in decoded).toBe(false);
    }
    const refused = Schema.decodeUnknownResult(RecordObservationInputWire)(
      observationArgs({ inconclusive_reason: "timeout" }),
    );
    expect(refused._tag).toBe("Failure");
    if (refused._tag !== "Failure") return;
    const message = String(refused.failure);
    expect(message).toContain("inconclusive_reason");
    for (const reason of REASONS) expect(message).toContain(`"${reason}"`);
  });

  test("the schema does not hold the pairing itself: the write does, with a sentence", () => {
    // A missing or misplaced reason decodes; `store.recordObservation` refuses it.
    expect(
      Schema.decodeUnknownResult(RecordObservationInputWire)(
        observationArgs({}),
      )._tag,
    ).toBe("Success");
    expect(
      Schema.decodeUnknownResult(RecordObservationInputWire)(
        multiCaseWireArgs({ inconclusive_reason: "other" }),
      )._tag,
    ).toBe("Success");
  });

  test("end_attempt: the same field, the same tolerance", () => {
    const base = {
      operation_id: "end-1",
      verdict: "inconclusive",
      reason: "Throttled.",
      handoff_summary: "Tried POST /redeem.",
    };
    const decoded = Schema.decodeUnknownSync(EndAttemptInputWire)({
      ...base,
      inconclusive_reason: "missing_account",
    });
    expect(decoded.inconclusiveReason).toBe("missing_account");
    expect(
      (
        Schema.encodeSync(EndAttemptInputWire)(decoded) as Record<
          string,
          unknown
        >
      )["inconclusive_reason"],
    ).toBe("missing_account");
    for (const args of [
      base,
      { ...base, inconclusive_reason: null },
      { ...base, inconclusive_reason: "null" },
      { ...base, inconclusive_reason: " Null " },
    ])
      expect(
        "inconclusiveReason" in
          Schema.decodeUnknownSync(EndAttemptInputWire)(args),
      ).toBe(false);
    expect(
      Schema.decodeUnknownResult(EndAttemptInputWire)({
        ...base,
        inconclusive_reason: "gave_up",
      })._tag,
    ).toBe("Failure");
    expect(
      Schema.decodeUnknownSync(EndAttemptInput)({
        operationId: "end-1",
        verdict: "inconclusive",
        inconclusiveReason: "out_of_time",
        reason: "r",
      }).inconclusiveReason,
    ).toBe("out_of_time");
  });

  test("a stored observation carries the reason only when it has one", () => {
    const stored = {
      _tag: "caseBased",
      observationId: "obs_000001_a",
      sequence: 1,
      testedClaim: "c",
      outcome: "inconclusive",
      resultLine: null,
      interpretation: "i",
      limitations: [],
      untestedDimensions: [],
      provenance: {
        targetId: "t",
        intentId: "i",
        attemptId: "a",
        harnessSessionId: "s",
        workerId: "w",
        recordedAt: 1,
      },
      setup: "s",
      cases: multiCaseInput().cases,
    };
    const without = Schema.decodeUnknownSync(Observation)(stored);
    expect("inconclusiveReason" in without).toBe(false);
    const withReason = Schema.decodeUnknownSync(Observation)({
      ...stored,
      inconclusiveReason: "tooling_failure",
    });
    expect(withReason.inconclusiveReason).toBe("tooling_failure");
    expect(
      (Schema.encodeSync(Observation)(withReason) as Record<string, unknown>)[
        "inconclusiveReason"
      ],
    ).toBe("tooling_failure");
  });
});

describe("what the two tools advertise", () => {
  const property = (tool: Tool.Any): Record<string, unknown> => {
    const schema = Tool.getJsonSchema(tool) as {
      properties: Record<string, Record<string, unknown>>;
      required?: string[];
    };
    expect(schema.required ?? []).not.toContain("inconclusive_reason");
    return schema.properties["inconclusive_reason"] ?? {};
  };

  test('inconclusive_reason is optional, takes the six values or null — never the word "null" — and is described', () => {
    for (const tool of [RecordObservation, EndAttempt]) {
      const advertised = property(tool);
      expect(String(advertised["description"])).toContain(
        "Required when it is inconclusive",
      );
      const options = advertised["anyOf"] as Array<Record<string, unknown>>;
      expect(options.map((option) => option["type"])).toEqual([
        "string",
        "null",
      ]);
      // The list, as Effect exports a check's `enum` (`optionalNoneWord`).
      expect(options[0]?.["allOf"]).toEqual([{ enum: [...REASONS] }]);
      expect(JSON.stringify(advertised)).not.toContain('"null"]');
    }
  });

  test("each description explains every reason on one line, and when to leave the field out", () => {
    for (const description of [
      RECORD_OBSERVATION_DESCRIPTION,
      END_ATTEMPT_DESCRIPTION,
    ]) {
      const lines = description.split("\n");
      for (const line of inconclusiveReasonLines())
        expect(lines.filter((each) => each === line)).toHaveLength(1);
      expect(description).toContain("inconclusive_reason");
      expect(description).toContain("Leave");
    }
  });
});

describe("the refusals, as sentences", () => {
  test("a missing reason names the field and lists every value; a misplaced one says to remove it", () => {
    for (const missing of [
      observationReasonRefusal("missing", "inconclusive"),
      attemptEndReasonRefusal("missing", "inconclusive"),
    ]) {
      expect(missing).toContain("inconclusive_reason is missing");
      for (const reason of REASONS) expect(missing).toContain(reason);
      expect(missing).toContain("Nothing was recorded");
      expect(missing).toContain("under the same operation_id");
    }
    for (const misplaced of [
      observationReasonRefusal("misplaced", "positive"),
      attemptEndReasonRefusal("misplaced", "negative"),
      attemptEndReasonRefusal("misplaced", null),
    ]) {
      expect(misplaced).toContain("Remove inconclusive_reason");
      expect(misplaced).toContain("Nothing was recorded");
    }
    expect(attemptEndReasonRefusal("misplaced", null)).toContain(
      "given with no verdict",
    );
  });

  test("record_observation's refusals never tell the worker to end its attempt", () => {
    for (const refusal of [
      observationReasonRefusal("missing", "inconclusive"),
      observationReasonRefusal("misplaced", "positive"),
      observationReasonRefusal("misplaced", "negative"),
    ]) {
      expect(refusal).not.toContain("end_attempt");
      expect(refusal.toLowerCase()).not.toContain("end your attempt");
      expect(refusal.toLowerCase()).not.toContain("end the attempt");
      expect(refusal.toLowerCase()).not.toContain("stop");
    }
    // end_attempt's own say the attempt has NOT ended, and to send the same call again.
    for (const refusal of [
      attemptEndReasonRefusal("missing", "inconclusive"),
      attemptEndReasonRefusal("misplaced", "positive"),
    ]) {
      expect(refusal).toContain("your attempt has not ended");
      expect(refusal).toContain("send the same end_attempt call again");
    }
  });
});

/* ── The two tools, over HTTP ─────────────────────────────────────────────── */

const directory = mkdtempSync(join(tmpdir(), "bit-inconclusive-reason-"));
const databaseFile = join(directory, "hunt.sqlite");

const BINDING = {
  _tag: "attempt",
  targetId: "target-1",
  intentId: "intent-1",
  attemptId: "attempt-1",
  harnessSessionId: "ses_test",
  workerId: "worker-1",
} as const;

class TestCredential extends Context.Service<
  TestCredential,
  IssuedCredential
>()("test/InconclusiveReasonCredential") {
  static readonly layer = Layer.effect(
    TestCredential,
    Effect.flatMap(McpCredentials, (credentials) =>
      credentials.issue({ ...BINDING, attemptFence: 0 }),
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

beforeAll(async () => {
  await runtime.runPromise(
    Effect.gen(function* () {
      const store = yield* ObservationStore;
      yield* store.seedAttempt({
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
      url = endpoint.mcpUrl;
      token = Redacted.value((yield* TestCredential).token);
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
  name:
    | "record_observation"
    | "end_attempt"
    | "read_attempt"
    | "list_attempts"
    | "list_assets",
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

/** What the database holds, read through the store as every reader does. */
const stored = () =>
  runtime.runPromise(
    Effect.gen(function* () {
      const store = yield* ObservationStore;
      return {
        observations: yield* store.observationsForIntent(BINDING.intentId),
        attempt: yield* store.loadAttempt(BINDING.attemptId, BINDING.targetId),
      };
    }),
  );

describe("record_observation holds an inconclusive outcome to its reason (F1)", () => {
  const inconclusive = (overrides: Record<string, unknown> = {}) =>
    multiCaseWireArgs({
      operation_id: "obs-inconclusive",
      outcome: "inconclusive",
      ...overrides,
    });

  test("inconclusive without a reason is refused by name with every value, and nothing is written", async () => {
    for (const args of [
      inconclusive(),
      inconclusive({ inconclusive_reason: null }),
      // The word "null" is no reason either: the same sentence, not a decoder refusal (L2).
      inconclusive({ inconclusive_reason: "null" }),
    ]) {
      const refused = await call("record_observation", args);
      expect(refused.isError).toBe(true);
      expect(refused.data["reason"]).toBe("invalid");
      const detail = String(refused.data["detail"]);
      expect(detail).toBe(observationReasonRefusal("missing", "inconclusive"));
      expect(detail).toContain("inconclusive_reason is missing");
      for (const reason of REASONS) expect(detail).toContain(reason);
    }
    expect((await stored()).observations).toHaveLength(0);
  });

  test("the retry under the same operation id, with the reason, is recorded; an exact retry is answered again", async () => {
    const recorded = await call(
      "record_observation",
      inconclusive({ inconclusive_reason: "rate_limited" }),
    );
    expect(recorded.isError).toBe(false);
    expect(recorded.data["replayed"]).toBe(false);
    const again = await call(
      "record_observation",
      inconclusive({ inconclusive_reason: "rate_limited" }),
    );
    expect(again.isError).toBe(false);
    expect(again.data["replayed"]).toBe(true);
    expect(again.data["observation_id"]).toBe(recorded.data["observation_id"]);
    expect(again.data["sequence"]).toBe(recorded.data["sequence"]);
    const { observations } = await stored();
    expect(observations).toHaveLength(1);
    expect(observations[0]?.outcome).toBe("inconclusive");
    expect(observations[0]?.inconclusiveReason).toBe("rate_limited");
    // The same id with another reason is other input: a conflict, and the record stands.
    const other = await call(
      "record_observation",
      inconclusive({ inconclusive_reason: "other" }),
    );
    expect(other.isError).toBe(true);
    expect(other.data["reason"]).toBe("conflict");
    expect((await stored()).observations[0]?.inconclusiveReason).toBe(
      "rate_limited",
    );
  });

  test("a reason on a positive or negative outcome is refused, saying to remove it; the retry without it is recorded", async () => {
    for (const outcome of ["positive", "negative"] as const) {
      const operation_id = `obs-${outcome}`;
      const refused = await call(
        "record_observation",
        multiCaseWireArgs({
          operation_id,
          outcome,
          inconclusive_reason: "tooling_failure",
        }),
      );
      expect(refused.isError).toBe(true);
      expect(refused.data["reason"]).toBe("invalid");
      expect(String(refused.data["detail"])).toBe(
        observationReasonRefusal("misplaced", outcome),
      );
      expect(String(refused.data["detail"])).toContain(
        `given with a ${outcome} outcome`,
      );
      const retried = await call(
        "record_observation",
        multiCaseWireArgs({ operation_id, outcome }),
      );
      expect(retried.isError).toBe(false);
      expect(retried.data["replayed"]).toBe(false);
      // Null is the same as leaving it out: the same call, answered again.
      const withNull = await call(
        "record_observation",
        multiCaseWireArgs({ operation_id, outcome, inconclusive_reason: null }),
      );
      expect(withNull.isError).toBe(false);
      expect(withNull.data["replayed"]).toBe(true);
      // And so is the word "null", which a z.ai model sends for an empty field (L2).
      const withWord = await call(
        "record_observation",
        multiCaseWireArgs({
          operation_id,
          outcome,
          inconclusive_reason: "null",
        }),
      );
      expect(withWord.isError).toBe(false);
      expect(withWord.data["replayed"]).toBe(true);
    }
    const { observations } = await stored();
    expect(
      observations.map((observation) => [
        observation.outcome,
        observation.inconclusiveReason,
      ]),
    ).toEqual([
      ["inconclusive", "rate_limited"],
      ["positive", undefined],
      ["negative", undefined],
    ]);
  });

  test("a value off the list is refused by the decoder, naming the field and the values", async () => {
    const refused = await call(
      "record_observation",
      inconclusive({
        operation_id: "obs-bad-value",
        inconclusive_reason: "timeout",
      }),
    );
    expect(refused.isError).toBe(true);
    expect(refused.text).toContain("inconclusive_reason");
    for (const reason of REASONS) expect(refused.text).toContain(reason);
    expect((await stored()).observations).toHaveLength(3);
  });
});

describe("end_attempt holds an inconclusive verdict to its reason (F1)", () => {
  const end = (overrides: Record<string, unknown> = {}) => ({
    operation_id: "end-1",
    verdict: "inconclusive",
    reason: "The target answered 429 from the third request on.",
    handoff_summary: "Tried POST /redeem three times; throttled after two.",
    ...overrides,
  });

  test("inconclusive without a reason is refused by name with every value, and the attempt has not ended", async () => {
    for (const args of [
      end(),
      end({ inconclusive_reason: null }),
      end({ inconclusive_reason: "null" }),
    ]) {
      const refused = await call("end_attempt", args);
      expect(refused.isError).toBe(true);
      expect(refused.data["reason"]).toBe("invalid");
      const detail = String(refused.data["detail"]);
      expect(detail).toBe(attemptEndReasonRefusal("missing", "inconclusive"));
      for (const reason of REASONS) expect(detail).toContain(reason);
    }
    expect((await stored()).attempt?.end_at).toBeNull();
  });

  test("a reason on a positive or negative verdict is refused, saying to remove it, and the attempt has not ended", async () => {
    for (const verdict of ["negative", "positive"] as const) {
      const refused = await call(
        "end_attempt",
        end({ verdict, inconclusive_reason: "out_of_time" }),
      );
      expect(refused.isError).toBe(true);
      expect(refused.data["reason"]).toBe("invalid");
      expect(String(refused.data["detail"])).toBe(
        attemptEndReasonRefusal("misplaced", verdict),
      );
    }
    const { attempt } = await stored();
    expect(attempt?.end_at).toBeNull();
    expect(attempt?.end_inconclusive_reason).toBeNull();
  });

  test("the retry under the same operation id, with the reason, ends the attempt; an exact retry is answered again", async () => {
    const ended = await call(
      "end_attempt",
      end({ inconclusive_reason: "rate_limited" }),
    );
    expect(ended.isError).toBe(false);
    expect(ended.data["replayed"]).toBe(false);
    expect(ended.data["verdict"]).toBe("inconclusive");
    const again = await call(
      "end_attempt",
      end({ inconclusive_reason: "rate_limited" }),
    );
    expect(again.isError).toBe(false);
    expect(again.data["replayed"]).toBe(true);
    expect(again.data["ended_at"]).toBe(ended.data["ended_at"]);
    expect(again.data["verdict"]).toBe("inconclusive");
    const { attempt } = await stored();
    expect(attempt?.end_verdict).toBe("inconclusive");
    expect(attempt?.end_inconclusive_reason).toBe("rate_limited");
    // The same id with another reason is other input: a conflict, and the end stands.
    const other = await call(
      "end_attempt",
      end({ inconclusive_reason: "out_of_time" }),
    );
    expect(other.isError).toBe(true);
    expect(other.data["reason"]).toBe("conflict");
    expect((await stored()).attempt?.end_inconclusive_reason).toBe(
      "rate_limited",
    );
  });
});

/* ── The read tools ───────────────────────────────────────────────────────── */

/** A read tool of the worker endpoint, answered as {@link call} answers the two writes. */
const read = (
  name: "read_attempt" | "list_attempts" | "list_assets",
  args: Record<string, unknown> = {},
): Promise<Answer> => call(name, args);

describe("every read of an observation or an attempt's end returns the reason (F1)", () => {
  test("read_attempt: on the inconclusive observation, on ended_by_worker, and nowhere else", async () => {
    const answer = await read("read_attempt", {
      attempt_id: BINDING.attemptId,
    });
    expect(answer.isError).toBe(false);
    const attempt = answer.data["attempt"] as Record<string, unknown>;
    expect(attempt["result"]).toBe("inconclusive");
    expect(attempt["ended_by_worker"]).toMatchObject({
      verdict: "inconclusive",
      inconclusive_reason: "rate_limited",
    });
    const observations = answer.data["observations"] as Array<
      Record<string, unknown>
    >;
    expect(
      observations.map((each) => [
        each["outcome"],
        each["inconclusive_reason"],
        "inconclusive_reason" in each,
      ]),
    ).toEqual([
      ["inconclusive", "rate_limited", true],
      ["positive", undefined, false],
      ["negative", undefined, false],
    ]);
  });

  test("list_attempts: on the attempt its worker ended Inconclusive", async () => {
    const answer = await read("list_attempts");
    expect(answer.isError).toBe(false);
    const attempts = answer.data["attempts"] as Array<Record<string, unknown>>;
    expect(attempts).toHaveLength(1);
    expect(attempts[0]?.["ended_by_worker"]).toMatchObject({
      verdict: "inconclusive",
      inconclusive_reason: "rate_limited",
    });
  });

  test("list_assets: tested_by names why an inconclusive observation is inconclusive", async () => {
    const answer = await read("list_assets");
    expect(answer.isError).toBe(false);
    const assets = answer.data["assets"] as Array<Record<string, unknown>>;
    const tested = assets.flatMap(
      (asset) => asset["tested_by"] as Array<Record<string, unknown>>,
    );
    // Newest first: negative, positive, then the inconclusive one with its reason.
    expect(
      tested.map((each) => [
        each["outcome"],
        each["inconclusive_reason"],
        "inconclusive_reason" in each,
      ]),
    ).toEqual([
      ["negative", undefined, false],
      ["positive", undefined, false],
      ["inconclusive", "rate_limited", true],
    ]);
  });

  test("list_observations, read_observation and read_graph — the planner's and the goal agent's — carry it too", async () => {
    const { observations } = await stored();
    const unsure = observations[0]!;
    const sure = observations[1]!;
    // list_observations: one mapping for the planner stages and the goal agent.
    expect(observationWire(unsure).inconclusive_reason).toBe("rate_limited");
    expect("inconclusive_reason" in observationWire(sure)).toBe(false);
    // read_graph's digest.
    expect(graphObservationWire(unsure).inconclusive_reason).toBe(
      "rate_limited",
    );
    expect("inconclusive_reason" in graphObservationWire(sure)).toBe(false);
    // read_observation: the field, and the record's own outcome line.
    const one = await runtime.runPromise(
      Effect.flatMap(ObservationStore, (store) =>
        readGoalObservation(store, "goal-1", unsure.observationId),
      ),
    );
    expect(one?.outcome).toBe("inconclusive");
    expect(one?.inconclusive_reason).toBe("rate_limited");
    expect(one?.record.split("\n")).toContain(
      "- outcome: inconclusive (rate-limited) — relative to the tested claim only",
    );
    const other = await runtime.runPromise(
      Effect.flatMap(ObservationStore, (store) =>
        readGoalObservation(store, "goal-1", sure.observationId),
      ),
    );
    expect(other !== undefined && "inconclusive_reason" in other).toBe(false);
    expect(other?.record.split("\n")).toContain(
      "- outcome: positive — relative to the tested claim only",
    );
  });
});
