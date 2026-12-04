/**
 * A goal's **Reads from** (surface tree ST4), mounted against a real `App` over the
 * hand-written control plane: what it lists, what Link and Unlink send, a refusal's
 * sentence, and that a goal that cannot be edited offers no Link. Asserted on strings.
 */
import { afterEach, describe, expect, test } from "bun:test";

import { GoalLinkRefused, type GoalReadsView } from "@bit/contracts";

import { App } from "../../src/lib/app.svelte";
import GoalReadsFrom from "../../src/lib/components/GoalReadsFrom.svelte";
import { FakeCountdown } from "../fakeCountdown";
import { FakeServer, refused } from "../fakeServer";

import { click, mountInto, settle, type Mounted } from "./dom";

let mounted: Mounted | undefined;
afterEach(() => {
  mounted?.destroy();
  mounted = undefined;
});

const VIEW: GoalReadsView = {
  goalId: "goal_b",
  readsFrom: [
    { goalId: "goal_a", title: "Account isolation", status: "running" },
  ],
  readBy: [{ goalId: "goal_c", title: "Billing exports", status: "paused" }],
  others: [
    { goalId: "goal_d", title: "Coupons are single use", status: "running" },
  ],
};

const show = async (view: GoalReadsView, editable = true) => {
  const fake = new FakeServer();
  fake.goalReadsView = view;
  const app = new App(fake, new FakeCountdown());
  app.password = "correct-horse";
  await app.connect();
  app.openTarget("acme-corp");
  app.openGoalId = "goal_b";
  await settle();
  mounted = mountInto(GoalReadsFrom, { app, editable });
  await settle();
  return { app, fake };
};

const text = (selector = "body"): string =>
  (document.querySelector(selector)?.textContent ?? "")
    .replace(/\s+/g, " ")
    .trim();
const button = (words: string): HTMLButtonElement => {
  const found = [
    ...document.querySelectorAll<HTMLButtonElement>("button"),
  ].find(
    (each) => (each.textContent ?? "").replace(/\s+/g, " ").trim() === words,
  );
  if (found === undefined) throw new Error(`no button "${words}"`);
  return found;
};
const callsTo = (fake: FakeServer, method: string) =>
  fake.calls
    .filter((call) => call.method === method)
    .map((call) => JSON.stringify(call.args.slice(1)));
const pick = async (goalId: string) => {
  const select = document.querySelector<HTMLSelectElement>("#reads-from-pick");
  if (select === null) throw new Error("no goal picker");
  select.value = goalId;
  select.dispatchEvent(new Event("change", { bubbles: true }));
  await settle();
};

describe("Reads from", () => {
  test("it lists the goals this one reads, the goals that read it, and offers the others", async () => {
    const { fake } = await show(VIEW);
    expect(callsTo(fake, "goalReads")).toEqual(['["acme-corp","goal_b"]']);
    expect(text("#reads-from-title")).toBe("Reads from");
    expect(text(".sub")).toContain(
      "One-way: those goals do not read this one's.",
    );
    expect(text(".list")).toContain("Account isolation");
    expect(text(".read-by")).toBe("Read by: Billing exports");
    expect(
      [...document.querySelectorAll("#reads-from-pick option")].map(
        (each) => each.textContent?.trim() ?? "",
      ),
    ).toEqual(["Pick a goal of this target", "Coupons are single use"]);
    expect(document.querySelector(".list a")?.getAttribute("href")).toBe(
      "/t/acme-corp/goals/goal_a",
    );
  });

  test("Link sends the picked goal and Unlink the listed one; nothing is linked until a goal is picked", async () => {
    const { fake } = await show(VIEW);
    expect(button("Link").disabled).toBe(true);
    await pick("goal_d");
    expect(button("Link").disabled).toBe(false);
    click(button("Link"));
    await settle();
    expect(callsTo(fake, "linkGoalRead")).toEqual([
      '["acme-corp","goal_b","goal_d"]',
    ]);
    click(button("Unlink"));
    await settle();
    expect(callsTo(fake, "unlinkGoalRead")).toEqual([
      '["acme-corp","goal_b","goal_a"]',
    ]);
  });

  test("a refused link shows the server's sentence beside the list as it stands now: the page reads it again (ST4 fix 1, RV-L2)", async () => {
    const { fake } = await show(VIEW);
    fake.onLinkGoalRead = () =>
      refused(
        new GoalLinkRefused({
          reason: "duplicate",
          detail:
            "this goal already reads “Coupons are single use”. Nothing changed",
        }),
      );
    await pick("goal_d");
    // Another tab linked it first.
    fake.goalReadsView = {
      ...VIEW,
      readsFrom: [...VIEW.readsFrom, ...VIEW.others],
      others: [],
    };
    click(button("Link"));
    await settle();
    expect(text('.banner[role="status"]')).toContain(
      "this goal already reads “Coupons are single use”. Nothing changed",
    );
    expect(callsTo(fake, "goalReads")).toHaveLength(2);
    expect(text(".list")).toContain("Account isolation");
    expect(text(".list")).toContain("Coupons are single use");
  });

  test("a refused unlink of a goal another tab unlinked: the sentence names it by its title, and it is no longer listed (ST4 fix 1, RV-L2)", async () => {
    const { fake } = await show(VIEW);
    fake.onUnlinkGoalRead = () =>
      refused(
        new GoalLinkRefused({
          reason: "not_linked",
          detail:
            "this goal does not read “Account isolation”. Nothing changed",
        }),
      );
    fake.goalReadsView = {
      ...VIEW,
      readsFrom: [],
      others: [...VIEW.readsFrom, ...VIEW.others],
    };
    click(button("Unlink"));
    await settle();
    expect(text('.banner[role="status"]')).toContain(
      "this goal does not read “Account isolation”. Nothing changed",
    );
    expect(text()).toContain("It reads only its own observations.");
    expect(document.querySelector(".list")).toBeNull();
  });

  test("with nothing linked it says so; a goal that cannot be edited has no Link and no Unlink to press", async () => {
    await show({ ...VIEW, readsFrom: [], readBy: [] }, false);
    expect(text()).toContain("It reads only its own observations.");
    expect(document.querySelector("#reads-from-pick")).toBeNull();
    expect(document.querySelector(".read-by")).toBeNull();
  });
});
