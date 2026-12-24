/**
 * Triage on the goal's page and on Agent sessions (findings loop F4; A9b K1b/K6/K7, A12,
 * A7 E9).
 *
 * What only a rendered page can show: that a positive nobody could check is a card on its
 * intent with the three ways forward — and that Dismiss waits for a reason; that an attempt
 * lists every positive it recorded with what the triager made of it, a dismissed one among
 * them and *not* among the observations; that the row, the tab and the transcript header
 * say who is being waited on; and that check sessions are hidden from Agent sessions until
 * asked for, with a line saying how many.
 *
 * Every assertion is on strings (`textContent`, an attribute): never on nodes.
 */
import { afterEach, describe, expect, test } from "bun:test";

import type {
  AgentSessionView,
  GoalObservationView,
  HarnessInstanceView,
  IntentView,
  TriageView,
} from "@bit/contracts";

import { App } from "../../src/lib/app.svelte";
import { checkLine } from "../../src/lib/agentSessions";
import type { AgentSessionsRequest } from "../../src/lib/client";
import { attentionLine } from "../../src/lib/goalFormat";
import Target from "../../src/lib/screens/Target.svelte";
import { FakeCountdown } from "../fakeCountdown";
import {
  FakeServer,
  agentSessionView,
  agentSessionsPage,
  goalView,
  harnessInstance,
  intentView,
  ok,
  refused,
  triageSessionView,
  triageView,
} from "../fakeServer";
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
  pill: { harness: null, model: "claude-haiku-4-5", thinking: null },
  definitionId: "worker",
  harnessSessionId: "ses_1",
  startedAt: AT,
  endedAt: AT + 60_000,
  result: "positive",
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

const run = (
  over: Partial<TriageView["runs"][number]> = {},
): TriageView["runs"][number] => ({
  runId: "trun_1",
  number: 1,
  trigger: "call",
  sessionId: "ses_tri_1",
  instanceId: "claude-code",
  model: "claude-haiku-4-5",
  thinking: "low",
  startedAt: AT + 30_000,
  endedAt: AT + 50_000,
  verdict: "couldnt_check",
  cause: "proxy_unreachable",
  reason: "The proxy MCP did not answer.",
  ...over,
});

/** The positive the triager could not check: it holds its intent open. */
const PENDING = triageView({
  triageId: "tri_3",
  observationId: "obs_000231_att_1",
  attemptId: "att_1",
  intentId: "int_1",
  goalId: "goal_1",
  status: "pending",
  cause: "proxy_unreachable",
  reason: "The proxy MCP did not answer.",
  runs: [run()],
});

/** Two dismissals the worker fixed, in the order they were recorded. */
const DISMISSED_1 = triageView({
  triageId: "tri_1",
  observationId: null,
  attemptId: "att_1",
  intentId: "int_1",
  goalId: "goal_1",
  status: "dismissed",
  cause: null,
  decidedBy: "triager",
  dismissal: 1,
  reason: "Request 6204 was sent with bob's own session.",
  testedClaim: "Alice can read Bob's invoice (first try).",
  runs: [run({ runId: "trun_a", verdict: "dismissed", cause: null })],
});
const DISMISSED_2 = triageView({
  ...DISMISSED_1,
  triageId: "tri_2",
  dismissal: 2,
  reason: "The response body is alice's own invoice.",
  testedClaim: "Alice can read Bob's invoice (second try).",
});

/** Open, its chain at its end, held by the pending positive. */
const HELD = intentView({
  intentId: "int_1",
  question: "Can one tenant read another's invoice?",
  status: "open",
  attempts: 1,
  attemptList: [attempt({ triage: [DISMISSED_1, DISMISSED_2, PENDING] })],
  triagePending: [PENDING],
  heldByTriage: true,
});

/** A worker inside record_observation: the triager has its positive now. */
const CHECKING = intentView({
  intentId: "int_2",
  question: "Does the coupon endpoint replay a used code?",
  status: "claimed",
  claimedByAttemptId: "att_2",
  attempts: 1,
  attemptList: [
    attempt({
      attemptId: "att_2",
      status: "running",
      endedAt: null,
      result: null,
      observationCount: 0,
      triageRunning: true,
      triage: [
        triageView({
          triageId: "tri_9",
          observationId: null,
          attemptId: "att_2",
          intentId: "int_2",
          status: "running",
          cause: null,
          runs: [run({ endedAt: null, verdict: null, cause: null })],
        }),
      ],
    }),
  ],
  triagePending: [
    triageView({
      triageId: "tri_9",
      observationId: null,
      attemptId: "att_2",
      intentId: "int_2",
      status: "running",
      cause: null,
      runs: [run({ endedAt: null, verdict: null, cause: null })],
    }),
  ],
});

