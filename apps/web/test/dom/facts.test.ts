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
import { matchingFacts, savedBy } from "../../src/lib/factsText";
import { applyPlace, factPlace } from "../../src/lib/place";
import Facts from "../../src/lib/screens/Facts.svelte";
import { FakeCountdown } from "../fakeCountdown";
import {
  FakeServer,
  liveCursor,
  liveItem,
  ok,
  refused,
  unreachable,
} from "../fakeServer";

import { click, mountInto, settle, type Mounted } from "./dom";

const AT = 1_795_000_000_000;

const fact = (id: string, over: Partial<FactView> = {}): FactView => ({
  id,
  body: `Fact ${id}.`,
  nodePath: null,
  contradicted: null,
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

/**
 * A page from its facts in the order given: consecutive facts on one node are one group, as
 * the server groups them (whole target first, then the tree's order).
 */
const pageOf = (
  over: {
    readonly revision?: number;
    readonly approved?: readonly FactView[];
    readonly nodePaths?: readonly string[];
  } = {},
): FactsView => {
  const groups: { nodePath: string | null; facts: FactView[] }[] = [];
  for (const each of over.approved ?? []) {
    const last = groups.at(-1);
    if (last !== undefined && last.nodePath === each.nodePath)
      last.facts.push(each);
    else groups.push({ nodePath: each.nodePath, facts: [each] });
  }
  return {
    targetId: "acme-corp",
    revision: over.revision ?? 0,
    approved: groups,
    nodePaths: over.nodePaths ?? [],
  };
};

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
  test("it sits right after Goals and the Surface graph (SGP) and carries no count: a fact is the operator's word, so nothing waits there (surface tree ST3b-2)", async () => {
    const { app } = await open(
      pageOf({ approved: [byWorker("a", "A."), fact("b")] }),
    );
    mounted = mountInto(Sidebar, { app });
    await settle();
    const items = all("nav .item .item-label");
    expect(items.slice(1, 4)).toEqual(["Goals", "Surface graph", "Facts"]);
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
      "Facts are your word",
      "the goal agent saves it for you",
      "a constraint a worker proposes",
    ])
      expect(page).toContain(needle);
    // Nothing says an agent saves one of its own: none does (surface tree ST3b-2).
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
    // No node typed: the whole target.
    expect(callsTo(fake, "writeFact")).toEqual([
      '["acme-corp","Two test accounts: alice, bob.",null]',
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
      "What agents on this target are told, word for word: a fact on a node reaches the agents working on it or below it. What belongs here",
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
    // No check contradicted it: nothing to keep as is.
    expect(all('[role="menuitem"]')).toEqual([
      "Edit",
      "Move to another node…",
      "Retire…",
    ]);
    click(button("Edit"));
    await settle();
    expect(text(".fact.editing")).toContain(
      `Saving updates what agents where it applies are told. ${FACT_PROPAGATION_COPY} The old wording goes to the Event log.`,
    );
    // Unchanged text is nothing to save.
    expect(button("Save").disabled).toBe(true);
    await type("#fact-edit", "alice is a customer of account A; bob of B.");
    click(button("Save"));
    await settle();
    expect(callsTo(fake, "editFact")).toEqual([
      '["acme-corp","mine","alice is a customer of account A; bob of B.",null]',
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
      "New planner rounds, goal-agent turns and workers stop getting it from now on, and workers running where it applies are told it no longer does.",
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

describe("facts by node (surface tree ST4)", () => {
  const HOST = "shop.test:8080";
  const MARK = {
    attemptId: "att_check",
    intentId: "int_check",
    goalId: "goal_1",
    goalTitle: "Account isolation",
    reason: "User 7 is named by a UUID, not a number.",
    at: AT,
  };
  const BY_NODE = pageOf({
    revision: 4,
    approved: [
      fact("whole", { body: "Two test accounts: alice, bob." }),
      fact("host", {
        body: "The host answers 429 above 20/s.",
        nodePath: HOST,
      }),
      fact("users", {
        body: "Users are numbered.",
        nodePath: `${HOST}/api/users`,
        contradicted: MARK,
      }),
    ],
    nodePaths: [HOST, `${HOST}/api`, `${HOST}/api/users`],
  });

  test("the list is grouped by node in the order the server gives, the whole target first, each heading saying where it reaches", async () => {
    await show(BY_NODE);
    expect(all('[data-part="node"]')).toEqual([
      "Whole target · given to every agent on acme-corp",
      `${HOST} · and everything under it`,
      `${HOST}/api/users · and everything under it`,
    ]);
    expect(all(".list .body")).toEqual([
      "Two test accounts: alice, bob.",
      "The host answers 429 above 20/s.",
      "Users are numbered.",
    ]);
    expect(text(".count")).toBe("Approved 3");
    // A search that keeps one node's fact drops the other headings.
    await type('input[type="search"]', "numbered");
    expect(all('[data-part="node"]')).toEqual([
      `${HOST}/api/users · and everything under it`,
    ]);
  });

  test("a contradicted fact carries the check's mark: its attempt, goal, reason and Keep as is, which sends keepFact", async () => {
    const { fake } = await show(BY_NODE);
    const marks = all('[data-part="contradicted"]');
    expect(marks).toHaveLength(1);
    expect(marks[0]).toContain("Contradicted by a check");
    expect(marks[0]).toContain("att_check");
    expect(marks[0]).toContain("Account isolation");
    expect(marks[0]).toContain("User 7 is named by a UUID, not a number.");
    expect(marks[0]).toContain(
      "Agents are told the check disagrees until you decide: edit the fact, or keep it as it reads.",
    );
    expect(
      document
        .querySelector('[data-part="contradicted"] a')
        ?.getAttribute("href"),
    ).toBe("/t/acme-corp/goals/goal_1/intents/int_check/attempts/att_check");
    // The menu of a marked fact offers Keep as is; an unmarked one's does not.
    click(document.querySelectorAll<HTMLElement>(".list .more")[2]!);
    await settle();
    expect(all('[role="menuitem"]')).toEqual([
      "Edit",
      "Move to another node…",
      "Keep as is",
      "Retire…",
    ]);
    click(document.querySelectorAll<HTMLElement>(".list .more")[2]!);
    await settle();
    click(button("Keep as is", '[data-part="contradicted"]'));
    await settle();
    // It names the mark it answers (ST4 fix 1, RV-L1).
    expect(callsTo(fake, "keepFact")).toEqual([
      '["acme-corp","users","att_check"]',
    ]);
  });

  test("Keep as is over a mark a newer check replaced is refused: the page re-reads and shows the newer mark beside the server's sentence (ST4 fix 1, RV-L1)", async () => {
    const { fake } = await show(BY_NODE);
    fake.onKeepFact = () =>
      refused(
        new FactMoveRefused({
          factId: "users",
          detail:
            "a newer check (att_newer) has marked fact users since you read it: read its reason before deciding. Nothing was kept.",
        }),
      );
    fake.factsPage = pageOf({
      revision: 5,
      approved: [
        fact("users", {
          body: "Users are numbered.",
          nodePath: `${HOST}/api/users`,
          contradicted: {
            ...MARK,
            attemptId: "att_newer",
            reason: "User 0 is the admin.",
          },
        }),
      ],
      nodePaths: [HOST, `${HOST}/api`, `${HOST}/api/users`],
    });
    const readsBefore = callsTo(fake, "facts").length;
    click(button("Keep as is", '[data-part="contradicted"]'));
    await settle();
    expect(callsTo(fake, "keepFact")).toEqual([
      '["acme-corp","users","att_check"]',
    ]);
    expect(callsTo(fake, "facts").length).toBe(readsBefore + 1);
    expect(text('[role="status"]')).toContain(
      "a newer check (att_newer) has marked fact users since you read it",
    );
    expect(text('[data-part="contradicted"]')).toContain(
      "User 0 is the admin.",
    );
  });

  /** The page after a newer check marked `users` behind it (ST4 review 2, RV2-L4). */
  const NEWER = pageOf({
    revision: 5,
    approved: [
      fact("users", {
        body: "Users are numbered.",
        nodePath: `${HOST}/api/users`,
        contradicted: {
          ...MARK,
          attemptId: "att_newer",
          reason: "User 0 is the admin.",
        },
      }),
    ],
    nodePaths: [HOST, `${HOST}/api`, `${HOST}/api/users`],
  });
  const NEWER_SENTENCE =
    "a newer check (att_newer) has marked fact users since you read it: read its reason before deciding. Nothing was saved.";

  test("an Edit refused over a newer mark shows that mark in the editor, and the next Save answers it (ST4b, RV2-L4a)", async () => {
    const { fake } = await show(BY_NODE);
    click(document.querySelectorAll<HTMLElement>(".list .more")[2]!);
    await settle();
    click(button("Edit"));
    await settle();
    // The mark the edit answers is in view while editing, without Keep as is.
    expect(text('.fact.editing [data-part="contradicted"]')).toContain(
      "User 7 is named by a UUID, not a number.",
    );
    expect(
      all(".fact.editing button").filter((each) => each === "Keep as is"),
    ).toEqual([]);
    fake.onEditFact = () =>
      refused(new FactMoveRefused({ factId: "users", detail: NEWER_SENTENCE }));
    fake.factsPage = NEWER;
    await type("#fact-edit", "Users are numbered from 1; 0 is the admin.");
    click(button("Save"));
    await settle();
    expect(text('[role="status"]')).toContain(NEWER_SENTENCE);
    // Still editing, the operator's words kept, and the newer mark's reason in view.
    expect(
      document.querySelector<HTMLTextAreaElement>("#fact-edit")?.value,
    ).toBe("Users are numbered from 1; 0 is the admin.");
    expect(text('.fact.editing [data-part="contradicted"]')).toContain(
      "User 0 is the admin.",
    );
    fake.onEditFact = (_baseUrl, targetId) => ok({ ...NEWER, targetId });
    click(button("Save"));
    await settle();
    expect(callsTo(fake, "editFact")).toEqual([
      '["acme-corp","users","Users are numbered from 1; 0 is the admin.","att_check"]',
      '["acme-corp","users","Users are numbered from 1; 0 is the admin.","att_newer"]',
    ]);
    expect(document.querySelector(".fact.editing")).toBeNull();
  });

  test("a refused Keep as is keeps its sentence through the live re-read its newer mark sets off, until the operator moves on (ST4b, RV2-L4b)", async () => {
    const { fake, clock } = await show(BY_NODE);
    fake.watch.send(liveCursor({ sequence: 0, caughtUp: true }));
    await settle();
    fake.onKeepFact = () =>
      refused(
        new FactMoveRefused({
          factId: "users",
          detail: NEWER_SENTENCE.replace(
            "Nothing was saved.",
            "Nothing was kept.",
          ),
        }),
      );
    fake.factsPage = NEWER;
    click(button("Keep as is", '[data-part="contradicted"]'));
    await settle();
    expect(text('[role="status"]')).toContain("Nothing was kept.");
    // The newer mark's own record arrives, and the page re-reads behind the sentence.
    const reads = fake.countOf("facts");
    fake.watch.send(
      liveItem({ id: "record:m1", sequence: 1, kind: "fact.edited" }),
    );
    await settle();
    clock.live.filter((armed) => armed.ms === GOALS_REFRESH_MS)[0]?.fire();
    await settle();
    expect(fake.countOf("facts")).toBe(reads + 1);
    expect(text('[role="status"]')).toContain(
      "a newer check (att_newer) has marked fact users since you read it",
    );
    expect(text('[data-part="contradicted"]')).toContain(
      "User 0 is the admin.",
    );
    // Keep again answers the mark on screen, and is done: the sentence goes.
    fake.onKeepFact = (_baseUrl, targetId) =>
      ok({
        ...pageOf({
          revision: 6,
          approved: [
            fact("users", {
              body: "Users are numbered.",
              nodePath: `${HOST}/api/users`,
            }),
          ],
        }),
        targetId,
      });
    click(button("Keep as is", '[data-part="contradicted"]'));
    await settle();
    expect(callsTo(fake, "keepFact").at(-1)).toBe(
      '["acme-corp","users","att_newer"]',
    );
    expect(text('[role="status"]')).not.toContain("att_newer");
  });

  test("a Keep that reached no server loses its sentence at the next live re-read that answers: only the server's refusal is kept (ST4b fix 1, RV-L4)", async () => {
    const { fake, clock } = await show(BY_NODE);
    fake.watch.send(liveCursor({ sequence: 0, caughtUp: true }));
    await settle();
    fake.onKeepFact = () => unreachable("connection refused");
    click(button("Keep as is", '[data-part="contradicted"]'));
    await settle();
    expect(text('[role="status"]')).toContain(
      "No server answered at this address.",
    );
    // A fact's record arrives, and the re-read it sets off answers: the server is there.
    const reads = fake.countOf("facts");
    fake.watch.send(
      liveItem({ id: "record:m1", sequence: 1, kind: "fact.edited" }),
    );
    await settle();
    clock.live.filter((armed) => armed.ms === GOALS_REFRESH_MS)[0]?.fire();
    await settle();
    expect(fake.countOf("facts")).toBe(reads + 1);
    expect(text('[role="status"]')).not.toContain("No server answered");
  });

  test("the page shows a mark's reason whole, however long: only what agents read is cut (ST4 fix 1, ruling 3)", async () => {
    const long = `${"The check walked every user id. ".repeat(20)}The last one was a UUID.`;
    await show(
      pageOf({
        revision: 4,
        approved: [
          fact("users", {
            body: "Users are numbered.",
            nodePath: `${HOST}/api/users`,
            contradicted: { ...MARK, reason: long },
          }),
        ],
        nodePaths: [HOST, `${HOST}/api`, `${HOST}/api/users`],
      }),
    );
    expect(text(".mark-reason")).toBe(long.trim());
    expect(text(".mark-reason")).not.toContain("reason cut");
  });

  test("editing a marked fact says it clears the mark, and Save is open with the words unchanged", async () => {
    await show(BY_NODE);
    click(document.querySelectorAll<HTMLElement>(".list .more")[2]!);
    await settle();
    click(button("Edit"));
    await settle();
    expect(text(".fact.editing")).toContain(
      "It clears the check's mark: you have decided.",
    );
    expect(button("Save").disabled).toBe(false);
  });

  test("New fact takes a node; Move to another node… moves one, and a refused path offers the nearest nodes into the field", async () => {
    const { fake } = await show(BY_NODE);
    click(button("New fact"));
    await settle();
    await type("#fact-node", `${HOST}/api`);
    await type("#fact-new", "The API is versioned.");
    click(button("Save fact"));
    await settle();
    expect(callsTo(fake, "writeFact")).toEqual([
      `["acme-corp","The API is versioned.","${HOST}/api"]`,
    ]);

    click(document.querySelectorAll<HTMLElement>(".list .more")[1]!);
    await settle();
    click(button("Move to another node…"));
    await settle();
    expect(text('[role="dialog"]')).toContain("Move this fact?");
    // Where it sits now is nothing to move to.
    expect(button("Move", '[role="dialog"]').disabled).toBe(true);
    fake.onMoveFact = () =>
      refused(
        new FactMoveRefused({
          factId: "host",
          detail: `'${HOST}/api/user' names no node of this target. Nothing was saved.`,
          nearest: [`${HOST}/api/users`],
        }),
      );
    await type("#fact-move-node", `${HOST}/api/user`);
    click(button("Move", '[role="dialog"]'));
    await settle();
    expect(text('[role="dialog"]')).toContain("names no node of this target");
    click(button(`${HOST}/api/users`, '[role="dialog"]'));
    await settle();
    expect(
      document.querySelector<HTMLInputElement>("#fact-move-node")?.value,
    ).toBe(`${HOST}/api/users`);
    fake.onMoveFact = (_baseUrl, targetId) => ok({ ...BY_NODE, targetId });
    click(button("Move", '[role="dialog"]'));
    await settle();
    expect(callsTo(fake, "moveFact")).toEqual([
      `["acme-corp","host","${HOST}/api/user"]`,
      `["acme-corp","host","${HOST}/api/users"]`,
    ]);
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });
});

describe("a fact said in a goal chat (round savepause1)", () => {
  const said = fact("login", {
    body: "The test login is alice.",
    fromChat: {
      goalId: "goal_1",
      goalTitle: "Account isolation",
      goalSessionId: "gs_1",
      words: "use alice from now on",
    },
  });

  test("it says 'You said in' its goal, links that chat, shows the operator's words, and is edited and retired as any other", async () => {
    await show(pageOf({ revision: 2, approved: [said, fact("own")] }));
    expect(all('[data-part="attribution"]')[0]).toStartWith(
      "You said in Account isolation ·",
    );
    expect(all('[data-part="attribution"]')[1]).toStartWith("Written by you");
    expect(all('[data-part="said"]')).toEqual(["“use alice from now on”"]);
    const link = document.querySelector('[data-part="attribution"] a');
    expect(link?.textContent).toBe("Account isolation");
    expect(link?.getAttribute("href")).toContain("goal_1");
    expect(link?.getAttribute("href")).toContain("gs_1");
    expect(
      document.querySelectorAll('[aria-label="Actions for this fact"]').length,
    ).toBe(2);
  });

  test("a search finds it by the operator's words", async () => {
    // And by the line, and by what the line said before A26.
    for (const query of ["from now on", "you said", "saved by the goal"])
      expect(
        matchingFacts([said, fact("own")], query).map((each) => each.id),
      ).toEqual(["login"]);
    expect(savedBy(said)).toBe("You said in Account isolation");
  });
});

describe("one fact opened by its address (A26, S11)", () => {
  const landOn = async (page: FactsView, id: string) => {
    const scrolled: string[] = [];
    const original = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = function (this: Element) {
      scrolled.push(this.getAttribute("data-fact") ?? "");
    };
    try {
      const { app } = await open(page);
      mounted = mountInto(Facts, { app });
      void applyPlace(app, factPlace("acme-corp", id));
      await settle();
      return { app, scrolled };
    } finally {
      Element.prototype.scrollIntoView = original;
    }
  };
  const marked = () =>
    [...document.querySelectorAll(".marked")].map((each) =>
      each.getAttribute("data-fact"),
    );
  const page = pageOf({ revision: 2, approved: [fact("one"), fact("two")] });

  test("it is scrolled to and marked; the section by itself marks none", async () => {
    const { app, scrolled } = await landOn(page, "two");
    expect(marked()).toEqual(["two"]);
    expect(scrolled).toEqual(["two"]);
    expect(all('[data-part="gone"]')).toEqual([]);
    app.toSection("facts");
    await settle();
    expect(marked()).toEqual([]);
  });

  test("one that is gone opens the page and says so", async () => {
    const { scrolled } = await landOn(page, "retired");
    expect(all('[data-part="gone"]')).toEqual([
      "This fact is no longer there.",
    ]);
    expect(marked()).toEqual([]);
    expect(scrolled).toEqual([]);
  });
});
