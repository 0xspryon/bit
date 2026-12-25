/**
 * The planner's brief by intent kind (findings loop F5), against a real SQLite file: one
 * goal holding every kind, in every state this slice can produce, rendered text for text
 * against `goalBriefingKinds.golden.txt`.
 *
 * | Kind | What the brief says of it |
 * | --- | --- |
 * | exploration | one line per observation as before, ending `→ <finding intent>` once one built on its intent |
 * | finding | one line per intent: confirmed, not confirmed (markers absent, **with how many workers reached it**), inconclusive with its reason, open, triage pending, withdrawn |
 * | fact check | one line per intent: confirmed, checked: not confirmed, open |
 * | verification | no line of its own (it is carried on its finding's, which arrives with F6) |
 *
 * And the rule that keeps the worker count honest: **supersession is the exploration
 * lines' alone**. Two workers who re-ran one finding intent's markers recorded the same
 * claim on the same asset twice; neither line is hidden behind the other.
 *
 * Statuses are set on the rows directly where reaching them needs a chain to run: what is
 * under test is what the brief says of a state, and `intentKinds.test.ts` holds how a
 * state is reached.
 */
import { Database } from "bun:sqlite";
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { MarkerResult } from "@bit/contracts";
import { Effect } from "effect";

import {
  acceptedReportFor,
  multiCaseInput,
  openStartedGoal,
} from "../persistence/fixtures";
import {
  ObservationStore,
  operatorScope,
  type AttemptCaller,
} from "../persistence/store";
import { TRIAGE_HOLD_KIND } from "../persistence/triageStore";
import { buildGoalBriefing } from "./goalBriefing";

const directory = mkdtempSync(join(tmpdir(), "bit-goal-briefing-kinds-"));
const databaseFile = join(directory, "hunt.sqlite");

const TARGET = "target-1";
const GOAL = "goal-1";
const HOST = { callerScope: operatorScope(TARGET), targetId: TARGET };

type Store = ObservationStore["Service"];

const WORKER = JSON.stringify({
  definitionId: "worker",
  pill: { harness: null, model: null, thinking: null },
  from: "default",
  stage: null,
});

const INVOICE = {
  url: "http://shop.test:8080/api/v2/invoices/7",
  method: "GET",
  relation: "tested",
} as const;

/** One worker's attempt on an intent, as chain worker `index` of its first run. */
const attempt = (store: Store, intentId: string, index: number) => {
  const attemptId = `att-${intentId}-${String(index + 1)}`;
  const caller: AttemptCaller = {
    _tag: "attempt",
    callerScope: `${TARGET}/${attemptId}`,
    targetId: TARGET,
    intentId,
    attemptId,
    harnessSessionId: `ses_${attemptId}`,
    workerId: `worker-${String(index + 1)}`,
    attemptFence: 0,
  };
  return Effect.as(
    store.seedAttempt({
      targetId: TARGET,
      goalId: GOAL,
      goal: "(the goal's own)",
      intentId,
      question: "(the intent's own)",
      attemptId,
      workerId: caller.workerId,
      harnessInstanceId: "claude-code",
      providerId: "anthropic",
      modelId: "claude-haiku-4-5",
      modelOptions: null,
      harnessSessionId: caller.harnessSessionId,
      chain: { run: 1, index, worker: WORKER, resumedFrom: null },
    }),
    caller,
  );
};

let observation = 0;
const observe = (
  store: Store,
  caller: AttemptCaller,
  outcome: "positive" | "negative" | "inconclusive",
  claim: string,
  result: string,
  /** A stored request a non-positive observation cites: what markers absent rests on. */
  cite?: string,
) =>
  Effect.map(
    store.recordObservation(
      caller,
      multiCaseInput({
        operationId: `op-obs-${String((observation += 1))}`,
        outcome,
        testedClaim: claim,
        resultLine: result,
        assets: [INVOICE],
        ...(outcome === "inconclusive"
          ? { inconclusiveReason: "rate_limited" as const }
          : {}),
        ...(outcome === "positive" || cite !== undefined
          ? {
              requests: [
                {
                  caidoId: cite ?? "5012",
                  kind: "sent" as const,
                  identifies: "fixed",
                },
              ],
            }
          : {}),
      }),
    ),
    (recorded) => recorded.observationId,
  );

