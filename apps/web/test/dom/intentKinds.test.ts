/**
 * Intent kinds on the goal page (findings loop F5, A9b K1–K5, K8): the kind at a glance in
 * the Intents list, a finding intent's markers shown before any worker runs and with a
 * result per marker afterwards, and each kind's result in its own words — *Not confirmed ·
 * markers absent · 2 workers*, never *Negative*.
 *
 * Strings only: no node is ever compared (`AGENTS.md`).
 */
import { afterEach, describe, expect, test } from "bun:test";

import type { IntentView } from "@bit/contracts";

import { App } from "../../src/lib/app.svelte";
import {
  attemptChip,
  attemptStateLabel,
  intentKindAside,
  intentKindChip,
  intentKindStatusLabel,
  intentNotConfirmed,
  outcomeSentence,
} from "../../src/lib/goalFormat";
import Target from "../../src/lib/screens/Target.svelte";
import { FakeCountdown } from "../fakeCountdown";
import { FakeServer, goalView, intentView, ok } from "../fakeServer";
import { click, mountInto, settle, type Mounted } from "./dom";

let mounted: Mounted[] = [];
afterEach(() => {
  for (const each of mounted) each.destroy();
  mounted = [];
});

const AT = 1_790_000_000_000;

const text = (root: ParentNode | null = document.body): string =>
  (root?.textContent ?? "").replace(/\s+/g, " ").trim();

type Attempt = IntentView["attemptList"][number];

const attempt = (over: Partial<Attempt>): Attempt => ({
  attemptId: "att_1",
  number: 1,
  status: "succeeded",
  chainIndex: 0,
  pill: { harness: null, model: "gpt-5.6-sol", thinking: null },
  definitionId: "worker",
  harnessSessionId: "ses_1",
  startedAt: AT,
  endedAt: AT + 20 * 60_000,
  result: "negative",
  observationCount: 1,
  conditions: "",
  handoff: null,
  stop: null,
  failure: null,
  resumedFrom: null,
  startRefusal: null,
  steers: [],
  goalMessages: [],
  criticalRequests: [],
  ...over,
});

const DECLARED = [
  {
    id: "P1",
    kind: "present",
    text: "alice's token gets back an invoice whose account is B's",
  },
  { id: "A1", kind: "absent", text: "the response is 403 or 404" },
  {
    id: "N1",
    kind: "negative_control",
    text: "alice reads her own invoice and gets 200",
  },
] as const;

/** The exploration intent a finding intent builds on. */
const LEAD = intentView({
  intentId: "int_lead",
  question: "Can one account list another's invoices by changing ?account=?",
  status: "completed_negative",
  usedBy: ["int_open", "int_absent"],
});

/** A finding intent before any worker: markers declared, none checked. */
const FINDING_OPEN = intentView({
  intentId: "int_open",
  question: "GET /invoices/{id} returns any invoice whose id is sent.",
  status: "open",
  kind: "finding",
  markers: [...DECLARED],
  linkedIntents: [
    {
      intentId: "int_lead",
      question: LEAD.question,
      status: "completed_negative",
      observations: [
        {
          observationId: "obs_204",
          outcome: "negative",
          line: "The list is scoped by the token.",
        },
      ],
    },
  ],
  result: { state: "open", workers: 0, observationIds: [] },
});

const absentEnd = (at: number): NonNullable<Attempt["end"]> => ({
  verdict: "negative",
  reason: "PATCH on account B's draft answered 403.",
  summary: "Tried PATCH with alice's token.",
  at,
  result: "markers_absent",
  markerResults: [
    { marker: "P1", result: "not_observed", note: "request 5301" },
    { marker: "A1", result: "observed", note: "403 on request 5301" },
    { marker: "N1", result: "observed", note: "200 on request 5300" },
  ],
});

/** A finding intent two workers failed to confirm. */
const FINDING_ABSENT = intentView({
  intentId: "int_absent",
  question: "PATCH /invoices/{id} edits another account's draft.",
  status: "completed_negative",
  kind: "finding",
  // A path, then two operations: the second and third start with a method (N8).
  nodes: [
    "shop.test:8080/invoices",
    "PATCH shop.test:8080/invoices/{id}",
    "GET shop.test:8080/invoices/{id}",
  ],
  attempts: 2,
  attemptList: [
    attempt({ attemptId: "att_a1", number: 1, end: absentEnd(AT + 1) }),
    attempt({ attemptId: "att_a2", number: 2, end: absentEnd(AT + 2) }),
  ],
  markers: [
    {
      ...DECLARED[0],
      result: "not_observed",
      note: "request 5301",
      attemptNumber: 2,
    },
    {
      ...DECLARED[1],
      result: "observed",
      note: "403 on request 5301",
      attemptNumber: 2,
    },
    {
      ...DECLARED[2],
      result: "observed",
      note: "200 on request 5300",
      attemptNumber: 2,
    },
  ],
  result: { state: "not_confirmed", workers: 2, observationIds: [] },
});

