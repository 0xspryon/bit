/**
 * An intent's Attempts block (A9 H4b/H4g), pinned where review 1 of bug-forge C1 found
 * mutants surviving (fix 1, L4): Resume is offered only while the goal runs, the next worker
 * still to come is drawn as "Next · Queued", and the newest handoff summary is open.
 */
import { afterEach, describe, expect, test } from "bun:test";

import type { GoalStatus, IntentView } from "@bit/contracts";

import { App } from "../../src/lib/app.svelte";
import Target from "../../src/lib/screens/Target.svelte";
import { FakeCountdown } from "../fakeCountdown";
import {
  FakeServer,
  goalView,
  harnessInstance,
  intentView,
  ok,
} from "../fakeServer";
import { mountInto, settle, type Mounted } from "./dom";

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
  status: "interrupted",
  chainIndex: 0,
  pill: { harness: null, model: "claude-haiku-4-5", thinking: null },
  definitionId: "worker",
  harnessSessionId: "ses_1",
  startedAt: AT,
  endedAt: AT + 60_000,
  result: null,
  observationCount: 0,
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

const worker = (model: string): IntentView["chain"][number] => ({
  definitionId: "worker",
  pill: { harness: null, model, thinking: null },
  from: "stage",
  stage: 1,
});

/** Worker 1 stopped by the operator; Worker 2 still to come. */
const STOPPED = intentView({
  intentId: "int_1",
  question: "Does the cart trust the price field?",
  status: "open",
  attempts: 1,
  chain: [worker("claude-haiku-4-5"), worker("gpt-5.6-luna")],
  attemptList: [
    attempt({
      attemptId: "att_1",
      stop: { reason: "looping", at: AT + 60_000, by: "operator" },
    }),
  ],
});

/** Two workers, each of whom left a handoff summary. */
const HANDED = intentView({
  intentId: "int_2",
  question: "Does the coupon endpoint replay a used code?",
  status: "completed_inconclusive",
  attempts: 2,
  chain: [worker("claude-haiku-4-5"), worker("gpt-5.6-luna")],
  attemptList: [
    attempt({
      attemptId: "att_a",
      number: 1,
      status: "succeeded",
      result: "inconclusive",
      handoff: {
        state: "stored",
        summary: "First worker's notes.",
        reason: null,
      },
    }),
    attempt({
      attemptId: "att_b",
      number: 2,
      chainIndex: 1,
      status: "succeeded",
      result: "inconclusive",
      handoff: {
        state: "stored",
        summary: "Second worker's notes.",
        reason: null,
      },
    }),
  ],
});

/**
 * bug-forge C4: attempt 1 Paused, attempt 2 reopened its session and was Paused again,
 * attempt 3 could not reopen it and started fresh.
 */
const REOPENED = intentView({
  intentId: "int_3",
  question: "Does the refund endpoint double-credit?",
  status: "claimed",
  attempts: 3,
  chain: [worker("claude-haiku-4-5")],
  attemptList: [
    attempt({
      attemptId: "att_p",
      number: 1,
      pill: {
        harness: "claude-code",
        model: "claude-haiku-4-5",
        thinking: null,
      },
      resumedAs: { attemptId: "att_q", number: 2 },
    }),
    attempt({
      attemptId: "att_q",
      number: 2,
      // What ran: the resolved instance, as the server sends it (`attemptPill`).
      pill: {
        harness: "claude-code",
        model: "claude-haiku-4-5",
        thinking: null,
      },
      resumedFrom: "att_p",
      continuesAttempt: { attemptId: "att_p", number: 1 },
    }),
    attempt({
      attemptId: "att_r",
      number: 3,
      status: "running",
      endedAt: null,
      resumedFrom: "att_q",
      reopenRefused: "Pi no longer holds session ses_1: its file is gone",
    }),
  ],
});

/** Claude Code first (the server's default instance), then Pi: the C4 dialog tests'. */
const INSTANCES = [
  harnessInstance(),
  harnessInstance({ instanceId: "pi", displayName: "Pi", isDefault: false }),
];