let intents = 0;
const intent = (
  store: Store,
  intentId: string,
  question: string,
  kind?: {
    readonly kind: "finding" | "fact_check" | "verification";
    readonly linked?: readonly string[];
    readonly statement?: string;
  },
) =>
  store.addIntent(HOST, {
    operationId: `op-intent-${String((intents += 1))}`,
    goalId: GOAL,
    intentId,
    question,
    anchorObservationIds: [],
    addressesDimension: null,
    ...(kind === undefined ? {} : { kind: kind.kind }),
    ...(kind?.kind === "finding"
      ? {
          markers: [
            { kind: "present", text: "the body holds account B's invoice" },
            { kind: "absent", text: "the response is 403 or 404" },
            { kind: "negative_control", text: "alice reads her own invoice" },
          ],
          linkedIntentIds: kind.linked ?? [],
        }
      : {}),
    ...(kind?.statement === undefined ? {} : { statement: kind.statement }),
  });

const END = {
  reason: "Why, naming what it rests on.",
  handoffSummary: "What was tried and what to try next.",
};

const ABSENT: MarkerResult[] = [
  { marker: "P1", result: "not_observed", note: "request 5012" },
  { marker: "A1", result: "observed", note: "request 5012" },
  { marker: "N1", result: "observed", note: "request 5010" },
];

/** Sets an intent's status on its row: see this file's header. */
const settle = (intentId: string, status: string) => {
  const database = new Database(databaseFile);
  try {
    database
      .query(
        "UPDATE intents SET status = ?, completed_at = 1, claimed_by_attempt_id = NULL, chain_run = 1 WHERE id = ?",
      )
      .run(status, intentId);
  } finally {
    database.close();
  }
};

/**
 * Two findings of the confirmed finding intent: F-1, which its accepted report stored
 * (findings loop F6b-1) with that report written from revision 1, qualified since (revision
 * 2), so its report is behind; and F-2, a second settling's, which the operator withdrew.
 */
const storeFindings = (confirmedBy: string) => {
  const database = new Database(databaseFile);
  try {
    database.run(`UPDATE findings SET revision = 2 WHERE id = 'F-1'`);
    database.run(
      `INSERT INTO findings (id, number, target_id, source_goal_id, source_intent_id,
         source_settled_at, revision, created_at, withdrawn_at, withdraw_reason)
       VALUES ('F-2', 2, ?1, ?2, 'int-f-confirmed', 2, 1, 2, 3,
               'Known issue, already reported as #4502.')`,
      [TARGET, GOAL],
    );
    database.run(
      `INSERT INTO finding_revisions (finding_id, revision, claim, impact, limitations,
         observation_ids, evidence_ids, author, round_id, harness_session_id,
         what_changed, created_at)
       VALUES ('F-1', 2, 'The X-Account header overrides the token on /reports/summary.',
               NULL, 'Only for accounts in the same organisation.', ?1, '[]', 'planner',
               'rnd-1', NULL, 'Limited to one organisation.', 2),
              ('F-2', 1, 'The X-Account header overrides the token on /reports/summary.',
               NULL, NULL, ?1, '[]', 'bit', NULL, NULL, 'Confirmed.', 2)`,
      [JSON.stringify([confirmedBy])],
    );
  } finally {
    database.close();
  }
};

/**
 * Gives the fixture's intents one creation time each, in the order they were made: within
 * one millisecond the store orders intents by id, so without this the brief's order would
 * depend on how fast the fixture ran.
 */
const order = (intentIds: readonly string[]) => {
  const database = new Database(databaseFile);
  try {
    const update = database.query(
      "UPDATE intents SET created_at = ? WHERE id = ?",
    );
    intentIds.forEach((intentId, index) => update.run(index + 1, intentId));
  } finally {
    database.close();
  }
};

const CREATED = [
  "int-list",
  "int-export",
  "int-paging",
  "int-f-open",
  "int-f-absent",
  "int-f-inconclusive",
  "int-f-confirmed",
  "int-f-pending",
  "int-f-withdrawn",
  "int-c-open",
  "int-c-confirmed",
  "int-c-not",
  "int-v",
];