const FINDING_INCONCLUSIVE = intentView({
  intentId: "int_limited",
  question: "DELETE /exports/{id} removes another account's export.",
  status: "completed_inconclusive",
  kind: "finding",
  markers: [...DECLARED],
  result: {
    state: "inconclusive",
    workers: 1,
    observationIds: [],
    inconclusiveReason: "rate_limited",
  },
});

const FACT_NOT = intentView({
  intentId: "int_fact",
  question: "Measure with two tokens from one address.",
  status: "completed_inconclusive",
  kind: "fact_check",
  statement: "The rate limit is counted per bearer token.",
  result: { state: "not_confirmed", workers: 1, observationIds: [] },
});

const open = async (): Promise<{ app: App }> => {
  const fake = new FakeServer();
  fake.onGoalRounds = () => ok({ rounds: [] });
  const goal = goalView({ goalId: "goal_1", status: "running" });
  fake.onGoals = () => ok({ goals: [goal] });
  fake.onGoal = () => ok(goal);
  fake.onIntents = () =>
    ok({
      intents: [
        LEAD,
        FINDING_OPEN,
        FINDING_ABSENT,
        FINDING_INCONCLUSIVE,
        FACT_NOT,
      ],
    });
  const app = new App(fake, new FakeCountdown());
  app.password = "correct-horse";
  await app.connect();
  app.openTarget("acme-corp");
  await settle();
  app.openGoal("goal_1", "intents");
  app.intentsFinishedOpen = true;
  await settle();
  mounted.push(mountInto(Target, { app }));
  await settle();
  await settle();
  return { app };
};

const row = (intentId: string): Element | null =>
  document.querySelector(`tr[data-intent="${intentId}"]`);
const details = (intentId: string): Element | null =>
  document.getElementById(`intent-details-${intentId}`);

const expand = async (intentId: string) => {
  click(row(intentId)?.querySelector("button.expand") as HTMLButtonElement);
  await settle();
  await settle();
};

describe("an intent's kind and its result, in words (findings loop F5)", () => {
  test("an exploration intent has no chip; every other kind says its own", () => {
    expect(intentKindChip(LEAD)).toBeUndefined();
    expect(intentKindChip(FINDING_OPEN)).toBe("Finding");
    expect(intentKindChip(FACT_NOT)).toBe("Fact check");
    expect(intentKindChip(intentView({ kind: "verification" }))).toBe(
      "Verification",
    );
  });

  test("a finding intent that failed to confirm is Not confirmed with its worker count, never Negative", () => {
    expect(intentKindStatusLabel(FINDING_ABSENT)).toBe(
      "Completed · Not confirmed",
    );
    expect(intentKindAside(FINDING_ABSENT)).toBe("markers absent · 2 workers");
    expect(intentNotConfirmed(FINDING_ABSENT)).toBe(true);
    const one = {
      ...FINDING_ABSENT,
      result: { state: "not_confirmed", workers: 1, observationIds: [] },
    } as IntentView;
    expect(intentKindAside(one)).toBe("markers absent · 1 worker");
    expect(outcomeSentence(one)).toContain("One worker's no is a weak no.");
    expect(outcomeSentence(FINDING_ABSENT)).toContain(
      "Completed · Not confirmed · markers absent · 2 workers",
    );
    expect(outcomeSentence(FINDING_ABSENT)).not.toContain("Negative");
    // An exploration intent with the same status keeps its own word.
    expect(intentKindStatusLabel(LEAD)).toBe("Completed · Negative");
    expect(intentNotConfirmed(LEAD)).toBe(false);
    expect(intentKindAside(LEAD)).toBeUndefined();
  });

  test("an inconclusive finding intent names its typed reason; a fact check that could not tell is Not confirmed", () => {
    expect(intentKindStatusLabel(FINDING_INCONCLUSIVE)).toBe(
      "Completed · Inconclusive",
    );
    expect(intentKindAside(FINDING_INCONCLUSIVE)).toBe(
      "rate-limited · 1 worker",
    );
    expect(intentKindStatusLabel(FACT_NOT)).toBe("Completed · Not confirmed");
    expect(intentKindAside(FACT_NOT)).toBe("1 worker");
    expect(outcomeSentence(FACT_NOT)).toContain(
      "That does not refute it: it stands where it stood.",
    );
  });

  test("an attempt's chip says the result its worker gave, in the colour of its verdict", () => {
    const ended = attempt({ end: absentEnd(AT) });
    expect(attemptChip(ended)).toEqual({
      label: "Not confirmed",
      kind: "negative",
      lead: "",
    });
    expect(attemptStateLabel(ended)).toBe("Not confirmed");
    // An attempt on an exploration intent gave no result: its verdict, as before.
    expect(
      attemptStateLabel(
        attempt({
          end: { verdict: "negative", reason: "r", summary: "s", at: AT },
        }),
      ),
    ).toBe("Negative");
    expect(
      attemptStateLabel(
        attempt({
          result: "positive",
          end: {
            verdict: "positive",
            reason: "r",
            summary: null,
            at: AT,
            result: "confirmed",
          },
        }),
      ),
    ).toBe("Confirmed");
  });
});

