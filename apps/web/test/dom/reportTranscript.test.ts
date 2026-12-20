/**
 * A finding intent's worker transcript (findings loop F6b-2, A12 W7, W8).
 *
 * What only a rendered page can show: `submit_report` as what it submitted with its
 * receipt; each `await_report_verdict` as its own row, never folded into "Ran N commands",
 * named by what it answered — still reviewing, returned with the reviewer's notes quoted,
 * accepted as F-n, with the operator — the verdict notice as one quiet line of bit's own;
 * and the end_attempt card on a finding intent: Result in place of Verdict, Confirmed
 * linking the finding, ∅ Not confirmed with its markers, Inconclusive with its reason.
 *
 * Strings only: never a node or an array of nodes in an assertion (AGENTS.md).
 */
import { afterEach, describe, expect, test } from "bun:test";

import type {
  AttemptNarration,
  IntentAttemptView,
  IntentReportView,
  IntentView,
  LiveItem,
} from "@bit/contracts";

import { App } from "../../src/lib/app.svelte";
import Target from "../../src/lib/screens/Target.svelte";
import TitleBar from "../../src/lib/components/TitleBar.svelte";
import { applyPlace, parsePath } from "../../src/lib/place";
import { reportToolRow } from "../../src/lib/reportRows";
import { FakeCountdown } from "../fakeCountdown";
import {
  FakeServer,
  attemptNarration,
  AT,
  goalView,
  intentView,
  ok,
  liveCursor,
  liveItem,
  replayItem,
} from "../fakeServer";
import { mountInto, settle, type Mounted } from "./dom";

let mounted: Mounted[] = [];
afterEach(() => {
  for (const each of mounted) each.destroy();
  mounted = [];
});

const ATTEMPT = "att_7";
const LINK = "/t/acme-corp/goals/goal_1/intents/intent-1/attempts/att_7";
const CLAIM =
  "Any signed-in customer can read another account's invoice by its id";

const words = (node: Element | null | undefined): string =>
  (node?.textContent ?? "").replace(/\s+/g, " ").trim();
const page = () => document.querySelector(".attempt-page");
const thread = (): string => words(page()?.querySelector("ol.groups"));