/**
 * A fact check whose worker ended `confirmed` and whose result the triager could not check
 * (F5 review 1, L1). The row rests on a positive observation that was itself checked and is
 * valid, so the card must name the result, not that observation.
 */
const RESULT_PENDING = triageView({
  triageId: "tri_7",
  subject: "result",
  observationId: "obs_000300_att_3",
  attemptId: "att_3",
  intentId: "int_3",
  testedClaim: "Fact check confirmed: The limit is 30 requests a minute.",
  resultLine: "Request 185 shows the documented limit.",
});
const RESULT_HELD = intentView({
  intentId: "int_3",
  question: "Read the limits route.",
  status: "open",
  attempts: 1,
  attemptList: [attempt({ attemptId: "att_3", triage: [RESULT_PENDING] })],
  triagePending: [RESULT_PENDING],
  heldByTriage: true,
});

const OBSERVATION: GoalObservationView = {
  observationId: "obs_000231_att_1",
  intentId: "int_1",
  testedClaim: "Account A can read account B's invoice by its id.",
  resultLine: "GET /api/v2/invoices/inv_7731 returned B's invoice to alice.",
  outcome: "positive",
  untestedDimensions: [],
  attemptId: "att_1",
  assets: [],
  requests: [
    { caidoId: "6204", kind: "sent", whyNotReplayed: null },
    {
      caidoId: "6120",
      kind: "referenced",
      whyNotReplayed: "it deletes the invoice",
    },
    // Its identity request (Follow-ups M): shown with the actor it ties.
    {
      caidoId: "6230",
      kind: "sent",
      whyNotReplayed: null,
      identifies: "alice",
    },
  ],
  triage: {
    triageId: "tri_3",
    status: "pending",
    cause: "proxy_unreachable",
    decidedBy: null,
  },
};

const openGoal = async (
  intentId: string,
  setup: (fake: FakeServer) => void = () => undefined,
): Promise<{ app: App; fake: FakeServer }> => {
  const fake = new FakeServer();
  const goal = goalView({
    goalId: "goal_1",
    status: "running",
    attention: { needed: true, reasons: ["triage_pending"] },
    triagePending: 1,
    counts: { ...goalView().counts, intents: 2 },
  });
  fake.onGoals = () => ok({ goals: [goal] });
  fake.onGoal = () => ok(goal);
  fake.onHarnesses = () => ok([]);
  fake.onIntents = () => ok({ intents: [HELD, CHECKING] });
  fake.onGoalObservations = () => ok({ observations: [OBSERVATION] });
  setup(fake);
  const app = new App(fake, new FakeCountdown());
  app.password = "correct-horse";
  await app.connect();
  app.openTarget("acme-corp");
  await settle();
  app.openGoal("goal_1", "intents");
  await settle();
  mounted.push(mountInto(Target, { app }));
  await settle();
  await settle();
  app.intentExpanded = intentId;
  await settle();
  await settle();
  return { app, fake };
};

const card = (): Element | null =>
  document.querySelector('[data-triage="tri_3"].triage-card');

const cardButton = (name: string): HTMLButtonElement => {
  const found = [...(card()?.querySelectorAll("button") ?? [])].find(
    (each) => text(each) === name,
  );
  if (found === undefined) throw new Error(`no '${name}' on the card`);
  return found;
};

const calls = (fake: FakeServer, method: string) =>
  fake.calls.filter((call) => call.method === method);

