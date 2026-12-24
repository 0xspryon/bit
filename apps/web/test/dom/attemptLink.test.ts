/**
 * The Worker transcript (bug-forge C3, A12 W1–W4), from a link to the words on the screen.
 *
 * An attempt's page lives under its goal, on the Intents tab:
 * `/t/<t>/goals/<g>/intents/<i>/attempts/<a>`, with the crumbs `Goals › goal › Intents ›
 * intent › Attempt N · Worker N`. An older `/t/<t>/attempts/<a>` link lands on it. The header
 * names the worker, its chip and time, with a sub-line and a ⋯ menu; the stream has no start
 * or end markers; messages from the goal chat and the planner are bubbles like the
 * operator's; `end_attempt` is a card, last; the composer messages a running worker and is
 * disabled once the attempt ended or winds down.
 *
 * Strings only: never a node or an array of nodes in an assertion (AGENTS.md).
 */
import { afterEach, describe, expect, test } from "bun:test";

import type {
  AttemptNarration,
  IntentAttemptView,
  LiveItem,
} from "@bit/contracts";

import { App } from "../../src/lib/app.svelte";
import Target from "../../src/lib/screens/Target.svelte";
import TitleBar from "../../src/lib/components/TitleBar.svelte";
import { applyPlace, parsePath, pathOf, placeOf } from "../../src/lib/place";
import { FakeCountdown } from "../fakeCountdown";
import {
  FakeServer,
  attemptNarration,
  AT,
  goalView,
  intentView,
  liveActivity,
  liveCursor,
  liveItem,
  ok,
  replayItem,
} from "../fakeServer";
import { mountInto, settle, type Mounted } from "./dom";

let mounted: Mounted[] = [];
afterEach(() => {
  for (const each of mounted) each.destroy();
  mounted = [];
});

const ATTEMPT = "att_7";
const LINK = "/t/acme-corp/attempts/att_7";
const PAGE = "/t/acme-corp/goals/goal_1/intents/intent-1/attempts/att_7";
const QUESTION = "Does the login form trust the role field?";

const text = (): string =>
  (document.body.textContent ?? "").replace(/\s+/g, " ");
const page = () => document.querySelector(".attempt-page");
const thread = (): string =>
  (page()?.querySelector("ol.groups")?.textContent ?? "").replace(/\s+/g, " ");

