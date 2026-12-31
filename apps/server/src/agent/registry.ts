/**
 * The agents a conversation can run as: one generic definition, one registry.
 *
 * An agent is **what** a conversation is, as distinct from what runs it. The harness and the
 * model are chosen in the harness modal and can change; the agent is the prompt the
 * conversation is opened with and the authority its MCP credential grants, and it is fixed
 * once the first message is sent. A session row records it (`import_sessions.agent_id`,
 * `0002`), and a reopen reads it back from there instead of choosing again.
 *
 * ## What a definition holds
 *
 * - **`id`**, stable, because a row stores it. Renaming one strands every session recorded
 *   under the old id: {@link agentById} answers `undefined` for it and the reopen refuses.
 * - **`label`** and **`writes`**, which are all the browser sees of it (`AgentView`). Both
 *   come from its role (`@bit/prompts`'s `roleSpec`), never from its text.
 * - **`prompt`**, the three messages a conversation can receive that are this server's
 *   rather than the operator's: the opener, a later message, and the first message into a
 *   session taken back over after a restart. Each takes **the target's text for that
 *   moment** — its edit, or bit's — read when the message is sent (`agent/promptTexts.ts`),
 *   and renders it inside bit's `<bit_message>` tag (goal-loop slice 3).
 * - **`authority`**, the MCP grant its credential carries: the caller kind the credential is
 *   minted as, which is what an endpoint admits (`mcp/server.ts`'s `serves`), and the tools
 *   that endpoint serves — both from the role list in `@bit/prompts`, the single source the
 *   endpoint is built from too. A definition's text cannot change either.
 *
 * ## One entry, and why the opener's input is the importer's
 *
 * The only conversation that records an agent is the importer's, so the only opener input
 * there is today is {@link ImporterPromptInput}. A definition is generic over it so that an
 * agent opened on something else declares its own input rather than bending this one.
 *
 * V2(chat): switching agent per message — re-scoping the session's MCP credential to the new
 * agent's authority and sending the new agent's prompt mid-session — is still not built.
 * Editable text arrived in goal-loop slice 3, without versions: every message is built from
 * the text as last saved.
 */
import {
  AGENT_NAME,
  type AgentDefinitionView,
  type AgentView,
  type PromptTemplate,
} from "@bit/contracts";
import {
  BUILT_IN_DEFINITIONS,
  IMPORTER_DEFINITION_ID,
  ROLE_CALLER,
  ROLE_TOOLS,
  importerFollowUpMessage,
  importerOpeningMessage,
  importerResumeMessage,
  roleSpec,
  type ImporterPromptInput,
} from "@bit/prompts";

import type { CallerContext } from "../persistence/store";

/** The messages a conversation receives that this server writes rather than the operator. */
export interface AgentPrompt<Opening> {
  /** The first message into a new session: the agent's whole framing, sent once. */
  readonly opening: (template: PromptTemplate, input: Opening) => string;
  /** A later message into the same session. The framing is already in its history. */
  readonly followUp: (
    template: PromptTemplate,
    input: { readonly message: string },
  ) => string;
  /**
   * The first message into a session resumed under a new grant after a restart. `fromBit`:
   * the message is bit's own continuation note, framed inside bit's tag rather than after it.
   */
  readonly resume: (
    template: PromptTemplate,
    input: { readonly message: string; readonly fromBit?: boolean | undefined },
  ) => string;
}

/** The MCP grant an agent's session credential carries. */
export interface AgentAuthority {
  /**
   * The caller kind its credential is minted as. Each MCP endpoint admits one kind and
   * refuses every other with the same `401` as an unknown token, so this decides which
   * endpoint — and therefore which toolkit — the session can reach at all.
   */
  readonly role: CallerContext["_tag"];
  /** The tools that endpoint serves, by their bare names, in the role list's order. */
  readonly tools: readonly string[];
}

export interface AgentDefinition<Opening> {
  readonly id: string;
  readonly label: string;
  /** What it can write, in one line: the chip's list shows it. */
  readonly writes: string;
  readonly prompt: AgentPrompt<Opening>;
  readonly authority: AgentAuthority;
}

/**
 * The scope importer: reads a bug bounty program's pages and writes the scope it finds.
 *
 * Its authority is the importer role's: `add_scope_entry`, `record_imported_asset` and
 * `read_scope`, and no other tool anywhere (D13).
 */