describe("an observation its own attempt's result check contests (F5 review 1, L8 / M3)", () => {
  test("its row carries the mark beside its triage chip, with who dismissed the result and why; an uncontested one has none", async () => {
    await openGoal("int_1", (fake) => {
      fake.onGoalObservations = () =>
        ok({
          observations: [
            {
              ...OBSERVATION,
              triage: {
                triageId: "tri_3",
                status: "valid",
                cause: null,
                decidedBy: "triager",
                contested: {
                  triageId: "tri_8",
                  reason: "6204 shows the limit documented, not enforced.",
                  decidedBy: "triager",
                },
              },
            },
          ],
        });
    });
    const chips = [...document.querySelectorAll("[data-triage-status]")];
    expect(chips.map((each) => text(each))).toEqual(["Triage · valid"]);
    const mark = document.querySelector("[data-contested]");
    expect(text(mark)).toBe("Contested by its attempt's result check");
    // The reason is text in the row, not a hover title: a tablet has no hover (F5 review
    // 2, N3).
    expect(mark?.hasAttribute("title")).toBe(false);
    expect(text(document.querySelector("[data-contested-why]"))).toBe(
      "The triager dismissed the result this attempt ended with over a request this observation cites: 6204 shows the limit documented, not enforced. The observation still stands; bit does not decide between the two checks.",
    );
  });

  test("contested by a later attempt of the same worker session — after a pause — it names that attempt (F5 review 2, L5)", async () => {
    await openGoal("int_1", (fake) => {
      fake.onGoalObservations = () =>
        ok({
          observations: [
            {
              ...OBSERVATION,
              triage: {
                triageId: "tri_3",
                status: "valid",
                cause: null,
                decidedBy: "triager",
                contested: {
                  triageId: "tri_8",
                  reason: "6204 shows the limit documented, not enforced.",
                  decidedBy: "triager",
                  byAttemptId: "att_later",
                },
              },
            },
          ],
        });
    });
    // The attempt is not one of this intent's listed ones here, so it is not numbered.
    expect(text(document.querySelector("[data-contested-why]"))).toBe(
      "The triager dismissed the result another attempt ended with, in the same worker session, over a request this observation cites: 6204 shows the limit documented, not enforced. The observation still stands; bit does not decide between the two checks.",
    );
  });

  test("an observation whose triage is uncontested shows no mark", async () => {
    await openGoal("int_1");
    expect(document.querySelector("[data-contested]")).toBeNull();
    expect(document.querySelector("[data-contested-why]")).toBeNull();
  });
});

describe("the triage-pending card on a result (F5 review 1, L1)", () => {
  test("it names the result, never the observation the result rests on", async () => {
    await openGoal("int_3", (fake) => {
      fake.onIntents = () => ok({ intents: [HELD, CHECKING, RESULT_HELD] });
    });
    const head = text(
      document.querySelector('[data-triage="tri_7"].triage-card .head'),
    );
    expect(head).toBe(
      "Triage pending · the result this attempt ended with could not be checked · holds this intent open No proxy access",
    );
    expect(head).not.toContain("obs_000300");
    expect(
      text(document.querySelector('[data-triage="tri_7"].triage-card .claim')),
    ).toBe("Fact check confirmed: The limit is 30 requests a minute.");
  });
});

