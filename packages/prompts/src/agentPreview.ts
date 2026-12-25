/**
 * What bit sends an agent, in three parts (A10 T5/T6, bug-forge D), rendered against built-in
 * mock data for Target settings' read-only view of a definition.
 *
 * 1. **The system prompt**: the file's body verbatim, then the role's rules from bit, then the
 *    `bit_read_task` pointer — appended to the harness's own system prompt.
 * 2. **The opening message**: a short trigger from bit.
 * 3. **The task**, read with `bit_read_task`: the round's or the attempt's work, filled by bit.
 *    The server's briefing ceiling applies to it alone.
 *
 * Every part is built with the **same** builders the server sends with (`roleSystemPrompt`
 * and `roleProtocolText` for part 1 — the very functions the server's sessions open with —
 * `stageMessage`, `workerBriefText`, the task bodies of `task.ts`), from mock inputs only, so
 * the preview cannot drift from what is sent. It never reads a goal.
 *
 * Browser-safe: no imports beyond the contracts.
 */
import type { PromptRole } from "@bit/contracts";

import { TASK_POINTER } from "./agents";
import {
  STAGE_MESSAGE_KIND,
  goalTaskReadyMessage,
  importerOpeningMessage,
  stageMessage,
  workerBriefText,
} from "./catalogue";
import { factsBlock } from "./facts";
import { GOAL_OPENING } from "./goalAgent";
import { IMPORTER_OPENING } from "./importer";
import {
  SAMPLE_BRIEFING,
  SAMPLE_BUTLER_INBOX,
  SAMPLE_DRAFTS,
  SAMPLE_FACTS,
  SAMPLE_GOAL,
  SAMPLE_GOAL_ID,
  SAMPLE_SCOPE_BLOCK,
  SAMPLE_WORKER_SCOPE_BLOCK,
  SAMPLE_TARGET,
} from "./mock";
import {
  BUTLER_OPENING,
  CHALLENGER_OPENING,
  CHALLENGER_STAGE_BRIEF,
  MAIN_OPENING,
  ROUND_BRIEF,
} from "./round";
import {
  roleProtocolText,
  roleSystemPrompt,
  type RoleProtocolInput,
} from "./roleSystemPrompt";
import {
  goalTaskBody,
  butlerTaskBody,
  intentShortLine,
  plannerTaskBody,
  rankIntents,
  readTaskText,
  taskOpenQuestion,
  taskReadyMessage,
  workerTaskBody,
  type TaskGoal,
  type TaskIntent,
} from "./task";
import { WORKER_BRIEF } from "./worker";

/** One labelled sample value the side panel lists. */
export interface PreviewSample {
  readonly label: string;
  readonly value: string;
}

/** The three parts, and the mock data they were rendered against. */
export interface AgentPreview {
  /** What the samples are, in one line: "Sample round 4 · stage 3 of 4". */
  readonly scenario: string;
  readonly systemPrompt: {
    /** The file's body, verbatim. */
    readonly body: string;
    /** What bit adds for the role, rendered. */
    readonly roleRules: string;
    /** The `bit_read_task` line, or "" for a role whose task bit does not hold. */
    readonly pointer: string;
    /** The whole part as sent. */
    readonly text: string;
  };
  /** Part 2, as sent. */
  readonly opening: string;
  /** Part 3, as `bit_read_task` returns it; `null` for the importer, which reads no task. */
  readonly task: {
    readonly text: string;
    /** The briefing inside it, for the reader. */
    readonly briefing: string;
  } | null;
  readonly samples: readonly PreviewSample[];
}

const SAMPLE_INTENTS: readonly TaskIntent[] = [
  {
    id: "int-7",
    question: "Is SAVE10 accepted on a second order by the same buyer?",
    status: "completed_negative",
    anchored_to: ["obs_000009_att-2"],
  },
  {
    id: "int-8",
    question: "Do two concurrent redeem requests both succeed?",
    status: "open",
    anchored_to: ["obs_000012_att-3"],
  },
];

const SAMPLE_TASK_GOAL: TaskGoal = {
  id: SAMPLE_GOAL_ID,
  objective: SAMPLE_GOAL,
  status: "running",
};

const SAMPLE_ROUND = {
  goalId: SAMPLE_GOAL_ID,
  budget: 5,
  briefing: SAMPLE_BRIEFING,
  scopeBlock: SAMPLE_SCOPE_BLOCK,
  facts: SAMPLE_FACTS,
};

/** Part 1 for `body` under `input`: the server's own builder, split for the view. */
const systemPromptOf = (body: string, input: RoleProtocolInput) => ({
  body: body.trim(),
  roleRules: roleProtocolText(input),
  pointer: input.role === "importer" ? "" : TASK_POINTER,
  text: roleSystemPrompt(body, input),
});

