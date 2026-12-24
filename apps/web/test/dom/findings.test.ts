/**
 * The Findings list (A13) and a Finding page (A14), findings loop F6a, mounted against a real
 * `App` over the hand-written control plane: what each state says, what Withdraw sends, an
 * old revision read-only, the rail's count of live findings and the live re-read. Asserted on strings,
 * never on nodes.
 */
import { afterEach, describe, expect, test } from "bun:test";

import type {
  FindingDetailView,
  FindingRevisionView,
  FindingSummary,
} from "@bit/contracts";

import { App, GOALS_REFRESH_MS } from "../../src/lib/app.svelte";
import Sidebar from "../../src/lib/components/Sidebar.svelte";
import TitleBar from "../../src/lib/components/TitleBar.svelte";
import Finding from "../../src/lib/screens/Finding.svelte";
import Findings from "../../src/lib/screens/Findings.svelte";
import { pathOf, placeOf } from "../../src/lib/place";
import { FakeCountdown } from "../fakeCountdown";
import {
  FakeServer,
  liveCursor,
  liveItem,
  ok,
  targetSummary,
  targetView,
} from "../fakeServer";

import { click, clickOn, mountInto, settle, type Mounted } from "./dom";

const AT = 1_795_000_000_000;

const summary = (
  number: number,
  over: Partial<FindingSummary> = {},
): FindingSummary => ({
  findingId: `F-${String(number)}`,
  number,
  claim: `Claim ${String(number)}.`,
  revision: 1,
  createdAt: AT + number,
  withdrawnAt: null,
  withdrawReason: null,
  report: { state: "none", sourceRevision: null, needsOperator: false },
  sourceGoal: { goalId: "goal_1", title: "Account isolation", ended: false },
  sourceIntent: {
    intentId: `int_${String(number)}`,
    question: `Does claim ${String(number)} hold?`,
  },
  sourceAttemptId: `att_${String(number)}`,
  ...over,
});

const revision = (
  n: number,
  over: Partial<FindingRevisionView> = {},
): FindingRevisionView => ({
  revision: n,
  claim: "Any signed-in customer can read another account's invoice by its id.",
  impact: null,
  limitations: null,
  observationIds: ["obs_1"],
  evidenceIds: ["5010", "5012"],
  author: n === 1 ? "bit" : "planner",
  roundId: n === 1 ? null : `rnd_${String(n)}`,
  harnessSessionId: null,
  whatChanged:
    n === 1
      ? "Confirmed: its finding intent completed positive."
      : `Change ${String(n)}.`,
  createdAt: AT + n,
  ...over,
});

/** F-6 at revision 2: a limitation added since bit stored it, under a report from revision 1. */
const detail = (over: Partial<FindingDetailView> = {}): FindingDetailView => {
  const second = revision(2, {
    limitations: "Only issued invoices; drafts answer 404.",
    whatChanged: "Limitation from the draft-invoice observation.",
  });
  return {
    finding: summary(6, {
      claim: second.claim,
      revision: 2,
      report: { state: "stale", sourceRevision: 1, needsOperator: false },
      sourceAttemptId: "att_b",
    }),
    shown: second,
    history: [second, revision(1)],
    report: {
      sourceRevision: 1,
      content: "## Any signed-in customer can read another account's invoice",
      reviewNotes: null,
      needsOperator: false,
      createdAt: AT,
    },
    intent: {
      intentId: "int_6",
      goalId: "goal_1",
      question: "Does GET /api/v2/invoices/{id} check the caller's account?",
      status: "completed_positive",
      createdAt: AT - 86_400_000,
      goalEndedAt: null,
    },
    builtOn: [
      {
        intentId: "int_old",
        question: "How do the invoice routes answer for a draft?",
        status: "completed_positive",
        goalId: "goal_old",
        goalTitle: "Invoices, first pass",
        goalStatus: "completed_met",
        goalEndedAt: AT - 1_000,
        linked: true,
        observations: [
          {
            observationId: "obs_9",
            goalId: "goal_old",
            goalTitle: "Invoices, first pass",
            goalEnded: true,
            intentId: "int_old",
            outcome: "positive",
            line: "Drafts answer 404.",
          },
        ],
      },
    ],
    markers: [
      {
        kind: "present",
        text: "alice's token gets back account B's invoice",
        result: "observed",
        note: "req 5012",
        requestIds: ["5012"],
      },
      {
        kind: "absent",
        text: "a 403",
        result: null,
        note: null,
        requestIds: [],
      },
    ],
    attempts: [
      {
        attemptId: "att_a",
        number: 1,
        status: "succeeded",
        verdict: "inconclusive",
        worker: "pi-main · glm-5.3",
        startedAt: AT,
        endedAt: AT + 1,
      },
      {
        attemptId: "att_b",
        number: 2,
        status: "succeeded",
        verdict: "positive",
        worker: "claude-code · claude-haiku-5-5",
        startedAt: AT + 2,
        endedAt: AT + 3,
      },
    ],
    observations: [
      {
        observationId: "obs_1",
        goalId: "goal_1",
        goalTitle: "Account isolation",
        goalEnded: false,
        intentId: "int_6",
        outcome: "positive",
        line: "alice read invoice inv_8790 of account B.",
      },
      {
        observationId: "obs_9",
        goalId: "goal_old",
        goalTitle: "Invoices, first pass",
        goalEnded: true,
        intentId: "int_old",
        outcome: "positive",
        line: "Drafts answer 404.",
      },
    ],
    ...over,
  };
};

let mounted: Mounted | undefined;
/** Takes the mounted page down, for a test that mounts a second one. */
const unmount = (): void => {
  mounted?.destroy();
  mounted = undefined;
};
afterEach(unmount);

const open = async (arrange: (fake: FakeServer) => void = () => {}) => {
  const fake = new FakeServer();
  arrange(fake);
  const clock = new FakeCountdown();
  const app = new App(fake, clock);
  app.password = "correct-horse";
  await app.connect();
  app.openTarget("acme-corp");
  await settle();
  return { app, fake, clock };
};

const showList = async (arrange: (fake: FakeServer) => void = () => {}) => {
  const opened = await open(arrange);
  opened.app.toSection("findings");
  await settle();
  mounted = mountInto(Findings, { app: opened.app });
  await settle();
  return opened;
};

const showPage = async (
  findingId: string,
  revisionAsked?: number,
  arrange: (fake: FakeServer) => void = () => {},
) => {
  const opened = await open((fake) => {
    fake.findingPages.set("F-6", detail());
    arrange(fake);
  });
  opened.app.openFinding(findingId, revisionAsked);
  await settle();
  mounted = mountInto(Finding, { app: opened.app });
  await settle();
  return opened;
};