const attemptOf = (
  over: Partial<IntentAttemptView> = {},
): IntentAttemptView => ({
  attemptId: ATTEMPT,
  number: 1,
  status: "succeeded",
  chainIndex: 0,
  pill: { harness: null, model: "claude-haiku-4-5", thinking: null },
  definitionId: "race-conditions",
  harnessSessionId: "ses_1",
  startedAt: AT - 120_000,
  endedAt: AT,
  result: "negative",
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

/** The app signed in, the shell up, the server answering about one attempt; then the link. */
const arrived = async (
  input: {
    readonly narration?: Partial<AttemptNarration>;
    readonly attempt?: Partial<IntentAttemptView>;
    /** Further attempts of the intent, after it. */
    readonly more?: readonly IntentAttemptView[];
    readonly chain?: number;
    readonly link?: string;
    readonly arrange?: (fake: FakeServer) => void;
  } = {},
): Promise<{ app: App; fake: FakeServer }> => {
  const fake = new FakeServer();
  fake.onAttemptNarration = () =>
    ok(
      attemptNarration({
        attemptId: ATTEMPT,
        goalId: "goal_1",
        intentId: "intent-1",
        source: "harness",
        ephemeral: true,
        note: "From Pi.",
        items: [
          replayItem(1, "turn.reply", "read the login form", {
            attemptId: ATTEMPT,
          }),
        ],
        ...input.narration,
      }),
    );
  fake.onGoals = () =>
    ok({ goals: [goalView({ goalId: "goal_1", status: "running" })] });
  fake.onIntents = () =>
    ok({
      intents: [
        intentView({
          intentId: "intent-1",
          question: QUESTION,
          status: "claimed",
          attempts: 1,
          chain: Array.from({ length: input.chain ?? 1 }, () => ({
            definitionId: "worker",
            pill: { harness: null, model: "claude-haiku-4-5", thinking: null },
            from: "default" as const,
            stage: null,
          })),
          attemptList: [attemptOf(input.attempt), ...(input.more ?? [])],
        }),
      ],
    });
  input.arrange?.(fake);
  const app = new App(fake, new FakeCountdown());
  app.password = "correct-horse";
  await app.connect();
  mounted.push(mountInto(TitleBar, { app }));
  mounted.push(mountInto(Target, { app }));
  await settle();
  // What the route does with a held place once there is a session: parse, and apply.
  await applyPlace(app, parsePath(input.link ?? LINK));
  await settle();
  await settle();
  return { app, fake };
};

describe("the worker transcript's place (A12 W1)", () => {
  test("an older link opens the attempt's page under its goal, on the Intents tab, with its own path and crumbs", async () => {
    const { app, fake } = await arrived();
    expect(app.navItem).toBe("goals");
    expect(app.openGoalId).toBe("goal_1");
    expect(app.openGoalTab).toBe("intents");
    expect(app.attemptPageOpen).toBe(true);
    expect(fake.countOf("attemptNarration")).toBe(1);
    expect(pathOf(placeOf(app))).toBe(PAGE);
    // The goal's frame around it: its tab bar with Intents selected.
    expect(
      document.querySelector('[role="tab"][aria-selected="true"]')
        ?.textContent ?? "",
    ).toContain("Intents");
    // Goals › goal › Intents › intent › Attempt 1 · Worker 1.
    const crumbs = (
      document.querySelector("header.titlebar")?.textContent ?? ""
    ).replace(/\s+/g, " ");
    expect(crumbs).toContain(`Intents ${QUESTION} Attempt 1 · Worker 1`);
  });

  test("its own path lands on it too, and Back to the intent opens the intent's own page with the attempt in view", async () => {
    const { app } = await arrived({ link: PAGE });
    expect(app.attemptPageOpen).toBe(true);
    const back = document.querySelector<HTMLAnchorElement>(
      ".attempt-page a.back",
    );
    expect(back?.getAttribute("href")).toBe(
      "/t/acme-corp/goals/goal_1/intents/intent-1",
    );
    back?.click();
    await settle();
    expect(app.attemptPageOpen).toBe(false);
    expect(pathOf(placeOf(app))).toBe(
      "/t/acme-corp/goals/goal_1/intents/intent-1",
    );
    expect(document.activeElement?.getAttribute("data-attempt")).toBe(ATTEMPT);
    expect(page()).toBeNull();
  });
});

describe("the header and its menu (A12 W1, W3)", () => {
  test("a running attempt: worker, Running, time; claimed … ago; Stop worker… offered", async () => {
    await arrived({
      attempt: { status: "running", endedAt: null, result: null },
    });
    const head = (
      page()?.querySelector("header.head")?.textContent ?? ""
    ).replace(/\s+/g, " ");
    expect(head).toContain("Worker 1");
    expect(head).toContain("Running");
    expect(head).toContain(`Attempt 1 on ${QUESTION} · claimed`);
    expect(head).not.toContain("ended");
    page()
      ?.querySelector<HTMLButtonElement>("header.head button[aria-haspopup]")
      ?.click();
    await settle();
    const stop = [...document.querySelectorAll('[role="menuitem"]')].find(
      (item) => item.textContent?.includes("Stop worker…") === true,
    );
    expect((stop as HTMLButtonElement | undefined)?.disabled).toBe(false);
    expect(text()).toContain("Resume in another worker…");
  });

  test("a finished attempt: its outcome chip, ran …, ended HH:MM and why; Stop worker… disabled", async () => {
    await arrived({
      attempt: {
        stop: {
          reason: "Premise disproven",
          at: AT,
          by: "planner",
        },
      },
    });
    const head = (
      page()?.querySelector("header.head")?.textContent ?? ""
    ).replace(/\s+/g, " ");
    expect(head).toContain("Worker 1 Stopped by planner");
    expect(head).toContain("ran 2 min");
    expect(head).toMatch(/· ended \d\d:\d\d · Premise disproven/u);
    page()
      ?.querySelector<HTMLButtonElement>("header.head button[aria-haspopup]")
      ?.click();
    await settle();
    const stop = [...document.querySelectorAll('[role="menuitem"]')].find(
      (item) => item.textContent?.includes("Stop worker…") === true,
    );
    expect((stop as HTMLButtonElement | undefined)?.disabled).toBe(true);
  });
});

describe("the session's compactions on the page (findings loop PC)", () => {
  const line = () => page()?.querySelector("header.head [data-compaction]");
  const words = () => (line()?.textContent ?? "").replace(/\s+/g, " ").trim();

  test("the header says how often the session compacted and the two settings the attempt started under", async () => {
    await arrived({
      attempt: {
        status: "running",
        endedAt: null,
        result: null,
        compaction: {
          count: 2,
          resendState: true,
          handOffAfter: 5,
          handOffAskedAt: null,
        },
      },
    });
    expect(words()).toBe(
      "Compactions: 2 · Re-send state: on · Hand off after: 5",
    );
    expect(line()?.getAttribute("title")).toBe(
      "How often its harness compacted this session, and the goal's two compaction settings as they stood when the attempt started.",
    );
  });

  test("once bit asked the worker to hand off the line says so, and its title says after which compaction", async () => {
    await arrived({
      attempt: {
        compaction: {
          count: 2,
          resendState: false,
          handOffAfter: 2,
          handOffAskedAt: AT - 60_000,
        },
      },
    });
    expect(words()).toBe(
      "Compactions: 2 · Re-send state: off · Hand off after: 2 (asked)",
    );
    const title = line()?.getAttribute("title") ?? "";
    expect(
      title.startsWith(
        "bit first asked this worker to hand off at its compaction ",
      ),
    ).toBe(true);
    // Since when it was asked, said once its session has a request, and the goal's number
    // (PC fix 1, n1; fix 2, R2-9).
    expect(
      title.endsWith(
        ": its goal hands an attempt off after 2 compactions, and its session has taken the request.",
      ),
    ).toBe(true);
  });

  test("no line for an attempt with nothing to say: none from the server, or never compacted and started before the settings", async () => {
    await arrived();
    expect(line() === null || line() === undefined).toBe(true);
    for (const each of mounted) each.destroy();
    mounted = [];
    await arrived({
      attempt: {
        compaction: {
          count: 0,
          resendState: null,
          handOffAfter: null,
          handOffAskedAt: null,
        },
      },
    });
    expect(line() === null || line() === undefined).toBe(true);
  });

  test("a live compacted marker of an attempt re-reads the intents, so the count moves while the page is open", async () => {
    const { fake } = await arrived({
      attempt: { status: "running", endedAt: null, result: null },
    });
    fake.watch.send(liveCursor({ sequence: 0, caughtUp: true }));
    await settle();
    const before = fake.countOf("intents");
    fake.onIntents = () =>
      ok({
        intents: [
          intentView({
            intentId: "intent-1",
            question: QUESTION,
            status: "claimed",
            attempts: 1,
            attemptList: [
              attemptOf({
                status: "running",
                endedAt: null,
                result: null,
                compaction: {
                  count: 1,
                  resendState: true,
                  handOffAfter: 5,
                  handOffAskedAt: null,
                },
              }),
            ],
          }),
        ],
      });
    // Any other harness note re-reads nothing.
    fake.watch.send(
      liveActivity({
        id: "activity:7",
        kind: "turn.other",
        headline: "interrupted",
        body: "",
        attemptId: ATTEMPT,
      }),
    );
    await settle();
    expect(fake.countOf("intents")).toBe(before);
    fake.watch.send(
      liveActivity({
        id: "activity:8",
        kind: "turn.other",
        headline: "compacted",
        body: "what the harness kept",
        attemptId: ATTEMPT,
      }),
    );
    await settle();
    await settle();
    expect(fake.countOf("intents")).toBe(before + 1);
    expect(words()).toBe(
      "Compactions: 1 · Re-send state: on · Hand off after: 5",
    );
  });
});

describe("the stream (A12 W1–W3)", () => {
  test("no start or end markers: the run's own records are left out, the rest kept in time order", async () => {
    const record = (n: number, kind: string, headline: string, ms: number) =>
      liveItem({
        id: `record:evt-${String(n)}`,
        sequence: n,
        kind,
        headline,
        body: `${headline} body`,
        at: AT + ms,
        attemptId: ATTEMPT,
        outcome: null,
      });
    await arrived({
      narration: {
        items: [
          replayItem(1, "turn.reply", "read the login form", {
            attemptId: ATTEMPT,
            at: AT + 2_000,
          }),
        ],
        records: [
          record(1, "run.started", "Run started", 0),
          record(2, "observation.recorded", "Observation recorded", 3_000),
          record(3, "run.settled", "Run settled", 6_000),
        ],
      },
    });
    const said = thread();
    expect(said).toContain("read the login form");
    expect(said).not.toContain("Run started");
    expect(said).not.toContain("Run settled");
    expect(said).toContain("Observation recorded");
  });

  test("the goal chat's and the planner's messages are bubbles with only their time; the operator's says You", async () => {
    const bubble = (n: number, headline: string, body: string): LiveItem =>
      replayItem(n, "turn.operator", body, {
        attemptId: ATTEMPT,
        headline,
        at: AT + n * 1_000,
      });
    await arrived({
      narration: {
        items: [
          bubble(1, "Goal chat", "Goal chat: Change one memo."),
          replayItem(2, "turn.reply", "Doing that now.", {
            attemptId: ATTEMPT,
            at: AT + 2_000,
          }),
          bubble(3, "You", "Try the memo route first."),
          replayItem(4, "turn.reply", "Memo route first.", {
            attemptId: ATTEMPT,
            at: AT + 4_000,
          }),
          bubble(5, "Planner", "Planner: Stopping you now."),
        ],
      },
    });
    const bubbles = [...(page()?.querySelectorAll(".you") ?? [])].map((each) =>
      (each.textContent ?? "").replace(/\s+/g, " ").trim(),
    );
    expect(bubbles).toHaveLength(3);
    expect(bubbles[0]).toMatch(/^Goal chat: Change one memo\. \d\d:\d\d/u);
    expect(bubbles[0]).not.toContain("You");
    expect(bubbles[1]).toMatch(/^Try the memo route first\. You · \d\d:\d\d/u);
    expect(bubbles[2]).toMatch(/^Planner: Stopping you now\. \d\d:\d\d/u);
    // The planner's stop is the last thing in the stream (W3).
    expect(thread().trim().endsWith("Stopping you now.")).toBe(false);
    expect(thread().lastIndexOf("Planner: Stopping you now.")).toBeGreaterThan(
      thread().lastIndexOf("Memo route first."),
    );
  });

  test("a constraint notice is a bubble of its own, led by Constraints and with only its time, as a steer's is (ST3c, item 14)", async () => {
    await arrived({
      narration: {
        items: [
          replayItem(1, "turn.reply", "Looking at the users API.", {
            attemptId: ATTEMPT,
            at: AT + 1_000,
          }),
          replayItem(
            2,
            "turn.operator",
            "Constraints: Now applies to you:\nOn the whole target:\n- [con_x · policy] No DELETE.",
            { attemptId: ATTEMPT, headline: "Constraints", at: AT + 2_000 },
          ),
        ],
      },
    });
    const bubbles = [...(page()?.querySelectorAll(".you") ?? [])].map((each) =>
      (each.textContent ?? "").replace(/\s+/g, " ").trim(),
    );
    expect(bubbles).toHaveLength(1);
    expect(bubbles[0]).toMatch(
      /^Constraints: Now applies to you: On the whole target: - \[con_x · policy\] No DELETE\. \d\d:\d\d/u,
    );
    expect(bubbles[0]).not.toContain("You ·");
    // Its line breaks reach the bubble's text (ST3c fix 1, RV-N1); that the bubble draws
    // them (`white-space: pre-wrap`) is held live over CDP: happy-dom applies no
    // component CSS.
    expect(page()?.querySelector(".you .bubble")?.textContent).toContain(
      "Now applies to you:\nOn the whole target:\n- [con_x",
    );
  });

  test("a planner's stop message the harness never took is drawn from bit's record, last (W3)", async () => {
    await arrived({
      narration: {
        items: [
          replayItem(1, "turn.reply", "Probing the root page.", {
            attemptId: ATTEMPT,
            at: AT - 30_000,
          }),
        ],
      },
      attempt: {
        status: "interrupted",
        result: null,
        stop: {
          reason: "Premise disproven",
          at: AT - 10_000,
          by: "planner",
          message: "Stopping you now: the root page says nothing about orders.",
        },
      },
    });
    const bubbles = [...(page()?.querySelectorAll(".you") ?? [])].map((each) =>
      (each.textContent ?? "").replace(/\s+/g, " ").trim(),
    );
    expect(bubbles).toHaveLength(1);
    expect(bubbles[0]).toMatch(
      /^Planner: Stopping you now: the root page says nothing about orders\. \d\d:\d\d/u,
    );
    expect(thread().indexOf("Planner: Stopping you now")).toBeGreaterThan(
      thread().indexOf("Probing the root page."),
    );
  });

  test("end_attempt is one card, last: verdict, reason, the handoff summary and the worker that continues (W4)", async () => {
    await arrived({
      chain: 2,
      narration: {
        items: [
          replayItem(1, "turn.reply", "Checked fourteen routes.", {
            attemptId: ATTEMPT,
            at: AT + 1_000,
          }),
          // The call itself is not drawn as a row: it is the card.
          replayItem(2, "turn.tool", "end_attempt", {
            attemptId: ATTEMPT,
            at: AT + 2_000,
            tool: "mcp__bit__end_attempt",
            toolName: "end_attempt",
            callId: "c-end",
          }),
          // Its result names the call only by id (live, on Claude Code): not drawn either.
          replayItem(3, "tool.result", "", {
            attemptId: ATTEMPT,
            at: AT + 2_100,
            callId: "c-end",
          }),
          replayItem(4, "turn.reply", "Done.", {
            attemptId: ATTEMPT,
            at: AT + 3_000,
          }),
        ],
      },
      attempt: {
        result: "inconclusive",
        end: {
          verdict: "inconclusive",
          reason: "Twelve routes refuse the altered token; two answer anyway.",
          summary: "Repeat both with an expired token and with no token.",
          at: AT + 2_000,
        },
      },
    });
    const card = page()?.querySelector(".end-card");
    const said = (card?.textContent ?? "").replace(/\s+/g, " ");
    expect(said).toContain("Ended the attempt end_attempt");
    expect(said).toContain("Verdict ? Inconclusive");
    expect(said).toContain(
      "Reason Twelve routes refuse the altered token; two answer anyway.",
    );
    expect(said).toContain(
      "Handoff summary · for the next worker Repeat both with an expired token and with no token.",
    );
    expect(said).toContain("Next: Worker 2");
    expect(said).toContain("queued, continues from this summary");
    // Last in the stream, after the reply that followed the call; the call is not a row.
    const all = (
      page()?.querySelector(".log, ol.groups")?.parentElement?.textContent ?? ""
    ).replace(/\s+/g, " ");
    expect(all.lastIndexOf("Ended the attempt")).toBeGreaterThan(
      all.lastIndexOf("Done."),
    );
    // The call's own row is not drawn: its name appears once, in the card.
    expect(thread().split("end_attempt").length - 1).toBe(1);
    expect(thread()).not.toContain("Tool result");
    expect(card?.querySelector("details")?.hasAttribute("open") ?? false).toBe(
      true,
    );
  });

  test("an Inconclusive verdict with a reason draws it as a second chip, on the card and in the header; without one neither has it (findings loop F1)", async () => {
    await arrived({
      attempt: {
        result: "inconclusive",
        end: {
          verdict: "inconclusive",
          inconclusiveReason: "missing_account",
          reason: "The admin routes need a role this attempt was not given.",
          summary: "Ask for an admin account, then repeat.",
          at: AT + 2_000,
        },
      },
    });
    const said = (
      page()?.querySelector(".end-card")?.textContent ?? ""
    ).replace(/\s+/g, " ");
    expect(said).toContain("Verdict ? Inconclusive Missing account Reason");
    expect(
      [...(page()?.querySelectorAll(".end-card .chip") ?? [])].map((chip) =>
        (chip.textContent ?? "").replace(/\s+/g, " ").trim(),
      ),
    ).toEqual(["? Inconclusive", "Missing account"]);
    const head = (
      page()?.querySelector("h1.worker")?.parentElement?.textContent ?? ""
    ).replace(/\s+/g, " ");
    expect(head).toContain("? Inconclusive Missing account");
  });

  test("an Inconclusive verdict without a reason is one chip, as before (findings loop F1)", async () => {
    await arrived({
      attempt: {
        result: "inconclusive",
        end: {
          verdict: "inconclusive",
          reason: "Could not tell.",
          summary: "Try again.",
          at: AT + 2_000,
        },
      },
    });
    expect(
      [...(page()?.querySelectorAll(".end-card .chip") ?? [])].map((chip) =>
        (chip.textContent ?? "").replace(/\s+/g, " ").trim(),
      ),
    ).toEqual(["? Inconclusive"]);
    const head = (
      page()?.querySelector("h1.worker")?.parentElement?.textContent ?? ""
    ).replace(/\s+/g, " ");
    expect(head).toContain("? Inconclusive");
    expect(head).not.toContain("Missing account");
  });

  for (const end of [
    { verdict: "positive", reason: "", summary: null },
    { verdict: "negative", reason: "", summary: "" },
    {
      verdict: "inconclusive",
      inconclusiveReason: "missing_account",
      reason: "   ",
      summary: "Ask for an admin account.",
    },
    { verdict: null, reason: "", summary: null },
  ] as const) {
    test(`an end recorded with no reason (${String(end.verdict)}) has no Reason line, never "Reason undefined" (er, D2)`, async () => {
      await arrived({
        attempt: {
          result: end.verdict,
          end: { ...end, at: AT + 2_000 },
        },
      });
      const said = (
        page()?.querySelector(".end-card")?.textContent ?? ""
      ).replace(/\s+/g, " ");
      expect(said).toContain("Ended the attempt end_attempt");
      expect(said).not.toContain("Reason");
      expect(said).not.toContain("undefined");
      expect(said.includes("Handoff summary")).toBe(
        end.summary !== null && end.summary.trim() !== "",
      );
    });
  }

  test("a fact check that disagreed with an earlier version of its fact says so on the card, with the Facts page linked (ST4 fix 1, RV-M2)", async () => {
    await arrived({
      attempt: {
        result: "negative",
        end: {
          verdict: "negative",
          result: "not_confirmed",
          reason: "User 7 exists; ids run past 9.",
          summary: "Checked users 1 to 12.",
          at: AT + 2_000,
          outdatedFactId: "fact_users",
        },
      },
    });
    const line = page()?.querySelector('[data-part="end-outdated-fact"]');
    expect((line?.textContent ?? "").replace(/\s+/g, " ").trim()).toBe(
      "It disagreed with an earlier version of fact fact_users: the operator changed the fact while this check ran, so the fact is not marked. Facts",
    );
    expect(line?.querySelector("a")?.getAttribute("href")).toContain("/facts");
  });

  test("a Positive card has no handoff summary", async () => {
    await arrived({
      attempt: {
        result: "positive",
        end: {
          verdict: "positive",
          reason: "obs_000003 shows the second redeem landing.",
          summary: null,
          at: AT,
        },
      },
    });
    const said = (
      page()?.querySelector(".end-card")?.textContent ?? ""
    ).replace(/\s+/g, " ");
    expect(said).toContain("Verdict + Positive");
    expect(said).not.toContain("Handoff summary");
  });
});

describe("the composer (A12 W1–W3)", () => {
  test("a running attempt: the agent pill disabled, the instance pill held, Message Worker 1…; a send goes to the server and the box empties", async () => {
    const { app, fake } = await arrived({
      attempt: { status: "running", endedAt: null, result: null },
    });
    const box = page()?.querySelector<HTMLTextAreaElement>("textarea");
    expect(box?.getAttribute("placeholder")).toBe("Message Worker 1…");
    expect(box?.disabled).toBe(false);
    const pill = page()?.querySelector(".agent-pill");
    expect(pill?.getAttribute("aria-disabled")).toBe("true");
    expect(pill?.textContent ?? "").toContain("race-conditions");
    expect(page()?.querySelector(".agent-pill button")).toBeNull();
    app.attemptDraft = "Try the memo route first.";
    await app.sendAttemptMessage();
    await settle();
    expect(fake.countOf("messageAttempt")).toBe(1);
    expect(app.attemptDraft).toBe("");
  });

  test("a refused send says why above the box and keeps the draft", async () => {
    const { app } = await arrived({
      attempt: { status: "running", endedAt: null, result: null },
      arrange: (fake) => {
        fake.onMessageAttempt = () =>
          ({
            _tag: "Refused",
            error: {
              _tag: "AttemptMessageRefused",
              reason: "winding_down",
              detail: "attempt att_7 is winding down; nothing was sent",
            },
          }) as never;
      },
    });
    app.attemptDraft = "hello";
    await app.sendAttemptMessage();
    await settle();
    expect(app.attemptDraft).toBe("hello");
    expect(text()).toContain(
      "Not sent: attempt att_7 is winding down; nothing was sent",
    );
  });

  test("a finished attempt: the box disabled, This attempt has ended; winding down: disabled too", async () => {
    await arrived();
    const box = page()?.querySelector<HTMLTextAreaElement>("textarea");
    expect(box?.getAttribute("placeholder")).toBe("This attempt has ended");
    expect(box?.disabled).toBe(true);
    for (const each of mounted) each.destroy();
    mounted = [];
    await arrived({
      attempt: {
        status: "running",
        endedAt: null,
        result: null,
        windDown: {
          why: "paused",
          at: AT,
          message: "wrap up",
          forceStoppedAt: null,
          uncertainCall: null,
        },
      },
    });
    const winding = page()?.querySelector<HTMLTextAreaElement>("textarea");
    expect(winding?.getAttribute("placeholder")).toBe(
      "This attempt is winding down",
    );
    expect(winding?.disabled).toBe(true);
  });
});

/* ── Fix round 1 (bug-forge C3 fix 1) ─────────────────────────────────────── */

describe("after its worker ended it, while it still runs (fix 1, M1)", () => {
  test("the box is disabled with This attempt has ended, and Stop worker… is off", async () => {
    await arrived({
      attempt: {
        status: "running",
        endedAt: null,
        result: null,
        end: {
          verdict: "negative",
          reason: "Every route refused it.",
          summary: "Tried POST /redeem twice.",
          at: AT,
        },
      },
    });
    const box = page()?.querySelector<HTMLTextAreaElement>("textarea");
    expect(box?.getAttribute("placeholder")).toBe("This attempt has ended");
    expect(box?.disabled).toBe(true);
    page()
      ?.querySelector<HTMLButtonElement>("header.head button[aria-haspopup]")
      ?.click();
    await settle();
    const stop = [...document.querySelectorAll('[role="menuitem"]')].find(
      (item) => item.textContent?.includes("Stop worker…") === true,
    );
    expect((stop as HTMLButtonElement | undefined)?.disabled).toBe(true);
  });
});

describe("the composer's draft is the attempt's own (fix 1, N1)", () => {
  test("a draft typed for one worker is not in another's box, and is there again on coming back", async () => {
    const { app } = await arrived({
      attempt: { status: "running", endedAt: null, result: null },
    });
    app.attemptDraft = "For worker one only.";
    await app.loadTranscript("acme-corp", "att_8");
    await settle();
    expect(app.transcriptAttemptId).toBe("att_8");
    expect(app.attemptDraft).toBe("");
    app.attemptDraft = "For the other one.";
    await app.loadTranscript("acme-corp", ATTEMPT);
    await settle();
    expect(app.attemptDraft).toBe("For worker one only.");
    expect(
      page()?.querySelector<HTMLTextAreaElement>("textarea")?.value ?? "",
    ).toBe("For worker one only.");
  });
});

describe("a Pause's end with no verdict says what comes next (fix 1, N3)", () => {
  const paused: Partial<IntentAttemptView> = {
    status: "interrupted",
    result: null,
    windDown: {
      why: "paused",
      at: AT - 10_000,
      message: "wrap up",
      forceStoppedAt: null,
      uncertainCall: null,
      end: "answered",
    },
    end: {
      verdict: null,
      reason: "The goal is pausing; 10 of 40 done.",
      summary: "Requests 1–10 sent, all 200. Continue from 11.",
      at: AT - 5_000,
    },
  };

  test("not resumed yet: Next: Resume continues from this summary, on the card and the sub-line", async () => {
    await arrived({ chain: 2, attempt: paused });
    const card = (
      page()?.querySelector(".end-card")?.textContent ?? ""
    ).replace(/\s+/g, " ");
    expect(card).toContain("No verdict");
    expect(card).toContain("Next: Resume continues from this summary");
    // Not the chain's next worker: the same one resumes it.
    expect(card).not.toContain("Worker 2");
    const head = (
      page()?.querySelector("header.head")?.textContent ?? ""
    ).replace(/\s+/g, " ");
    expect(head).toMatch(
      /· ended \d\d:\d\d · Resume continues from this summary/u,
    );
  });

  test("resumed: the attempt that resumed it, running", async () => {
    await arrived({
      chain: 2,
      attempt: paused,
      more: [
        attemptOf({
          attemptId: "att_9",
          number: 2,
          status: "running",
          endedAt: null,
          result: null,
          startedAt: AT,
          resumedFrom: ATTEMPT,
        }),
      ],
    });
    const card = (
      page()?.querySelector(".end-card")?.textContent ?? ""
    ).replace(/\s+/g, " ");
    expect(card).toContain("Next: Worker 1");
    expect(card).toContain("running, resumed from this summary");
    const head = (
      page()?.querySelector("header.head")?.textContent ?? ""
    ).replace(/\s+/g, " ");
    expect(head).toContain("Worker 1 resumed from it");
  });
});

describe("one session, several attempts (bug-forge C4)", () => {
  const paused: Partial<IntentAttemptView> = {
    status: "interrupted",
    result: null,
    windDown: {
      why: "paused",
      at: AT - 10_000,
      message: "wrap up",
      forceStoppedAt: null,
      uncertainCall: null,
      end: "answered",
    },
    end: {
      verdict: null,
      reason: "The goal is pausing; 10 of 40 done.",
      summary: "Requests 1–10 sent, all 200. Continue from 11.",
      at: AT - 5_000,
    },
  };

  test("the paused attempt's end card: Resumed as attempt 2 in the same session, on the card and the sub-line", async () => {
    await arrived({
      chain: 2,
      attempt: { ...paused, resumedAs: { attemptId: "att_9", number: 2 } },
      more: [
        attemptOf({
          attemptId: "att_9",
          number: 2,
          status: "running",
          endedAt: null,
          result: null,
          startedAt: AT,
          resumedFrom: ATTEMPT,
          continuesAttempt: { attemptId: ATTEMPT, number: 1 },
        }),
      ],
    });
    const card = (
      page()?.querySelector(".end-card")?.textContent ?? ""
    ).replace(/\s+/g, " ");
    expect(card).toContain("Next: Resumed as attempt 2 in the same session");
    expect(card).not.toContain("Resume continues from this summary");
    const head = (
      page()?.querySelector("header.head")?.textContent ?? ""
    ).replace(/\s+/g, " ");
    expect(head).toContain("Resumed as attempt 2 in the same session");
    // The paused attempt opened its session: no "Continues" link on its page.
    expect(page()?.querySelector(".continues")?.outerHTML ?? "").toBe("");
  });

  test("the resumed attempt's page opens with Continues attempt 1, a link to it", async () => {
    const { app } = await arrived({
      attempt: {
        status: "running",
        endedAt: null,
        result: null,
        number: 2,
        continuesAttempt: { attemptId: "att_5", number: 1 },
        resumedFrom: "att_5",
      },
      more: [
        attemptOf({
          attemptId: "att_5",
          number: 1,
          status: "interrupted",
          resumedAs: { attemptId: ATTEMPT, number: 2 },
        }),
      ],
    });
    const line = page()?.querySelector(".continues");
    expect((line?.textContent ?? "").replace(/\s+/g, " ").trim()).toBe(
      "Continues attempt 1 in the same session: its worker remembers that attempt's work.",
    );
    expect(line?.querySelector("a")?.getAttribute("href") ?? "").toBe(
      "/t/acme-corp/goals/goal_1/intents/intent-1/attempts/att_5",
    );
    // It comes before the conversation.
    const order = page()?.innerHTML ?? "";
    expect(order.indexOf('class="continues')).toBeLessThan(
      order.indexOf('class="thread'),
    );
    line
      ?.querySelector("a")
      ?.dispatchEvent(
        new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }),
      );
    await settle();
    expect(pathOf(placeOf(app))).toBe(
      "/t/acme-corp/goals/goal_1/intents/intent-1/attempts/att_5",
    );
  });

  test("a resume that could not reopen the session says it started fresh, and why", async () => {
    await arrived({
      attempt: {
        status: "running",
        endedAt: null,
        result: null,
        resumedFrom: "att_5",
        reopenRefused:
          "the Claude Code session store holds no transcript for session ses_1",
      },
    });
    expect(
      (page()?.querySelector(".started-fresh")?.textContent ?? "")
        .replace(/\s+/g, " ")
        .trim(),
    ).toBe(
      "Started fresh: the paused session could not be reopened — the Claude Code session store holds no transcript for session ses_1.",
    );
  });
});

