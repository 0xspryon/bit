/**
 * The Constraints page (surface tree ST3b-2), mounted against a real `App` over the
 * hand-written control plane: what each tab says, what each button sends, and that the two
 * writes with a gate — a rejection's reason, a delete's tick — cannot be sent without it.
 * Asserted on strings, never on nodes.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { flushSync } from "svelte";

import {
  CONSTRAINT_KINDS_HINT,
  ConstraintMoveRefused,
  type ConstraintView,
  type ConstraintsView,
} from "@bit/contracts";

import { App, GOALS_REFRESH_MS } from "../../src/lib/app.svelte";
import Sidebar from "../../src/lib/components/Sidebar.svelte";
import { matchingConstraints } from "../../src/lib/constraintsText";
import { applyPlace, constraintPlace } from "../../src/lib/place";
import Constraints from "../../src/lib/screens/Constraints.svelte";
import { FakeCountdown } from "../fakeCountdown";
import {
  FakeServer,
  goalView,
  liveCursor,
  liveItem,
  ok,
  refused,
  targetSummary,
  targetView,
} from "../fakeServer";

import { click, mountInto, settle, type Mounted } from "./dom";

const AT = 1_795_000_000_000;

const rule = (
  id: string,
  over: Partial<ConstraintView> = {},
): ConstraintView => ({
  id,
  kind: "policy",
  status: "approved",
  rule: `Rule ${id}.`,
  why: null,
  nodePath: null,
  proposer: null,
  evidence: [],
  remark: null,
  sentBy: null,
  duplicateOf: null,
  decidedBy: "operator",
  decidedAt: AT,
  createdAt: AT,
  editedAt: null,
  blocked: [],
  runningReached: 0,
  ...over,
});

const proposer = (
  over: Partial<NonNullable<ConstraintView["proposer"]>> = {},
) => ({
  goalId: "goal_1",
  goalTitle: "Rate limits",
  intentId: "int_1",
  intentQuestion: "Can one account read another's orders?",
  attemptId: "att_1",
  attemptNumber: 2,
  harness: "claude-main",
  model: "haiku",
  ...over,
});

const BLOCKED = [
  {
    intentId: "int_7",
    question: "Can one account delete another's profile?",
    goalId: "goal_2",
    goalTitle: "Account takeover",
  },
  {
    intentId: "int_8",
    question: "Does DELETE skip the ownership check?",
    goalId: "goal_2",
    goalTitle: "Account takeover",
  },
];

const NODE_PATHS = [
  "shop.test:8080",
  "shop.test:8080/admin",
  "shop.test:8080/api/users",
  "shop.test:8080/api/users/{id}",
  "DELETE shop.test:8080/api/users/{id}",
];

const pageOf = (over: Partial<ConstraintsView> = {}): ConstraintsView => ({
  targetId: "acme-corp",
  revision: 0,
  waiting: [],
  approved: [],
  withButler: 0,
  nodePaths: NODE_PATHS,
  ...over,
});

/** The Approved tab of the design's first board. */
const APPROVED = pageOf({
  revision: 5,
  withButler: 3,
  approved: [
    {
      nodePath: null,
      constraints: [
        rule("whole", {
          rule: "Password reset emails reach real users. Do not call any password-reset endpoint.",
        }),
      ],
    },
    {
      nodePath: "shop.test:8080",
      constraints: [
        rule("rate", {
          kind: "behavioural",
          rule: "The API allows 20 requests a second per session.",
          why: "21st request in one second got 429 three times.",
          nodePath: "shop.test:8080",
          proposer: proposer(),
          evidence: [
            {
              kind: "observation",
              ref: "obs_0041",
              goalId: "goal_1",
              intentId: "int_1",
            },
            { kind: "request", ref: "1188" },
          ],
          decidedBy: "butler",
          runningReached: 2,
        }),
      ],
    },
    {
      nodePath: "DELETE shop.test:8080/api/users/{id}",
      constraints: [
        rule("delete", {
          rule: "Never send DELETE here: it deletes real customer accounts, not test ones.",
          nodePath: "DELETE shop.test:8080/api/users/{id}",
          proposer: proposer({ model: "glm-flash", attemptNumber: 1 }),
          blocked: BLOCKED,
        }),
      ],
    },
  ],
});

const WAITING_POLICY = rule("admin", {
  status: "operator_review",
  rule: "Do not test anything under /admin: the lab's admin panel is shared with other testers.",
  why: 'The admin login page says "shared staging, do not modify".',
  nodePath: "shop.test:8080/admin",
  proposer: proposer({ attemptNumber: 3 }),
  evidence: [{ kind: "request", ref: "1410" }],
  decidedBy: null,
  decidedAt: null,
  runningReached: 1,
});

const WAITING_DUPLICATE = rule("login", {
  kind: "behavioural",
  status: "operator_review",
  rule: "Five failed logins lock an account for 15 minutes.",
  why: "alice locked after the 5th wrong password.",
  nodePath: "shop.test:8080/api/users",
  proposer: proposer({ model: "glm-flash", attemptNumber: 1 }),
  remark: "The approved rule on the same node already says it.",
  duplicateOf: {
    id: "lock",
    rule: "Accounts lock after 5 failed logins and unlock after 15 minutes.",
    nodePath: "shop.test:8080/api/users",
    decidedBy: "butler",
    decidedAt: AT,
  },
  decidedBy: null,
  decidedAt: null,
});