describe("the Intents list shows the kind at a glance (A9b K1)", () => {
  test("a word chip on the second line for every kind but exploration, and the lead a finding intent took up", async () => {
    await open();
    expect(text(row("int_lead")?.querySelector(".kind-chip") ?? null)).toBe("");
    expect(text(row("int_open")?.querySelector(".kind-chip") ?? null)).toBe(
      "Finding",
    );
    expect(text(row("int_fact")?.querySelector(".kind-chip") ?? null)).toBe(
      "Fact check",
    );
    expect(text(row("int_open")?.querySelector(".anchor") ?? null)).toBe(
      "Finding built on 1 intent",
    );
    // The fact check's row names the statement it checks.
    expect(text(row("int_fact")?.querySelector(".anchor") ?? null)).toBe(
      "Fact check The rate limit is counted per bearer token.",
    );
    // The exploration intent two finding intents build on says so.
    expect(text(row("int_lead")?.querySelector("[data-used-by]") ?? null)).toBe(
      "→ 2 finding intents",
    );
  });

  test("the second line keeps the first node an intent names in a slot of its own beside the words, with how many more; the expanded Nodes line marks where one path ends and the next begins (ST2 review 1, L4 and N8)", async () => {
    await open();
    const line = row("int_absent")?.querySelector(".anchor") ?? null;
    // Two children: the words, which an ellipsis may cut, and the node, which it may not.
    expect(
      [...(line?.children ?? [])].map((each) => each.classList.item(0)),
    ).toEqual(["anchor-words", "anchor-node"]);
    const node = line?.querySelector("[data-intent-nodes]") ?? null;
    expect(node?.parentElement === line).toBe(true);
    expect(text(node?.querySelector(".node-first") ?? null)).toBe(
      "shop.test:8080/invoices",
    );
    expect(text(node?.querySelector(".node-more") ?? null)).toBe("+2");
    expect(node?.getAttribute("title")).toBe(FINDING_ABSENT.nodes.join("\n"));
    expect(text(line?.querySelector(".anchor-words") ?? null)).toBe(
      "Finding built on 0 intents",
    );
    // An intent that names no node has the words alone.
    expect(row("int_lead")?.querySelector("[data-intent-nodes]")).toBeNull();

    await expand("int_absent");
    const nodes =
      details("int_absent")?.querySelector("[data-intent-nodes]") ?? null;
    expect(
      [...(nodes?.querySelectorAll(".node-path") ?? [])].map((each) =>
        text(each),
      ),
    ).toEqual([...FINDING_ABSENT.nodes]);
    // One mark between each two paths, none before the first or after the last.
    expect(text(nodes)).toBe(
      "Nodes shop.test:8080/invoices · PATCH shop.test:8080/invoices/{id} · GET shop.test:8080/invoices/{id}",
    );
    expect(nodes?.querySelectorAll(".node-mark").length).toBe(2);
  });

  test("the status cell speaks the kind's words: Not confirmed with ∅ and its worker count", async () => {
    await open();
    const absent = row("int_absent")?.querySelector(".status-cell") ?? null;
    expect(text(absent)).toContain("Completed · Not confirmed");
    expect(text(absent)).not.toContain("Negative");
    expect(text(absent?.querySelector("[data-kind-result]") ?? null)).toBe(
      "markers absent · 2 workers",
    );
    expect(text(absent?.querySelector("[data-not-confirmed]") ?? null)).toBe(
      "∅",
    );
    // The exploration intent with the same status keeps − and "Negative".
    const lead = row("int_lead")?.querySelector(".status-cell") ?? null;
    expect(text(lead)).toContain("Completed · Negative");
    expect(lead?.querySelector("[data-not-confirmed]")).toBeNull();
    expect(
      text(row("int_limited")?.querySelector("[data-kind-result]") ?? null),
    ).toBe("rate-limited · 1 worker");
  });
});