describe("a parked worker's transcript (findings loop F6c §9)", () => {
  const PARKED = {
    attemptId: ATTEMPT,
    reportId: "rpt_1",
    with: "reviewer" as const,
    wakeDue: false,
    since: AT,
  };
  const closing = () =>
    (page()?.querySelector("[data-parked-close]")?.textContent ?? "")
      .replace(/\s+/g, " ")
      .trim();
  const top = () =>
    (page()?.querySelector("p.continues")?.textContent ?? "")
      .replace(/\s+/g, " ")
      .trim();

  test("while it is parked: the chip, a closing line that says what it waits for, Stop worker… offered, Resume off with why, and a composer that says it is parked", async () => {
    await arrived({
      attempt: { result: "positive", parked: PARKED, parkedAt: AT },
    });
    const head = (
      page()?.querySelector("header.head")?.textContent ?? ""
    ).replace(/\s+/g, " ");
    expect(head).toContain("Worker 1 Parked · report with the reviewer");
    // Its turn ended; the attempt has not.
    expect(head).toMatch(/· turn ended \d\d:\d\d ·/u);
    expect(closing()).toBe(
      "Parked: Its turn ended while its report rpt_1 is checked. It takes no place under Run at most, and bit wakes its session with the verdict.",
    );
    expect(page()?.querySelector(".end-card")).toBeNull();
    const box = page()?.querySelector<HTMLTextAreaElement>("textarea");
    expect(box?.getAttribute("placeholder")).toBe(
      "This worker is parked: bit wakes it with its report's verdict",
    );
    expect(box?.disabled).toBe(true);
    page()
      ?.querySelector<HTMLButtonElement>("header.head button[aria-haspopup]")
      ?.click();
    await settle();
    const items = [
      ...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'),
    ];
    const stop = items.find(
      (item) => item.textContent?.includes("Stop worker…") === true,
    );
    const resume = items.find(
      (item) =>
        item.textContent?.includes("Resume in another worker…") === true,
    );
    expect(stop?.disabled).toBe(false);
    expect(resume?.disabled).toBe(true);
    expect(resume?.getAttribute("title")).toBe(
      "Its worker is parked on a report and still holds the intent. Stop the parked worker to hand the intent to another.",
    );
  });

  test("a parked worker whose session went while it waited: the closing line says so, parked and once woken, never that its turn ended (Follow-ups F, R2-n1)", async () => {
    await arrived({
      attempt: {
        status: "uncertain",
        result: "positive",
        parked: PARKED,
        parkedAt: AT,
      },
    });
    expect(closing()).toBe(
      "Parked: Its session ended without bit learning how its last turn went, while its report rpt_1 is checked. It takes no place under Run at most, and bit wakes its session with the verdict.",
    );
    for (const each of mounted) each.destroy();
    mounted = [];
    await arrived({
      attempt: {
        status: "uncertain",
        result: "positive",
        parkedAt: AT,
        resumedAs: { attemptId: "att_9", number: 2 },
      },
    });
    expect(closing()).toBe(
      "This session ended without bit learning how its last turn went, while its report was checked, and bit parked the attempt. bit woke the session with the verdict as attempt 2.",
    );
  });

  test("once woken: the parked attempt's closing line names the attempt that continues it; that attempt opens with the link back and the verdict bit woke it with", async () => {
    await arrived({
      attempt: {
        result: "positive",
        parkedAt: AT,
        resumedAs: { attemptId: "att_9", number: 2 },
      },
    });
    const head = (
      page()?.querySelector("header.head")?.textContent ?? ""
    ).replace(/\s+/g, " ");
    expect(head).toContain("Worker 1 Waited for a verdict");
    expect(closing()).toBe(
      "This turn ended to wait for its report's verdict, and bit parked the attempt. bit woke the session with the verdict as attempt 2.",
    );
    for (const each of mounted) each.destroy();
    mounted = [];

    await arrived({
      attempt: {
        number: 2,
        status: "running",
        endedAt: null,
        result: null,
        resumedFrom: "att_1",
        continuesAttempt: { attemptId: "att_1", number: 1 },
        verdictsTold: [{ reportId: "rpt_1", verdict: "returned", by: "wake" }],
      },
    });
    expect(top()).toBe(
      "Continues attempt 1 in the same session: its worker remembers that attempt's work. bit woke this session with the verdict on report rpt_1 (returned).",
    );
    expect(page()?.querySelector("[data-parked-close]")).toBeNull();
  });

  test("the fallback: a fresh worker's page says the parked session could not be reopened, why, and what it was told in its place", async () => {
    await arrived({
      attempt: {
        number: 2,
        status: "running",
        endedAt: null,
        result: null,
        resumedFrom: "att_1",
        reopenRefused: "the harness no longer holds the session",
        verdictsTold: [{ reportId: "rpt_1", verdict: "returned", by: "fresh" }],
      },
      more: [
        attemptOf({
          attemptId: "att_1",
          number: 1,
          result: "positive",
          parkedAt: AT - 200_000,
        }),
      ],
    });
    expect(top()).toBe(
      "Started fresh: the parked session could not be reopened — the harness no longer holds the session. bit told it the verdict on report rpt_1 (returned) with its first message, in place of the worker that submitted it.",
    );
  });

  test("stopped while parked: the closing line says so", async () => {
    await arrived({
      attempt: {
        result: "positive",
        parkedAt: AT,
        stop: { reason: "Handing it on.", at: AT + 5_000, by: "operator" },
      },
    });
    expect(closing()).toBe(
      "This turn ended to wait for its report's verdict, and bit parked the attempt. You stopped it while it was parked.",
    );
  });
});