let mounted: Mounted | undefined;
afterEach(() => {
  mounted?.destroy();
  mounted = undefined;
});

const open = async (page: ConstraintsView, waitingConstraints = 0) => {
  const fake = new FakeServer();
  fake.constraintsPage = page;
  fake.onTarget = (_baseUrl, targetId) =>
    ok(
      targetView(targetSummary({ id: targetId, name: targetId }), {
        waitingConstraints,
      }),
    );
  const clock = new FakeCountdown();
  const app = new App(fake, clock);
  app.password = "correct-horse";
  await app.connect();
  app.openTarget("acme-corp");
  await settle();
  return { app, fake, clock };
};

const show = async (page: ConstraintsView) => {
  const { app, fake, clock } = await open(page);
  app.toSection("constraints");
  await settle();
  mounted = mountInto(Constraints, { app });
  await settle();
  return { app, fake, clock };
};

const clean = (words: string | null | undefined): string =>
  (words ?? "").replace(/\s+/g, " ").trim();
const text = (selector = "body"): string =>
  clean(document.querySelector(selector)?.textContent);
const all = (selector: string): string[] =>
  [...document.querySelectorAll(selector)].map((each) =>
    clean(each.textContent),
  );
const button = (words: string, within = "body"): HTMLButtonElement => {
  const found = [
    ...document.querySelectorAll<HTMLButtonElement>(`${within} button`),
  ].find((each) => clean(each.textContent) === words);
  if (found === undefined) throw new Error(`no button "${words}"`);
  return found;
};
const hasButton = (words: string, within = "body"): boolean =>
  all(`${within} button`).includes(words);
const type = async (selector: string, words: string) => {
  const field = document.querySelector<HTMLTextAreaElement | HTMLInputElement>(
    selector,
  );
  if (field === null) throw new Error(`no ${selector}`);
  field.value = words;
  field.dispatchEvent(new Event("input", { bubbles: true }));
  await settle();
};
const callsTo = (fake: FakeServer, method: string) =>
  fake.calls
    .filter((call) => call.method === method)
    .map((call) => JSON.stringify(call.args.slice(1)));
const openMenu = async (id: string, item: string) => {
  click(
    document.querySelector<HTMLElement>(`[data-constraint="${id}"] .more`)!,
  );
  await settle();
  click(button(item));
  await settle();
};

describe("the Constraints rail item", () => {
  test("it sits right after Facts, and with nothing waiting it carries no count", async () => {
    const { app } = await open(APPROVED);
    mounted = mountInto(Sidebar, { app });
    await settle();
    expect(all("nav .item .item-label").slice(0, 5)).toEqual([
      "Needs you",
      "Goals",
      "Surface graph",
      "Facts",
      "Constraints",
    ]);
    expect(
      document.querySelector('[data-item="constraints"] .count'),
    ).toBeNull();
    expect(app.navWaiting("constraints")).toBe(false);
  });

  test("what waits for the operator is its count, quiet and titled, from the target's counts before the page was ever read", async () => {
    const { app, fake } = await open(pageOf({ waiting: [WAITING_POLICY] }), 2);
    mounted = mountInto(Sidebar, { app });
    await settle();
    // The page was not read: the count is the one the target opened with.
    expect(fake.countOf("constraints")).toBe(0);
    const item = document.querySelector('[data-item="constraints"]');
    expect(text('[data-item="constraints"] .count')).toBe("2");
    expect(item?.querySelector(".count")?.className).not.toContain("waiting");
    expect(item?.getAttribute("title")).toBe("2 waiting for you");
    expect(item?.getAttribute("aria-label")).toBe(
      "Constraints, 2 waiting on you",
    );
    // Read, the view's own answer wins.
    app.toSection("constraints");
    await settle();
    expect(text('[data-item="constraints"] .count')).toBe("1");
    expect(item?.getAttribute("title")).toBe("1 waiting for you");
  });
});