/** The fixture goal: every kind, every state. Built once; the tests read it. */
const fixture = (store: Store) =>
  Effect.gen(function* () {
    yield* openStartedGoal(store, HOST, {
      operationId: "open-goal-1",
      goalId: GOAL,
      title: "Each customer account only ever sees its own records.",
    });

    // Exploration: a lead two finding intents build on, and one nothing took up. The
    // same claim recorded twice under one of them: the later line supersedes the earlier.
    yield* intent(store, "int-list", "Does the invoice list honour ?account=?");
    const list = yield* attempt(store, "int-list", 0);
    const listFirst = yield* observe(
      store,
      list,
      "inconclusive",
      "The list ignores ?account=.",
      "Three of nine requests got 429.",
    );
    const listSecond = yield* observe(
      store,
      list,
      "negative",
      "The list ignores ?account=.",
      "The list returned the token's own invoices only.",
    );
    yield* intent(store, "int-export", "Does the export honour ?account=?");
    const exported = yield* attempt(store, "int-export", 0);
    yield* observe(
      store,
      exported,
      "negative",
      "The export ignores ?account=.",
      "The export held the token's own rows only.",
    );
    yield* intent(store, "int-paging", "Does paging past page 3 leak rows?");
    const paging = yield* attempt(store, "int-paging", 0);
    const pagingId = yield* observe(
      store,
      paging,
      "negative",
      "Page 4 returns another account's rows.",
      "Page 4 was empty.",
    );

    // Finding intents, one per state.
    const finding = (id: string, question: string, linked: readonly string[]) =>
      intent(store, id, question, { kind: "finding", linked });
    yield* finding(
      "int-f-open",
      "GET /invoices/{id} returns any invoice whose id is sent.",
      ["int-list"],
    );

    // Not confirmed, by two workers: each re-ran the markers and recorded the same claim.
    yield* finding(
      "int-f-absent",
      "PATCH /invoices/{id} edits another account's draft.",
      ["int-list", "int-export"],
    );
    const absentIds: string[] = [];
    for (const index of [0, 1]) {
      const worker = yield* attempt(store, "int-f-absent", index);
      absentIds.push(
        yield* observe(
          store,
          worker,
          "negative",
          "PATCH on another account's draft is refused.",
          "PATCH on account B's draft answered 403.",
          // Markers absent rests on a stored request (F5 review 1, L7).
          "5031",
        ),
      );
      yield* store.recordAttemptEnd(worker, {
        operationId: `op-end-absent-${String(index)}`,
        verdict: "negative",
        findingResult: "markers_absent",
        markerResults: ABSENT,
        ...END,
      });
    }

    yield* finding(
      "int-f-inconclusive",
      "DELETE /exports/{id} removes another account's export.",
      ["int-export"],
    );
    const limited = yield* attempt(store, "int-f-inconclusive", 0);
    yield* store.recordAttemptEnd(limited, {
      operationId: "op-end-limited",
      verdict: "inconclusive",
      inconclusiveReason: "rate_limited",
      findingResult: "inconclusive",
      ...END,
    });

    yield* finding(
      "int-f-confirmed",
      "The X-Account header overrides the token on /reports/summary.",
      ["int-list"],
    );
    const confirmer = yield* attempt(store, "int-f-confirmed", 0);
    const confirmedBy = yield* observe(
      store,
      confirmer,
      "positive",
      "X-Account with another account's id returns its totals.",
      "The summary returned account B's totals.",
    );
    // Confirmed by its report, accepted (findings loop F6b-1).
    yield* acceptedReportFor(store, confirmer, ["5012"]);
    yield* store.recordAttemptEnd(confirmer, {
      operationId: "op-end-confirmed",
      verdict: "positive",
      reason: "The summary returned account B's totals.",
    });

    // Held open by a positive the triager could not check.
    yield* finding(
      "int-f-pending",
      "The account switcher accepts an account the token does not list.",
      ["int-list"],
    );
    const pending = yield* attempt(store, "int-f-pending", 0);
    const begun = yield* store.beginTriage(
      pending,
      multiCaseInput({
        operationId: "op-obs-pending",
        outcome: "positive",
        testedClaim: "The switcher accepted an unlisted account.",
        resultLine: "The switch answered 200 for an unlisted account.",
        assets: [INVOICE],
        requests: [{ caidoId: "5200", kind: "sent" }],
      }),
    );
    if (begun._tag !== "started")
      return yield* Effect.die("the pending claim did not start");
    yield* store.settleTriage(begun.triageId, {
      status: "pending",
      cause: "proxy_unreachable",
      reason: "the proxy's tools failed",
    });
    // As its chain leaves it (the supervisor's endChain): it waits for no worker.
    yield* store.recordChainEvent({
      intentId: "int-f-pending",
      kind: TRIAGE_HOLD_KIND,
      payload: { triages: [begun.triageId] },
    });

    yield* finding(
      "int-f-withdrawn",
      "The billing page reads the account from the URL path.",
      ["int-export"],
    );
    yield* store.rejectIntent(HOST, {
      operationId: "op-reject",
      intentId: "int-f-withdrawn",
      reason: "The billing page is out of scope for this programme.",
    });

    // Fact checks.
    const fact = (id: string, statement: string) =>
      intent(store, id, `Check: ${statement}`, {
        kind: "fact_check",
        statement,
      });
    yield* fact(
      "int-c-open",
      "The host answers 429 above 20 requests a second.",
    );
    yield* fact("int-c-confirmed", "Invoice totals are stored in cents.");
    const cents = yield* attempt(store, "int-c-confirmed", 0);
    yield* observe(
      store,
      cents,
      "positive",
      "A total of 48200 renders as 482.00.",
      "Invoice 8790's total 48200 renders as $482.00 on its PDF.",
    );
    yield* store.recordAttemptEnd(cents, {
      operationId: "op-end-cents",
      verdict: "positive",
      factCheckResult: "confirmed",
      reason: "The PDF shows 482.00 for 48200.",
    });
    yield* fact(
      "int-c-not",
      "The rate limit is counted per bearer token, not per address.",
    );
    const perToken = yield* attempt(store, "int-c-not", 0);
    yield* store.recordAttemptEnd(perToken, {
      operationId: "op-end-token",
      verdict: "inconclusive",
      inconclusiveReason: "missing_account",
      factCheckResult: "not_confirmed",
      ...END,
    });

    // A verification intent, which only the operator makes (F7): it has no line.
    yield* intent(
      store,
      "int-v",
      "Do the three markers of the header finding still hold?",
      { kind: "verification" },
    );
    const verifier = yield* attempt(store, "int-v", 0);
    const verifiedBy = yield* observe(
      store,
      verifier,
      "negative",
      "The header no longer overrides the token.",
      "The summary returned the token's own totals.",
    );

    return {
      listFirst,
      listSecond,
      pagingId,
      absentIds,
      confirmedBy,
      verifiedBy,
    };
  });

