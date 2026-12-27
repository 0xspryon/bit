/** Ids in an agent's text as short names with a place; what bit cannot match stays. */
import { describe, expect, test } from "bun:test";

import { pathOf } from "../src/lib/place";
import {
  namesIntents,
  plainRefs,
  textRefs,
  type RefSource,
} from "../src/lib/refText";
import { CONSTRAINT, PAUSED } from "./needsYouFixtures";

const RULE = CONSTRAINT.constraint;
const app: RefSource = {
  intents: [
    {
      ...PAUSED.intent,
      attemptList: PAUSED.intent.attemptList.map((each) => ({
        ...each,
        attemptId: "att_orders_c1ZX3W",
      })),
    },
    {
      ...PAUSED.intent,
      intentId: "int_e3f9ee048a6b05676a57d5c5ee",
      question:
        "Does a second WELCOME10 submission on the same cart leave the total at 18.00 instead of dropping again?",
      attemptList: [],
    },
  ],
  intentsGoalId: "goal_1",
  viewTargetId: "acme-corp",
  constraints: { view: undefined, targetId: "" },
};
const links = (text: string, from: RefSource = app): readonly string[] =>
  textRefs(from, text, "goal_1").flatMap((part) =>
    part.place === undefined ? [] : [`${part.text} → ${pathOf(part.place)}`],
  );

describe("ids in an agent's text", () => {
  test("an attempt, its observation and a constraint", () => {
    const text =
      "Login answers 401 (att_orders_c1ZX3W, obs_000002_att_orders_c1ZX3W), so the approved constraint con_1a2B says to pause.";
    expect(plainRefs(app, text, "goal_1")).toBe(
      "Login answers 401 (Attempt 1, observation 2), so the approved constraint says to pause.",
    );
    const [attempt, observation, constraint] = links(text);
    expect(attempt).toContain("att_orders_c1ZX3W");
    expect(observation).toBe(
      "observation 2 → /t/acme-corp/observations/obs_000002_att_orders_c1ZX3W",
    );
    expect(constraint).toContain("con_1a2B");
    expect(
      textRefs(app, text, "goal_1").find((part) => part.text === "Attempt 1")
        ?.title,
    ).toBe("Attempt 1 of “Does the limiter reset?”");
  });

  test("an intent is its question, cut to fit a sentence, with the whole of it as the title", () => {
    const text = "I promoted intent int_e3f9ee048a6b05676a57d5c5ee: a gap.";
    expect(plainRefs(app, text, "goal_1")).toBe(
      "I promoted intent “Does a second WELCOME10 submission on the same cart leave t…”: a gap.",
    );
    const part = textRefs(app, text, "goal_1").find(
      (each) => each.place !== undefined,
    );
    expect(part?.title).toContain("instead of dropping again?");
    expect(part?.place).toEqual({
      kind: "intent",
      targetId: "acme-corp",
      goalId: "goal_1",
      intentId: "int_e3f9ee048a6b05676a57d5c5ee",
    });
    expect(plainRefs(app, "int_other", "goal_1")).toBe("int_other");
    expect(namesIntents(text)).toBe(true);
  });

  test("the word in front is said once, and only when it is the right word", () => {
    expect(
      plainRefs(
        app,
        "Attempt att_orders_c1ZX3W. Constraint con_1. The attempt con_1 stopped.",
        "goal_1",
      ),
    ).toBe("Attempt 1. Constraint. The attempt constraint stopped.");
  });

  test("what bit cannot match stays as written, without a link", () => {
    const text = "attempt att_other_9 and obs_000002 and obs_000001_att_x";
    expect(plainRefs(app, text, "goal_1")).toBe(text);
    expect(links(text)).toEqual([]);
    // The intents the app has are another goal's.
    expect(plainRefs(app, "att_orders_c1ZX3W", "goal_2")).toBe(
      "att_orders_c1ZX3W",
    );
  });

  test("a constraint deleted since is plain once the target's constraints were read", () => {
    const read = (waiting: readonly (typeof RULE)[]): RefSource => ({
      ...app,
      constraints: {
        targetId: "acme-corp",
        view: {
          targetId: "acme-corp",
          revision: 1,
          waiting,
          approved: [],
          withButler: 0,
          nodePaths: [],
        },
      },
    });
    const text = `See constraint con_gone.`;
    expect(links(text, read([]))).toEqual([]);
    expect(plainRefs(read([]), text, "goal_1")).toBe(text);
    const kept = textRefs(
      read([{ ...RULE, id: "con_gone" }]),
      text,
      "goal_1",
    ).find((part) => part.place !== undefined);
    expect(kept?.title).toBe(RULE.rule);
  });
});
