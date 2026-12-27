/**
 * bit's built-in templates produce what the old builders produced, apart from the tag.
 *
 * The golden files under `testdata/golden/` were written by the builders this package
 * replaced (`import/importerPrompt.ts`, `plan/goalPrompt.ts`, `plan/roundPrompt.ts`, and
 * `run/supervisor.ts`'s worker task), for the inputs in `testdata/goldenInputs.ts`, while
 * those builders still existed. Every message here is rendered from bit's built-in text for
 * the same input, the tag taken off, and compared byte for byte.
 *
 * The one deliberate difference is the worker's: the brief adds the data rule after the
 * scope. Its golden file holds today's task with that one paragraph added, and
 * `worker-today.*.txt` holds today's task unchanged, so the test can say exactly what moved.
 * The planner stages' golden files say, where they told the stage to read "the briefing and
 * the drafts below", to read its task with `bit_read_task` (goal port slice F fix 1): the
 * record reaches a stage through that tool now, not its first message. The round's golden
 * files and the challenger's also say that an intent's question and a draft point one way
 * (fuq, R1-L5). The round's golden files, and the main agent's as a chain stage, have the
 * section on the order waiting intents start in added (round intentorder). Every file with a
 * scope block has the rule on what is reached only through an in-scope asset, and the goal
 * agent's opening what to do with an operator's agreement to more (contexts2); since the
 * operator can set another option, that rule names the one that holds, and the opening tells
 * a lasting option from an agreement for one test (contexts4). `full_access` took
 * `read_only`'s place there (access1). The round's and the butler's have the section on
 * pausing the goal (savepause1).
 */
import { describe, expect, test } from "bun:test";

import {
  WORKER_DATA_RULE,
  builtInBrief,
  builtInDefinition,
  goalOpeningMessage,
  goalResumeMessage,
  importerFollowUpMessage,
  importerOpeningMessage,
  importerResumeMessage,
  withIntentKind,
  momentOf,
  roundMessage,
  splitBitMessage,
  stageMessage,
  steerMessage,
  untagged,
  workerAttemptMessage,
  type DefinitionSpec,
} from "./index";
import {
  BUTLERS,
  FINDING_THAT_REACHED,
  GOAL_OPENING,
  IMPORTER_OPENINGS,
  OPERATOR_MESSAGE,
  ROUNDS,
  STAGES,
  WORKERS,
} from "./testdata/goldenInputs";

const golden = (name: string): Promise<string> =>
  Bun.file(`${import.meta.dir}/testdata/golden/${name}.txt`).text();

const builtIn = (id: string, moment: "opening" | "followUp" | "resume") => {
  const definition = builtInDefinition(id) as DefinitionSpec;
  const spec = momentOf(definition, moment);
  if (spec === undefined) throw new Error(`${id}.${moment}`);
  return spec.builtIn;
};

