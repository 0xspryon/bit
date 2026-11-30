/**
 * The Facts page (A11 F1–F7, findings loop F2), mounted against a real `App` over the
 * hand-written control plane: what each state says, what each button sends, and that a
 * decline cannot be sent without a reason. Asserted on strings, never on nodes.
 */
import { afterEach, describe, expect, test } from "bun:test";

import {
  FACT_PROPAGATION_COPY,
  FactMoveRefused,
  type FactView,
  type FactsView,
} from "@bit/contracts";

import { App, GOALS_REFRESH_MS } from "../../src/lib/app.svelte";
import Sidebar from "../../src/lib/components/Sidebar.svelte";
import Facts from "../../src/lib/screens/Facts.svelte";
import { FakeCountdown } from "../fakeCountdown";
import { FakeServer, liveCursor, liveItem, ok, refused } from "../fakeServer";

import { click, mountInto, settle, type Mounted } from "./dom";

const AT = 1_795_000_000_000;

const fact = (id: string, over: Partial<FactView> = {}): FactView => ({
  id,
  status: "approved",
  body: `Fact ${id}.`,
  agent: null,
  why: null,
  source: null,
  createdAt: AT,
  approvedAt: AT,
  approvedWithEdits: false,
  editedAt: null,
  ...over,
});

const byWorker = (
  id: string,
  body: string,
  over: Partial<FactView> = {},
): FactView =>
  fact(id, {
    status: "pending",
    body,
    approvedAt: null,
    why: `why ${id}`,
    source: { observationId: `obs-${id}`, goalId: "goal_1", intentId: "int_1" },
    agent: {
      role: "worker",
      goalId: "goal_1",
      goalTitle: "Account isolation",
      intentId: "int_1",
      intentQuestion: "Can one account list another's invoices?",
      attemptId: `att_${id}`,
      attemptNumber: 4,
      workerNumber: 2,
      attemptRunning: true,
      harness: "pi-main",
      harnessSessionId: "ses_1",
    },
    ...over,
  });

const pageOf = (over: Partial<FactsView> = {}): FactsView => ({
  targetId: "acme-corp",
  revision: 0,
  approved: [],
  pending: [],
  ...over,
});

let mounted: Mounted | undefined;
afterEach(() => {
  mounted?.destroy();
  mounted = undefined;
});

const open = async (
  page: FactsView,
  counts: { pendingFacts?: number } = {},
) => {
  const fake = new FakeServer();
  fake.factsPage = page;
  if (counts.pendingFacts !== undefined) {
    const answer = fake.onTarget;
    fake.onTarget = (...args) => {
      const call = answer(...args);
      return call._tag === "Ok"
        ? ok({
            ...call.value,
            counts: {
              ...call.value.counts,
              pendingFacts: counts.pendingFacts ?? 0,
            },
          })
        : call;
    };
  }
  const clock = new FakeCountdown();
  const app = new App(fake, clock);
  app.password = "correct-horse";
  await app.connect();
  app.openTarget("acme-corp");
  await settle();
  return { app, fake, clock };
};

const show = async (page: FactsView) => {
  const { app, fake, clock } = await open(page);
  app.toSection("facts");
  await settle();
  mounted = mountInto(Facts, { app });
  await settle();
  return { app, fake, clock };
};

const text = (selector = "body"): string =>
  (document.querySelector(selector)?.textContent ?? "")
    .replace(/\s+/g, " ")
    .trim();
const all = (selector: string): string[] =>
  [...document.querySelectorAll(selector)].map((each) =>
    (each.textContent ?? "").replace(/\s+/g, " ").trim(),
  );
const button = (words: string, within = "body"): HTMLButtonElement => {
  const found = [
    ...document.querySelectorAll<HTMLButtonElement>(`${within} button`),
  ].find(
    (each) => (each.textContent ?? "").replace(/\s+/g, " ").trim() === words,
  );
  if (found === undefined) throw new Error(`no button "${words}"`);
  return found;
};
const type = async (selector: string, words: string) => {
  const field = document.querySelector<HTMLTextAreaElement>(selector);
  if (field === null) throw new Error(`no ${selector}`);
  field.value = words;
  field.dispatchEvent(new Event("input", { bubbles: true }));
  await settle();
};
const callsTo = (fake: FakeServer, method: string) =>
  fake.calls
    .filter((call) => call.method === method)
    .map((call) => JSON.stringify(call.args.slice(1)));