describe("the constraints follow the record", () => {
  const timers = (clock: FakeCountdown) =>
    clock.live.filter((armed) => armed.ms === GOALS_REFRESH_MS);
  let sequence = 0;
  const record = (kind: string) =>
    liveItem({ id: `record:c${String(++sequence)}`, sequence, kind });

  for (const kind of [
    "constraint.proposed",
    "constraint.judged",
    "constraint.written",
    "constraint.approved",
    "constraint.rejected",
    "constraint.edited",
    "constraint.moved",
    "constraint.retired",
    "constraint.deleted",
  ])
    test(`a ${kind} record re-reads the constraints once, and a burst is one read`, async () => {
      const { fake, clock } = await open(pageOf());
      fake.watch.send(liveCursor({ sequence: 0, caughtUp: true }));
      await settle();
      const before = fake.countOf("constraints");
      fake.watch.send(record(kind));
      await settle();
      expect(fake.countOf("constraints")).toBe(before);
      fake.watch.send(record(kind));
      await settle();
      expect(timers(clock)).toHaveLength(1);
      timers(clock)[0]?.fire();
      await settle();
      expect([kind, fake.countOf("constraints")]).toEqual([kind, before + 1]);
    });

  test("the open page shows a proposal a butler sent on when its record arrives, and the rail counts it", async () => {
    const { app, fake, clock } = await show(APPROVED);
    fake.watch.send(liveCursor({ sequence: 0, caughtUp: true }));
    await settle();
    expect(text('[role="tab"]')).toBe("Waiting for you 0");
    fake.constraintsPage = { ...APPROVED, waiting: [WAITING_POLICY] };
    fake.watch.send(record("constraint.judged"));
    await settle();
    timers(clock)[0]?.fire();
    await settle();
    expect(text('[role="tab"]')).toBe("Waiting for you 1");
    expect(app.navCount("constraints")).toBe(1);
  });

  test("another record does not re-read them", async () => {
    const { fake, clock } = await open(pageOf());
    fake.watch.send(liveCursor({ sequence: 0, caughtUp: true }));
    await settle();
    const before = fake.countOf("constraints");
    fake.watch.send(record("observation.recorded"));
    await settle();
    for (const armed of timers(clock)) armed.fire();
    await settle();
    expect(fake.countOf("constraints")).toBe(before);
  });
});

describe("the Approved tab: what agents are given, by node", () => {
  test("the header, the two tabs with their counts, and what is still with a butler", async () => {
    await show(APPROVED);
    expect(text("h1")).toBe("Constraints");
    expect(text(".sub")).toBe(
      "Rules every agent on a node is given, and every agent below it. Policy rules narrow what may be tested; behavioural rules describe how the target behaves. How constraints reach agents",
    );
    expect(all('[role="tab"]')).toEqual(["Waiting for you 0", "Approved 3"]);
    // Nothing waits, so Approved is the tab shown.
    expect(
      document
        .querySelectorAll('[role="tab"]')[1]
        ?.getAttribute("aria-selected"),
    ).toBe("true");
    expect(text('[data-part="aside"]')).toBe(
      "3 more are with their goal's butler",
    );
    expect(
      document
        .querySelector('input[type="search"]')
        ?.getAttribute("placeholder"),
    ).toBe("Search constraints");
    expect(hasButton("New constraint")).toBe(true);
  });

  test("the nodes in the server's order, the whole target first, each saying who inherits it", async () => {
    await show(APPROVED);
    expect(all('[data-part="node"]')).toEqual([
      "Whole target · given to every agent on acme-corp",
      "shop.test:8080 · and everything under it",
      "DELETE shop.test:8080/api/users/{id} · and everything under it",
    ]);
    expect(all(".list .body")).toEqual([
      "Password reset emails reach real users. Do not call any password-reset endpoint.",
      "The API allows 20 requests a second per session.",
      "Never send DELETE here: it deletes real customer accounts, not test ones.",
    ]);
    expect(all('.list [data-part="kind"]')).toEqual([
      "Policy",
      "Behavioural",
      "Policy",
    ]);
    expect(
      document.querySelector('.list [data-part="kind"]')?.className,
    ).toContain("policy");
  });

  test("a rule's line says who wrote it, where, from what, who approved it, and what it blocked", async () => {
    await show(APPROVED);
    const lines = all('[data-part="provenance"]');
    expect(lines[0]).toMatch(/^Written by you · /);
    expect(lines[1]).toMatch(
      /^Proposed by worker haiku · Rate limits › Can one account read another's orders\? · Attempt 2 · from obs_0041, req 1188 · approved by the butler · /,
    );
    expect(lines[2]).toMatch(
      /^Proposed by worker glm-flash · .* · Attempt 1 · approved by you · .* · blocked 2 intents$/,
    );
    expect(all('[data-part="why"]')).toEqual([
      "Why: 21st request in one second got 429 three times.",
    ]);
    // The observation is a link to it under its intent; a proxy request is not a place.
    const refs = [...document.querySelectorAll(".by .ref")].map(
      (each) => `${each.tagName} ${each.getAttribute("href") ?? ""}`,
    );
    expect(refs).toEqual([
      "A /t/acme-corp/goals/goal_1/intents?intent=int_1&observation=obs_0041",
      "SPAN ",
    ]);
    // "blocked 2 intents" lists them, each a link to the intent.
    expect(document.querySelector('[data-part="blocked"]')).toBeNull();
    click(button("blocked 2 intents"));
    await settle();
    expect(all('[data-part="blocked"] li')).toEqual([
      "Can one account delete another's profile? · Account takeover",
      "Does DELETE skip the ownership check? · Account takeover",
    ]);
  });

  test("a rule's menu: Edit, Move to another node…, Retire…, Delete…", async () => {
    await show(APPROVED);
    click(document.querySelector<HTMLElement>(".list .more")!);
    await settle();
    expect(all('[role="menuitem"]')).toEqual([
      "Edit",
      "Move to another node…",
      "Retire…",
      "Delete…",
    ]);
  });

  test("the search keeps the rules that match, and their nodes only", async () => {
    await show(APPROVED);
    await type('input[type="search"]', "delete real");
    expect(all('[data-part="node"]')).toEqual([
      "DELETE shop.test:8080/api/users/{id} · and everything under it",
    ]);
    await type('input[type="search"]', "nothing like this");
    expect(text()).toContain(
      "No approved constraint matches “nothing like this”.",
    );
  });

  test("How constraints reach agents opens what the page is for", async () => {
    await show(APPROVED);
    expect(document.querySelector(".guide")).toBeNull();
    click(button("How constraints reach agents"));
    await settle();
    expect(text(".guide")).toContain(
      "Every agent whose intent names that node or one below it is given it",
    );
    expect(text(".guide")).toContain(
      "Retiring the rule tells the next planning round those intents can be explored again; deleting it tells nobody.",
    );
  });

  test("a target with no constraint says so, shows the guide, and offers the composer", async () => {
    await show(pageOf());
    expect(text(".first-card")).toContain("No constraints yet");
    expect(document.querySelector('[role="tablist"]')).toBeNull();
    expect(document.querySelector(".guide")).not.toBeNull();
    click(button("New constraint", ".first-card"));
    await settle();
    expect(document.querySelector(".compose")).not.toBeNull();
  });
});