describe("the triage-pending card on an intent (A9b K6)", () => {
  test("it leads with the cause and that nothing waits on the worker, shows the positive and its cited requests, and offers the three ways forward", async () => {
    await openGoal("int_1");
    expect(text(card()?.querySelector(".head") ?? null)).toBe(
      "Triage pending · obs_000231_att_1 could not be checked · holds this intent open No proxy access",
    );
    // The worker that recorded it has ended: the sentence says nothing waits on it.
    expect(text(card()?.querySelector(".why") ?? null)).toBe(
      "Could not be checked: the triager had no proxy access — no proxy MCP server is registered for its instance, or the one registered did not answer or hid the session headers. The worker has finished. Re-triage, or decide yourself.",
    );
    expect(text(card()?.querySelector(".claim") ?? null)).toBe(
      "Account A can read account B's invoice by its id.",
    );
    expect(
      [...(card()?.querySelectorAll(".cited li") ?? [])].map((each) =>
        text(each),
      ),
    ).toEqual([
      "6204 sent",
      "6120 referenced it deletes the invoice",
      "6230 sent identifies alice",
    ]);
    expect(
      [...(card()?.querySelectorAll(".actions button") ?? [])].map((each) =>
        text(each),
      ),
    ).toEqual(["Re-triage", "Mark valid", "Dismiss…"]);
  });

  test("Dismiss… needs a reason: its button is disabled until there is one, says what follows, and sends the reason", async () => {
    const { fake } = await openGoal("int_1");
    click(cardButton("Dismiss…"));
    await settle();
    expect(text(card()?.querySelector(".follows") ?? null)).toBe(
      "The intent reopens for the next worker, with your reason.",
    );
    expect(cardButton("Dismiss").disabled).toBe(true);
    const box = card()?.querySelector("textarea") as HTMLTextAreaElement;
    // Blank space is not a reason.
    box.value = "   ";
    box.dispatchEvent(new Event("input", { bubbles: true }));
    await settle();
    expect(cardButton("Dismiss").disabled).toBe(true);
    box.value = "  6204 is alice reading her own invoice.  ";
    box.dispatchEvent(new Event("input", { bubbles: true }));
    await settle();
    expect(cardButton("Dismiss").disabled).toBe(false);
    click(cardButton("Dismiss"));
    await settle();
    const sent = calls(fake, "dismissTriage");
    expect(sent.length).toBe(1);
    expect(sent[0]?.args.slice(1)).toEqual([
      "acme-corp",
      "tri_3",
      "6204 is alice reading her own invoice.",
    ]);
  });

  test("Mark valid asks once, saying it confirms without the triager; Cancel sends nothing", async () => {
    const { fake } = await openGoal("int_1");
    click(cardButton("Mark valid"));
    await settle();
    expect(text(card()?.querySelector(".follows") ?? null)).toBe(
      "You are confirming this without the triager.",
    );
    click(cardButton("Cancel"));
    await settle();
    expect(calls(fake, "markTriageValid").length).toBe(0);
    click(cardButton("Mark valid"));
    await settle();
    click(cardButton("Mark valid"));
    await settle();
    expect(calls(fake, "markTriageValid")[0]?.args.slice(1)).toEqual([
      "acme-corp",
      "tri_3",
    ]);
  });

  test("Re-triage starts one check and reads Checking… until the page has the new run ended; the intents are read again", async () => {
    let intents = [HELD, CHECKING];
    const { app, fake } = await openGoal("int_1", (server) => {
      server.onIntents = () => ok({ intents });
      server.onRetriage = (_url, _target, triageId) =>
        ok(
          triageView({
            ...PENDING,
            triageId,
            runs: [
              run(),
              run({
                runId: "trun_2",
                number: 2,
                trigger: "operator",
                endedAt: null,
                verdict: null,
                cause: null,
                reason: null,
              }),
            ],
          }),
        );
    });
    const before = calls(fake, "intents").length;
    click(cardButton("Re-triage"));
    await settle();
    await settle();
    expect(calls(fake, "retriage").length).toBe(1);
    expect(calls(fake, "intents").length).toBeGreaterThan(before);
    // The page still shows the claim as it was (one run, ended): the check is not over.
    expect(cardButton("Checking…").disabled).toBe(true);
    // The card says so too, not the cause of the run before (obev review 1, L3).
    const checkingText = text(card());
    expect(checkingText).toContain("being checked");
    expect(checkingText).toContain("The triager is checking this positive now");
    expect(checkingText).not.toContain("could not be checked");
    // The second run ended pending again: the button is Re-triage once more.
    const again = triageView({
      ...PENDING,
      runs: [run(), run({ runId: "trun_2", number: 2, trigger: "operator" })],
    });
    intents = [
      {
        ...HELD,
        triagePending: [again],
        attemptList: [attempt({ triage: [DISMISSED_1, DISMISSED_2, again] })],
      },
      CHECKING,
    ];
    await app.loadIntents("goal_1");
    await settle();
    await settle();
    expect(cardButton("Re-triage").disabled).toBe(false);
    expect(text(card())).toContain("could not be checked");
  });

  test("a refusal is shown on the card in the server's sentence", async () => {
    await openGoal("int_1", (server) => {
      server.onRetriage = () =>
        refused({
          _tag: "TriageActionRefused",
          reason: "check_running",
          detail: "A triager is already checking this positive.",
        } as never);
    });
    click(cardButton("Re-triage"));
    await settle();
    await settle();
    expect(text(card()?.querySelector(".refusal") ?? null)).toBe(
      "A triager is already checking this positive.",
    );
  });

  test("a positive still with the triager says so and offers nothing to decide", async () => {
    await openGoal("int_2");
    const checking = document.querySelector(
      '[data-triage="tri_9"].triage-card',
    );
    expect(text(checking?.querySelector(".why") ?? null)).toBe(
      "The triager is checking this positive now. The intent stays open until it answers.",
    );
    expect(checking?.querySelectorAll("button.btn").length).toBe(0);
  });
});