describe("the Facts rail item", () => {
  test("it sits right after Goals, with a quiet count of the facts waiting and none when nothing waits", async () => {
    const waiting = await open(pageOf(), { pendingFacts: 3 });
    mounted = mountInto(Sidebar, { app: waiting.app });
    await settle();
    const items = all("nav .item .item-label");
    expect(items.slice(0, 3)).toEqual(["Goals", "Facts", "Findings"]);
    expect(items).not.toContain("Frontier");
    expect(text('[data-item="facts"] .count')).toBe("3");
    // A plain muted number: never the warning colour or its dot.
    expect(
      document.querySelector('[data-item="facts"] .count')?.className,
    ).not.toContain("waiting");
    expect(document.querySelector('[data-item="facts"] .dot')).toBeNull();
    mounted.destroy();

    const none = await open(pageOf(), { pendingFacts: 0 });
    mounted = mountInto(Sidebar, { app: none.app });
    await settle();
    expect(document.querySelector('[data-item="facts"] .count')).toBeNull();
  });

  test("once the page was read its own answer is the count", async () => {
    const { app } = await open(
      pageOf({ pending: [byWorker("a", "A."), byWorker("b", "B.")] }),
      { pendingFacts: 0 },
    );
    app.toSection("facts");
    await settle();
    expect(app.navCount("facts")).toBe(2);
  });
});

/**
 * F2 review 1, L1: an agent saves a fact while the operator works elsewhere in the target,
 * and the record of it — or of any other move of a fact — re-reads the facts, whatever
 * screen is open: the rail's count and the open Facts page both follow it.
 */
describe("the facts follow the record", () => {
  const factsTimers = (clock: FakeCountdown) =>
    clock.live.filter((armed) => armed.ms === GOALS_REFRESH_MS);
  let sequence = 0;
  const record = (kind: string) =>
    liveItem({
      id: `record:f${String(++sequence)}`,
      sequence,
      kind,
    });

  test("on the Goals page, a fact an agent saved moves the rail's count without the Facts page being opened", async () => {
    const { app, fake, clock } = await open(pageOf(), { pendingFacts: 1 });
    mounted = mountInto(Sidebar, { app });
    fake.watch.send(liveCursor({ sequence: 0, caughtUp: true }));
    await settle();
    expect(app.navItem).toBe("goals");
    expect(text('[data-item="facts"] .count')).toBe("1");
    const before = fake.countOf("facts");
    // The agent's second fact, as the server will now answer.
    fake.factsPage = pageOf({
      pending: [byWorker("a", "A."), byWorker("b", "B.")],
    });
    fake.watch.send(record("fact.saved"));
    await settle();
    // Not read at once: a burst is one read.
    expect(fake.countOf("facts")).toBe(before);
    fake.watch.send(record("fact.saved"));
    await settle();
    expect(factsTimers(clock)).toHaveLength(1);
    factsTimers(clock)[0]?.fire();
    await settle();
    expect(fake.countOf("facts")).toBe(before + 1);
    expect(app.navItem).toBe("goals");
    expect(text('[data-item="facts"] .count')).toBe("2");
  });

  for (const kind of [
    "fact.written",
    "fact.approved",
    "fact.declined",
    "fact.edited",
    "fact.retired",
  ])
    test(`a ${kind} record re-reads the facts once`, async () => {
      const { fake, clock } = await open(pageOf(), { pendingFacts: 2 });
      fake.watch.send(liveCursor({ sequence: 0, caughtUp: true }));
      await settle();
      const before = fake.countOf("facts");
      fake.watch.send(record(kind));
      await settle();
      factsTimers(clock)[0]?.fire();
      await settle();
      expect([kind, fake.countOf("facts")]).toEqual([kind, before + 1]);
    });

  test("the open Facts page shows the new pending fact, and its count, when the record arrives", async () => {
    const { app, fake, clock } = await show(
      pageOf({ approved: [fact("own")], pending: [byWorker("a", "A.")] }),
    );
    fake.watch.send(liveCursor({ sequence: 0, caughtUp: true }));
    await settle();
    expect(all(".pending .body")).toEqual(["A."]);
    fake.factsPage = pageOf({
      approved: [fact("own")],
      pending: [
        byWorker("b", "A rate limit of 5 a second."),
        byWorker("a", "A."),
      ],
    });
    fake.watch.send(record("fact.saved"));
    await settle();
    factsTimers(clock)[0]?.fire();
    await settle();
    expect(all(".pending .body")).toEqual([
      "A rate limit of 5 a second.",
      "A.",
    ]);
    expect(app.navCount("facts")).toBe(2);
  });

  test("nothing but a fact's record re-reads them: not another record, not activity, not the history replayed when the target opens", async () => {
    const { fake, clock } = await open(pageOf(), { pendingFacts: 1 });
    // The history, before the stream has caught up.
    fake.watch.send(record("fact.saved"));
    await settle();
    expect(factsTimers(clock)).toHaveLength(0);
    fake.watch.send(liveCursor({ sequence: sequence, caughtUp: true }));
    await settle();
    fake.watch.send(record("observation.recorded"));
    fake.watch.send(record("record.other"));
    fake.watch.send(
      liveItem({
        id: "activity:x",
        sequence: null,
        origin: "activity",
        kind: "fact.saved",
      }),
    );
    await settle();
    expect(factsTimers(clock)).toHaveLength(0);
  });
});