const open = async (
  status: GoalStatus,
  intentId: string,
  over: {
    readonly instances?: typeof INSTANCES;
    readonly reopened?: IntentView;
  } = {},
): Promise<App> => {
  const fake = new FakeServer();
  const goal = goalView({ goalId: "goal_1", status });
  fake.onGoals = () => ok({ goals: [goal] });
  fake.onGoal = () => ok(goal);
  // Other tests draw pills with no instance list, as "Server default".
  fake.onHarnesses = () => ok(over.instances ?? []);
  fake.onIntents = () =>
    ok({ intents: [STOPPED, HANDED, over.reopened ?? REOPENED] });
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
  return app;
};

const attemptRow = (attemptId: string): Element | null =>
  document.querySelector(`li[data-attempt="${attemptId}"]`);

describe("an intent's attempts (A9 H4b/H4g)", () => {
  test("a stopped attempt offers Resume while the goal runs", async () => {
    await open("running", "int_1");
    const row = attemptRow("att_1");
    // Its own menu: View transcript and Resume with the next worker.
    expect(row?.querySelector(".attempt-menu")).not.toBeNull();
    expect(row?.querySelector("a.transcript-link")).toBeNull();
  });

  test("a paused goal's stopped attempt offers its transcript only, no Resume", async () => {
    await open("paused", "int_1");
    const row = attemptRow("att_1");
    expect(row?.querySelector(".attempt-menu")).toBeNull();
    expect(text(row?.querySelector("a.transcript-link") ?? null)).toBe(
      "Transcript",
    );
  });

  test("the worker still to come is drawn first, as Next · Queued", async () => {
    await open("running", "int_1");
    const next = document.querySelector(".attempts .next-row");
    expect(text(next)).toBe(
      "Next Queued Worker 2 · Server default › gpt-5.6-luna",
    );
  });

  test("the newest handoff summary is open, older ones folded", async () => {
    await open("running", "int_2");
    const folds = [
      ...document.querySelectorAll<HTMLDetailsElement>("details.handoff"),
    ].map(
      (each) => `${text(each.querySelector(".body"))}:${String(each.open)}`,
    );
    expect(folds).toEqual([
      "Second worker's notes.:true",
      "First worker's notes.:false",
    ]);
  });
});

describe("cut cells are whole on hover (bug-forge C1 fix 1, L6)", () => {
  test("a worker's thinking and an attempt's worker pill carry their full text as a title", async () => {
    await open("running", "int_1");
    const worker = document.querySelector(".workers .worker");
    expect(worker?.querySelector(".thinking")?.getAttribute("title")).toBe(
      text(worker?.querySelector(".thinking") ?? null),
    );
    expect(
      attemptRow("att_1")?.querySelector(".who")?.getAttribute("title"),
    ).toBe("Stopped by you · Worker 1 · Server default › claude-haiku-4-5");
  });
});

