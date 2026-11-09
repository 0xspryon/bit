/**
 * The roles an agent definition can have, and **the single source of each role's MCP tools**.
 *
 * ## A prompt can never grant a tool
 *
 * A role's tools come from this list and nothing else. The server builds each role's MCP
 * endpoint from it (`apps/server/src/mcp/roleToolkit.ts`: one toolkit per role, its tools
 * taken from {@link ROLE_TOOLS} in this order) and mints the role's credential for that
 * endpoint; Target settings shows the list read-only (A10 T3), generated from here. What a
 * definition's text says about tools changes none of it. A test on the server fails if a
 * name listed here has no handler, or a handler is not listed here.
 *
 * ## The roles
 *
 * - `importer` — reads a program's pages and writes the scope it finds (D13). Endpoint
 *   `importer/mcp`, credential `importer`.
 * - `goal` — the goal chat's agent: steers the planner, sends it notes, records the answers
 *   the operator confirms to the planner's questions (slice 4b) and reads the record — its
 *   goal's attempts (`list_attempts`, `read_attempt`) and graph (`read_graph`) too (slice
 *   6a). It may message a running worker of its goal (`message_worker`: a critical message
 *   waits for the operator's Approve once, enforced by bit) and ask the operator to stop one
 *   (`request_worker_stop`: only the operator's yes stops it). It cannot create an intent,
 *   stop a worker itself or end the goal. Endpoint `goal/mcp`, credential `goal`, one per
 *   goal-agent session.
 * - `main` — the planner round's main agent, last in the chain: reads every stage's drafts,
 *   promotes intents, closes drafts that attempts already answer, resolves the operator's
 *   notes, may ask the operator a question (slice 4b), and records the round's
 *   disposition. It may steer a running worker attempt of its own goal (`steer_attempt`,
 *   once per attempt per round), read one (`read_attempt`), and stop a stray one
 *   (`stop_attempt`, once per attempt per round, slice 6c — the 2026-11-08 "planner never
 *   stops a worker" was reversed on 2026-11-09). Endpoint `planner/mcp`, credential `round`.
 * - `worker` — runs one intent and records what it observed; reads its own intent's earlier
 *   attempts (`list_attempts`, `read_attempt`, slice 5a), and no other intent's. Endpoint
 *   `mcp`, credential `attempt`.
 * - `challenger` — a stage of the planner chain before the main agent (goal-loop slice 4a):
 *   saves drafts and appends suggestions to earlier ones, and reads the graph. It cannot
 *   create an intent or stop a worker. Endpoint `challenger/mcp`, credential `challenger`,
 *   one per stage, revoked when the stage ends.
 *
 * Browser-safe: no imports beyond the contracts.
 */
import type { PromptRole } from "@bit/contracts";

/** Each role's MCP tools, by bare name, in the order its endpoint lists them. */
export const ROLE_TOOLS = {
  importer: ["add_scope_entry", "record_imported_asset", "read_scope"],
  goal: [
    "steer_planner",
    "wake_planner",
    "send_planner_note",
    "answer_planner_question",
    "message_worker",
    "request_worker_stop",
    "get_goal_briefing",
    "read_graph",
    "list_intents",
    "list_attempts",
    "read_attempt",
    "list_observations",
    "list_open_questions",
  ],
  main: [
    "add_intent",
    "close_draft",
    "record_round_disposition",
    "resolve_planner_note",
    "ask_operator",
    "read_drafts",
    "list_intents",
    "list_observations",
    "list_open_questions",
    "list_harnesses",
    "steer_attempt",
    "stop_attempt",
    "read_attempt",
  ],
  worker: [
    "record_observation",
    "record_asset",
    "list_assets",
    "list_attempts",
    "read_attempt",
  ],
  challenger: [
    "save_draft",
    "append_suggestion",
    "read_drafts",
    "list_intents",
    "list_observations",
    "list_open_questions",
  ],
} as const satisfies Record<PromptRole, readonly string[]>;