describe("the triage records' summary when the newest check is a dismissal (F5 fix round 1, found live)", () => {
  test("a valid observation followed by a dismissed result reads '1 dismissed', never '1 dismissed, then dismissed'", async () => {
    const VALID = triageView({
      triageId: "tri_20",
      status: "valid",
      cause: null,
      decidedBy: "triager",
    });
    const RESULT_DISMISSED = triageView({
      triageId: "tri_21",
      subject: "result",
      status: "dismissed",
      cause: null,
      decidedBy: "triager",
      testedClaim: "Fact check confirmed: The limit is enforced.",
    });
    await openGoal("int_1", (fake) => {
      fake.onIntents = () =>
        ok({
          intents: [
            intentView({
              intentId: "int_1",
              question: "Can one tenant read another's invoice?",
              status: "open",
              attempts: 1,
              attemptList: [attempt({ triage: [VALID, RESULT_DISMISSED] })],
            }),
            CHECKING,
          ],
        });
    });
    expect(
      text(
        document.querySelector(
          'li[data-attempt="att_1"] [data-triage-records] summary',
        ),
      ),
    ).toBe("Triage · 2 checks · 1 dismissed");
  });
});

describe("the triage records' closing rule under your own dismissal (F5 review 2, N6)", () => {
  test("when the newest record is your dismissal, the rule about a worker fixing its evidence is not said: yours is final and none of the worker's three", async () => {
    const YOURS = triageView({
      triageId: "tri_30",
      status: "dismissed",
      cause: null,
      decidedBy: "operator",
      reason: "5010 is the owner's own cart.",
    });
    await openGoal("int_1", (fake) => {
      fake.onIntents = () =>
        ok({
          intents: [
            intentView({
              intentId: "int_1",
              question: "Can one tenant read another's invoice?",
              status: "open",
              attempts: 1,
              attemptList: [attempt({ triage: [DISMISSED_1, YOURS] })],
            }),
            CHECKING,
          ],
        });
    });
    const rules = [
      ...document.querySelectorAll(
        'li[data-attempt="att_1"] [data-triage-records] .rule',
      ),
    ].map((each) => text(each));
    expect(rules).toEqual([
      "You dismissed it, so it does not count. That is your decision, not one of the triager's 3 dismissals: the worker is not asked to fix its evidence.",
    ]);
  });
});

