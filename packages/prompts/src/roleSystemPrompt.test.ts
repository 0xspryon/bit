/**
 * A session's system prompt by role (bug-forge D fix 1, L3): the one builder the server's
 * sessions open with and Target settings' "What bit sends" renders part 1 with. Each role's
 * part 1 is pinned here — the body, the role's protocol, the `bit_read_task` pointer, in that
 * order — so dropping a piece from either side fails a test rather than drifting silently.
 */
import { describe, expect, test } from "bun:test";

import {
  GOAL_OPENING,
  TASK_POINTER,
  TASK_PROTOCOL,
  WORKER_ASSET_LINKS_PROTOCOL,
  WORKER_NOTICED_PROTOCOL,
  taskProtocol,
  agentPreview,
  goalProtocolText,
  roleProtocolText,
  roleSystemPrompt,
} from "./index";
import { SAMPLE_FACTS } from "./mock";

const BODY = "You are the file's body. Stay in scope.";

/** Where each piece sits in `text`, or -1: an order a failing assertion prints whole. */
const order = (text: string, pieces: readonly string[]): string =>
  pieces.map((piece) => String(text.indexOf(piece.trim()))).join(" < ");

const ascending = (text: string, pieces: readonly string[]): boolean => {
  const at = pieces.map((piece) => text.indexOf(piece.trim()));
  return at.every(
    (value, index) =>
      value >= 0 && (index === 0 || value > (at[index - 1] ?? -1)),
  );
};

describe("roleSystemPrompt", () => {
  test("a worker: the body, the task protocol, what its observations link, the read_task pointer", () => {
    const text = roleSystemPrompt(BODY, {
      role: "worker",
      facts: { given: [], below: 0 },
    });
    const pieces = [
      BODY,
      TASK_PROTOCOL,
      WORKER_ASSET_LINKS_PROTOCOL,
      WORKER_NOTICED_PROTOCOL,
      TASK_POINTER,
    ];
    expect(`${order(text, pieces)} ${String(ascending(text, pieces))}`).toMatch(
      / true$/,
    );
    expect(text.endsWith(TASK_POINTER)).toBe(true);
  });

  test("a worker notes what it meets on the way in its own observation, briefly, and returns to its intent (encv D4)", () => {
    const text = WORKER_NOTICED_PROTOCOL.replace(/\s+/g, " ");
    for (const needle of [
      "Your intent comes first.",
      "as far as a skill for that kind of thing calls its short look",
      "Never send a modified or forged request your own intent does not need.",
      "Put it in the observation you record for your intent",
      'add that request with relation "used"',
      '{ question, about: "cookie: session" }',
      "Return to your intent.",
      // Restored after the fun measurement (F-N4): Opus 5.5 medium missed an HttpOnly session
      // cookie its own script had stored, 0 of 2, without it.
      "Before each record_observation, look back over what the responses you got set or returned",
      "Set-Cookie headers",
      "including what a script of yours handled for you",
      // Fix 1, M2: a run that read its client's store filtered an HttpOnly cookie out.
      "Read it from the responses' own headers and bodies, not from a client's",
      "stored copy, which can filter some out.",
    ])
      expect(text).toContain(needle);
    // Said once, here: the record_observation description does not repeat it.
    expect(text.split("look back over").length).toBe(2);
    // Generic (fun, R1-n5): the skill says which skill and how many calls; nothing names a
    // tool's file format.
    for (const needle of ["decode-encoded-value", "three", "#HttpOnly", "jar"])
      expect(text).not.toContain(needle);
  });

  test("a planner stage: the body, the stage's opening, the task protocol, the pointer", () => {
    for (const [role, protocol] of [
      ["main", TASK_PROTOCOL],
      ["challenger", taskProtocol(false)],
      ["butler", taskProtocol(false)],
    ] as const) {
      const text = roleSystemPrompt(BODY, { role, opening: "STAGE OPENING." });
      expect(text).toBe(
        [BODY, "STAGE OPENING.", protocol.trim(), TASK_POINTER].join("\n\n"),
      );
    }
    // No opening: no empty paragraph.
    expect(roleProtocolText({ role: "main", opening: "" })).toBe(TASK_PROTOCOL);
  });

  test("the goal agent: the body, its goal's rendered opening, the task protocol, the pointer", () => {
    const goal = { goalId: "g-1", targetName: "shop", objective: "Coupons" };
    const text = roleSystemPrompt(BODY, {
      role: "goal",
      opening: GOAL_OPENING,
      goal,
    });
    const pieces = [
      BODY,
      goalProtocolText(GOAL_OPENING, goal),
      TASK_PROTOCOL,
      TASK_POINTER,
    ];
    expect(`${order(text, pieces)} ${String(ascending(text, pieces))}`).toMatch(
      / true$/,
    );
  });

  test("only a role with full access on every harness is told its own shell and file tools are never held back (Follow-ups H review 1, R1-L2)", () => {
    const told = (text: string) => text.includes("shell and file tools");
    expect(
      told(roleProtocolText({ role: "worker", facts: null })) &&
        told(roleProtocolText({ role: "main", opening: "" })) &&
        told(
          roleProtocolText({
            role: "goal",
            opening: GOAL_OPENING,
            goal: { goalId: "g-1", targetName: "shop", objective: "Coupons" },
          }),
        ),
    ).toBe(true);
    for (const role of ["challenger", "butler"] as const) {
      const text = roleProtocolText({ role, opening: "" });
      expect(text).toContain("its reading tools are never held back");
      expect(/shell|file tools/u.test(text) ? text : "").toBe("");
    }
  });

  test("the importer: the body alone — no protocol, and no pointer, since bit holds no task for it", () => {
    expect(roleSystemPrompt(`  ${BODY}  `, { role: "importer" })).toBe(BODY);
  });
});

describe("the preview's part 1 is the server's", () => {
  test("for every role, What bit sends' system prompt is roleSystemPrompt over the preview's own inputs, and its role rules are roleProtocolText's", () => {
    for (const role of [
      "worker",
      "main",
      "challenger",
      "goal",
      "importer",
    ] as const) {
      const part = agentPreview(role, BODY).systemPrompt;
      expect(part.body).toBe(BODY);
      // The whole part is the three pieces as the server joins them.
      expect(part.text).toBe(
        [part.body, part.roleRules, part.pointer]
          .filter((each) => each !== "")
          .join("\n\n"),
      );
      expect(part.pointer).toBe(role === "importer" ? "" : TASK_POINTER);
    }
    expect(agentPreview("worker", BODY).systemPrompt.text).toBe(
      roleSystemPrompt(BODY, {
        role: "worker",
        facts: { given: SAMPLE_FACTS, below: 0 },
      }),
    );
    expect(agentPreview("worker", BODY).systemPrompt.roleRules).toContain(
      WORKER_ASSET_LINKS_PROTOCOL.trim(),
    );
    expect(agentPreview("goal", BODY).systemPrompt.roleRules).toContain(
      TASK_PROTOCOL.trim(),
    );
    for (const [role, protocol] of [
      ["main", TASK_PROTOCOL],
      ["challenger", taskProtocol(false)],
    ] as const)
      expect(
        agentPreview(role, BODY).systemPrompt.roleRules.endsWith(
          protocol.trim(),
        ),
      ).toBe(true);
  });
});