/** One role's tool names, as a type. */
export type RoleToolName<Role extends PromptRole> =
  (typeof ROLE_TOOLS)[Role][number];

/**
 * The credential kind a role's session is minted as, which is the MCP endpoint that admits
 * it. Spelled as the server's `CallerContext` tags; `undefined` for a role with no endpoint.
 */
export const ROLE_CALLER = {
  importer: "importer",
  goal: "goal",
  main: "round",
  worker: "attempt",
  challenger: "challenger",
} as const satisfies Record<PromptRole, string | undefined>;

/**
 * What a role's session may do beyond its bit tools, on Claude Code — **the one place that
 * decides it** (goal-loop slice 6b, the operator's decision of 2026-11-07, confirmed
 * 2026-11-09: the goal loop runs on labs and CTFs only for now, and limits come later, once
 * the operator has watched what the agents do).
 *
 * - `full` — every tool runs without asking (Claude Code's `bypassPermissions`). Workers
 *   (built-in and custom), the goal agent and the planner's main agent: they have to send
 *   requests to a target, write files and run long commands, and under `dontAsk` with the
 *   operator's settings they could only read.
 * - `preapproved` — only what the operator's own Claude Code settings allow, plus the role's
 *   bit tools (and `WebFetch` for the importer); anything else is refused without a prompt
 *   (`dontAsk`). Challengers and the importer keep this.
 *
 * What `full` does not loosen, measured on the CLI of SDK 0.3.310
 * (`apps/server/src/spike/bypassProbe.ts`): the operator's settings deny rules and their
 * `PreToolUse` hooks still refuse a call; the session still reaches only its own role's bit
 * tools, over a credential minted for that session and revoked when it ends.
 *
 * **OpenCode is not changed by this**: bit writes no `permission` config there, so every
 * role's OpenCode session already runs whatever the operator's `opencode.json` allows (by
 * default, everything).
 */
export type RolePermissions = "full" | "preapproved";

/** Each role's {@link RolePermissions}. Pinned by a test: change it on purpose. */
export const ROLE_PERMISSIONS = {
  importer: "preapproved",
  goal: "full",
  main: "full",
  worker: "full",
  challenger: "preapproved",
} as const satisfies Record<PromptRole, RolePermissions>;

/** What the browser shows of a role. */
export interface RoleSpec {
  readonly id: PromptRole;
  /** Its name in the index's Role column and on the role chip. */
  readonly label: string;
  /** What it can write, in one line: the agent chip's list shows it (`AgentView.writes`). */
  readonly writes: string;
  readonly tools: readonly string[];
}

/** Every role, in the order the index groups them. */
export const ROLES: readonly RoleSpec[] = [
  {
    id: "importer",
    label: "Importer",
    writes:
      "Scope entries and the hosts they name, from the program pages you give it",
    tools: ROLE_TOOLS.importer,
  },
  {
    id: "goal",
    label: "Goal agent",
    writes:
      "Steers and notes for the planner, the answers you confirm to its questions, and messages to running workers (a critical one only once you approve); it asks you to stop a worker and creates no intent",
    tools: ROLE_TOOLS.goal,
  },
  {
    id: "main",
    label: "Planner main agent",
    writes:
      "Intents promoted from the round's drafts, drafts it closes, the notes it resolves, questions to you, steers into running workers, stops of stray workers, and the round's disposition",
    tools: ROLE_TOOLS.main,
  },
  {
    id: "challenger",
    label: "Challenger",
    writes:
      "Drafts, and suggestions on earlier drafts; the main agent decides what runs",
    tools: ROLE_TOOLS.challenger,
  },
  {
    id: "worker",
    label: "Worker",
    writes: "Observations, and the assets it finds",
    tools: ROLE_TOOLS.worker,
  },
];

/** One role's spec. */
export const roleSpec = (role: PromptRole): RoleSpec =>
  ROLES.find((spec) => spec.id === role) ?? {
    id: role,
    label: role,
    writes: "",
    tools: [],
  };