const squash = (value: string | null | undefined): string =>
  (value ?? "").replace(/\s+/g, " ").trim();
const text = (selector = "body"): string =>
  squash(document.querySelector(selector)?.textContent);
const all = (selector: string): string[] =>
  [...document.querySelectorAll(selector)].map((each) =>
    squash(each.textContent),
  );
const button = (words: string): HTMLButtonElement => {
  const found = [
    ...document.querySelectorAll<HTMLButtonElement>("button"),
  ].find((each) => squash(each.textContent) === words);
  if (found === undefined) throw new Error(`no button "${words}"`);
  return found;
};
const hasButton = (words: string): boolean =>
  [...document.querySelectorAll("button")].some(
    (each) => squash(each.textContent) === words,
  );

describe("the Findings list (A13)", () => {
  test("empty: what makes a finding, and no table", async () => {
    await showList();
    expect(text("[data-part='empty'] h2")).toBe("No findings yet");
    expect(text("[data-part='empty']")).toContain(
      "the intent completes positive and bit stores the finding here",
    );
    expect(document.querySelector(".table")).toBeNull();
    // The way on is to the goals, where finding intents are opened (n2).
    const link = document.querySelector<HTMLAnchorElement>(
      "[data-part='empty'] a",
    );
    expect(squash(link?.textContent)).toBe("Go to Goals");
    expect(link?.getAttribute("href")).toBe("/t/acme-corp");
  });

  test("a handful: needs-you first as the server orders them; report words, behind never invalid; withdrawn rows dimmed with the reason", async () => {
    await showList((fake) => {
      fake.findingsPage = {
        needsYou: 1,
        findings: [
          summary(8, {
            report: {
              state: "current",
              sourceRevision: 1,
              needsOperator: true,
            },
          }),
          summary(7, {
            revision: 4,
            report: { state: "stale", sourceRevision: 2, needsOperator: false },
          }),
          summary(5, {
            report: {
              state: "current",
              sourceRevision: 1,
              needsOperator: false,
            },
          }),
          summary(3, {
            withdrawnAt: AT + 30,
            withdrawReason: "Known issue #4502.",
          }),
        ],
      };
    });
    expect(all(".row .id")).toEqual(["F-8", "F-7", "F-5", "F-3"]);
    expect(all(".row .report .label")).toEqual([
      "Needs your attention",
      "Report is behind the finding",
      "Current",
      "No report yet",
    ]);
    expect(all(".row .report-sub")).toEqual([
      "Flagged by the reviewer",
      "Written from revision 2, finding is at 4",
      "Written from revision 1",
    ]);
    expect(text(".table")).not.toMatch(/invalid|verif/i);
    expect(all(".row.withdrawn .id")).toEqual(["F-3"]);
    expect(text(".row.withdrawn [data-part='withdrawn']")).toContain(
      ": Known issue #4502.",
    );
    expect(text(".row .from")).toBe("Account isolation › Does claim 8 hold?");
    expect(text(".foot")).toBe(
      "4 findings · 1 needs your attention · 1 withdrawn",
    );
    // A row is a link to its page.
    expect(
      document.querySelector<HTMLAnchorElement>("a.row")?.getAttribute("href"),
    ).toBe("/t/acme-corp/findings/F-8");
  });

  test("Show withdrawn is on by default; off hides withdrawn rows; search narrows by claim, id, goal or reason", async () => {
    const { app } = await showList((fake) => {
      fake.findingsPage = {
        needsYou: 0,
        findings: [
          summary(2, { claim: "Coupons apply twice." }),
          summary(1, { withdrawnAt: AT, withdrawReason: "Out of scope." }),
        ],
      };
    });
    const toggle = document.querySelector<HTMLInputElement>(
      "#findings-withdrawn",
    );
    expect(toggle?.checked).toBe(true);
    expect(text(".switch-label")).toBe("Show withdrawn 1");
    click(toggle as HTMLInputElement);
    await settle();
    expect(app.findings.showWithdrawn).toBe(false);
    expect(all(".row .id")).toEqual(["F-2"]);
    click(toggle as HTMLInputElement);
    await settle();
    app.findings.query = "scope";
    await settle();
    expect(all(".row .id")).toEqual(["F-1"]);
    app.findings.query = "nothing like it";
    await settle();
    expect(text(".none")).toBe("No finding matches “nothing like it”.");
  });

  test("a finding.* record re-reads the list once, a burst included, and nothing else does", async () => {
    const { fake, clock } = await open();
    fake.watch.send(liveCursor({ sequence: 0, caughtUp: true }));
    await settle();
    const timers = () =>
      clock.live.filter((armed) => armed.ms === GOALS_REFRESH_MS);
    const before = fake.countOf("findings");
    fake.watch.send(
      liveItem({ id: "record:x1", sequence: 1, kind: "observation.recorded" }),
    );
    await settle();
    expect(timers()).toHaveLength(0);
    fake.watch.send(
      liveItem({ id: "record:x2", sequence: 2, kind: "finding.stored" }),
    );
    fake.watch.send(
      liveItem({ id: "record:x3", sequence: 3, kind: "finding.updated" }),
    );
    await settle();
    expect(timers()).toHaveLength(1);
    timers()[0]?.fire();
    await settle();
    expect(fake.countOf("findings")).toBe(before + 1);
  });
});

