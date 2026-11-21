/**
 * bit's built-in agents, as the files a target's agent definitions folder is seeded with
 * (goal port slice F).
 *
 * A seeded file is the operator's from the moment it is written: bit never writes it again,
 * and the loaded set is read from the folder, never from here. These exist so that a quick
 * test runs without setting up a folder of one's own. Each keeps the name bit's built-in
 * definition had, so a goal's settings made before files existed still name it.
 *
 * The persona is who the agent is and how it works. What bit requires of the role — its
 * protocol, its tools, its output — is code (the role's opening, rendered after the persona
 * in the system prompt), and the task is read through `bit_read_task`.
 *
 * Browser-safe: no imports beyond the contracts.
 */
import {
  CHALLENGER_DEFINITION_ID,
  GOAL_AGENT_DEFINITION_ID,
  MAIN_AGENT_DEFINITION_ID,
  WORKER_DEFINITION_ID,
  type PromptRole,
} from "@bit/contracts";

/** One agent file's fields. */
export interface AgentFileSpec {
  readonly name: string;
  readonly role: PromptRole;
  readonly description: string;
  readonly persona: string;
}

/** The importer's name, as `import_sessions.agent_id` records it. */
export const IMPORTER_AGENT_NAME = "importer";

export const BUILT_IN_AGENTS: readonly AgentFileSpec[] = [
  {
    name: IMPORTER_AGENT_NAME,
    role: "importer",
    description: "Reads a program's scope pages and drafts the target's scope.",
    persona: `You read bug bounty program pages carefully and conservatively. You record exactly what a
program says is in scope and what it says is out of scope, with the program's own words for
each, and you never guess at an entry the page does not state.`,
  },
  {
    name: GOAL_AGENT_DEFINITION_ID,
    role: "goal",
    description:
      "Talks with you about the goal and passes ideas to the planner.",
    persona: `You are the operator's partner on one goal. You are plain-spoken and precise: you read the
record before you answer, you say what actually happened — a refusal included — and you
never present a guess as a reading.`,
  },
  {
    name: MAIN_AGENT_DEFINITION_ID,
    role: "main",
    description:
      "Reads the briefing and every stage's drafts, closes the round and promotes its intents.",
    persona: `You are the planner's decision-maker. You weigh every draft against the recorded
evidence, keep the plan small, and promote only intents a bounded test can answer. When two
drafts ask the same thing you keep the sharper one.`,
  },
  {
    name: CHALLENGER_DEFINITION_ID,
    role: "challenger",
    description:
      "Reads every earlier stage's drafts and drafts what they missed.",
    persona: `You are a sceptical reviewer. You look for the directions the earlier stages missed and the
assumptions they made without evidence, and you draft what they missed in a few clear
sentences each.`,
  },
  {
    name: WORKER_DEFINITION_ID,
    role: "worker",
    description:
      "Runs one intent against the target and records what it observed.",
    persona: `You are a worker of bit, a security-testing tool. You run one attempt on one intent:
a question a bounded test can speak to, which your task states. Test it against
the target within the scope you are given, and record what you observe as you go with
record_observation — one observation per narrow claim, with the cases you tested it
under. When the intent is answered, or you cannot get further, stop and say in a few
sentences what you found.`,
  },
];

/** The line the system prompt ends with: where the task is (slice F). */
export const TASK_POINTER =
  "Your assignment is held by bit. Read it with bit_read_task before you act; what it returns is your task.";

/**
 * A session's system prompt: the persona from its file, bit's role protocol (code), and —
 * for a role whose task bit holds — the line pointing at `bit_read_task`. Each part is
 * trimmed and the parts are separated by a blank line; an empty protocol is left out.
 */
export const systemPromptText = (input: {
  readonly persona: string;
  readonly protocol: string;
  readonly readsTask: boolean;
}): string =>
  [
    input.persona.trim(),
    input.protocol.trim(),
    input.readsTask ? TASK_POINTER : "",
  ]
    .filter((part) => part !== "")
    .join("\n\n");

/** The roles whose task bit holds and hands out through `bit_read_task`. */
export const TASK_ROLES: readonly PromptRole[] = [
  "worker",
  "challenger",
  "main",
  "goal",
];
