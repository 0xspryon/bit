/**
 * A link to an attempt transcript, from the path to the words on the screen (bug-forge C1).
 *
 * `/t/<targetId>/attempts/<attemptId>` is the attempt transcript page: the attempt's
 * conversation, replayed by the server as chat items, drawn read-only in the chat's look
 * with **no composer**, under a header naming its goal, intent and attempt and a way back to
 * the intent. It is reached from the Intents tab (Transcript ↗, View transcript, Open worker)
 * and from Agent sessions; the rail stays on Workers, which the path does not say.
 */
import { afterEach, describe, expect, test } from "bun:test";

import { App } from "../../src/lib/app.svelte";
import Target from "../../src/lib/screens/Target.svelte";
import { applyPlace, parsePath, pathOf, placeOf } from "../../src/lib/place";
import { FakeCountdown } from "../fakeCountdown";
import {
  FakeServer,
  attemptNarration,
  AT,
  goalView,
  intentView,
  liveItem,
  ok,
  replayItem,
} from "../fakeServer";
import type { AttemptNarration } from "@bit/contracts";
import { mountInto, settle, type Mounted } from "./dom";

let mounted: Mounted[] = [];
afterEach(() => {
  for (const each of mounted) each.destroy();
  mounted = [];
});

const T = "acme-corp";
const ATTEMPT = "att_7";
const LINK = "/t/acme-corp/attempts/att_7";

const text = (): string =>
  (document.body.textContent ?? "").replace(/\s+/g, " ");

/** The app signed in, with the shell up, and the server answering about one transcript. */
const arrived = async (
  over: Partial<AttemptNarration> = {},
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
          // bit's brief, as the server replays a worker's messages (fix 1, L3).
          replayItem(
            0,
            "turn.other",
            "Your task is ready: test the role field.",
            {
              attemptId: ATTEMPT,
              headline: "bit",
            },
          ),
          replayItem(1, "turn.reply", "read the login form", {
            attemptId: ATTEMPT,
          }),
        ],
        ...over,
      }),
    );
  fake.onGoals = () => ok({ goals: [goalView({ goalId: "goal_1" })] });
  fake.onIntents = () =>
    ok({
      intents: [
        intentView({
          intentId: "intent-1",
          question: "Does the login form trust the role field?",
          attempts: 1,
          attemptList: [
            {
              attemptId: ATTEMPT,
              number: 1,
              status: "succeeded",
              chainIndex: 0,
              pill: {
                harness: null,
                model: "claude-haiku-4-5",
                thinking: null,
              },
              definitionId: "worker",
              harnessSessionId: "ses_1",
              startedAt: 1_700_000_000_000,
              endedAt: 1_700_000_120_000,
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
            },
          ],
        }),
      ],
    });
  const app = new App(fake, new FakeCountdown());
  app.password = "correct-horse";
  await app.connect();
  mounted.push(mountInto(Target, { app }));
  await settle();
  // What the route does with a held place once there is a session: parse, and apply.
  applyPlace(app, parsePath(LINK));
  await settle();
  await settle();
  return { app, fake };
};