describe("the rail's Findings count (round findpage)", () => {
  /** The rail's own figure beside Findings, and whether it is drawn as anything but quiet. */
  const badge = (): string => {
    const count = document.querySelector('[data-item="findings"] .count');
    return `${squash(count?.textContent)}${/attention|waiting|uncovered/.test(count?.className ?? "") ? " (loud)" : ""}`;
  };
  const withRail = async (
    counted: number,
    arrange: (fake: FakeServer) => void = () => {},
  ) => {
    const opened = await open((fake) => {
      fake.onTarget = (_baseUrl, targetId) =>
        ok(
          targetView(targetSummary({ id: targetId, name: targetId }), {
            findings: counted,
          }),
        );
      arrange(fake);
    });
    mounted = mountInto(Sidebar, { app: opened.app });
    await settle();
    return opened;
  };
  const LIVE_TWO = {
    needsYou: 1,
    findings: [
      summary(3, {
        report: { state: "current", sourceRevision: 1, needsOperator: true },
      }),
      summary(2, { withdrawnAt: AT, withdrawReason: "Out of scope." }),
      summary(1),
    ],
  };

  test("the live findings: the target's count before the list is read, then the list's, withdrawn ones out; quiet, whoever needs the operator", async () => {
    const { app, fake } = await withRail(3);
    expect(badge()).toBe("3");
    expect(app.navWaiting("findings")).toBe(false);
    fake.findingsPage = LIVE_TWO;
    app.toSection("findings");
    await settle();
    expect(badge()).toBe("2");
    expect(app.navWaiting("findings")).toBe(false);
  });

  test("none, no count: from the target, and from a list of withdrawn ones only", async () => {
    const { app, fake } = await withRail(0);
    expect(document.querySelector('[data-item="findings"] .count')).toBeNull();
    fake.findingsPage = {
      needsYou: 0,
      findings: [summary(1, { withdrawnAt: AT, withdrawReason: "No." })],
    };
    app.toSection("findings");
    await settle();
    expect(app.findings.view?.findings).toHaveLength(1);
    expect(document.querySelector('[data-item="findings"] .count')).toBeNull();
  });

  test("it moves on another page when a finding is stored, and again when one is withdrawn", async () => {
    const { app, fake, clock } = await withRail(1);
    app.toSection("observations");
    fake.watch.send(liveCursor({ sequence: 0, caughtUp: true }));
    await settle();
    expect(badge()).toBe("1");
    const record = async (sequence: number, kind: string) => {
      fake.watch.send(
        liveItem({ id: `record:x${String(sequence)}`, sequence, kind }),
      );
      await settle();
      clock.live.find((armed) => armed.ms === GOALS_REFRESH_MS)?.fire();
      await settle();
    };
    fake.findingsPage = {
      needsYou: 0,
      findings: [summary(3), summary(2), summary(1)],
    };
    await record(1, "finding.stored");
    expect(badge()).toBe("3");
    fake.findingsPage = LIVE_TWO;
    await record(2, "finding.withdrawn");
    expect(badge()).toBe("2");
    expect(app.navItem).toBe("observations");
  });

  /** The live feed breaks, and comes back with everything it missed as history. */
  const dropAndCatchUp = async (
    fake: FakeServer,
    clock: FakeCountdown,
    meanwhile: () => void,
  ) => {
    fake.watch.close({ _tag: "failed", detail: "Failed to fetch" });
    await settle();
    meanwhile();
    clock.fire();
    await settle();
    fake.watch.send(
      liveItem({ id: "record:w1", sequence: 1, kind: "finding.withdrawn" }),
    );
    fake.watch.send(liveCursor({ sequence: 1, caughtUp: true }));
    await settle();
  };

  test("back after the feed broke, the list is read again: a finding withdrawn meanwhile is out of the count (R1-M1)", async () => {
    const { app, fake, clock } = await withRail(3, (server) => {
      server.findingsPage = {
        needsYou: 0,
        findings: [summary(3), summary(2), summary(1)],
      };
    });
    app.toSection("findings");
    await settle();
    app.toSection("observations");
    fake.watch.send(liveCursor({ sequence: 0, caughtUp: true }));
    await settle();
    expect(badge()).toBe("3");
    await dropAndCatchUp(fake, clock, () => {
      fake.findingsPage = LIVE_TWO;
    });
    expect(badge()).toBe("2");
  });

  test("and the open finding's page with it (R1-M1)", async () => {
    const { fake, clock } = await showPage("F-6");
    fake.watch.send(liveCursor({ sequence: 0, caughtUp: true }));
    await settle();
    expect(document.querySelector("[data-part='withdrawn']")).toBeNull();
    await dropAndCatchUp(fake, clock, () => {
      const page = detail();
      fake.findingPages.set("F-6", {
        ...page,
        finding: {
          ...page.finding,
          withdrawnAt: Date.now(),
          withdrawReason: "Out of scope.",
        },
      });
    });
    // No "on" before "today" (R1-L4).
    expect(text("[data-part='withdrawn'] .panel-title")).toMatch(
      /^Withdrawn by you today \d/,
    );
    expect(text("[data-part='withdrawn'] .quote")).toBe("“Out of scope.”");
  });

  test("a finding stored just after switching target is counted, though the other target's re-read was still waiting (R1-L5)", async () => {
    const { app, fake, clock } = await withRail(1);
    fake.watch.send(liveCursor({ sequence: 0, caughtUp: true }));
    fake.watch.send(
      liveItem({ id: "record:a1", sequence: 1, kind: "finding.stored" }),
    );
    await settle();
    app.openTarget("other-corp");
    await settle();
    fake.watch.send(liveCursor({ sequence: 0, caughtUp: true }));
    await settle();
    expect(badge()).toBe("1");
    fake.findingsPage = { needsYou: 0, findings: [summary(2), summary(1)] };
    fake.watch.send(
      liveItem({ id: "record:b1", sequence: 1, kind: "finding.stored" }),
    );
    await settle();
    for (const armed of clock.live)
      if (armed.ms === GOALS_REFRESH_MS) armed.fire();
    await settle();
    expect(app.viewTargetId).toBe("other-corp");
    expect(badge()).toBe("2");
  });
});