/** What bit sends an agent of `role` whose file body is `body`, against mock data. */
export const agentPreview = (role: PromptRole, body: string): AgentPreview => {
  const goalSamples: PreviewSample[] = [
    { label: "Target", value: SAMPLE_TARGET },
    { label: "Goal", value: SAMPLE_GOAL },
  ];
  if (role === "butler") {
    // Stage 0 of a round (surface tree ST3b-1): its opening, and its inbox as its task.
    const message = stageMessage(
      { opening: BUTLER_OPENING, brief: ROUND_BRIEF },
      {
        role,
        first: true,
        round: { ...SAMPLE_ROUND, briefing: SAMPLE_BUTLER_INBOX },
        drafts: "",
      },
    );
    const briefing = message.brief ?? "";
    return {
      scenario:
        "Sample round 4 · the butler, before the challengers and the main agent",
      systemPrompt: systemPromptOf(body, {
        role,
        opening: message.opening ?? "",
      }),
      opening: taskReadyMessage(STAGE_MESSAGE_KIND[role]),
      task: {
        text: readTaskText(
          1,
          butlerTaskBody({
            goal: SAMPLE_TASK_GOAL,
            roundId: "rnd_sample4",
            stage: 0,
            briefing,
          }),
        ),
        briefing,
      },
      samples: [
        ...goalSamples,
        { label: "Round", value: "4 · the butler's stage" },
        { label: "Running now", value: "att-4 on int-8" },
        { label: "Notes waiting", value: "2" },
      ],
    };
  }
  if (role === "main" || role === "challenger") {
    const challenger = role === "challenger";
    const stage = challenger ? 2 : 1;
    const message = stageMessage(
      challenger
        ? { opening: CHALLENGER_OPENING, brief: CHALLENGER_STAGE_BRIEF }
        : { opening: MAIN_OPENING, brief: ROUND_BRIEF },
      {
        role,
        first: !challenger,
        round: SAMPLE_ROUND,
        challenger: challenger
          ? {
              stage,
              challengerBrief:
                "Look for limits the earlier stages did not test.",
            }
          : undefined,
        drafts: challenger ? SAMPLE_DRAFTS : "",
      },
    );
    const briefing = message.brief ?? "";
    return {
      scenario: challenger
        ? `Sample round 4 · stage ${String(stage)} of ${String(stage + 1)}`
        : "Sample round 4 · the main agent, alone in its chain",
      systemPrompt: systemPromptOf(body, {
        role,
        opening: message.opening ?? "",
      }),
      opening: taskReadyMessage(
        challenger ? "planner-challenger" : "planner-round",
      ),
      task: {
        text: readTaskText(
          1,
          plannerTaskBody({
            role,
            goal: SAMPLE_TASK_GOAL,
            roundId: "rnd_sample4",
            stage,
            briefing,
          }),
        ),
        briefing,
      },
      samples: [
        ...goalSamples,
        { label: "Round", value: `4 · stage ${String(stage)}` },
        ...(challenger
          ? [
              {
                label: "Chain row brief",
                value: "Look for limits the earlier stages did not test.",
              },
              {
                label: "Earlier stages",
                value: "Stage 1 · 1 draft, 1 suggestion",
              },
            ]
          : []),
      ],
    };
  }
  if (role === "worker") {
    const question = SAMPLE_INTENTS[1]?.question ?? "";
    const briefing = workerBriefText(WORKER_BRIEF, {
      question,
      scopeBlock: SAMPLE_WORKER_SCOPE_BLOCK,
    });
    return {
      scenario: "Sample attempt · a worker claims int-8",
      systemPrompt: systemPromptOf(body, {
        role: "worker",
        facts: { given: SAMPLE_FACTS, below: 0 },
      }),
      opening: taskReadyMessage("worker-attempt"),
      task: {
        text: readTaskText(
          1,
          workerTaskBody({
            goal: SAMPLE_TASK_GOAL,
            // As the server builds it: the open question it was declared for (ST5 F2).
            intent:
              SAMPLE_INTENTS[1] === undefined
                ? null
                : {
                    ...SAMPLE_INTENTS[1],
                    open_question: taskOpenQuestion(
                      "obs_000012_att-3#u0",
                      "Two redeem requests sent at the same moment were not tried.",
                    ),
                  },
            briefing,
            neighbours: SAMPLE_INTENTS.slice(0, 1).map((intent) =>
              intentShortLine(intent),
            ),
          }),
        ),
        briefing,
      },
      samples: [
        ...goalSamples,
        { label: "Intent", value: `int-8 · ${question}` },
      ],
    };
  }
  if (role === "goal") {
    const task = goalTaskBody({
      targetName: SAMPLE_TARGET,
      goal: SAMPLE_TASK_GOAL,
      intents: rankIntents(SAMPLE_INTENTS).map((intent) =>
        intentShortLine(intent),
      ),
    });
    return {
      scenario: "Sample goal chat · a new session",
      systemPrompt: systemPromptOf(body, {
        role: "goal",
        opening: GOAL_OPENING,
        goal: {
          goalId: SAMPLE_GOAL_ID,
          targetName: SAMPLE_TARGET,
          objective: SAMPLE_GOAL,
          factsBlock: factsBlock(SAMPLE_FACTS),
        },
      }),
      opening: goalTaskReadyMessage(),
      task: { text: readTaskText(1, task), briefing: task.briefing },
      samples: goalSamples,
    };
  }
  // The importer: no task bit holds — its pages come in its opening message.
  const links = [
    "https://bounty.bit-demo.test/scope",
    "https://bounty.bit-demo.test/policy",
  ];
  return {
    scenario: "Sample import · two program pages",
    systemPrompt: systemPromptOf(body, { role: "importer" }),
    opening: importerOpeningMessage(IMPORTER_OPENING, {
      targetName: SAMPLE_TARGET,
      links,
    }),
    task: null,
    samples: [
      { label: "Target", value: SAMPLE_TARGET },
      { label: "Pages", value: links.join("\n") },
    ],
  };
};