const attemptOf = (
  over: Partial<IntentAttemptView> = {},
): IntentAttemptView => ({
  attemptId: ATTEMPT,
  number: 2,
  status: "running",
  chainIndex: 1,
  pill: { harness: null, model: "claude-haiku-4-5", thinking: null },
  definitionId: "worker",
  harnessSessionId: "ses_1",
  startedAt: AT - 120_000,
  endedAt: null,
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

const MARKERS: NonNullable<IntentView["markers"]> = [
  {
    id: "P1",
    kind: "present",
    text: "Response contains another account's invoice id",
  },
  { id: "A1", kind: "absent", text: "No 403, 404 or error body" },
  {
    id: "N1",
    kind: "negative_control",
    text: "Own account returns 200, logged out returns 401",
  },
];

const arrived = async (input: {
  readonly items?: readonly LiveItem[];
  readonly attempt?: Partial<IntentAttemptView>;
  readonly reports?: readonly IntentReportView[];
  /** The attempt's own records, as the narration route sends them. */
  readonly records?: readonly LiveItem[];
}): Promise<{ readonly fake: FakeServer }> => {
  const fake = new FakeServer();
  fake.onAttemptNarration = () =>
    ok(
      attemptNarration({
        attemptId: ATTEMPT,
        goalId: "goal_1",
        intentId: "intent-1",
        source: "harness",
        ephemeral: true,
        note: "From Claude Code.",
        items: [
          ...(input.items ?? [
            replayItem(
              1,
              "turn.reply",
              "Accepted as F-6. Ending the attempt.",
              {
                attemptId: ATTEMPT,
                at: AT - 1_000,
              },
            ),
          ]),
        ],
        records: [...(input.records ?? [])],
      } satisfies Partial<AttemptNarration>),
    );
  fake.onGoals = () =>
    ok({ goals: [goalView({ goalId: "goal_1", status: "running" })] });
  fake.onIntents = () =>
    ok({
      intents: [
        intentView({
          intentId: "intent-1",
          question: CLAIM,
          kind: "finding",
          markers: MARKERS,
          status: "claimed",
          attempts: 2,
          attemptList: [attemptOf(input.attempt)],
          reports: [...(input.reports ?? [])],
        }),
      ],
    });
  const app = new App(fake, new FakeCountdown());
  app.password = "correct-horse";
  await app.connect();
  mounted.push(mountInto(TitleBar, { app }));
  mounted.push(mountInto(Target, { app }));
  await settle();
  await applyPlace(app, parsePath(LINK));
  await settle();
  await settle();
  return { fake };
};

const call = (
  n: number,
  tool: string,
  input: unknown,
  callId: string,
): LiveItem =>
  replayItem(n, "tool.call", "", {
    attemptId: ATTEMPT,
    at: AT + n * 1_000,
    tool: `mcp__bit-worker__${tool}`,
    toolName: tool,
    callId,
    input: JSON.stringify(input),
  });
const answer = (n: number, callId: string, output: unknown): LiveItem =>
  replayItem(n, "tool.result", "", {
    attemptId: ATTEMPT,
    at: AT + n * 1_000,
    callId,
    outcome: "ok",
    output: JSON.stringify(output),
  });

const SUBMIT = {
  operation_id: "op-1",
  claim: CLAIM,
  impact: "Every invoice.",
  limitations: "None.",
  marker_results: [
    { marker: "P1", result: "observed", request_ids: ["req-5010"] },
    { marker: "A1", result: "observed", request_ids: ["req-5011"] },
    { marker: "N1", result: "observed", request_ids: ["req-5012"] },
  ],
  cited_requests: ["req-5010", "req-5011", "req-5012"],
  report_body: "## Steps",
  proof_paths: [
    "proofs/req-5010.http",
    "proofs/req-5011.http",
    "proofs/req-5012.http",
  ],
};
const verdict = (over: Record<string, unknown>) => ({
  report_id: "rpt_12",
  verdict: "still_reviewing",
  state: "reviewing",
  notes: null,
  finding_id: null,
  count: null,
  next: "No verdict yet.",
  ...over,
});

/** The rows of the stream that are report calls, as their words. */
const reportRows = (): string[] =>
  [...(page()?.querySelectorAll("[data-report-row]") ?? [])].map((row) =>
    words(row.querySelector(".sig")),
  );

describe("a finding intent's report in the worker transcript (A12 W7)", () => {
  test("submit_report is what it submitted with its receipt; each await is its own row, by what it answered", async () => {
    await arrived({
      items: [
        call(1, "submit_report", SUBMIT, "c-sub"),
        answer(2, "c-sub", {
          report_id: "rpt_12",
          state: "received",
          replayed: false,
          next: "Call await_report_verdict.",
        }),
        call(3, "await_report_verdict", { report_id: "rpt_12" }, "c-w1"),
        answer(4, "c-w1", verdict({})),
        call(5, "await_report_verdict", { report_id: "rpt_12" }, "c-w2"),
        answer(
          6,
          "c-w2",
          verdict({
            verdict: "returned",
            state: "returned",
            count: 1,
            notes:
              "The report says every invoice route is affected, but the proofs only show GET /api/v2/invoices/{id}.",
            next: "The reviewer returned it with the notes below.",
          }),
        ),
        replayItem(7, "turn.reply", "Fair. Narrowing the claim.", {
          attemptId: ATTEMPT,
          at: AT + 7_000,
        }),
        call(8, "submit_report", { ...SUBMIT, operation_id: "op-2" }, "c-sub2"),
        answer(9, "c-sub2", {
          report_id: "rpt_13",
          state: "received",
          replayed: false,
          next: "Call await_report_verdict.",
        }),
        call(10, "await_report_verdict", { report_id: "rpt_13" }, "c-w3"),
        answer(
          11,
          "c-w3",
          verdict({
            report_id: "rpt_13",
            verdict: "accepted",
            state: "accepted",
            finding_id: "F-6",
            next: "bit stored it as finding F-6.",
          }),
        ),
      ],
    });
    expect(reportRows()).toEqual([
      "Submitted the report · 3 markers · cites req-5010, req-5011, req-5012 · 3 proof files submit_report",
      "Waited for the verdict on rpt_12 await_report_verdict",
      "rpt_12 returned by the reviewer · 1 of 3 await_report_verdict",
      "Submitted the report · 3 markers · cites req-5010, req-5011, req-5012 · 3 proof files submit_report",
      "rpt_13 accepted · stored as F-6, revision 1 await_report_verdict",
    ]);
    const said = thread();
    expect(said).toContain(
      "→ Received · report rpt_12 · triage and review started.",
    );
    expect(said).toContain("→ Still reviewing.");
    expect(said).toContain(
      "→ Accepted. The finding and its report are stored; end the attempt.",
    );
    // The reviewer's notes, quoted in full, under the return.
    expect(words(page()?.querySelector('[data-part="report-notes"]'))).toBe(
      "The report says every invoice route is affected, but the proofs only show GET /api/v2/invoices/{id}.",
    );
    // And nothing else under them: not the raw answer the notes came out of (review 1, n4).
    const returned = [
      ...(page()?.querySelectorAll('[data-report-row="warning"]') ?? []),
    ].find((row) => words(row).includes("returned by the reviewer"));
    expect(
      returned?.querySelector('[data-part="report-notes"]'),
    ).not.toBeNull();
    expect(
      [...(returned?.querySelectorAll(".ret") ?? [])].map((line) =>
        words(line),
      ),
    ).toEqual([]);
    // Never folded into "Ran N commands".
    expect(said).not.toContain("Ran 1 command");
    expect(said).not.toContain("Ran 2 commands");
  });

  test("a dismissal is the triager's, n of 3; a review that failed answers still_reviewing, and the worker ends its turn (F6c)", async () => {
    await arrived({
      items: [
        call(1, "await_report_verdict", { report_id: "rpt_12" }, "c-w1"),
        answer(
          2,
          "c-w1",
          verdict({
            verdict: "dismissed",
            state: "dismissed",
            count: 2,
            notes: "req-5011 shows a 403.",
          }),
        ),
        replayItem(3, "turn.reply", "Fixing it.", {
          attemptId: ATTEMPT,
          at: AT + 3_000,
        }),
        call(4, "await_report_verdict", { report_id: "rpt_14" }, "c-w2"),
        answer(
          5,
          "c-w2",
          verdict({
            report_id: "rpt_14",
            verdict: "still_reviewing",
            state: "review_failed",
          }),
        ),
      ],
    });
    expect(reportRows()).toEqual([
      "rpt_12 dismissed by the triager · 2 of 3 await_report_verdict",
      "Waited for the verdict on rpt_14 await_report_verdict",
    ]);
    expect(
      page()
        ?.querySelector(
          '[data-report-row="warning"] [data-part="report-notes"]',
        )
        ?.textContent?.trim(),
    ).toBe("req-5011 shows a 403.");
    expect(thread()).toContain(
      "→ Still reviewing. The worker ends its turn here; bit wakes this session with the verdict.",
    );
  });

  test("a call still waiting says so; a refused one says it was refused, over the server's failure line (review 1, n3)", async () => {
    await arrived({
      items: [
        call(1, "submit_report", SUBMIT, "c-sub"),
        replayItem(2, "tool.result", "", {
          attemptId: ATTEMPT,
          at: AT + 2_000,
          callId: "c-sub",
          outcome: "failed",
          output:
            '{"_tag":"ReportToolRefused","reason":"invalid","detail":"proofs/ is a link"}',
        }),
        call(3, "await_report_verdict", { report_id: "rpt_12" }, "c-w1"),
      ],
    });
    expect(reportRows()).toEqual([
      "Report refused · 3 markers · cites req-5010, req-5011, req-5012 · 3 proof files submit_report",
      "Waiting for the verdict on rpt_12 await_report_verdict",
    ]);
    expect(
      page()
        ?.querySelector("[data-report-row]")
        ?.getAttribute("data-report-row"),
    ).toBe("warning");
    expect(thread()).not.toContain("Submitted the report");
    expect(thread()).toContain("→ failed: ");
    expect(thread()).toContain("proofs/ is a link");
  });

  test("a report's own records draw nothing, replayed or live: the rows say where it stands (F6b-2 review 1, M1)", async () => {
    const record = (n: number, kind: string, headline: string): LiveItem =>
      liveItem({
        id: `record:evt-${String(n)}`,
        sequence: n,
        kind,
        headline,
        body: `${headline} body`,
        at: AT + n * 1_000 + 500,
        attemptId: ATTEMPT,
        outcome: null,
      });
    const { fake } = await arrived({
      items: [
        call(1, "submit_report", SUBMIT, "c-sub"),
        answer(2, "c-sub", {
          report_id: "rpt_12",
          state: "received",
          replayed: false,
          next: "Call await_report_verdict.",
        }),
        call(5, "await_report_verdict", { report_id: "rpt_12" }, "c-w1"),
        answer(6, "c-w1", verdict({})),
      ],
      records: [
        record(1, "observation.recorded", "Observation recorded"),
        record(2, "report.submitted", "Report submitted"),
        record(3, "report.triaging", "Report being triaged"),
        record(4, "report.reviewing", "Report under review"),
      ],
    });
    const rows = [
      "Submitted the report · 3 markers · cites req-5010, req-5011, req-5012 · 3 proof files submit_report",
      "Waited for the verdict on rpt_12 await_report_verdict",
    ];
    expect(reportRows()).toEqual(rows);
    // Another record of the attempt is still drawn; the report's are not.
    expect(thread()).toContain("Observation recorded");
    expect(thread()).not.toContain("Report submitted");
    expect(thread()).not.toContain("Report being triaged");
    expect(thread()).not.toContain("Report under review");
    expect(thread()).not.toContain("does not render");

    // Live: the same records arriving on the stream draw nothing either, and each makes
    // the goal's page re-read its intents (the report's state is read from them).
    fake.watch.send(liveCursor({ sequence: 4, caughtUp: true }));
    await settle();
    const before = fake.countOf("intents");
    for (const [n, kind, headline] of [
      [5, "report.returned", "Report returned"],
      [6, "report.review_failed", "Report review failed"],
      [7, "report.accepted", "Report accepted"],
    ] as const) {
      fake.watch.send(record(n, kind, headline));
      await settle();
    }
    await settle();
    expect(fake.countOf("intents")).toBe(before + 3);
    expect(reportRows()).toEqual(rows);
    expect(thread()).not.toContain("Report returned");
    expect(thread()).not.toContain("Report review failed");
    expect(thread()).not.toContain("Report accepted");
  });

  test("the verdict notice is one quiet line of bit's own, not a bubble", async () => {
    await arrived({
      items: [
        replayItem(
          1,
          "turn.other",
          "The verdict for report rpt_12 is ready; call await_report_verdict.",
          {
            attemptId: ATTEMPT,
            headline: "bit",
            at: AT + 1_000,
          },
        ),
      ],
    });
    expect(thread()).toContain(
      "bit The verdict for report rpt_12 is ready; call await_report_verdict.",
    );
    expect(page()?.querySelector(".bubble")).toBeNull();
  });
});

describe("end_attempt on a finding intent (A12 W8)", () => {
  const ended = (over: Partial<NonNullable<IntentAttemptView["end"]>>) => ({
    status: "succeeded" as const,
    endedAt: AT,
    end: {
      verdict: "positive" as const,
      reason: "Accepted as F-6.",
      summary: null,
      at: AT,
      ...over,
    },
  });
  const card = (): string => words(page()?.querySelector(".end-card"));

  test("confirmed: Result Confirmed, the finding it made linked, each marker with what was seen", async () => {
    await arrived({
      attempt: {
        ...ended({
          markerResults: [
            {
              marker: "P1",
              result: "observed",
              note: "invoice 4471 as account B returns 200 with account A's invoice id",
            },
            {
              marker: "N1",
              result: "observed",
              note: "own 200, logged out 401",
            },
          ],
        }),
        result: "positive",
      },
      reports: [
        {
          reportId: "rpt_13",
          attemptId: ATTEMPT,
          state: "accepted",
          stage: "review",
          count: null,
          notes: null,
          decidedBy: "reviewer",
          needsOperator: false,
          findingId: "F-6",
          submittedAt: AT - 60_000,
          updatedAt: AT - 30_000,
        },
      ],
    });
    expect(card()).toContain("Result + Confirmed");
    expect(card()).not.toContain("Verdict");
    expect(words(page()?.querySelector('[data-part="end-finding"]'))).toBe(
      `F-6 · ${CLAIM} · revision 1 · report rpt_13 · Accepted by the reviewer`,
    );
    expect(
      page()
        ?.querySelector('[data-part="end-finding"] a')
        ?.getAttribute("href"),
    ).toBe("/t/acme-corp/findings/F-6");
    expect(
      [...(page()?.querySelectorAll("[data-part='end-markers'] li") ?? [])].map(
        (each) => words(each),
      ),
    ).toEqual([
      "Present Response contains another account's invoice id + Seen: invoice 4471 as account B returns 200 with account A's invoice id",
      "Negative control Own account returns 200, logged out returns 401 + Held: own 200, logged out 401",
    ]);
  });

  test("not confirmed is ∅, never −, with its markers and the worker's reason", async () => {
    await arrived({
      attempt: {
        ...ended({
          verdict: "negative",
          result: "markers_absent",
          reason: "Twelve requests all came back 404.",
          summary: "Nothing to carry on.",
          markerResults: [
            {
              marker: "P1",
              result: "not_observed",
              note: "every request returned 404",
            },
          ],
        }),
        result: "negative",
      },
    });
    expect(card()).toContain("Result ∅ Not confirmed");
    expect(card()).toContain(
      "Present Response contains another account's invoice id ∅ Not seen: every request returned 404",
    );
    expect(card()).toContain("Reason Twelve requests all came back 404.");
    expect(page()?.querySelector('[data-part="end-finding"]')).toBeNull();
  });

  test("inconclusive shows its typed reason as a chip, then the worker's words and the handoff summary", async () => {
    await arrived({
      attempt: {
        ...ended({
          verdict: "inconclusive",
          result: "inconclusive",
          inconclusiveReason: "tooling_failure",
          reason: "The proxy dropped every request.",
          summary: "Caido stopped answering after request 40.",
        }),
        result: "inconclusive",
      },
    });
    expect(card()).toContain(
      "Result ? Inconclusive Reason ? Tooling failure The proxy dropped every request.",
    );
    expect(card()).toContain(
      "Handoff summary · for the next worker Caido stopped answering after request 40.",
    );
  });
});

describe('an end recorded with no reason (er, D2: the seeded card said "Reason undefined")', () => {
  const card = (): string => words(page()?.querySelector(".end-card"));
  const noReason = async (
    end: Partial<NonNullable<IntentAttemptView["end"]>>,
    result: IntentAttemptView["result"],
  ) => {
    await arrived({
      attempt: {
        status: "succeeded",
        endedAt: AT,
        end: {
          verdict: "positive",
          reason: "",
          summary: null,
          at: AT,
          ...end,
        },
        result,
      },
    });
  };

  test("confirmed: no Reason line, and never the word undefined", async () => {
    await noReason({}, "positive");
    expect(card()).toContain("Result + Confirmed");
    expect(card()).not.toContain("Reason");
    expect(card()).not.toContain("undefined");
    expect(page()?.querySelector('[data-part="end-reason"]')).toBeNull();
  });

  test("not confirmed with an empty summary: neither a Reason line nor an empty handoff", async () => {
    await noReason(
      { verdict: "negative", result: "markers_absent", summary: "" },
      "negative",
    );
    expect(card()).toContain("Result ∅ Not confirmed");
    expect(card()).not.toContain("Reason");
    expect(card()).not.toContain("Handoff summary");
    expect(card()).not.toContain("undefined");
  });

  test("inconclusive keeps its typed reason chip and its summary, without the worker's words", async () => {
    await noReason(
      {
        verdict: "inconclusive",
        result: "inconclusive",
        inconclusiveReason: "tooling_failure",
        summary: "Caido stopped answering after request 40.",
      },
      "inconclusive",
    );
    expect(card()).toContain("Result ? Inconclusive Reason ? Tooling failure");
    expect(card()).toContain(
      "Handoff summary · for the next worker Caido stopped answering after request 40.",
    );
    expect(card()).not.toContain("undefined");
    expect(page()?.querySelector('[data-part="end-reason"]')).toBeNull();
  });
});

describe("a submit_report call whose input the replay shortened (found live, F6b-2)", () => {
  // The replay keeps an input's first 4000 characters, then "… (shortened)": a long report
  // body cuts the JSON, and the title still counts what is whole before the cut.
  const shortened = (fields: string) =>
    `{${fields}"body":"${"x".repeat(4100)}`.slice(0, 4000) + "\n… (shortened)";
  const title = (input: string) =>
    reportToolRow(
      { toolName: "submit_report", tool: null, headline: "", input },
      { output: '{"report_id":"rpt_1","state":"received"}', outcome: "ok" },
    )?.title;

  test("arrays whole before the cut are counted; a key cut off is left out", () => {
    expect(
      title(
        shortened(
          '"cited_requests":["7","8"],"marker_results":[{"marker":"M1","result":"observed","request_ids":["8"]},{"marker":"M2","result":"not_checked","request_ids":[]}],"proof_paths":["proofs/a.txt"],',
        ),
      ),
    ).toBe("Submitted the report · 2 markers · cites 7, 8 · 1 proof file");
    // The body comes first: only the field before it is counted.
    expect(title(shortened('"cited_requests":["7"],'))).toBe(
      "Submitted the report · cites 7",
    );
    // A bracket inside a string does not end the array early.
    expect(title(shortened('"cited_requests":["a]b","c"],'))).toBe(
      "Submitted the report · cites a]b, c",
    );
  });
});