describe("a Finding page (A14)", () => {
  const hrefs = (selector: string): string[] =>
    [...document.querySelectorAll<HTMLAnchorElement>(`${selector} a`)].map(
      (each) =>
        `${squash(each.textContent)} → ${each.getAttribute("href") ?? ""}`,
    );
  /** Mounts F-6 as `page` has it. */
  const showing = (page: FindingDetailView, revisionAsked?: number) =>
    showPage("F-6", revisionAsked, (fake) => {
      fake.findingPages.set("F-6", page);
    });

  test("the header: the id, the claim, where it came from on one line, the report behind the finding, confirmed from its attempt; Withdraw… and no Verify", async () => {
    const { app } = await showPage("F-6");
    expect(pathOf(placeOf(app))).toBe("/t/acme-corp/findings/F-6");
    // No way back of its own: the title bar's crumb is it.
    expect(
      document.querySelector('.page a[href="/t/acme-corp/findings"]'),
    ).toBe(null);
    expect(text("header .id")).toBe("F-6");
    expect(text("[data-part='claim-title']")).toBe(
      "Any signed-in customer can read another account's invoice by its id.",
    );
    expect(text(".from")).toBe(
      "Account isolation › Does GET /api/v2/invoices/{id} check the caller's account? · Revision 2 · history",
    );
    // Cut with an ellipsis, so each says itself whole on hover.
    expect(
      [...document.querySelectorAll<HTMLElement>(".from [title]")].map(
        (each) => each.title,
      ),
    ).toEqual([
      "Account isolation",
      "Does GET /api/v2/invoices/{id} check the caller's account?",
    ]);
    expect(text("[data-part='report-state']")).toBe(
      "Report is behind the finding (written from revision 1, finding is at 2)",
    );
    expect(text("[data-part='confirmed']")).toMatch(/, from Attempt 2$/);
    expect(hasButton("Withdraw…")).toBe(true);
    // Verification is v2: no button, no "Never verified", nothing disabled in its place.
    expect(text("body")).not.toMatch(/verif|invalid/i);
  });

  test("the title bar: Findings, the way back, then the finding's id; the list has neither", async () => {
    const { app } = await open((fake) => {
      fake.findingPages.set("F-6", detail());
    });
    mounted = mountInto(TitleBar, { app });
    app.toSection("findings");
    await settle();
    expect(document.querySelector(".crumb-leaf")).toBeNull();
    app.openFinding("F-6");
    await settle();
    expect(all(".crumb-plain, .crumb-leaf")).toEqual(["Findings", "F-6"]);
    // The page's only way back: a real link, with the rail hidden too.
    app.drawerHidden = true;
    await settle();
    expect(all(".crumb-plain, .crumb-leaf")).toEqual(["Findings", "F-6"]);
    const crumb = document.querySelector("a.crumb-plain")!;
    expect(crumb.getAttribute("href")).toBe("/t/acme-corp/findings");
    expect(clickOn(crumb, { ctrlKey: true }).defaultPrevented).toBe(false);
    expect(pathOf(placeOf(app))).toBe("/t/acme-corp/findings/F-6");
    click(crumb);
    await settle();
    expect(pathOf(placeOf(app))).toBe("/t/acme-corp/findings");
    expect(document.querySelector(".crumb-leaf")).toBeNull();
  });

  test("claim, impact and limitations at the revision shown; a text written since the report says so", async () => {
    await showPage("F-6");
    expect(text("[aria-label='Claim'] .count")).toBe("at revision 2");
    expect(text("[data-part='field-claim']")).toBe(
      "Claim Any signed-in customer can read another account's invoice by its id.",
    );
    expect(text("[data-part='field-impact']")).toBe("Impact Not written yet.");
    expect(text("[data-part='field-limitations']")).toBe(
      "Limitations Only issued invoices; drafts answer 404. Planner · revision 2 Added in revision 2 · not in the report",
    );
  });

  test("code in the claim is only what it marks as code, and the title drops the marks", async () => {
    const page = detail();
    const claim = "`GET /api/{id}` returns inv_8790 to `alice`.";
    await showing({ ...page, shown: { ...page.shown, claim } });
    expect(all("[data-part='field-claim'] code")).toEqual([
      "GET /api/{id}",
      "alice",
    ]);
    expect(text("[data-part='field-claim'] .prose")).toBe(
      "GET /api/{id} returns inv_8790 to alice.",
    );
    expect(text("[data-part='claim-title']")).toBe(
      "GET /api/{id} returns inv_8790 to alice.",
    );
  });

  test("markers with the confirming attempt's results: ticked when it came out as the claim needs, the absent one when it was not seen", async () => {
    const page = detail();
    const marker = (
      kind: "present" | "absent" | "negative_control",
      result: "observed" | "not_observed" | "not_checked" | null,
    ) => ({
      kind,
      text: "a 403",
      result,
      note: result === null ? null : "in 5012",
      requestIds: ["5012", "5010"],
    });
    await showing({
      ...page,
      markers: [
        marker("present", "observed"),
        marker("present", "not_observed"),
        marker("absent", "not_observed"),
        marker("absent", "observed"),
        marker("negative_control", "observed"),
        marker("negative_control", "not_checked"),
        marker("absent", null),
      ],
    });
    expect(
      [...document.querySelectorAll<HTMLElement>(".marker")].map(
        (each) =>
          `${squash(each.querySelector(".kind")?.textContent)}: ${squash(each.querySelector(".result")?.textContent)} ${each.querySelector(".tick svg") === null ? "-" : "✓"}`,
      ),
    ).toEqual([
      // 5012 is said in the line; 5010 also shows it, by the report's own record.
      "Present: Observed: in 5012 5010 ✓",
      "Present: Not observed: in 5012 5010 -",
      "Absent: Not observed: in 5012 5010 ✓",
      "Absent: Observed: in 5012 5010 -",
      "Negative control: Observed: in 5012 5010 ✓",
      "Negative control: Not checked: in 5012 5010 -",
      "Absent: No result reported 5012 5010 -",
    ]);
    expect(text(".marker .declared")).toBe("Declared: a 403");
    expect(text("[aria-label='Markers'] .declared-note")).toBe(
      "declared before testing · results from Attempt 2",
    );
  });

  test("the report behind the finding: what the finding says now that it does not, and what is as it has it", async () => {
    await showPage("F-6");
    expect(text("[data-part='report'] .aside")).toBe(
      "written from revision 1 · plain markdown",
    );
    expect(text("[data-part='behind'] .behind-title")).toBe(
      "Report is behind the finding (written from revision 1, finding is at 2)",
    );
    expect(all("[data-part='changed']")).toEqual([
      "+ Limitations: Only issued invoices; drafts answer 404.",
    ]);
    expect(text("[data-part='behind-foot']")).toMatch(
      /^Revision 2 · .+ · Planner\. Nothing else changed: claim, impact, observations and requests are as the report has them\.$/,
    );
    expect(text(".report-text")).toBe(
      "## Any signed-in customer can read another account's invoice",
    );
    unmount();
    // Current: nothing to say.
    const page = detail();
    await showing({
      ...page,
      finding: {
        ...page.finding,
        report: { state: "current", sourceRevision: 2, needsOperator: false },
      },
      report: {
        ...(page.report as NonNullable<FindingDetailView["report"]>),
        sourceRevision: 2,
      },
    });
    expect(document.querySelector("[data-part='behind']")).toBeNull();
    expect(text("[data-part='report-state']")).toBe(
      "Current, written from revision 2",
    );
    unmount();
    await showing({
      ...page,
      finding: {
        ...page.finding,
        report: { state: "none", sourceRevision: null, needsOperator: false },
      },
      report: null,
    });
    expect(text("[data-part='report']")).toBe("Report draft No report yet.");
    expect(text("[data-part='report-state']")).toBe("No report yet");
  });

  test("where it came from: the finding intent with its attempts, observations and requests, and the intents it builds on, another goal's ended one said so", async () => {
    await showPage("F-6");
    expect(hrefs("[data-part='finding-intent']")).toEqual([
      "Account isolation → /t/acme-corp/goals/goal_1",
      "Open intent → /t/acme-corp/goals/goal_1/intents?intent=int_6",
      "Transcript → /t/acme-corp/goals/goal_1/intents/int_6/attempts/att_a",
      "Transcript → /t/acme-corp/goals/goal_1/intents/int_6/attempts/att_b",
      "obs_1 → /t/acme-corp/goals/goal_1/intents?intent=int_6&observation=obs_1",
    ]);
    expect(all("[data-attempt]")).toEqual([
      "Attempt 1 ? Inconclusive pi-main · glm-5.3 0 s Transcript",
      "Attempt 2 + Positive claude-code · claude-haiku-5-5 confirmed it 0 s Transcript",
    ]);
    expect(text("[data-part='requests']")).toBe("Requests 5010 · 5012");
    expect(hrefs("[data-part='built-on']")).toEqual([
      "Invoices, first pass → /t/acme-corp/goals/goal_old",
      "Open intent → /t/acme-corp/goals/goal_old/intents?intent=int_old",
      "obs_9 → /t/acme-corp/goals/goal_old/intents?intent=int_old&observation=obs_9",
    ]);
    expect(text("[data-built-on='int_old'] .meta")).toMatch(
      /^Invoices, first pass Goal ended .+ · completed · positive · linked by the finding intent · Open intent$/,
    );
    expect(text("[data-observation='obs_9']")).toBe(
      "obs_9 Drafts answer 404. · positive · the finding rests on it",
    );
    expect(text("[data-part='ended-goal-note']")).toMatch(
      /^This goal ended on .+ \(completed · met\)\. .+ the finding does not depend on the goal still running\.$/,
    );
  });

  test("a card says an update brought it in; a long list folds, never what the revision names or what is contested", async () => {
    const page = detail();
    const [card] = page.builtOn;
    if (card === undefined) throw new Error("no card");
    const [one] = card.observations;
    if (one === undefined) throw new Error("no observation");
    const named = { ...page.shown, observationIds: ["obs_1", "obs_9"] };
    await showing({
      ...page,
      shown: named,
      history: [named, revision(1)],
      builtOn: [
        { ...card, intentId: "int_c", linked: false, observations: [one] },
        {
          ...card,
          observations: [
            ...Array.from({ length: 7 }, (_, index) => ({
              ...one,
              observationId: `obs_2${String(index)}`,
            })),
            {
              ...one,
              observationId: "obs_30",
              contested: {
                reason: "No.",
                decidedBy: "triager" as const,
                requestIds: [],
              },
            },
            one,
          ],
          goalEndedAt: Date.now(),
        },
      ],
    });
    expect(text("[data-part='built-on'] > .label")).toBe(
      "Intents it builds on",
    );
    expect(text("[data-built-on='int_c'] .meta")).toContain(
      "linked at revision 2",
    );
    const ids = () => all("[data-built-on='int_old'] .obs");
    expect(ids()).toEqual([
      "obs_20",
      "obs_21",
      "obs_22",
      "obs_23",
      "obs_24",
      "obs_30",
      "obs_9",
    ]);
    // Said once for the goal, on its last card, with no "on" before "today" (R1-L4).
    expect(text("[data-part='ended-goal-note']")).toMatch(
      /^This goal ended today \d/,
    );
    expect(all("[data-part='ended-goal-note']")).toHaveLength(1);
    click(button("Show 2 more observations"));
    await settle();
    expect(ids()).toHaveLength(9);
    expect(hasButton("Show 2 more observations")).toBe(false);
  });

  test("history, newest first, at the bottom; an old revision opens read-only with the way back", async () => {
    const { app } = await showPage("F-6");
    expect(all("[data-part='history'] .rev-row .rwhat")).toEqual([
      "Limitation from the draft-invoice observation. · changed limitations",
      "Confirmed: its finding intent completed positive.",
    ]);
    // Each chip on its own revision, and only there (n3).
    expect(all("[data-part='history'] .rev-row .chips")).toEqual([
      "Current",
      "Report written from this",
    ]);
    // A live finding has no withdrawal line.
    expect(document.querySelector("[data-part='withdrawal-line']")).toBeNull();
    expect(text("[data-part='history'] .count")).toBe("2 revisions");
    expect(all("[data-part='history'] .rev-row .rby")).toEqual([
      "Planner · round rnd_2",
      "bit · its finding intent was confirmed",
    ]);
    expect(hrefs("[data-part='history']")).toEqual([
      "Open → /t/acme-corp/findings/F-6?revision=1",
    ]);
    click(
      document.querySelector("[data-part='history'] a") as HTMLAnchorElement,
    );
    await settle();
    expect(pathOf(placeOf(app))).toBe("/t/acme-corp/findings/F-6?revision=1");
    expect(text("[data-part='old-revision']")).toMatch(
      /^Viewing revision 1 \(read-only\) · Back to current .+ · bit · its finding intent was confirmed · the finding is now at revision 2$/,
    );
    expect(text(".from .rev")).toBe("Revision 1 of 2 · read-only");
    expect(text("[aria-label='Claim'] .count")).toBe("at revision 1");
    expect(text("[data-part='field-limitations']")).toBe(
      "Limitations Not written yet.",
    );
    // The report's state is said of the revision on the page.
    expect(text("[data-part='report-state']")).toBe(
      "Written from this revision",
    );
    expect(document.querySelector("[data-part='behind']")).toBeNull();
    expect(hrefs("[data-part='history']")).toEqual([
      "Open → /t/acme-corp/findings/F-6",
    ]);
    // Nothing is editable on an old revision: the way back stands where Withdraw… did.
    expect(hasButton("Withdraw…")).toBe(false);
    expect(text(".actions")).toBe("Back to current");
    click(document.querySelector(".actions a") as HTMLAnchorElement);
    await settle();
    expect(pathOf(placeOf(app))).toBe("/t/acme-corp/findings/F-6");
    expect(hasButton("Withdraw…")).toBe(true);
  });

  test("a long history folds past twelve lines; the fold opens on a click, and is open when it holds the revision shown", async () => {
    const page = detail();
    const history = Array.from({ length: 15 }, (_, index) =>
      revision(15 - index),
    );
    const at = (n: number): FindingDetailView => ({
      ...page,
      finding: { ...page.finding, revision: 15 },
      shown: history.find((each) => each.revision === n) ?? page.shown,
      history,
    });
    const numbers = () =>
      all("[data-part='history'] .rn").map((each) => Number(each));
    await showing(at(15));
    expect(numbers()).toEqual([15, 14, 13, 12, 11, 10, 9, 8, 7, 6, 5, 4]);
    expect(text("[data-part='history'] .count")).toBe("15 revisions");
    click(button("Show 3 earlier revisions"));
    await settle();
    expect(numbers()).toHaveLength(15);
    unmount();
    await showing(at(2), 2);
    expect(numbers()).toHaveLength(15);
    unmount();
    await showing({ ...at(15), history: history.slice(0, 12) });
    expect(numbers()).toHaveLength(12);
    expect(text("[data-part='history']")).not.toContain("earlier");
  });

  test("Withdraw… needs a reason, sends it, and the page shows the finding withdrawn with no way to undo it", async () => {
    const { fake } = await showPage("F-6");
    click(button("Withdraw…"));
    await settle();
    expect(text("[role='dialog'] h2")).toBe("Withdraw F-6?");
    // A14 P9: a short question, with no × and no rules across it.
    expect(document.querySelector("[role='dialog'] .x")).toBeNull();
    expect(document.querySelector(".panel.plain")).not.toBeNull();
    expect(text("[role='dialog']")).toContain(
      "There is no un-withdraw in this version.",
    );
    expect(button("Withdraw").disabled).toBe(true);
    // A normal primary action, not a red one: nothing is deleted (n1).
    expect(button("Withdraw").className).toContain("primary");
    expect(button("Withdraw").className).not.toContain("danger");
    const field = document.querySelector<HTMLTextAreaElement>(
      "#finding-withdraw-reason",
    );
    if (field === null) throw new Error("no reason field");
    field.value = "Known issue, already reported as #4502.";
    field.dispatchEvent(new Event("input", { bubbles: true }));
    await settle();
    expect(button("Withdraw").disabled).toBe(false);
    click(button("Withdraw"));
    await settle();
    expect(
      fake.calls
        .filter((call) => call.method === "withdrawFinding")
        .map((call) => JSON.stringify(call.args.slice(1))),
    ).toEqual([
      JSON.stringify([
        "acme-corp",
        "F-6",
        "Known issue, already reported as #4502.",
      ]),
    ]);
    expect(document.querySelector("[role='dialog']")).toBeNull();
    // A14 P5: the chip beside the id, the reason quoted above everything else.
    expect(text("[data-part='withdrawn-chip']")).toBe("Withdrawn");
    expect(text("[data-part='withdrawn'] .quote")).toBe(
      "“Known issue, already reported as #4502.”",
    );
    expect(text("[data-part='withdrawn']")).toContain("Withdrawn by you on ");
    expect(hasButton("Withdraw…")).toBe(false);
    // Its own history line, newest, by the operator, with the reason — not a revision (L2).
    expect(all("[data-part='history'] .rev-row .rby")).toEqual([
      "You · the operator",
      "Planner · round rnd_2",
      "bit · its finding intent was confirmed",
    ]);
    expect(text("[data-part='withdrawal-line'] .rwhat")).toBe(
      "Withdrawn: Known issue, already reported as #4502. · not a revision: revision 2 stays current",
    );
    expect(text("[data-part='withdrawal-line'] .rwhen")).not.toBe("");
    // The withdrawal is a line, and not counted as a revision.
    expect(text("[data-part='history'] h2 + *")).toBe("2 revisions");
    expect(text("[data-part='claim-title']")).toBe(
      "Any signed-in customer can read another account's invoice by its id.",
    );
  });

  test("an observation F5 marks contested says so with the reason whole; the request its dismissed check was over points at it; the rest say nothing (L3; F6a review 2, L1)", async () => {
    const reason =
      "Request 5010 is a GET of /api/invoices/inv_77 sent with alice's session cookie, and its response is a 200 carrying an invoice whose owner field reads alice and whose total is 12.00 EUR. So it shows the caller's own invoice, not bob's.";
    expect(reason.length).toBeGreaterThan(200);
    await showPage("F-6", undefined, (fake) => {
      const page = detail();
      fake.findingPages.set("F-6", {
        ...page,
        observations: page.observations.map((observation) =>
          observation.observationId === "obs_1"
            ? {
                ...observation,
                contested: {
                  reason,
                  decidedBy: "triager",
                  requestIds: ["5010"],
                },
              }
            : observation,
        ),
      });
    });
    const mark = `Contested by its attempt's result check: the triager dismissed the result its attempt ended with over request 5010 — "${reason}"`;
    expect(text("[data-observation='obs_1'] [data-part='contested']")).toBe(
      mark,
    );
    expect(
      document.querySelector(
        "[data-observation='obs_9'] [data-part='contested']",
      ),
    ).toBeNull();
    expect(all("[data-contested-request]")).toEqual([
      "5010, cited by obs_1: contested — see the mark on obs_1",
    ]);
    // Every request is still listed: nothing is left out.
    expect(text("[data-part='requests'] .requests")).toBe("5010 · 5012");
  });

  test("a finding the target does not hold says so, with the way back", async () => {
    await showPage("F-77");
    expect(text("[data-part='missing']")).toBe(
      "No such finding F-77 is not a finding of this target. Back to Findings",
    );
  });
});

