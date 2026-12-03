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
import { FakeServer, liveCursor, liveItem, refused } from "../fakeServer";

import { click, mountInto, settle, type Mounted } from "./dom";

const AT = 1_795_000_000_000;

const fact = (id: string, over: Partial<FactView> = {}): FactView => ({
  id,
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
    body,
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
  ...over,
});

let mounted: Mounted | undefined;
afterEach(() => {
  mounted?.destroy();
  mounted = undefined;
});

const open = async (page: FactsView) => {
  const fake = new FakeServer();
  fake.factsPage = page;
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
  test("it sits right after Goals and carries no count: only the operator writes a fact, so nothing waits there (surface tree ST3b-2)", async () => {
    const { app } = await open(
      pageOf({ approved: [byWorker("a", "A."), fact("b")] }),
    );
    mounted = mountInto(Sidebar, { app });
    await settle();
    const items = all("nav .item .item-label");
    expect(items.slice(0, 2)).toEqual(["Goals", "Facts"]);
    expect(items).not.toContain("Frontier");
    expect(document.querySelector('[data-item="facts"] .count')).toBeNull();
    app.toSection("facts");
    await settle();
    expect(app.navCount("facts")).toBeUndefined();
    expect(document.querySelector('[data-item="facts"] .count')).toBeNull();
  });
});

/**
 * F2 review 1, L1: the record of a fact's move — written, edited or retired, here, over
 * the API or in another tab — re-reads the facts, so the open Facts page follows it.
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

  for (const kind of ["fact.written", "fact.edited", "fact.retired"])
    test(`a ${kind} record re-reads the facts once, and a burst is one read`, async () => {
      const { fake, clock } = await open(pageOf());
      fake.watch.send(liveCursor({ sequence: 0, caughtUp: true }));
      await settle();
      const before = fake.countOf("facts");
      fake.watch.send(record(kind));
      await settle();
      // Not read at once: a burst is one read.
      expect(fake.countOf("facts")).toBe(before);
      fake.watch.send(record(kind));
      await settle();
      expect(factsTimers(clock)).toHaveLength(1);
      factsTimers(clock)[0]?.fire();
      await settle();
      expect([kind, fake.countOf("facts")]).toEqual([kind, before + 1]);
    });

  test("the open Facts page shows a fact written in another tab when the record arrives", async () => {
    const { fake, clock } = await show(pageOf({ approved: [fact("own")] }));
    fake.watch.send(liveCursor({ sequence: 0, caughtUp: true }));
    await settle();
    expect(all(".list .body")).toEqual(["Fact own."]);
    fake.factsPage = pageOf({
      approved: [
        fact("new", { body: "A rate limit of 5 a second." }),
        fact("own"),
      ],
    });
    fake.watch.send(record("fact.written"));
    await settle();
    factsTimers(clock)[0]?.fire();
    await settle();
    expect(all(".list .body")).toEqual([
      "A rate limit of 5 a second.",
      "Fact own.",
    ]);
  });

  test("nothing but a fact's record re-reads them: not another record, not activity, not the history replayed when the target opens", async () => {
    const { fake, clock } = await open(pageOf());
    // The history, before the stream has caught up.
    fake.watch.send(record("fact.written"));
    await settle();
    expect(factsTimers(clock)).toHaveLength(0);
    fake.watch.send(liveCursor({ sequence: sequence, caughtUp: true }));
    await settle();
    fake.watch.send(record("observation.recorded"));
    // What an agent saved before agents stopped saving facts reads back as this kind.
    fake.watch.send(record("record.other"));
    fake.watch.send(
      liveItem({
        id: "activity:x",
        sequence: null,
        origin: "activity",
        kind: "fact.written",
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
      "Only you write facts",
      "a constraint a worker proposes",
    ])
      expect(page).toContain(needle);
    // Nothing says an agent can save one: none can (surface tree ST3b-2).
    expect(page).not.toContain("Agents save facts too");
    expect(page).not.toContain("until you approve it");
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
    expect(text(".count")).toBe("Approved 2");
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

  test("search keeps the facts that hold every word", async () => {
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

describe("no fact waits for review (surface tree ST3b-2)", () => {
  test("there is one list and no tabs: no pending tab, no approve, no decline", async () => {
    await show(
      pageOf({
        revision: 2,
        approved: [byWorker("w", "A 429 means wait."), fact("mine")],
      }),
    );
    expect(document.querySelector('[role="tablist"]')).toBeNull();
    expect(all('[role="tab"]')).toEqual([]);
    expect(text(".count")).toBe("Approved 2");
    const buttons = all("button");
    for (const gone of ["Approve", "Edit and approve", "Decline"])
      expect([gone, buttons.includes(gone)]).toEqual([gone, false]);
    expect(text()).not.toContain("Pending approval");
    // A fact an agent saved long ago keeps its line.
    expect(text('[data-part="attribution"]')).toContain("Saved by Worker 2");
  });

  test("a write the server refuses shows its sentence and the page as it stands now", async () => {
    const { fake } = await show(pageOf({ approved: [fact("mine")] }));
    fake.onRetireFact = () =>
      refused(
        new FactMoveRefused({
          factId: "mine",
          detail: "fact mine is not approved, so there is nothing to retire.",
        }),
      );
    fake.factsPage = pageOf({ revision: 2, approved: [] });
    click(document.querySelector<HTMLElement>(".list .more")!);
    await settle();
    click(button("Retire…"));
    await settle();
    click(button("Retire fact", '[role="dialog"]'));
    await settle();
    expect(text('[role="status"]')).toContain(
      "fact mine is not approved, so there is nothing to retire.",
    );
  });
});