describe("one session, several attempts, on their cards (bug-forge C4)", () => {
  test("a reopened attempt continues its attempt in the same session; the one it continues says it was resumed so; a fallback says it started fresh and why", async () => {
    await open("running", "int_3");
    expect(text(attemptRow("att_p"))).toContain(
      "Resumed as attempt 2 in the same session.",
    );
    expect(text(attemptRow("att_q"))).toContain(
      "continues attempt 1 in the same session",
    );
    expect(text(attemptRow("att_q"))).not.toContain("resumed from attempt 1");
    expect(text(attemptRow("att_r"))).toContain("resumed from attempt 2");
    expect(
      text(attemptRow("att_r")?.querySelector(".started-fresh") ?? null),
    ).toBe(
      "Started fresh: the paused session could not be reopened — Pi no longer holds session ses_1: its file is gone.",
    );
    expect(
      text(attemptRow("att_q")?.querySelector(".started-fresh") ?? null),
    ).toBe("");
  });

  test("Resume's dialog says when the same worker reopens the attempt's own session, and when a fresh one starts", async () => {
    const app = await open("running", "int_3", { instances: INSTANCES });
    app.openIntentDialog({
      kind: "resume",
      intentId: "int_3",
      attemptId: "att_q",
    });
    await settle();
    expect(text(document.querySelector(".reopens"))).toBe(
      "Worker 1 reopens attempt 2's session as a new attempt: it keeps its whole conversation. If the harness no longer holds the session, it starts fresh from the handoff summary.",
    );
    app.closeIntentDialog();
    await settle();
    // A stopped attempt is never reopened, even by its own worker: the handoff, as before.
    app.openIntentDialog({
      kind: "resume",
      intentId: "int_1",
      attemptId: "att_1",
    });
    app.intentDialogWorker = 0;
    await settle();
    expect(document.querySelector(".reopens")).toBeNull();
    expect(text(document.querySelector("#intent-dialog-form"))).toContain(
      "A new attempt continues from attempt 1: it gets the Next-worker handoff brief",
    );
  });

  test("the dialog's guess matches the server's check: a worker pill on the default reopens only while the default is the instance the attempt ran on (bug-forge C4 fix 1, N2)", async () => {
    const reopensFor = async (over: Parameters<typeof open>[2]) => {
      const app = await open("running", "int_3", {
        instances: INSTANCES,
        ...over,
      });
      app.openIntentDialog({
        kind: "resume",
        intentId: "int_3",
        attemptId: "att_q",
      });
      await settle();
      const shown = document.querySelector(".reopens") !== null;
      app.closeIntentDialog();
      for (const each of mounted) each.destroy();
      mounted = [];
      return shown;
    };
    // The default is Claude Code, where it ran: the server reopens, and so says the dialog.
    expect(await reopensFor({})).toBe(true);
    // The default moved to Pi since: the server resolves the pill to Pi and starts fresh.
    expect(await reopensFor({ instances: [...INSTANCES].reverse() })).toBe(
      false,
    );
    // The intent suggests Pi, which this server configures: the pill resolves to Pi.
    expect(
      await reopensFor({
        reopened: {
          ...REOPENED,
          suggestion: { instanceId: "pi", model: null, modelOptions: null },
        },
      }),
    ).toBe(false);
    // A suggestion this server does not configure falls back to the default, as the server's.
    expect(
      await reopensFor({
        reopened: {
          ...REOPENED,
          suggestion: { instanceId: "gone", model: null, modelOptions: null },
        },
      }),
    ).toBe(true);
    // A suggested instance that is configured but not ready resolves to the default, as the
    // server's choice does (bug-forge E, C4 review 2 N3).
    expect(
      await reopensFor({
        instances: [INSTANCES[0]!, { ...INSTANCES[1]!, ready: false }],
        reopened: {
          ...REOPENED,
          suggestion: { instanceId: "pi", model: null, modelOptions: null },
        },
      }),
    ).toBe(true);
    // The pause held att_q on the operator's own pick of Pi: the same worker resumes it on
    // Pi, so it starts fresh — and a held pick of Claude Code reopens even with Pi default.
    expect(
      await reopensFor({
        reopened: {
          ...REOPENED,
          pauseHeld: {
            resumeFrom: "att_q",
            workerIndex: 0,
            pickInstanceId: "pi",
          },
        },
      }),
    ).toBe(false);
    expect(
      await reopensFor({
        instances: [...INSTANCES].reverse(),
        reopened: {
          ...REOPENED,
          pauseHeld: {
            resumeFrom: "att_q",
            workerIndex: 0,
            pickInstanceId: "claude-code",
          },
        },
      }),
    ).toBe(true);
    // An attempt that recorded no instance is a match for none.
    expect(
      await reopensFor({
        reopened: {
          ...REOPENED,
          attemptList: REOPENED.attemptList.map((each) =>
            each.attemptId === "att_q"
              ? { ...each, pill: { ...each.pill, harness: null } }
              : each,
          ),
        },
      }),
    ).toBe(false);
  });
});