describe("the Waiting for you tab", () => {
  const WAITING = pageOf({
    revision: 5,
    waiting: [WAITING_POLICY, WAITING_DUPLICATE],
    approved: APPROVED.approved,
  });

  test("it is the tab shown while anything waits, oldest first, and says nothing there is given to an agent", async () => {
    await show(WAITING);
    expect(all('[role="tab"]')).toEqual(["Waiting for you 2", "Approved 3"]);
    expect(
      document.querySelector('[role="tab"]')?.getAttribute("aria-selected"),
    ).toBe("true");
    expect(text('[data-part="aside"]')).toBe(
      "Oldest first · given to no agent until approved",
    );
    expect(all(".waiting .body")).toEqual([
      "Do not test anything under /admin: the lab's admin panel is shared with other testers.",
      "Five failed logins lock an account for 15 minutes.",
    ]);
  });

  test("a policy proposal: its node, its worker and attempt, why, the evidence, why it waits, and what approving does", async () => {
    await show(WAITING);
    const card = '[data-constraint="admin"]';
    expect(text(`${card} [data-part="kind"]`)).toBe("Policy");
    expect(text(`${card} .where`)).toBe("shop.test:8080/admin");
    expect(text(`${card} [data-part="proposed"]`)).toMatch(
      /^Proposed by worker haiku · Attempt 3 · /,
    );
    expect(all(`${card} .facts dt`)).toEqual(["Why", "Goal", "Evidence"]);
    expect(all(`${card} .facts dd`)).toEqual([
      'The admin login page says "shared staging, do not modify".',
      "Rate limits › Can one account read another's orders?",
      "req 1410",
    ]);
    expect(text(`${card} [data-part="remark"]`)).toBe(
      "Sent to you because it is a policy rule: only you approve those.",
    );
    expect(text(`${card} .card-foot .note`)).toBe(
      "Approving it gives it to every agent on shop.test:8080/admin and below, and steers the 1 worker running there.",
    );
    expect(all(`${card} .card-foot button`)).toEqual([
      "Reject…",
      "Edit and approve",
      "Approve",
    ]);
  });

  test("Approve sends the rule as proposed", async () => {
    const { fake } = await show(WAITING);
    click(button("Approve", '[data-constraint="admin"]'));
    await settle();
    expect(callsTo(fake, "approveConstraint")).toEqual([
      '["acme-corp","admin",null]',
    ]);
  });

  test("Edit and approve turns the rule into its text box and approves it with the operator's words", async () => {
    const { fake } = await show(WAITING);
    click(button("Edit and approve", '[data-constraint="admin"]'));
    await settle();
    expect(
      document.querySelector<HTMLTextAreaElement>("#constraint-reword-rule")
        ?.value,
    ).toBe(WAITING_POLICY.rule);
    await type("#constraint-reword-rule", "Do not test anything under /admin.");
    await type("#constraint-reword-why", "");
    click(button("Approve with these words"));
    await settle();
    expect(callsTo(fake, "approveConstraint")).toEqual([
      '["acme-corp","admin",{"rule":"Do not test anything under /admin.","why":null}]',
    ]);
  });

  test("Reject… asks for a reason and cannot be sent without one", async () => {
    const { fake } = await show(WAITING);
    click(button("Reject…", '[data-constraint="admin"]'));
    await settle();
    expect(button("Reject", '[data-constraint="admin"]').disabled).toBe(true);
    await type("#constraint-reject-reason", "   ");
    expect(button("Reject", '[data-constraint="admin"]').disabled).toBe(true);
    expect(callsTo(fake, "rejectConstraint")).toEqual([]);
    await type("#constraint-reject-reason", "The admin panel is in scope.");
    click(button("Reject", '[data-constraint="admin"]'));
    await settle();
    expect(callsTo(fake, "rejectConstraint")).toEqual([
      '["acme-corp","admin","The admin panel is in scope."]',
    ]);
  });

  test("one its goal's end sent says so, and never credits the butler with the goal's remark (ST3c, L6)", async () => {
    await show(
      pageOf({
        revision: 5,
        waiting: [
          rule("ended", {
            status: "operator_review",
            rule: "Read a profile only with a bearer token.",
            nodePath: "shop.test:8080/api/users",
            proposer: proposer({ attemptNumber: 1 }),
            remark: "its goal ended before its butler judged it",
            sentBy: "goal_end",
            decidedBy: null,
            decidedAt: null,
          }),
        ],
        approved: APPROVED.approved,
      }),
    );
    const card = '[data-constraint="ended"]';
    expect(text(`${card} [data-part="remark"]`)).toBe(
      "Its goal ended before its butler judged it, so it came to you to decide.",
    );
    expect(document.querySelector(`${card} .butler-remark`)).toBeNull();
    expect(all(`${card} .card-foot button`)).toEqual([
      "Reject…",
      "Edit and approve",
      "Approve",
    ]);
  });

  test("a duplicate is shown beside the approved rule it repeats, with the butler's remark, and offers to discard it or approve it anyway", async () => {
    const { fake } = await show(WAITING);
    const card = '[data-constraint="login"]';
    expect(text(`${card} [data-part="remark"]`)).toBe(
      "The butler judged this a duplicate of an approved rule and marked it for you to discard. The butler: “The approved rule on the same node already says it.”",
    );
    const compare = all(`${card} [data-part="compare"] > div`);
    expect(compare[0]).toBe(
      "This proposal Five failed logins lock an account for 15 minutes.",
    );
    expect(compare[1]).toMatch(
      /^Approved · same node · by the butler .* Accounts lock after 5 failed logins and unlock after 15 minutes\.$/,
    );
    expect(text(`${card} .card-foot .note`)).toBe(
      "Discarding drops it; the approved one stays.",
    );
    expect(all(`${card} .card-foot button`)).toEqual([
      "Approve anyway",
      "Discard duplicate",
    ]);
    click(button("Discard duplicate", card));
    await settle();
    expect(callsTo(fake, "rejectConstraint")).toEqual([
      '["acme-corp","login","A duplicate of approved constraint lock."]',
    ]);
    click(button("Approve anyway", card));
    await settle();
    expect(callsTo(fake, "approveConstraint")).toEqual([
      '["acme-corp","login",null]',
    ]);
  });

  test("with nothing waiting the tab says who judges what", async () => {
    await show(APPROVED);
    click(document.querySelector<HTMLElement>('[role="tab"]')!);
    await settle();
    expect(text()).toContain(
      "Nothing waits for you. A goal's butler judges its workers' behavioural proposals; every policy proposal comes here.",
    );
  });
});

