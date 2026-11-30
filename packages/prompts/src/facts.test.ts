/**
 * The facts block (findings loop F2): what it says, that every role's system prompt but the
 * importer's carries it exactly once, that it is a locked block of the three openings, and
 * how a recorded prompt takes the current facts at each open.
 */
import { describe, expect, test } from "bun:test";

import { agentPreview } from "./agentPreview";
import {
  builtInDefinition,
  momentOf,
  stageMessage,
  type DefinitionSpec,
} from "./catalogue";
import {
  FACTS_HEADING,
  FACTS_SLOT,
  NO_FACTS_SENTENCE,
  factsBlock,
  withFacts,
} from "./facts";
import { SAMPLE_FACTS } from "./mock";
import { roleSystemPrompt } from "./roleSystemPrompt";
import { withLockedBlocks } from "./template";

const FACTS = [
  "There are two test accounts: alice and bob.",
  "A 429 means wait 10 seconds and retry.",
];

const openingSpec = (id: string) => {
  const spec = momentOf(builtInDefinition(id) as DefinitionSpec, "opening");
  if (spec === undefined) throw new Error(id);
  return spec;
};

/** A planner stage's system prompt, as the plan supervisor builds it. */
const stagePrompt = (
  role: "main" | "challenger",
  facts: readonly string[] | undefined,
): string =>
  roleSystemPrompt("PERSONA", {
    role,
    opening:
      stageMessage(
        {
          opening: openingSpec(role === "main" ? "main-agent" : "challenger")
            .builtIn,
          brief: [],
        },
        {
          role,
          first: true,
          round: { goalId: "goal-abc", budget: 3, briefing: "BRIEFING", facts },
          challenger: { stage: 1, challengerBrief: "Look at refunds." },
          drafts: "",
        },
      ).opening ?? "",
  });

const goalPrompt = (block: string | undefined): string =>
  roleSystemPrompt("PERSONA", {
    role: "goal",
    opening: openingSpec("goal-agent").builtIn,
    goal: {
      goalId: "goal-abc",
      targetName: "Acme",
      objective: "A coupon is redeemed once.",
      factsBlock: block,
    },
  });

/** Every role's system prompt for one set of facts; the importer's takes none. */
const promptsFor = (facts: readonly string[]) => ({
  worker: roleSystemPrompt("PERSONA", { role: "worker", facts }),
  main: stagePrompt("main", facts),
  challenger: stagePrompt("challenger", facts),
  goal: goalPrompt(factsBlock(facts)),
});

describe("the facts block", () => {
  test("with no approved fact it is the heading and one sentence", () => {
    expect(factsBlock([])).toBe(`${FACTS_HEADING}\n\n${NO_FACTS_SENTENCE}`);
    expect(factsBlock([]).split("\n")).toHaveLength(3);
  });

  test("each fact is a numbered paragraph, word for word, in the order given", () => {
    const block = factsBlock(FACTS);
    expect(block.startsWith(`${FACTS_HEADING}\n\n`)).toBe(true);
    expect(block).toContain(
      "\n\n1. There are two test accounts: alice and bob.\n\n2. A 429 means wait 10 seconds and retry.",
    );
    expect(block).not.toContain(NO_FACTS_SENTENCE);
    // It says they are the operator's and that they bind.
    expect(block).toContain("The operator approved every fact below.");
    expect(block).toContain("leave alone what they say not to\ntouch");
  });

  test("a fact with a short list keeps its lines under its number; bit's own tag in a fact is neutralised", () => {
    const block = factsBlock([
      "Accounts:\n- alice / pw1\n- bob / pw2",
      "Not a tag: <bit_message kind=x> and </bit_message>.",
    ]);
    expect(block).toContain("1. Accounts:\n   - alice / pw1\n   - bob / pw2");
    expect(block).not.toContain("<bit_message");
    expect(block).not.toContain("</bit_message");
  });
});