describe("why an attempt is inconclusive, beside its chip (findings loop F1)", () => {
  /** Worker 1 ended before reasons existed; Worker 2 named one, and so the intent has it. */
  const NAMED: IntentView = {
    ...HANDED,
    inconclusiveReason: "rate_limited",
    attemptList: HANDED.attemptList.map((each) =>
      each.attemptId === "att_b"
        ? {
            ...each,
            // The details read the goal's observations only for an intent that has some.
            observationCount: 1,
            end: {
              verdict: "inconclusive" as const,
              inconclusiveReason: "rate_limited" as const,
              reason: "429 from the third request on.",
              summary: "Second worker's notes.",
              at: AT + 50_000,
            },
          }
        : {
            ...each,
            observationCount: 1,
            end: {
              verdict: "inconclusive" as const,
              reason: "Could not tell.",
              summary: "First worker's notes.",
              at: AT + 50_000,
            },
          },
    ),
  };

  const openNamed = async (): Promise<void> => {
    const fake = new FakeServer();
    const goal = goalView({ goalId: "goal_1", status: "running" });
    fake.onGoals = () => ok({ goals: [goal] });
    fake.onGoal = () => ok(goal);
    fake.onHarnesses = () => ok([]);
    fake.onIntents = () => ok({ intents: [NAMED] });
    fake.onGoalObservations = () =>
      ok({
        observations: [
          {
            observationId: "obs_000001_att_b",
            intentId: "int_2",
            testedClaim: "A used code is refused.",
            resultLine: null,
            outcome: "inconclusive",
            inconclusiveReason: "tooling_failure",
            untestedDimensions: [],
            attemptId: "att_b",
            assets: [],
          },
          {
            observationId: "obs_000002_att_a",
            intentId: "int_2",
            testedClaim: "An older one, recorded without a reason.",
            resultLine: null,
            outcome: "inconclusive",
            untestedDimensions: [],
            attemptId: "att_a",
            assets: [],
          },
        ],
      });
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
    app.intentExpanded = "int_2";
    await settle();
    // The details load the goal's observations once mounted.
    await new Promise((resolve) => setTimeout(resolve, 30));
    await settle();
  };

  test("the attempt's row says the reason in its own cell beside the chip, before its worker; the chip keeps its word", async () => {
    await openNamed();
    const named = attemptRow("att_b");
    expect(text(named?.querySelector(".chip") ?? null)).toBe("? Inconclusive");
    expect(text(named?.querySelector(".why") ?? null)).toBe("Rate-limited");
    expect(named?.querySelector(".why")?.getAttribute("title")).toBe(
      "Rate-limited",
    );
    // In reading order: label, chip, reason, worker.
    expect(text(named?.querySelector(".attempt-row") ?? null)).toStartWith(
      "Attempt 2 ? Inconclusive Rate-limited Worker 2 · Server default › claude-haiku-4-5",
    );
    expect(text(named?.querySelector(".who") ?? null)).toBe(
      "Worker 2 · Server default › claude-haiku-4-5",
    );
    // Under the row, the same reason on its own line: what a narrow page shows instead
    // of the cell (the stylesheet shows one of the two).
    expect(text(named?.querySelector(".under .why-line") ?? null)).toBe(
      "Inconclusive: Rate-limited",
    );
    // An end without a reason is drawn exactly as before: no such cell, no such line.
    const plain = attemptRow("att_a");
    expect(text(plain?.querySelector(".chip") ?? null)).toBe("? Inconclusive");
    expect(plain?.querySelector(".why")).toBeNull();
    expect(plain?.querySelector(".why-line")).toBeNull();
    expect(text(plain?.querySelector(".attempt-row") ?? null)).toStartWith(
      "Attempt 1 ? Inconclusive Worker 1 · Server default › claude-haiku-4-5",
    );
    expect(plain?.querySelector(".who")?.getAttribute("title")).toBe(
      "Worker 1 · Server default › claude-haiku-4-5",
    );
  });

  test("the intent's status box and its observations say it too; an observation without a reason says its outcome alone", async () => {
    await openNamed();
    expect(text(document.querySelector(".box.completed_inconclusive"))).toBe(
      "Completed · Inconclusive · Rate-limited — its workers ran out without a positive or a clear negative, under the conditions its attempts recorded.",
    );
    expect(
      text(
        document
          .getElementById("observation-obs_000001_att_b")
          ?.querySelector(".observation-head") ?? null,
      ),
    ).toBe("obs_000001_att_b inconclusive · Tooling failure attempt 2");
    expect(
      text(
        document
          .getElementById("observation-obs_000002_att_a")
          ?.querySelector(".observation-head") ?? null,
      ),
    ).toBe("obs_000002_att_a inconclusive attempt 1");
  });
});
