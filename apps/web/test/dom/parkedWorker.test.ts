/**
 * A parked worker on the goal's page (findings loop F6c §8, §9).
 *
 * A worker whose turn ends while its report is checked is **parked**: it keeps its intent,
 * nothing of it runs, and bit wakes its session with the verdict. What only a rendered page
 * can show: the intent's row and the attempt's chip say *Parked* and who has the report; Run
 * is offered off, with the reason in words, and Stop worker… is the way to hand the intent
 * on; the stop dialog says what becomes of the report; and once the verdict is in, each
 * report says who was told and how — the woken session, a fresh worker in its place, or
 * nobody yet.
 *
 * Every assertion is on strings (`textContent`, an attribute): never on nodes.
 */
import { afterEach, describe, expect, test } from "bun:test";

import type { IntentReportView, IntentView } from "@bit/contracts";

import { App } from "../../src/lib/app.svelte";
import Target from "../../src/lib/screens/Target.svelte";
import { FakeCountdown } from "../fakeCountdown";
import { FakeServer, goalView, intentView, ok } from "../fakeServer";
import { click, mountInto, press, settle, type Mounted } from "./dom";

let mounted: Mounted[] = [];
afterEach(() => {
  for (const each of mounted) each.destroy();
  mounted = [];
});

const AT = 1_790_000_000_000;

const text = (root: ParentNode | null = document.body): string =>
  (root?.textContent ?? "").replace(/\s+/g, " ").trim();

type Attempt = IntentView["attemptList"][number];
type Parked = NonNullable<IntentView["parked"]>;