const built = Effect.runPromise(
  Effect.scoped(
    Effect.gen(function* () {
      const store = yield* ObservationStore;
      const ids = yield* fixture(store);
      order(CREATED);
      // The outcomes a chain's end would have written.
      settle("int-f-absent", "completed_negative");
      settle("int-f-inconclusive", "completed_inconclusive");
      settle("int-f-confirmed", "completed_positive");
      settle("int-c-confirmed", "completed_positive");
      settle("int-c-not", "completed_inconclusive");
      storeFindings(ids.confirmedBy);
      const prepared = yield* buildGoalBriefing(GOAL);
      return { ids, prepared };
    }).pipe(Effect.provide(ObservationStore.layer(databaseFile))),
  ),
);

afterAll(async () => {
  await built.catch(() => undefined);
  rmSync(directory, { recursive: true, force: true });
});

const section = (rendered: string, heading: string): string => {
  const from = rendered.indexOf(heading);
  if (from < 0) return "";
  const next = rendered.indexOf("\n## ", from + 1);
  return rendered.slice(from, next < 0 ? undefined : next);
};

describe("the planner's brief folds each intent kind to its line (findings loop F5)", () => {
  test("golden: a goal holding every kind and state, text for text", async () => {
    const { prepared } = await built;
    const seen = new Map<string, string>();
    const text = prepared.rendered.replace(/asset_[0-9A-Za-z_-]+/g, (id) => {
      const known = seen.get(id);
      if (known !== undefined) return known;
      const named = `asset_<${String(seen.size + 1)}>`;
      seen.set(id, named);
      return named;
    });
    const path = join(import.meta.dir, "goalBriefingKinds.golden.txt");
    if (process.env["BIT_UPDATE_GOLDEN"] === "1") writeFileSync(path, text);
    expect(text).toBe(readFileSync(path, "utf8"));
  });

  test("a finding intent is one line, in its own words, with how many workers reached a 'not confirmed'", async () => {
    const { prepared, ids } = await built;
    const findings = section(prepared.rendered, "## Finding intents (6)");
    const line = (id: string) =>
      findings.split("\n").find((each) => each.startsWith(`- ${id} `)) ?? "";
    expect(line("int-f-open")).toMatch(/· open, runs_next: \d+ —/);
    expect(line("int-f-absent")).toContain(
      "· not confirmed · markers absent · 2 workers —",
    );
    expect(line("int-f-absent")).toContain("built on int-list, int-export");
    expect(line("int-f-inconclusive")).toContain(
      "· inconclusive · rate-limited · 1 worker —",
    );
    expect(line("int-f-confirmed")).toContain(
      `· confirmed — The X-Account header overrides the token on /reports/summary. · confirmed by ${ids.confirmedBy}`,
    );
    // Each finding its confirmations stored, with its report's state (findings loop F6a).
    expect(line("int-f-confirmed")).toContain(
      " → F-1, report behind; F-2, withdrawn by the operator",
    );
    expect(line("int-f-pending")).toContain("· triage pending —");
    expect(line("int-f-withdrawn")).toContain("· withdrawn —");
    // Never an exploration's word for a claim that failed to confirm.
    expect(findings).not.toMatch(/negative/i);
  });

  test("the target's findings are one index line each, a withdrawn one with the operator's reason (findings loop F6a)", async () => {
    const { prepared } = await built;
    expect(section(prepared.rendered, "## Findings (2)").trimEnd()).toBe(
      [
        "## Findings (2)",
        "",
        "What finding intents confirmed on this target, from any goal; rN is a finding's current revision. A finding the operator withdrew stays listed with the reason: do not pursue it again. read_finding(finding_id) reads one whole.",
        "",
        '- F-1 · r2 · live · report behind (r1 < r2) · goal "Each customer account only ever…" — The X-Account header overrides the token on /reports/summary.',
        '- F-2 · r1 · WITHDRAWN by the operator: Known issue, already reported as #4502. · no report yet · goal "Each customer account only ever…" — The X-Account header overrides the token on /reports/summary.',
      ].join("\n"),
    );
    // Verification is not shown (v2).
    expect(section(prepared.rendered, "## Findings (2)")).not.toMatch(/verif/i);
  });

  test("a fact check is one line: confirmed, checked: not confirmed, or open", async () => {
    const { prepared } = await built;
    const checks = section(prepared.rendered, "## Fact checks (3)");
    expect(checks).toContain(
      "- int-c-confirmed · confirmed — Invoice totals are stored in cents.",
    );
    // Its worker could not tell: the fact is not refuted, only not confirmed.
    expect(checks).toContain(
      "- int-c-not · checked: not confirmed · 1 worker — The rate limit is counted per bearer token, not per address.",
    );
    expect(checks).toContain("- int-c-open · open, runs_next: 5 —");
  });

  test("the exploration sections list exploration intents only; a verification intent has no line", async () => {
    const { prepared } = await built;
    const listed = section(
      prepared.rendered,
      "## Intents already under this goal (3)",
    );
    for (const id of ["int-list", "int-export", "int-paging"])
      expect(listed).toContain(id);
    for (const id of ["int-f-open", "int-f-absent", "int-c-open", "int-v"])
      expect(listed).not.toContain(id);
    // Completed finding intents and fact checks are folded, not listed as completed.
    expect(prepared.rendered).not.toContain("## Completed intents");
    // Nothing names the verification intent: only its observation's id carries its
    // attempt's name (`att-int-v-1`).
    expect(prepared.rendered).not.toMatch(/int-v(?!-)/);
  });

  test("an exploration observation a finding intent built on ends in an arrow to it; one nothing took up does not", async () => {
    const { prepared, ids } = await built;
    const lines = section(prepared.rendered, "## Observations (").split("\n");
    const of = (id: string) =>
      lines.find((line) => line.startsWith(`- ${id} `)) ?? "";
    // int-list is built on by four finding intents, oldest first.
    expect(of(ids.listSecond)).toContain(
      "→ int-f-open, int-f-absent, int-f-confirmed, int-f-pending",
    );
    expect(of(ids.pagingId)).not.toContain("→");
    // An observation under a finding intent is knowledge, and takes up no lead itself.
    expect(of(ids.absentIds[0] ?? "")).not.toContain("→");
  });

  test("every observation has its line, whatever its intent's kind", async () => {
    const { prepared, ids } = await built;
    const lines = section(prepared.rendered, "## Observations (");
    for (const id of [
      ids.listFirst,
      ids.listSecond,
      ids.pagingId,
      ...ids.absentIds,
      ids.confirmedBy,
      ids.verifiedBy,
    ])
      expect(lines).toContain(`- ${id} `);
  });

  test("supersession stays with exploration lines: two workers' identical lines under a finding intent both stand", async () => {
    const { prepared, ids } = await built;
    const lines = section(prepared.rendered, "## Observations (").split("\n");
    const of = (id: string) =>
      lines.find((line) => line.startsWith(`- ${id} `)) ?? "";
    // Under an exploration intent the later, conclusive line supersedes the earlier.
    expect(of(ids.listFirst)).toContain(`superseded by ${ids.listSecond}`);
    // Under a finding intent the same claim on the same asset, recorded by two workers,
    // is two lines: the brief says "2 workers" and shows both.
    expect(ids.absentIds).toHaveLength(2);
    for (const id of ids.absentIds) {
      expect(of(id)).not.toBe("");
      expect(of(id)).not.toContain("superseded by");
    }
    // And a finding intent's line never supersedes an exploration one.
    expect(prepared.rendered).not.toContain(
      `superseded by ${ids.absentIds[1] ?? ""}`,
    );
  });
});