describe("the end card after a server stop in the wind-down (fix 2, N1)", () => {
  const swept = (uncertainCall: string | null): Partial<IntentAttemptView> => ({
    status: uncertainCall === null ? "interrupted" : "uncertain",
    result: null,
    windDown: {
      why: "paused",
      at: AT - 10_000,
      message: "wrap up",
      forceStoppedAt: null,
      uncertainCall,
      end: uncertainCall === null ? "answered" : "server_stopped",
    },
    end: {
      verdict: null,
      reason: "The goal is pausing; 10 of 40 done.",
      summary: "Requests 1–10 sent, all 200. Continue from 11.",
      at: AT - 5_000,
    },
  });

  test("nothing else in flight: Goal paused, No verdict, Resume continues — nothing unknown", async () => {
    await arrived({ chain: 2, attempt: swept(null) });
    const head = (
      page()?.querySelector("header.head")?.textContent ?? ""
    ).replace(/\s+/g, " ");
    expect(head).toContain("Goal paused");
    expect(head).not.toContain("Outcome unknown");
    const card = (
      page()?.querySelector(".end-card")?.textContent ?? ""
    ).replace(/\s+/g, " ");
    expect(card).toContain("No verdict");
    expect(card).toContain("Next: Resume continues from this summary");
    expect(card).not.toContain("outcome unknown");
  });

  test("a call still in flight when the server stopped: Outcome unknown, and the card names that call", async () => {
    await arrived({
      chain: 2,
      attempt: swept("Bash: curl -X POST http://lab/redeem"),
    });
    const head = (
      page()?.querySelector("header.head")?.textContent ?? ""
    ).replace(/\s+/g, " ");
    expect(head).toContain("Outcome unknown");
    const card = (
      page()?.querySelector(".end-card")?.textContent ?? ""
    ).replace(/\s+/g, " ");
    expect(card).toContain(
      "In flight when the server stopped, outcome unknown: Bash: curl -X POST http://lab/redeem",
    );
  });
});