describe("an empty target", () => {
  test("it teaches what belongs here, offers New fact twice, and has no tabs or search", async () => {
    await show(pageOf());
    const page = text();
    for (const needle of [
      "No facts yet",
      "Start with your test accounts and the limits you know.",
      "What belongs here",
      "Worth storing",
      "What only you know",
      "What only this app's behaviour reveals",
      "A distilled claim from the target's own documents",
      "Not worth storing",
      "Agents save facts too",
    ])
      expect(page).toContain(needle);
    expect(all("button").filter((each) => each === "New fact")).toHaveLength(2);
    expect(document.querySelector('[role="tablist"]')).toBeNull();
    expect(document.querySelector('input[type="search"]')).toBeNull();
  });

  test("New fact opens the composer; Save fact sends the trimmed text and says who gets it", async () => {
    const { fake } = await show(pageOf());
    click(button("New fact", ".first"));
    await settle();
    expect(text(".compose")).toContain(
      `Plain prose, a few sentences. Saved approved. ${FACT_PROPAGATION_COPY}`,
    );
    // Nothing to save yet.
    expect(button("Save fact").disabled).toBe(true);
    await type("#fact-new", "  Two test accounts: alice, bob.  ");
    expect(button("Save fact").disabled).toBe(false);
    fake.factsPage = pageOf({
      revision: 1,
      approved: [fact("f1", { body: "Two test accounts: alice, bob." })],
    });
    click(button("Save fact"));
    await settle();
    expect(callsTo(fake, "writeFact")).toEqual([
      '["acme-corp","Two test accounts: alice, bob."]',
    ]);
    // The composer closes and the fact is the list.
    expect(document.querySelector(".compose")).toBeNull();
    expect(all(".list .body")).toEqual(["Two test accounts: alice, bob."]);
  });
});

