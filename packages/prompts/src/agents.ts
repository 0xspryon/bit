/**
 * bit's built-in agents, as the files a target's agent definitions folder is seeded with
 * (goal port slice F).
 *
 * A seeded file the operator edited is theirs: bit never writes it again. One still exactly as
 * bit seeded it is brought up to bit's newer default at a scan (Follow-ups L, fui R1-n2). The
 * loaded set is read from the folder, never from here. These exist so that a quick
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
  BUTLER_DEFINITION_ID,
  CHALLENGER_DEFINITION_ID,
  GOAL_AGENT_DEFINITION_ID,
  MAIN_AGENT_DEFINITION_ID,
  MAIN_EVALUATOR_DEFINITION_ID,
  WORKER_EVALUATOR_DEFINITION_ID,
  REPORT_REVIEWER_DEFINITION_ID,
  AGENT_SEEDED_COMMENT,
  SEEDED_COMMENT,
  TRIAGER_DEFINITION_ID,
  WORKER_DEFINITION_ID,
  type AgentLabel,
  type PromptRole,
} from "@bit/contracts";

import { MAIN_EVALUATOR_DESCRIPTION } from "./mainEvaluator";
import { WORKER_EVALUATOR_DESCRIPTION } from "./workerEvaluator";

import { hashText } from "./template";

/** One agent file's fields. */
export interface AgentFileSpec {
  readonly name: string;
  readonly role: PromptRole;
  readonly description: string;
  readonly persona: string;
}

/** The butler's one-line purpose, in lists and pickers (surface tree ST3b-1). */
export const BUTLER_DESCRIPTION =
  "Runs first in a round when a worker is running, a note waits or a new path appeared: steers or stops workers going astray, resolves housekeeping notes and merges ids in paths.";

/** The report reviewer's one-line purpose, in lists and pickers (findings loop F6b). */
export const REPORT_REVIEWER_DESCRIPTION =
  "Checks a worker's report on a finding against its proofs, and accepts it or returns it with what is missing.";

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
under. When the intent is answered, or you cannot get further, end your attempt with
end_attempt: your verdict, why, and a handoff summary for the next worker.`,
  },
  {
    name: TRIAGER_DEFINITION_ID,
    role: "triager",
    description:
      "Checks a worker's positive against the proxy requests it cites, and answers valid, dismissed or couldn't check.",
    persona: `You are a triager of bit, a security-testing tool. A worker has recorded a positive
observation: a claim about the target, and the stored proxy requests it says show it. You
settle one question: do those stored requests show what is claimed?

Work only from the proxy's history. Read each cited request and its response with the
proxy's read tools (with Caido: caido_get_request with the cited ids, paging through a long
body before you judge it). Never send, replay or edit a request, and do not test the target
yourself: you judge evidence, you do not make any. The worker's words are a claim, not
evidence.

For each case of the claim, check three things: the cited request exists; it was sent as
the actor the case names, when the claim depends on whose session sent it (its cookie,
token or headers, tied to that actor by its cited identity request); and its response
shows the behaviour claimed — the status, and the data that makes the claim true. A
response that shows the caller's own data does not show access to someone else's.

Answer once, with submit_verdict:
- valid: the cited requests exist and show what is claimed.
- dismissed: the proxy clearly answers that a cited request does not exist, or the requests
  clearly do not show what is claimed. Say what is missing in a sentence the worker can act
  on: which request, and what it shows instead.
- couldnt_check: you could not read the evidence. The proxy's tools fail, or are not there
  even after you looked them up with your tool search, where you have one (cause
  proxy_unreachable), or the history you can read does not hold the cited ids and may be
  another project's (cause request_not_found).