describe("an attempt's triage records (A9b K7)", () => {
  test("every positive is listed in order, numbered, with its verdict, n of 3 and the triager's reason; the rule is stated", async () => {
    await openGoal("int_1");
    const records = document.querySelector(
      'li[data-attempt="att_1"] [data-triage-records]',
    );
    expect(text(records?.querySelector("summary") ?? null)).toBe(
      "Triage · 3 checks · 2 dismissed, then pending · no proxy access",
    );
    expect(
      [...(records?.querySelectorAll(".record") ?? [])].map(
        (each) =>
          `${each.getAttribute("data-status") ?? ""}|${text(each.querySelector(".n"))}|${text(each.querySelector(".verdict"))}|${text(each.querySelector(".of"))}|${text(each.querySelector(".reason"))}`,
      ),
    ).toEqual([
      "dismissed|1|Triage · dismissed|1 of 3 in this attempt on these requests|Triager: Request 6204 was sent with bob's own session.",
      "dismissed|2|Triage · dismissed|2 of 3 in this attempt on these requests|Triager: The response body is alice's own invoice.",
      "pending|3|Triage · pending · no proxy access||Triager: The proxy MCP did not answer.",
    ]);
    expect(
      [...(records?.querySelectorAll(".next") ?? [])].map((each) => text(each)),
    ).toEqual([
      // Reworded each time: bit cannot say the worker fixed anything (Follow-ups L, fui R1-p1).
      "Worker 1 then sent a claim worded differently.",
      "Worker 1 then sent a claim worded differently.",
    ]);
    expect(text(records?.querySelector(".rule") ?? null)).toBe(
      "A worker may have up to 3 positives dismissed in one attempt on any of the same cited requests, however each claim is worded; a claim on requests of its own, such as a separate control, has its own count. After a third dismissal the worker records the claim as Inconclusive · triage dismissed and carries on.",
    );
    // Open, since there is something to read: a dismissal, and a pending one.
    expect((records as HTMLDetailsElement).open).toBe(true);
  });

  test("the same claim sent again says so, and whether it cited the same requests; a result's dismissal is counted apart (Follow-ups L, fui R1-p1)", async () => {
    const SAME = triageView({
      ...DISMISSED_1,
      triageId: "tri_11",
      testedClaim: "Alice can read Bob's invoice.",
    });
    const SAME_AGAIN = triageView({
      ...SAME,
      triageId: "tri_12",
      dismissal: 2,
      testedClaim: "alice can read bob's  invoice",
    });
    const OTHER_REQUESTS = triageView({
      ...SAME,
      triageId: "tri_13",
      status: "valid",
      dismissal: null,
      requests: [{ caidoId: "7001", kind: "sent", whyNotReplayed: null }],
    });
    const RESULT = triageView({
      ...DISMISSED_1,
      triageId: "tri_14",
      subject: "result",
      dismissal: 1,
    });
    await openGoal("int_1", (fake) => {
      fake.onIntents = () =>
        ok({
          intents: [
            intentView({
              intentId: "int_1",
              question: "Can one tenant read another's invoice?",
              status: "open",
              attempts: 1,
              attemptList: [
                attempt({
                  triage: [SAME, SAME_AGAIN, OTHER_REQUESTS, RESULT],
                }),
              ],
            }),
            CHECKING,
          ],
        });
    });
    const records = document.querySelector(
      'li[data-attempt="att_1"] [data-triage-records]',
    );
    expect(
      [...(records?.querySelectorAll(".record .of") ?? [])].map((each) =>
        text(each),
      ),
    ).toEqual([
      "1 of 3 in this attempt on these requests",
      "2 of 3 in this attempt on these requests",
      "1 of 3 for the result",
    ]);
    expect(
      [...(records?.querySelectorAll(".next") ?? [])].map((each) => text(each)),
    ).toEqual([
      "Worker 1 sent this claim again, citing the same requests.",
      "Worker 1 sent this claim again, citing other requests.",
    ]);
  });

  test("a dismissed positive is under its attempt and not among the observations, which show the cited requests and the triage state", async () => {
    await openGoal("int_1");
    const observations = [
      ...document.querySelectorAll(".observations .observation"),
    ].map((each) => text(each));
    expect(observations.length).toBe(1);
    expect(observations[0]).toContain("obs_000231_att_1");
    expect(observations[0]).toContain("Triage pending · no proxy access");
    expect(observations[0]).toContain(
      "Cited requests: 6204 (sent), 6120 (referenced: it deletes the invoice), 6230 (sent, identifies alice)",
    );
    expect(observations.join(" ")).not.toContain("first try");
  });
});

describe("who is being waited on (A9b K1b, A12)", () => {
  test("the intent's row says triage pending · waiting for you; one still with the triager says that instead", async () => {
    await openGoal("int_1");
    const asides = [...document.querySelectorAll(".status-cell")].map((each) =>
      text(each),
    );
    expect(
      asides.some((each) => each.includes("triage pending · waiting for you")),
    ).toBe(true);
    expect(
      asides.some((each) => each.includes("waiting for the triager")),
    ).toBe(true);
    expect(document.querySelectorAll("[data-triage-pending]").length).toBe(1);
  });

  test("the Intents tab carries the waiting count beside its total", async () => {
    await openGoal("int_1");
    const waiting = document.querySelector(".count.waiting");
    expect(text(waiting)).toBe("1");
    expect(waiting?.getAttribute("aria-label")).toBe("1 waiting for you");
    expect(waiting?.getAttribute("title")).toBe(
      "1 positive is waiting for triage: nothing else moves it",
    );
  });

  test("the attempt row carries Triage pending, and Waiting for the triager while its worker waits", async () => {
    await openGoal("int_1");
    expect(
      text(
        document.querySelector('li[data-attempt="att_1"] .triage-chip') ?? null,
      ),
    ).toBe("Triage pending");
    await openGoal("int_2");
    expect(
      text(
        document.querySelector('li[data-attempt="att_2"] .triage-chip') ?? null,
      ),
    ).toBe("Waiting for the triager");
  });

  test("the goal's attention line counts positives waiting for triage", () => {
    expect(
      attentionLine({
        openPlannerQuestions: 0,
        pendingCriticalActions: 0,
        triagePending: 1,
      }),
    ).toContain("1 positive waiting for triage");
    expect(
      attentionLine({
        openPlannerQuestions: 1,
        pendingCriticalActions: 0,
        triagePending: 2,
      }),
    ).toContain("2 positives waiting for triage");
    expect(
      attentionLine({ openPlannerQuestions: 1, pendingCriticalActions: 0 }),
    ).not.toContain("triage");
  });
});

