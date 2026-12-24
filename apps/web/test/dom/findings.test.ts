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

import { click, mountInto, settle, type Mounted } from "./dom";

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
      },
      { kind: "absent", text: "a 403", result: null, note: null },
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
});

describe("a Finding page (A14)", () => {
  test("the header: the claim, where it came from, the report behind the finding, confirmed from its attempt; Withdraw… and no Verify", async () => {
    const { app } = await showPage("F-6");
    expect(pathOf(placeOf(app))).toBe("/t/acme-corp/findings/F-6");
    expect(text("[data-part='claim-title']")).toBe(
      "Any signed-in customer can read another account's invoice by its id.",
    );
    expect(text(".from")).toBe(
      "Account isolation › Does GET /api/v2/invoices/{id} check the caller's account? · Revision 2 · history",
    );
    expect(text("[data-part='report-state']")).toBe(
      "Report is behind the finding · Written from revision 1, finding is at 2",
    );
    expect(text(".meta")).toContain("from Attempt 2");
    expect(hasButton("Withdraw…")).toBe(true);
    // Verification is v2; proofs arrived with F6b-2, in their own block.
    expect(text("body")).not.toMatch(/verif|invalid/i);
  });

  test("claim, impact and limitations at the revision shown; markers with the confirming attempt's results", async () => {
    await showPage("F-6");
    expect(text("[aria-label='Claim']")).toBe(
      "Claim at revision 2 Claim Any signed-in customer can read another account's invoice by its id. Impact Not written yet. Limitations Only issued invoices; drafts answer 404.",
    );
    expect(all(".marker")).toEqual([
      "Present Declared: alice's token gets back account B's invoice Observed: req 5012",
      "Absent Declared: a 403 No result reported",
    ]);
    expect(text("[aria-label='Markers'] .note")).toBe(
      "Declared before testing · results from Attempt 2",
    );
  });

  test("the stored report, behind the finding; trace-back links to the goal, the intent, its attempts and observations of another, ended goal", async () => {
    await showPage("F-6");
    expect(text("[data-part='report'] .note")).toContain(
      "Written from revision 1",
    );
    // With a space either side of the dot: live, a Svelte whitespace trim had glued the
    // time to it ("09:10· behind").
    expect(text("[data-part='report'] .note")).toMatch(
      /\S · behind the finding, which is at revision 2$/,
    );
    expect(text(".report-text")).toBe(
      "## Any signed-in customer can read another account's invoice",
    );
    const hrefs = [
      ...document.querySelectorAll<HTMLAnchorElement>(
        "[aria-label='Where it came from'] a",
      ),
    ].map(
      (each) =>
        `${squash(each.textContent)} → ${each.getAttribute("href") ?? ""}`,
    );
    expect(hrefs).toEqual([
      "Account isolation → /t/acme-corp/goals/goal_1",
      "Does GET /api/v2/invoices/{id} check the caller's account? → /t/acme-corp/goals/goal_1/intents?intent=int_6",
      "Attempt 1 → /t/acme-corp/goals/goal_1/intents/int_6/attempts/att_a",
      "Attempt 2 → /t/acme-corp/goals/goal_1/intents/int_6/attempts/att_b",
      "obs_1 → /t/acme-corp/goals/goal_1/intents?intent=int_6&observation=obs_1",
      "obs_9 → /t/acme-corp/goals/goal_old/intents?intent=int_old&observation=obs_9",
    ]);
    expect(text("[data-observation='obs_9']")).toContain(
      "goal Invoices, first pass (ended)",
    );
    expect(text("[aria-label='Where it came from']")).toContain("5010 · 5012");
  });

  test("history, newest first, at the bottom; an old revision opens read-only with the way back", async () => {
    const { app } = await showPage("F-6");
    expect(all("[data-part='history'] .rev-row .rwhat")).toEqual([
      "Limitation from the draft-invoice observation. · changed limitations",
      "Confirmed: its finding intent completed positive. Report written from this",
    ]);
    // The chip marks the revision the stored report came from, and only that one (n3).
    expect(all("[data-part='report-source']")).toEqual([
      "Report written from this",
    ]);
    // A live finding has no withdrawal line.
    expect(document.querySelector("[data-part='withdrawal-line']")).toBeNull();
    expect(text("[data-part='history'] .caps")).toBe("History 2");
    expect(all("[data-part='history'] .rev-row .rby")).toEqual([
      "Planner · round rnd_2",
      "bit · its finding intent was confirmed",
    ]);
    expect(all("[data-part='history'] .ropen")).toEqual(["Current", "Open"]);
    const openOld = [
      ...document.querySelectorAll<HTMLAnchorElement>(
        "[data-part='history'] a",
      ),
    ].find((each) => squash(each.textContent) === "Open");
    expect(openOld?.getAttribute("href")).toBe(
      "/t/acme-corp/findings/F-6?revision=1",
    );
    click(openOld as HTMLAnchorElement);
    await settle();
    expect(pathOf(placeOf(app))).toBe("/t/acme-corp/findings/F-6?revision=1");
    expect(text("[data-part='old-revision']")).toBe(
      "Viewing revision 1 of 2, read-only · Back to current",
    );
    expect(text("[aria-label='Claim'] .caps")).toBe("Claim at revision 1");
    expect(text("[aria-label='Claim']")).toContain(
      "Limitations Not written yet.",
    );
    // Nothing is editable on an old revision.
    expect(hasButton("Withdraw…")).toBe(false);
  });

  test("Withdraw… needs a reason, sends it, and the page shows the finding withdrawn with no way to undo it", async () => {
    const { fake } = await showPage("F-6");
    click(button("Withdraw…"));
    await settle();
    expect(text("[role='dialog'] h2")).toBe("Withdraw F-6?");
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
    expect(text("[data-part='withdrawn']")).toContain(
      ": Known issue, already reported as #4502.",
    );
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
    expect(text("[data-part='history'] .caps")).toBe("History 3");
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
    expect(all("[data-request]")).toEqual([
      "5010, cited by obs_1: contested — see the mark on obs_1",
    ]);
    // Every request is still listed: nothing is left out.
    expect(text("[aria-label='Where it came from']")).toContain("5010 · 5012");
  });

  test("a finding the target does not hold says so, with the way back", async () => {
    await showPage("F-77");
    expect(text("[data-part='missing']")).toBe(
      "No such finding F-77 is not a finding of this target. Back to Findings",
    );
  });
});