describe("the end card's reason and summary are the worker's prose, rendered (fix 2, N2)", () => {
  test("Markdown in them renders as the chat renders a reply: no raw markers", async () => {
    await arrived({
      chain: 2,
      attempt: {
        result: "negative",
        end: {
          verdict: "negative",
          reason: "Both redeems were refused: see **obs_000004**.",
          summary:
            "**What I tried:** POST `/redeem` twice.\n\n- first: 200\n- second: 409",
          at: AT,
        },
      },
    });
    const card = page()?.querySelector(".end-card");
    const said = (card?.textContent ?? "").replace(/\s+/g, " ");
    expect(said).not.toContain("**");
    expect(said).not.toContain("`");
    expect(said).toContain("Reason Both redeems were refused: see obs_000004.");
    expect(said).toContain("What I tried: POST /redeem twice.");
    expect(card?.querySelector(".reason strong")?.textContent).toBe(
      "obs_000004",
    );
    expect(card?.querySelector(".summary-text strong")?.textContent).toBe(
      "What I tried:",
    );
    expect(card?.querySelector(".summary-text code")?.textContent).toBe(
      "/redeem",
    );
    expect(
      [...(card?.querySelectorAll(".summary-text li") ?? [])]
        .map((each) => each.textContent ?? "")
        .join("|"),
    ).toBe("first: 200|second: 409");
  });
});