const attempt = (over: Partial<Attempt> = {}): Attempt => ({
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

const report = (over: Partial<IntentReportView> = {}): IntentReportView => ({
  reportId: "rpt_1",
  attemptId: "att_1",
  state: "reviewing",
  stage: "review",
  count: null,
  notes: null,
  decidedBy: null,
  needsOperator: false,
  findingId: null,
  submittedAt: AT + 30_000,
  updatedAt: AT + 40_000,
  ...over,
});

const parkedOn = (over: Partial<Parked> = {}): Parked => ({
  attemptId: "att_1",
  reportId: "rpt_1",
  with: "reviewer",
  wakeDue: false,
  since: AT + 60_000,
  ...over,
});

const openIntent = async (input: {
  readonly reports: IntentReportView[];
  readonly attempts: Attempt[];
  readonly parked?: Parked;
  readonly status?: IntentView["status"];
  readonly goalStatus?: "running" | "paused";
}): Promise<App> => {
  const fake = new FakeServer();
  const goal = goalView({
    goalId: "goal_1",
    status: input.goalStatus ?? "running",
    counts: { ...goalView().counts, intents: 1 },
  });
  fake.onGoals = () => ok({ goals: [goal] });
  fake.onGoal = () => ok(goal);
  fake.onHarnesses = () => ok([]);
  const status = input.status ?? "claimed";
  fake.onIntents = () =>
    ok({
      intents: [
        intentView({
          intentId: "int_1",
          kind: "finding",
          question: "Can one tenant read another's invoice?",
          status,
          claimedByAttemptId:
            status === "claimed"
              ? (input.parked?.attemptId ??
                input.attempts.at(-1)?.attemptId ??
                null)
              : null,
          attempts: input.attempts.length,
          attemptList: input.attempts,
          reports: input.reports,
          ...(input.parked === undefined ? {} : { parked: input.parked }),
        }),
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
  app.intentExpanded = "int_1";
  await settle();
  await settle();
  return app;
};

const row = (): HTMLElement | null =>
  document.querySelector<HTMLElement>('tr[data-intent="int_1"]');
const statusCell = (): string => text(row()?.querySelector(".status-cell"));
const attemptRow = (attemptId: string): HTMLElement | null =>
  document.querySelector<HTMLElement>(
    `li.attempt[data-attempt="${attemptId}"]`,
  );
const chipOf = (attemptId: string): string =>
  text(attemptRow(attemptId)?.querySelector(".chip-cell") ?? null);
const note = (reportId: string): string =>
  text(
    document.querySelector(
      `[data-report-records] [data-report="${reportId}"] [data-part="note"]`,
    ),
  );

/** The entries of a menu: label, whether it is off, and its second line. */
const entriesOf = async (
  trigger: HTMLElement | null | undefined,
): Promise<{ label: string; disabled: boolean; hint: string }[]> => {
  if (trigger === null || trigger === undefined) return [];
  click(trigger);
  await settle();
  const entries = [
    ...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'),
  ].map((each) => ({
    label: text(each.querySelector(".label")),
    disabled: each.disabled,
    hint: text(each.querySelector(".hint")),
  }));
  press("Escape");
  await settle();
  return entries;
};

const NO_START =
  "Its worker is parked on a report and still holds the intent. Stop the parked worker to hand the intent to another.";

describe("a parked worker on the Intents tab (findings loop F6c)", () => {
  test("report with the reviewer: the row and the chip say so, with a pause mark and no running dot; the line under the attempt says what it waits for", async () => {
    const parked = parkedOn();
    await openIntent({
      reports: [report()],
      attempts: [attempt({ parked, parkedAt: parked.since })],
      parked,
    });
    expect(statusCell()).toContain("Parked · report with the reviewer");
    expect(statusCell()).not.toContain("Claimed");
    expect(text(row()?.querySelector("span[data-parked]") ?? null)).toBe(
      "its worker is woken with the verdict",
    );
    // The mark: a pause, never the pulsing dot of a worker that runs.
    expect(row()?.querySelector(".status .dot")).toBeNull();
    expect(row()?.querySelector(".status [data-parked-mark]")).not.toBeNull();
    expect(chipOf("att_1")).toBe("Parked · report with the reviewer");
    expect(
      attemptRow("att_1")?.querySelector(".chip")?.classList.contains("parked"),
    ).toBe(true);
    expect(attemptRow("att_1")?.classList.contains("live")).toBe(false);
    expect(
      text(attemptRow("att_1")?.querySelector(".parked-line") ?? null),
    ).toBe(
      `Its turn ended while its report rpt_1 is checked. It takes no place under Run at most, and bit wakes its session with the verdict. ${NO_START}`,
    );
    expect(text(document.querySelector("[data-parked-holder]"))).toMatch(
      /^· held by Worker 1, parked .+ ago$/u,
    );
    expect(note("rpt_1")).toBe(
      "Triage was valid. The reviewer is checking each claim in the report against the proofs. The intent's worker is parked until the verdict; nothing is asked of anyone.",
    );
  });

  test("a parked worker whose process died is not offered Resume or Reopen: both are refused while it is parked, and the parked line says what happens (F6c fix 1, n6)", async () => {
    const parked = parkedOn();
    await openIntent({
      reports: [report()],
      attempts: [
        attempt({ status: "uncertain", parked, parkedAt: parked.since }),
      ],
      parked,
    });
    expect(
      text(attemptRow("att_1")?.querySelector(".recovery-line") ?? null),
    ).toBe("bit could not learn how this attempt ended.");
    // Its session went: it did not end its turn to wait (Follow-ups F, R2-n1).
    expect(
      text(attemptRow("att_1")?.querySelector(".parked-line") ?? null),
    ).toContain(
      "Its session ended without bit learning how its last turn went, while its report rpt_1 is checked. It takes no place under Run at most, and bit wakes its session with the verdict.",
    );
  });

  test("an attempt with an unknown end that is not parked is still offered Resume and Reopen", async () => {
    await openIntent({
      reports: [],
      attempts: [attempt({ status: "uncertain" })],
      status: "open",
    });
    expect(
      text(attemptRow("att_1")?.querySelector(".recovery-line") ?? null),
    ).toBe(
      "bit could not learn how this attempt ended. Resume it with a worker, or Reopen the intent.",
    );
  });

  test("its review failed: the report is with you, and Accept or Return is what wakes the worker", async () => {
    const parked = parkedOn({ with: "operator" });
    await openIntent({
      reports: [report({ state: "review_failed" })],
      attempts: [attempt({ parked, parkedAt: parked.since })],
      parked,
    });
    expect(statusCell()).toContain("Parked · report with you");
    expect(text(row()?.querySelector("span[data-parked]") ?? null)).toBe(
      "its worker is woken when you Accept or Return the report",
    );
    expect(chipOf("att_1")).toBe("Parked · report with you");
    // One chip says it: the report's own "Review failed" chip is not drawn beside it.
    expect(
      attemptRow("att_1")?.querySelector("[data-report-chip]") ?? null,
    ).toBeNull();
    expect(
      text(attemptRow("att_1")?.querySelector(".parked-line") ?? null),
    ).toContain(
      "the check failed: the report waits for you. bit wakes its session when you Accept or Return it.",
    );
  });

  test("the verdict is in and the wake waits: the row and the line say what actually holds it — nothing (the next check), a place under Run at most, bit's own reason for a wake that could not start, or Resume on a paused goal (F6c; fix 1, L2)", async () => {
    const returned = report({
      state: "returned",
      count: 1,
      notes: "Show B's cookie.",
      decidedBy: "reviewer",
      toldAttempt: null,
      verdictOwed: true,
    });
    const shown = async (
      parked: Parked,
      goalStatus: "running" | "paused" = "running",
    ) => {
      for (const each of mounted) each.destroy();
      mounted = [];
      await openIntent({
        reports: [returned],
        attempts: [attempt({ parked, parkedAt: parked.since })],
        parked,
        goalStatus,
      });
      return {
        row: text(row()?.querySelector("span[data-parked]") ?? null),
        line: text(attemptRow("att_1")?.querySelector(".parked-line") ?? null),
      };
    };
    const VERDICT_IN = "The verdict on its report rpt_1 is in.";

    // Nothing is known to hold it: it is about to happen. Not "a place" — one may be free.
    const parked = parkedOn({ wakeDue: true });
    expect(await shown(parked)).toEqual({
      row: "its worker is woken at the next check",
      line: `${VERDICT_IN} bit wakes its session with it at its next check. ${NO_START}`,
    });
    expect(statusCell()).toContain("Parked · verdict in");
    expect(note("rpt_1")).toBe(
      "The intent's parked worker has not been told yet: bit wakes its session with the verdict.",
    );

    // No place under Run at most: only then is a place what it waits for.
    expect(
      await shown(
        parkedOn({ wakeDue: true, wakeHeldBy: { reason: "no_place" } }),
      ),
    ).toEqual({
      row: "its worker is woken when a place is free",
      line: `${VERDICT_IN} bit wakes its session with it as soon as a place under Run at most is free. ${NO_START}`,
    });

    // It had a place and could not start: bit's own sentence, and that it tries again.
    const stuck = await shown(
      parkedOn({
        wakeDue: true,
        wakeHeldBy: {
          reason: "could_not_start",
          detail: "session.create: no response — connection refused.",
        },
      }),
    );
    expect(stuck).toEqual({
      row: "its worker could not be woken yet; bit tries again",
      line: `${VERDICT_IN} bit could not wake its session with it yet: session.create: no response — connection refused. bit tries again by itself. ${NO_START}`,
    });
    expect(stuck.line).not.toContain("place under Run at most");
    // A reason bit recorded no sentence for still says it could not start.
    expect(
      (
        await shown(
          parkedOn({
            wakeDue: true,
            wakeHeldBy: { reason: "could_not_start" },
          }),
        )
      ).line,
    ).toBe(
      `${VERDICT_IN} bit could not wake its session with it yet: its session could not be started. bit tries again by itself. ${NO_START}`,
    );

    for (const each of mounted) each.destroy();
    mounted = [];

    await openIntent({
      reports: [returned],
      attempts: [attempt({ parked, parkedAt: parked.since })],
      parked,
      goalStatus: "paused",
    });
    expect(text(row()?.querySelector("span[data-parked]") ?? null)).toBe(
      "its worker is woken when you resume the goal",
    );
    expect(
      text(attemptRow("att_1")?.querySelector(".parked-line") ?? null),
    ).toBe(
      "The verdict on its report rpt_1 is in. bit wakes its session with it when you resume the goal.",
    );
    // A paused goal is the reason whatever else was recorded: nothing is tried under it.
    expect(
      await shown(
        parkedOn({ wakeDue: true, wakeHeldBy: { reason: "no_place" } }),
        "paused",
      ),
    ).toEqual({
      row: "its worker is woken when you resume the goal",
      line: `${VERDICT_IN} bit wakes its session with it when you resume the goal.`,
    });
  });

  test("nothing else is started on it: Run is shown off with the reason in words, and Stop worker… is offered on the row and on the attempt", async () => {
    const parked = parkedOn();
    await openIntent({
      reports: [report()],
      attempts: [attempt({ parked, parkedAt: parked.since })],
      parked,
    });
    const rowMenu = await entriesOf(
      row()?.querySelector<HTMLElement>(".row-menu"),
    );
    expect(rowMenu.map((each) => each.label)).toEqual([
      "Open worker",
      "Stop worker…",
      "Run this intent",
    ]);
    expect(rowMenu.at(-1)).toEqual({
      label: "Run this intent",
      disabled: true,
      hint: NO_START,
    });
    expect(rowMenu.slice(0, 2).map((each) => each.disabled)).toEqual([
      false,
      false,
    ]);
    const attemptMenu = await entriesOf(
      attemptRow("att_1")?.querySelector<HTMLElement>(".attempt-menu"),
    );
    expect(attemptMenu.map((each) => each.label)).toEqual([
      "View transcript",
      "Stop worker…",
    ]);
  });

  test("Stop worker… on a parked worker says what becomes of its report: the review goes on, an acceptance still completes the intent, any other verdict waits for the next worker", async () => {
    const parked = parkedOn();
    const app = await openIntent({
      reports: [report()],
      attempts: [attempt({ parked, parkedAt: parked.since })],
      parked,
    });
    app.openIntentDialog({
      kind: "stop",
      intentId: "int_1",
      attemptId: "att_1",
    });
    await settle();
    expect(text(document.querySelector("[data-stop-parked]"))).toBe(
      "This worker is parked: its session is already ended, and stopping it releases the intent, which goes back to Open. Its report rpt_1 stays with the reviewer. If it is accepted, the intent still completes Positive. If it is returned or dismissed, the verdict waits on this page, and the next worker you start on the intent is told it with its first message.",
    );
    expect(text()).not.toContain("The attempt ends where it is");
  });
});

describe("who was told the verdict (findings loop F6c)", () => {
  const returned = (over: Partial<IntentReportView> = {}) =>
    report({
      state: "returned",
      count: 1,
      notes: "Show B's cookie.",
      decidedBy: "reviewer",
      ...over,
    });

  test("woken: the parked attempt says it waited, the one that continues it says bit woke the session with the verdict, and the report names it", async () => {
    await openIntent({
      reports: [
        returned({
          toldAttempt: {
            attemptId: "att_2",
            number: 2,
            chainIndex: 0,
            by: "wake",
          },
        }),
      ],
      attempts: [
        attempt({
          parkedAt: AT + 60_000,
          resumedAs: { attemptId: "att_2", number: 2 },
        }),
        attempt({
          attemptId: "att_2",
          number: 2,
          status: "running",
          endedAt: null,
          result: null,
          startedAt: AT + 120_000,
          resumedFrom: "att_1",
          continuesAttempt: { attemptId: "att_1", number: 1 },
          startedAutomatically: true,
          verdictsTold: [
            { reportId: "rpt_1", verdict: "returned", by: "wake" },
          ],
        }),
      ],
    });
    expect(statusCell()).toContain("Claimed");
    expect(statusCell()).not.toContain("Parked");
    // Not "Positive": the positive it recorded is not its result — its report's verdict is.
    expect(chipOf("att_1")).toBe("Waited for a verdict");
    expect(
      text(attemptRow("att_1")?.querySelector(".resumed-as") ?? null),
    ).toBe("Resumed as attempt 2 in the same session.");
    expect(
      text(attemptRow("att_2")?.querySelector("[data-verdict-told]") ?? null),
    ).toBe(
      "bit woke this session with the verdict on report rpt_1 (returned).",
    );
    expect(text(attemptRow("att_2"))).toContain(
      "continues attempt 1 in the same session",
    );
    expect(note("rpt_1")).toBe(
      "bit woke Worker 1's session with the verdict, as attempt 2.",
    );
  });

  test("the parked session could not be reopened: the fresh worker says so, and why, and that it was told in the first worker's place", async () => {
    await openIntent({
      reports: [
        returned({
          toldAttempt: {
            attemptId: "att_2",
            number: 2,
            chainIndex: 0,
            by: "fresh",
          },
        }),
      ],
      attempts: [
        attempt({ parkedAt: AT + 60_000 }),
        attempt({
          attemptId: "att_2",
          number: 2,
          status: "running",
          endedAt: null,
          result: null,
          startedAt: AT + 120_000,
          resumedFrom: "att_1",
          reopenRefused: "the harness no longer holds the session",
          verdictsTold: [
            { reportId: "rpt_1", verdict: "returned", by: "fresh" },
          ],
        }),
      ],
    });
    expect(
      text(attemptRow("att_2")?.querySelector(".started-fresh") ?? null),
    ).toBe(
      "Started fresh: the parked session could not be reopened — the harness no longer holds the session.",
    );
    expect(
      text(attemptRow("att_2")?.querySelector("[data-verdict-told]") ?? null),
    ).toBe(
      "bit told it the verdict on report rpt_1 (returned) with its first message, in place of the worker that submitted it.",
    );
    expect(note("rpt_1")).toBe(
      "Worker 1's session was not there to be told; the worker of attempt 2 was told it was returned with its first message.",
    );
  });

  test("stopped while parked, then returned: the verdict waits on the page for the next worker you start", async () => {
    await openIntent({
      status: "open",
      reports: [returned({ toldAttempt: null, verdictOwed: true })],
      attempts: [
        attempt({
          parkedAt: AT + 60_000,
          stop: { reason: "Handing it on.", at: AT + 90_000, by: "operator" },
        }),
      ],
    });
    expect(statusCell()).not.toContain("Parked");
    expect(chipOf("att_1")).toBe("Stopped");
    expect(note("rpt_1")).toBe(
      "No worker has been told it was returned yet. The next worker you start on the intent — Run, Resume or Reopen — is told with its first message.",
    );
  });

  test("a worker that read its verdict itself and ended without resubmitting is said to have read it", async () => {
    await openIntent({
      status: "open",
      reports: [
        returned({
          toldAttempt: {
            attemptId: "att_1",
            number: 1,
            chainIndex: 0,
            by: "await",
          },
        }),
      ],
      attempts: [attempt({ result: null })],
    });
    expect(note("rpt_1")).toBe("Worker 1 read the verdict itself (attempt 1).");
  });
});