describe("approved facts", () => {
  const APPROVED = pageOf({
    revision: 3,
    approved: [
      byWorker("w", "A 429 means wait 10 seconds and retry.", {
        status: "approved",
        approvedAt: AT,
        approvedWithEdits: true,
      }),
      fact("mine", {
        body: "alice / Correct-Horse-42 is a customer of account A.",
        editedAt: AT,
      }),
    ],
  });

  test("the list is the block: each fact word for word, its attribution, and no masking", async () => {
    await show(APPROVED);
    expect(text(".sub")).toBe(
      "What every agent on this target is told, word for word. What belongs here",
    );
    expect(all('[role="tab"]')).toEqual(["Approved 2", "Pending approval"]);
    expect(all(".list .body")).toEqual([
      "A 429 means wait 10 seconds and retry.",
      // A credential is an ordinary fact: shown as written.
      "alice / Correct-Horse-42 is a customer of account A.",
    ]);
    const lines = all('[data-part="attribution"]');
    expect(lines[0]).toContain("Saved by Worker 2");
    expect(lines[0]).toContain(
      "Account isolation › Can one account list another's invoices?",
    );
    expect(lines[0]).toContain("Attempt 4");
    expect(lines[0]).toContain("from obs-w");
    expect(lines[0]).toContain("approved by you, with your edits");
    expect(lines[1]).toContain("Written by you");
    expect(lines[1]).toContain("edited by you");
    expect(lines[1]).not.toContain("approved by you");
    // The source and the attempt are links that stay after approval.
    expect(
      [...document.querySelectorAll<HTMLAnchorElement>(".list a")].map((each) =>
        each.getAttribute("href"),
      ),
    ).toEqual([
      "/t/acme-corp/goals/goal_1",
      "/t/acme-corp/goals/goal_1/intents?intent=int_1",
      "/t/acme-corp/goals/goal_1/intents/int_1/attempts/att_w",
      "/t/acme-corp/goals/goal_1/intents?intent=int_1&observation=obs-w",
    ]);
    // Nothing about declined or retired facts anywhere.
    expect(text().toLowerCase()).not.toContain("declined");
    expect(text().toLowerCase()).not.toContain("retired");
  });

  test("search keeps the facts that hold every word, on both tabs", async () => {
    await show(APPROVED);
    await type('input[type="search"]', "ALICE customer");
    expect(all(".list .body")).toEqual([
      "alice / Correct-Horse-42 is a customer of account A.",
    ]);
    await type('input[type="search"]', "worker 2");
    expect(all(".list .body")).toEqual([
      "A 429 means wait 10 seconds and retry.",
    ]);
    await type('input[type="search"]', "nothing like this");
    expect(text()).toContain("No approved fact matches “nothing like this”.");
  });

  test("Edit turns the fact into its text box in place, says who gets the change, and saves the new text", async () => {
    const { fake } = await show(APPROVED);
    click(document.querySelectorAll<HTMLElement>(".list .more")[1]!);
    await settle();
    expect(all('[role="menuitem"]')).toEqual(["Edit", "Retire…"]);
    click(button("Edit"));
    await settle();
    expect(text(".fact.editing")).toContain(
      `Saving updates what every agent on this target is told. ${FACT_PROPAGATION_COPY} The old wording goes to the Event log.`,
    );
    // Unchanged text is nothing to save.
    expect(button("Save").disabled).toBe(true);
    await type("#fact-edit", "alice is a customer of account A; bob of B.");
    click(button("Save"));
    await settle();
    expect(callsTo(fake, "editFact")).toEqual([
      '["acme-corp","mine","alice is a customer of account A; bob of B."]',
    ]);
    expect(document.querySelector(".fact.editing")).toBeNull();
  });

  test("Retire… asks once, quoting the fact, and says there is no restore", async () => {
    const { fake } = await show(APPROVED);
    click(document.querySelectorAll<HTMLElement>(".list .more")[0]!);
    await settle();
    click(button("Retire…"));
    await settle();
    const dialog = text('[role="dialog"]');
    expect(dialog).toContain("Retire this fact?");
    expect(dialog).toContain("A 429 means wait 10 seconds and retry.");
    expect(dialog).toContain(
      "New planner rounds, goal-agent turns and workers stop getting it from now on. Workers already running keep the facts they started with.",
    );
    expect(dialog).toContain("to bring it back, write it again");
    expect(callsTo(fake, "retireFact")).toEqual([]);
    click(button("Retire fact", '[role="dialog"]'));
    await settle();
    expect(callsTo(fake, "retireFact")).toEqual(['["acme-corp","w"]']);
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });
});