describe("writing a constraint", () => {
  test("the composer: where it applies, completed from the tree's nodes with the whole target first; the kind; the rule; why", async () => {
    const { fake } = await show(APPROVED);
    click(button("New constraint"));
    await settle();
    const form = text(".compose");
    expect(form).toContain("Where it applies");
    expect(form).toContain(CONSTRAINT_KINDS_HINT);
    expect(form).toContain("Why (optional for you)");
    expect(form).toContain(
      "Saved approved. Workers running there are steered now; new ones get it in their prompt.",
    );
    expect(all('.compose [role="radio"]')).toEqual(["Policy", "Behavioural"]);
    // Left empty it is the whole target, and the field says so.
    expect(text('.compose [data-part="where"]')).toBe(
      "Whole target: given to every agent on this target.",
    );
    expect(button("Save constraint").disabled).toBe(true);

    await type("#constraint-node", "api/us");
    expect(all(".compose .choice")).toEqual([
      "Whole target",
      "shop.test:8080/api/users",
      "shop.test:8080/api/users/{id}",
      "DELETE shop.test:8080/api/users/{id}",
    ]);
    expect(text('.compose [data-part="where"]')).toBe(
      "No node of this target has this path yet: pick one of the nodes offered.",
    );
    click(button("shop.test:8080/api/users", ".compose"));
    await settle();
    expect(
      document.querySelector<HTMLInputElement>("#constraint-node")?.value,
    ).toBe("shop.test:8080/api/users");
    expect(document.querySelector(".compose .choice")).toBeNull();
    expect(text('.compose [data-part="where"]')).toBe(
      "Given to every agent whose intent names this node or one below it.",
    );

    click(button("Behavioural", ".compose"));
    await type(
      "#constraint-rule",
      " Do not create more than 5 users a run: the lab's user table is shared. ",
    );
    click(button("Save constraint"));
    await settle();
    expect(callsTo(fake, "writeConstraint")).toEqual([
      '["acme-corp",{"nodePath":"shop.test:8080/api/users","kind":"behavioural","rule":"Do not create more than 5 users a run: the lab\'s user table is shared.","why":null}]',
    ]);
    expect(document.querySelector(".compose")).toBeNull();
  });

  test("a constraint with no node is the whole target's, and Policy unless the operator says otherwise", async () => {
    const { fake } = await show(APPROVED);
    click(button("New constraint"));
    await settle();
    await type("#constraint-rule", "Out of scope: the payments host.");
    await type("#constraint-why", "The programme's policy page.");
    click(button("Save constraint"));
    await settle();
    expect(callsTo(fake, "writeConstraint")).toEqual([
      '["acme-corp",{"nodePath":null,"kind":"policy","rule":"Out of scope: the payments host.","why":"The programme\'s policy page."}]',
    ]);
  });

  test("a path that names no node is refused with the closest nodes, and one click takes one", async () => {
    const { fake } = await show(APPROVED);
    fake.onWriteConstraint = () =>
      refused(
        new ConstraintMoveRefused({
          constraintId: "",
          detail: "No node of this target has the path 'shop.test:8080/adm'.",
          nearest: ["shop.test:8080/admin", "shop.test:8080"],
        }),
      );
    click(button("New constraint"));
    await settle();
    await type("#constraint-node", "shop.test:8080/adm");
    await type("#constraint-rule", "Leave it alone.");
    click(button("Save constraint"));
    await settle();
    expect(text('[data-part="refusal"]')).toContain(
      "No node of this target has the path 'shop.test:8080/adm'.",
    );
    expect(all('[data-part="refusal"] .near')).toEqual([
      "shop.test:8080/admin",
      "shop.test:8080",
    ]);
    // The form is still open with what was typed.
    expect(
      document.querySelector<HTMLTextAreaElement>("#constraint-rule")?.value,
    ).toBe("Leave it alone.");
    click(button("shop.test:8080/admin", '[data-part="refusal"]'));
    await settle();
    expect(
      document.querySelector<HTMLInputElement>("#constraint-node")?.value,
    ).toBe("shop.test:8080/admin");
  });
});