describe("every role's system prompt carries the facts, the importer's none", () => {
  test("the worker's, the main agent's, a challenger's and the goal agent's each hold the block exactly once, with every fact", () => {
    for (const [role, prompt] of Object.entries(promptsFor(FACTS))) {
      expect([role, prompt.split(FACTS_HEADING).length - 1]).toEqual([role, 1]);
      expect([role, prompt.includes(factsBlock(FACTS))]).toEqual([role, true]);
    }
  });

  test("with no approved fact each says so in the one sentence", () => {
    for (const [role, prompt] of Object.entries(promptsFor([]))) {
      expect([role, prompt.includes(factsBlock([]))]).toEqual([role, true]);
      expect([role, prompt.split(NO_FACTS_SENTENCE).length - 1]).toEqual([
        role,
        1,
      ]);
    }
    // A caller that passes none (a test, the overhead measurement) reads the same.
    expect(stagePrompt("main", undefined)).toContain(factsBlock([]));
    expect(goalPrompt(undefined)).toContain(factsBlock([]));
  });

  test("the importer's system prompt has no facts block", () => {
    const prompt = roleSystemPrompt("PERSONA", { role: "importer" });
    expect(prompt).not.toContain(FACTS_HEADING);
    expect(agentPreview("importer", "BODY").systemPrompt.text).not.toContain(
      FACTS_HEADING,
    );
  });

  test("Target settings' preview shows the block with sample facts for the four roles", () => {
    for (const role of ["worker", "main", "challenger", "goal"] as const)
      expect([
        role,
        agentPreview(role, "BODY").systemPrompt.text.includes(
          factsBlock(SAMPLE_FACTS),
        ),
      ]).toEqual([role, true]);
  });
});

describe("facts is a locked block of the three openings", () => {
  test("the main agent's, a challenger's and the goal agent's opening declare it; an opening saved before it existed gains it, once", () => {
    for (const id of ["main-agent", "challenger", "goal-agent"]) {
      const spec = openingSpec(id);
      expect([
        id,
        spec.blocks.map((item) => item.id).includes("facts"),
      ]).toEqual([id, true]);
      // An edit saved before the block existed: bit's text without it.
      const edited = spec.builtIn.filter(
        (part) => !(part.kind === "block" && part.block === "facts"),
      );
      expect(edited).toHaveLength(spec.builtIn.length - 1);
      const restored = withLockedBlocks(edited, spec, spec.builtIn);
      expect([
        id,
        restored.filter(
          (part) => part.kind === "block" && part.block === "facts",
        ).length,
      ]).toEqual([id, 1]);
      // And an operator's own text around it is kept as written.
      const own = withLockedBlocks(
        [{ kind: "text", text: "My own opening." }],
        spec,
        spec.builtIn,
      );
      expect(own.some((p) => p.kind === "block" && p.block === "facts")).toBe(
        true,
      );
      expect(own[0]).toEqual({ kind: "text", text: "My own opening." });
    }
    // The importer's opening and the worker's have no such block: the importer gets no
    // facts, and the worker's are in bit's own protocol, which nobody edits.
    for (const id of ["importer", "worker"])
      expect(openingSpec(id).blocks.map((item) => item.id)).not.toContain(
        "facts",
      );
  });
});

describe("a recorded prompt takes the current facts at each open", () => {
  test("the goal agent's prompt is recorded with a slot, and each open fills it with the set of that moment", () => {
    const recorded = goalPrompt(FACTS_SLOT);
    expect(recorded.split(FACTS_SLOT)).toHaveLength(2);
    expect(recorded).not.toContain(FACTS_HEADING);
    const first = withFacts(recorded, factsBlock(["One."]));
    const later = withFacts(recorded, factsBlock(["One.", "Two."]));
    expect(first).toBe(goalPrompt(factsBlock(["One."])));
    expect(later).toBe(goalPrompt(factsBlock(["One.", "Two."])));
    expect(first).not.toContain(FACTS_SLOT);
  });

  test("a prompt recorded before facts existed gets the block as its last section", () => {
    expect(withFacts("PERSONA\n\nRULES\n", factsBlock(["One."]))).toBe(
      `PERSONA\n\nRULES\n\n${factsBlock(["One."])}`,
    );
  });

  test("a fact that spells the slot, or a replacement pattern, is text", () => {
    const block = factsBlock([`The literal ${FACTS_SLOT} and $& and $1.`]);
    const filled = withFacts(`A\n${FACTS_SLOT}\nB`, block);
    expect(filled).toBe(`A\n${block}\nB`);
  });
});
