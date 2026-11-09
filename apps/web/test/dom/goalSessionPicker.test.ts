/**
 * Goal-loop slice 6b: the goal's session picker marks a session that runs with full
 * permissions, and only that one. Strings and booleans only, never `toEqual` on a node.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { flushSync, mount, unmount } from "svelte";

import type { GoalSessionView } from "@bit/contracts";

import type { App } from "../../src/lib/app.svelte";
import GoalSessionPicker from "../../src/lib/components/GoalSessionPicker.svelte";

let cleanups: (() => void)[] = [];
afterEach(() => {
  for (const each of cleanups) each();
  cleanups = [];
});

const session = (over: Partial<GoalSessionView>): GoalSessionView => ({
  goalSessionId: "goal_1",
  goalId: "goal_1",
  title: null,
  state: "idle",
  live: false,
  harnessSessionId: "ses_1",
  harnessInstanceId: "claude-code",
  model: "anthropic/claude-haiku-4-5",
  openedAt: 100,
  lastActiveAt: 150,
  endedAt: null,
  pendingCritical: 0,
  fullPermissions: false,
  ...over,
});

const picker = (sessions: GoalSessionView[]) => {
  // Only what the picker reads; it is never asked to load or end anything here.
  const app = {
    openGoalId: "goal_1",
    goalSessionsGoalId: "goal_1",
    goalSessions: sessions,
    goalChatSessionView: sessions[0],
    goalChatSession: sessions[0]?.goalSessionId ?? "",
    goalNewSession: false,
    goalSessionsDetail: "",
    goalSessionEnding: "",
    goalSessionEndDetail: "",
    loadGoalSessions: () => Promise.resolve(),
  } as unknown as App;
  const target = document.body.appendChild(document.createElement("div"));
  const component = mount(GoalSessionPicker, { target, props: { app } });
  cleanups.push(() => {
    void unmount(component);
    target.remove();
  });
  flushSync();
  (target.querySelector("button.picker") as HTMLButtonElement).click();
  flushSync();
  return target;
};

describe("the goal's session picker (slice 6b)", () => {
  test("a session with full permissions is marked in its row, with what that means on hover; one without is not", () => {
    const target = picker([
      session({ goalSessionId: "gas_2", fullPermissions: true }),
      session({ goalSessionId: "goal_1", fullPermissions: false }),
    ]);
    const rows = [...target.querySelectorAll("li.entry")].map((row) =>
      (row.textContent ?? "").replace(/\s+/g, " "),
    );
    expect(rows).toHaveLength(2);
    expect(rows[0]).toContain("Full permissions");
    expect(rows[1]).not.toContain("Full permissions");
    expect(
      target.querySelector(".full-permissions")?.getAttribute("title"),
    ).toContain("runs any tool without asking");
  });
});