describe("a Finding page's report and proofs (A14 P1/P2/P7)", () => {
  const FOLDER = "/home/op/bit/targets/acme/findings/F-6/proofs";
  const RAW =
    "GET /api/v2/invoices/inv_8790 HTTP/1.1\nAuthorization: Bearer test-alice\n\nHTTP/1.1 200 OK\n\n{}";
  const withProofs = (
    over: Partial<FindingDetailView> = {},
    state: "copied" | "missing" | "not_copied" = "copied",
  ): FindingDetailView => {
    const base = detail();
    const there = state !== "missing";
    return {
      ...base,
      report: {
        sourceRevision: 1,
        content:
          "## Steps\n1. Read alice's own invoice (req-5010).\n2. Read `account B's` (req-5012), not req-50120.",
        reviewNotes: null,
        needsOperator: false,
        createdAt: AT,
        reportId: "rpt_13",
        acceptedBy: "reviewer",
      },
      proofs: {
        folder: FOLDER,
        state,
        files: [
          {
            name: "req-5010.http",
            size: there ? 482 : null,
            present: there,
            requestId: "req-5010",
            exchange: there
              ? {
                  method: "GET",
                  path: "/api/v2/invoices/inv_5531",
                  status: 200,
                }
              : null,
          },
          {
            name: "req-5012.http",
            size: there ? 12_700 : null,
            present: there,
            requestId: "req-5012",
            exchange: there
              ? {
                  method: "GET",
                  path: "/api/v2/invoices/inv_8790",
                  status: null,
                }
              : null,
          },
          {
            name: "notes/summary.md",
            size: there ? 90 : null,
            present: there,
            requestId: null,
            exchange: null,
          },
        ],
      },
      ...over,
    };
  };
  const page = (
    over: Partial<FindingDetailView> = {},
    state?: "copied" | "missing" | "not_copied",
  ) =>
    showPage("F-6", undefined, (fake) => {
      fake.findingPages.set("F-6", withProofs(over, state));
      fake.proofFiles.set("F-6/req-5012.http", RAW);
      fake.proofFiles.set("F-6/notes/summary.md", "# What it shows\nbob's.");
    });
  const report = (
    over: Partial<NonNullable<FindingDetailView["report"]>>,
  ): Partial<FindingDetailView> => ({
    report: {
      ...(withProofs().report as NonNullable<FindingDetailView["report"]>),
      ...over,
    },
  });
  const row = (name: string): HTMLButtonElement => {
    const found = document.querySelector<HTMLButtonElement>(
      `[data-proof='${name}'] .proof-row`,
    );
    if (found === null) throw new Error(`no proof row ${name}`);
    return found;
  };
  const cite = (id: string): HTMLElement => {
    const found = document.querySelector<HTMLElement>(
      `[data-part='report-text'] [data-cite='${id}']`,
    );
    if (found === null) throw new Error(`no citation ${id}`);
    return found;
  };

  test("the proofs: the folder, and a row for each file with what the file says of itself, else its name; its path and size", async () => {
    await page();
    expect(text("[data-part='proofs'] .count")).toBe("3");
    expect(text("[data-part='proofs-folder']")).toBe(FOLDER);
    expect(all("[data-part='proofs'] .proof-row")).toEqual([
      "req-5010 GET /api/v2/invoices/inv_5531 → 200 findings/F-6/proofs/req-5010.http · 482 B",
      // No status in the file: none is said.
      "req-5012 GET /api/v2/invoices/inv_8790 findings/F-6/proofs/req-5012.http · 12.4 KB",
      "summary.md findings/F-6/proofs/notes/summary.md · 90 B",
    ]);
    expect(document.querySelector("[data-part='proofs-state']")).toBeNull();
    // A report that cites no identity request lists none (encv R1-n2).
    expect(document.querySelector("[data-part='identities']")).toBeNull();
  });

  test("the accepted report lists the identity requests it cites, as its review session does (encv R1-n2)", async () => {
    await page(
      report({
        identities: [
          { caidoId: "180", actorId: "alice", account: "alice" },
          { caidoId: "174", actorId: "attacker", account: null },
        ],
      }),
    );
    expect(text("[data-part='identities']")).toBe(
      "Identity requests: 180 identifies alice (alice) · 174 identifies attacker",
    );
  });

  test("a proof opens on a click, request and response apart, and closes on another; one that is no exchange opens whole", async () => {
    const { fake, clock } = await page();
    click(row("req-5012.http"));
    await settle();
    const parts = () =>
      [
        ...document.querySelectorAll<HTMLElement>("[data-part='proof-text']"),
      ].map((each) => `${each.dataset["kind"] ?? ""}: ${each.textContent}`);
    expect(parts()).toEqual([
      "request: GET /api/v2/invoices/inv_8790 HTTP/1.1\nAuthorization: Bearer test-alice",
      "response: HTTP/1.1 200 OK\n\n{}",
    ]);
    expect(all("[data-proof='req-5012.http'] .open .label")).toEqual([
      "Request",
      "Response",
    ]);
    expect(row("req-5012.http").getAttribute("aria-expanded")).toBe("true");
    expect(
      JSON.stringify(
        fake.calls
          .filter((each) => each.method === "findingProof")[0]
          ?.args.slice(1),
      ),
    ).toBe(JSON.stringify(["acme-corp", "F-6", "req-5012.http"]));
    click(row("req-5012.http"));
    await settle();
    expect(parts()).toEqual([]);
    click(row("notes/summary.md"));
    await settle();
    expect(parts()).toEqual(["file: # What it shows\nbob's."]);
    // A live re-read of the page leaves the open proof open (R1-L5).
    const reads = fake.countOf("finding");
    fake.watch.send(liveCursor({ sequence: 0, caughtUp: true }));
    fake.watch.send(
      liveItem({ id: "record:x1", sequence: 1, kind: "finding.updated" }),
    );
    await settle();
    clock.live.find((armed) => armed.ms === GOALS_REFRESH_MS)?.fire();
    await settle();
    expect(fake.countOf("finding")).toBe(reads + 1);
    expect(parts()).toEqual(["file: # What it shows\nbob's."]);
    // One the server will not read says why, in its words.
    click(row("req-5010.http"));
    await settle();
    expect(text("[data-part='proof-refused']")).toBe(
      "req-5010.http is not in F-6's proofs folder any more.",
    );
  });

  test("Copy copies the report's own markdown; Copy raw the file as captured, not the pieces it is shown in", async () => {
    await page();
    const copied: string[] = [];
    const before = Object.getOwnPropertyDescriptor(navigator, "clipboard");
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        writeText: (value: string) => {
          copied.push(value);
          return Promise.resolve();
        },
      },
    });
    try {
      click(button("Copy"));
      await settle();
      click(row("req-5012.http"));
      await settle();
      click(button("Copy raw"));
      await settle();
    } finally {
      if (before === undefined) Reflect.deleteProperty(navigator, "clipboard");
      else Object.defineProperty(navigator, "clipboard", before);
    }
    expect(copied).toEqual([withProofs().report?.content ?? "", RAW]);
  });

  test("a capture that was cut says where in bytes, not characters (F6b-2 review 1, n6)", async () => {
    const { fake } = await page();
    // 600 two-byte characters shown of a 2 KB file: 1.2 KB, not 617 characters.
    fake.onFindingProof = (_baseUrl, _targetId, _findingId, file) =>
      ok({
        name: file,
        size: 2_048,
        content: `GET /a HTTP/1.1\n\n${"é".repeat(600)}`,
        shownBytes: 1_217,
        truncated: true,
      });
    click(row("req-5012.http"));
    await settle();
    expect(text("[data-part='proof-cut']")).toBe(
      `Cut at 1.2 KB of 2.0 KB: the whole file is at ${FOLDER}/req-5012.http.`,
    );
    // Not split either, as its row says no exchange: the rest is not here (R1-L2).
    expect(
      document
        .querySelector("[data-part='proof-text']")
        ?.getAttribute("data-kind"),
    ).toBe("file");
  });

  test("a cited request lights its proof row on hover; a click opens it and goes to it, and never closes it; a longer id is not it", async () => {
    await page();
    expect(all("[data-part='report-text'] [data-cite]")).toEqual([
      "req-5010",
      "req-5012",
    ]);
    // The report's text is unchanged by it: plain markdown, marks and all.
    expect(
      document.querySelector("[data-part='report-text']")?.textContent,
    ).toBe(withProofs().report?.content ?? "");
    const lit = () =>
      [...document.querySelectorAll<HTMLElement>(".proof.lit")].map(
        (each) => each.dataset["proof"],
      );
    cite("req-5012").dispatchEvent(new Event("mouseenter"));
    await settle();
    expect(lit()).toEqual(["req-5012.http"]);
    cite("req-5012").dispatchEvent(new Event("mouseleave"));
    await settle();
    expect(lit()).toEqual([]);
    const gone: string[] = [];
    const before = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = function (this: Element) {
      gone.push(this.id);
    };
    try {
      for (let clicks = 0; clicks < 2; clicks += 1) {
        click(cite("req-5012"));
        await settle();
        expect(
          all("[data-proof='req-5012.http'] [data-part='proof-text']"),
        ).toHaveLength(2);
      }
    } finally {
      Element.prototype.scrollIntoView = before;
    }
    expect(gone).toEqual(["proof-req-5012.http", "proof-req-5012.http"]);
    expect(lit()).toEqual(["req-5012.http"]);
    expect(cite("req-5012").className).toContain("lit");
    expect(cite("req-5010").className).not.toContain("lit");
  });

  test("a marker's requests and the revision's own link to their proofs, where there is one", async () => {
    const base = withProofs();
    await page({
      shown: { ...base.shown, evidenceIds: ["req-5010", "req-77"] },
      markers: [
        {
          kind: "present",
          text: "bob's invoice",
          result: "observed",
          note: "seen in req-5012, a 200",
          requestIds: ["req-5012", "req-5010", "req-77"],
        },
      ],
    });
    expect(text(".marker .result")).toBe(
      "Observed: seen in req-5012, a 200 req-5010 req-77",
    );
    expect(all(".marker [data-cite]")).toEqual(["req-5012", "req-5010"]);
    expect(all("[data-part='requests'] [data-cite]")).toEqual(["req-5010"]);
    expect(text("[data-part='requests'] .requests")).toBe("req-5010 · req-77");
    click(document.querySelector(".marker [data-cite]") as HTMLElement);
    await settle();
    expect(
      text("[data-proof='req-5012.http'] [data-part='proof-text']"),
    ).toContain("GET /api/v2/invoices/inv_8790");
  });

  test("a report longer than its box is cut, with a way to all of it; a short one has none", async () => {
    await page();
    expect(hasButton("Show the whole report")).toBe(false);
    unmount();
    const height = (name: "scrollHeight" | "clientHeight", value: number) => {
      const before = Object.getOwnPropertyDescriptor(
        HTMLElement.prototype,
        name,
      );
      Object.defineProperty(HTMLElement.prototype, name, {
        configurable: true,
        get: () => value,
      });
      return () => {
        if (before === undefined)
          Reflect.deleteProperty(HTMLElement.prototype, name);
        else Object.defineProperty(HTMLElement.prototype, name, before);
      };
    };
    const restore = [height("scrollHeight", 900), height("clientHeight", 555)];
    try {
      await page();
      const box = () =>
        document.querySelector("[data-part='report-text']")?.className ?? "";
      expect(box()).toContain("cut");
      click(button("Show the whole report"));
      await settle();
      expect(box()).not.toContain("cut");
      click(button("Show less of the report"));
      await settle();
      expect(box()).toContain("cut");
    } finally {
      for (const undo of restore) undo();
    }
  });

  test("the reviewer's notes are folded under the report, with who accepted it and its id beside them", async () => {
    await page(report({ reviewNotes: "Took out one sentence: req-5010." }));
    expect(text(".notes-row")).toBe(
      "Reviewer's notes Accepted by the reviewer · report rpt_13",
    );
    expect(document.querySelector("[data-part='review-notes']")).toBeNull();
    expect(document.querySelector("[data-part='flagged']")).toBeNull();
    click(button("Reviewer's notes"));
    await settle();
    expect(text("[data-part='review-notes']")).toBe(
      "Took out one sentence: req-5010.",
    );
    expect(all("[data-part='review-notes'] [data-cite]")).toEqual(["req-5010"]);
    unmount();
    // No notes: who accepted it is still said, and there is nothing to open.
    await page();
    expect(hasButton("Reviewer's notes")).toBe(false);
    expect(text("[data-part='accepted-by']")).toBe(
      "Accepted by the reviewer · report rpt_13",
    );
    unmount();
    await page(report({ acceptedBy: "operator" }));
    expect(text("[data-part='accepted-by']")).toBe(
      "Accepted by you without review · report rpt_13",
    );
  });

  test("flagged for the operator: the notes are open at the top and not folded below; gone once it is withdrawn", async () => {
    const flagged = {
      ...report({ needsOperator: true, reviewNotes: "Ids are not shown." }),
      finding: {
        ...withProofs().finding,
        report: {
          state: "current" as const,
          sourceRevision: 2,
          needsOperator: true,
        },
      },
    };
    await page(flagged);
    expect(text("[data-part='flagged']")).toBe(
      "The reviewer flagged this report: needs your attention returned to its worker 3 times without agreement Reviewer's notes Ids are not shown.",
    );
    expect(hasButton("Reviewer's notes")).toBe(false);
    expect(text("[data-part='report-state']")).toBe(
      "Needs your attention The reviewer returned it 3 times without agreement",
    );
    unmount();
    await page({
      ...flagged,
      finding: {
        ...flagged.finding,
        withdrawnAt: AT,
        withdrawReason: "Known.",
      },
    });
    expect(document.querySelector("[data-part='flagged']")).toBeNull();
    expect(hasButton("Reviewer's notes")).toBe(true);
    expect(text("[data-part='report-state']")).not.toContain("attention");
  });

  test("proofs missing: the note names the path; the rows stay, marked missing, and do not open; a citation goes to its row", async () => {
    const { fake } = await page({}, "missing");
    expect(text("[data-part='proofs-state']")).toBe(
      `The proofs folder is not on disk. ${FOLDER} was moved or deleted. The rows stay; the raw requests and responses show again once the folder is back at that path.`,
    );
    expect(all("[data-part='proofs'] .proof-row")).toEqual([
      "req-5010 Missing on disk findings/F-6/proofs/req-5010.http",
      "req-5012 Missing on disk findings/F-6/proofs/req-5012.http",
      "summary.md Missing on disk findings/F-6/proofs/notes/summary.md",
    ]);
    expect(
      [
        ...document.querySelectorAll<HTMLButtonElement>(
          "[data-part='proofs'] .proof-row",
        ),
      ].map((each) => String(each.disabled)),
    ).toEqual(["true", "true", "true"]);
    click(cite("req-5012"));
    await settle();
    expect(fake.countOf("findingProof")).toBe(0);
  });

  test("not copied says bit tries again at each start, and that a note that stays means the copy is failing (n9); a finding with no proofs says so", async () => {
    await page({}, "not_copied");
    expect(text("[data-part='proofs-state']")).toBe(
      `Not copied: the report was accepted, and its proofs are not in ${FOLDER} yet. bit tries the copy again each time it starts. If this note is still here after a restart, the copy is failing, and the server's log says why.`,
    );
    unmount();
    await showPage("F-6");
    expect(text("[data-part='proofs']")).toBe(
      "Proofs 0 No proofs: this finding was not confirmed by a report.",
    );
    expect(document.querySelector("[data-part='accepted-by']")).toBeNull();
  });
});