/* ── Agent sessions: check sessions (A7 E9) ──────────────────────────────── */

const CHECK: AgentSessionView = agentSessionView({
  kind: "triager",
  key: "triager:trun_1",
  sessionId: "ses_tri_1",
  subject: "Can one tenant read another's invoice?",
  subjectId: "att_1",
  harnessInstanceId: "claude-code",
  model: "claude-haiku-4-5",
  startedAt: AT,
  state: "ended",
  definition: "Triager",
  group: "ended",
  check: {
    runId: "trun_1",
    triageId: "tri_1",
    attemptId: "att_1",
    observationId: null,
    verdict: "dismissed",
    cause: null,
    dismissal: 2,
    run: 1,
    runs: 1,
    claimPending: false,
  },
});

const openSessions = async (
  answer: (query: AgentSessionsRequest) => {
    sessions: AgentSessionView[];
    checks: number;
  },
  /** This server's harness instances; none unless a test needs a row's driver. */
  harnesses: readonly HarnessInstanceView[] = [],
): Promise<{ app: App; fake: FakeServer }> => {
  const fake = new FakeServer();
  fake.onAgentSessions = (_url, _target, query) => {
    const { sessions, checks } = answer(query ?? {});
    return ok(
      agentSessionsPage(sessions, {
        hidden: { running: 0, idle: 0, ended: 0, checks },
      }),
    );
  };
  fake.onHarnesses = () => ok([...harnesses]);
  const app = new App(fake, new FakeCountdown());
  app.password = "correct-horse";
  await app.connect();
  app.openTarget("acme-corp");
  await settle();
  app.toSection("agent-sessions");
  await settle();
  mounted.push(mountInto(Target, { app }));
  await settle();
  app.setAgentSessionsQuery({ tab: "all" });
  await settle();
  return { app, fake };
};

const pageReads = (fake: FakeServer): AgentSessionsRequest[] =>
  fake.calls
    .filter((call) => call.method === "agentSessions")
    .map((call) => call.args[2] as AgentSessionsRequest)
    // The rail's count reads are not the page's.
    .filter((query) => query.titles !== undefined);