describe("a Finding page's proofs and who accepted its report (findings loop F6b-2, A14 P1/P2/P7)", () => {
  const FOLDER = "/home/op/bit/targets/acme/findings/F-6/proofs";
  const withProofs = (
    over: Partial<FindingDetailView> = {},
    state: "copied" | "missing" | "not_copied" = "copied",
  ): FindingDetailView => {
    const base = detail();
    return {
      ...base,
      report: {
        sourceRevision: 1,
        content:
          "## Steps\n1. Read alice's own invoice (req-5010).\n2. Read account B's (req-5012), not req-50120.",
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
            size: state === "missing" ? null : 482,
            present: state !== "missing",
            requestId: "req-5010",
          },
          {
            name: "req-5012.http",
            size: state === "missing" ? null : 12_700,
            present: state !== "missing",
            requestId: "req-5012",
          },
          {
            name: "notes/summary.md",
            size: state === "missing" ? null : 90,
            present: state !== "missing",
            requestId: null,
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
      fake.proofFiles.set(
        "F-6/req-5012.http",
        "GET /api/v2/invoices/inv_8790 HTTP/1.1\nAuthorization: Bearer test-alice",
      );
    });

  test("the proofs: the folder, each file with the request it shows and its size; report and proofs side by side", async () => {
    await page();
    expect(text("[data-part='proofs'] h2")).toBe("Proofs 3");
    expect(text("[data-part='proofs-folder']")).toBe(FOLDER);
    expect(all("[data-part='proofs'] .proof-row")).toEqual([
      "req-5010 req-5010.http 482 B",
      "req-5012 req-5012.http 12.4 KB",
      "— notes/summary.md 90 B",
    ]);
    expect(document.querySelector("[data-part='proofs-state']")).toBeNull();
    // A report that cites no identity request lists none (encv R1-n2).
    expect(document.querySelector("[data-part='identities']")).toBeNull();
    // The two blocks share one pair of columns, as Claim and Markers do.
    expect(
      document.querySelector("[data-part='report']")?.parentElement?.className,
    ).toContain("grid");
    expect(
      document.querySelector("[data-part='proofs']")?.parentElement?.className,
    ).toContain("grid");
  });

  test("the accepted report lists the identity requests it cites, as its review session does (encv R1-n2)", async () => {
    const base = withProofs();
    await page({
      report: {
        ...(base.report as NonNullable<FindingDetailView["report"]>),
        identities: [
          { caidoId: "180", actorId: "alice", account: "alice" },
          { caidoId: "174", actorId: "attacker", account: null },
        ],
      },
    });
    expect(text("[data-part='identities']")).toBe(
      "Identity requests: 180 identifies alice (alice) · 174 identifies attacker",
    );
  });

  test("a proof opens as captured on a click, and closes on another", async () => {
    const { fake } = await page();
    const row = document.querySelector<HTMLButtonElement>(
      "[data-proof='req-5012.http'] .proof-row",
    );
    click(row as HTMLButtonElement);
    await settle();
    expect(text("[data-proof='req-5012.http'] [data-part='proof-text']")).toBe(
      "GET /api/v2/invoices/inv_8790 HTTP/1.1 Authorization: Bearer test-alice",
    );
    expect(row?.getAttribute("aria-expanded")).toBe("true");
    expect(
      JSON.stringify(
        fake.calls
          .filter((each) => each.method === "findingProof")[0]
          ?.args.slice(1),
      ),
    ).toBe(JSON.stringify(["acme-corp", "F-6", "req-5012.http"]));
    click(row as HTMLButtonElement);
    await settle();
    expect(document.querySelector("[data-part='proof-text']")).toBeNull();
    // One the server will not read says why, in its words.
    click(
      document.querySelector<HTMLButtonElement>(
        "[data-proof='req-5010.http'] .proof-row",
      ) as HTMLButtonElement,
    );
    await settle();
    expect(text("[data-proof='req-5010.http'] .note")).toBe(
      "req-5010.http is not in F-6's proofs folder any more.",
    );
  });

  test("a capture that was cut says where in bytes, not characters (F6b-2 review 1, n6)", async () => {
    const { fake } = await page();
    // 600 two-byte characters shown of a 2 KB file: 1,200 bytes, not 600.
    fake.onFindingProof = (_baseUrl, _targetId, _findingId, file) =>
      ok({
        name: file,
        size: 2_048,
        content: "é".repeat(600),
        shownBytes: 1_200,
        truncated: true,
      });
    click(
      document.querySelector<HTMLButtonElement>(
        "[data-proof='req-5012.http'] .proof-row",
      ) as HTMLButtonElement,
    );
    await settle();
    expect(text("[data-proof='req-5012.http'] .note")).toBe(
      `Cut at 1.2 KB of 2.0 KB: the whole file is at ${FOLDER}/req-5012.http.`,
    );
  });

  test("a cited request in the report lights its proof row on hover and opens it on a click; a longer id is not it", async () => {
    await page();
    expect(all("[data-part='report-text'] [data-cite]")).toEqual([
      "req-5010",
      "req-5012",
    ]);
    // The report's text is unchanged by it.
    expect(text("[data-part='report-text']")).toBe(
      "## Steps 1. Read alice's own invoice (req-5010). 2. Read account B's (req-5012), not req-50120.",
    );
    const cite = document.querySelector<HTMLButtonElement>(
      "[data-cite='req-5012']",
    ) as HTMLButtonElement;
    cite.dispatchEvent(new Event("mouseenter"));
    await settle();
    expect(
      document
        .querySelector("[data-proof='req-5012.http']")
        ?.classList.contains("lit"),
    ).toBe(true);
    expect(
      document
        .querySelector("[data-proof='req-5010.http']")
        ?.classList.contains("lit"),
    ).toBe(false);
    cite.dispatchEvent(new Event("mouseleave"));
    await settle();
    expect(document.querySelectorAll(".proof.lit").length).toBe(0);
    click(cite);
    await settle();
    expect(
      text("[data-proof='req-5012.http'] [data-part='proof-text']"),
    ).toContain("GET /api/v2/invoices/inv_8790");
  });

  test("who accepted the report: the reviewer; after three returns, flagged for you; you, without review", async () => {
    await page();
    expect(text("[data-part='accepted-by']")).toBe(
      "Accepted by the reviewer · report rpt_13",
    );
    unmount();
    await page({
      report: {
        ...(withProofs().report as NonNullable<FindingDetailView["report"]>),
        needsOperator: true,
      },
    });
    expect(text("[data-part='accepted-by']")).toBe(
      "Accepted by the reviewer after 3 returns · needs your attention · report rpt_13",
    );
    unmount();
    await page({
      report: {
        ...(withProofs().report as NonNullable<FindingDetailView["report"]>),
        acceptedBy: "operator",
      },
    });
    expect(text("[data-part='accepted-by']")).toBe(
      "Accepted by you without review · report rpt_13",
    );
  });

  test("proofs missing: the note names the path; the rows stay, marked missing, and do not open", async () => {
    await page({}, "missing");
    expect(text("[data-part='proofs-state']")).toBe(
      `The proofs folder is not on disk. ${FOLDER} was moved or deleted. The rows stay; the raw requests and responses show again once the folder is back at that path.`,
    );
    expect(all("[data-part='proofs'] .proof-row")).toEqual([
      "req-5010 req-5010.http Missing on disk",
      "req-5012 req-5012.http Missing on disk",
      "— notes/summary.md Missing on disk",
    ]);
    expect(
      [
        ...document.querySelectorAll<HTMLButtonElement>(
          "[data-part='proofs'] .proof-row",
        ),
      ].map((each) => String(each.disabled)),
    ).toEqual(["true", "true", "true"]);
    // The report still marks its citations.
    expect(all("[data-part='report-text'] [data-cite]")).toEqual([
      "req-5010",
      "req-5012",
    ]);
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