describe("Resume from the attempt's ⋯ menu (fix 1, orchestrator decision)", () => {
  test("opens the new attempt's page", async () => {
    const { app, fake } = await arrived({
      attempt: {
        status: "interrupted",
        result: null,
        stop: { reason: null, at: AT },
      },
      arrange: (server) => {
        // The server answers for whichever attempt is asked about.
        const own = server.onAttemptNarration;
        server.onAttemptNarration = (...args) => {
          const answer = own(...args) as {
            _tag: "Ok";
            value: AttemptNarration;
          };
          return {
            ...answer,
            value: { ...answer.value, attemptId: args[2] },
          } as never;
        };
      },
    });
    app.openIntentDialog({
      kind: "resume",
      intentId: "intent-1",
      attemptId: ATTEMPT,
    });
    await settle();
    await app.submitIntentDialog();
    await settle();
    expect(fake.countOf("resumeIntent")).toBe(1);
    expect(app.transcriptAttemptId).toBe("attempt-resumed");
    expect(app.attemptPageOpen).toBe(true);
    expect(pathOf(placeOf(app))).toBe(
      "/t/acme-corp/goals/goal_1/intents/intent-1/attempts/attempt-resumed",
    );
  });

  test("from the Intents tab it stays on the tab, the new attempt in view", async () => {
    const { app } = await arrived({
      attempt: {
        status: "interrupted",
        result: null,
        stop: { reason: null, at: AT },
      },
    });
    app.showGoalTab("intents");
    await settle();
    expect(app.attemptPageOpen).toBe(false);
    app.openIntentDialog({
      kind: "resume",
      intentId: "intent-1",
      attemptId: ATTEMPT,
    });
    await settle();
    await app.submitIntentDialog();
    await settle();
    expect(app.attemptPageOpen).toBe(false);
    expect(app.attemptFocus?.attemptId).toBe("attempt-resumed");
  });
});