export const IMPORTER_AGENT: AgentDefinition<ImporterPromptInput> = {
  id: IMPORTER_DEFINITION_ID,
  label: roleSpec("importer").label,
  writes: roleSpec("importer").writes,
  prompt: {
    opening: importerOpeningMessage,
    followUp: (template, input) =>
      importerFollowUpMessage(template, input.message),
    resume: (template, input) =>
      importerResumeMessage(
        template,
        input.message,
        input.fromBit === true ? "bit" : "operator",
      ),
  },
  authority: {
    role: ROLE_CALLER.importer,
    tools: ROLE_TOOLS.importer,
  },
};

/** Every agent this server defines, in the order a chip lists them. */
export const AGENTS: readonly AgentDefinition<ImporterPromptInput>[] = [
  IMPORTER_AGENT,
];

/**
 * The agent a session opens as when nothing chose another, and the one a row written before
 * agents were recorded reads as (`0002`'s column default).
 */
export const DEFAULT_AGENT_ID = IMPORTER_AGENT.id;

/**
 * The definition with this id, or `undefined` for one this server does not define.
 *
 * `agents` is the registry to look in, {@link AGENTS} unless a test hands in its own: an
 * id resolved here is still checked against the authority an import session can carry
 * (`startWith`), so a registry holding an agent of another role is refused there, not here.
 */
export const agentById = (
  id: string,
  agents?: readonly AgentDefinition<ImporterPromptInput>[],
): AgentDefinition<ImporterPromptInput> | undefined =>
  agents !== undefined
    ? agents.find((agent) => agent.id === id)
    : // Any well-formed name is an importer of the role's definition (goal port slice F):
      // which names exist is the target's loaded set, checked where the session opens
      // (its persona is read there), never this list.
      AGENT_NAME.test(id)
      ? { ...IMPORTER_AGENT, id, label: id }
      : undefined;

/**
 * Why a draft naming `id` opens no conversation: no agent by that name here. The same
 * reason, `agent_unavailable`, a row naming a retired agent is refused with, because it is
 * the same fact about a different moment.
 */
export const unknownAgentDetail = (id: string): string =>
  `this server defines no agent '${id}', so no conversation was opened as it; pick one of the agents the composer's chip lists`;

/** What the browser is shown of an agent: its id, its name and what it can write. */
export const agentView = (
  agent: Pick<AgentDefinition<never>, "id" | "label" | "writes">,
): AgentView => ({
  id: agent.id,
  label: agent.label,
  writes: agent.writes,
});

/* ── Goal agent definitions ───────────────────────────────────────────────── */

/** The roles a goal's settings may name a definition of, in the order menus list them. */
const SETTINGS_ROLE_ORDER = [
  "challenger",
  "main",
  "worker",
  "goal",
  // The triager a goal's settings name (findings loop F4).
  "triager",
  // The butler a goal's settings name (surface tree ST3b-1).
  "butler",
  // The report reviewer a goal's settings name (findings loop F6b).
  "report_reviewer",
  // Who says whether a main agent was refused (round fallback1).
  "main_evaluator",
  // The same of a worker (round workerfb1).
  "worker_evaluator",
] as const;

/**
 * bit's own definitions a goal's settings may name, by id (goal-loop slice 2), read off
 * `@bit/prompts`'s catalogue so the two cannot drift.
 *
 * A settings record stores an id, never a copy of a definition, so a definition removed
 * leaves the settings that named it intact and flagged — Target settings › Goal defaults and
 * the goal's Settings tab say which id no longer resolves — rather than failing a goal's
 * creation or silently substituting another agent.
 *
 * The lookup every settings save checks ids against is `agent/promptTexts.ts`'s
 * `agentDefinitionsFor`, which starts from these and reads the target's stored edits
 * (goal-loop slice 3): a target's own descriptions today, its own challengers and workers
 * when slices 4 and 5 add them.
 */
export const BUILT_IN_GOAL_AGENT_DEFINITIONS: readonly AgentDefinitionView[] =
  SETTINGS_ROLE_ORDER.flatMap((role) =>
    BUILT_IN_DEFINITIONS.filter((definition) => definition.role === role).map(
      (definition) => ({
        id: definition.id,
        role,
        description: definition.description,
        builtIn: true,
        archived: false,
      }),
    ),
  );