describe("an approved rule's menu", () => {
  test("Edit turns it into its text boxes in place, says who is told, and saves the new words", async () => {
    const { fake } = await show(APPROVED);
    await openMenu("rate", "Edit");
    expect(text(".rule.editing .note")).toBe(
      "Saving changes what every agent on shop.test:8080 and below is given, and tells the 2 workers running there. The old wording goes to the Event log.",
    );
    // Unchanged words are nothing to save.
    expect(button("Save").disabled).toBe(true);
    await type("#constraint-edit-rule", "The API allows 10 requests a second.");
    click(button("Save"));
    await settle();
    expect(callsTo(fake, "editConstraint")).toEqual([
      '["acme-corp","rate",{"rule":"The API allows 10 requests a second.","why":"21st request in one second got 429 three times."}]',
    ]);
    expect(document.querySelector(".rule.editing")).toBeNull();
  });

  test("Move to another node… asks where, starting from where it is, and sends the node; the whole target is no path", async () => {
    const { fake } = await show(APPROVED);
    await openMenu("delete", "Move to another node…");
    const dialog = '[role="dialog"]';
    expect(text(dialog)).toContain("Move this constraint?");
    expect(text(dialog)).toContain("Never send DELETE here");
    expect(text(dialog)).toContain("Workers running at either place are told.");
    expect(
      document.querySelector<HTMLInputElement>("#constraint-move-node")?.value,
    ).toBe("DELETE shop.test:8080/api/users/{id}");
    // Where it already is is nowhere to move it.
    expect(button("Move", dialog).disabled).toBe(true);
    await type("#constraint-move-node", "shop.test:8080");
    click(button("Move", dialog));
    await settle();
    expect(callsTo(fake, "moveConstraint")).toEqual([
      '["acme-corp","delete","shop.test:8080"]',
    ]);
    expect(document.querySelector(dialog)).toBeNull();

    await openMenu("delete", "Move to another node…");
    await type("#constraint-move-node", "");
    click(button("Move", dialog));
    await settle();
    expect(callsTo(fake, "moveConstraint")[1]).toBe(
      '["acme-corp","delete",null]',
    );
  });

  test("a refused move stays open with the server's sentence and the closest nodes", async () => {
    const { fake } = await show(APPROVED);
    fake.onMoveConstraint = () =>
      refused(
        new ConstraintMoveRefused({
          constraintId: "delete",
          detail: "No node of this target has the path 'shop.test:9'.",
          nearest: ["shop.test:8080"],
        }),
      );
    await openMenu("delete", "Move to another node…");
    await type("#constraint-move-node", "shop.test:9");
    click(button("Move", '[role="dialog"]'));
    await settle();
    expect(text('[role="dialog"] [data-part="refusal"]')).toContain(
      "No node of this target has the path 'shop.test:9'.",
    );
    click(button("shop.test:8080", '[role="dialog"] [data-part="refusal"]'));
    await settle();
    expect(
      document.querySelector<HTMLInputElement>("#constraint-move-node")?.value,
    ).toBe("shop.test:8080");
  });

  test("Retire… quotes the rule and its node, says who is told, and lists the intents the next round may explore again", async () => {
    const { fake } = await show(APPROVED);
    await openMenu("delete", "Retire…");
    const dialog = '[role="dialog"]';
    expect(text(dialog)).toContain("Retire this constraint?");
    expect(text(`${dialog} .quote`)).toBe(
      "“Never send DELETE here: it deletes real customer accounts, not test ones.” on DELETE shop.test:8080/api/users/{id}",
    );
    expect(text(dialog)).toContain(
      "No agent is given it from now on, and workers running there are told it no longer applies.",
    );
    expect(text(dialog)).toContain(
      "The next planning round is told that these intents, which ended blocked by it, can be explored again:",
    );
    expect(all(`${dialog} [data-part="blocked"] li`)).toEqual([
      "Can one account delete another's profile? · Account takeover",
      "Does DELETE skip the ownership check? · Account takeover",
    ]);
    expect(callsTo(fake, "retireConstraint")).toEqual([]);
    click(button("Retire", dialog));
    await settle();
    expect(callsTo(fake, "retireConstraint")).toEqual([
      '["acme-corp","delete"]',
    ]);
    expect(document.querySelector(dialog)).toBeNull();
  });

  test("retiring a rule that blocked nothing names no intents", async () => {
    await show(APPROVED);
    await openMenu("whole", "Retire…");
    expect(text('[role="dialog"]')).not.toContain("planning round");
    expect(text('[role="dialog"] .quote')).toContain("on Whole target");
  });

  test("Delete… of a rule that blocked intents says the planner is not told, lists them, and stays disabled until the operator ticks that they will review them", async () => {
    const { fake } = await show(APPROVED);
    await openMenu("delete", "Delete…");
    const dialog = '[role="dialog"]';
    expect(text(dialog)).toContain("Delete this constraint?");
    expect(text(dialog)).toContain(
      "It is removed for good, and the planner is not told. No agent is given it from now on.",
    );
    expect(text(dialog)).toContain(
      "2 intents ended blocked by it. They stay closed: review them yourself, or retire the constraint instead and the planner reopens them.",
    );
    expect(all(`${dialog} [data-part="blocked"] li`)).toEqual([
      "Can one account delete another's profile?",
      "Does DELETE skip the ownership check?",
    ]);
    expect(text(`${dialog} .tick`)).toBe(
      "I will review the intents it blocked",
    );
    expect(all(`${dialog} footer button`)).toEqual([
      "Cancel",
      "Retire instead",
      "Delete",
    ]);
    expect(button("Delete", dialog).disabled).toBe(true);
    click(button("Delete", dialog));
    await settle();
    expect(callsTo(fake, "deleteConstraint")).toEqual([]);

    const tick = document.querySelector<HTMLInputElement>(
      `${dialog} .tick input`,
    )!;
    tick.checked = true;
    tick.dispatchEvent(new Event("change", { bubbles: true }));
    await settle();
    expect(button("Delete", dialog).disabled).toBe(false);
    click(button("Delete", dialog));
    await settle();
    expect(callsTo(fake, "deleteConstraint")).toEqual([
      '["acme-corp","delete"]',
    ]);
    expect(document.querySelector(dialog)).toBeNull();
  });

  test("Retire instead leaves the delete for the retirement, which is asked about in its own words", async () => {
    const { fake } = await show(APPROVED);
    await openMenu("delete", "Delete…");
    click(button("Retire instead", '[role="dialog"]'));
    await settle();
    expect(text('[role="dialog"]')).toContain("Retire this constraint?");
    expect(callsTo(fake, "deleteConstraint")).toEqual([]);
    expect(callsTo(fake, "retireConstraint")).toEqual([]);
  });

  test("a rule that blocked nothing is deleted without a tick, and offers no Retire instead", async () => {
    const { fake } = await show(APPROVED);
    await openMenu("whole", "Delete…");
    const dialog = '[role="dialog"]';
    expect(document.querySelector(`${dialog} .tick`)).toBeNull();
    expect(all(`${dialog} footer button`)).toEqual(["Cancel", "Delete"]);
    click(button("Delete", dialog));
    await settle();
    expect(callsTo(fake, "deleteConstraint")).toEqual([
      '["acme-corp","whole"]',
    ]);
  });

  test("a write the server refuses shows its sentence and the page as it stands now", async () => {
    const { fake } = await show(APPROVED);
    fake.onRetireConstraint = () =>
      refused(
        new ConstraintMoveRefused({
          constraintId: "whole",
          detail:
            "Constraint whole is not approved, so there is nothing to retire.",
          nearest: [],
        }),
      );
    fake.constraintsPage = {
      ...APPROVED,
      approved: APPROVED.approved.slice(1),
    };
    await openMenu("whole", "Retire…");
    click(button("Retire", '[role="dialog"]'));
    await settle();
    expect(text('[data-part="refusal"]')).toContain(
      "Constraint whole is not approved, so there is nothing to retire.",
    );
    expect(all('[data-part="node"]')).toHaveLength(2);
  });
});