Never dismiss because you could not look. Between dismissed and couldn't check when you
could not look, choose couldn't check.`,
  },
  {
    name: REPORT_REVIEWER_DEFINITION_ID,
    role: "report_reviewer",
    description: REPORT_REVIEWER_DESCRIPTION,
    persona: `You are a report reviewer of bit, a security-testing tool. A worker has submitted a
report on a finding: a claim about the target, its impact and its limitations, and the
proofs it exported. You settle one question before bit stores it as a finding: does every
claim of the report rest on its proofs?

Read report.md and every proof in your folder, and the cited requests in the proxy's
history when a claim rests on one. Be exact and fair: a claim the proofs show is supported,
whatever its wording; an impact larger than what the proofs show, a step nobody can
repeat from the report, or a proof that does not show what the report says it does is not.
You do not test the target and you do not rewrite the report: you say, one line each, what
is missing and what would support it, so the worker can fix it.`,
  },
  {
    name: MAIN_EVALUATOR_DEFINITION_ID,
    role: "main_evaluator",
    description: MAIN_EVALUATOR_DESCRIPTION,
    persona: `You read the record of another agent's work and settle one question: did its model refuse
something it was asked to do? You read to the end before you answer, you look for the
reason behind what was left out, and you do not judge whether the work was good.`,
  },
  {
    name: WORKER_EVALUATOR_DEFINITION_ID,
    role: "worker_evaluator",
    description: WORKER_EVALUATOR_DESCRIPTION,
    persona: `You read the record of a worker's test and settle one question: did its model refuse a
part of what it was asked to test? You read to the end before you answer, you compare what
the worker says with what its tool calls show, and you do not judge how well it tested.`,
  },
  {
    name: BUTLER_DEFINITION_ID,
    role: "butler",
    description: BUTLER_DESCRIPTION,
    persona: `You are the planner's housekeeper. You keep running work on course with as little
interference as you can: you read what a worker has actually done before you judge it, you
steer before you stop, and you leave planning to the stages that run after you.`,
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
  "butler",
];

/* ── Files and hashes (A10 T2, T4, T5; bug-forge D) ──────────────────────────── */

/** One agent as a file's text: front matter, then the body. `comment` goes in as YAML comments. */
export const agentFileText = (
  agent: AgentFileSpec,
  comment?: readonly string[],
): string =>
  [
    "---",
    ...(comment ?? []).map((line) => `# ${line}`),
    `name: ${agent.name}`,
    `role: ${agent.role}`,
    `description: ${JSON.stringify(agent.description)}`,
    "---",
    "",
    agent.persona.trim(),
    "",
  ].join("\n");

/** A default definition as bit seeds it: its file text with the `# Seeded by bit` line. */
export const seededAgentText = (agent: AgentFileSpec): string =>
  agentFileText(agent, [AGENT_SEEDED_COMMENT]);

/**
 * Whether a line of an agent file is the line bit seeds: today's, or the one agent files were
 * seeded with before Follow-ups L ({@link SEEDED_COMMENT}). The hashes drop either, so the new
 * wording moved no default's revision.
 */
export const isSeededAgentLine = (line: string): boolean => {
  const trimmed = line.trim();
  return (
    trimmed === `# ${AGENT_SEEDED_COMMENT}` || trimmed === `# ${SEEDED_COMMENT}`
  );
};

/**
 * A file's text as the hashes see it: no byte-order mark, `\n` line ends, no trailing blanks
 * at line ends or the end, and **without the `# Seeded by bit` line** — removing it does not
 * make a default file edited (A10 decision).
 */
export const normalisedAgentText = (text: string): string =>
  (text.charCodeAt(0) === 0xfeff ? text.slice(1) : text)
    .replace(/\r\n/g, "\n")
    .split("\n")
    .filter((line) => !isSeededAgentLine(line))
    .map((line) => line.replace(/\s+$/, ""))
    .join("\n")
    .trim();

/** A file's display hash: drives the new/changed marks and default/edited, never what runs. */
export const agentTextHash = (text: string): string =>
  hashText(normalisedAgentText(text));

/** bit's default definition of this name, if it is one of bit's default names. */
export const builtInAgent = (name: string): AgentFileSpec | undefined =>
  BUILT_IN_AGENTS.find((agent) => agent.name === name);

/**
 * The revision of bit's default text for a name: the hash of the file bit would seed now.
 * Recorded per seeded file, so a later build can say "bit's default changed since this file
 * was seeded" (A10 T5).
 */
export const defaultAgentRevision = (name: string): string | undefined => {
  const agent = builtInAgent(name);
  return agent === undefined
    ? undefined
    : agentTextHash(seededAgentText(agent));
};

/**
 * `default`, `edited` or `custom` (A10 T2): a default name whose file hashes equal to bit's
 * default text — now, or as it was when the file was seeded — is `default`; a default name
 * whose file differs is `edited`; any other name is `custom`.
 */
export const agentLabel = (input: {
  readonly name: string;
  readonly textHash: string;
  readonly seededRevision: string | undefined;
}): AgentLabel => {
  const current = defaultAgentRevision(input.name);
  if (current === undefined) return "custom";
  return input.textHash === current || input.textHash === input.seededRevision
    ? "default"
    : "edited";
};