describe("facts waiting for review", () => {
  const PENDING = pageOf({
    revision: 1,
    approved: [fact("mine")],
    pending: [
      byWorker("c", "Coupon WELCOME10 is single-use per account."),
      byWorker("b", "Checkout answers 429 above 5 a second.", {
        agent: {
          role: "main",
          goalId: "goal_1",
          goalTitle: "Account isolation",
          intentId: null,
          intentQuestion: null,
          attemptId: null,
          attemptNumber: null,
          workerNumber: null,
          attemptRunning: null,
          harness: null,
          harnessSessionId: null,
        },
        source: null,
      }),
      byWorker("a", "The v2 API is rate-limited; a 429 means blocked."),
    ],
  });

  test("the page opens on what is waiting: each card says who saved it, why, from what, and that no agent has it", async () => {
    await show(PENDING);
    expect(all('[role="tab"]')).toEqual(["Approved 1", "Pending approval 3"]);
    expect(text(".tabs-row")).toContain(
      "Newest first · given to no agent until approved",
    );
    const cards = all(".pending");
    expect(cards).toHaveLength(3);
    const first = cards[0] ?? "";
    for (const needle of [
      "Saved by Worker 2",
      "register_fact",
      "Not given to any agent until approved",
      "Coupon WELCOME10 is single-use per account.",
      "Why it's saved why c",
      "Source obs-c",
      "From Worker 2 · pi-main · Account isolation › Can one account list another's invoices? · Attempt 4 Running · View transcript",
      "Nothing waits on this.",
    ])
      expect(first).toContain(needle);
    // A planner's fact names its goal and no attempt; nothing claims it "keeps working".
    expect(cards[1]).toContain("Saved by the planner");
    expect(cards[1]).toContain("From The planner · Account isolation");
    expect(cards[1]).not.toContain("View transcript");
    expect(text()).not.toContain("keeps working");
    // The three answers, by weight, in the board's order.
    expect(all(".pending:first-child .p-foot button")).toEqual([
      "Decline",
      "Approve",
      "Edit and approve",
    ]);
  });

  test("Approve sends the fact as written", async () => {
    const { fake } = await show(PENDING);
    click(button("Approve", ".pending:first-child"));
    await settle();
    expect(callsTo(fake, "approveFact")).toEqual(['["acme-corp","c",null]']);
  });

  test("Edit and approve starts from the agent's wording, keeps it in view, resets to it, and sends the operator's text", async () => {
    const { fake } = await show(PENDING);
    click(button("Edit and approve", ".pending:last-child"));
    await settle();
    const card = () => text(".pending:last-child");
    expect(card()).toContain("Edit, then approve");
    expect(card()).toContain("Starts as Worker 2's wording");
    expect(card()).toContain(
      "Worker 2 wrote: “The v2 API is rate-limited; a 429 means blocked.”",
    );
    expect(card()).toContain(
      `Approve saves your text as an approved fact. ${FACT_PROPAGATION_COPY}`,
    );
    const box = () =>
      document.querySelector<HTMLTextAreaElement>("#fact-approve")?.value;
    expect(box()).toBe("The v2 API is rate-limited; a 429 means blocked.");
    await type("#fact-approve", "A 429 means wait 10 seconds and retry.");
    click(button("Reset to Worker 2's wording"));
    await settle();
    expect(box()).toBe("The v2 API is rate-limited; a 429 means blocked.");
    await type("#fact-approve", "A 429 means wait 10 seconds and retry.");
    click(button("Approve", ".pending:last-child"));
    await settle();
    expect(callsTo(fake, "approveFact")).toEqual([
      '["acme-corp","a","A 429 means wait 10 seconds and retry."]',
    ]);
  });

  test("a decline needs a reason: both ways out stay disabled until one is written", async () => {
    const { fake } = await show(PENDING);
    click(button("Decline", ".pending:first-child"));
    await settle();
    expect(text(".p-decline")).toContain(
      "Why decline? For the Event log. No agent is sent it.",
    );
    expect(text(".p-decline")).toContain("Logged to the Event log.");
    expect(button("Decline", ".p-decline").disabled).toBe(true);
    expect(button("Decline and write a fact…", ".p-decline").disabled).toBe(
      true,
    );
    await type("#fact-reason", "   ");
    expect(button("Decline", ".p-decline").disabled).toBe(true);
    click(button("Decline", ".p-decline"));
    await settle();
    expect(callsTo(fake, "declineFacts")).toEqual([]);
    await type("#fact-reason", " That is a finding, not a fact. ");
    expect(button("Decline", ".p-decline").disabled).toBe(false);
    click(button("Decline", ".p-decline"));
    await settle();
    expect(callsTo(fake, "declineFacts")).toEqual([
      '["acme-corp",["c"],"That is a finding, not a fact."]',
    ]);
    // Plain Decline writes nothing else and opens no composer.
    expect(document.querySelector(".compose")).toBeNull();
    expect(callsTo(fake, "writeFact")).toEqual([]);
  });

  test("Decline and write a fact… declines, then opens the composer on the reason; nothing is saved until Save fact", async () => {
    const { fake } = await show(PENDING);
    click(button("Decline", ".pending:last-child"));
    await settle();
    await type("#fact-reason", "I measured 20 requests per second myself.");
    fake.factsPage = pageOf({
      revision: 1,
      approved: [fact("mine")],
      pending: PENDING.pending.slice(0, 2),
    });
    click(button("Decline and write a fact…", ".p-decline"));
    await settle();
    expect(callsTo(fake, "declineFacts")).toEqual([
      '["acme-corp",["a"],"I measured 20 requests per second myself."]',
    ]);
    expect(callsTo(fake, "writeFact")).toEqual([]);
    // The composer, on the Approved tab, pre-filled and labelled.
    expect(text(".compose")).toContain(
      "New fact From your decline reason — edit before saving",
    );
    expect(text(".compose")).toContain(
      "Nothing is saved until you press Save fact.",
    );
    expect(
      document.querySelector<HTMLTextAreaElement>("#fact-new")?.value,
    ).toBe("I measured 20 requests per second myself.");
    click(button("Cancel", ".compose"));
    await settle();
    expect(callsTo(fake, "writeFact")).toEqual([]);
  });

  test("ticked cards are declined together with one reason, in one request", async () => {
    const { fake } = await show(PENDING);
    const ticks = document.querySelectorAll<HTMLInputElement>(
      '.pending input[type="checkbox"]',
    );
    click(ticks[1]!);
    click(ticks[2]!);
    await settle();
    expect(text(".selection")).toContain("2 selected");
    // One name per agent, the worker with its intent (F2 review 1, N3).
    expect(text(".selection")).toContain(
      "The planner · Worker 2 on “Can one account list another's invoices?”",
    );
    click(button("Decline with one reason…"));
    await settle();
    expect(text(".selection")).toContain(
      "Why decline these 2? For the Event log. No agent is sent it.",
    );
    expect(text(".selection")).toContain(
      "Each is logged to the Event log with this reason.",
    );
    expect(button("Decline", ".selection").disabled).toBe(true);
    await type("#fact-bulk-reason", "Same as the fact just approved.");
    fake.factsPage = pageOf({
      revision: 1,
      approved: [fact("mine")],
      pending: PENDING.pending.slice(0, 1),
    });
    click(button("Decline", ".selection"));
    await settle();
    expect(callsTo(fake, "declineFacts")).toEqual([
      '["acme-corp",["b","a"],"Same as the fact just approved."]',
    ]);
    // The selection clears and the unticked card stays.
    expect(document.querySelector(".selection")).toBeNull();
    expect(all(".pending .p-body .body")).toEqual([
      "Coupon WELCOME10 is single-use per account.",
    ]);
  });

  test("Clear selection unticks every card and sends nothing", async () => {
    const { fake } = await show(PENDING);
    click(
      document.querySelectorAll<HTMLInputElement>(
        '.pending input[type="checkbox"]',
      )[0]!,
    );
    await settle();
    expect(text(".selection")).toContain("1 selected");
    click(button("Clear selection"));
    await settle();
    expect(document.querySelector(".selection")).toBeNull();
    expect(callsTo(fake, "declineFacts")).toEqual([]);
  });

  test("a write the server refuses shows its sentence and the page as it stands now", async () => {
    const { fake } = await show(PENDING);
    fake.onApproveFact = () =>
      refused(
        new FactMoveRefused({
          factId: "c",
          detail: "fact c is already approved, so there is nothing to approve.",
        }),
      );
    fake.factsPage = pageOf({
      revision: 2,
      approved: [fact("mine"), fact("c")],
      pending: PENDING.pending.slice(1),
    });
    click(button("Approve", ".pending:first-child"));
    await settle();
    expect(text('[role="status"]')).toContain(
      "fact c is already approved, so there is nothing to approve.",
    );
    expect(all('[role="tab"]')).toEqual(["Approved 2", "Pending approval 2"]);
  });
});
