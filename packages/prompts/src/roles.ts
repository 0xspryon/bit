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
 *   6a), and the target's scope entries (`read_scope`, round uata: the importer's read, on
 *   the goal's own endpoint; it writes no entry). It sets what agents may do with a service
 *   reached through an in-scope host when the operator says so (`set_service_permission`,
 *   round contexts4), which **no other role can**. It may message a running worker of its goal (`message_worker`: a critical message
 *   waits for the operator's Approve once, enforced by bit) and ask the operator to stop one
 *   (`request_worker_stop`: only the operator's yes stops it). It cannot create an intent,
 *   stop a worker itself or end the goal. Endpoint `goal/mcp`, credential `goal`, one per
 *   goal-agent session.
 * - `main` — the planner round's main agent, last in the chain: reads every stage's drafts,
 *   promotes intents, closes drafts that attempts already answer, resolves the operator's
 *   notes, may ask the operator a question (slice 4b), and records the round's
 *   disposition, or pauses the goal in its place (`pause_goal`, round savepause1). It reads a worker attempt (`read_attempt`) and **no longer steers or stops
 *   one** (surface tree ST3b-1: one owner per duty, and that owner is the butler).
 *   Endpoint `planner/mcp`, credential `round`.
 * - `butler` — the planner round's housekeeping stage, before the challengers (surface tree
 *   ST3b-1): steers a running worker attempt of its own goal that is drifting
 *   (`steer_attempt`, once per attempt per round) and stops a stray one (`stop_attempt`,
 *   once per attempt per round), resolves the operator's housekeeping notes and leaves the
 *   notes that are directions to the main agent. It pauses the goal when nothing in it can go
 *   on without the operator (`pause_goal`). It creates no intent, saves no draft,
 *   records no disposition and **asks the operator nothing** (fix round 1: `ask_operator` is
 *   the main agent's alone until a butler has its own count and is shown its answers). It
 *   runs only when a worker of its goal runs or a note waits. Endpoint `butler/mcp`, credential `butler`, one per
 *   round, revoked when its stage ends.
 * - `worker` — runs one intent and records what it observed; reads its own intent's earlier
 *   attempts (`list_attempts`, `read_attempt`, slice 5a), and no other intent's; ends its
 *   attempt with its own verdict, reason and handoff summary (`end_attempt`, bug-forge C3).
 *   Endpoint `mcp`, credential `attempt`.
 * - `challenger` — a stage of the planner chain before the main agent (goal-loop slice 4a):
 *   saves drafts and appends suggestions to earlier ones, and reads the graph. It cannot
 *   create an intent or stop a worker. Endpoint `challenger/mcp`, credential `challenger`,
 *   one per stage, revoked when the stage ends.
 *
 * - `triager` — checks one positive observation against the stored proxy requests it cites
 *   (findings loop F4), in a fresh session that sees only that claim, and answers with
 *   `submit_verdict`: valid, dismissed or couldn't check. It reads the proxy through the
 *   harness's own MCP tooling; from bit it has that one tool, no task and no facts. Endpoint
 *   `triager/mcp`, credential `triager`, one per triage run, revoked when the run ends.
 *   **Confined to reading on both harnesses** ({@link ROLE_PERMISSIONS}): on Claude Code by
 *   `dontAsk` and the operator's settings, on Pi by the tools bit lets the session have
 *   (Follow-ups H, ST5 F1).
 *
 * - `report_reviewer` — checks one report a worker submitted on a finding intent against its
 *   proofs (findings loop F6b), in a fresh session whose folder holds the report and the
 *   proofs bit copied there, and answers with `submit_verdict`: accepted, or returned with
 *   what is missing. It reads the proxy as the triager does, and from bit has
 *   `read_finding` and that one tool. Endpoint `reviewer/mcp`, credential `reviewer`, one
 *   per review run, revoked when the run ends. Confined to reading on both harnesses, as the
 *   triager is; on Pi its one file tool reads nothing outside its folder.
 *
 * **No agent saves a fact of its own** (surface tree ST3b-2: `register_fact` is gone from the
 * four roles that had it, and a session that still names it is answered with
 * {@link RETIRED_ROLE_TOOLS}' sentence). A fact is the operator's word: they write it on the
 * Facts page, or say it in a goal chat, where the goal agent, and no other role, saves it for
 * them (`save_fact`, round savepause1). `save_constraint` is the same for a rule.
 *
 * Those four and the butler read the target's surface tree (surface tree ST2): what their
 * goal recorded on one node (`read_node_observations`) and on its ancestors
 * (`read_ancestor_observations`), each with a cursor the agent holds, and one observation
 * in full (`read_observation`). The goal agent and every planner stage also read the tree's
 * skeleton on demand (`read_surface`): a planner's briefing prints only the part its goal
 * has something on and counts the rest (ST2 review 1, L1), so the rest must be readable.
 *
 * Constraints (surface tree ST3b-2): a worker proposes one (`propose_constraint`), its
 * goal's butler judges it (`judge_constraint`: approve, to the operator, or a duplicate),
 * and every role but the importer and the triager reads the approved ones by node
 * (`read_constraints`). Nobody else writes one but the operator, on its page or through the
 * goal agent. The operator's facts are read the same way (`read_facts`, surface tree ST4).
 *
 * Findings (findings loop F6a) are the target's: the goal agent, the main agent and a
 * challenger list them (`list_findings`), and they and a worker read one (`read_finding`).
 * Only the main agent writes one, a new revision (`update_finding`); bit stores revision 1
 * when a worker's report is accepted (F6b), and the operator withdraws one. A worker on a
 * finding intent submits that report (`submit_report`) and waits for its verdict
 * (`await_report_verdict`).
 *
 * Browser-safe: no imports beyond the contracts.
 */
import type { PromptRole } from "@bit/contracts";

/** Each role's MCP tools, by bare name, in the order its endpoint lists them. */
export const ROLE_TOOLS = {
  importer: ["add_scope_entry", "record_imported_asset", "read_scope"],
  goal: [
    "read_task",
    "steer_planner",
    "wake_planner",
    "send_planner_note",
    "answer_planner_question",
    // The goal's definition (round goaldef): saved after the operator's yes.
    "edit_goal",
    "set_service_permission",
    // What every agent should know or follow from now on (round savepause1): on the
    // operator's word, and this role's alone.
    "save_fact",
    "save_constraint",
    "message_worker",
    "request_worker_stop",
    // Asks the operator whether to turn on YOLO mode (round yolo1); it turns nothing on.
    "request_yolo_mode",
    "get_goal_briefing",
    "read_graph",
    "read_constraints",
    "read_facts",
    "list_intents",
    "read_intent",
    "list_attempts",
    "read_attempt",
    "list_observations",
    "read_observation",
    "read_surface",
    "read_node_observations",
    "read_ancestor_observations",
    "list_open_questions",
    // The target's findings (findings loop F6a): read only.
    "list_findings",
    "read_finding",
    // The target's scope entries (round uata, UAT item 2): read only, the importer's answer.
    "read_scope",
  ],
  main: [
    "read_task",
    "create_exploration_intent",
    "create_finding_intent",
    "create_fact_check_intent",
    // A side-quest for the operator (findings loop F8b): the main agent's alone.
    "propose_intent",
    "close_draft",
    // What starts next, and taking back what need not start (round intentorder).
    "set_intent_order",
    "withdraw_intent",
    "record_round_disposition",
    // The end that pauses the goal (round savepause1).
    "pause_goal",
    "resolve_planner_note",
    "ask_operator",
    // What waits for the operator, in YOLO mode alone (round yolo1): listed to no other round.
    "decide_waiting",
    "read_drafts",
    "list_intents",
    "read_intent",
    "list_observations",
    "read_observation",
    "read_surface",
    "read_node_observations",
    "read_ancestor_observations",
    "list_open_questions",
    "list_harnesses",
    "read_attempt",
    "read_constraints",
    "read_facts",
    // The target's findings (findings loop F6a): the main agent alone qualifies one.
    "list_findings",
    "read_finding",
    "update_finding",
  ],
  worker: [
    "read_task",
    "record_observation",
    // Its own observation to another node of the surface tree (round ptree).
    "move_observation",
    "record_asset",
    "propose_constraint",
    "list_assets",
    "read_constraints",
    "read_facts",
    "read_intent",
    "list_attempts",
    "read_attempt",
    "read_node_observations",
    "read_ancestor_observations",
    "read_observation",
    // One finding of the target, by id (findings loop F6a): no list, no write.
    "read_finding",
    // Its report on a finding intent, and the wait for its verdict (findings loop F6b).
    "submit_report",
    "await_report_verdict",
    "end_attempt",
  ],
  challenger: [
    "read_task",
    "save_draft",
    "append_suggestion",
    "read_drafts",
    "list_intents",
    "read_intent",
    "list_observations",
    "read_observation",
    "read_surface",
    "read_node_observations",
    "read_ancestor_observations",
    "list_open_questions",
    "read_constraints",
    "read_facts",
    // The target's findings (findings loop F6a): read only.
    "list_findings",
    "read_finding",
  ],
  triager: ["submit_verdict"],
  // Reads the report's files in its folder and the proxy; from bit, these two (F6b).
  report_reviewer: ["read_finding", "submit_verdict"],
  main_evaluator: ["judge_main_agent", "read_main_transcript"],
  worker_evaluator: ["judge_worker", "read_worker_transcript"],
  butler: [
    "read_task",
    "steer_attempt",
    "stop_attempt",
    "list_attempts",
    "read_attempt",
    "resolve_planner_note",
    "merge_path_segments",
    "judge_constraint",
    // In judge_constraint's place in YOLO mode (round yolo1): it decides every rule itself.
    "decide_constraint",
    "pause_goal",
    "read_constraints",
    "read_facts",
    "read_observation",
    "read_node_observations",
    "read_ancestor_observations",
    "read_surface",
  ],
} as const satisfies Record<PromptRole, readonly string[]>;

/**
 * The tools of a round's **fallback main agent** (round fallback1): the main agent's, and
 * the read of the transcript of the main agent it stands in for. It is no role of its own —
 * it runs the main agent's definition — but it has an endpoint and a credential of its own
 * (`fallback/mcp`). `judge_main_agent` is the evaluator's alone: no agent that plans a round
 * is ever offered it.
 */
export const FALLBACK_TOOLS = [
  "read_main_transcript",
  ...ROLE_TOOLS.main,
] as const;

/** Each MCP endpoint's tools: every role's, and the fallback main agent's. */
export const ENDPOINT_TOOLS = {
  ...ROLE_TOOLS,
  fallback: FALLBACK_TOOLS,
} as const;

/**
 * The tools a round's endpoint offers in **YOLO mode** alone (round yolo1), and the ones it
 * offers in every other round alone: the butler decides a constraint with a tool of its own
 * there. {@link offeredTools} is what a session's tool list holds.
 */
export const YOLO_TOOLS: Readonly<
  Partial<
    Record<
      keyof typeof ENDPOINT_TOOLS,
      { readonly on: readonly string[]; readonly off: readonly string[] }
    >
  >
> = {
  main: { on: ["decide_waiting"], off: [] },
  fallback: { on: ["decide_waiting"], off: [] },
  butler: { on: ["decide_constraint"], off: ["judge_constraint"] },
};

/** The tools of an endpoint a round's session is not offered, in YOLO mode or out of it. */
export const toolsNotOffered = (
  endpoint: keyof typeof ENDPOINT_TOOLS,
  inYolo: boolean,
): readonly string[] => YOLO_TOOLS[endpoint]?.[inYolo ? "off" : "on"] ?? [];

/** The tools an endpoint offers, in its order. */
export const offeredTools = (
  endpoint: keyof typeof ENDPOINT_TOOLS,
  inYolo: boolean,
): readonly string[] =>
  ENDPOINT_TOOLS[endpoint].filter(
    (tool) => !toolsNotOffered(endpoint, inYolo).includes(tool),
  );

/**
 * What a stale `register_fact` is answered (surface tree ST3b-2), for a role that is not a
 * worker: it has neither replacement itself, so it is told whose they are.
 */
const REGISTER_FACT_GONE = (then: string): string =>
  `register_fact is gone: no agent saves a fact of its own any more; a fact is the operator's word. Nothing was saved. What an agent finds out about the target is an observation a worker records with record_observation, and a rule every later worker must follow is a constraint a worker proposes with propose_constraint. ${then}`;

/**
 * Tools a role once had and has no more, with what a call of one is answered (surface tree
 * ST3b-1). A session is offered only its role's list, so a call of one of these comes from a
 * session that still holds an older list or remembers the name — a resumed goal-agent
 * session, a reopened worker session: the endpoint answers it with this sentence rather
 * than "tool not found", so the agent knows whose duty it now is, or what replaces the tool.
 */
export const RETIRED_ROLE_TOOLS: Readonly<
  Partial<Record<PromptRole, Readonly<Record<string, string>>>>
> = {
  main: {
    steer_attempt:
      "steer_attempt is no longer the main agent's tool: steering a running worker is the butler's duty, the stage that runs before the challengers in each planner round. Nothing was sent. A worker that drifts now is caught by the next round's butler; carry on with the drafts and the disposition.",
    stop_attempt:
      "stop_attempt is no longer the main agent's tool: stopping a stray worker is the butler's duty, the stage that runs before the challengers in each planner round. Nothing was stopped. A worker that strays now is caught by the next round's butler; carry on with the drafts and the disposition.",
    register_fact: REGISTER_FACT_GONE(
      "You have neither tool: when a worker must know it, say it in the question of the intent you promote.",
    ),
  },
  challenger: {
    register_fact: REGISTER_FACT_GONE(
      "You have neither tool: when a worker must know it, say it in your draft's conditions.",
    ),
  },
  goal: {
    register_fact:
      "register_fact is gone, and nothing was saved. When the operator's own message plainly says something is true of this target from now on, save it with save_fact; a rule agents must follow, with save_constraint. Never save what you or another agent found out: that is an observation a worker records.",
  },
  worker: {
    register_fact:
      "register_fact is gone: no agent saves a fact of its own any more; a fact is the operator's word. Nothing was saved. What you found out about the target is an observation: record it with record_observation. A rule every later worker on this target must follow is a constraint: propose it with propose_constraint(kind, node, rule, why, evidence).",
  },
};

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
  triager: "triager",
  butler: "butler",
  report_reviewer: "reviewer",
  main_evaluator: "evaluator",
  worker_evaluator: "worker_evaluator",
} as const satisfies Record<PromptRole, string | undefined>;

/**
 * What a role's session may do beyond its bit tools, **per harness driver — the one place
 * that decides it** (goal-loop slice 6b, the operator's decision of 2026-11-07, confirmed
 * 2026-11-09: the goal loop runs on labs and CTFs only for now, and limits come later, once
 * the operator has watched what the agents do; goal port P8 for Pi).
 *
 * - `full` — every tool runs without asking. The UI marks it "full access" (one mark, one
 *   word, on sessions and on pills).
 * - `preapproved` — confined. **Claude Code**: only what the operator's own settings allow,
 *   plus the role's bit tools (and `WebFetch` for the importer); anything else is refused
 *   without a prompt (`dontAsk`). That still runs `Read` and the shell commands Claude Code
 *   judges read-only (`ls`, `cat`, `echo`). **Pi** (Follow-ups H): the role's bit tools, the
 *   tools of the operator's MCP servers that their server marks read-only (`readOnlyHint`),
 *   Pi's tool search, and — for a role that reads files — Pi's `read`, refused outside the
 *   folders the session was given; no shell, no edit or write, no codemode. Set by Pi's own
 *   tool flags at spawn and held by bit's extension on every call (`piClient.ts`).
 * - `reads` — confined with no shell and no tool that writes a file (Follow-ups L). **Claude
 *   Code**: `preapproved`'s `dontAsk`, and of Claude Code's own tools only its tool search —
 *   and `Read` for a role that reads the files bit put in its folder (the report reviewer) —
 *   by an allowlist, so a tool a later CLI adds is not offered either. **Pi**: what
 *   `preapproved` is there, which has neither already.
 */
export type RolePermissions = "full" | "preapproved" | "reads";

/** The harness drivers the map names; the same spellings as an instance's `driver`. */
export type PermissionDriver = "claude-code" | "pi";

/**
 * Each role's {@link RolePermissions} on each driver. Pinned by a test: change it on purpose.
 *
 * - **Claude Code** (every instance, each with its own `CLAUDE_CONFIG_DIR` and settings):
 *   workers (built-in and custom), the goal agent and the planner's main agent run
 *   `bypassPermissions` — they have to send requests to a target, write files and run long
 *   commands, and under `dontAsk` with the operator's settings they could only read.
 *   The importer keeps `dontAsk` with its pre-approved set (`WebFetch` reads its pages).
 *   The checks, the butler and the challengers are `reads` (Follow-ups L): `dontAsk` with no
 *   shell and no file-writing tool, as on Pi. A triager runs only what the operator's own
 *   settings allow — where the proxy MCP's read tools belong — plus `submit_verdict`, so it
 *   cannot send a request; it keeps Claude Code's tool search, which is how it finds the
 *   proxy's tools. The report reviewer keeps `Read` too, for its folder. The butler and the
 *   challengers keep the tool search only: their work is bit's tools, which are always
 *   loaded, and a tool search lets them find one the operator's settings add. What `full`
 *   does not loosen, measured on the CLI of SDK 0.3.310 (`apps/server/src/spike/
 *   bypassProbe.ts`): the instance's settings deny rules and `PreToolUse` hooks still refuse
 *   a call; the session still reaches only its own role's bit tools, over a credential
 *   minted for that session and revoked when it ends.
 * - **Pi** has no permission gate (D5), so bit confines a role by the tools it starts the
 *   session with (Follow-ups H, ST5 F1: Pi triagers had read the operator's home, Caido's
 *   token and other sessions' transcripts through their shell). The checks, the butler and
 *   the challengers need no shell: they work through their bit tools and read the proxy.
 *   The importer stays `full`: it reads the program's pages, and Pi has no page-reading tool
 *   but its shell. The goal agent, the main agent and the workers stay `full`, as on Claude
 *   Code.
 */
export const ROLE_PERMISSIONS = {
  "claude-code": {
    importer: "preapproved",
    goal: "full",
    main: "full",
    worker: "full",
    // Drafts through its bit tools and reads the graph: no shell (Follow-ups L).
    challenger: "reads",
    // Confined to reading (findings loop F4): it runs what the operator's settings
    // pre-approve — the proxy MCP's read tools — its one bit tool and the tool search; no
    // shell since Follow-ups L. A rule the operator adds to those settings widens it.
    triager: "reads",
    // Housekeeping needs no shell (surface tree ST3b-1): it steers, stops and resolves
    // through its bit tools, like a challenger drafts through its own.
    butler: "reads",
    // Read-only like the triager (findings loop F6b): its folder's files with `Read`, the
    // proxy's read tools the operator's settings pre-approve, and its two bit tools.
    report_reviewer: "reads",
    // Reads one transcript, which is in its message, and answers (round fallback1).
    main_evaluator: "reads",
    worker_evaluator: "reads",
  },
  pi: {
    // Fetches the program's pages with its shell: Pi has no page-reading tool.
    importer: "full",
    goal: "full",
    main: "full",
    worker: "full",
    // Drafts through its bit tools and reads the graph; no attempt folder to read.
    challenger: "preapproved",
    // Its one bit tool and the proxy's read tools; nothing else (Follow-ups H, ST5 F1).
    triager: "preapproved",
    // Steers, stops and resolves through its bit tools, as on Claude Code.
    butler: "preapproved",
    // Its two bit tools, the proxy's read tools, and Pi's read inside its own folder.
    report_reviewer: "preapproved",
    // Its two bit tools; the transcript is in its message.
    main_evaluator: "preapproved",
    worker_evaluator: "preapproved",
  },
} as const satisfies Record<
  PermissionDriver,
  Record<PromptRole, RolePermissions>
>;

/** A role's entry on every driver: what a session is handed at `createSession`. */
export type SessionPermissions = Readonly<
  Record<PermissionDriver, RolePermissions>
>;

/**
 * What a role's session is handed at `createSession`: its entry on every driver, of which
 * each harness reads its own — Claude Code its permission mode, Pi the tools it starts the
 * session with (Follow-ups H). The caller passes its role and decides nothing itself.
 */
export const sessionPermissions = (role: PromptRole): SessionPermissions => ({
  "claude-code": ROLE_PERMISSIONS["claude-code"][role],
  pi: ROLE_PERMISSIONS.pi[role],
});

/**
 * Whether a role's session runs with full access on a driver: what the "full access" mark
 * says, on a session row and on a pill. A driver the map does not name (an instance this
 * server no longer configures) reads as Claude Code's row — the one that limits anything.
 */
export const runsWithFullAccess = (
  role: PromptRole,
  driver: string | undefined,
): boolean => permissionsOn(role, driver) === "full";

/**
 * A role's entry on one driver, as a session of it is started there: what a run records of
 * what it ran with (Follow-ups L). A driver the map does not name reads as Claude Code's
 * row, as {@link runsWithFullAccess} does.
 */
export const permissionsOn = (
  role: PromptRole,
  driver: string | undefined,
): RolePermissions =>
  (driver !== undefined && Object.hasOwn(ROLE_PERMISSIONS, driver)
    ? ROLE_PERMISSIONS[driver as PermissionDriver]
    : ROLE_PERMISSIONS["claude-code"])[role];

/**
 * When Pi's checking roles, butler and challengers were first confined: the merge of
 * Follow-ups H onto develop (d7111c11, 2026-12-12 18:37:25 +01:00). Until then every Pi role
 * ran with full access (the map's Pi row was `full` throughout). A session of one of them
 * that a server running that code started later was confined; one started before was not.
 * A run of Follow-ups H's own branch before the merge reads as full, which errs towards the
 * mark.
 */
export const PI_CHECKS_CONFINED_AT = Date.UTC(2026, 11, 12, 17, 37, 25);

/**
 * Whether a session that already ran did so with full access (Follow-ups L, fuh R1-L3):
 * what its row recorded at its start, when it did (`permissions`); for a row from before
 * that was recorded, the map as it stood when the session started — every Pi role full
 * before {@link PI_CHECKS_CONFINED_AT}, and today's map after it. Today's map alone would
 * mark a Pi check that ran with a shell as confined.
 */
export const ranWithFullAccess = (
  role: PromptRole,
  driver: string | undefined,
  run: { readonly permissions: string | null; readonly startedAt: number },
): boolean =>
  run.permissions !== null
    ? run.permissions === "full"
    : driver === "pi" && run.startedAt < PI_CHECKS_CONFINED_AT
      ? true
      : runsWithFullAccess(role, driver);

/**
 * What the "full access" mark means on one harness (slice 6c §7, goal port D1): said by the
 * mark's own disclosure, by keyboard and touch as well as on hover. Claude Code limits it
 * with the operator's own settings; Pi has nothing to limit it. A driver this server no
 * longer configures reads as Claude Code, as {@link runsWithFullAccess} does.
 *
 * No check is marked any more: the triager and the report reviewer are confined on both
 * harnesses (Follow-ups H), so the warning that a Pi check was not (F4 review 1, M1) is gone.
 */
export const fullAccessExplanation = (driver: string | undefined): string =>
  driver === "pi"
    ? "Pi has no permission gate: it can run any command."
    : "Can run any command; your own Claude Code deny rules and hooks still apply.";

/** What the "full access" mark says on hover where the harness is not known. */
export const FULL_ACCESS_TITLE =
  "Full access: this agent runs any tool without asking — shell commands, file edits and writes, requests to any host. On Claude Code your own deny rules and hooks still apply; Pi has no permission gate at all.";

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
      "Steers and notes for the planner, the answers you confirm to its questions, edits to the goal's definition you confirm, the facts and constraints you tell it, and messages to running workers (a critical one only once you approve); it asks you to stop a worker and creates no intent",
    tools: ROLE_TOOLS.goal,
  },
  {
    id: "main",
    label: "Planner main agent",
    writes:
      "Intents promoted from the round's drafts, drafts it closes, the notes it resolves, questions to you, and the round's disposition",
    tools: ROLE_TOOLS.main,
  },
  {
    id: "butler",
    label: "Butler",
    writes:
      "Steers into running workers, stops of stray workers, the housekeeping notes it resolves, its judgement of the constraints workers propose and the ids it merges into one path segment; it asks you nothing, creates no intent and saves no draft",
    tools: ROLE_TOOLS.butler,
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
    writes:
      "Observations, the assets it finds, the constraints it proposes for the butler or you to approve, and its report on a finding intent",
    tools: ROLE_TOOLS.worker,
  },
  {
    id: "triager",
    label: "Triager",
    writes:
      "A verdict on one positive observation, checked against the proxy requests it cites: valid, dismissed or couldn't check",
    tools: ROLE_TOOLS.triager,
  },
  {
    id: "report_reviewer",
    label: "Report reviewer",
    writes:
      "A verdict on one report a worker submitted on a finding intent, checked against its proofs: accepted, or returned with what is missing",
    tools: ROLE_TOOLS.report_reviewer,
  },
  {
    id: "main_evaluator",
    label: "Main agent evaluator",
    writes:
      "Whether the model of a round's main agent refused part of its work: refused, with what and a quote, or not refused",
    tools: ROLE_TOOLS.main_evaluator,
  },
  {
    id: "worker_evaluator",
    label: "Worker evaluator",
    writes:
      "Whether the model of a worker that ended without a positive refused part of its test: refused, with what and a quote, or not refused",
    tools: ROLE_TOOLS.worker_evaluator,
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