describe("a link to an attempt transcript", () => {
  test("opens that transcript, read-only in the chat's look, under a header naming where it ran", async () => {
    const { app, fake } = await arrived();

    expect(app.viewTargetId).toBe(T);
    // The one place the grammar is not uniform: `attempts` is a resource collection, so
    // the rail is set here and the path never says so.
    expect(app.navItem).toBe("workers");
    expect(app.transcriptAttemptId).toBe(ATTEMPT);
    expect(fake.countOf("attemptNarration")).toBe(1);
    // The conversation, in the chat's thread.
    const page = document.querySelector(".attempt-page");
    expect(page?.querySelector("ol.groups")?.textContent ?? "").toContain(
      "read the login form",
    );
    // The brief is bit's line, as the goal chat draws one, not a harness box (fix 1, L3).
    const thread = page?.querySelector("ol.groups")?.textContent ?? "";
    expect(thread).toContain("Your task is ready: test the role field.");
    expect(thread).not.toContain("Harness");
    expect(thread).not.toContain("user");
    // Read-only: no box, no send, no note about durability.
    expect(page?.querySelector("textarea")).toBeNull();
    expect(page?.querySelector(".composer")).toBeNull();
    expect(text()).not.toContain("From the harness, may be gone");
    // The header: the intent, the attempt and its worker, and the way back.
    const head = page?.querySelector("header.head")?.textContent ?? "";
    expect(head.replace(/\s+/g, " ")).toContain(
      "Does the login form trust the role field?",
    );
    expect(head).toContain("Attempt 1");
    expect(head).toContain("Negative");
    expect(head).toContain("Worker 1");
    expect(head).toContain("Back to the intent");
  });

  /**
   * Bug-forge C1 fix 2, M1: the attempt's records come with the narration, so a reloaded
   * attempt on a target whose live window has long moved past them still reads Run started
   * first, its observation after the call that wrote it, and Run settled last.
   */
  test("draws the attempt's records the server read, in time order, with no live feed holding them", async () => {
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
    const { app } = await arrived({
      items: [
        replayItem(
          0,
          "turn.other",
          "Your task is ready: test the role field.",
          {
            attemptId: ATTEMPT,
            headline: "bit",
            at: AT + 1_000,
          },
        ),
        replayItem(1, "turn.reply", "read the login form", {
          attemptId: ATTEMPT,
          at: AT + 2_000,
        }),
        replayItem(2, "turn.reply", "the role field is trusted", {
          attemptId: ATTEMPT,
          at: AT + 4_000,
        }),
      ],
      records: [
        record(1, "run.started", "Run started", 0),
        record(2, "observation.recorded", "Observation recorded", 3_000),
        record(3, "run.settled", "Run settled", 6_000),
      ],
    });
    // Nothing of this attempt's is in the browser's live window.
    expect(app.liveItems.some((item) => item.attemptId === ATTEMPT)).toBe(
      false,
    );
    const thread =
      document.querySelector(".attempt-page ol.groups")?.textContent ?? "";
    const where = (words: string) => thread.indexOf(words);
    expect(where("Run started")).toBeGreaterThan(-1);
    expect(where("Run started")).toBeLessThan(where("Your task is ready"));
    expect(where("read the login form")).toBeLessThan(
      where("Observation recorded"),
    );
    expect(where("Observation recorded")).toBeLessThan(
      where("the role field is trusted"),
    );
    expect(where("the role field is trusted")).toBeLessThan(
      where("Run settled"),
    );
    expect(text()).not.toContain("oldest record");
  });

  test("says so when the server sent only the attempt's newest records", async () => {
    await arrived({ recordsOmitted: 3 });
    expect(text()).toContain(
      "This attempt's 3 oldest records are not shown: only its newest are.",
    );
  });

  test("its way back opens the intent on the Intents tab with this attempt in view", async () => {
    const { app } = await arrived();
    const back = document.querySelector<HTMLAnchorElement>(
      ".attempt-page a.back",
    );
    expect(back?.getAttribute("href")).toBe(
      `/t/acme-corp/goals/goal_1/intents?intent=intent-1&attempt=${ATTEMPT}`,
    );
    back?.click();
    await settle();
    await settle();
    expect(app.navItem).toBe("goals");
    expect(app.openGoalTab).toBe("intents");
    expect(app.intentExpanded).toBe("intent-1");
  });

  test("keeps the address it was opened with, so a reload lands again", async () => {
    const { app } = await arrived();
    // The reflection the route writes from. It emits this path exactly when an attempt's
    // transcript is what is on screen on Workers — which, after this arrival, it is.
    expect(pathOf(placeOf(app))).toBe(LINK);
  });

  test("does not follow the operator to the next section, or back", async () => {
    /*
     * The symmetry `toSection` was missing, and the defect S4 found by needing it.
     *
     * `transcriptAttemptId` used to be cleared only by `reset()`, so a transcript read
     * here went on being the *addressable place* of the Workers section for the rest of
     * the visit — `placeOf` reads `navItem === "workers" && transcriptAttemptId !== ""`.
     * The URL therefore claimed `/t/acme-corp/attempts/att_7` over a section holding no
     * attempt, and with history navigation that was worse than untidy: traversing onto a
     * plain `/t/acme-corp/workers` entry reflected the stale attempt straight back, so
     * Back could not pass that entry.
     *
     * A transcript is a record showing inside a section, exactly as an open goal is, so
     * leaving the section puts it away.
     */
    const { app } = await arrived();
    expect(text()).toContain("read the login form");

    app.toSection("findings");
    await settle();
    expect(app.transcriptAttemptId).toBe("");
    expect(document.querySelector(".attempt-page")).toBeNull();

    app.toSection("workers");
    await settle();

    // The section the operator chose names no attempt, so there is no panel and the path
    // is the section's own. This is the assertion Back depends on.
    expect(document.querySelector(".attempt-page")).toBeNull();
    expect(pathOf(placeOf(app))).toBe("/t/acme-corp/workers");
  });

  test("the Goals section draws no transcript of its own any more", async () => {
    // The inline transcript panel is gone (bug-forge C1): an attempt's transcript is its page.
    const { app } = await arrived();
    app.lastAttempts = { [T]: ATTEMPT };
    app.toSection("goals");
    await settle();
    expect(document.querySelector(".attempt-page")).toBeNull();
    expect(text()).not.toContain("Read transcript");
  });

  test("an attempt nobody linked to draws no panel on Workers", async () => {
    // The usual case: the section is a placeholder and nothing has read a transcript, so
    // there is nothing to show and nothing is drawn.
    const app = new App(new FakeServer(), new FakeCountdown());
    app.password = "correct-horse";
    await app.connect();
    app.openTarget(T);
    await settle();
    app.toSection("workers");
    mounted.push(mountInto(Target, { app }));
    await settle();

    expect(document.querySelector(".attempt-page")).toBeNull();
    expect(pathOf(placeOf(app))).toBe("/t/acme-corp/workers");
  });
});