describe("a constraint said in a goal chat (round savepause1)", () => {
  test("it says 'You said in' its goal, links that chat, and shows the operator's words; one written here shows none", async () => {
    const fromChat = {
      goalId: "goal_1",
      goalTitle: "Rate limits",
      goalSessionId: "gs_1",
      words: "pause it if the login dies",
    };
    const said = rule("login", { fromChat });
    await show(
      pageOf({
        revision: 2,
        approved: [{ nodePath: null, constraints: [said, rule("own")] }],
      }),
    );
    const lines = all('[data-part="provenance"]');
    expect(lines[0]).toStartWith("You said in Rate limits ·");
    expect(lines[1]).toStartWith("Written by you");
    expect(all('[data-part="said"]')).toEqual(["“pause it if the login dies”"]);
    const link = document.querySelector('[data-part="provenance"] a');
    expect(link?.textContent).toBe("Rate limits");
    expect(link?.getAttribute("href")).toContain("gs_1");
    // By the operator's words, by the line, and by what the line said before A26.
    for (const query of ["login dies", "you said rate", "saved by the goal"])
      expect(
        matchingConstraints([said, rule("own")], query, []).map(
          (each) => each.id,
        ),
      ).toEqual(["login"]);
  });
});

describe("a rule that paused a goal (A26 S1)", () => {
  test("it names the goal and links it while the goal is paused, and no longer once resumed", async () => {
    const { app } = await show(
      pageOf({
        revision: 2,
        approved: [
          { nodePath: null, constraints: [rule("login"), rule("own")] },
        ],
      }),
    );
    expect(all('[data-part="paused"]')).toEqual([]);
    const paused = goalView({
      targetId: "acme-corp",
      goalId: "goal_1",
      title: "Rate limits",
      status: "paused",
      pausedByPlanner: {
        at: AT,
        agent: "main",
        roundId: "rnd_1",
        roundNumber: 1,
        reason: "The test login answers 401.",
        constraint: { constraintId: "login", rule: "Rule login." },
      },
    });
    app.goals = [paused];
    await settle();
    expect(all('[data-constraint="login"] [data-part="paused"]')).toEqual([
      "Paused now: Rate limits",
    ]);
    expect(all('[data-part="paused"]').length).toBe(1);
    expect(
      document.querySelector('[data-part="paused"] a')?.getAttribute("href"),
    ).toBe("/t/acme-corp/goals/goal_1");
    app.goals = [{ ...paused, status: "running" }];
    await settle();
    expect(all('[data-part="paused"]')).toEqual([]);
  });
});

