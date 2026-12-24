/**
 * Report check sessions on Agent sessions (findings loop F6b-2, A7 E9/E10).
 *
 * What only a rendered page can show: that a reviewer's run on a report is a check session
 * beside the triager's — named for the report, its second line the verdict in the
 * reviewer's word with which return of three it was, hidden with the other checks and
 * shown by choosing Report reviewer — and that it opens on the page read-only: the report
 * it was given, its verdict as the one card, no box, a link to the attempt and a way back.
 *
 * Every assertion is on strings (`textContent`, an attribute): never on nodes.
 */
import { afterEach, describe, expect, test } from "bun:test";

import { ReportRunNotFound, type AgentSessionView } from "@bit/contracts";

import { App } from "../../src/lib/app.svelte";
import { reportCheckLine } from "../../src/lib/agentSessions";
import type { AgentSessionsRequest } from "../../src/lib/client";
import Target from "../../src/lib/screens/Target.svelte";
import { FakeCountdown } from "../fakeCountdown";
import {
  FakeServer,
  agentSessionView,
  agentSessionsPage,
  ok,
  refused,
  reportSessionView,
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

const REVIEW: AgentSessionView = agentSessionView({
  kind: "report_reviewer",
  key: "report-run:rrun_1",
  sessionId: "ses_review_1",
  subject: "Report review · R-11",
  subjectId: "rrun_1",
  goalId: "goal-1",
  intentId: "intent-1",
  harnessInstanceId: "claude-code",
  model: "claude-haiku-4-5",
  startedAt: AT,
  state: "ended",
  definition: "Report reviewer",
  group: "ended",
  reportCheck: {
    runId: "rrun_1",
    reportId: "R-11",
    stage: "review",
    attemptId: "attempt-2",
    verdict: "returned",
    reason:
      "2 claims not matched to a proof\nThe export and the audit log are cited by no proof file.",
    reportState: "returned",
    findingId: null,
    count: 1,
    run: 1,
    runs: 1,
  },
});

const ACCEPTED: AgentSessionView = {
  ...REVIEW,
  key: "report-run:rrun_2",
  subject: "Report review · R-12",
  subjectId: "rrun_2",
  reportCheck: {
    ...REVIEW.reportCheck!,
    runId: "rrun_2",
    reportId: "R-12",
    verdict: "accepted",
    reason: "Every claim has its proof.",
    reportState: "accepted",
    findingId: "F-6",
    count: null,
    run: 2,
    runs: 2,
  },
};

const openSessions = async (
  answer: (query: AgentSessionsRequest) => {
    sessions: AgentSessionView[];
    checks: number;
  },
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
  fake.onHarnesses = () => ok([]);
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
    .filter((query) => query.titles !== undefined);

describe("report-reviewer sessions on Agent sessions (findings loop F6b-2, A7 E9)", () => {
  test("hidden with the other checks by default, counted in the quiet line; choosing Report reviewer asks for that kind, and its rows say their verdict", async () => {
    const { app, fake } = await openSessions((query) =>
      query.agent === "report_reviewer" || query.checks === true
        ? { sessions: [REVIEW, ACCEPTED], checks: 0 }
        : { sessions: [], checks: 5 },
    );
    expect(pageReads(fake).at(-1)?.checks).not.toBe(true);
    expect(text(document.querySelector(".checks-hidden"))).toBe(
      "5 check sessions are hidden. Show them",
    );
    app.setAgentSessionsQuery({ agent: "report_reviewer" });
    await settle();
    await settle();
    expect(pageReads(fake).at(-1)?.agent).toBe("report_reviewer");
    const rows = [...document.querySelectorAll(".rows .row-item")].map((row) =>
      text(row),
    );
    expect(rows.length).toBe(2);
    expect(rows[0]).toContain("Report review · R-11");
    expect(rows[0]).toContain(
      "Returned · 2 claims not matched to a proof · return 1 of 3",
    );
    expect(rows[0]).toContain("Report reviewer");
    expect(rows[1]).toContain(
      "Accepted · stored as F-6, revision 1 · run 2 of 2",
    );
    // Its mark mirrors its verdict: a return arrow, then a tick.
    expect(
      [...document.querySelectorAll(".rows .row-item .line2")]
        .map((line) => line.getAttribute("data-verdict"))
        .join(","),
    ).toBe("dismissed,valid");
  });

  test("the row's address is its own session's", async () => {
    await openSessions(() => ({ sessions: [REVIEW], checks: 0 }));
    const href =
      document.querySelector(".rows .row-item a.row")?.getAttribute("href") ??
      "";
    expect(href).toBe("/t/acme-corp/agent-sessions/report-review/rrun_1");
  });

  test("a review row opens its session on the page, read-only: the report it was given, the verdict card, no box, the attempt link and a way back", async () => {
    const { fake } = await openSessions(() => ({
      sessions: [REVIEW],
      checks: 0,
    }));
    click(document.querySelector(".rows .row-item a.row") as HTMLElement);
    await settle();
    await settle();
    expect(calls(fake, "reportSession")[0]?.args.slice(1)).toEqual([
      "acme-corp",
      "rrun_1",
    ]);
    const panel = document.querySelector("[data-report-check]");
    expect(panel?.getAttribute("data-run")).toBe("rrun_1");
    expect(text(panel?.querySelector(".check-title") ?? null)).toBe(
      "Report review · R-11",
    );
    expect(text(panel?.querySelector(".chip.kind") ?? null)).toBe(
      "Report reviewer",
    );
    expect(text(panel?.querySelector(".asked-label") ?? null)).toBe(
      "From bit · the report to check",
    );
    expect(text(panel?.querySelector(".claim") ?? null)).toBe(
      "Account A reads account B's invoices through the export.",
    );
    expect(
      [...(panel?.querySelectorAll("[data-proof]") ?? [])]
        .map((each) => each.getAttribute("data-proof"))
        .join(","),
    ).toBe("export.txt,shots/b-invoice.png");
    // A cited identity request shows the actor it ties (Follow-ups M).
    expect(
      [
        ...(panel?.querySelectorAll('[aria-label="Cited requests"] li') ?? []),
      ].map((each) => text(each)),
    ).toEqual(["6204", "6210 identifies alice (alice@acme.test)"]);
    expect(
      [...(panel?.querySelectorAll(".markers li") ?? [])]
        .map((each) => text(each))
        .join(" | "),
    ).toBe("M1 observed 6204 | M2 not checked");
    expect(text(panel?.querySelector(".verdict-word") ?? null)).toBe(
      "Returned · return 1 of 3",
    );
    expect(text(panel?.querySelector(".verdict-reason") ?? null)).toBe(
      "Two claims are not matched to a proof: the export and the audit log.",
    );
    expect(text(panel?.querySelector(".checked") ?? null)).toBe(
      "Checked Attempt 2 · Can account A read account B's invoice?",
    );
    // No box: a check judges one report and ends; nothing here acts.
    expect(panel?.querySelector("textarea")).toBeNull();
    expect(text(panel)).toContain("Report reviewer sessions can't be messaged");
    expect(panel?.querySelectorAll("button:not(.back)").length).toBe(
      panel?.querySelectorAll(".check-chat button").length,
    );
    click(panel?.querySelector("button.back") as HTMLButtonElement);
    await settle();
    expect(document.querySelector("[data-report-check]")).toBeNull();
    expect(document.querySelectorAll(".rows .row-item").length).toBe(1);
  });

  test("a report's triage run is the triager's row and opens as a triager session", async () => {
    const TRIAGE: AgentSessionView = {
      ...REVIEW,
      kind: "triager",
      key: "report-run:rrun_3",
      subject: "Triage · R-13",
      subjectId: "rrun_3",
      definition: "Triager",
      reportCheck: {
        ...REVIEW.reportCheck!,
        runId: "rrun_3",
        reportId: "R-13",
        stage: "triage",
        verdict: "dismissed",
        reason: "6204 is account A's own invoice.",
        reportState: "dismissed",
        count: 2,
      },
    };
    const { fake } = await openSessions(() => ({
      sessions: [TRIAGE],
      checks: 0,
    }));
    expect(text(document.querySelector(".rows .row-item"))).toContain(
      "Dismissed · 2 of 3",
    );
    fake.onReportSession = (_b, targetId, runId) => {
      const view = reportSessionView({ targetId, runId });
      return ok({
        ...view,
        run: { ...view.run, stage: "triage", verdict: "dismissed" },
        report: { ...view.report, reportId: "R-13", count: 2 },
      });
    };
    expect(
      document.querySelector(".rows .row-item a.row")?.getAttribute("href"),
    ).toBe("/t/acme-corp/agent-sessions/report-triage/rrun_3");
    click(document.querySelector(".rows .row-item a.row") as HTMLElement);
    await settle();
    await settle();
    const panel = document.querySelector("[data-report-check]");
    expect(text(panel?.querySelector(".check-title") ?? null)).toBe(
      "Triage · R-13",
    );
    expect(text(panel?.querySelector(".chip.kind") ?? null)).toBe("Triager");
    expect(text(panel?.querySelector(".verdict-word") ?? null)).toBe(
      "Dismissed · 2 of 3",
    );
    expect(text(panel)).toContain("Triager sessions can't be messaged");
  });

  test("moving straight from a review to a report's triage names the triager throughout", async () => {
    const { app, fake } = await openSessions(() => ({
      sessions: [REVIEW],
      checks: 0,
    }));
    app.showCheckSession("report-review", "rrun_1");
    await settle();
    await settle();
    fake.onReportSession = (_b, targetId, runId) => {
      const view = reportSessionView({ targetId, runId });
      return ok({ ...view, run: { ...view.run, stage: "triage" } });
    };
    app.showCheckSession("report-triage", "rrun_3");
    await settle();
    await settle();
    expect(text(document.querySelector("[data-report-check]"))).toContain(
      "Triager sessions can't be messaged",
    );
  });

  test("a report check that ran on Pi carries no not-confined warning: the reviewer and the triager are confined there too (Follow-ups H)", async () => {
    const { fake } = await openSessions(() => ({
      sessions: [REVIEW],
      checks: 0,
    }));
    for (const stage of ["review", "triage"] as const) {
      fake.onReportSession = (_b, targetId, runId) => {
        const view = reportSessionView({ targetId, runId });
        return ok({
          ...view,
          run: { ...view.run, stage, driver: "pi", instanceId: "pi-gone" },
        });
      };
      click(document.querySelector(".rows .row-item a.row") as HTMLElement);
      await settle();
      await settle();
      const panel = document.querySelector("[data-report-check]");
      expect(panel === null ? "no panel" : "panel").toBe("panel");
      expect(panel?.querySelector("[data-warning]")).toBeNull();
      expect(text(panel)).not.toContain("not confined");
      expect(text(panel)).not.toContain("running commands");
      click(panel?.querySelector("button.back") as HTMLButtonElement);
      await settle();
    }
  });

  test("a third return reads the same opened as in the list: return 3 of 3, stored anyway (F6b-2 review 1, L3)", async () => {
    const THIRD: AgentSessionView = {
      ...REVIEW,
      reportCheck: {
        ...REVIEW.reportCheck!,
        reason: "Quote the response.",
        reportState: "accepted",
        findingId: "F-2",
        count: 3,
      },
    };
    const { fake } = await openSessions(() => ({
      sessions: [THIRD],
      checks: 0,
    }));
    const said = "return 3 of 3 · stored as F-2 anyway, needs your attention";
    expect(text(document.querySelector(".rows .row-item"))).toContain(
      `Returned · Quote the response. · ${said}`,
    );
    fake.onReportSession = (_b, targetId, runId) => {
      const view = reportSessionView({ targetId, runId });
      return ok({
        ...view,
        report: {
          ...view.report,
          state: "accepted",
          findingId: "F-2",
          count: 3,
        },
      });
    };
    click(document.querySelector(".rows .row-item a.row") as HTMLElement);
    await settle();
    await settle();
    expect(
      text(document.querySelector("[data-report-check] .verdict-word") ?? null),
    ).toBe(`Returned · ${said}`);
  });

  test("a session the server cannot find says so in its sentence", async () => {
    const { fake } = await openSessions(() => ({
      sessions: [REVIEW],
      checks: 0,
    }));
    fake.onReportSession = (_b, _t, runId) =>
      refused(
        new ReportRunNotFound({
          runId,
          detail: `No check session ${runId} is recorded on this target's reports.`,
        }),
      );
    click(document.querySelector(".rows .row-item a.row") as HTMLElement);
    await settle();
    await settle();
    expect(text(document.querySelector("[data-report-check]"))).toContain(
      "No check session rrun_1 is recorded on this target's reports.",
    );
  });
});

describe("a report check's second line (findings loop F6b-2, A7 E9)", () => {
  const line = (
    over: Partial<NonNullable<AgentSessionView["reportCheck"]>>,
    state: AgentSessionView["state"] = "ended",
  ) =>
    reportCheckLine({
      state,
      reportCheck: { ...REVIEW.reportCheck!, ...over },
    });

  test("a third return keeps its 3 of 3 and says the report was stored anyway, for you to look at", () => {
    expect(
      line({
        verdict: "returned",
        reason: "Quote the response.",
        count: 3,
        reportState: "accepted",
        findingId: "F-2",
      }).text,
    ).toBe(
      "Returned · Quote the response. · return 3 of 3 · stored as F-2 anyway, needs your attention",
    );
    expect(
      line({
        verdict: "returned",
        reason: "Quote the response.",
        count: 1,
        reportState: "returned",
        findingId: null,
      }).text,
    ).toBe("Returned · Quote the response. · return 1 of 3");
  });

  test("running, it says what it checks the report against", () => {
    expect(line({ verdict: null }, "live").text).toBe(
      "Reviewing R-11 against its proofs",
    );
    expect(line({ verdict: null, stage: "triage" }, "live").text).toBe(
      "Checking R-11 against the requests it cites",
    );
  });

  test("a run with no verdict says the report waits on you only while its review has failed", () => {
    expect(
      line({
        verdict: null,
        reason: "The server stopped while the check ran.",
        reportState: "review_failed",
        run: 3,
        runs: 3,
      }),
    ).toEqual({
      text: "No verdict · The server stopped while the check ran. · the report waits on you · run 3 of 3",
      tone: "warning",
      mark: "unchecked",
    });
    expect(
      line({
        verdict: null,
        reason: null,
        reportState: "accepted",
        run: 1,
        runs: 2,
      }),
    ).toEqual({
      text: "No verdict · run 1 of 2",
      tone: "muted",
      mark: "unchecked",
    });
  });

  test("a triage run that found the report valid says it went on to review", () => {
    expect(line({ stage: "triage", verdict: "valid", count: null }).text).toBe(
      "Valid · sent to review",
    );
  });

  test("a long reason is cut to its first line, short", () => {
    const long = "x".repeat(120);
    expect(line({ reason: `${long}\nsecond` }).text).toBe(
      `Returned · ${"x".repeat(79)}… · return 1 of 3`,
    );
  });
});

const calls = (fake: FakeServer, method: string) =>
  fake.calls.filter((call) => call.method === method);