describe("check sessions on Agent sessions (A7 E9)", () => {
  const answer = (query: AgentSessionsRequest) =>
    query.checks === true
      ? { sessions: [CHECK], checks: 0 }
      : { sessions: [], checks: 12 };

  test("Hide checks is on by default: the list is read without checks, and a quiet line says how many are hidden", async () => {
    const { fake } = await openSessions(answer);
    const toggle = [...document.querySelectorAll("button.checks")].at(0);
    expect(toggle?.getAttribute("aria-pressed")).toBe("true");
    expect(pageReads(fake).at(-1)?.checks).not.toBe(true);
    expect(text(document.querySelector(".checks-hidden"))).toBe(
      "12 check sessions are hidden. Show them",
    );
    expect(document.querySelectorAll(".rows .row-item").length).toBe(0);
  });

  test("Show them turns the toggle off, asks for checks, and the triager's row says its verdict", async () => {
    const { fake } = await openSessions(answer);
    click(document.querySelector(".checks-hidden button") as HTMLButtonElement);
    await settle();
    await settle();
    expect(pageReads(fake).at(-1)?.checks).toBe(true);
    expect(
      [...document.querySelectorAll("button.checks")]
        .at(0)
        ?.getAttribute("aria-pressed"),
    ).toBe("false");
    expect(document.querySelector(".checks-hidden")).toBeNull();
    const row = text(document.querySelector(".rows .row-item"));
    expect(row).toContain("Dismissed · 2 of 3");
    expect(row).toContain("Triager");
  });

  test("a check row opens its session on the page, to read and not to message: the claim, the verdict, no box, and a way back", async () => {
    const { fake } = await openSessions(() => ({
      sessions: [CHECK],
      checks: 0,
    }));
    expect(
      document.querySelector(".rows .row-item a.row")?.getAttribute("href"),
    ).toBe("/t/acme-corp/agent-sessions/triage/trun_1");
    click(document.querySelector(".rows .row-item a.row") as HTMLElement);
    await settle();
    await settle();
    expect(calls(fake, "triageSession")[0]?.args.slice(1)).toEqual([
      "acme-corp",
      "trun_1",
    ]);
    const panel = document.querySelector(".check");
    expect(panel?.getAttribute("data-run")).toBe("trun_1");
    expect(text(panel?.querySelector(".asked-label") ?? null)).toBe(
      "From bit · what to check",
    );
    expect(text(panel?.querySelector(".verdict-word") ?? null)).toBe("Valid");
    // No box: a triager judges one claim and ends.
    expect(panel?.querySelector("textarea")).toBeNull();
    expect(text(panel)).toContain("Triager sessions can't be messaged");
    // "Read-only" is said of no check session (F4 review 1, M1): whether a triager could
    // only read is its harness's, and this one's harness is not known to the page.
    expect(text(panel)).not.toContain("Read-only");
    expect(
      panel?.querySelector('[data-warning="triager-unconfined"]'),
    ).toBeNull();
    click(panel?.querySelector("button.back") as HTMLButtonElement);
    await settle();
    expect(document.querySelector(".check")).toBeNull();
    expect(document.querySelectorAll(".rows .row-item").length).toBe(1);
  });

  test("a run that could not check says the intent waits on you only while its claim is still unsettled (F4 review 1, N4)", () => {
    const couldnt = (claimPending: boolean, runs = 1) =>
      checkLine({
        state: "ended",
        check: {
          ...CHECK.check!,
          verdict: "couldnt_check",
          cause: "proxy_unreachable",
          dismissal: null,
          runs,
          claimPending,
        },
      });
    expect(couldnt(true)).toEqual({
      text: "Couldn't check · no proxy access · the intent waits on you",
      tone: "warning",
      mark: "unchecked",
    });
    // A later run settled the claim: run 1's row stops asking, and stops being in colour.
    expect(couldnt(false, 2)).toEqual({
      text: "Couldn't check · no proxy access · settled since · run 1 of 2",
      tone: "muted",
      mark: "unchecked",
    });
  });

  test("a running check of a result says so, never naming the observation the result rests on (F5 review 1, L1)", () => {
    const live = (subject?: "result") =>
      checkLine({
        state: "live",
        check: {
          ...CHECK.check!,
          observationId: "obs_000300_att_3",
          ...(subject === undefined ? {} : { subject }),
        },
      }).text;
    expect(live("result")).toBe(
      "Checking the result an attempt ended with against the requests its positives cite",
    );
    expect(live()).toBe(
      "Checking obs_000300_att_3 against the requests it cites",
    );
  });

  test("the agent filter's heading for checks promises nothing about what a check can do (F4 review 1, M1)", async () => {
    await openSessions(answer);
    const group = document.querySelector(".agent-filter optgroup");
    expect(group?.getAttribute("label")).toBe("Checks");
    // The report reviewer joined the triager under it (findings loop F6b-2).
    expect(
      [...(group?.querySelectorAll("option") ?? [])]
        .map((option) => text(option))
        .join(" | "),
    ).toBe("Triager | Report reviewer");
  });

  test("a check that ran on Pi carries no not-confined warning under its header, nor a full-access mark on its row: it is confined there too (Follow-ups H)", async () => {
    const PI = harnessInstance({
      instanceId: "pi-main",
      driver: "pi",
      displayName: "Pi",
      isDefault: false,
    });
    const { fake } = await openSessions(
      () => ({
        // The server marks a session from the one map, which no longer marks a Pi check.
        sessions: [
          { ...CHECK, harnessInstanceId: "pi-main", fullAccess: false },
        ],
        checks: 0,
      }),
      [PI, harnessInstance()],
    );
    const row = document.querySelector(".rows .row-item");
    expect(row?.querySelector(".full-access")).toBeNull();
    for (const driver of ["pi", "claude-code"]) {
      fake.onTriageSession = (_b, targetId, runId) => {
        const view = triageSessionView({ targetId, runId });
        return ok({
          ...view,
          run: { ...view.run, instanceId: "pi-main", driver },
        });
      };
      click(document.querySelector(".rows .row-item a.row") as HTMLElement);
      await settle();
      await settle();
      const panel = document.querySelector(".check");
      expect(panel?.getAttribute("data-run")).toBe("trun_1");
      expect(panel?.querySelector("[data-warning]")).toBeNull();
      expect(text(panel)).not.toContain("not confined");
      expect(text(panel)).not.toContain("running commands");
      click(panel?.querySelector("button.back") as HTMLButtonElement);
      await settle();
    }
  });
});
