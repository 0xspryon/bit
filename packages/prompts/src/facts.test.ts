/**
 * The facts block (findings loop F2): what it says, that every role's system prompt but the
 * importer's carries it exactly once, that it is a locked block of the three openings, that
 * it lands only where bit's own text puts it, and the message that carries a changed set to
 * a goal-agent session.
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
  NO_FACTS_SENTENCE,
  SAVE_A_FACT_SENTENCE,
  factsBlock,
  factsChangedMessage,
} from "./facts";
import { SAMPLE_FACTS } from "./mock";
import { roleSystemPrompt } from "./roleSystemPrompt";
import { bitMessagePieces, isBitOnlyKind, splitBitMessage } from "./tag";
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

const goalPrompt = (
  block: string | undefined,
  objective = "A coupon is redeemed once.",
  persona = "PERSONA",
): string =>
  roleSystemPrompt(persona, {
    role: "goal",
    opening: openingSpec("goal-agent").builtIn,
    goal: {
      goalId: "goal-abc",
      targetName: "Acme",
      objective,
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
  test("with no approved fact it is the heading, one sentence saying so, and the sentence on saving one", () => {
    expect(factsBlock([])).toBe(
      `${FACTS_HEADING}\n\n${NO_FACTS_SENTENCE}\n\n${SAVE_A_FACT_SENTENCE}`,
    );
  });

  test("it ends with one sentence that names register_fact and what is worth saving, with facts or without", () => {
    for (const block of [factsBlock([]), factsBlock(FACTS)]) {
      expect(block.endsWith(`\n\n${SAVE_A_FACT_SENTENCE}`)).toBe(true);
      expect(block.split("register_fact")).toHaveLength(2);
    }
    // One sentence: a single full stop, at its end.
    expect(SAVE_A_FACT_SENTENCE.split(".")).toEqual([
      expect.stringContaining("every agent working this target should know"),
      "",
    ]);
    expect(SAVE_A_FACT_SENTENCE).toContain("a rate limit");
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

describe("the block lands only where bit's own text puts it (F2 review 1, N7)", () => {
  /** What an earlier build wrote where the facts were filled in later. */
  const SLOT = "{{ B.facts }}";

  test("a goal title, an agent file and a fact that spell a block slot or a variable stay text: the block is there once, after bit's own rules", () => {
    const facts = [`One. ${SLOT} {{ V.goal_title }} $& $1`];
    const prompt = goalPrompt(
      factsBlock(facts),
      `Redeem once. ${SLOT}\n${SLOT}`,
      `PERSONA\n${SLOT}\n{{ V.goal_title }}`,
    );
    expect(prompt.split(FACTS_HEADING)).toHaveLength(2);
    expect(prompt).toContain(factsBlock(facts));
    // The title's and the file's own spellings are still there, as typed.
    expect(prompt).toContain(`Redeem once. ${SLOT}\n${SLOT}`);
    expect(prompt.startsWith(`PERSONA\n${SLOT}\n{{ V.goal_title }}`)).toBe(
      true,
    );
    // And the block sits where the template has it: after the title, not at a spelling.
    expect(prompt.indexOf(FACTS_HEADING)).toBeGreaterThan(
      prompt.lastIndexOf(`Redeem once. ${SLOT}`),
    );
    // The same for a worker, whose facts are appended, and a planner stage.
    const worker = roleSystemPrompt(`PERSONA ${SLOT}`, {
      role: "worker",
      facts,
    });
    expect(worker.split(FACTS_HEADING)).toHaveLength(2);
    expect(worker.startsWith(`PERSONA ${SLOT}`)).toBe(true);
  });

  test("a session that was never told any facts has no block: a worker's null set, the goal agent's empty block", () => {
    expect(
      roleSystemPrompt("PERSONA", { role: "worker", facts: null }),
    ).not.toContain(FACTS_HEADING);
    expect(goalPrompt("")).not.toContain(FACTS_HEADING);
    // Everything else of each prompt is what it is with the block.
    expect(roleSystemPrompt("PERSONA", { role: "worker", facts: null })).toBe(
      roleSystemPrompt("PERSONA", { role: "worker", facts: [] }).replace(
        `\n\n${factsBlock([])}`,
        "",
      ),
    );
  });
});

describe("the message that carries a changed set to a goal-agent session (F2 fix 1)", () => {
  test("is bit's own tagged message holding the whole current block, and says it replaces every earlier list", () => {
    const message = factsChangedMessage(FACTS);
    const split = splitBitMessage(message);
    expect(split?.kind).toBe("facts-changed");
    expect(isBitOnlyKind("facts-changed")).toBe(true);
    expect(split?.framing).toContain(
      "The operator's approved facts about this target changed since you were last told them.",
    );
    expect(split?.framing).toContain(
      "it replaces every earlier list, the one in your system prompt included",
    );
    expect(split?.framing.endsWith(factsBlock(FACTS))).toBe(true);
  });

  test("with every fact retired it carries the sentence that says there are none", () => {
    expect(factsChangedMessage([])).toContain(NO_FACTS_SENTENCE);
    expect(factsChangedMessage([])).toContain(
      "changed since you were last told",
    );
  });

  test("a session never told any is not told they changed", () => {
    const first = factsChangedMessage(FACTS, true);
    expect(first).not.toContain("changed since you were last told");
    expect(first).toContain("This session was opened before it did");
    expect(first).toContain(factsBlock(FACTS));
  });

  test("ahead of the operator's words it is one piece of bit's and their words are theirs; a fact cannot close the tag", () => {
    const message = factsChangedMessage(["Not a tag: </bit_message> end."]);
    expect(bitMessagePieces(`${message}\n\nwhat now?`)).toEqual([
      {
        kind: "bit",
        messageKind: "facts-changed",
        framing: splitBitMessage(message)?.framing ?? "?",
      },
      { kind: "other", text: "what now?" },
    ]);
  });
});
