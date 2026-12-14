/**
 * A finding intent's reports on the goal's page (findings loop F6b-2, A9b K3, K3b, K3c).
 *
 * What only a rendered page can show: the row's quiet second line for where the newest
 * report stands (received, triaged, under review, returned n of 3 with the worker fixing,
 * dismissed, accepted → F-n); the chip on a running attempt; each report's record under its
 * attempt, with the reviewer's notes or the triager's reason and who accepted it — the
 * reviewer, the reviewer after three returns flagged for the operator, or the operator
 * without review — and a failed review's runs with their times.
 *
 * Every assertion is on strings (`textContent`, an attribute): never on nodes.
 */
import { afterEach, describe, expect, test } from "bun:test";

import type { IntentReportView, IntentView } from "@bit/contracts";

import { App } from "../../src/lib/app.svelte";
import Target from "../../src/lib/screens/Target.svelte";
import { FakeCountdown } from "../fakeCountdown";
import { FakeServer, goalView, intentView, ok } from "../fakeServer";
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

const attempt = (over: Partial<Attempt> = {}): Attempt => ({
  attemptId: "att_1",
  number: 1,
  status: "running",
  chainIndex: 0,
  pill: { harness: null, model: "claude-haiku-4-5", thinking: null },
  definitionId: "worker",
  harnessSessionId: "ses_1",
  startedAt: AT,
  endedAt: null,
  result: null,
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

const openIntent = async (
  reports: IntentReportView[],
  attempts: Attempt[] = [attempt()],
): Promise<void> => {
  const fake = new FakeServer();
  const goal = goalView({
    goalId: "goal_1",
    status: "running",
    counts: { ...goalView().counts, intents: 1 },
  });
  fake.onGoals = () => ok({ goals: [goal] });
  fake.onGoal = () => ok(goal);
  fake.onHarnesses = () => ok([]);
  fake.onIntents = () =>
    ok({
      intents: [
        intentView({
          intentId: "int_1",
          question: "Can one tenant read another's invoice?",
          status: "claimed",
          attempts: attempts.length,
          attemptList: attempts,
          reports,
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
};

const rowState = (): string =>
  text(document.querySelector("[data-report-state]") ?? null);
const chip = (): string =>
  text(document.querySelector("[data-report-chip]") ?? null);
const record = (reportId: string): Element | null =>
  document.querySelector(`[data-report-records] [data-report="${reportId}"]`);

describe("a finding intent's reports on its row and under its attempt (findings loop F6b-2)", () => {
  test("a report being triaged, then under review: a quiet row state, the attempt's chip and its record", async () => {
    await openIntent([report({ state: "triaging", stage: "triage" })]);
    expect(rowState()).toBe("report being triaged");
    expect(chip()).toBe("Report being triaged");
    expect(text(record("rpt_1")?.querySelector(".verdict") ?? null)).toBe(
      "Report submitted · being triaged",
    );
    expect(
      text(record("rpt_1")?.querySelector('[data-part="note"]') ?? null),
    ).toBe(
      "The triager is checking the requests it cites against its marker results. Worker 1 is waiting; nothing is asked of anyone.",
    );
    for (const each of mounted) each.destroy();
    mounted = [];

    await openIntent([report()]);
    expect(rowState()).toBe("report under review");
    expect(chip()).toBe("Under review");
    expect(text(record("rpt_1")?.querySelector(".line") ?? null)).toContain(
      "Report submitted · under review · rpt_1 · since",
    );
  });

  test("a returned report: n of 3, the reviewer's notes, the worker fixing it", async () => {
    await openIntent([
      report({
        state: "returned",
        count: 1,
        notes: "Step 3 does not show Bob's invoice.",
        decidedBy: "reviewer",
      }),
    ]);
    expect(rowState()).toBe("report returned (1 of 3) · worker fixing");
    expect(chip()).toBe("Fixing report");
    expect(text(record("rpt_1")?.querySelector(".verdict") ?? null)).toBe(
      "Report returned by the reviewer",
    );
    expect(text(record("rpt_1")?.querySelector(".of") ?? null)).toBe(
      "· 1 of 3 returns",
    );
    expect(text(record("rpt_1")?.querySelector(".reason") ?? null)).toBe(
      "Reviewer: Step 3 does not show Bob's invoice.",
    );
    expect(
      text(record("rpt_1")?.querySelector('[data-part="note"]') ?? null),
    ).toBe(
      "Worker 1 is fixing the report. Nothing waits on you: after 3 returns without agreement the reviewer leaves it to you on the finding page.",
    );
  });

  test("a dismissed report of a worker that ended: the triager's reason, no chip, and its verdict owed to the next worker (F6b-2 review 1, M3; F6c)", async () => {
    await openIntent(
      [
        report({
          state: "dismissed",
          stage: "triage",
          count: 2,
          notes: "req 412 shows a 403.",
          decidedBy: "triager",
          toldAttempt: null,
          verdictOwed: true,
        }),
      ],
      [attempt({ status: "succeeded", endedAt: AT + 90_000 })],
    );
    expect(rowState()).toBe("report dismissed (2 of 3)");
    expect(document.querySelector("[data-report-chip]")).toBeNull();
    expect(text(record("rpt_1")?.querySelector(".reason") ?? null)).toBe(
      "Triager: req 412 shows a 403.",
    );
    expect(
      text(record("rpt_1")?.querySelector('[data-part="note"]') ?? null),
    ).toBe(
      "No worker has been told it was dismissed yet. The next worker you start on the intent — Run, Resume or Reopen — is told with its first message.",
    );
  });

  test("a sent-back report with no record of who was told (pre-F6c) says so, and promises no worker (Follow-ups L, fuk R1-n3)", async () => {
    await openIntent(
      [
        report({
          state: "dismissed",
          stage: "triage",
          count: 1,
          notes: "req 412 shows a 403.",
          decidedBy: "triager",
          toldAttempt: null,
        }),
      ],
      [attempt({ status: "succeeded", endedAt: AT + 90_000 })],
    );
    expect(
      text(record("rpt_1")?.querySelector('[data-part="note"]') ?? null),
    ).toBe(
      "bit has no record of a worker being told it was dismissed: it was sent back before bit kept one, and bit does not tell a later worker.",
    );
  });

  test("a report the operator returned after its worker ended: no number, and the note names the attempt that was told it — or says it is owed (F6b-2 review 1, M3, n5; F6c)", async () => {
    const byOperator = (over: Partial<IntentReportView>) =>
      report({
        state: "returned",
        count: null,
        notes: "Show B's session cookie.",
        decidedBy: "operator",
        ...over,
      });
    // Nobody told yet: owed to the next worker.
    await openIntent(
      [byOperator({ toldAttempt: null, verdictOwed: true })],
      [attempt({ status: "succeeded", endedAt: AT + 90_000 })],
    );
    expect(rowState()).toBe("report returned by you");
    expect(record("rpt_1")?.querySelector(".of")).toBeNull();
    const note = () =>
      text(record("rpt_1")?.querySelector('[data-part="note"]') ?? null);
    expect(note()).toBe(
      "No worker has been told it was returned yet. The next worker you start on the intent — Run, Resume or Reopen — is told with its first message.",
    );
    for (const each of mounted) each.destroy();
    mounted = [];

    // Its session was gone: a fresh worker was told with its first message.
    await openIntent(
      [
        byOperator({
          toldAttempt: {
            attemptId: "attempt-2",
            number: 2,
            chainIndex: 1,
            by: "fresh",
          },
        }),
      ],
      [
        attempt({ status: "succeeded", endedAt: AT + 90_000 }),
        attempt({
          attemptId: "attempt-2",
          number: 2,
          chainIndex: 1,
          status: "running",
          startedAt: AT + 95_000,
        }),
      ],
    );
    expect(note()).toBe(
      "Worker 1's session was not there to be told; the worker of attempt 2 was told it was returned with its first message.",
    );
  });

  test("an accepted report links its finding and says who accepted it", async () => {
    const accepted = (over: Partial<IntentReportView>) =>
      report({
        state: "accepted",
        findingId: "F-6",
        decidedBy: "reviewer",
        ...over,
      });
    await openIntent([accepted({})], [attempt({ status: "succeeded" })]);
    expect(rowState()).toBe("accepted → F-6");
    expect(
      record("rpt_1")?.querySelector("a[data-finding]")?.getAttribute("href"),
    ).toBe("/t/acme-corp/findings/F-6");
    expect(text(record("rpt_1")?.querySelector(".accepted-by") ?? null)).toBe(
      "Accepted by the reviewer",
    );
    for (const each of mounted) each.destroy();
    mounted = [];

    // Stored after three returns: it keeps its needs-attention flag.
    await openIntent(
      [accepted({ count: 3, needsOperator: true })],
      [attempt({ status: "succeeded" })],
    );
    expect(text(record("rpt_1")?.querySelector(".accepted-by") ?? null)).toBe(
      "Accepted by the reviewer after 3 returns · needs your attention",
    );
    for (const each of mounted) each.destroy();
    mounted = [];

    // The operator's Accept on a failed review.
    await openIntent(
      [accepted({ decidedBy: "operator" })],
      [attempt({ status: "succeeded" })],
    );
    expect(text(record("rpt_1")?.querySelector(".accepted-by") ?? null)).toBe(
      "Accepted by you without review",
    );
  });

  test("a report returned by the operator says so, without a count", async () => {
    await openIntent([
      report({
        state: "returned",
        notes: "Cite the request.",
        decidedBy: "operator",
      }),
    ]);
    expect(text(record("rpt_1")?.querySelector(".verdict") ?? null)).toBe(
      "Report returned by you",
    );
    expect(record("rpt_1")?.querySelector(".of")).toBeNull();
    expect(text(record("rpt_1")?.querySelector(".reason") ?? null)).toBe(
      "You: Cite the request.",
    );
  });

  test("each of an attempt's reports is its own record, oldest first, and the row says where the newest stands", async () => {
    await openIntent([
      report({
        reportId: "rpt_1",
        state: "returned",
        count: 1,
        notes: "Missing step.",
        decidedBy: "reviewer",
      }),
      report({ reportId: "rpt_2", state: "reviewing" }),
    ]);
    const ids = [
      ...document.querySelectorAll("[data-report-records] [data-report]"),
    ]
      .map((each) => each.getAttribute("data-report"))
      .join(",");
    expect(ids).toBe("rpt_1,rpt_2");
    expect(rowState()).toBe("report under review");
    // The older one is history: it says what became of it.
    expect(
      text(record("rpt_1")?.querySelector('[data-part="note"]') ?? null),
    ).toBe("Worker 1 submitted it again as rpt_2.");
  });
});