describe("bit's built-in text renders what the old builders did", () => {
  for (const [name, input] of Object.entries(IMPORTER_OPENINGS)) {
    test(`the importer's opening: ${name}`, async () => {
      const sent = importerOpeningMessage(
        builtIn("importer", "opening"),
        input,
      );
      expect(splitBitMessage(sent)?.kind).toBe("importer.opening");
      expect(untagged(sent)).toBe(await golden(`importer-opening.${name}`));
    });
  }

  test("the importer's resume", async () => {
    const sent = importerResumeMessage(
      builtIn("importer", "resume"),
      OPERATOR_MESSAGE,
    );
    expect(splitBitMessage(sent)?.operatorText).toBe(OPERATOR_MESSAGE);
    expect(untagged(sent)).toBe(await golden("importer-resume"));
  });

  test("the importer's follow-up is the operator's words, bare and untagged", async () => {
    const sent = importerFollowUpMessage(
      builtIn("importer", "followUp"),
      OPERATOR_MESSAGE,
    );
    expect(sent).toBe(await golden("importer-follow-up"));
    expect(splitBitMessage(sent)).toBeUndefined();
  });

  test("the goal agent's opening and resume", async () => {
    const opening = goalOpeningMessage(
      builtIn("goal-agent", "opening"),
      GOAL_OPENING,
    );
    expect(untagged(opening)).toBe(await golden("goal-opening"));
    expect(splitBitMessage(opening)?.operatorText).toBe(GOAL_OPENING.message);
    const resume = goalResumeMessage(
      builtIn("goal-agent", "resume"),
      OPERATOR_MESSAGE,
    );
    expect(untagged(resume)).toBe(await golden("goal-resume"));
  });

  for (const [name, input] of Object.entries(ROUNDS)) {
    test(`a planner round: ${name}`, async () => {
      const sent = roundMessage(
        {
          opening: builtIn("main-agent", "opening"),
          brief: builtInBrief("planner-round")?.builtIn ?? [],
        },
        input,
      );
      expect(untagged(sent.prompt)).toBe(await golden(`round.${name}`));
      expect(sent.promptChars).toBe(sent.prompt.length);
      expect(sent.briefingChars).toBe(input.briefing.length);
      expect(splitBitMessage(sent.prompt)).toEqual({
        kind: "planner-round",
        framing: untagged(sent.prompt),
        operatorText: undefined,
      });
    });
  }

  for (const [name, input] of Object.entries(STAGES)) {
    test(`a chain stage: ${name}`, async () => {
      const sent = stageMessage(
        {
          opening: builtIn(
            input.role === "main" ? "main-agent" : "challenger",
            "opening",
          ),
          brief:
            builtInBrief(input.first ? "planner-round" : "challenger-stage")
              ?.builtIn ?? [],
        },
        input,
      );
      expect(untagged(sent.prompt)).toBe(await golden(`stage.${name}`));
      expect(splitBitMessage(sent.prompt)?.kind).toBe(
        input.role === "main" ? "planner-round" : "planner-challenger",
      );
    });
  }

  // The butler's stage (surface tree ST3b-1): written when the role arrived, so a change
  // to its opening shows here byte for byte.
  for (const [name, input] of Object.entries(BUTLERS)) {
    test(`the butler's stage: ${name}`, async () => {
      const sent = stageMessage(
        {
          opening: builtIn("butler", "opening"),
          brief: builtInBrief("planner-round")?.builtIn ?? [],
        },
        input,
      );
      expect(untagged(sent.prompt)).toBe(await golden(`butler.${name}`));
      expect(splitBitMessage(sent.prompt)?.kind).toBe("planner-butler");
      // Its opening is its system prompt's protocol, and its inbox is its task.
      expect(sent.brief).toContain("INBOX");
      expect(sent.opening).not.toContain("INBOX");
    });
  }

  test("a steer", async () => {
    expect(untagged(steerMessage("do X\nthen Y"))).toBe(await golden("steer"));
  });

  for (const [name, input] of Object.entries(WORKERS)) {
    test(`a worker's attempt brief: ${name}, today's task plus the data rule`, async () => {
      const sent = workerAttemptMessage(
        builtInBrief("worker-attempt")?.builtIn ?? [],
        input,
      );
      expect(untagged(sent)).toBe(await golden(`worker.${name}`));
      expect(untagged(sent).replace(`${WORKER_DATA_RULE}\n\n`, "")).toBe(
        await golden(`worker-today.${name}`),
      );
      // The question is still the last thing said.
      expect(untagged(sent).endsWith(input.question)).toBe(true);
    });
  }
});

/**
 * What the worker that writes a finding's report reads of its intent when the claim reached
 * something behind the endpoint (round contexts3): the claim, its markers, what it builds on,
 * what was reached and where that belongs, and how it ends.
 */
test("a finding intent whose claim reached a service behind the endpoint", async () => {
  expect(
    withIntentKind(
      "POST /api/previews fetches any address it is given, from inside the network.",
      FINDING_THAT_REACHED,
    ),
  ).toBe(await golden("finding-intent.reached"));
});

/**
 * The whole first message a worker receives (goal-loop slice 5b fix 1, L8): its definition's
 * opening, then the Worker attempt brief, in one tag — for bit's own worker and for a custom
 * one, whose opening replaces bit's and nothing else. Written when the opening arrived and
 * compared byte for byte, tag included, so any change to either part shows here.
 */
describe("a worker's first message: opening and brief", () => {
  const input = WORKERS["with-scope"] ?? { question: "?" };
  const custom = [
    {
      kind: "text" as const,
      text: "You are a race-condition worker. Send every state-changing request twice, at once,\nand compare what each one changed.",
    },
  ];
  for (const [name, opening] of [
    ["built-in", builtIn("worker", "opening")],
    ["custom", custom],
  ] as const) {
    test(`${name} worker`, async () => {
      const sent = workerAttemptMessage(
        builtInBrief("worker-attempt")?.builtIn ?? [],
        input,
        opening,
      );
      expect(sent).toBe(await golden(`worker-first.${name}`));
      expect(splitBitMessage(sent)?.kind).toBe("worker-attempt");
      // The brief follows the opening unchanged: scope, data rule, question last.
      expect(
        untagged(sent).endsWith(
          untagged(
            workerAttemptMessage(
              builtInBrief("worker-attempt")?.builtIn ?? [],
              input,
            ),
          ),
        ),
      ).toBe(true);
    });
  }
});