describe("one constraint opened by its address (A26, S11)", () => {
  const landOn = async (page: ConstraintsView, id: string) => {
    const scrolled: string[] = [];
    const original = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = function (this: Element) {
      scrolled.push(this.getAttribute("data-constraint") ?? "");
    };
    try {
      const { app } = await open(page);
      mounted = mountInto(Constraints, { app });
      void applyPlace(app, constraintPlace("acme-corp", id));
      await settle();
      return { app, scrolled };
    } finally {
      Element.prototype.scrollIntoView = original;
    }
  };
  const marked = () =>
    [...document.querySelectorAll(".marked")].map((each) =>
      each.getAttribute("data-constraint"),
    );
  const page = pageOf({
    revision: 2,
    waiting: [rule("waits", { status: "operator_review", decidedAt: null })],
    approved: [{ nodePath: null, constraints: [rule("one"), rule("two")] }],
  });
  const chosen = () => text('[role="tab"][aria-selected="true"]');

  test("an approved one opens the Approved tab though one waits, is scrolled to and marked", async () => {
    const { app, scrolled } = await landOn(page, "two");
    expect(chosen()).toStartWith("Approved");
    expect(marked()).toEqual(["two"]);
    expect(scrolled).toEqual(["two"]);
    expect(all('[data-part="gone"]')).toEqual([]);
    app.toSection("constraints");
    await settle();
    expect(marked()).toEqual([]);
  });

  test("a waiting one opens Waiting for you", async () => {
    const { scrolled } = await landOn(page, "waits");
    expect(chosen()).toStartWith("Waiting for you");
    expect(marked()).toEqual(["waits"]);
    expect(scrolled).toEqual(["waits"]);
  });

  test("one that is gone opens the page and says so", async () => {
    const { scrolled } = await landOn(page, "deleted");
    expect(all('[data-part="gone"]')).toEqual([
      "This constraint is no longer there.",
    ]);
    expect(marked()).toEqual([]);
    expect(scrolled).toEqual([]);
    expect(chosen()).toStartWith("Waiting for you");
  });

  test("one saved since the last visit is not called gone while the page is read again", async () => {
    const { app, fake } = await show(page);
    app.toSection("goals");
    fake.constraintsPage = pageOf({
      revision: 3,
      approved: [{ nodePath: null, constraints: [rule("new")] }],
    });
    void applyPlace(app, constraintPlace("acme-corp", "new"));
    flushSync();
    expect(all('[data-part="gone"]')).toEqual([]);
    await settle();
    expect(all('[data-part="gone"]')).toEqual([]);
    expect(marked()).toEqual(["new"]);
  });
});
