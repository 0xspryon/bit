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
  WORKER_PULLED_READS_HEADING,
  agentPreview,
  goalProtocolText,
  roleProtocolText,
  roleSystemPrompt,
  workerPulledReads,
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
      TASK_POINTER,
    ];
    expect(`${order(text, pieces)} ${String(ascending(text, pieces))}`).toMatch(
      / true$/,
    );
    expect(text.endsWith(TASK_POINTER)).toBe(true);
  });

  test("a worker that pulls its observations: the reads it makes first sit after the task protocol and before what its observations link; pushed, the default, adds nothing (surface tree ST2)", () => {
    const pushed = roleSystemPrompt(BODY, {
      role: "worker",
      facts: { given: [], below: 0 },
    });
    expect(pushed).not.toContain(WORKER_PULLED_READS_HEADING);
    const nodes = [
      "GET shop.test:8080/api/orders/{id}",
      "shop.test:8080/api/cart",
    ];
    const pulled = roleSystemPrompt(BODY, {
      role: "worker",
      facts: { given: [], below: 0 },
      pulledNodes: nodes,
    });
    const pieces = [
      BODY,
      TASK_PROTOCOL,
      workerPulledReads(nodes),
      WORKER_ASSET_LINKS_PROTOCOL,
      TASK_POINTER,
    ];
    expect(
      `${order(pulled, pieces)} ${String(ascending(pulled, pieces))}`,
    ).toMatch(/ true$/);
    // Everything else is the pushed prompt, untouched.
    expect(pulled.replace(`${workerPulledReads(nodes)}\n\n`, "")).toBe(pushed);
    const block = workerPulledReads(nodes);
    expect(block).toStartWith(WORKER_PULLED_READS_HEADING);
    for (const needle of [
      "Your intent is about these nodes:",
      "- GET shop.test:8080/api/orders/{id}\n- shop.test:8080/api/cart",
      "call read_node_observations(path)",
      "then read_ancestor_observations(path)",
      "do it right after\nbit_read_task and before the first step your task names",
      "Keep the cursor each read returns",
      "read the same paths again with since set to that cursor",
      "read the nodes again, without since, before you go on",
      "read_observation(observation_id) gives one in full",
    ])
      expect(block).toContain(needle);
    expect(workerPulledReads([nodes[0] ?? ""])).toContain(
      "Your intent is about this node:",
    );
    // An intent made while the tree was empty names none: said with why, and with what
    // changes it — the first record gives it the target's host (ST2 review 1, M1).
    const none = workerPulledReads([]);
    expect(none).toStartWith(WORKER_PULLED_READS_HEADING);
    for (const needle of [
      "Nothing is recorded of this target yet, so that tree has no node,\nyour intent names none and there is nothing to read first.",
      "the\ntarget's host becomes a node, and your intent names it from then on.",
      "read_intent(your intent id) lists it under nodes.",
      "read_node_observations(path) with each path it lists",
    ])
      expect(none).toContain(needle);
    // Nothing in it reads as a node to read now.
    expect(none).not.toContain("Your intent is about");
  });

  test("a planner stage: the body, the stage's opening, the task protocol, the pointer", () => {
    for (const role of ["main", "challenger"] as const) {
      const text = roleSystemPrompt(BODY, { role, opening: "STAGE OPENING." });
      expect(text).toBe(
        [BODY, "STAGE OPENING.", TASK_PROTOCOL.trim(), TASK_POINTER].join(
          "\n\n",
        ),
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
    for (const role of ["main", "challenger"] as const)
      expect(
        agentPreview(role, BODY).systemPrompt.roleRules.endsWith(
          TASK_PROTOCOL.trim(),
        ),
      ).toBe(true);
  });
});
