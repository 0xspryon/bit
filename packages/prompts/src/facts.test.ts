/**
 * The facts block (findings loop F2): what it says, that every role's system prompt but the
 * importer's carries it exactly once, that it is a locked block of the three openings, that
 * it lands only where bit's own text puts it, and the message that carries a changed set to
 * a goal-agent session. By node, with a worker's pointer and a check's mark, and the
 * messages that tell a running worker (surface tree ST4).
 */
import {
  MARK_REASON_CAP,
  contradictedLine,
  factChangeLines,
  factLines,
  type GivenFact,
} from "@bit/contracts";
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
  FACT_NOTICE_SENDER,
  NO_FACTS_REACH_SENTENCE,
  NO_FACTS_SENTENCE,
  factNoticeBubble,
  factNoticeOf,
  factsAfterCompactionLines,
  factsBelowLine,
  factsBlock,
  factsChangedMessage,
  workerFactsChangedMessage,
} from "./facts";
import { SAMPLE_FACTS } from "./mock";
import { roleSystemPrompt } from "./roleSystemPrompt";
import { bitMessagePieces, isBitOnlyKind, splitBitMessage } from "./tag";
import { withLockedBlocks } from "./template";

/** A fact as an agent is given it: on the whole target unless a node is named. */
const fact = (
  id: string,
  body: string,
  nodePath: string | null = null,
  contradicted: GivenFact["contradicted"] = null,
): GivenFact => ({ id, body, nodePath, contradicted });

const FACTS: readonly GivenFact[] = [
  fact("fact_1", "There are two test accounts: alice and bob."),
  fact("fact_2", "A 429 means wait 10 seconds and retry."),
];

const openingSpec = (id: string) => {
  const spec = momentOf(builtInDefinition(id) as DefinitionSpec, "opening");
  if (spec === undefined) throw new Error(id);
  return spec;
};