describe("a finding intent's pane (A9b K2, K4)", () => {
  test("before any worker: the claim, each marker as declared and Not checked yet, and what it builds on", async () => {
    await open();
    await expand("int_open");
    const pane = details("int_open");
    const block = pane?.querySelector('[data-kind="finding"]') ?? null;
    expect(text(block)).toContain("Claim to confirm");
    expect(text(block)).toContain(
      "GET /invoices/{id} returns any invoice whose id is sent.",
    );
    const markers = [...(block?.querySelectorAll(".marker") ?? [])].map(
      (marker) => [
        marker.getAttribute("data-marker"),
        marker.getAttribute("data-marker-kind"),
        text(marker.querySelector(".declared")),
        marker
          .querySelector("[data-marker-result]")
          ?.getAttribute("data-marker-result"),
        text(marker.querySelector(".result")),
      ],
    );
    expect(markers).toEqual([
      [
        "P1",
        "present",
        "Declared: alice's token gets back an invoice whose account is B's",
        "none",
        "Not checked yet",
      ],
      [
        "A1",
        "absent",
        "Declared: the response is 403 or 404",
        "none",
        "Not checked yet",
      ],
      [
        "N1",
        "negative_control",
        "Declared: alice reads her own invoice and gets 200",
        "none",
        "Not checked yet",
      ],
    ]);
    expect(text(block)).toContain("fixed once created");
    // Built on: the linked exploration intent with the observation it holds.
    const linked =
      block?.querySelector('[data-linked-intent="int_lead"]') ?? null;
    expect(text(linked)).toContain(
      "Can one account list another's invoices by changing ?account=?",
    );
    expect(text(linked)).toContain("Completed · Negative");
    expect(text(linked)).toContain("obs_204");
    expect(text(linked)).toContain("The list is scoped by the token.");
    // Nothing in the pane edits a marker.
    expect(block?.querySelector("input, textarea")).toBeNull();
  });

  test("afterwards: a result per marker from the attempt that reported it, and the result line", async () => {
    await open();
    await expand("int_absent");
    const pane = details("int_absent");
    const results = [...(pane?.querySelectorAll(".marker") ?? [])].map(
      (marker) => [
        marker.getAttribute("data-marker"),
        marker
          .querySelector("[data-marker-result]")
          ?.getAttribute("data-marker-result"),
        text(marker.querySelector(".result")),
      ],
    );
    expect(results).toEqual([
      ["P1", "not_observed", "Not seen: request 5301"],
      ["A1", "observed", "Seen: 403 on request 5301"],
      ["N1", "observed", "Held: 200 on request 5300"],
    ]);
    expect(
      text(pane?.querySelector('[data-kind="finding"]') ?? null),
    ).toContain("results from attempt 2");
    expect(text(pane)).toContain(
      "Completed · Not confirmed · markers absent · 2 workers",
    );
    expect(text(pane)).toContain(
      "2 workers checked the markers over a negative control that held",
    );
  });

  test("a settled finding intent whose worker reported no marker says so, rather than Not checked yet", async () => {
    await open();
    await expand("int_limited");
    const results = [
      ...(details("int_limited")?.querySelectorAll(".marker .result") ?? []),
    ].map((result) => text(result));
    expect(results).toEqual([
      "No worker reported it",
      "No worker reported it",
      "No worker reported it",
    ]);
  });

  test("a fact check quotes its statement; the lead's pane names the finding intents that built on it", async () => {
    await open();
    await expand("int_fact");
    expect(
      text(
        details("int_fact")?.querySelector('[data-kind="fact_check"]') ?? null,
      ),
    ).toContain("The rate limit is counted per bearer token.");
    await expand("int_lead");
    expect(
      text(details("int_lead")?.querySelector("[data-used-by]") ?? null),
    ).toContain("→ int_open");
    expect(
      text(details("int_lead")?.querySelector("[data-used-by]") ?? null),
    ).toContain("→ int_absent");
    // An exploration intent declares no markers.
    expect(details("int_lead")?.querySelector(".marker")).toBeNull();
  });
});