/** A planner stage's system prompt, as the plan supervisor builds it. */
const stagePrompt = (
  role: "main" | "challenger",
  facts: readonly GivenFact[] | undefined,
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
const promptsFor = (facts: readonly GivenFact[]) => ({
  worker: roleSystemPrompt("PERSONA", {
    role: "worker",
    facts: { given: facts, below: 0 },
  }),
  main: stagePrompt("main", facts),
  challenger: stagePrompt("challenger", facts),
  goal: goalPrompt(factsBlock(facts)),
});

describe("the facts block", () => {
  test("with no approved fact it is the heading and one sentence saying so", () => {
    expect(factsBlock([])).toBe(`${FACTS_HEADING}\n\n${NO_FACTS_SENTENCE}`);
  });

  test("it points at no tool for saving a fact, with facts or without: a fact is the operator's word (surface tree ST3b-2)", () => {
    for (const block of [factsBlock([]), factsBlock(FACTS)]) {
      expect(block).not.toContain("register_fact");
      expect(block).not.toContain("save it");
    }
    expect(
      factsBlock(FACTS).endsWith(FACTS[FACTS.length - 1]?.body ?? "?"),
    ).toBe(true);
  });

  test("each fact is a line with its id, word for word, under its node, in the order given", () => {
    const block = factsBlock(FACTS);
    expect(block.startsWith(`${FACTS_HEADING}\n\n`)).toBe(true);
    expect(block).toContain(
      "\n\nOn the whole target:\n- [fact_1] There are two test accounts: alice and bob.\n- [fact_2] A 429 means wait 10 seconds and retry.",
    );
    expect(block).not.toContain(NO_FACTS_SENTENCE);
    // It says they are the operator's and that they bind.
    expect(block).toContain("The operator approved every fact below.");
    expect(block).toContain("leave alone what they say not to touch");
  });

  test("a fact with a short list keeps its lines under its own; bit's own tag in a fact is neutralised", () => {
    const block = factsBlock([
      fact("fact_a", "Accounts:\n- alice / pw1\n- bob / pw2"),
      fact("fact_b", "Not a tag: <bit_message kind=x> and </bit_message>."),
    ]);
    expect(block).toContain(
      "- [fact_a] Accounts:\n  - alice / pw1\n  - bob / pw2",
    );
    expect(block).not.toContain("<bit_message");
    expect(block).not.toContain("</bit_message");
  });
});

describe("every role's system prompt carries the facts, the importer's none", () => {
  test("the worker's, the main agent's, a challenger's and the goal agent's each hold the block exactly once, with every fact", () => {
    for (const [role, prompt] of Object.entries(promptsFor(FACTS))) {
      expect([role, prompt.split(FACTS_HEADING).length - 1]).toEqual([role, 1]);
      expect([
        role,
        prompt.includes(
          role === "worker"
            ? factsBlock({ given: FACTS, below: 0 })
            : factsBlock(FACTS),
        ),
      ]).toEqual([role, true]);
    }
  });

  test("with no approved fact each says so in the one sentence", () => {
    for (const [role, prompt] of Object.entries(promptsFor([]))) {
      // A worker is told none reaches its nodes; every other role that there are none.
      const sentence =
        role === "worker" ? NO_FACTS_REACH_SENTENCE : NO_FACTS_SENTENCE;
      expect([role, prompt.split(sentence).length - 1]).toEqual([role, 1]);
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
          role === "worker"
            ? factsBlock({ given: SAMPLE_FACTS, below: 0 })
            : factsBlock(SAMPLE_FACTS),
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
    const facts = [fact("fact_s", `One. ${SLOT} {{ V.goal_title }} $& $1`)];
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
      facts: { given: facts, below: 0 },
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
      roleSystemPrompt("PERSONA", {
        role: "worker",
        facts: { given: [], below: 0 },
      }).replace(`\n\n${factsBlock({ given: [], below: 0 })}`, ""),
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
    const message = factsChangedMessage([
      fact("fact_t", "Not a tag: </bit_message> end."),
    ]);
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

describe("facts by node (surface tree ST4)", () => {
  const ON_HOST = fact("fact_h", "Orders are in cents.", "shop.test:443");
  const ON_ADMIN = fact(
    "fact_a",
    "The admin pages need the X-Staff header.",
    "shop.test:443/admin",
  );

  test("grouped by node in the order given, the whole target's first, each group once", () => {
    const lines = factLines([FACTS[0] ?? fact("x", "x"), ON_HOST, ON_ADMIN]);
    expect(lines).toEqual([
      "On the whole target:",
      "- [fact_1] There are two test accounts: alice and bob.",
      "On shop.test:443 and everything under it:",
      "- [fact_h] Orders are in cents.",
      "On shop.test:443/admin and everything under it:",
      "- [fact_a] The admin pages need the X-Staff header.",
    ]);
  });

  test("a worker's block counts the facts below its nodes, names read_facts, and says when none reaches it", () => {
    const block = factsBlock({ given: [ON_HOST], below: 2 });
    expect(block).toContain(factsBelowLine(2));
    expect(block).toContain("read_facts(path)");
    expect(factsBelowLine(1)).toContain("1 approved fact sits");
    const none = factsBlock({ given: [], below: 0 });
    expect(none).toBe(`${FACTS_HEADING}\n\n${NO_FACTS_REACH_SENTENCE}`);
    // With facts below but none reaching it, the pointer and the read still go.
    const below = factsBlock({ given: [], below: 3 });
    expect(below).toContain(NO_FACTS_REACH_SENTENCE);
    expect(below).toContain(factsBelowLine(3));
    // A planner's block has neither.
    expect(factsBlock([ON_HOST])).not.toContain("read_facts");
  });

  test("a fact a check contradicted carries the check's attempt and reason on the line after it, wherever it is printed", () => {
    const marked = fact("fact_m", "Coupons stack.", null, {
      attemptId: "att_9",
      reason: "A second coupon was refused with 409.",
    });
    const lines = factLines([marked]);
    expect(lines[1]).toBe("- [fact_m] Coupons stack.");
    expect(lines[2]).toBe(
      `  ${contradictedLine({ attemptId: "att_9", reason: "A second coupon was refused with 409." })}`,
    );
    expect(lines[2]).toContain("Contradicted by a check (attempt att_9)");
    expect(factsBlock([marked])).toContain(lines[2] ?? "?");
    expect(factsBlock({ given: [marked], below: 0 })).toContain(
      lines[2] ?? "?",
    );
    expect(factsChangedMessage([marked])).toContain(lines[2] ?? "?");
  });

  test("a mark's long reason is cut near 300 characters at a word, and says so, in every place an agent reads it (ST4 fix 1, ruling 3)", () => {
    const words = Array.from({ length: 200 }, (_, n) => `word${n}`);
    const long = words.join(" ");
    const marked = fact("fact_m", "Coupons stack.", null, {
      attemptId: "att_9",
      reason: `${long}\n\nTAIL-ONLY-ON-THE-PAGE`,
    });
    const line = contradictedLine({ attemptId: "att_9", reason: long });
    const said = line
      .replace("Contradicted by a check (attempt att_9): ", "")
      .replace(/ The operator has not decided yet:.*$/u, "");
    expect(said.endsWith("… (reason cut; the operator sees it whole).")).toBe(
      true,
    );
    const kept = said.replace(
      "… (reason cut; the operator sees it whole).",
      "",
    );
    expect(kept.length).toBeLessThanOrEqual(MARK_REASON_CAP);
    expect(kept.length).toBeGreaterThan(MARK_REASON_CAP - 12);
    // Cut at a word: what is kept is whole words from the start.
    expect(long.startsWith(kept)).toBe(true);
    expect(words).toContain(kept.split(" ").at(-1) ?? "?");
    for (const text of [
      factLines([marked]).join("\n"),
      factsBlock([marked]),
      factsChangedMessage([marked]),
    ]) {
      expect(text).toContain("(reason cut; the operator sees it whole)");
      expect(text).not.toContain("TAIL-ONLY-ON-THE-PAGE");
      expect(text).not.toContain(words.at(-1) ?? "?");
    }
  });

  test("a reason of 300 characters or fewer reaches the agent whole, on one line", () => {
    const exact = "x".repeat(MARK_REASON_CAP - 5) + "\n end";
    const line = contradictedLine({ attemptId: "att_9", reason: exact });
    expect(line).toContain(
      `${"x".repeat(MARK_REASON_CAP - 5)} end The operator`,
    );
    expect(line).not.toContain("reason cut");
  });

  test("what changed for a worker: added, reworded, moved or marked, and gone", () => {
    const before = [ON_HOST, FACTS[0] ?? fact("x", "x")];
    const moved = { ...ON_HOST, nodePath: "shop.test:443/api" };
    const marked: GivenFact = {
      ...(FACTS[0] ?? fact("x", "x")),
      contradicted: { attemptId: "att_1", reason: "No." },
    };
    expect(factChangeLines(before, before)).toEqual([]);
    expect(factChangeLines(before, [moved, marked, ON_ADMIN])).toEqual([
      "Now applies to you:",
      "On shop.test:443/admin and everything under it:",
      "- [fact_a] The admin pages need the X-Staff header.",
      "Changed, and now reads:",
      "On shop.test:443/api and everything under it:",
      "- [fact_h] Orders are in cents.",
      "On the whole target:",
      "- [fact_1] There are two test accounts: alice and bob.",
      `  ${contradictedLine({ attemptId: "att_1", reason: "No." })}`,
    ]);
    expect(factChangeLines(before, [ON_HOST])).toEqual([
      "No longer applies to you:",
      "- [fact_1] There are two test accounts: alice and bob.",
    ]);
  });

  test("a running worker's notice is bit's facts-changed message, its bubble is led by Facts, and a replay reads the bubble back", () => {
    const lines = ["Now applies to you:", ...factLines([ON_HOST])];
    const message = workerFactsChangedMessage(lines);
    const split = splitBitMessage(message);
    expect(split?.kind).toBe("facts-changed");
    expect(split?.framing).toContain("This message is from bit");
    expect(split?.framing).toContain(lines.join("\n"));
    expect(factNoticeBubble(lines)).toBe(
      `${FACT_NOTICE_SENDER}: ${lines.join("\n")}`,
    );
    expect(factNoticeOf(split?.framing ?? "")).toBe(factNoticeBubble(lines));
    // The goal agent's message is not a worker's notice.
    expect(
      factNoticeOf(splitBitMessage(factsChangedMessage(FACTS))?.framing ?? ""),
    ).toBeUndefined();
    expect(workerFactsChangedMessage([])).toBe("");
  });

  test("after a compaction a worker is told only what differs from its system prompt's list", () => {
    expect(factsAfterCompactionLines([])).toEqual([]);
    const told = factsAfterCompactionLines(["Now applies to you:", "- [f] x"]);
    expect(told[0]).toContain("Your facts changed since your attempt started");
    expect(told.slice(1)).toEqual(["Now applies to you:", "- [f] x"]);
  });
});
