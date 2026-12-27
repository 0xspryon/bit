/**
 * The Claude Code implementation of {@link AgentHarness}, over the Claude Agent SDK.
 *
 * The SDK, deliberately, and not the `claude` CLI as a subprocess: this is a Bun
 * TypeScript server, the SDK gives a caller-supplied `sessionId`, `getSessionMessages` and
 * an MCP registration channel as supported surface, and spawning and parsing a CLI would
 * be re-implementing what the SDK already owns — including the process cleanup.
 *
 * It was the second implementation of a seam the first one defined (that first harness is
 * gone), so this file is mostly a record of where Claude Code departs from what the seam
 * first assumed. Five departures, each of which forced something.
 *
 * ## 1. There is no session, then a prompt. There is one `query()` call.
 *
 * The seam has create and prompt apart. The SDK's is one function that creates
 * the session, sends the prompt, streams the narration and reports the outcome. The
 * supervisor needs those apart, because a credential is minted between create and prompt
 * and the narration subscription is opened before the prompt.
 *
 * So `createSession` here starts **nothing**. It records what the session will be — id,
 * model, directory, title — in {@link sessions}, and `prompt` is what launches `query()`
 * with all of it. Everything in between (`registerMcpServer`, `sessionEvents`) attaches to
 * that record. The interface's shape is preserved exactly; what moved is where the work
 * happens.
 *
 * The consequence worth stating: a session that is created and never prompted costs
 * nothing and leaves nothing behind — an honest answer to "the run broke before it
 * started".
 *
 * ## 2. The MCP credential must not go in the `mcpServers` option
 *
 * The SDK's `mcpServers` option is serialised onto the CLI's **argv** as
 * `--mcp-config <json>` (`core.mjs`: `R.push(...ot("--mcp-config", t({mcpServers: Ie})))`).
 * Our bearer in there would be readable from `/proc/<pid>/cmdline` and from a plain
 * `ps aux` run by the agent's own shell, which is exactly what DECISIONS.md §6
 * ("credentials off argv") forbids. The option is therefore never used.
 *
 * `Query.setMcpServers()` is a `mcp_set_servers` **control request** over the already-open
 * stream, so the credential travels in a message body.
 * That is why {@link launch} holds the prompt back behind a gate: the query starts with no
 * servers, the registration is pushed over the control channel, and only then is the
 * prompt released. A prompt that reached the model before the registration would be a
 * worker whose `record_observation` tool silently did not exist yet.
 *
 * ## 3. The session id is a UUID, not `ses_…`
 *
 * The SDK documents `sessionId` as "must be a valid UUID". It is not ours to choose a
 * format for, which is why minting one is on the interface ({@link AgentHarness.newSessionId}) rather than a shared helper.
 *
 * ## 4. Nothing to ask about a session, so we remember
 *
 * A harness with a server and a session store answers "how is this session" live. Claude
 * Code has a transcript on disk and a subprocess that exits. So `sessionStatus` answers from {@link SessionRecord} while this process holds
 * the session, and falls back to `getSessionInfo` — the on-disk transcript — for a session
 * it does not. The fallback is what makes the two harnesses give recovery the *same three
 * answers*: an id the store knows but we do not is "exists, nothing definite"; an id
 * nobody knows is `missing`, reported with the taxonomy's own
 * {@link SESSION_NOT_FOUND_TAG} so `recovery/harnessStatus.ts` needs no branch.
 *
 * ## 5. The narration stream has no startup race, and the interface still promises one
 *
 * A live-only event stream loses an event published between prompting and the
 * subscription being established. This implementation buffers into a sliding
 * queue created with the session, so narration published before anybody subscribes is
 * still delivered. That is strictly better and it is *not* promised by the interface, on
 * purpose — a consumer that relied on it would break on the next harness. The supervisor
 * is written to the weaker guarantee and gets the stronger one for free here.
 *
 * ## What is pinned, and why
 *
 * - The permission mode, per role, from `@bit/prompts`' `ROLE_PERMISSIONS` and nowhere
 *   else ({@link permissionOptions}). Never `default`: there is no operator at a prompt, so
 *   it would stall on the first tool call that needs one.
 *
 *   **`full`** (workers, the goal agent, the planner's main agent; goal-loop slice 6b, the
 *   operator's decision of 2026-11-07 for labs and CTFs, limits to come once they have
 *   watched the agents): `bypassPermissions`. Every tool runs without asking; the
 *   operator's deny rules and hooks still refuse what they refuse (measured, see there).
 *
 *   **`preapproved`** (challengers, the importer): `dontAsk`, which denies anything not
 *   pre-approved, without a prompt. What pre-approves a call is **the operator's own
 *   settings** (their allow and deny rules, as if they had launched the CLI themselves) plus
 *   {@link preapprovedTools}: bit's own MCP servers, which every role needs to do its job,
 *   and `WebFetch` for a role that reads pages (`fetchesPages`, the importer).
 *
 *   Measured 2026-11-06 under the operator's real settings (`src/spike/permissionProbe.ts`,
 *   haiku-4-5, CLI 2.1.310): with `dontAsk` alone, Read, Glob and a read-only Bash `echo`
 *   ran; Write, WebFetch (also inside the `web-fetch` sub-agent, which is how this build
 *   offers it) and an MCP tool were refused. With bit's MCP server and `WebFetch` in
 *   `allowedTools`, the MCP tool and the sub-agent's WebFetch ran and Write was still
 *   refused; an operator's deny rule for the MCP tool still removed it.
 *
 *   V2(chat): until 2026-11-06 an `allow` from bit's `PreToolUse` policy gate pre-approved
 *   every call it permitted, which with the permissive policy was every call. The gate was
 *   removed at the operator's request, to be redone; from then until slice 6b a worker
 *   could not write files or run commands that were not read-only. A redone gate would sit
 *   in front of `full` sessions as a `PreToolUse` hook, which bypass still runs.
 * - `settingSources: ["user", "project", "local"]` — stated rather than defaulted, because
 *   those settings are what decide every tool call bit does not pre-approve, and a future
 *   default of `[]` would silently change what every session may do.
 * - `forwardSubagentText: true` — without it a subagent's text and thinking never reach the
 *   stream (`--forward-subagent-text`, Claude Code 2.1.211+). `narrate` narrates none of a
 *   subagent's frames as the caller's rows (A6 U14); since A7-S they are read into its card
 *   instead (`subagentFrame`: its tool lines and its last words, which a finished card
 *   quotes), and they are what a V2 view of its own thread would read (`SubagentState`).
 */
import {
  spawn as spawnChild,
  type ChildProcess,
  type ChildProcessWithoutNullStreams,
} from "node:child_process";
import { readFileSync } from "node:fs";
import { constants as osConstants } from "node:os";

import {
  MODEL_OPTION_DEFAULT_CHOICE,
  type ContextCategory,
  type HarnessModelView,
  type ModelOptionDescriptor,
  type ModelOptionSelection,
  type QuestionAnswers,
  SUBAGENT_ERROR_MAX,
  SUBAGENT_LINE_MAX,
  SUBAGENT_LINES_KEPT,
  SUBAGENT_RESULT_MAX,
  type SubagentFailure,
  type SubagentStop,
  type SubagentToolLine,
} from "@bit/contracts";
import type { RolePermissions } from "@bit/prompts";
import {
  getSessionInfo as sdkGetSessionInfo,
  getSessionMessages as sdkGetSessionMessages,
  getSubagentMessages as sdkGetSubagentMessages,
  listSubagents as sdkListSubagents,
  query as sdkQuery,
  type CanUseTool,
  type EffortLevel,
  type HookCallbackMatcher,
  type McpServerConfig,
  type ModelInfo,
  type Options,
  type Query,
  type SDKMessage,
  type SDKUserMessage,
  type SessionMessage,
  type SDKSessionInfo,
  type SpawnedProcess,
  type SpawnOptions,
} from "@anthropic-ai/claude-agent-sdk";
import {
  Deferred,
  Effect,
  Layer,
  Queue,
  Redacted,
  Semaphore,
  Stream,
  Duration,
  Exit,
  type Cause,
  type Scope,
} from "effect";

import type { InstalledSkill } from "../skills/skillStore";
import {
  AgentHarness,
  OPEN_PROMPT,
  SESSION_NOT_FOUND_TAG,
  SESSION_PROCESS_GONE_TAG,
  SUBAGENT_DESCRIPTION_MAX,
  capped,
  firstLine,
  newestSubagents,
  oneLine,
  subagentDescription,
  toolInputLine,
  truncateNarration,
  truncateReply,
  type HarnessContextUsage,
  type HarnessFailure,
  type HarnessQuestion,
  type HarnessNarration,
  type McpRegistration,
  type MessageEntry,
  type MessagePart,
  type NarrationDetail,
  type PromptDelivery,
  type SessionRef,
  type SessionStatus,
  type SessionTitle,
  type SubagentState,
  type SubagentStatus,
  type TerminalOutcome,
} from "./agentHarness";
import { agentEnvironment } from "./agentEnvironment";
import {
  attachmentReader,
  withAttachmentLines,
  type AttachmentReplay,
  type MessageAttachment,
} from "./attachments";
import {
  HarnessProcessError,
  HarnessTransportError,
  QuestionNotPending,
} from "./errors";
import {
  CLAUDE_CODE_QUESTION_TOOL,
  QUESTION_DISMISSED_MESSAGE,
  questionFieldsOfInput,
} from "./questions";
import { claudeCodeMessageId } from "./messageId";
import { removeProbeRegistry } from "./cliRegistry";
import {
  forgetOwnedProcess,
  leadsOwnGroup,
  recordOwnedProcess,
  stopOwnedChild,
  trackProcessTree,
  type ProcessTree,
  type StopBounds,
} from "./ownedProcesses";
import {
  scopedCommand,
  scopeHandle,
  scopeUnitFor,
  type ScopeAvailability,
  type ScopeHandle,
  type UserScopes,
} from "./userScopes";
import { workerHistorySdk } from "./claudeHistory";
import { wholeSessionMessages } from "./claudeWholeSession";
import {
  defaultClaudeConfigDir,
  transcriptDirectory,
  type TranscriptDirectory,
} from "./claudeTranscriptFile";
import {
  CLAUDE_CODE_DRIVER,
  defaultInstanceIdForDriver,
  type HarnessInstance,
  type InstanceId,
  type ModelProvenance,
} from "./identity";
import {
  readLearnedModelNames,
  writeLearnedModelNames,
} from "./learnedModelNames";
import { modelSpellings, type ModelSpellings } from "./modelSpellings";
import { ClaudeCodeStops, claudeCodeMessageStop } from "./safetyStop";
import { claudeCodeMcpFile, readOperatorMcpServers } from "./operatorMcp";
import {
  exitNarration,
  processExitMessage,
  withExits,
  type ProcessExit,
} from "./processExit";
import {
  HarnessFailed,
  asHarnessFailure,
  detachedRunner,
  failedTurnLog,
  modelListingWarning,
} from "./harnessFailure";

/**
 * What a Claude Code run names when nothing names a model: **the CLI's own `default`**
 * (fuq, R1-L6), the value of the row its model list gives for its own pick, which the CLI
 * resolves to whatever it recommends for the folder's account. Not a model of bit's: bit
 * wrote one down (`claude-sonnet-5`) until this round, and a provider that did not list it
 * (z.ai) showed it unlisted with no levels. The row's levels and name are the CLI's, read
 * with the rest of its list; while the CLI cannot be asked it is offered with nothing known
 * of it, and a run on it is still the CLI's choice.
 */
export const CLAUDE_CODE_DEFAULT_ROW = "default";

/**
 * The option id a run carries for Claude Code's reasoning choice: the SDK's own word.
 *
 * `effort` because that is the option's name on the SDK's `Options` —
 * `effort?: EffortLevel` — and the id a selection names is the harness's rather than ours
 * (`@bit/contracts`'s `modelOption.ts`). Deliberately **not** `maxThinkingTokens`: the SDK
 * deprecates it in favour of `thinking`, treats it as on/off on current models, and a
 * token count is a number rather than a level, so it would not fit a `select` descriptor
 * honestly. If a budget ever has to be settable, it wants a numeric descriptor type and
 * not this one stretched.
 */
export const CLAUDE_CODE_EFFORT_OPTION = "effort";

/**
 * What a screen calls each effort level the CLI names. **Display only, and not a list of
 * what exists**: which levels a model takes is the CLI's answer alone (`supportedModels()`,
 * {@link claudeCodeEffortDescriptor}); a level it names that is not here is shown as the CLI
 * spells it.
 */
const EFFORT_LABELS: Readonly<Record<string, string>> = {
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Extra high",
  max: "Maximum",
};

/**
 * The `effort` one session runs at, from the resolved selections.
 *
 * `undefined` for the default choice as well as for no choice at all, because the SDK has
 * no value meaning "your default" — absence *is* that value. The cast is confined to this
 * function: the ids above are the SDK's union members, and this is the one place where
 * that correspondence is asserted rather than inferred.
 */
const claudeCodeEffortOf = (
  options: readonly ModelOptionSelection[] | undefined,
): EffortLevel | undefined => {
  const value = options?.find(
    (option) => option.id === CLAUDE_CODE_EFFORT_OPTION,
  )?.value;
  // Already resolved against the model's own levels, as the CLI named them (or kept as
  // stored when the CLI could not be asked): sent as it is, and the CLI's to refuse.
  if (value === undefined || value === MODEL_OPTION_DEFAULT_CHOICE)
    return undefined;
  return value as EffortLevel;
};

/** How long one ask of the CLI's model list may take. */
const SUPPORTED_MODELS_TIMEOUT = Duration.seconds(20);

/**
 * How long one answer of the CLI's model list is reused (fup, item 1): the picker, the
 * settings and a save that arrive together share one probe, and nothing older is served.
 */
export const CLAUDE_CODE_MODELS_REUSE = Duration.seconds(5);

/**
 * What the CLI itself said (`supportedModels()`, fun R1-L6) about the effort one model id
 * takes: the levels of the row that names it — by its value, the id it resolves to (`opus` →
 * `claude-opus-5-5`), or a dated spelling of it (`claude-haiku-4-5-20251001`) — or none,
 * when that row takes no effort. The levels are the row's, in its order and as it spells
 * them.
 *
 * `undefined` when no row names the model: the CLI said nothing about it, which is not the
 * same as "no effort" — and bit has nothing else to say about it (fup, item 1: no written
 * list). Measured on 2.1.346 (bit_evidence/fun/effort): a config folder no session has run
 * in yet lists only its aliases (`default`, `opus`, `sonnet`, `haiku`, `fable`), and
 * `claude-sonnet-5` and the rest appear only once a session there has fetched them.
 */
export const claudeCodeEffortDescriptor = (
  id: string,
  rows: readonly ModelInfo[],
):
  | {
      readonly descriptor: ModelOptionDescriptor | undefined;
      /**
       * The model the row named by its own value resolves to (fuq, item 7); absent when
       * the row was found another way, which says nothing of what `id` resolves to.
       */
      readonly resolvedModel?: string | undefined;
    }
  | undefined => {
  const dated = (value: string): boolean =>
    value.startsWith(`${id}-`) && /^\d{8}$/u.test(value.slice(id.length + 1));
  const own = rows.find((each) => each.value === id);
  if (own !== undefined)
    return {
      descriptor: effortOfRow(own),
      ...(own.resolvedModel === undefined
        ? {}
        : { resolvedModel: own.resolvedModel }),
    };
  const row =
    rows.find((each) => each.resolvedModel === id) ??
    rows.find((each) => dated(each.value));
  if (row === undefined) return undefined;
  return { descriptor: effortOfRow(row) };
};

const effortOfRow = (row: ModelInfo): ModelOptionDescriptor | undefined => {
  if (row.supportsEffort !== true) return undefined;
  const levels = row.supportedEffortLevels ?? [];
  if (levels.length === 0) return undefined;
  return {
    id: CLAUDE_CODE_EFFORT_OPTION,
    label: "Thinking",
    type: "select",
    options: [
      // Absence is how the SDK is told "your default", so this choice is dropped at the
      // edge rather than sent — see {@link claudeCodeEffortOf}.
      { id: MODEL_OPTION_DEFAULT_CHOICE, label: "Default", isDefault: true },
      ...levels.map((level) => ({
        id: level,
        label: EFFORT_LABELS[level] ?? level,
      })),
    ],
  };
};

/**
 * The models a stock instance offers: **the CLI's answer, as it gave it** (fup, item 1 —
 * the operator, 2026-12-16: "bit doesn't even have an internal list of models").
 *
 * - The CLI's rows, in its order, each under its own value — `opus`, `claude-fable-5-2`,
 *   what a run passes back to the CLI. The `default` row is the CLI's pick, not a model:
 *   left out here, and offered first as the instance's default where nothing else is
 *   ({@link claudeCodeDefaultEntry}); a value two rows give is offered once.
 * - An alias carries the model it resolves to as `reportedAs` (`opus` is
 *   `claude-opus-5-5`, which the CLI's frames name), so a goal saved under that full id on
 *   an earlier picker still finds the row and its levels ({@link listedModelOf}).
 * - Named as the CLI names it (`displayName`), with the levels its row gives
 *   ({@link claudeCodeEffortDescriptor}).
 *
 * A folder Claude Code has barely used lists only its aliases (F-N1), and a model it lists
 * that the account cannot run (F-N2, `claude-sonnet-4-5`) is offered too: both are the
 * CLI's to change. An instance with a catalogue of its own (an aliasing provider's
 * `opus`/`sonnet`) keeps it, and takes only the levels from the rows.
 */
/**
 * The CLI's `default` row as the instance's default (fuq, R1-L6): its value, its name and its
 * levels, as the CLI gives them. **No `reportedAs`**: the model it resolves to today is also
 * an alias's (`opus` → `claude-opus-5-5`), and a stored `claude-opus-5-5` must keep finding
 * that one row ({@link listedModelOf} takes only a unique match), as the browser's
 * `catalogueEntryOf` must keep naming a frame by it. What it runs is said in `runs`, which
 * nothing finds an entry by (round fallback1). `undefined` when the CLI gave no such row.
 */
export const claudeCodeDefaultEntry = (
  rows: readonly ModelInfo[],
): HarnessModelView | undefined => {
  const row = rows.find((each) => each.value === CLAUDE_CODE_DEFAULT_ROW);
  if (row === undefined) return undefined;
  const descriptor = effortOfRow(row);
  const label = row.displayName.trim();
  const resolved = row.resolvedModel?.trim() ?? "";
  return {
    id: CLAUDE_CODE_DEFAULT_ROW,
    ...(label === "" || label === row.value ? {} : { label }),
    ...(resolved === "" ? {} : { runs: resolved }),
    ...(descriptor === undefined ? {} : { optionDescriptors: [descriptor] }),
  };
};

export const claudeCodeOfferedModels = (
  rows: readonly ModelInfo[],
): readonly HarnessModelView[] => {
  const offered: HarnessModelView[] = [];
  for (const row of rows) {
    if (row.value === "default") continue;
    const id = row.value;
    if (offered.some((model) => model.id === id)) continue;
    const descriptor = effortOfRow(row);
    const label = row.displayName.trim();
    const resolved = row.resolvedModel?.trim() ?? "";
    offered.push({
      id,
      ...(label === "" || label === id ? {} : { label }),
      ...(resolved === "" || resolved === id ? {} : { reportedAs: resolved }),
      ...(resolved === "" ? {} : { runs: resolved }),
      ...(descriptor === undefined ? {} : { optionDescriptors: [descriptor] }),
    });
  }
  return offered;
};

/**
 * A Claude Code CLI the SDK asked for, started by this harness and contained: a session's
 * (`spawnOwnedCli`) and the start's model list's ({@link listModelsContained}) alike (fuo,
 * N-n3: one implementation, not two).
 */
interface ContainedCli extends Containment {
  readonly child: ChildProcess;
}

/** What holds one contained CLI beyond the child itself (fup, O-n2: declared once). */
interface Containment {
  /** Whether the kernel confirmed at spawn that the child leads its own group. */
  readonly ownsGroup: boolean;
  /**
   * The CLI and everything it started, followed by pid and start time, which is what is
   * signalled to stop it: Claude Code starts each Bash tool in a session of its own, out of
   * the CLI's group (A6 F5's third review). The scope when there is one, which holds
   * everything the CLI ever starts; else a tracker (`trackProcessTree`).
   */
  readonly tree: ProcessTree;
  /**
   * The systemd user scope the CLI runs in, when the server can give one
   * ({@link ClaudeCodeHarnessOptions.containment}): its watcher ends it when the server dies
   * (`userScopes.ts`, bug-forge B fix 2).
   */
  readonly scope: ScopeHandle | undefined;
  /**
   * The owned-process record of the CLI (`ownedProcesses.ts`), so the next boot ends a CLI
   * this server left running; dropped once the CLI and its tree are gone.
   */
  readonly record: string | undefined;
}

/**
 * Starts the CLI the SDK was going to start, with bit's own settings out of its environment
 * ({@link agentEnvironment}), `detached` so that it leads a process group of its own, in a
 * systemd user scope of its own when the server can give one (watched against the server's
 * pid), and under an owned-process record. What each caller does with the child's stderr,
 * and how it stops it, stays the caller's. `contained` is `undefined` when the spawn gave no
 * pid: there is nothing to track or record then.
 */
const spawnContainedCli = (
  spawnOptions: SpawnOptions,
  where: {
    readonly scopes: UserScopes | undefined;
    /** The scope unit's own part of its name (`scopeUnitFor`). */
    readonly unitName: string;
    readonly description: string;
    readonly memoryMax: string | undefined;
    readonly serverPid: number;
    readonly recordDirectory: string | undefined;
    /** What the record says the process is; never the CLI's argv, which carries its MCP. */
    readonly recordCommand: string;
  },
): {
  readonly child: ChildProcessWithoutNullStreams;
  readonly contained: Containment | undefined;
} => {
  const unit =
    where.scopes === undefined
      ? undefined
      : scopeUnitFor(where.scopes, where.unitName);
  const launched =
    unit === undefined
      ? { file: spawnOptions.command, args: spawnOptions.args }
      : scopedCommand(unit, {
          description: where.description,
          memoryMax: where.memoryMax,
          watchedPid: where.serverPid,
          file: spawnOptions.command,
          args: spawnOptions.args,
        });
  const child = spawnChild(launched.file, launched.args, {
    ...(spawnOptions.cwd === undefined ? {} : { cwd: spawnOptions.cwd }),
    // bit's own settings are not the agent's, nor its shells' and MCP servers'.
    env: agentEnvironment(spawnOptions.env),
    stdio: ["pipe", "pipe", "pipe"],
    detached: true,
    windowsHide: true,
  });
  const pid = child.pid;
  if (pid === undefined) return { child, contained: undefined };
  const ownsGroup = leadsOwnGroup(pid);
  const scope =
    unit === undefined || where.scopes === undefined
      ? undefined
      : scopeHandle(where.scopes, unit);
  return {
    child,
    contained: {
      ownsGroup,
      tree: scope ?? trackProcessTree(pid, ownsGroup),
      scope,
      record:
        where.recordDirectory === undefined
          ? undefined
          : recordOwnedProcess(where.recordDirectory, {
              pid,
              command: `${where.recordCommand}${unit === undefined ? "" : ` (${unit})`}`,
            }),
    },
  };
};

/**
 * What a CLI held outside this process, let go once it and everything it started are gone:
 * its owned-process record (the next boot has nothing of it to end), and its scope, cleared
 * from the user manager if it ended `failed`. Never fails.
 */
const releaseContained = (cli: Containment): Effect.Effect<void> =>
  Effect.suspend(() => {
    if (cli.record !== undefined) forgetOwnedProcess(cli.record);
    return cli.scope === undefined ? Effect.void : cli.scope.release;
  });

/**
 * One run of a model lister, contained as a session's CLI is (fun fix 1, M1): its CLI in a
 * systemd user scope of its own, watched against the server's pid, under an owned-process
 * record, and **stopped at the end whatever happened** — answered, failed or timed out —
 * with everything it started: the query aborted, then the scope or tracked tree ended within
 * the same bounds as a session's, then the record and scope let go. A probe that hangs (the
 * reviewer's hook sleeping 45 s, before hooks were turned off) therefore leaves nothing
 * running once the start has given up on it.
 *
 * **An answered probe is let exit on its own first** (fuq review 1, Q1-L5; fur, item 5). The
 * lister's `close()` ends the CLI's input, and the CLI then exits by itself about a second
 * later, removing the registry files it wrote into its config folder (`cliRegistry.ts`).
 * Signalled at once, as it was, about 3 probes in 20 died before that and left them. So
 * the answer is returned at once, and the stop waits in the background, in the harness's
 * own scope, for {@link ModelListContainment.exitGrace} before it signals anything — and
 * still runs if that scope closes first. A probe that failed or timed out is stopped at once,
 * as before. After any stop the probe's own registry files are removed if it left them:
 * only files named by its pid, once that pid is gone.
 */
const listModelsContained = (
  lister: ClaudeCodeModelLister,
  input: {
    readonly env: Record<string, string | undefined> | undefined;
    readonly instanceId: string;
    readonly scopes: UserScopes | undefined;
    readonly memoryMax: string | undefined;
    readonly serverPid: number;
    readonly recordDirectory: string | undefined;
    readonly stopBounds: StopBounds;
    readonly timeout: Duration.Input;
  } & ModelListContainment,
): Effect.Effect<readonly ModelInfo[], unknown> =>
  Effect.suspend(() => {
    const abortController = new AbortController();
    const started: (ContainedCli & { readonly startedAt: number })[] = [];
    const spawn = (spawnOptions: SpawnOptions): SpawnedProcess => {
      const { child, contained } = spawnContainedCli(spawnOptions, {
        scopes: input.scopes,
        unitName: `models-${input.instanceId}`,
        description: `bit Claude Code model list of ${input.instanceId}`,
        memoryMax: input.memoryMax,
        serverPid: input.serverPid,
        recordDirectory: input.recordDirectory,
        recordCommand: `Claude Code model list of ${input.instanceId}`,
      });
      // Read and dropped: an unread pipe fills and stalls the CLI.
      child.stderr.resume();
      child.stderr.on("error", () => undefined);
      if (contained !== undefined)
        started.push({ child, ...contained, startedAt: Date.now() });
      return child;
    };
    const exited = (each: ContainedCli) =>
      each.child.exitCode !== null || each.child.signalCode !== null;
    const stopAll = Effect.suspend(() => {
      abortController.abort();
      return Effect.forEach(
        started,
        (each) =>
          Effect.gen(function* () {
            const outcome = yield* stopOwnedChild(
              {
                pid: each.child.pid,
                tree: each.tree,
                exited: () => exited(each),
                kill: (signal) => {
                  each.child.kill(signal);
                },
              },
              input.stopBounds,
            );
            if (outcome === "survived") {
              // Kept on record, for the next boot's reaper.
              yield* Effect.logError(
                "the CLI that listed Claude Code's models survived SIGKILL; it may still be running",
                {
                  instanceId: input.instanceId,
                  pid: each.child.pid,
                  cause: new HarnessFailed({
                    kind: "survived_kill",
                    message: `the model-listing CLI ${String(each.child.pid)} survived SIGKILL`,
                  }),
                },
              ).pipe(asHarnessFailure(input.instanceId));
              return;
            }
            yield* releaseContained(each);
            const pid = each.child.pid;
            if (pid === undefined) return;
            const removed = removeProbeRegistry({
              configDir: input.configDir,
              pid,
              startedAt: each.startedAt,
            });
            if (removed.length > 0)
              yield* Effect.logDebug(
                "the CLI that listed Claude Code's models was stopped before it removed its own registry files; removed them",
                { instanceId: input.instanceId, pid, outcome, removed },
              );
          }),
        { concurrency: "unbounded", discard: true },
      );
    });
    /** Waits, up to the grace, for every CLI the probe started to exit by itself. */
    const exitedOnItsOwn = Effect.gen(function* () {
      const deadline = Date.now() + Duration.toMillis(input.exitGrace);
      while (!started.every(exited) && Date.now() < deadline)
        yield* Effect.sleep(PROBE_EXIT_POLL);
    });
    return Effect.tryPromise({
      try: () => lister({ env: input.env, spawn, abortController }),
      catch: (cause) => cause,
    }).pipe(
      Effect.timeout(input.timeout),
      Effect.onExit((exit) =>
        Exit.isSuccess(exit)
          ? Effect.asVoid(
              Effect.forkIn(
                // Started uninterruptible, so a scope that closes before the fiber has run
                // still stops the CLI: only the wait can be cut short.
                Effect.interruptible(exitedOnItsOwn).pipe(
                  Effect.ensuring(stopAll),
                ),
                input.windDown,
                { uninterruptible: true },
              ),
            )
          : stopAll,
      ),
    );
  });

/** What an answered model-list probe is given to exit on its own (fur, item 5). */
interface ModelListContainment {
  /** The CLI's config folder, where it registers itself: `CLAUDE_CONFIG_DIR`, else `~/.claude`. */
  readonly configDir: string;
  /** Where the wait and the stop after it run: the harness's own scope. */
  readonly windDown: Scope.Scope;
  /** How long an answered probe's CLI is given to exit by itself before it is stopped. */
  readonly exitGrace: Duration.Input;
}

/** How often an answered probe's exit is looked for. */
const PROBE_EXIT_POLL = "50 millis";

/**
 * How long an answered probe's CLI is given to exit by itself (fur, item 5): it took
 * 1.06–1.26 s after `close()` in four probes on CLI 2.1.351, so five is room for a busy
 * machine and still bounded.
 */
export const MODEL_PROBE_EXIT_GRACE: Duration.Input = "5 seconds";

/**
 * The provider every Claude Code model runs on.
 *
 * One constant rather than a split, which is the whole of difference (3) in the file
 * header reduced to a line: Pi routes models through named providers of its own and a
 * Claude Code instance has exactly one, so `modelProvenance` is a different function per harness
 * and not a shared parser.
 */
const CLAUDE_CODE_PROVIDER = "anthropic";

/**
 * Provenance for one instance. The provider is the instance's label (a z.ai instance's
 * `zai`), because the CLI no longer runs on Anthropic's API once its settings point it
 * elsewhere; the model is the catalogue id the run asked for, as before.
 */
export const claudeCodeModelProvenance =
  (provider: string = CLAUDE_CODE_PROVIDER) =>
  (model: string): ModelProvenance => ({
    providerId: provider,
    modelId: model,
  });

/**
 * How many narration entries one session holds for a subscriber that is behind.
 *
 * Sliding, so a slow reader drops the *oldest* entry rather than back-pressuring the
 * stream that is reading the harness — the reasoning on `run/narration.ts` applies
 * identically one layer down. Dropped narration is an accepted loss; nothing reconciles
 * against it.
 */
const NARRATION_BUFFER = 512;

/**
 * The part of the SDK's `Query` this harness uses.
 *
 * Narrow on purpose. The real `Query` has forty methods and is structurally assignable to
 * this, so the production path passes the SDK's own object while a test can supply three
 * lines. Iterating it, interrupting it and closing it is the whole of what a run needs.
 */
export interface HarnessQuery extends AsyncIterable<SDKMessage> {
  /**
   * Registers MCP servers over the control channel.
   *
   * On this interface rather than only in the `query()` options because the options path
   * puts them on argv; see difference (2) in the file header.
   */
  setMcpServers(
    servers: Record<string, McpServerConfig>,
  ): Promise<{ readonly errors?: unknown }>;
  interrupt(): Promise<unknown>;
  /**
   * Takes one queued message back out of the CLI's command queue, by the uuid it was sent
   * under (the control request `cancel_async_message`): `true` when it was still queued and
   * is gone, `false` when the CLI had already taken it off the queue to run. How a Stop
   * withdraws bit's own untaken message before it interrupts (PC fix 2, R2-3; see
   * `interruptSession`).
   *
   * **Optional, and cast on** like the steer's `uuid` and `priority`: SDK 0.3.310's `Query`
   * object has the method (`sdk.mjs`) and its typings name only the request
   * (`SDKControlCancelAsyncMessageRequest`), not the method. A query without it — an older
   * SDK, a test's — withdraws nothing, and the Stop goes on as it did.
   */
  cancelAsyncMessage?(uuid: string): Promise<boolean>;
  /**
   * Stops one task the CLI is running — a background shell, say — by the `task_id` its
   * `system/task_started` named. The CLI answers with that task's `task_notification`
   * (`status: "stopped"`). What `interrupt()` does not reach: see `interruptSession`.
   */
  stopTask(taskId: string): Promise<void>;
  /**
   * What this session's model takes, as a control request.
   *
   * **The only honest source of a Claude Code context limit, and it is session-time.**
   * `supportedModels()` carries no window at all, so there is nothing to read a limit from
   * before a session exists; this answers
   * from `system/init` onward, before any model response (DECISIONS.md §24.4). The figure
   * is this account's, for the model as this session resolved it — which is exactly why it
   * must not be copied into a constant.
   *
   * Narrowed to the fields read, like `setMcpServers`' return. `totalTokens` is left out on
   * purpose: it is a *category estimate* that did not move between two turns whose real
   * contexts differed. The meter's numerator is the last call's exact `apiUsage` (or the
   * stream's per-call frames); the categories are what the crumb bar's breakdown shows
   * (A6 U9).
   *
   * `detail: "summary"` answers from the last response and local estimates in 10–60 ms;
   * `"full"` (the SDK's default) counts every category with the token-count API, ~1 s
   * (measured, CLI 2.1.310 on haiku-4-5, 2026-11-05). In summary mode the category
   * figures are rough — system tools read 21 534 against a counted 10 722, and "Messages"
   * read 5 after a turn — so only a screen showing the categories asks for `full`.
   */
  getContextUsage(opts?: {
    readonly detail?: "summary" | "full";
  }): Promise<ClaudeContextUsage>;
  /**
   * The session's MCP servers and their tools, as the CLI holds them now (round goaldef):
   * what {@link readOnlyMcpHook} reads a tool's read-only annotation from. Narrowed to the
   * fields read. Optional, since a stand-in query in a test need not have it.
   */
  mcpServerStatus?(): Promise<
    readonly {
      readonly name: string;
      readonly tools?:
        | readonly {
            readonly name: string;
            readonly annotations?: { readonly readOnly?: boolean | undefined };
          }[]
        | undefined;
    }[]
  >;
  /**
   * Moves the live session onto another model, from its next response.
   *
   * The SDK's own doc: "Change the model used for subsequent responses. Only available in
   * streaming input mode" — which every query here is, because the input is the held-open
   * iterable `launch` builds. See `AgentHarness.switchModel` for when "subsequent" turned
   * out to be.
   */
  setModel(model?: string): Promise<void>;
  /**
   * Merges settings into the session's flag layer; narrowed to the one key sent.
   *
   * `effortLevel: null` is not "unset and fall back to a settings file": the SDK documents
   * it as one of four keys that reset session state, and "`effortLevel` goes to the model's
   * default effort". That is exactly the meaning of "nothing chosen" for the new model, so
   * `switchModel` sends `null` rather than omitting the key, which would leave the old
   * model's level in place.
   */
  applyFlagSettings(settings: {
    readonly effortLevel: EffortLevel | null;
  }): Promise<void>;
  close(): void;
}

/**
 * The part of the CLI's `get_context_usage` answer this harness reads ({@link
 * HarnessQuery.getContextUsage}). All optional, so a test can answer with only a window.
 */
export interface ClaudeContextUsage {
  /** The window of the session's model, for this account. */
  readonly maxTokens?: number;
  /**
   * The model the session is on now, in the catalogue's spelling (`claude-haiku-4-5`):
   * what {@link maxTokens} and the categories are of. **Not** {@link apiUsage}'s model,
   * which stays the last call's after a switch until the next call's first `assistant`
   * frame.
   */
  readonly model?: string;
  /**
   * The last model call's exact usage, or `null` before any call — and after a
   * compaction, until the next (measured: `/compact` left it `null`). Names no model: the
   * harness labels it by its prompt side ({@link SessionRecord.calls}).
   */
  readonly apiUsage?: {
    readonly input_tokens: number;
    readonly output_tokens: number;
    readonly cache_creation_input_tokens: number;
    readonly cache_read_input_tokens: number;
  } | null;
  readonly categories?: readonly {
    readonly id?: string;
    readonly name: string;
    readonly tokens: number;
    readonly kind: string;
  }[];
}

/**
 * What a history read is told: the project folder, and the caller's abort signal.
 *
 * The signal matters only where a read is work bit owns: an instance with its own config
 * folder reads in a child process (`claudeHistory.ts`), which is killed when the caller
 * gives up — a title read's budget, a closed request, an interrupted replay — instead of
 * running on to its own timeout. The in-process reader cannot be stopped and ignores it.
 */
export interface HistoryReadOptions {
  readonly dir?: string;
  readonly signal?: AbortSignal;
  /**
   * `sessionMessages` only: the session's **whole** conversation, across its compactions
   * (`claudeWholeSession.ts`, bug-forge C4 fix 1), rather than the SDK's read, which starts at
   * the last compaction's summary.
   */
  readonly whole?: boolean;
}

/**
 * The SDK entry points this harness calls — `query` and the four history readers — as one
 * injectable seam.
 *
 * Bundled rather than separate options because they are one dependency — "the Claude Agent
 * SDK" — and a test that replaced one and forgot another would be testing a chimera.
 */
export interface ClaudeCodeSdk {
  readonly query: (params: {
    readonly prompt: AsyncIterable<SDKUserMessage>;
    readonly options: Options;
  }) => HarnessQuery;
  readonly sessionMessages: (
    sessionId: string,
    options: HistoryReadOptions,
  ) => Promise<readonly SessionMessage[]>;
  readonly sessionInfo: (
    sessionId: string,
    options: HistoryReadOptions,
  ) => Promise<SDKSessionInfo | undefined>;
  /**
   * One sub-agent's own transcript (`<session>/subagents/agent-<agentId>.jsonl`), what a
   * replayed card's tool lines and count are read from (A7-S). `[]` when there is none.
   */
  readonly subagentMessages: (
    sessionId: string,
    agentId: string,
    options: HistoryReadOptions,
  ) => Promise<readonly SessionMessage[]>;
  /** The ids of the sub-agents whose transcripts are stored for the session. */
  readonly listSubagents: (
    sessionId: string,
    options: HistoryReadOptions,
  ) => Promise<readonly string[]>;
  /**
   * The directory a session ran in, from its transcript file, for one the SDK reports no
   * info for, or info with no `cwd` — a first message over about 48 KB pushes the first
   * `cwd` past the 64 KB the SDK reads (ST3c, item 10) — (`claudeTranscriptFile.ts`).
   * Absent (a test's own SDK): never asked.
   */
  readonly sessionDirectory?: (
    sessionId: string,
  ) => Promise<TranscriptDirectory>;
}

/**
 * What a model lister is given: the instance's environment, the spawn it must start its CLI
 * with ({@link ClaudeCodeSdk}'s `spawnClaudeCodeProcess`), and a signal that aborts it.
 */
export interface ClaudeCodeModelListRequest {
  readonly env: Record<string, string | undefined> | undefined;
  readonly spawn: (options: SpawnOptions) => SpawnedProcess;
  readonly abortController: AbortController;
}

/**
 * Asks a CLI which models it knows, with which take an effort level and which levels (fun,
 * R1-L6). **Its own dependency, not part of {@link ClaudeCodeSdk}** (fun fix 1, H1): a test
 * builds its SDK by spreading {@link liveClaudeCodeSdk}, and when the probe hung off that, a
 * spread inherited it and every such test started the real CLI, with the operator's hooks,
 * once per layer. A harness given no lister never asks; only the server passes
 * {@link liveClaudeCodeModelLister} (`main.ts`).
 */
export type ClaudeCodeModelLister = (
  request: ClaudeCodeModelListRequest,
) => Promise<readonly ModelInfo[]>;

/**
 * Settings that turn every hook off for the probe, as a `--settings` flag: the user's own
 * settings still load (an instance's model mapping lives there), and a hook that sleeps or
 * starts something never runs (fun fix 1, M1). `CLAUDE_CODE_SIMPLE`'s bare mode would skip
 * hooks too, but it changes the list: the stock folder answered five rows in it instead of
 * sixteen (bit_evidence/fun/fix1/probe).
 */
const MODEL_PROBE_SETTINGS = JSON.stringify({ disableAllHooks: true });

/**
 * `supportedModels()` of a CLI started with a prompt stream that never yields: it answers
 * the control request and is closed, and no message, so no model call, is ever sent.
 *
 * With the user's settings only (an instance's model mapping lives there) and bit's own
 * settings out of its environment, as a session's — but with no hook, no plugin and no MCP
 * server, and no transcript kept. Measured on 2.1.346 (bit_evidence/fun/fix1/probe): the
 * same sixteen rows and levels on the stock folder and the same `glm-5.3` mapping on z.ai as
 * a probe with everything on, one process while it answers, none after. It still writes
 * `.claude.json` (and a backup of it) into a folder that had none, which is the CLI's own
 * first-run state and not something the SDK lets a caller turn off.
 */
export const claudeCodeModelListerOf =
  (query: typeof sdkQuery): ClaudeCodeModelLister =>
  async ({ env, spawn, abortController }) => {
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const silent: AsyncIterable<SDKUserMessage> = {
      [Symbol.asyncIterator]: () => ({
        next: () =>
          held.then(() => ({ done: true as const, value: undefined })),
      }),
    };
    const probe = query({
      prompt: silent,
      options: {
        env: agentEnvironment(env ?? process.env),
        settingSources: ["user"],
        extraArgs: { settings: MODEL_PROBE_SETTINGS },
        persistSession: false,
        plugins: [],
        strictMcpConfig: true,
        mcpServers: {},
        abortController,
        spawnClaudeCodeProcess: spawn,
      },
    });
    try {
      return await probe.supportedModels();
    } finally {
      release();
      probe.close();
    }
  };

/**
 * The lister the server passes (`main.ts`): {@link claudeCodeModelListerOf} over the real
 * SDK's `query`. A test passes its own `query` to the factory instead, so the probe's
 * options are pinned without starting a CLI (fuo, N-L3: R1, R2).
 */
export const liveClaudeCodeModelLister: ClaudeCodeModelLister =
  claudeCodeModelListerOf(sdkQuery);

/** The real SDK. The default, and the only thing the server passes. */
export const liveClaudeCodeSdk: ClaudeCodeSdk = {
  query: (params) => sdkQuery(params) satisfies Query,
  sessionMessages: (sessionId, { dir, whole }) =>
    whole === true
      ? wholeSessionMessages(sessionId, defaultClaudeConfigDir(), { dir })
      : sdkGetSessionMessages(sessionId, dir === undefined ? {} : { dir }),
  sessionInfo: (sessionId, { dir }) =>
    sdkGetSessionInfo(sessionId, dir === undefined ? {} : { dir }),
  subagentMessages: (sessionId, agentId, { dir }) =>
    sdkGetSubagentMessages(
      sessionId,
      agentId,
      dir === undefined ? {} : { dir },
    ),
  listSubagents: (sessionId, { dir }) =>
    sdkListSubagents(sessionId, dir === undefined ? {} : { dir }),
  sessionDirectory: (sessionId) =>
    Promise.resolve(transcriptDirectory(defaultClaudeConfigDir(), sessionId)),
};

/** The main thread's block being streamed. See {@link SessionRecord.streamed}. */
interface StreamedBlock {
  messageId: string | undefined;
  index: number | undefined;
  /** The block's `content_block.type` at its start: `text`, `thinking`, `tool_use`, … */
  kind: string | undefined;
}

/** One main-thread call as {@link SessionRecord.calls} holds it. */
interface CallSeen {
  readonly id: string;
  readonly promptTokens: number;
  readonly model: string;
}

/** How many calls {@link SessionRecord.calls} keeps: `apiUsage` is only ever the last. */
const CALLS_KEPT = 8;

/**
 * Records one main-thread call's prompt side and model, once per call.
 *
 * A call is kept even while its prompt side reads 0: z.ai's `message_start` and `assistant`
 * frames carry `usage: { input_tokens: 0, output_tokens: 0 }` and only the `message_delta`
 * stream event has the call's figure (measured, slice 1 re-check), which
 * {@link sawPromptSide} then writes onto it. A known figure is never lowered to 0 by a later
 * frame of the same call. A call at 0 matches no `apiUsage`, which always has a prompt side.
 */
const sawCall = (calls: CallSeen[], envelope: unknown): void => {
  const message = envelope as { id?: unknown; usage?: unknown } | undefined;
  const id = message?.id;
  const model = modelOfMessage(message);
  if (typeof id !== "string" || model === undefined) return;
  const seen =
    message?.usage === undefined || message.usage === null
      ? 0
      : promptTokensOf(message.usage);
  const at = calls.findIndex((call) => call.id === id);
  const known = at === -1 ? 0 : (calls[at]?.promptTokens ?? 0);
  if (at !== -1) calls.splice(at, 1);
  calls.push({ id, promptTokens: seen > 0 ? seen : known, model });
  if (calls.length > CALLS_KEPT) calls.splice(0, calls.length - CALLS_KEPT);
};

/**
 * A main-thread `message_delta`'s usage, written onto the call its `message_start` named
 * ({@link SessionRecord.streamed}). Where a provider states the prompt side only here
 * (z.ai), this is what lets a context read's `apiUsage` — which equals it — be matched.
 * On Anthropic's API the figure is the one `message_start` already had, or 0, which
 * changes nothing.
 */
const sawPromptSide = (
  calls: CallSeen[],
  messageId: string | undefined,
  usage: unknown,
): void => {
  if (messageId === undefined || usage === undefined || usage === null) return;
  const promptTokens = promptTokensOf(usage);
  if (promptTokens <= 0) return;
  const at = calls.findIndex((call) => call.id === messageId);
  const call = at === -1 ? undefined : calls[at];
  if (call === undefined) return;
  calls[at] = { ...call, promptTokens };
};

/**
 * The model of the call `apiUsage` is the usage of ({@link SessionRecord.calls}), or `null`
 * when no call this stream saw has its prompt side — or two of different models do.
 */
export const modelOfApiUsage = (
  calls: readonly CallSeen[],
  api: CallUsage,
): string | null => {
  const prompt = promptTokensOf(api);
  // A call still at 0 is one whose figure has not arrived ({@link sawCall}); a figure of 0
  // is no call's.
  if (prompt <= 0) return null;
  const models = new Set(
    calls
      .filter((call) => call.promptTokens === prompt)
      .map((call) => call.model),
  );
  const [only] = models;
  return models.size === 1 && only !== undefined ? only : null;
};

/** Everything one session is, before and after it is running. */
interface SessionRecord {
  readonly sessionId: string;
  readonly title: string;
  /**
   * The instance's model spellings (`modelSpellings.ts`): every model a frame names is
   * handed through it, preferring {@link model}, so the rest of bit reads the catalogue's
   * spelling. Shared by every session of one instance, since the mapping is the instance's.
   */
  readonly spellings: ModelSpellings;
  /** The answers of this session a safety filter stopped, as its frames say it. */
  readonly safetyStops: ClaudeCodeStops;
  /**
   * The model this session runs on: what `launch` starts the query with, and, once it is
   * running, what the last `switchModel` the session acknowledged put it on.
   *
   * Mutable for `switchModel` and nothing else. Changed only after the control request
   * answered, so a refused switch leaves this naming the model the session is still on,
   * and a retry sends the request again rather than finding it already "done".
   */
  model: string;
  /**
   * The reasoning level this session runs at, or nothing for the model's own.
   *
   * Held with the rest of the session's configuration rather than applied on creation,
   * because `createSession` here starts nothing: the SDK's `query()` is what takes it, and
   * that call does not happen until the prompt arrives. Same reason `model` is here, and
   * mutable for the same reason too.
   */
  effort: EffortLevel | undefined;
  /**
   * A model switch was started and has not been seen through: a control request failed or
   * timed out after another had been sent, so the CLI may be on something {@link model}
   * and {@link effort} do not say.
   *
   * While it is set, `switchModel` sends both requests whatever the record says, because
   * the record is no longer evidence of what the session runs on. Cleared when a switch
   * completes.
   *
   * Only true because switches on one session never overlap; see {@link switching}.
   */
  switchUnsettled: boolean;
  /**
   * One permit, held by `switchModel` for the whole of a switch.
   *
   * {@link model}, {@link effort} and {@link switchUnsettled} are written one request at a
   * time, and two switches interleaving would write them in an order the CLI never saw: A
   * finishing could clear `switchUnsettled` while B's level was still unanswered, B then
   * timing out would leave the record claiming a settled level the CLI may not be at, and
   * the next switch to that level would be skipped. Taken in turn, the record follows the
   * order the requests reached the CLI, and the last one to fail is the last word.
   */
  readonly switching: Semaphore.Semaphore;
  readonly directory: string;
  /** Per-attempt MCP registrations. One session's, never another's. */
  readonly mcpServers: Record<string, McpServerConfig>;
  /**
   * Where the pump publishes. Created with the record, so nothing races a subscriber.
   *
   * Typed with `Cause.Done` in its error channel so the pump can *end* it when the session
   * stops: `Stream.fromQueue` then completes, and a subscriber learns the session is over
   * without having to be interrupted. A stream with no such signal stays open until the
   * consuming fiber is cancelled, so the supervisor is written for that weaker case and
   * simply finishes earlier here.
   */
  readonly narration: Queue.Queue<HarnessNarration, Cause.Done>;
  /**
   * Whether this session survives going idle and may be prompted again.
   *
   * From `createSession`'s `multiTurn`. A worker attempt and a planner round are `false`:
   * one prompt, one turn, and the pump closes the query when that turn's `result` arrives.
   * A goal conversation is `true` and the query is held open across turns, because the
   * operator may say something else at any time and a closed query cannot be prompted.
   */
  readonly multiTurn: boolean;
  /** From `createSession`'s `operatorQuestions`: whether {@link answerHook} is installed (A7-Q). */
  readonly operatorQuestions: boolean;
  /** From `createSession`'s `fetchesPages`: whether `WebFetch` is pre-approved. */
  readonly fetchesPages: boolean;
  /**
   * From `createSession`'s `readsOwnFolder`: whether a `reads` session keeps `Read`, for the
   * files bit put in its folder (the report reviewer; Follow-ups L).
   */
  readonly readsOwnFolder: boolean;
  /**
   * The read-only tools of the operator's MCP servers, as the CLI last listed them
   * ({@link readOnlyMcpHook}; round goaldef). Empty until a `reads` session calls one.
   */
  readOnlyMcpTools: ReadonlySet<string>;
  /** From `createSession`'s `permissions` (its role's entry); absent there is `preapproved`. */
  readonly permissions: RolePermissions;
  /** From `createSession`'s `systemPrompt`: appended to Claude Code's own (slice F). */
  readonly systemPrompt: string | undefined;
  /** From `createSession`'s `skills`: one local plugin each, at every launch (thin briefing). */
  readonly skills: readonly InstalledSkill[];
  /**
   * Whether this record stands for a session the CLI already has, to be **resumed**.
   *
   * From `createSession`'s `resume`. It changes exactly one thing, in `launch`: the query
   * is started with `resume: <id>` instead of `sessionId: <id>`. The SDK documents the two
   * as mutually exclusive unless forking, and refuses `sessionId` for an id that already has
   * turns ("already in use"), so a resumed session that passed both would fail at the one
   * call that matters.
   *
   * Everything else about the record is the same, which is the point: a resumed session gets
   * its MCP registration over the same control channel, publishes to the same narration
   * queue and settles through the same pump.
   */
  readonly resumed: boolean;
  /**
   * Completed by the pump at a `result` that leaves no turn open and no accepted message
   * unanswered (see {@link unanswered}).
   *
   * **Replaced, not reused, when an idle session accepts another message.** A `Deferred`
   * completes once, and a conversation's second turn needs a fresh one — otherwise
   * `waitForIdle` on turn two would return instantly with turn one's answer. Mutable for
   * that reason and no other; `waitForIdle` reads it at the moment it is called.
   */
  idle: Deferred.Deferred<void, HarnessFailure>;
  /**
   * Completed once, by the pump, the moment its `for await` over the query exits — an
   * error, a `break` or the iterator finishing — and by `closeSession`. Never failed.
   *
   * **Not {@link idle}**, which a multi-turn session completes at the end of every turn
   * while its query stays open. This one says the query's stream is over, and the record
   * has been marked {@link settling} by the time it completes.
   *
   * What `switchModel` waits on when a control request fails: SDK 0.3.310 rejects every
   * pending control request *before* the pump sees the stream end, so the request's
   * failure can be seen while the pump still thinks the session is live. See
   * `STREAM_END_GRACE`.
   */
  readonly ended: Deferred.Deferred<void>;
  /**
   * The driver uuids of the messages this session has accepted and no `result` has
   * answered yet, oldest first.
   *
   * With {@link turnOpen}, what "a turn is running" means here (DECISIONS.md §24.1,
   * consequence 4): `waitForIdle` settles, `sessionStatus` reads idle and Stop finds
   * nothing to interrupt only when no turn is open and nothing accepted is unanswered.
   *
   * **Answered by uuid, not counted.** This used to be a pair of counters — messages sent,
   * `result`s seen — and the CLI runs turns nobody sent: when a `run_in_background` task
   * finishes it queues a `<task-notification>` and runs a turn of its own, with its own
   * `result` (A6 F5's third review, seen live). The `result` count then overtook the sent
   * count for good, and every Stop after it answered "nothing was running" while a tool
   * ran. Every message is sent with a uuid, and the CLI lists on a `result` the uuids of
   * the messages that turn consumed (`user_message_uuids`, measured on 2.1.310), so a
   * turn nobody asked for answers nothing and a message folded into a running turn is
   * answered with it.
   */
  readonly unanswered: Set<string>;
  /**
   * The steers this session was sent that no frame has yet said it consumed, by their driver
   * uuid, each with the application's id for it (A6 U4).
   *
   * The CLI stamps its reply frames with `user_message_uuids`, the messages the turn has
   * consumed so far — a queued steer's uuid appears on the first frame of the turn that took
   * it, or of the running turn it was folded into. That first sighting is narrated as
   * `taken` ({@link takenNarration}) and the entry removed, so each is said once.
   */
  readonly untaken: Map<string, string>;
  /**
   * Each steer the CLI took **together with others**, by its driver uuid, to the uuids of
   * every steer of that take, oldest first (A6 U4 review 3). Written by
   * {@link takenNarration}; read by `messages` to name the stored entry.
   *
   * The CLI dequeues every steer waiting behind a turn at once (measured, CLI 2.1.310: two
   * dequeued in the same millisecond), names them all on the first frame of the turn that
   * reads them, and stores them as **one** `user` entry — their texts joined by a line break
   * — under the **last** one's uuid alone. Named by that uuid only, the earlier steers were
   * never found in the transcript, so a replay drew them a second time. On disk the entry
   * also lists the earlier steers' uuids (`mergedSendUuids`), but SDK 0.3.310's
   * `getSessionMessages` drops that field (measured), so the take is the only record of
   * the group this process can read. Kept for the session's life: a stored entry is read
   * again on every replay.
   */
  readonly takenTogether: Map<string, readonly string[]>;
  /**
   * The driver uuids of the steers this session was sent `priority: "now"` (a Send now, A6
   * U6 review 2), kept for the session's life. With {@link untaken}, what says a turn the
   * CLI ended with only its diagnostics was cut by one: see `cutBySendNow`.
   */
  readonly sentNow: Set<string>;
  /**
   * What the turn on the stream has shown since the last `result` (A6 U6 review 3), for
   * `cutBySendNow`: `wrote` — a main-thread `assistant` frame (a reply, a thought, a tool
   * call, however short: the CLI sends a cut block's frame too); `stopped` — the CLI's
   * interrupt marker (`[Request interrupted by user…]`), which says a Stop landed on this
   * turn and not on the one after it. Both cleared at every `result`.
   */
  readonly turnShown: { wrote: boolean; stopped: boolean };
  /**
   * A turn is running on the stream: a turn-opening frame (`system/init`, a main-thread
   * reply or tool result — never a subagent's, see `opensTurn`) has arrived since the last
   * `result`, which closes it. Read off the stream
   * because it is the only place a turn the CLI started itself shows up. See
   * {@link unanswered}.
   */
  turnOpen: boolean;
  /**
   * Whether this CLI has said which messages a turn answers — any frame carrying
   * `user_message_uuid(s)`. Until it has, a `result` naming no uuid answers the oldest
   * unanswered message, which is how a producer that predates the field pairs them; once
   * it has, such a `result` ends a turn nobody sent and answers nothing.
   */
  stamped: boolean;
  /**
   * The pump has decided this session is over and is on its way out.
   *
   * Set **synchronously**, in the same microtask as the check that decided it, and read
   * synchronously by `prompt` before it accepts a steer. That is what closes the one
   * window the supervisor's own claim cannot: between the pump reading
   * {@link unanswered} as empty and `closeSession` running there is an Effect boundary, and a
   * steer that landed in it would be queued into a session that is about to close and
   * reported as delivered.
   *
   * **Both sides have to be yield-free for that to be true**, which is a requirement on
   * `prompt` rather than on this field: a review found a `yield* Deferred.isDone(...)`
   * between the read and the message being added to {@link unanswered}, which is a fiber suspension point and left
   * the window open. `prompt` now uses `Deferred.isDoneUnsafe` and carries the reasoning at
   * the line.
   *
   * Written by the pump only: when it decides a single-turn session is done, before its
   * `break`, and on every exit from its `for await`, before it completes {@link ended}.
   * Read by `prompt`, to refuse a steer, and by `switchModel`'s `gone()`, to answer a
   * switch that lost its query as not found rather than uncertain.
   */
  settling: boolean;
  /** The application message ids this session has accepted, so a retry delivers once. */
  readonly deliveredIds: Set<string>;
  /**
   * The driver uuids of the messages sent under a slot (`PromptDelivery.slot`): bit's own
   * messages, which a Stop withdraws while they are still {@link untaken} (PC fix 2,
   * R2-3). Kept for the session's life; only one still untaken is ever acted on.
   */
  readonly slotted: Set<string>;
  /**
   * A Stop landed on a turn of this session and nothing but bit's own messages has come
   * since (PC fix 2, R2-3): a message with a slot is not taken in (`delivered: false`) — on
   * this harness it would open a turn of its own, which is the Stop undone. Set by
   * `interruptSession`; cleared by the next message without a slot, the operator's or one
   * of bit's ordinary ones.
   */
  stopHoldsSlots: boolean;
  /** The live query, once {@link prompt} has launched one. */
  query: HarnessQuery | undefined;
  /** Releases the held-back prompt once the MCP registration is in place. */
  release: (() => void) | undefined;
  /** Pushes one more message into the live input iterable. Set by `launch`. */
  offer: ((message: SDKUserMessage) => void) | undefined;
  /** Wakes the input iterable when it is parked on an empty queue. Set by `launch`. */
  wake: (() => void) | undefined;
  /** The harness's own terminal answer, as the pump read it off a `result` message. */
  outcome: TerminalOutcome | undefined;
  /** Estimated cost in USD, from the last `result`. Reported, never acted on. */
  cost: number | undefined;
  tokens: Record<string, unknown> | undefined;
  /**
   * What this session's model takes, once the control request has answered.
   *
   * On the session and not on the model view, because that is where the fact lives: see
   * {@link HarnessQuery.getContextUsage}. `undefined` until it answers, and `undefined`
   * forever if it does not — the meter then shows tokens with no percentage, which is the
   * accurate rendering of "we do not know the window".
   */
  contextLimit: number | undefined;
  /**
   * The id of the last model call seen on this stream.
   *
   * **The join between a call and its own output count.** An `assistant` frame's
   * `output_tokens` is the `message_start` snapshot and is stale; the true figure arrives
   * at turn end in `result.usage.iterations[0]`, which carries **no message id at all**
   * (checked against the probe's raw frames). So the only thing that can attribute that
   * figure to a call is the stream's own order, which is what this remembers.
   *
   * Nothing is guessed when it is absent: a `result` on a stream that produced no
   * `assistant` frame states no usage rather than inventing a call to hang it on.
   */
  lastCallId: string | undefined;
  /**
   * The model of the call {@link lastCallId} names (`message.model`, as the API spells it:
   * `claude-haiku-4-5-20251001`), or `undefined` before one (A6 U9 review 2): what the
   * turn's `result` usage is labelled with. Set from the same `assistant` frame as that id,
   * so the two always describe one call. Subagents' calls never set it ({@link fromSubagent}).
   */
  lastCallModel: string | undefined;
  /**
   * The main-thread calls this stream has seen, newest last, each as its prompt side and
   * model: **what labels `getContextUsage().apiUsage`** (A6 U9 review 3), which is a call's
   * usage and names no model.
   *
   * **Matched by figure, not by recency.** The answer's own `model` is the session's now, and
   * `apiUsage` lags both a switch and the next call's start: it moves only around the call's
   * first `assistant` frame, about 0.6 s after its `message_start` (measured, CLI 2.1.310),
   * so labelling it with the newest call's model put a sonnet-5 figure under haiku-4-5 in
   * that gap. Its prompt side — uncached input, cache write, cache read — is the call's from
   * its `message_start` on and never moves; only its output side grows (6 at the first
   * frame, 324 at the end, measured). So a figure is labelled with the call whose prompt side
   * it equals, and with nothing when no call seen matches. Recorded from `message_start` and
   * `assistant` frames alike: both carry that call's prompt side under its own model, and the
   * earlier one covers an answer that has moved before this stream has read the frame.
   * And from the main thread's `message_delta`: a provider behind an Anthropic-compatible
   * endpoint may state the prompt side only there (z.ai sends zeros on the other two,
   * measured in slice 1's re-check), and its `apiUsage` equals that figure.
   */
  calls: CallSeen[];
  /**
   * The main thread's block being streamed, from its `stream_event` frames (A6 F8).
   *
   * **How a finished block finds its stream index.** A delta's `blockId` is the call's
   * `message.id` and the content block's `index`, but a delta frame carries only the index
   * and the CLI's finished `assistant` frame carries only the message: it splits one call
   * into one frame per block, each holding that block alone at position 0 (measured on
   * 2.1.310). So the stream's own order joins them, as {@link lastCallId} joins a `result`
   * to its call: `message_start` names the message, `content_block_start` the block, and
   * the Messages API streams one block at a time, start to stop. The CLI sends a block's
   * `assistant` frame after its last delta and before its `content_block_stop` — before the
   * next block can start — so the block started last is the one a main-thread `assistant`
   * frame of the same message finishes, whichever side of the stop it lands.
   *
   * Only the main thread sets it ({@link fromSubagent}), and a frame it does not fit — a
   * subagent's, another message's, a block of another kind, a frame holding several blocks
   * — gets no `blockId` rather than a wrong one. Empty on a session that asked for no
   * partial messages, whose finished blocks therefore carry none. Kept until the next
   * `message_start`, never cleared by a stop, so a late `assistant` frame still finds it.
   */
  streamed: StreamedBlock;
  /**
   * The sub-agents this session's agent started, by the calling `Agent` call's id, so a
   * later frame — the call's result, the task's notification — can say which one ended
   * and be narrated as its {@link SubagentState} (A6 U14). See {@link SubagentCalls}.
   */
  readonly subagents: SubagentCalls;
  /**
   * The `AskUserQuestion` calls this session's CLI is waiting on the operator for, by
   * tool-use id (A7-Q): what {@link answerHook} parked, until the operator answers or
   * dismisses one, a Stop withdraws it, or the session ends. In this process's memory and
   * nowhere else, because that is where the CLI's request is: a CLI that exits takes it.
   */
  readonly questions: Map<string, HeldQuestion>;
  /**
   * Set by {@link interruptSession}, so the outcome is `interrupted` and not `failed`.
   * Cleared at the next `result` on a multi-turn session, whose query outlives the turn.
   *
   * Set only while {@link turnOpen} or {@link unanswered} says a turn is running, both of
   * which only a `result` ends — so that `result` is always coming, and is the turn's own.
   * A frame that opened a turn no `result` closes would let this outlive it and mark the
   * operator's next turn interrupted (A6 F5's fourth review: a background subagent's).
   */
  interrupted: boolean;
  /**
   * A `compact_boundary` the stream showed whose summary has not followed yet (findings loop
   * PC): the compaction's id and trigger, held for the one frame it takes the CLI to send
   * the summary — the synthetic `user` frame right after it (measured, CLI 2.1.334: the same
   * millisecond) — so the live *compacted* marker carries the summary as a replay's does.
   */
  pendingCompaction:
    { id: string; trigger: string; postTokens: number | undefined } | undefined;
  /**
   * The {@link interrupted} this turn holds was moved on to it from the turn before, which
   * a Send now cut before the Stop reached it (A6 U6 review 3, see `cutBySendNow`). The CLI
   * stops the turn the Send now opens (measured), but should it ever let that turn finish,
   * a `success` with no interrupt marker in it is what it is: answered, not stopped.
   */
  interruptMoved: boolean;
  /**
   * The tasks the CLI has started and not yet said are over, by `task_id`, with their
   * `task_type` (`local_agent`, `local_bash`, …): added at `system/task_started`, removed
   * at that task's `system/task_notification`, whatever its status (A6 F5's fifth review).
   *
   * What makes background work visible. A `run_in_background` subagent or shell outlives
   * the turn that started it, and no `result` covers it, so {@link turnOpen} cannot say it
   * is running — a Stop then answered "nothing was running" while a background agent went
   * on to act. Every task 2.1.310 starts is bracketed by the two frames (measured), so the
   * pair is the whole of it. Ambient tasks (the CLI's own housekeeping, `ambient: true`)
   * are not activity and are not kept.
   *
   * Each entry keeps the `run_id` of the run it was last started as. A resumed task keeps
   * its `task_id` and gets a new `run_id`, and a frame naming a run that sorts before the
   * one held is late (SDK 0.3.310, `SDKTaskNotificationMessage.run_id`): a late
   * notification from an earlier run must not end the run still going, or a Stop would
   * answer "nothing was running" while it acts. See {@link trackTask}.
   */
  readonly tasks: Map<string, TrackedTask>;
  /**
   * Whether the agent has set itself a wake-up (`CronCreate`, `ScheduleWakeup`) that has not
   * fired: the CLI keeps it in its own memory, so it goes with the process
   * ({@link wakeUpHooks}, `SessionStatus.outstanding`).
   */
  wakeUpSet: boolean;
  /**
   * The background sub-agents this process stopped on their own (`stopSubagent`, a card's
   * Stop), by task id, until a turn opens that their notification is in: the turn the CLI
   * opens to tell the agent (A7-S Step 0). What Stop all reads to arm {@link quellFor}.
   */
  readonly stoppedHere: Set<string>;
  /**
   * The background tasks whose `task_notification` has arrived since a turn last opened, by
   * task id: what the next turn the CLI opens on its own is about (A7-S review 2).
   *
   * Measured (CLI 2.1.310, haiku, fix round 2): a notification turn's first frame is a bare
   * `system/init` — no `origin`, no task id, nothing of the notification's — and it comes
   * 60–100 ms after the task's `task_notification`, or, when a turn was running, after
   * that turn's `result`. So the notifications between two turn openings are what the
   * second one is about. Emptied at every turn opening, the operator's included.
   */
  readonly notified: Set<string>;
  /**
   * The tasks a Stop all armed a quell for: the stopped sub-agents ({@link stoppedHere}) and
   * every background task running as it armed, which its Stop then stops (A7-S review 3).
   * The CLI's own turn about them is stopped as it opens, once, and only if it is about
   * nothing else ({@link notified}). An entry goes when its turn opens or when its task
   * ends other than `stopped`, and all go at {@link quellUntil} or when the operator's next
   * message is accepted.
   */
  readonly quellFor: Set<string>;
  /**
   * Until when, in `Date.now()` milliseconds, {@link quellFor} holds; 0 when not armed.
   * Armed by Stop all (`stopSubagents`) while {@link stoppedHere} holds a sub-agent or a
   * background task runs (A7-S reviews 1 and 3): a stopped sub-agent's notification turn
   * was still to come after the Stop all, ~2.5 s later, and the agent answered about it. A bound, not the rule: before review 2 it was the
   * whole rule, and a timer the operator asked for after the Stop all had its own
   * notification turn stopped 4.4 s later.
   */
  quellUntil: number;
  /** The query has been closed; nothing more will arrive. */
  closed: boolean;
  /**
   * When, in `Date.now()` milliseconds, this process closed the query, which takes the CLI
   * and every sub-agent in it down: the time a sub-agent still running then stopped at
   * (A7-S review 2), for its card. Undefined while open.
   */
  closedAt: number | undefined;
  /**
   * The CLI subprocess, once the SDK has had this harness spawn it (`spawnOwnedCli`).
   *
   * Owned here rather than left to the SDK so that ending a session can stop it *now*:
   * `Query.close()` only ends the CLI's stdin and signals it 2 s later, and a CLI given
   * that long finishes the step it is on — a review watched one run a tool 0.93 s after its
   * session was ended (A6 F5). Undefined until the query spawns, and for a session never
   * prompted.
   */
  cli: OwnedCli | undefined;
  /**
   * The last {@link STDERR_TAIL} characters the CLI wrote to stderr.
   *
   * The SDK appends a stderr tail to "process exited with code N" only from a CLI it
   * spawned itself, and this harness spawns it (`spawnOwnedCli`), so the tail is kept here
   * instead: logged when the CLI exits non-zero, and added to the stream's failure.
   */
  stderrTail: string;
  /** The CLI exited with a non-zero code of its own; the stream's failure carries the tail. */
  cliFailed: boolean;
  /**
   * How the CLI exited — its signal, or `code N` — once it has, for the line a death
   * mid-turn puts in the thread ({@link processExitMessage}). Undefined while it runs.
   */
  cliExit: string | undefined;
}

/**
 * The CLI process one session runs in, spawned by this harness in a process group of its
 * own, so the tool processes it starts can be stopped with it.
 *
 * Its `tree` is **kept current while the CLI lives**, re-read every `cliTreeRefresh`, not
 * only when a stop starts (A6 F5's fourth review): a tool the CLI starts in a session of its
 * own is reparented the moment the CLI dies, and a tree read only after that — a crash, an
 * OOM kill — could no longer find it. What the last read saw is stopped at the exit.
 */
interface OwnedCli extends ContainedCli {
  /**
   * The stop under way, if one is. A second asker — `endSession` arriving while the exit
   * handler stops what a dead CLI left — waits for it rather than starting another, so
   * "gone when the end returns" still holds and the tree is not read twice per poll.
   */
  stopping: Deferred.Deferred<void> | undefined;
  /**
   * bit signalled this CLI itself — a stop or a forced end — so its exit, by whatever
   * signal, is the one asked for and never reported as a harness failure (er fix 1, M1).
   */
  stopAsked: boolean;
}

/** One entry of {@link SessionRecord.tasks}. */
interface TrackedTask {
  /** The CLI's `task_type` (`local_agent`, `local_bash`, …), or `unknown`. */
  readonly type: string;
  /**
   * `task_started`'s `is_backgrounded`: a background task's notification opens a turn of
   * the CLI's own when no turn is running (see {@link SessionRecord.notified}).
   */
  readonly background: boolean;
  /** The run this entry is, when the CLI named one: absent from CLIs that predate it. */
  readonly runId: string | undefined;
}

/** How much of a CLI's stderr is kept, from the end, for the failure it may explain. */
const STDERR_TAIL = 4_096;

/**
 * One model of a configured instance's catalogue (`harness/instanceConfig.ts`): the id a
 * run asks with, what a screen calls it, and how the CLI's frames spell it.
 */
export interface ClaudeCodeModelConfig {
  readonly id: string;
  readonly label?: string;
  readonly reportedAs?: string;
}

/** What a caller may vary about this harness. */
export interface ClaudeCodeHarnessOptions {
  /**
   * The instance this harness is (`harness/instanceConfig.ts`). Absent: the stock
   * instance, `claude-code`, named "Claude Code" — the only one before instances could be
   * configured.
   */
  readonly instanceId?: InstanceId;
  /** For the picker and the model chip. Defaults to "Claude Code". */
  readonly displayName?: string;
  /**
   * The instance's `CLAUDE_CONFIG_DIR`: its login or provider settings, and its
   * transcripts. Set on every CLI this instance spawns, and the reason every history read
   * runs in a child process ({@link workerHistorySdk}). Absent: the CLI and the in-process
   * history readers use whatever this server's own environment says, as before.
   */
  readonly configDir?: string;
  /**
   * The catalogue, when the instance has its own (an aliasing provider's `opus`/`sonnet`):
   * the operator's, offered with the levels the CLI gives each. Absent: the models are the
   * CLI's answer ({@link claudeCodeOfferedModels}).
   */
  readonly models?: readonly ClaudeCodeModelConfig[];
  /** The label provenance records as the provider. Defaults to `anthropic`. */
  readonly provider?: string;
  /**
   * `CLAUDE_CODE_MAX_RETRIES` for every CLI this instance spawns. Absent: the CLI's own
   * default (ten, with backoff, measured at over three minutes against a refusing
   * provider).
   */
  readonly maxRetries?: number;
  /**
   * Where the provider names this instance's sessions reported are kept across restarts
   * (`learnedModelNames.ts`, follow-ups A review M2). Absent: they are known to this
   * process only.
   */
  readonly learnedModelNamesFile?: string;
  /** The model a run gets when it names none. */
  readonly defaultModel?: string;
  /** Swapped out by tests. Defaults to {@link liveClaudeCodeSdk}. */
  readonly sdk?: ClaudeCodeSdk;
  /**
   * Asks the instance's CLI which models it knows and the levels each takes, whenever bit
   * needs the list (fup, item 1: {@link claudeCodeEffortDescriptor},
   * {@link claudeCodeOfferedModels}). **Absent: never asked**, and the catalogue is unread
   * — there is no default, so a test can never start a real CLI by leaving this out (fun
   * fix 1, H1). The server passes {@link liveClaudeCodeModelLister}.
   */
  readonly modelLister?: ClaudeCodeModelLister;
  /**
   * How long one ask of {@link modelLister} may take; the CLI it started is stopped at the
   * end either way. Defaults to {@link SUPPORTED_MODELS_TIMEOUT}; tests shorten it.
   */
  readonly modelListTimeout?: Duration.Input;
  /**
   * How long one answer of {@link modelLister} is reused. Defaults to
   * {@link CLAUDE_CODE_MODELS_REUSE}; tests shorten it.
   */
  readonly modelListReuse?: Duration.Input;
  /**
   * How long an answered probe's CLI is given to exit by itself before it is stopped
   * (fur, item 5). Defaults to {@link MODEL_PROBE_EXIT_GRACE}; tests shorten it.
   */
  readonly modelListExitGrace?: Duration.Input;
  /**
   * How long a control request to a live session may take.
   *
   * Bounds *our* ask, not the worker. It covers `setMcpServers` and the other control
   * requests, round trips to a subprocess that may be wedged; none ever decides an outcome.
   * A Stop's `interrupt()` and `stopTask` have shorter bounds of their own
   * ({@link DEFAULT_INTERRUPT_TIMEOUT}, {@link DEFAULT_TASK_STOP_TIMEOUT}).
   */
  readonly controlTimeout?: Duration.Input;
  /**
   * How long an ended session's CLI is given after `SIGTERM`, then after `SIGKILL`, before
   * `endSession` reports it survived. Tests shorten it.
   */
  readonly cliStopBounds?: StopBounds;
  /**
   * How often, in milliseconds, a live CLI's process tree is re-read, so that what it
   * started is known before it can be orphaned. Tests shorten it.
   */
  readonly cliTreeRefresh?: number;
  /**
   * Whether each CLI starts in a systemd user scope of its own (`userScopes.ts`), as the
   * server's startup probe found it, under this harness's own prefix (`bit-cc-<server>-`).
   * Absent: no scope, the process-tree tracker alone, as before — for tests of that path.
   *
   * Why (phase B review 2, M1): a CLI does not exit on its stdin's EOF in the middle of a
   * turn, so after a lone `SIGKILL` of the server it ran its tool to the end and went on
   * with the turn, unsupervised, for 10+ minutes. The scope's watcher ends it with the
   * server instead, about 1.5 s after.
   */
  readonly containment?: ScopeAvailability;
  /**
   * The cap on each CLI's scope, in systemd's spelling (`2G`), as Pi's (`piClient.ts`):
   * the CLI and everything it starts, with no swap, the scope stopped whole when the kernel
   * kills anything in it for memory. Absent: no cap. Only with {@link containment}: a CLI
   * outside a scope sits in the server's own cgroup.
   */
  readonly memoryMax?: string;
  /**
   * The owned-process record directory (`ownedProcesses.ts`): every CLI is recorded there
   * while it runs, so the next boot's reaper ends one this server left behind (a
   * `bun --watch` restart, or no user scope to end it). Absent: none recorded.
   */
  readonly recordDirectory?: string;
  /**
   * The pid whose exit ends a CLI's scope: this server's. Tests pass a stand-in's, since a
   * test cannot kill its own process. Defaults to `process.pid`.
   */
  readonly serverPid?: number;
  /**
   * How long after a Stop all, in milliseconds, a turn the CLI opens on its own about a
   * sub-agent a card's Stop stopped is stopped too. Defaults to
   * {@link DEFAULT_NOTIFICATION_QUELL_MILLIS}; tests shorten it.
   */
  readonly notificationQuellMillis?: number;
  /**
   * How long one `stopTask` may take when a Stop asks it of a background task. Defaults to
   * {@link DEFAULT_TASK_STOP_TIMEOUT}; tests shorten it.
   */
  readonly taskStopTimeout?: Duration.Input;
  /**
   * How long a Stop waits, in milliseconds, for the tasks it stopped to say so. Defaults to
   * {@link TASK_STOP_SETTLE_MILLIS}; tests shorten it.
   */
  readonly taskStopSettleMillis?: number;
  /**
   * How long a Stop waits for the CLI to acknowledge its `interrupt()`. Defaults to
   * {@link DEFAULT_INTERRUPT_TIMEOUT}; tests shorten it.
   */
  readonly interruptTimeout?: Duration.Input;
}

const DEFAULT_CONTROL_TIMEOUT: Duration.Input = "30 seconds";

/**
 * How long a Stop waits for one background task's `stopTask` to be acknowledged.
 *
 * Its own bound, much shorter than {@link DEFAULT_CONTROL_TIMEOUT}, because a Stop asks
 * every listed task at once and waits for all of them: the worker and planner supervisors
 * give the whole `interruptSession` 10 s (`SETTLEMENT_ASK_TIMEOUT`), so one task that never
 * answers must not be allowed 30 s of it. 2.1.310 reports a shell stopped within 10 ms of
 * its `stopTask` (measured, at `interruptSession`), so 3 s is generous; a task whose ask runs out
 * is logged and, still listed, reported as possibly running — never as stopped.
 */
const DEFAULT_TASK_STOP_TIMEOUT: Duration.Input = "3 seconds";

/**
 * How long a Stop waits for the CLI to acknowledge its `interrupt()` before closing the
 * query and stopping the CLI instead.
 *
 * Its own bound, not {@link DEFAULT_CONTROL_TIMEOUT}, for the reason
 * {@link DEFAULT_TASK_STOP_TIMEOUT} has one: the worker and planner supervisors give the
 * whole `interruptSession` 10 s (`SETTLEMENT_ASK_TIMEOUT`) and abandon it after that. Under
 * the 30 s control timeout a CLI that never acknowledged was still being waited on when the
 * supervisor gave up, so the forced close that follows a refused interrupt never ran and
 * the CLI kept going. Both worst cases fit inside those 10 s: an interrupt never
 * acknowledged takes this 3 s, then at most {@link DEFAULT_CLI_STOP_BOUNDS}' 2 s to end the
 * CLI, about 5 s; an acknowledged interrupt followed by `stopTask`s takes this 3 s, plus
 * {@link DEFAULT_TASK_STOP_TIMEOUT}'s 3 s for the asks (made at once), plus
 * {@link TASK_STOP_SETTLE_MILLIS}' 2 s for the tasks to say they are over, 8 s. 2.1.310
 * acknowledges an interrupt in ~20 ms (measured, at `interruptSession`), so a CLI that
 * takes 3 s is one this process can no longer steer.
 */
export const DEFAULT_INTERRUPT_TIMEOUT: Duration.Input = "3 seconds";

/**
 * An ended CLI's bounds: a second after `SIGTERM`, a second after `SIGKILL`.
 *
 * Short, because `endSession` is on the close path of an operator's End and of shutdown,
 * and long enough for a CLI that handles `SIGTERM` to exit on its own — it does in tens of
 * milliseconds. Nothing of it can write to bit in the meantime: an ended session's MCP
 * credential goes with its scope, and its writes are refused from the moment the spine ends
 * it. (Until 2026-11-06 the policy gate refused its other tool calls too; it was removed at
 * the operator's request, so a command the CLI has already started may run on in that
 * second.)
 *
 * Polled every 25 ms, not faster: every look reads all of procfs, a few milliseconds of
 * blocked event loop with a few hundred processes on the machine, and a shutdown stops
 * every CLI at once (A6 F5's fourth review). 25 ms still gives a tool started during the
 * grace dozens of looks to be found in.
 */
export const DEFAULT_CLI_STOP_BOUNDS: StopBounds = {
  terminateGrace: 1_000,
  killGrace: 1_000,
  poll: 25,
};

/**
 * A live CLI's tree is re-read once a second: one procfs read, a few milliseconds, per CLI
 * per second. A tool started and orphaned inside the same second is the window left, and
 * past it only a cgroup per CLI contains everything — the operator decision recorded in
 * the A6 breakdown.
 */
const DEFAULT_CLI_TREE_REFRESH = 1_000;

/**
 * How long a Stop all keeps stopping the turns the CLI opens on its own, when a card's Stop
 * had stopped a background sub-agent before it (A7-S review 1). Measured on 2.1.310
 * (haiku, review 1): a card Stop during a running turn, then Stop all, and the CLI opened
 * the stopped task's notification turn ~2.5 s after the Stop all. Four times that: a turn
 * opened later than this runs. The operator's own message is never stopped by it (see
 * `pump`), and nothing else is left to notify — Stop all stopped every task — so a longer
 * window costs nothing but a wider bound.
 */
const DEFAULT_NOTIFICATION_QUELL_MILLIS = 10_000;

/**
 * How long `switchModel` waits, after a control request **failed** (not timed out), for
 * the pump to report that the query's stream ended, before deciding whether the failure
 * was the session going away.
 *
 * What the wait covers, in SDK 0.3.310: when the CLI's output ends, `Query.readMessages`
 * finishes the message stream (`inputStream.error(e)`, or `done()` on a clean exit) and
 * calls `cleanup(e)`, whose `performCleanup` rejects every pending control request at
 * once. The pump does not see the end then. It reads through `readSdkMessages`, whose
 * `finally { await this.cleanup() }` holds the end back until `performCleanup` has
 * finished — and that awaits `Promise.race([transport.waitForExit(), 2000 ms])`. For a
 * CLI that has already exited, crashed or not, `waitForExit` settles at once and the
 * pump sees the end milliseconds after the request failed. If cleanup starts while the
 * process is still alive, the pump can be held for up to the full **2 s**, past this
 * bound: the switch then reports a plain transport failure ("uncertain") for a session
 * that is in fact closing. That is rare, and a retry gets the 404.
 *
 * Not raised to cover that 2 s, because the bound is paid in full by a request the CLI
 * refused on a session that stays live, which is reported this much later — 250 ms
 * beside a `setModel` round trip of about a second (the probe's 1.0–1.2 s) is not
 * something a caller notices; 2 s would be. A timeout does not wait: the control bound
 * has already been spent, and a session that does not answer for that long is not one
 * that closed a moment ago.
 */
const STREAM_END_GRACE: Duration.Input = "250 millis";

/**
 * Which Claude Code build this harness will actually run.
 *
 * Read from the SDK package's own manifest rather than written down here, so an upgrade
 * cannot leave the instance reporting a version somebody noted once. `claudeCodeVersion`
 * is the CLI build the SDK carries and spawns, which is the thing that runs the session —
 * the SDK's own `version` is a different number and would be the wrong answer to "which
 * build ran this".
 *
 * `import.meta.resolve` rather than importing the manifest: the package's `exports` map
 * does not publish `./package.json`, so a direct import would not resolve. A failure here
 * is reported as `unknown`, because a version string is diagnostics and must not be able
 * to stop a harness from being built.
 */
const sdkClaudeCodeVersion = Effect.gen(function* () {
  const read = yield* Effect.result(
    Effect.tryPromise(() =>
      Bun.file(
        new URL(
          "package.json",
          import.meta.resolve("@anthropic-ai/claude-agent-sdk"),
        ),
      ).json(),
    ),
  );
  if (read._tag === "Failure") return "unknown";
  const manifest = (read.success ?? {}) as { claudeCodeVersion?: unknown };
  return typeof manifest.claudeCodeVersion === "string"
    ? manifest.claudeCodeVersion
    : "unknown";
});

const transport = (
  operation: string,
  detail: string,
  options?: { readonly tag?: string; readonly status?: number },
): HarnessTransportError =>
  new HarnessTransportError({
    operation,
    status: options?.status,
    tag: options?.tag ?? "ClaudeCodeError",
    detail,
    cause: detail,
  });

/** `JSON.stringify` that answers with something for a value it cannot serialise. */
const asJson = (value: unknown): string => {
  try {
    return JSON.stringify(value) ?? "";
  } catch {
    // A tool input the SDK handed us that will not serialise. The call still happened and
    // still has to appear, so it appears with its arguments unavailable rather than not.
    return "";
  }
};

/**
 * One `tool_result` block's content, as one string.
 *
 * The Messages API allows the block's `content` to be a bare string or a list of blocks,
 * so both are read. A block kind with no text — an image result — is named rather than
 * dropped, because "the tool answered with an image" is not "the tool answered nothing".
 */
const resultText = (value: unknown): string => {
  if (typeof value === "string") return value;
  if (!Array.isArray(value)) return "";
  return value
    .map((part) => {
      const record = (part ?? {}) as { type?: unknown; text?: unknown };
      if (typeof record.text === "string") return record.text;
      return typeof record.type === "string" ? `[${record.type}]` : "";
    })
    .filter((text) => text !== "")
    .join("\n");
};

/**
 * What this application reads one SDK message as — zero, one or several entries.
 *
 * **Several, because one SDK message is several moments.** An `assistant` message's
 * `message.content` is a list of blocks, and a turn that says something and then calls two
 * tools arrives as one message holding a `text` block and two `tool_use` blocks
 * (`@anthropic-ai/claude-agent-sdk@0.3.310`'s `SDKAssistantMessage.message: BetaMessage`).
 * Reducing that to one entry would mean choosing which of the three to show, so this
 * returns a list and the caller offers each.
 *
 * The block kinds read, and where each comes from:
 *
 * - `assistant` → `text` blocks become `reply`, `tool_use` blocks (`{ id, name, input }`)
 *   become `toolCall`, `thinking` blocks become `thinking`. All three are complete when
 *   they arrive. A `reply` or `thinking` the stream wrote first carries that stream's
 *   `blockId` ({@link finishedBlockKey}), so it ends and replaces its partials.
 * - `stream_event` → a main-thread `text_delta` or `thinking_delta` becomes a `delta`
 *   ({@link narrateStreamEvent}); every other stream frame narrates **nothing**. Only a
 *   conversation asks for these frames (`includePartialMessages`, A6 F8).
 * - `assistant` → one `usage` entry as well, from `message.usage`. See
 *   {@link usageOfAssistant} for why its output count is omitted rather than reported, and
 *   why several frames of one call carrying the same figures is correct here.
 * - `result` → one `usage` entry from `usage.iterations[0]`, which is the last call alone
 *   and is the only exact output count that needs neither partial messages nor a second
 *   request. The `result`'s own `usage` is a **per-turn sum** and is never read for this.
 * - `user` → `tool_result` blocks (`{ tool_use_id, content, is_error }`) become
 *   `toolResult`. A tool's output comes back as a *user* message because that is how the
 *   Messages API carries it, which reads oddly and is the SDK's shape rather than ours.
 * - everything else → one `opaque` entry, so the stream's shape and the supervisor's
 *   outcome watch are unchanged by this mapping. `stream_event` and `system/thinking_tokens`
 *   are the exceptions, narrating nothing. A `stream_event`:
 *   one call streams hundreds of frames — a `tool_use` block's input arrives as
 *   `input_json_delta`s — and an `opaque` entry for each would crowd a conversation's
 *   sliding narration bus (`run/narration.ts`) with entries nothing renders. None of them
 *   carries an outcome; the `result` still does.
 *
 * **`toolResult.tool` is `undefined` here, and it is not an oversight.** A `tool_result`
 * block names the call it answers (`tool_use_id`) and not the tool, and the id is enough
 * for a reader to pair it with the `toolCall` entry that *does* carry the name. Keeping a
 * map from id to name across the stream would buy nothing: the arguments and the name
 * arrive together.
 *
 * `type` is the SDK's own message type, verbatim and unmapped, for the reason the
 * interface gives: the vocabulary belongs to the harness. It is coarse — `assistant`,
 * `user`, `result`, `system` — and another harness's is not, a real difference the seam
 * absorbs by not promising a vocabulary at all. Every entry
 * derived from one message carries that one `type`.
 *
 * `sequence` is `undefined` because there is no cursor to carry: the SDK's stream is not
 * resumable from a position, which is exactly why that field is optional on the interface.
 *
 * `at` is receipt time. The SDK messages carry no timestamp of their own, so this is when
 * *we* saw it — stated rather than implied, because a consumer comparing it against a
 * harness's own stored time is comparing two different clocks.
 *
 * The `outcome` is carried on the **last** entry of the list, and only `result` messages
 * have one, so the question of which of several entries states it does not arise.
 */
/** A finite number, or zero for anything else. The usage fields read defensively. */
const count = (value: unknown): number =>
  typeof value === "number" && Number.isFinite(value) ? value : 0;

/**
 * The prompt side of one call, from either an `assistant` frame's usage or an iteration.
 *
 * The three fields are disjoint parts of what was sent, so this is their sum: the uncached
 * remainder, the cached prefix that was read, and whatever was written to the cache. The
 * input side of an `assistant` frame is **exact** — it is only the output side that is a
 * snapshot — which is what makes a meter possible without partial messages.
 */
const promptTokensOf = (usage: unknown): number => {
  const record = (usage ?? {}) as Record<string, unknown>;
  return (
    count(record["input_tokens"]) +
    count(record["cache_read_input_tokens"]) +
    count(record["cache_creation_input_tokens"])
  );
};

/**
 * Whether this frame came from a **subagent** rather than from the session's own loop.
 *
 * `parent_tool_use_id` is the `Task` call a forwarded subagent frame is nested under; it is
 * `null` on every frame of the main loop (`null` on all eight of DECISIONS.md §24.4's
 * captures, which ran no subagent).
 *
 * **Read first from the SDK's documentation** — `sdk.d.ts:3686`: "`parent_tool_use_id` is
 * non-null when the message was produced inside a subagent started by that tool_use" — and
 * since **measured** (A6 U14, CLI 2.1.310, `testdata/claude-code-subagents/`): a
 * foreground and a background `Agent` call each had their prompt, thinking and reply
 * forwarded as frames carrying the call's id, those frames carried `message.usage` of their
 * own, and every main-thread frame carried `null`. The guard excludes such a frame before
 * any usage is read, and `narrate` drops it whole.
 *
 * **It matters because this build pins `forwardSubagentText: true`** — without it a
 * subagent's text and thinking never reach the stream — and nothing refuses a `Task` call
 * (the operator's settings may allow it, and there is no policy gate since 2026-11-06), so
 * one is reachable on any run. A subagent has its own
 * context: its prompt size is not this session's, and a meter that took its newest frame
 * would change subject without saying so, which is the one defect this meter is not allowed
 * to have.
 */
const fromSubagent = (message: SDKMessage): boolean =>
  (message as { parent_tool_use_id?: unknown }).parent_tool_use_id != null;

/**
 * One `assistant` frame's usage entry, or nothing if it is not a measurement of this
 * session.
 *
 * **`outputTokens` is deliberately `undefined` here.** The usage on an `assistant` frame is
 * the `message_start` snapshot: DECISIONS.md §24.4 measured a call that produced 16 output
 * tokens reporting `output_tokens: 1`, and one that produced 153 reporting 2, with partial
 * messages both on and off. Publishing that would be a precise-looking number that is wrong
 * by two orders of magnitude, so the field is left unstated until the `result` states it.
 *
 * Several frames of one call each produce one of these, with the same id and the same
 * figures, because one API call arrives as one frame per content block. That is not
 * de-duplicated here — this function is called from a stateless mapping and a reader keys
 * the latest per `callId` — and it is harmless precisely because nothing sums them.
 *
 * **A subagent's frame produces no entry at all** ({@link fromSubagent}), and the harness's
 * own accounting agrees that this is the right unit: the SDK documents `result.usage` as
 * "MAIN AGENT LOOP ONLY — excludes Task subagent, sidechain, and auxiliary model calls", so
 * the `iterations` this driver's output count comes from describe main-loop calls. Letting a
 * subagent's frame set {@link SessionRecord.lastCallId} would hang that output count on a
 * call it is not about. Its text and thinking narrate nothing either since A6 U14: the
 * frame is dropped before this is reached, and its call is narrated as one entry
 * (`SubagentState`).
 */
const usageOfAssistant = (
  message: SDKMessage,
  contextLimit: number | undefined,
): NarrationDetail | undefined => {
  if (fromSubagent(message)) return undefined;
  const envelope = (message as { message?: { id?: unknown; usage?: unknown } })
    .message;
  const callId = envelope?.id;
  if (typeof callId !== "string") return undefined;
  return {
    _tag: "usage",
    callId,
    promptTokens: promptTokensOf(envelope?.usage),
    outputTokens: undefined,
    contextLimit,
    model: modelOfMessage(envelope),
    // Claude Code states no compaction threshold this build has measured. Its context
    // breakdown carries `autocompact_buffer` and `compact_buffer` categories, so one
    // exists; deriving a number from a policy nobody measured is what
    // `HarnessModelView.compactionAt` forbids.
    compactionAt: undefined,
  };
};

/**
 * The last call's exact figures from a `result`, or nothing when they cannot be attributed.
 *
 * `usage.iterations[0]` is that call alone — input, output, cache read and cache write —
 * and its output count is the true one. The `result`'s own `usage` beside it is the turn's
 * **sum** over its calls: all four of its fields together came to 90 784 against a real
 * context of 23 179, 3.9 times too many, because the cached prefix is re-counted per call.
 * It is not read here, and {@link SessionRecord.tokens} keeps it only as the diagnostic
 * `sessionStatus` already reported.
 *
 * The id comes from {@link SessionRecord.lastCallId} because the iteration carries none.
 * With no last call there is nothing to attribute this to and nothing is emitted.
 */
const usageOfResult = (
  message: SDKMessage,
  lastCallId: string | undefined,
  contextLimit: number | undefined,
  lastCallModel: string | undefined,
): NarrationDetail | undefined => {
  if (lastCallId === undefined) return undefined;
  const usage = (message as { usage?: unknown }).usage;
  const iterations = (usage as { iterations?: unknown } | undefined)
    ?.iterations;
  const last = Array.isArray(iterations) ? iterations[0] : undefined;
  if (last === undefined || typeof last !== "object") return undefined;
  const record = last as Record<string, unknown>;
  return {
    _tag: "usage",
    callId: lastCallId,
    promptTokens: promptTokensOf(record),
    // Thinking is already inside this figure — `output_tokens_details.thinking_tokens` is
    // a breakdown of it, not an addition to it.
    outputTokens: count(record["output_tokens"]),
    contextLimit,
    // The call {@link lastCallId} names: the turn's last, whose model was remembered with it.
    model: lastCallModel,
    // See `usageOfAssistant`: this driver states no threshold this build has measured.
    compactionAt: undefined,
  };
};

/**
 * The `blockId` a Claude Code block streams and finishes under: the call's `message.id` and
 * the content block's index **in the stream**. Unique within a session because a message
 * id is one API call's. See {@link SessionRecord.streamed} for how a finished block, which
 * carries no index, is given the same one.
 */
export const claudeCodeBlockId = (messageId: string, index: number): string =>
  `${messageId}:${String(index)}`;

/**
 * A block's `blockId` and its call (A6 U5 review), as keys to spread: the call is the
 * `message.id` the id is made from, carried on its own so nothing reads it back out.
 */
const claudeCodeBlockKey = (
  messageId: string,
  index: number,
): { readonly blockId: string; readonly call: string } => ({
  blockId: claudeCodeBlockId(messageId, index),
  call: messageId,
});

/**
 * What one `stream_event` narrates: a delta for a main-thread `text_delta` or
 * `thinking_delta`, and nothing for anything else. The block bookkeeping frames update
 * {@link SessionRecord.streamed} on the way.
 *
 * A subagent's frames are skipped whole, before anything is read or remembered: its blocks
 * are not this session's call, and letting its `message_start` replace the main thread's
 * would give the main thread's finished block no id — or the subagent's a wrong one. The
 * CLI 2.1.310 forwarded none in the run the fixtures come from, so this is the documented
 * `parent_tool_use_id` meaning, held to as {@link fromSubagent} holds to it.
 *
 * `input_json_delta` (a tool call's arguments being written), `signature_delta` and
 * `citations_delta` stay out: a tool call narrates once, finished, as before.
 */
const narrateStreamEvent = (
  message: Extract<SDKMessage, { type: "stream_event" }>,
  streamed: StreamedBlock,
): readonly NarrationDetail[] => {
  if (fromSubagent(message)) return [];
  const event = message.event;
  switch (event.type) {
    case "message_start":
      streamed.messageId =
        typeof event.message.id === "string" ? event.message.id : undefined;
      streamed.index = undefined;
      streamed.kind = undefined;
      return [];
    case "content_block_start":
      streamed.index = Number.isInteger(event.index) ? event.index : undefined;
      streamed.kind = event.content_block.type;
      return [];
    case "content_block_delta": {
      if (streamed.messageId === undefined || !Number.isInteger(event.index)) {
        return [];
      }
      const key = claudeCodeBlockKey(streamed.messageId, event.index);
      const delta = event.delta;
      if (delta.type === "text_delta") {
        return [{ _tag: "delta", ...key, channel: "reply", text: delta.text }];
      }
      if (delta.type === "thinking_delta") {
        return [
          { _tag: "delta", ...key, channel: "thinking", text: delta.thinking },
        ];
      }
      return [];
    }
    default:
      return [];
  }
};

/**
 * The `blockId` key for a finished `text` or `thinking` block, when it is the block the
 * main thread's stream was writing — `{}` otherwise. See {@link SessionRecord.streamed}.
 *
 * Only a frame holding that one block fits: the CLI splits a call into one `assistant`
 * frame per block, so a frame holding several is not one this join can name.
 */
const finishedBlockKey = (
  message: SDKMessage,
  blockCount: number,
  kind: "text" | "thinking",
  streamed: StreamedBlock,
): BlockKey => {
  if (fromSubagent(message) || blockCount !== 1) return {};
  const id = (message as { message?: { id?: unknown } }).message?.id;
  return typeof id === "string" &&
    id === streamed.messageId &&
    streamed.index !== undefined &&
    streamed.kind === kind
    ? claudeCodeBlockKey(id, streamed.index)
    : {};
};

/** A `text` or `thinking` block's `blockId` and `call`, or nothing where it has none. */
type BlockKey = { readonly blockId?: string; readonly call?: string };

/**
 * The tools that start a sub-agent: `Agent`, and `Task`, its name before Claude Code 2.1
 * renamed it. A tool from an MCP server is always namespaced (`mcp__…`), so neither name
 * can be somebody else's.
 */
const SUBAGENT_TOOLS: ReadonlySet<string> = new Set(["Agent", "Task"]);

/**
 * One sub-agent call, as this process has seen it so far (A6 U14; A7-S): what the call said
 * about itself, and what its task frames, its own forwarded frames and its end have said
 * since. Mutable, and snapshotted as a {@link SubagentState} each time it changes.
 */
interface SubagentCall {
  readonly tool: string;
  readonly agentType: string | null;
  readonly description: string;
  readonly task: string;
  readonly model: string | undefined;
  /**
   * The call returned at once and the sub-agent runs on: its result is a placeholder, and
   * only the task's notification says it ended. Set from the call's `run_in_background`,
   * from the CLI's `task_started`/`task_updated` (`is_backgrounded`, live only) and from
   * the placeholder itself ({@link ASYNC_LAUNCH}), whichever says so first.
   */
  background: boolean;
  /**
   * The CLI's task id for it, from `task_started` live, or from the `agentId:` its result
   * names on a replay (the same id: the sub-agent's transcript is `agent-<id>.jsonl`).
   * What `task_updated` names it by, and what {@link stopSubagent} stops.
   */
  taskId?: string;
  status: SubagentStatus;
  startedAt: number | null;
  endedAt: number | null;
  /** The CLI's own count (`task_progress`, the notification's `usage`), else ours. */
  calls: number | null;
  /** The tool calls it has made, counted from its forwarded frames. */
  seen: number;
  /** Its last {@link SUBAGENT_LINES_KEPT} tool calls, with their `tool_use` ids. */
  lines: { id: string; line: SubagentToolLine }[];
  /** The CLI's `task_progress` phrase for what it is doing now. */
  activity: string | null;
  /** Its newest text block: what it returns when it hands back. */
  lastText: string | null;
  result: string | null;
  failure: SubagentFailure | null;
}

/**
 * The sub-agents a session's agent started, by call id, for one read of the stream or of
 * the transcript. Grows by one per sub-agent call, which an agent makes a handful of times
 * in a session, and goes with the session.
 */
type SubagentCalls = Map<string, SubagentCall>;

/**
 * How Claude Code's `Agent` result opens when the sub-agent was started in the background:
 * `Async agent launched successfully. …` (measured on 2.1.310), a placeholder for a result
 * that arrives later as the task's notification. **The one signal a replay has** when the
 * call did not say `run_in_background: true`: the CLI starts an agent in the background by
 * default (its tool description says so), and `getSessionMessages` keeps neither the
 * `task_started` frame nor the result's `toolUseResult.isAsync`. Should a later CLI word it
 * differently, a background sub-agent that was not asked for by name shows as finished
 * when it was launched, which is the claim a reader can least be misled by.
 */
const ASYNC_LAUNCH = "Async agent launched";

const subagentCall = (
  tool: string,
  input: unknown,
  model: string | undefined,
  at: number | null,
): SubagentCall => {
  const fields = (input ?? {}) as {
    subagent_type?: unknown;
    description?: unknown;
    prompt?: unknown;
    run_in_background?: unknown;
  };
  return {
    tool,
    agentType:
      typeof fields.subagent_type === "string" &&
      fields.subagent_type.trim() !== ""
        ? subagentDescription(fields.subagent_type, undefined)
        : null,
    description: subagentDescription(fields.description, fields.prompt),
    task:
      typeof fields.prompt === "string"
        ? firstLine(fields.prompt, SUBAGENT_DESCRIPTION_MAX)
        : "",
    model,
    background: fields.run_in_background === true,
    status: "running",
    startedAt: at,
    endedAt: null,
    calls: null,
    seen: 0,
    lines: [],
    activity: null,
    lastText: null,
    result: null,
    failure: null,
  };
};

/**
 * Whether a sub-agent can be stopped on its own (A7-S): a running **background** one whose
 * task id this process knows, in a session it holds (`live`), is stopped with `stopTask`;
 * a running **foreground** one is `with_turn`.
 *
 * V2(chat): a foreground sub-agent is offered no Stop of its own, as the operator decided
 * for A7-S ("only the whole turn can be stopped"). Measured in A7-S Step 0 (CLI 2.1.310,
 * haiku): `stopTask(<its task id>)` on a **foreground** sub-agent does stop it alone — its
 * `task_notification` says `stopped`, the parent's `Agent` call returns an error result
 * (`[Request interrupted by user for tool use]`) and the parent's turn goes on and replies.
 * Offering it is this function answering `own` for it too, and `stopSubagent` already
 * stops by task id whatever the call's shape.
 */
const subagentStop = (call: SubagentCall, live: boolean): SubagentStop =>
  call.status !== "running"
    ? "none"
    : !call.background
      ? "with_turn"
      : live && call.taskId !== undefined
        ? "own"
        : "none";

const subagentState = (
  callId: string,
  call: SubagentCall,
  live = true,
): SubagentState => ({
  _tag: "subagent",
  callId,
  tool: call.tool,
  agentType: call.agentType,
  description: call.description,
  task: call.task,
  background: call.background,
  status: call.status,
  startedAt: call.startedAt,
  endedAt: call.endedAt,
  calls:
    call.calls === null
      ? call.seen > 0
        ? call.seen
        : null
      : Math.max(call.calls, call.seen),
  lines: call.lines.map((each) => each.line),
  activity: call.status === "running" ? call.activity : null,
  result: call.status === "finished" ? call.result : null,
  failure: call.status === "failed" ? call.failure : null,
  stop: subagentStop(call, live),
  ...(call.model === undefined ? {} : { model: call.model }),
});

/** Ends a sub-agent: its status, when, and the activity it no longer has. */
const endSubagent = (
  call: SubagentCall,
  status: SubagentStatus,
  at: number | null,
): void => {
  call.status = status;
  call.endedAt = at;
  call.activity = null;
  call.lines = call.lines.map((each) =>
    each.line.result === null && status !== "finished"
      ? { ...each, line: { ...each.line, result: "stopped", failed: true } }
      : each,
  );
};

/**
 * How the CLI words a tool call a Stop cut short: the call's `tool_result` is an error whose
 * text opens with this, followed by a `[Request interrupted by user for tool use]` entry.
 * Measured on 2.1.310 with a Stop during a foreground `Agent` (U14's review): the result was
 * `is_error: true`, `The user doesn't want to proceed with this tool use. The tool use was
 * rejected …`. The same words are stored, so a replay reads them too.
 */
const REJECTED_TOOL_USE = "The user doesn't want to proceed with this tool use";

/**
 * How the CLI words a foreground `Agent` call whose sub-agent was stopped on its own
 * (`stopTask`, measured in A7-S Step 0): the call's result is an error reading exactly the
 * interrupt marker. Read as `stopped`, as {@link REJECTED_TOOL_USE} is.
 */
const INTERRUPTED_TOOL_USE = "[Request interrupted by user for tool use]";

/**
 * The sub-agent's own report, out of the text a finished foreground `Agent` call returns
 * (measured on 2.1.310): `[Subagent hand-back] …The report follows:\n`, the report with
 * every line indented two spaces, then `agentId: <id> (…)` and a `<usage>` block. Read off
 * the frame; the text as it stands when it does not look like that.
 */
const handBackReport = (text: string): string => {
  const marker = "The report follows:\n";
  const at = text.indexOf(marker);
  let body = at < 0 ? text : text.slice(at + marker.length);
  const cut = body.search(/\nagentId: /);
  if (cut >= 0) body = body.slice(0, cut);
  return body
    .split("\n")
    .map((line) => (line.startsWith("  ") ? line.slice(2) : line))
    .join("\n")
    .trim();
};

/** The `agentId: <id>` a hand-back or a background launch's placeholder names. */
const agentIdIn = (text: string): string | undefined =>
  /(?:^|\n)agentId: ([A-Za-z0-9_-]+)/.exec(text)?.[1];

/** The `tool_uses` count a hand-back's or a stored notification's usage block names. */
const toolUsesIn = (text: string): number | undefined => {
  const found = /tool_uses(?::\s*|>)(\d+)/.exec(text)?.[1];
  return found === undefined ? undefined : Number(found);
};

/**
 * A sub-agent call's result as its state: `finished`, with its report; `stopped` when the
 * result is an error a Stop caused — the CLI's {@link REJECTED_TOOL_USE} or
 * {@link INTERRUPTED_TOOL_USE} words, or, live, any error while this session's turn is being
 * interrupted; `failed` for any other error, with the error as the CLI said it — and
 * **nothing** for a background launch's placeholder, since that sub-agent is still running
 * and its notification will say when it ends.
 */
const subagentResult = (
  callId: string,
  call: SubagentCall,
  text: string,
  failed: boolean,
  interrupted: boolean,
  at: number | null,
  live: boolean,
): MessagePart[] => {
  const agentId = agentIdIn(text);
  if (agentId !== undefined && call.taskId === undefined) call.taskId = agentId;
  if (!failed && text.trimStart().startsWith(ASYNC_LAUNCH)) {
    call.background = true;
  }
  if (call.background) {
    // Still running; the placeholder is news only to a card that could not stop it yet.
    return [subagentState(callId, call, live)];
  }
  const said = text.trimStart();
  const status: SubagentStatus = !failed
    ? "finished"
    : interrupted ||
        said.startsWith(REJECTED_TOOL_USE) ||
        said.startsWith(INTERRUPTED_TOOL_USE)
      ? "stopped"
      : "failed";
  if (status === "finished") {
    // The hand-back first, live as on a replay (which has only it): it is what the
    // sub-agent returned, where its last text block may be a sentence before the report.
    const report = handBackReport(text);
    call.result = capped(
      report !== "" ? report : (call.lastText ?? ""),
      SUBAGENT_RESULT_MAX,
    );
    const uses = toolUsesIn(text);
    if (uses !== undefined) call.calls = uses;
  } else if (status === "failed") {
    call.failure = {
      reason: "The sub-agent call failed",
      error: capped(text, SUBAGENT_ERROR_MAX),
    };
  }
  endSubagent(call, status, at);
  return [subagentState(callId, call, live)];
};

/**
 * How a task's notification names its end: the SDK's `task_notification.status`
 * (`completed`, `failed`, `stopped`), or the stored `<task-notification>`'s `<status>`,
 * which says `killed` where the frame says `stopped`. Anything else is not an end this
 * reads, and leaves the sub-agent running.
 */
const notifiedStatus = (status: string): SubagentStatus | undefined => {
  switch (status) {
    case "completed":
      return "finished";
    case "failed":
      return "failed";
    case "stopped":
    case "killed":
      return "stopped";
    default:
      return undefined;
  }
};

/**
 * A background sub-agent's end, from its task's notification, or nothing when the
 * notification is not about one. A foreground sub-agent's task is notified too — just
 * before its result — and is left to the result, so each sub-agent ends once; its count is
 * taken from it.
 *
 * `said` is what the notification carries besides its status: live, the frame's `summary`
 * (its final text when completed, its description otherwise) and `usage.tool_uses`; on a
 * replay, the stored note's `<result>` and `<usage>`.
 */
const subagentNotified = (
  subagents: SubagentCalls,
  toolUseId: string | undefined,
  status: string,
  said: {
    readonly text: string | undefined;
    readonly calls: number | undefined;
    readonly at: number | null;
  },
  live: boolean,
): MessagePart[] => {
  const call = toolUseId === undefined ? undefined : subagents.get(toolUseId);
  const ended = notifiedStatus(status);
  if (call === undefined || toolUseId === undefined || ended === undefined) {
    return [];
  }
  if (said.calls !== undefined) call.calls = said.calls;
  if (!call.background) return [];
  if (ended === "finished") {
    call.result = capped(call.lastText ?? said.text ?? "", SUBAGENT_RESULT_MAX);
  } else if (ended === "failed") {
    call.failure = {
      reason: "The sub-agent failed",
      error: capped(said.text ?? "The CLI said it failed.", SUBAGENT_ERROR_MAX),
    };
  }
  endSubagent(call, ended, said.at);
  return [subagentState(toolUseId, call, live)];
};

/**
 * One of a sub-agent's own frames — forwarded with `parent_tool_use_id` naming its call —
 * read into its call (A7-S): a `tool_use` block adds a tool line and counts a call, a
 * `tool_result` closes the line it answers, a `text` block is its newest words. Answers the
 * new state when a line moved, else nothing. Its thinking is not read, and none of it is the
 * calling agent's row ({@link narrate}).
 */
const subagentFrame = (
  call: SubagentCall,
  callId: string,
  message: SDKMessage,
): MessagePart[] => {
  const content = (message as { message?: { content?: unknown } }).message
    ?.content;
  const blocks = Array.isArray(content) ? content : [];
  let moved = false;
  for (const block of blocks) {
    const record = (block ?? {}) as {
      type?: unknown;
      id?: unknown;
      name?: unknown;
      input?: unknown;
      text?: unknown;
      tool_use_id?: unknown;
      content?: unknown;
      is_error?: unknown;
    };
    if (
      message.type === "assistant" &&
      record.type === "tool_use" &&
      typeof record.id === "string"
    ) {
      call.seen += 1;
      call.lines = [
        ...call.lines,
        {
          id: record.id,
          line: {
            tool: typeof record.name === "string" ? record.name : "tool",
            input: toolInputLine(record.input, SUBAGENT_LINE_MAX),
            result: null,
            failed: false,
          },
        },
      ].slice(-SUBAGENT_LINES_KEPT);
      moved = true;
    } else if (
      message.type === "assistant" &&
      record.type === "text" &&
      typeof record.text === "string" &&
      record.text.trim() !== ""
    ) {
      call.lastText = record.text;
    } else if (
      message.type === "user" &&
      record.type === "tool_result" &&
      typeof record.tool_use_id === "string"
    ) {
      const id = record.tool_use_id;
      const failed = record.is_error === true;
      call.lines = call.lines.map((each) =>
        each.id === id
          ? {
              ...each,
              line: {
                ...each.line,
                result: firstLine(
                  resultText(record.content),
                  SUBAGENT_LINE_MAX,
                ),
                failed,
              },
            }
          : each,
      );
      moved = call.lines.some((each) => each.id === id) || moved;
    }
  }
  // Said after its end too: a stopped sub-agent's call in flight is answered by the CLI's
  // rejection a moment after its notification, which is what the replay reads as well.
  return moved ? [subagentState(callId, call)] : [];
};

/**
 * A sub-agent's own transcript (`<session>/subagents/agent-<id>.jsonl`, read with
 * `getSubagentMessages`) read into its call on a replay (A7-S): its tool calls counted and
 * its last ones as lines, its newest words, and when it started and last wrote. What a
 * replayed card shows that the parent's transcript does not hold.
 */
const readSubagentTranscript = (
  call: SubagentCall,
  entries: readonly SessionMessage[],
): void => {
  let seen = 0;
  const lines: { id: string; line: SubagentToolLine }[] = [];
  let lastText: string | null = null;
  let first: number | null = null;
  let last: number | null = null;
  for (const entry of entries) {
    const stamp = (entry as { readonly timestamp?: unknown }).timestamp;
    const at = typeof stamp === "string" ? Date.parse(stamp) : Number.NaN;
    if (Number.isFinite(at)) {
      first ??= at;
      last = at;
    }
    const content = (entry.message as { content?: unknown } | undefined)
      ?.content;
    const blocks = Array.isArray(content) ? content : [];
    for (const block of blocks) {
      const record = (block ?? {}) as {
        type?: unknown;
        id?: unknown;
        name?: unknown;
        input?: unknown;
        text?: unknown;
        tool_use_id?: unknown;
        content?: unknown;
        is_error?: unknown;
      };
      if (
        entry.type === "assistant" &&
        record.type === "tool_use" &&
        typeof record.id === "string"
      ) {
        seen += 1;
        lines.push({
          id: record.id,
          line: {
            tool: typeof record.name === "string" ? record.name : "tool",
            input: toolInputLine(record.input, SUBAGENT_LINE_MAX),
            result: null,
            failed: false,
          },
        });
      } else if (
        entry.type === "assistant" &&
        record.type === "text" &&
        typeof record.text === "string" &&
        record.text.trim() !== ""
      ) {
        lastText = record.text;
      } else if (
        entry.type === "user" &&
        record.type === "tool_result" &&
        typeof record.tool_use_id === "string"
      ) {
        const id = record.tool_use_id;
        const line = lines.find((each) => each.id === id);
        if (line !== undefined) {
          line.line = {
            ...line.line,
            result: firstLine(resultText(record.content), SUBAGENT_LINE_MAX),
            failed: record.is_error === true,
          };
        }
      }
    }
  }
  call.seen = seen;
  // A call still open when it ended reads as stopped, as `endSubagent` has it live.
  call.lines = lines
    .slice(-SUBAGENT_LINES_KEPT)
    .map((each) =>
      each.line.result === null &&
      call.status !== "running" &&
      call.status !== "finished"
        ? { ...each, line: { ...each.line, result: "stopped", failed: true } }
        : each,
    );
  if (lastText !== null) call.lastText = lastText;
  if (call.startedAt === null) call.startedAt = first;
  if (call.status !== "running" && call.endedAt === null) call.endedAt = last;
  if (call.status === "finished" && call.result === null && lastText !== null) {
    call.result = capped(lastText, SUBAGENT_RESULT_MAX);
  }
};

/**
 * The text of a tag in a stored `<task-notification>`, as the words it holds.
 *
 * The CLI writes the note as XML and **escapes its text**: measured on CLI 2.1.310
 * (`src/spike/taskNotificationProbe.ts`, A7-S review 4), `<summary>` and `<result>` store
 * `&` `<` `>` as `&amp;` `&lt;` `&gt;` (a sub-agent's literal `a&amp;b` is stored
 * `a&amp;amp;b`), while quotes stay as they are. Read raw, a stopped task's note read
 * "sleep 40 &amp;&amp; echo". So every value read out of a stored note goes through this:
 * the five XML entities and numeric references, in **one pass**, so `&amp;lt;` is `&lt;`
 * and not `<`. The live `task_notification` frame's `summary` is not escaped and is not
 * passed through it.
 */
export const xmlText = (text: string): string =>
  text.replace(
    /&(?:(amp|lt|gt|quot|apos)|#(\d+)|#x([0-9a-f]+));/gi,
    (whole, named: string | undefined, decimal?: string, hex?: string) => {
      if (named !== undefined) {
        return (
          { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" }[
            named.toLowerCase() as "amp" | "lt" | "gt" | "quot" | "apos"
          ] ?? whole
        );
      }
      const code = Number.parseInt(
        decimal ?? hex ?? "",
        decimal === undefined ? 16 : 10,
      );
      return Number.isInteger(code) && code >= 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : whole;
    },
  );

/**
 * The `<tool-use-id>` and `<status>` of a stored `<task-notification>`, the user entry the
 * CLI writes when a task ends (`testdata/claude-code-transcript/`). Each value is decoded
 * ({@link xmlText}).
 */
const storedNotification = (
  text: string,
):
  | {
      readonly toolUseId: string;
      readonly status: string;
      readonly taskId: string | undefined;
      /** The sub-agent's final words (`<result>`), when the note carries them. */
      readonly result: string | undefined;
      /** Its tool-call count (`<usage>…<tool_uses>`), when the note carries it. */
      readonly calls: number | undefined;
    }
  | undefined => {
  // The CLI's own tags come before `<result>`, whose text is the sub-agent's and may hold
  // tags of its own (see `notificationLine`).
  const head = text.split("<result>", 1)[0] ?? "";
  const toolUseId = /<tool-use-id>([^<]+)<\/tool-use-id>/.exec(head)?.[1];
  const status = /<status>([^<]+)<\/status>/.exec(head)?.[1];
  const taskId = /<task-id>([^<]+)<\/task-id>/.exec(head)?.[1]?.trim();
  const opened = text.indexOf("<result>");
  const closed = text.lastIndexOf("</result>");
  const result =
    opened >= 0 && closed > opened
      ? xmlText(text.slice(opened + "<result>".length, closed).trim())
      : undefined;
  const tail = closed >= 0 ? text.slice(closed) : head;
  return toolUseId === undefined || status === undefined
    ? undefined
    : {
        toolUseId: xmlText(toolUseId.trim()),
        status: xmlText(status.trim()),
        taskId: taskId === undefined ? undefined : xmlText(taskId),
        result,
        calls: toolUsesIn(tail),
      };
};

/**
 * A stored task notification as one line: its `<summary>` (`Agent "Say PING later"
 * completed`, `Background command "…" completed (exit code 0)`), else `Task <status>`, else
 * a constant. Never the notification's other text: an agent's carries the sub-agent's
 * final report in `<result>`.
 *
 * Both are read only from the text **before** the first `<result>`, where the CLI writes
 * its own tags. The report is the sub-agent's words and may hold a `<summary>` of its own,
 * and a summary may hold a `<` (`Agent "Compare a<b hosts" completed`), so a read that
 * failed on the real one would otherwise go on to the report's (a second review of U14).
 */
const notificationLine = (text: string): string => {
  const head = text.split("<result>", 1)[0] ?? "";
  const summary = /<summary>([\s\S]*?)<\/summary>/.exec(head)?.[1]?.trim();
  if (summary !== undefined && summary !== "") return xmlText(summary);
  const status = /<status>([^<]+)<\/status>/.exec(head)?.[1]?.trim();
  return status === undefined ? "Task notification" : `Task ${xmlText(status)}`;
};

const asItIs = (value: string): string => value;

/** The model an `assistant` message names (`message.model`), or `undefined`. */
const modelOfMessage = (message: unknown): string | undefined => {
  const model = (message as { model?: unknown } | undefined)?.model;
  return typeof model === "string" && model !== "" ? model : undefined;
};

/**
 * An `assistant` message's blocks as parts: `text` → `reply`, `thinking` → `thinking`,
 * `tool_use` (`{ id, name, input }`) → `toolCall`, anything else nothing.
 *
 * **One reading for the live stream and the stored transcript** (A6 F10), so a replayed
 * conversation is made of the same parts its live narration was: {@link narrate} calls it on
 * each `assistant` frame and {@link flattenTranscript} on each stored `assistant` entry,
 * which hold the same `BetaMessage` content. `key` names a `text` or `thinking` block's
 * `blockId` — from the stream on a frame ({@link finishedBlockKey}), from the entry's place
 * in its call on a transcript — and `model` is the message's own.
 */
const assistantParts = (
  blocks: readonly unknown[],
  model: string | undefined,
  key: (kind: "text" | "thinking", position: number) => BlockKey,
  subagents: SubagentCalls,
  /**
   * When the message was written — now, live; the entry's timestamp on a replay — and
   * whether this process holds the session, which is what a sub-agent's Stop needs (A7-S).
   */
  when: {
    readonly at: number | null;
    readonly live: boolean;
    /** Nothing cut at the narration caps: {@link MessageRead.uncut}. */
    readonly uncut?: boolean | undefined;
  },
): MessagePart[] => {
  const cut = when.uncut === true ? asItIs : truncateNarration;
  const parts: MessagePart[] = [];
  const named = model === undefined ? {} : { model };
  blocks.forEach((block, position) => {
    const record = (block ?? {}) as {
      type?: unknown;
      text?: unknown;
      thinking?: unknown;
      id?: unknown;
      name?: unknown;
      input?: unknown;
    };
    if (record.type === "text" && typeof record.text === "string") {
      parts.push({
        _tag: "reply",
        text: when.uncut === true ? record.text : truncateReply(record.text),
        ...key("text", position),
        ...named,
      });
    } else if (
      record.type === "thinking" &&
      typeof record.thinking === "string"
    ) {
      // The field is `thinking`, not `text`. An empty one is reachable and is carried as
      // it is: the probe's own run produced `{ type: "thinking", thinking: "" }`, and
      // whether a block with nothing in it is worth a row is the transcript's decision,
      // not this mapping's.
      parts.push({
        _tag: "thinking",
        text: cut(record.thinking),
        ...key("thinking", position),
        ...named,
      });
    } else if (
      record.type === "tool_use" &&
      typeof record.id === "string" &&
      typeof record.name === "string" &&
      SUBAGENT_TOOLS.has(record.name)
    ) {
      // A sub-agent: its entry, not its call (A6 U14).
      const call = subagentCall(record.name, record.input, model, when.at);
      subagents.set(record.id, call);
      parts.push(subagentState(record.id, call, when.live));
    } else if (record.type === "tool_use" && typeof record.id === "string") {
      parts.push({
        _tag: "toolCall",
        callId: record.id,
        tool: typeof record.name === "string" ? record.name : undefined,
        input: cut(asJson(record.input)),
        ...named,
      });
    }
  });
  return parts;
};

/**
 * A `user` message's `tool_result` blocks (`{ tool_use_id, content, is_error }`) as
 * `toolResult` parts. A tool's output comes back as a *user* message because that is how
 * the Messages API carries it. Shared by the stream and the transcript, as
 * {@link assistantParts} is. `interrupted` is the live session's own knowledge that its
 * operator pressed Stop ({@link SessionRecord.interrupted}); a replay has none and passes
 * `false`.
 */
const userParts = (
  blocks: readonly unknown[],
  subagents: SubagentCalls,
  interrupted: boolean,
  when: {
    readonly at: number | null;
    readonly live: boolean;
    readonly uncut?: boolean | undefined;
  },
): MessagePart[] =>
  blocks.flatMap((block): MessagePart[] => {
    const record = (block ?? {}) as {
      type?: unknown;
      tool_use_id?: unknown;
      content?: unknown;
      is_error?: unknown;
    };
    const call =
      record.type === "tool_result" && typeof record.tool_use_id === "string"
        ? subagents.get(record.tool_use_id)
        : undefined;
    if (call !== undefined && typeof record.tool_use_id === "string") {
      return subagentResult(
        record.tool_use_id,
        call,
        resultText(record.content),
        record.is_error === true,
        interrupted,
        when.at,
        when.live,
      );
    }
    return record.type === "tool_result" &&
      typeof record.tool_use_id === "string"
      ? [
          {
            _tag: "toolResult",
            callId: record.tool_use_id,
            tool: undefined,
            output: (when.uncut === true ? asItIs : truncateNarration)(
              resultText(record.content),
            ),
            failed: record.is_error === true,
          },
        ]
      : [];
  });

/** A stored message's safety stop, as an entry carries it. */
const stoppedAt = (message: unknown): { readonly safetyStop?: string } => {
  const safetyStop = claudeCodeMessageStop(message);
  return safetyStop === undefined ? {} : { safetyStop };
};

/**
 * A `usage` entry's model, handed through `respell`; every other entry as it came.
 *
 * Only `usage`: the context meter compares a call's model with the session's catalogue
 * model, so a call on an aliasing instance must read as the entry it was asked as, or the
 * meter says the session moved. A reply, thinking or a tool call keeps the model as the
 * CLI named it — what a turn's footer says ran it, live as on a replay (Follow-ups T, B).
 */
const respellDetail = (
  detail: NarrationDetail,
  respell: (model: string | undefined) => string | undefined,
): NarrationDetail => {
  if (detail._tag !== "usage" || typeof detail.model !== "string")
    return detail;
  const model = respell(detail.model);
  return model === detail.model ? detail : { ...detail, model };
};

/**
 * What one frame narrates, with the stop a safety filter made there (`safetyStop.ts`) on its
 * first entry. A frame that marks a stop and narrates nothing is an `opaque` that carries it.
 */
const narrate = (
  message: SDKMessage,
  outcome: TerminalOutcome | undefined,
  session: Parameters<typeof narrateFrame>[2] &
    Pick<SessionRecord, "safetyStops">,
): readonly HarnessNarration[] => {
  const entries = narrateFrame(message, outcome, session);
  const safetyStop = session.safetyStops.read(message);
  if (safetyStop === undefined) return entries;
  const [first, ...rest] = entries;
  return [
    {
      ...(first ?? {
        type: message.type,
        sequence: undefined,
        at: Date.now(),
        outcome,
        detail: { _tag: "opaque" },
      }),
      safetyStop,
    },
    ...rest,
  ];
};

const narrateFrame = (
  message: SDKMessage,
  outcome: TerminalOutcome | undefined,
  /**
   * The session's own usage state: its window, and the last call seen on this stream.
   *
   * Passed in and mutated here because the two facts a usage entry needs are not on the
   * frame that needs them. It is one object
   * per session, so one session's call ids can never be read for another's.
   */
  session: Pick<
    SessionRecord,
    | "contextLimit"
    | "lastCallId"
    | "lastCallModel"
    | "calls"
    | "streamed"
    | "subagents"
    | "interrupted"
    | "pendingCompaction"
    | "model"
    | "spellings"
  >,
): readonly HarnessNarration[] => {
  const at = Date.now();
  const frame = (detail: NarrationDetail): HarnessNarration => ({
    type: message.type,
    sequence: undefined,
    at,
    outcome,
    // A call's usage in the catalogue's spelling: see `modelSpellings.ts`.
    detail: respellDetail(detail, (model) =>
      session.spellings.toCatalogue(model, session.model),
    ),
  });

  /*
   * The CLI's own name for the model this turn runs on, at the turn's start: what the
   * instance's spelling of the session's catalogue model is (`modelSpellings.ts`). Learned
   * before anything of the turn is narrated, so its first call already reads as the
   * catalogue's model. A main-thread frame: a sub-agent's turn has none of its own here.
   */
  if (message.type === "system" && message.subtype === "init") {
    session.spellings.learn(message.model, session.model);
  }

  // A stream frame narrates its delta or nothing — never `opaque`; see this function's
  // header. It carries no outcome: only a `result` does.
  if (message.type === "stream_event") {
    // A main-thread call's prompt side and model, as soon as it starts: what a count asked
    // once `apiUsage` has moved to it is labelled by ({@link SessionRecord.calls}). Not
    // {@link SessionRecord.lastCallModel}: `apiUsage` is still the call before until this
    // call's first `assistant` frame.
    if (message.event.type === "message_start" && !fromSubagent(message)) {
      sawCall(session.calls, message.event.message);
    }
    // Read before `narrateStreamEvent` moves on: the call this delta closes is the one the
    // last `message_start` named.
    if (message.event.type === "message_delta" && !fromSubagent(message)) {
      sawPromptSide(
        session.calls,
        session.streamed.messageId,
        message.event.usage,
      );
    }
    return narrateStreamEvent(message, session.streamed).map(frame);
  }
  // A thinking-progress estimate narrates nothing either, for the same reason: the CLI sends
  // about one per thinking delta once a conversation's thinking is summarized (A6 F8's
  // review measured 84 in one run), with or without partial messages, so a worker's too.
  // An `opaque` entry each would take that many of the sliding bus's slots
  // (`run/narration.ts`) for entries nothing renders. It carries no outcome.
  if (message.type === "system" && message.subtype === "thinking_tokens") {
    return [];
  }
  /*
   * The provider refused a call and the CLI will retry it after `retry_delay_ms`: a
   * passing status for the chat (`retry`). The frame names the category of the refusal and
   * the HTTP status, never the provider's words; those come with the turn's `result` if the
   * retries run out.
   */
  if (message.type === "system" && message.subtype === "api_retry") {
    return [
      frame({
        _tag: "retry",
        attempt: message.attempt,
        maxRetries: message.max_retries,
        delayMs: message.retry_delay_ms,
        status: message.error_status,
        error: String(message.error),
      }),
    ];
  }
  /*
   * A sub-agent's own frames narrate nothing (A6 U14, decided by the operator): its
   * thinking, tool calls, replies and the prompt it was given are not this session's agent
   * speaking, and drawn as this session's rows they read as if the caller wrote them. Its
   * call is narrated instead, as one entry with its state ({@link SubagentState}, which
   * carries the V2 note). Every Claude Code session reads its frames here — a conversation,
   * a worker's attempt, a planner round — and all of them are dropped, for the same reason
   * in each: a worker's transcript is the worker's, and a sub-agent's work in it would be
   * misattributed exactly as in a chat. Its usage was already never read
   * ({@link usageOfAssistant}), and its partial frames are skipped by
   * {@link narrateStreamEvent}. Nothing at all rather than `opaque`: an `opaque` per frame
   * would only take slots on the sliding bus for entries nothing renders.
   */
  if (
    (message.type === "assistant" || message.type === "user") &&
    fromSubagent(message)
  ) {
    // Read into its call's card instead (A7-S): a tool line, a result, its newest words.
    const parent = (message as { parent_tool_use_id?: unknown })
      .parent_tool_use_id;
    const call =
      typeof parent === "string" ? session.subagents.get(parent) : undefined;
    return call === undefined || typeof parent !== "string"
      ? []
      : subagentFrame(call, parent, message).map(frame);
  }
  /*
   * A task's start and end, read for the sub-agents among them: a start or update says
   * whether one runs in the background, which its result alone may not (the CLI starts an
   * agent in the background by default), and a background one's notification is what says
   * it ended. Anything else here is the `opaque` it always was.
   */
  if (message.type === "system") {
    if (message.subtype === "task_started") {
      const callId = message.tool_use_id;
      const call =
        callId === undefined ? undefined : session.subagents.get(callId);
      if (call !== undefined && callId !== undefined) {
        call.taskId = message.task_id;
        if (message.is_backgrounded === true) call.background = true;
        // Now it has a task id: a background one can be stopped on its own (A7-S).
        return [subagentState(callId, call)].map(frame);
      }
    } else if (message.subtype === "task_updated") {
      // Names its task only; a sub-agent moved to the background after it started.
      if (message.patch.is_backgrounded === true) {
        for (const [callId, call] of session.subagents) {
          if (call.taskId === message.task_id && !call.background) {
            call.background = true;
            return [subagentState(callId, call)].map(frame);
          }
        }
      }
    } else if (message.subtype === "task_progress") {
      /*
       * At each of a sub-agent's tool calls (A7-S Step 0): the CLI's phrase for it
       * ("Running List files", "Reading notes.txt") and its tool-call count. Said only when
       * it moves the card; it arrives within milliseconds of the call's own frame, before
       * or after it.
       */
      const callId = message.tool_use_id;
      const call =
        callId === undefined ? undefined : session.subagents.get(callId);
      if (
        call !== undefined &&
        callId !== undefined &&
        call.status === "running"
      ) {
        const activity =
          message.summary !== undefined && message.summary.trim() !== ""
            ? oneLine(message.summary, SUBAGENT_LINE_MAX)
            : message.description.trim() === ""
              ? call.activity
              : oneLine(message.description, SUBAGENT_LINE_MAX);
        const calls = message.usage.tool_uses;
        if (activity !== call.activity || calls !== call.calls) {
          call.activity = activity;
          call.calls = calls;
          return [subagentState(callId, call)].map(frame);
        }
      }
      return [];
    } else if (message.subtype === "task_notification") {
      const ended = subagentNotified(
        session.subagents,
        message.tool_use_id,
        message.status,
        {
          text: message.summary,
          calls: message.usage?.tool_uses,
          at,
        },
        true,
      );
      if (ended.length > 0) return ended.map(frame);
    }
  }

  /*
   * The harness compacted the conversation (findings loop PC). The boundary is the signal —
   * it carries the compaction's own id (`uuid`, the stored boundary entry's) and what set it
   * off — and the summary that replaced the conversation is the next frame: a synthetic
   * `user` message. The boundary is held for that one frame, so the live *compacted* marker
   * reads as a replay's does ({@link cliMarker}): one marker, its text the summary.
   * A resume and a replay never show the boundary again (measured), and the id is recorded
   * once whoever sends it, so nothing here has to remember what it has seen.
   */
  if (message.type === "system" && message.subtype === "compact_boundary") {
    // Read off an `unknown` view: a boundary without its metadata or its uuid — none
    // measured, but nothing in a frame may end the stream — is one bit cannot name, and
    // narrates as any other system frame.
    const boundary = message as {
      readonly uuid?: unknown;
      readonly compact_metadata?: {
        readonly trigger?: unknown;
        readonly post_tokens?: unknown;
      };
    };
    const after = boundary.compact_metadata?.post_tokens;
    if (typeof boundary.uuid === "string" && boundary.uuid !== "")
      session.pendingCompaction = {
        id: boundary.uuid,
        trigger:
          typeof boundary.compact_metadata?.trigger === "string"
            ? boundary.compact_metadata.trigger
            : "unknown",
        // The conversation's size after it, as the CLI states it (measured: `post_tokens`).
        postTokens:
          typeof after === "number" && Number.isFinite(after) && after >= 0
            ? after
            : undefined,
      };
    return [frame({ _tag: "opaque" })];
  }

  // Read off an `unknown` view of the message rather than narrowing the SDK's own union:
  // `BetaMessage`'s content blocks are a wide, version-specific union, and asserting a
  // shape the SDK has already built would add a second place for it to be wrong.
  const content = (
    (message as { message?: { content?: unknown } }).message ?? {}
  ).content;
  const blocks = Array.isArray(content) ? content : [];
  const details: NarrationDetail[] = [];

  const compacted = session.pendingCompaction;
  if (
    compacted !== undefined &&
    (message.type === "user" ||
      message.type === "assistant" ||
      message.type === "result")
  ) {
    session.pendingCompaction = undefined;
    const summary =
      message.type === "user" &&
      (message as { isSynthetic?: unknown }).isSynthetic === true;
    const marker: NarrationDetail = {
      _tag: "marker",
      marker: COMPACTED_MARKER,
      // The summary when it is the frame that followed; nothing when the CLI sent none.
      text: summary
        ? truncateNarration(
            typeof content === "string" ? content : textOfBlocks(blocks),
          )
        : "",
      compaction: {
        id: compacted.id,
        trigger: compacted.trigger,
        // A manual `/compact` is a turn of its own, with no turn running after it; an
        // automatic one lands inside a turn, which carries on.
        ...(compacted.trigger === "manual" ? { idle: true } : {}),
      },
    };
    /*
     * The context meter's refresh (PC): the size the CLI says the conversation has now, as
     * a measurement of its own. Without it the meter keeps the last call's figure — the one
     * that set the compaction off — until the next call, which after a manual compaction is
     * the operator's next message. Its id is the compaction's, so it is no call's.
     */
    const refreshed: NarrationDetail | undefined =
      compacted.postTokens === undefined
        ? undefined
        : {
            _tag: "usage",
            callId: `compaction:${compacted.id}`,
            promptTokens: compacted.postTokens,
            outputTokens: 0,
            contextLimit: session.contextLimit,
            model: session.lastCallModel,
            compactionAt: undefined,
          };
    // The summary frame is the marker and nothing else: it is not a message anyone sent.
    if (summary)
      return refreshed === undefined
        ? [frame(marker)]
        : [frame(marker), frame(refreshed)];
    details.push(marker);
    if (refreshed !== undefined) details.push(refreshed);
  }

  const failed = assistantError(message, blocks);
  if (failed !== undefined) {
    details.push(failed);
  } else if (message.type === "assistant") {
    details.push(
      ...assistantParts(
        blocks,
        modelOfMessage(message.message),
        (kind) =>
          finishedBlockKey(message, blocks.length, kind, session.streamed),
        session.subagents,
        { at, live: true },
      ),
    );
  } else if (message.type === "user") {
    // The CLI's interrupt marker, where a Stop landed: the note a replay draws for the
    // stored entry ({@link cliMarker}), so the turn reads the same watched (A6 U6 review 3).
    const marker = interruptMarkerText(content);
    if (marker !== undefined) {
      details.push({ _tag: "marker", marker: INTERRUPT_MARKER, text: marker });
    } else {
      details.push(
        ...userParts(blocks, session.subagents, session.interrupted, {
          at,
          live: true,
        }),
      );
    }
  }

  /*
   * The usage entry, last, so the blocks of a message are narrated before the measurement
   * of the call that produced them.
   *
   * On an `assistant` frame the call's id is also remembered here, which is what lets the
   * turn's `result` attribute its exact output count to it — see
   * {@link SessionRecord.lastCallId}. It is set from the frame's own `message.id` rather
   * than from the entry, so a frame this build narrates nothing else from still advances
   * the join.
   */
  if (message.type === "assistant") {
    const usage = usageOfAssistant(message, session.contextLimit);
    if (usage !== undefined) {
      session.lastCallId = usage._tag === "usage" ? usage.callId : undefined;
      if (usage._tag === "usage" && usage.model !== undefined) {
        session.lastCallModel = usage.model;
      }
      sawCall(session.calls, (message as { message?: unknown }).message);
      details.push(usage);
    }
  } else if (message.type === "result") {
    const usage = usageOfResult(
      message,
      session.lastCallId,
      session.contextLimit,
      session.lastCallModel,
    );
    if (usage !== undefined) details.push(usage);
    const failure = resultError(message, outcome);
    if (failure !== undefined) details.push(failure);
  }

  // A `user` message that is a plain prompt echo, or a `system` frame, lands here: one
  // `opaque` entry, so the stream still has an entry per message and nothing downstream has
  // to cope with a message that narrated nothing.
  return details.length === 0
    ? [frame({ _tag: "opaque" })]
    : details.map(frame);
};

/**
 * The words of a block list's `text` blocks, joined: what the CLI wrote in a message it
 * made itself in the model's place.
 */
const textOfBlocks = (blocks: readonly unknown[]): string =>
  blocks
    .filter(
      (part): part is { type: string; text: string } =>
        typeof part === "object" &&
        part !== null &&
        (part as { type?: unknown }).type === "text" &&
        typeof (part as { text?: unknown }).text === "string",
    )
    .map((part) => part.text)
    .join("\n");

/**
 * A provider's refusal of a call, as the `error` it is, or `undefined` (A6 U4 review).
 *
 * When the API refuses a call — a rate limit, a billing or authentication failure, an
 * overloaded or erroring server — the CLI does not end the turn with an error `result`
 * alone: it writes an `assistant` message **in the model's place**, its text the CLI's own
 * sentence ("API Error: …", "You've hit your session limit · …"), and flags the frame with
 * `SDKAssistantMessage.error` (`'rate_limit' | 'billing_error' | …`). Narrated as a reply,
 * that sentence read as the importer speaking. So a frame with `error` set is the harness's
 * error: the sentence it wrote, or the error's own word when it wrote none. Capped, and
 * untrusted: a provider's message can quote anything.
 */
export const assistantError = (
  message: SDKMessage,
  blocks: readonly unknown[],
): NarrationDetail | undefined => {
  if (message.type !== "assistant") return undefined;
  const flagged = (message as { readonly error?: unknown }).error;
  if (typeof flagged !== "string" || flagged === "") return undefined;
  const said = textOfBlocks(blocks).trim();
  return {
    _tag: "error",
    message: truncateNarration(said === "" ? flagged : said),
  };
};

/**
 * The model name the CLI gives a message it wrote itself rather than one the model
 * produced: an API error in the model's place, or its `No response requested.` filler.
 */
const CLI_SYNTHETIC_MODEL = "<synthetic>";

/** The CLI's filler for a turn that asked the model nothing. Not an error. */
const CLI_NO_RESPONSE = "No response requested.";

/**
 * The prefixes of the CLI's own diagnostics in a `result`'s `errors` (A6 U6 review 2):
 * text the CLI writes for itself, which its own SDK adapter filters out before it shows a
 * turn's errors (CLI 2.1.310), and which says nothing an operator can act on.
 *
 * `[ede_diagnostic] result_type=… last_content_type=… stop_reason=…` is what the CLI adds
 * to a turn that did not end on assistant text or thinking, or with `end_turn` — measured
 * on a turn a Send now cut before it wrote anything, where it was the only error.
 */
const CLI_DIAGNOSTIC_PREFIXES = [
  "[ede_diagnostic]",
  "[session_crash]",
] as const;

/** Whether one of a `result`'s errors is a CLI diagnostic, see {@link CLI_DIAGNOSTIC_PREFIXES}. */
const isCliDiagnostic = (error: string): boolean =>
  CLI_DIAGNOSTIC_PREFIXES.some((prefix) => error.startsWith(prefix));

/** A `result`'s `errors` as the CLI stated them: its non-empty strings, in order. */
const statedErrors = (message: SDKMessage): readonly string[] => {
  const errors = (message as { readonly errors?: unknown }).errors;
  return Array.isArray(errors)
    ? errors.filter(
        (each): each is string =>
          typeof each === "string" && each.trim() !== "",
      )
    : [];
};

/**
 * The harness's own sentence for a turn it ended in error (A6 U4), or `undefined`.
 *
 * Only a `result` whose outcome is `failed` — so never an interrupt this application asked
 * for, which {@link outcomeOf} calls `interrupted` — and only when the CLI said something:
 * its `errors`, joined, **less its own diagnostics** ({@link CLI_DIAGNOSTIC_PREFIXES}),
 * which the CLI's adapter hides too. A failed `result` with nothing else narrates nothing,
 * rather than a sentence this server would have to word. A provider refusing a call is an
 * `assistant` frame with `error` set, which {@link assistantError} narrates; this is what
 * that leaves: a turn that ran out of turns or budget, or broke while executing.
 *
 * **Live only.** The CLI's transcript stores no `result` message, so a reload has nothing
 * to read this from: a turn that ended this way shows its error while watched and not after
 * a reload. The provider refusal above is stored, as the assistant message it is, and is
 * drawn either way.
 */
export const resultError = (
  message: SDKMessage,
  outcome: TerminalOutcome | undefined,
): NarrationDetail | undefined => {
  if (message.type !== "result" || outcome !== "failed") return undefined;
  const said = statedErrors(message).filter((error) => !isCliDiagnostic(error));
  return said.length === 0
    ? undefined
    : { _tag: "error", message: truncateNarration(said.join("\n")) };
};

/**
 * Whether a `result` ends a turn a **Send now cut short before it wrote anything** (A6 U6
 * review 2), the turn's messages carried on into the next.
 *
 * Measured on CLI 2.1.310 (haiku-4-5): a message sent idle opens its own turn (`system/init`
 * naming it); a message sent `priority: "now"` 0.3 s later aborts that turn's API request
 * before any assistant output; the turn ends `error_during_execution` (`terminal_reason:
 * aborted_streaming`) with **only** the CLI's diagnostic in `errors`; and the next turn,
 * opened naming the "now" message alone, sends **both** messages to the model in one
 * request and answers them with one reply. The transcript holds the two `user` entries in a
 * row, then that reply.
 *
 * So: a non-success `result`, whose errors are all diagnostics, for a turn that **wrote
 * nothing** — no main-thread `assistant` frame at all — while a steer sent `now` is still
 * untaken: the CLI takes it next, which is what cut the turn. A turn cut mid-reply ends on
 * assistant text and is a `success` (no diagnostic); a genuine failure says something
 * besides a diagnostic. None of them is this.
 *
 * **A turn that wrote something is not carried** (A6 U6 review 3), even when the CLI ends it
 * with the same diagnostic — a Send now taken after a tool call ends the turn on a tool
 * result (`last_content_type=tool_result`). That turn has rows, the transcript holds them
 * between the two messages, and a replay carries nothing (`projectReplay`): it is a turn
 * the Send now cut short, read as {@link outcomeOf} reads it.
 *
 * **A Stop asked as well** ({@link SessionRecord.interrupted}) does not undo the cut unless
 * it landed on this turn. Measured, CLI 2.1.310 on haiku-4-5 (A6 U6 review 3,
 * `testdata/claude-code-frames/send-now-then-stop.jsonl`): A, Send now B 330 ms later, then
 * `interrupt()` 0, 3 or 100 ms after B — every time, A's turn ended exactly as without the
 * Stop (diagnostic only, no marker), B's turn opened naming B, and the CLI's interrupt
 * marker and B's own diagnostic-only `result` followed: the Stop stopped **B's** turn, and
 * the transcript holds A, B, the marker. A Stop asked *before* the Send now (1 and 15 ms
 * earlier) landed on A instead: the marker arrived in A's turn, before its `result`, and B
 * then ran and was answered. So the marker, `turnShown.stopped`, is what says which turn
 * the Stop is for.
 */
const cutBySendNow = (
  record: Pick<SessionRecord, "untaken" | "sentNow" | "turnShown">,
  message: SDKMessage,
): boolean => {
  if (message.type !== "result" || message.subtype === "success") return false;
  if (record.turnShown.wrote || record.turnShown.stopped) return false;
  const errors = statedErrors(message);
  if (errors.length === 0 || !errors.every(isCliDiagnostic)) return false;
  return [...record.untaken.keys()].some((uuid) => record.sentNow.has(uuid));
};

/**
 * Whether a Stop is this turn's to report ({@link SessionRecord.interrupted}). A Stop moved
 * on from a turn a Send now cut ({@link SessionRecord.interruptMoved}) is not, should the
 * turn it moved to end in `success` with no interrupt marker of its own: that turn was
 * answered, and calling it stopped would be a claim this server knows to be wrong. Not
 * measured to happen — the CLI stopped B's turn every time — so this is the honest reading
 * of a case the measurement did not reach.
 */
const stopHolds = (
  record: Pick<SessionRecord, "interrupted" | "interruptMoved" | "turnShown">,
  message: SDKMessage,
): boolean =>
  record.interrupted &&
  !(
    record.interruptMoved &&
    message.type === "result" &&
    message.subtype === "success" &&
    !record.turnShown.stopped
  );

/**
 * Notes what one frame shows of the turn on the stream, for {@link cutBySendNow}: a
 * main-thread `assistant` frame is the turn writing, the CLI's interrupt marker is a Stop
 * landing on it. A sub-agent's frames are its own, not the turn's. Cleared at the `result`.
 */
const showTurn = (
  record: Pick<SessionRecord, "turnShown">,
  message: SDKMessage,
): void => {
  if (fromSubagent(message)) return;
  if (message.type === "assistant") record.turnShown.wrote = true;
  else if (
    message.type === "user" &&
    interruptMarkerText(
      (message.message as { readonly content?: unknown } | undefined)?.content,
    ) !== undefined
  ) {
    record.turnShown.stopped = true;
  }
};

/**
 * The `carried` entry for a turn {@link cutBySendNow}: the application's ids for the
 * messages that turn held, from the `result`'s `user_message_uuids`. A uuid that is not one
 * of this session's steers (the opening prompt) names nothing.
 */
const carriedNarration = (
  record: Pick<SessionRecord, "deliveredIds">,
  message: SDKMessage,
): HarnessNarration => {
  const byUuid = new Map(
    [...record.deliveredIds].map(
      (id) => [claudeCodeMessageId(id), id] as const,
    ),
  );
  return {
    type: message.type,
    sequence: undefined,
    at: Date.now(),
    outcome: "interrupted",
    detail: {
      _tag: "carried",
      messageIds: (answeredUuids(message) ?? []).flatMap((uuid) => {
        const id = byUuid.get(uuid);
        return id === undefined ? [] : [id];
      }),
    },
  };
};

/**
 * The outcome a `result` message states, or `undefined` for every other message.
 *
 * `interrupted` wins over whatever the result says, and only when we are the ones who
 * interrupted: the SDK reports an interrupted turn as `error_during_execution`, which is
 * indistinguishable from a genuine failure on the wire. We know which it was, so saying
 * `failed` there would be recording a claim about the work that we know to be wrong.
 *
 * A turn a Send now cut before it wrote anything is ours to call `interrupted` too
 * ({@link cutBySendNow}, passed as `cut`): this application sent the message that cut it.
 */
const outcomeOf = (
  message: SDKMessage,
  interrupted: boolean,
  cut = false,
): TerminalOutcome | undefined => {
  if (message.type !== "result") return undefined;
  if (interrupted || cut) return "interrupted";
  // `is_error` too (goal-loop slice 4a, measured live): for a model the account cannot use
  // the CLI answers `subtype: "success"` with `is_error: true` and an assistant message
  // naming the problem, so the subtype alone recorded a refused model as a success.
  return message.subtype === "success" &&
    (message as { readonly is_error?: unknown }).is_error !== true
    ? "succeeded"
    : "failed";
};

/**
 * The CLI's category rows as the contract carries them (A6 U9). `deferred` rows — tool
 * schemas held out of the window until a call loads them — are not in the window and are
 * left out, as is any kind a later CLI adds: its own doc says to treat an unknown one as
 * absent.
 */
export const claudeCodeCategories = (
  rows: NonNullable<ClaudeContextUsage["categories"]>,
): readonly ContextCategory[] =>
  rows.flatMap((row) =>
    (row.kind === "used" || row.kind === "buffer" || row.kind === "free") &&
    Number.isFinite(row.tokens)
      ? [
          {
            id: row.id ?? null,
            name: row.name,
            tokens: Math.max(0, Math.round(row.tokens)),
            kind: row.kind,
          },
        ]
      : [],
  );

/** A call's usage as the API reports it: prompt side and output. */
interface CallUsage {
  readonly input_tokens?: unknown;
  readonly output_tokens?: unknown;
  readonly cache_creation_input_tokens?: unknown;
  readonly cache_read_input_tokens?: unknown;
}

const tokensIn = (value: unknown): number =>
  typeof value === "number" && Number.isFinite(value) ? value : 0;

/** One call's tokens in the window: sent (uncached, cache write, cache read) plus generated. */
const callTokens = (usage: CallUsage): number =>
  tokensIn(usage.input_tokens) +
  tokensIn(usage.cache_creation_input_tokens) +
  tokensIn(usage.cache_read_input_tokens) +
  tokensIn(usage.output_tokens);

/**
 * How full the window was on the last model call the stored transcript holds (A6 U9): what
 * a session this process does not hold is measured by, and a live one before its first
 * call (a resume) or just after a compaction.
 *
 * The newest main-thread `assistant` entry with usage, read from the end. Its
 * `output_tokens` is the stream's start snapshot (the CLI writes each block with the usage
 * it started with), so the figure runs short by what that call generated — tens to hundreds
 * of tokens against a window of hundreds of thousands. A `<synthetic>` entry (a provider
 * refusal, or the CLI's own filler) made no call and is passed over.
 *
 * A compaction summary met first means the conversation was summarised after its last
 * call: `getSessionMessages` starts its read at the summary, so the calls before it are not
 * in the read at all. That is `compacted`, not a figure. Nothing at all is `no_call_yet`.
 */
export const transcriptContext = (
  entries: readonly SessionMessage[],
): Pick<HarnessContextUsage, "used" | "usedModel" | "reading"> => {
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index];
    if (entry === undefined || entry.parent_tool_use_id !== null) continue;
    if ((entry as { readonly isCompactSummary?: unknown }).isCompactSummary) {
      return { used: null, usedModel: null, reading: "compacted" };
    }
    if (entry.type !== "assistant") continue;
    const message = entry.message as
      { readonly model?: unknown; readonly usage?: CallUsage } | undefined;
    if (message?.model === "<synthetic>" || message?.usage === undefined) {
      continue;
    }
    const used = callTokens(message.usage);
    if (used > 0) {
      return {
        used,
        usedModel: modelOfMessage(message) ?? null,
        reading: "measured",
      };
    }
  }
  return { used: null, usedModel: null, reading: "no_call_yet" };
};

/**
 * The CLI's interrupt marker's text, if a `user` message's content is one: a single text
 * block opening `[Request interrupted by user` (`… for tool use]` when a tool call was
 * cut). What the CLI writes in the user's place where a Stop landed — stored, and sent live
 * as a main-thread `user` frame (measured, 2.1.310). Shared by {@link cliMarker} and
 * {@link narrate}, so a Stop reads the same watched and reloaded.
 */
const interruptMarkerText = (content: unknown): string | undefined => {
  if (!Array.isArray(content) || content.length !== 1) return undefined;
  const [only] = content as readonly unknown[];
  const text =
    typeof only === "object" &&
    only !== null &&
    (only as { type?: unknown }).type === "text"
      ? (only as { text?: unknown }).text
      : undefined;
  return typeof text === "string" &&
    text.trimStart().startsWith("[Request interrupted by user")
    ? text
    : undefined;
};

/** The {@link MessageEntry.marker} the CLI's interrupt marker is stored and narrated under. */
const INTERRUPT_MARKER = "interrupted";
/** The marker where the harness compacted the conversation, live and in a replay alike. */
const COMPACTED_MARKER = "compacted";

/**
 * Whether a stored entry is the CLI's own record of a local slash command rather than
 * anything said in the conversation — which a replay would otherwise show as an operator
 * message the harness holds and never answered.
 *
 * `Query.setModel` is recorded in the transcript as though `/model` had been typed (A6 F4).
 * Measured on the model-switch probe's 2.1.310 transcripts, each switch is a run of three
 * user entries: a `<local-command-caveat>` carrying `isMeta: true` — the only entry of the
 * run that does — then `<command-name>/model</command-name>` with its `<command-message>`
 * and `<command-args>`, then `<local-command-stdout>Set model to …</local-command-stdout>`
 * (`stderr` for a command that failed).
 *
 * **The run is recognised by where it sits, not by what its text looks like.** SDK 0.3.310's
 * `getSessionMessages` drops the `isMeta` caveat itself and marks the entries that follow it
 * as that same command — the first non-meta `<command-name>` record after the caveat, then
 * the stdout/stderr outputs after that record, stopping at anything else — with
 * `isCompletedLocalCommand: true`. That flag is what is read here, and only that. A
 * message this server sent is not part of such a run even when its whole text is one of the
 * wrappers: an importer follow-up is the operator's words unchanged
 * (`assembleImporterFollowUpPrompt`), and so is a goal follow-up without attachments, so an
 * operator who pastes `<local-command-stdout>…</local-command-stdout>` sends exactly that —
 * and the CLI stores it with `promptSource: "sdk"`, which the SDK never counts as part of a
 * run, so it is kept even when it lands directly after a `/model` run's output.
 *
 * The flag is not in the SDK's published `SessionMessage` type, so it is read through a cast
 * — the same honest form as the steer's `uuid` and `priority` below. Should a later SDK stop
 * setting it, these entries reappear in the replay; no operator message can vanish.
 *
 * V2(chat): dropped, not shown. The transcript work marks where a model switch happened;
 * these entries are not that marker and are not turned into one here.
 */
const isLocalCommandEntry = (entry: SessionMessage): boolean =>
  entry.type === "user" &&
  (entry as { readonly isCompletedLocalCommand?: unknown })
    .isCompletedLocalCommand === true;

/**
 * What a `user` entry marks, for an entry the CLI wrote itself; `undefined` for one somebody
 * sent.
 *
 * **Told by the SDK's own markers, never by the content's shape.** Every message this server
 * sends is string content today, but an attachment (U13) makes an operator's message a list
 * of blocks, so "a list is the CLI's" would turn the operator's words into a note. What
 * separates the two is what the CLI stamps on its own entries:
 *
 * - **`origin`.** A `<task-notification>` — a background task that finished, or a
 *   foreground `Bash` a Stop killed after it had run for a few seconds — is a `user` entry
 *   with **string** content and `promptSource: "system"`; the killed one is stored as a
 *   `queued_command` attachment that `getSessionMessages` surfaces as a user entry with
 *   `isQueuedCommand: true`. SDK 0.3.310 keeps `origin: {kind: "task-notification"}` on
 *   both (measured on 2.1.310, `testdata/claude-code-transcript/task-notifications.cli.jsonl`),
 *   and no message this server sends carries an `origin` ({@link userMessage}). Not in the
 *   published `SessionMessage` type, so read through a cast like `isCompletedLocalCommand`.
 *   A task notification is `task`; any other kind but `human` is named by its kind.
 * - **`isCompactSummary` / `is_meta`.** When the CLI compacts a session it stores the
 *   summary (`This session is being continued from a previous conversation…`, several KB
 *   of its own prose) as a `user` entry with **string** content, `isCompactSummary: true`,
 *   `isVisibleInTranscriptOnly: true` and no `origin`. SDK 0.3.310 keeps
 *   `isCompactSummary: true` and adds `is_meta: true`, which it sets for any of `isMeta`,
 *   `isCompactSummary` and `isVisibleInTranscriptOnly` — none of which a message this
 *   server sends carries (`compaction.cli.jsonl`). The summary is `compacted`; any other
 *   `is_meta` entry is `meta`. Neither is declared on `SessionMessage`; read through a cast.
 *   **A replay after a compaction starts at the summary:** `getSessionMessages` follows the
 *   chain back only to the compaction boundary (whose `parentUuid` is null), so nothing
 *   said before it is in the read — the summary is all the replay holds of it.
 * - **The interrupt note**, as a last resort, because nothing else marks it: after a Stop
 *   the CLI writes `[Request interrupted by user for tool use]` (or `… by user]` for a cut
 *   reply) as a `user` entry whose content is exactly one `text` block opening with that text,
 *   with no `origin` and — once the SDK has read it — no `promptSource`
 *   (`interrupted-tool.cli.jsonl`). It is `interrupted`. An operator's message carrying an
 *   attachment has more than one block, and one sent as words is a string.
 *
 * Everything else in the user's role is the operator's (or, in a planner round, a steer).
 * Should a later SDK stop passing `origin` or `is_meta` through, a notification or a
 * compaction summary reads as the operator's again; no operator message can be hidden by
 * this.
 */
const cliMarker = (entry: SessionMessage): string | undefined => {
  if (entry.type !== "user") return undefined;
  const origin = (entry as { readonly origin?: unknown }).origin;
  const kind =
    typeof origin === "object" && origin !== null
      ? (origin as { readonly kind?: unknown }).kind
      : undefined;
  if (typeof kind === "string" && kind !== "human") {
    return kind === "task-notification" ? "task" : kind;
  }
  const flags = entry as {
    readonly isCompactSummary?: unknown;
    readonly is_meta?: unknown;
  };
  if (flags.isCompactSummary === true) return "compacted";
  if (flags.is_meta === true) return "meta";
  const content = (entry.message as { readonly content?: unknown } | undefined)
    ?.content;
  return interruptMarkerText(content) === undefined
    ? undefined
    : INTERRUPT_MARKER;
};

/**
 * The stored transcript as {@link MessageEntry}s, each with its parts (A6 F10).
 *
 * **Parts as the stream narrated them.** An `assistant` entry's blocks go through
 * {@link assistantParts} and a `user` entry's `tool_result`s through {@link userParts},
 * the two functions {@link narrate} reads live frames with, so a replay is the live
 * conversation's own items. A `user` entry whose content is a string is the words sent —
 * the operator's, under whatever framing the caller trims — and has no parts. One the CLI
 * wrote itself — an interrupt note, a task notification, a compaction summary — carries
 * a `marker` ({@link cliMarker}), whatever its content's shape.
 *
 * **A finished block gets the `blockId` it streamed under**, when the transcript lets this
 * name it: the CLI writes one entry per content block of a call (the split the stream
 * makes, `claude-code-partial-stream-facts`), each repeating the call's `message.id`, so a
 * block's stream index is the number of blocks of that call stored before it plus its
 * place in its entry. The count is per `message.id` across the whole read, so a `user`
 * entry (a tool's result) between two blocks of one call does not reset it. That holds only
 * while every block of a call is stored: a call the transcript holds part of names its
 * later blocks wrongly, which is harmless — a replayed `blockId` is only ever compared
 * with a live one for the same session, and a reload's live tail starts after the replay.
 *
 * `model` is the entry's `message.model`; `at` is its `timestamp`, which SDK 0.3.310's
 * `getSessionMessages` passes through from the CLI's record (an ISO string) without
 * declaring it — read through a cast, like `isCompletedLocalCommand`. Should a later SDK
 * drop it, replayed items carry no time of their own and the caller says so.
 */
const flattenTranscript = (
  entries: readonly SessionMessage[],
  /** Where this session's uploads are stored. */
  replay: Pick<AttachmentReplay, "uploadsFolder">,
  /**
   * The steers this process delivered into the session, by the UUID their entry was stored
   * under to the application's ids it holds ({@link storedSteers}): what names an operator
   * entry's `messageIds`. Empty for a session this process does not hold.
   */
  steers: ReadonlyMap<string, readonly string[]> = new Map(),
  /**
   * Whether this process holds the session — what says a running background sub-agent can
   * be stopped from here (A7-S) — and the map its sub-agents are read into, which the
   * caller fills further from their own transcripts (`readSubagentTranscript`).
   */
  held: {
    readonly live: boolean;
    readonly subagents: SubagentCalls;
    readonly uncut?: boolean | undefined;
  } = {
    live: false,
    subagents: new Map(),
  },
): MessageEntry[] => {
  const blocksSeen = new Map<string, number>();
  const subagents = held.subagents;
  // One reader for the whole read: each folder's realpath is asked once.
  const readAttachments = attachmentReader(replay);
  return entries.map((entry): MessageEntry => {
    const message = (entry.message ?? {}) as {
      id?: unknown;
      content?: unknown;
    };
    const blocks = Array.isArray(message.content) ? message.content : [];
    const callId = typeof message.id === "string" ? message.id : undefined;
    const first = callId === undefined ? 0 : (blocksSeen.get(callId) ?? 0);
    if (callId !== undefined) blocksSeen.set(callId, first + blocks.length);
    const stamp = (entry as { readonly timestamp?: unknown }).timestamp;
    const at = typeof stamp === "string" ? Date.parse(stamp) : Number.NaN;
    const text =
      typeof message.content === "string"
        ? message.content
        : blocks
            .filter(
              (part): part is { type: string; text: string } =>
                typeof part === "object" &&
                part !== null &&
                (part as { type?: unknown }).type === "text" &&
                typeof (part as { text?: unknown }).text === "string",
            )
            .map((part) => part.text)
            .join("\n");
    const marker = cliMarker(entry);
    /*
     * A provider's refusal the CLI stored in the model's place (A6 U4 review): the `error`
     * it is live ({@link assistantError}), not a reply. The stored entry carries the same
     * `error` field, but SDK 0.3.310's `getSessionMessages` does not pass it (nor
     * `isApiErrorMessage`) through, so it is told here by what the SDK does keep: the
     * `<synthetic>` model the CLI gives every message it writes itself, which a model's own
     * reply never carries. The one synthetic message that is not an error is the CLI's
     * `No response requested.` filler, which stays what it was.
     */
    if (
      entry.type === "assistant" &&
      modelOfMessage(message) === CLI_SYNTHETIC_MODEL &&
      text.trim() !== "" &&
      text.trim() !== CLI_NO_RESPONSE
    ) {
      return {
        type: entry.type,
        text,
        error: truncateNarration(text),
        ...stoppedAt(message),
        parts: [],
        model: undefined,
        at: Number.isFinite(at) ? at : undefined,
      };
    }
    /*
     * A background sub-agent's notification (A6 U14): its end, as the sub-agent's state,
     * and not its words, which carry the sub-agent's own result. Live, the same end comes
     * from the `task_notification` frame and the stored note is never narrated, so the
     * replay drops it too. A notification about anything else is a `task` note, below.
     */
    const notified = marker === "task" ? storedNotification(text) : undefined;
    if (notified !== undefined && subagents.has(notified.toolUseId)) {
      const call = subagents.get(notified.toolUseId);
      if (
        call !== undefined &&
        call.taskId === undefined &&
        notified.taskId !== undefined
      ) {
        call.taskId = notified.taskId;
      }
      return {
        type: entry.type,
        text: "",
        marker: "task",
        error: undefined,
        parts: subagentNotified(
          subagents,
          notified.toolUseId,
          notified.status,
          {
            text: notified.result,
            calls: notified.calls,
            at: Number.isFinite(at) ? at : null,
          },
          held.live,
        ),
        model: undefined,
        at: Number.isFinite(at) ? at : undefined,
      };
    }
    /*
     * Any other task notification — a `Bash` task's, or a sub-agent's whose call this read
     * does not hold (it was launched before a compaction) — is a `task` note, drawn as its
     * `<summary>`, or its `<status>` when it has none, and **never** its `<result>`: an
     * agent's notification carries the sub-agent's own final report there, and drawn under
     * `task` it would be a sub-agent's words in the caller's chat.
     */
    if (marker === "task") {
      return {
        type: entry.type,
        text: notificationLine(text),
        marker,
        error: undefined,
        parts: [],
        model: undefined,
        at: Number.isFinite(at) ? at : undefined,
      };
    }
    /*
     * The files an operator's message carried (A6 F9): the path lines after its words,
     * naming files in the session's own `uploads/` folder, taken out of the words. Steers the
     * CLI took together are one entry, each message's lines before the next one's words (U13
     * review 2), each run read and taken off, so the entry reads as the live take does. Each file
     * is typed by its stored name, not by the message's image blocks: the CLI re-encodes a
     * large image before storing it (measured: a 6.4 MiB PNG came back as `image/jpeg`), and
     * the blocks are not the lines one for one, so neither their types nor their order say
     * which file is which.
     */
    const split =
      entry.type === "user" && marker === undefined
        ? readAttachments(text)
        : undefined;
    // A steer of ours is stored under the UUID it was delivered with (A6 U4 review 2), and
    // steers taken together under the last one's (review 3).
    const steer =
      entry.type === "user" && marker === undefined
        ? steers.get(entry.uuid)
        : undefined;
    return {
      type: entry.type,
      text: split?.text ?? text,
      ...(marker === undefined ? {} : { marker }),
      ...(steer === undefined ? {} : { messageIds: steer }),
      ...(split === undefined || split.attachments.length === 0
        ? {}
        : { attachments: split.attachments }),
      // No other error is read from the transcript: a turn's own failure arrives as a
      // `result` message on the live stream only (`resultError`), and the CLI stores none.
      // A provider's refusal is the synthetic entry above. An answer a safety filter cut
      // keeps what it had written, and says so (`safetyStop.ts`); one stopped before its
      // first word leaves nothing here at all.
      error: undefined,
      ...(entry.type === "assistant" ? stoppedAt(message) : {}),
      parts:
        entry.type === "assistant"
          ? assistantParts(
              blocks,
              modelOfMessage(message),
              (_, position) =>
                callId === undefined
                  ? {}
                  : claudeCodeBlockKey(callId, first + position),
              subagents,
              {
                at: Number.isFinite(at) ? at : null,
                live: held.live,
                uncut: held.uncut,
              },
            )
          : entry.type === "user"
            ? userParts(blocks, subagents, false, {
                at: Number.isFinite(at) ? at : null,
                live: held.live,
                uncut: held.uncut,
              })
            : [],
      model: entry.type === "assistant" ? modelOfMessage(message) : undefined,
      at: Number.isFinite(at) ? at : undefined,
    };
  });
};

/**
 * A user message's content: the words alone, or image blocks and then the words (A6 F9).
 *
 * A string whenever the message carries no image, which is every message without files and
 * every message whose files are path-only — so nothing about those changed. With images it
 * is a list, and {@link cliMarker} still reads it as the operator's: it keys on the SDK's
 * markers, never on the content's shape.
 */
type UserContent =
  | string
  | ReadonlyArray<
      | {
          readonly type: "image";
          readonly source: {
            readonly type: "base64";
            readonly media_type: string;
            readonly data: string;
          };
        }
      | { readonly type: "text"; readonly text: string }
    >;

/** One image a message carried, as the base64 block the CLI is given. */
type ImageBlock = Extract<
  Exclude<UserContent, string>[number],
  { readonly type: "image" }
>;

/**
 * The image blocks one prompt sends, read off disk. A file that cannot be read fails the
 * prompt before anything is sent.
 *
 * Read **before** anything about the session is touched, so an unreadable file sends nothing.
 */
const imageBlocks = (
  attachments: readonly MessageAttachment[],
): Effect.Effect<readonly ImageBlock[], HarnessTransportError> =>
  Effect.forEach(
    attachments.filter((file) => file.kind === "image"),
    (image) =>
      Effect.try({
        try: () => ({
          type: "image" as const,
          source: {
            type: "base64" as const,
            media_type: image.mimeType,
            data: readFileSync(image.path).toString("base64"),
          },
        }),
        catch: (cause) =>
          transport(
            "session.prompt",
            `the attached image ${image.path} could not be read (${cause instanceof Error ? cause.message : String(cause)}); nothing was sent`,
          ),
      }),
  );

/**
 * The content one prompt sends: its words, already ending in one path line per file
 * (`harness/attachments.ts`'s `withAttachmentLines`), after the image blocks when there are
 * any.
 *
 * Every file gets its path line; an image also goes inline, as a base64 block
 * **before** the text, the order the Messages API documents for an image the text then talks
 * about.
 *
 * V2(chat): non-image files reach Claude Code as a path only; the agent reads them with its
 * own tools if it decides to. Proper V2: inline text/plain and PDF as document blocks where
 * the SDK accepts them.
 */
const userContent = (
  words: string,
  images: readonly ImageBlock[],
): UserContent =>
  images.length === 0
    ? words
    : [...images, { type: "text" as const, text: words }];

/**
 * One message for the SDK's input iterable, with the two fields a steer needs.
 *
 * `uuid` and `priority` are **cast on**, exactly as DECISIONS.md §24.1's probe does: the
 * SDK's published `SDKUserMessage` type does not declare either, and both were measured
 * working against `@anthropic-ai/claude-agent-sdk@0.3.310` — `priority: "now"` cut the
 * running turn off at 1 of 60 lines, `priority: "later"` let it finish all 60, and the
 * directive's own `uuid` appeared on the second `result`'s `user_message_uuids` and only
 * there. A cast is the honest form of "the driver takes this and its types do not say so";
 * inventing a declaration for somebody else's interface would read as though it did.
 *
 * `undefined` delivery is the session's opening prompt: no uuid and no priority, which is
 * what every worker and round session has always sent.
 */
const userMessage = (
  record: SessionRecord,
  content: UserContent,
  uuid: string,
  delivery: Extract<PromptDelivery, { _tag: "steer" }> | undefined,
): SDKUserMessage =>
  ({
    type: "user",
    message: { role: "user", content },
    parent_tool_use_id: null,
    session_id: record.sessionId,
    // Every message carries one, the opening prompt included, so the `result` that answers
    // it can be told from a turn the CLI ran on its own. See `SessionRecord.unanswered`.
    uuid,
    ...(delivery === undefined
      ? {}
      : {
          // `later` lets the work in flight finish; `now` cuts it off; `next` joins the
          // turn in flight at its next tool boundary and costs it nothing (PC). The mapping
          // is in one place so a caller never names a driver's word.
          priority:
            delivery.urgency === "preemptive"
              ? "now"
              : delivery.urgency === "next_step"
                ? "next"
                : "later",
        }),
  }) as SDKUserMessage;

/**
 * The frames that mean a turn is under way: the CLI opens every turn with `system/init`
 * (measured on 2.1.310, a task-notification turn included), and a main-thread reply or tool
 * result cannot arrive outside one. A turn opened here is closed only by a `result`, so
 * nothing may open one that a `result` does not follow.
 *
 * **Main thread only** (A6 F5's fourth review). A subagent's frames carry the `Agent` call
 * they belong to in `parent_tool_use_id`, and one started with `run_in_background: true`
 * streams them *after* its parent turn's `result` (measured on 2.1.310). No `result`
 * follows those: an `interrupt()` then stops the background agent (`task_notification
 * status=stopped`) and sends none. Read as a turn, they left the session "running" with
 * nothing to close it, and a Stop in that window marked the operator's next turn
 * interrupted. Everything else the CLI says between turns — task and background-task
 * bookkeeping, rate limits, command lifecycle, partial and progress frames, which carry the
 * same `parent_tool_use_id` and only arrive inside a turn `system/init` already opened — is
 * not a turn either.
 *
 * **Nor is a replayed `user` frame** (A6 U9, found live). `setModel` makes the CLI echo
 * its local command's output as a main-thread `user` frame — `<local-command-stdout>Set
 * model to …</local-command-stdout>`, `isReplay: true` — with no `system/init` before it
 * and no `result` after (measured, CLI 2.1.310, 2026-11-05). Read as a turn, it left every
 * session "running" after a model switch, with a Stop on screen and nothing to stop.
 */
const opensTurn = (message: SDKMessage): boolean =>
  ((message.type === "assistant" ||
    (message.type === "user" &&
      (message as { readonly isReplay?: unknown }).isReplay !== true)) &&
    message.parent_tool_use_id == null) ||
  (message.type === "system" && message.subtype === "init");

/** The uuids of the messages a frame says its turn has consumed, if it says. */
const answeredUuids = (message: SDKMessage): readonly string[] | undefined => {
  const stamp = message as {
    readonly user_message_uuids?: readonly string[];
    readonly user_message_uuid?: string;
  };
  if (
    stamp.user_message_uuids !== undefined &&
    stamp.user_message_uuids.length > 0
  ) {
    return stamp.user_message_uuids;
  }
  return stamp.user_message_uuid === undefined
    ? undefined
    : [stamp.user_message_uuid];
};

/**
 * One `taken` entry naming every steer this frame is the first to say was consumed (A6 U4),
 * and nothing for any other frame. Removes each from {@link SessionRecord.untaken}, so a
 * later frame naming it again — every reply frame of that turn does, and its `result` —
 * says nothing more. A uuid this session did not send as a steer (the opening prompt, a
 * turn the CLI ran itself) is not in the map and narrates nothing.
 *
 * **One entry for the steers one frame first names, not one each** (A6 U4 review 3): the
 * CLI took them as one message and answers them with one reply, so they are one take. In
 * the order they were sent ({@link SessionRecord.untaken}'s), and a take of more than one
 * is kept in {@link SessionRecord.takenTogether} for the transcript read.
 */
export const takenNarration = (
  record: Pick<SessionRecord, "untaken" | "takenTogether">,
  message: SDKMessage,
): readonly HarnessNarration[] => {
  const named = answeredUuids(message);
  if (named === undefined || record.untaken.size === 0) return [];
  const naming = new Set(named);
  // Sent order, which is the order the CLI joins their words in.
  const taken = [...record.untaken].filter(([uuid]) => naming.has(uuid));
  if (taken.length === 0) return [];
  for (const [uuid] of taken) record.untaken.delete(uuid);
  if (taken.length > 1) {
    const together = taken.map(([uuid]) => uuid);
    for (const uuid of together) record.takenTogether.set(uuid, together);
  }
  return [
    {
      type: message.type,
      sequence: undefined,
      at: Date.now(),
      outcome: undefined,
      detail: {
        _tag: "taken",
        messageIds: taken.map(([, messageId]) => messageId),
      },
    },
  ];
};

/**
 * The application's ids each stored steer entry holds, by the uuid the CLI stored it under
 * (A6 U4 review 2, 3), for {@link flattenTranscript}.
 *
 * A steer is stored under the uuid it was delivered with (`claudeCodeMessageId`, one-way,
 * hence matched against the ids this session was delivered). Steers taken together are
 * stored as one entry under the last one's uuid, so that entry names every steer of the take
 * up to it whose own uuid the transcript does not hold — written separately, each would be
 * its own entry, and is named there. `present` is the uuids of the transcript's entries.
 */
export const storedSteers = (
  delivered: Iterable<string>,
  takenTogether: ReadonlyMap<string, readonly string[]>,
  present: ReadonlySet<string>,
): ReadonlyMap<string, readonly string[]> => {
  const ours = new Map(
    [...delivered].map((id) => [claudeCodeMessageId(id), id] as const),
  );
  const named = new Map<string, readonly string[]>();
  for (const [uuid, messageId] of ours) {
    if (!present.has(uuid)) continue;
    const together = takenTogether.get(uuid) ?? [uuid];
    const upTo = together.slice(0, together.indexOf(uuid));
    named.set(uuid, [
      ...upTo.flatMap((earlier) => {
        const id = ours.get(earlier);
        return id === undefined || present.has(earlier) ? [] : [id];
      }),
      messageId,
    ]);
  }
  return named;
};

/**
 * What a `result` answers: the messages it names, or — from a CLI that has never named
 * one on this session — the oldest still waiting. A `result` naming none from a CLI that
 * does name them ended a turn nobody sent, and answers nothing.
 */
const answer = (record: SessionRecord, message: SDKMessage): void => {
  const named = answeredUuids(message);
  if (named !== undefined) {
    record.stamped = true;
    for (const uuid of named) record.unanswered.delete(uuid);
    return;
  }
  if (record.stamped) return;
  const oldest = record.unanswered.values().next();
  if (oldest.done !== true) record.unanswered.delete(oldest.value);
};

/** A turn is running on this session's query, or one it accepted is still to answer. */
const sessionRunning = (record: SessionRecord): boolean =>
  !record.closed && (record.turnOpen || record.unanswered.size > 0);

/** Whether a task the CLI started is still running. See `SessionRecord.tasks`. */
const backgroundRunning = (record: SessionRecord): boolean =>
  !record.closed && record.tasks.size > 0;

/**
 * Whether the agent left a command running that the CLI does not know of, as `nohup … &` in
 * its shell does (`ScopeHandle.leftBehind`). `false` outside a scope: nothing can say.
 */
const leftBehind = (cli: OwnedCli | undefined): boolean =>
  cli?.child.pid !== undefined && cli.scope?.leftBehind(cli.child.pid) === true;

/**
 * Whether a frame naming run `runId` is late for the task entry `held`: the SDK promises
 * that one task's run ids sort, by plain string comparison, in the order the runs opened,
 * and that a frame naming a run sorting before the one a reader shows is late (0.3.310,
 * `SDKTaskStartedMessage.run_id`). Without both ids nothing can be late.
 */
const lateRun = (held: TrackedTask | undefined, runId: string | undefined) =>
  held?.runId !== undefined && runId !== undefined && runId < held.runId;

/**
 * Keeps {@link SessionRecord.tasks} in step with one frame: a task starts at
 * `system/task_started` and is over at its `system/task_notification` — unless that frame
 * names an earlier run than the one held ({@link lateRun}), which is a late frame about a
 * run already over, not news about the one going.
 */
const trackTask = (record: SessionRecord, message: SDKMessage): void => {
  if (message.type !== "system") return;
  if (message.subtype === "task_started") {
    if (message.ambient === true) return;
    if (lateRun(record.tasks.get(message.task_id), message.run_id)) return;
    record.tasks.set(message.task_id, {
      type: message.task_type ?? "unknown",
      background: message.is_backgrounded === true,
      runId: message.run_id,
    });
  } else if (message.subtype === "task_notification") {
    const tracked = record.tasks.get(message.task_id);
    if (lateRun(tracked, message.run_id)) return;
    if (tracked?.background === true) record.notified.add(message.task_id);
    // A task that ended of its own, not stopped, is news the Stop all did not make: a turn
    // about it is never quelled (A7-S review 3; `SessionRecord.quellFor`).
    if (message.status !== "stopped") record.quellFor.delete(message.task_id);
    record.tasks.delete(message.task_id);
  }
};

/**
 * How long a Stop waits for the tasks it stopped to say so, with their
 * `task_notification`s. Measured at under 20 ms on 2.1.310 for both an `interrupt()` and a
 * `stopTask`; a task still listed after this is reported as possibly running, never as
 * stopped.
 */
export const TASK_STOP_SETTLE_MILLIS = 2_000;

/**
 * The signal a process exit code of 128 + n stands for, by the shell convention a process
 * that traps a signal follows when it exits on it (`143` is SIGTERM, `137` SIGKILL).
 * `undefined` for any other code.
 */
export const signalOfExitCode = (code: number | null): string | undefined => {
  if (code === null || code <= 128) return undefined;
  const number = code - 128;
  return Object.entries(osConstants.signals).find(
    ([, value]) => value === number,
  )?.[0];
};

export const claudeCodeHarness = (
  options: ClaudeCodeHarnessOptions = {},
): Layer.Layer<AgentHarness, HarnessProcessError> =>
  Layer.effect(
    AgentHarness,
    Effect.gen(function* () {
      const configDir = options.configDir;
      // A process's callbacks run outside any Effect context: their logs go through the
      // loggers this harness was built under, the error reporter's among them
      // (`harnessFailure.ts`).
      const runDetached = yield* detachedRunner;
      const failureInstance: string =
        options.instanceId ?? defaultInstanceIdForDriver(CLAUDE_CODE_DRIVER);
      /*
       * History reads go to a child process started with the instance's folder: the SDK's
       * readers find transcripts under the `CLAUDE_CONFIG_DIR` of the process they run in
       * (`claudeHistory.ts`). A test's own `sdk` is taken as it is.
       */
      const sdk =
        options.sdk ??
        (configDir === undefined
          ? liveClaudeCodeSdk
          : workerHistorySdk(liveClaudeCodeSdk, {
              configDir,
              timeoutMillis: Duration.toMillis(
                options.controlTimeout ?? DEFAULT_CONTROL_TIMEOUT,
              ),
            }));
      /**
       * The instance's own catalogue, when its configuration names one (an aliasing
       * provider's `opus`/`sonnet`): the operator's, not bit's. Absent on a stock instance,
       * whose models are the CLI's answer alone ({@link claudeCodeOfferedModels}).
       */
      const configured: readonly HarnessModelView[] | undefined =
        options.models?.map((model) => ({
          id: model.id,
          ...(model.label === undefined ? {} : { label: model.label }),
          ...(model.reportedAs === undefined
            ? {}
            : { reportedAs: model.reportedAs }),
        }));
      // The operator's, else the CLI's own pick (fuq, R1-L6): never a model of bit's.
      const defaultModel =
        options.defaultModel ?? configured?.[0]?.id ?? CLAUDE_CODE_DEFAULT_ROW;
      /**
       * Frame spellings back to catalogue ids; see `modelSpellings.ts`. What earlier runs
       * learned live is read back first, and what this one learns is kept for the next
       * (`learnedModelNames.ts`).
       */
      const keptNames = options.learnedModelNamesFile;
      const spellings = modelSpellings(
        options.models ?? [],
        keptNames === undefined
          ? undefined
          : {
              names: readLearnedModelNames(keptNames),
              learned: (names) => {
                if (writeLearnedModelNames(keptNames, names)) return;
                void runDetached(
                  Effect.logWarning(
                    "could not keep the model names a Claude Code session reported; a restart shows the catalogue's aliases until a session reports them again",
                    { file: keptNames },
                  ),
                ).catch(() => undefined);
              },
            },
      );
      /**
       * What every CLI of this instance is given beyond the server's environment (which
       * `spawnOwnedCli` scrubs of bit's own settings). `undefined` when nothing is, so the
       * SDK's default — this process's environment — is kept exactly as before.
       */
      const instanceEnvironment:
        Record<string, string | undefined> | undefined =
        configDir === undefined && options.maxRetries === undefined
          ? undefined
          : {
              ...process.env,
              ...(configDir === undefined
                ? {}
                : { CLAUDE_CONFIG_DIR: configDir }),
              ...(options.maxRetries === undefined
                ? {}
                : { CLAUDE_CODE_MAX_RETRIES: String(options.maxRetries) }),
            };
      const controlTimeout = options.controlTimeout ?? DEFAULT_CONTROL_TIMEOUT;
      const cliStopBounds = options.cliStopBounds ?? DEFAULT_CLI_STOP_BOUNDS;
      const cliTreeRefresh = options.cliTreeRefresh ?? DEFAULT_CLI_TREE_REFRESH;
      const scopes =
        options.containment?._tag === "available"
          ? options.containment.scopes
          : undefined;
      const serverPid = options.serverPid ?? process.pid;
      const notificationQuellMillis =
        options.notificationQuellMillis ?? DEFAULT_NOTIFICATION_QUELL_MILLIS;
      const taskStopTimeout =
        options.taskStopTimeout ?? DEFAULT_TASK_STOP_TIMEOUT;
      const taskStopSettleMillis =
        options.taskStopSettleMillis ?? TASK_STOP_SETTLE_MILLIS;
      const interruptTimeout =
        options.interruptTimeout ?? DEFAULT_INTERRUPT_TIMEOUT;

      /** The layer's own scope, so the pump below outlives the fiber that started it. */
      const harnessScope = yield* Effect.scope;
      /*
       * The CLI build the SDK carries and spawns — we never set `pathToClaudeCodeExecutable`
       * — read as a diagnostic, `"unknown"` when it cannot be. V2(chat): it was a floor until
       * 2026-11-06 (Claude Code 2.1.295, the build that honours `onFailure: "block"` on a
       * `PreToolUse` hook), enforced for the policy gate's fail-closed guarantee; the gate
       * went at the operator's request and the floor with it. A redone gate that relies on
       * a CLI feature brings its floor back here.
       */
      const version = yield* sdkClaudeCodeVersion;

      /*
       * Which models this instance offers, and which levels each takes: **the CLI's answer,
       * asked when bit needs it** (fup, item 1) — the picker, the settings, a save, a
       * session's start — from a CLI that runs no hook and is contained as a session's is
       * and stopped at the end, answer or not (fun fix 1, M1). Asks that arrive together
       * share one probe, and an answer is reused for {@link CLAUDE_CODE_MODELS_REUSE} and
       * no longer. A CLI started anew reads its folder's model cache afresh, so a folder's
       * first session fetching the rest of the list (F-N1) shows on the next ask, and no
       * session's own CLI needs asking (fun fix 1's L2 refresh is gone with it).
       *
       * When the CLI cannot be asked, bit says so and offers no list of its own: the
       * instance's catalogue is unread, so a stored choice keeps running as stored and the
       * settings warn rather than refuse. No lister (a test): never asked, and unread too.
       */
      const lister = options.modelLister;
      interface ModelAnswer {
        /** What the CLI answered; `undefined` when it could not be asked, or was not. */
        readonly rows: readonly ModelInfo[] | undefined;
      }
      let modelAnswer: ModelAnswer = { rows: undefined };
      const unlisted = modelListingWarning(failureInstance);
      const askCli: Effect.Effect<ModelAnswer> =
        lister === undefined
          ? Effect.succeed({ rows: undefined })
          : listModelsContained(lister, {
              env: instanceEnvironment,
              instanceId: options.instanceId ?? "claude-code",
              scopes,
              memoryMax: options.memoryMax,
              serverPid,
              recordDirectory: options.recordDirectory,
              stopBounds: cliStopBounds,
              timeout: options.modelListTimeout ?? SUPPORTED_MODELS_TIMEOUT,
              configDir:
                instanceEnvironment?.["CLAUDE_CONFIG_DIR"] ??
                defaultClaudeConfigDir(),
              windDown: harnessScope,
              exitGrace: options.modelListExitGrace ?? MODEL_PROBE_EXIT_GRACE,
            }).pipe(
              Effect.map((rows): ModelAnswer => ({ rows })),
              Effect.tap(() => unlisted.listed),
              Effect.catchCause((cause) =>
                Effect.as(
                  unlisted.failed(
                    "Claude Code did not list its models; no models or thinking levels are offered until it does",
                    { instanceId: options.instanceId, cause },
                  ),
                  { rows: undefined },
                ),
              ),
            );
      const askModels: Effect.Effect<void> = Effect.asVoid(
        Effect.tap(
          yield* Effect.cachedWithTTL(
            askCli,
            options.modelListReuse ?? CLAUDE_CODE_MODELS_REUSE,
          ),
          (latest) =>
            Effect.sync(() => {
              modelAnswer = latest;
              // Which model each value resolves to, as the CLI says it (fuq, item 7): a
              // frame naming `glm-5.3` is matched back to `opus` before any session has run.
              // The `default` row too: it resolves to a model another row names, and a
              // session asked for `default` is then still read as `default` after a restart
              // (its own model wins among the matches), where it would otherwise read as
              // that other row. The default's listed entry claims no `reportedAs` all the
              // same (`claudeCodeDefaultEntry`).
              if (latest.rows !== undefined)
                spellings.declare(
                  latest.rows.flatMap((row) =>
                    row.resolvedModel === undefined
                      ? []
                      : [{ id: row.value, reportedAs: row.resolvedModel }],
                  ),
                );
            }),
        ),
      );
      yield* askModels;
      const efforted = (
        model: HarnessModelView,
        rows: readonly ModelInfo[],
      ): HarnessModelView => {
        const said = claudeCodeEffortDescriptor(model.id, rows);
        // A model the CLI did not name: nothing is known of its levels.
        if (said === undefined) return model;
        // The model a value resolves to, from the CLI's own row where the instance file
        // gives none (fuq, item 7): z.ai's `opus` is `glm-5.3`.
        const resolved = said.resolvedModel?.trim() ?? "";
        return {
          ...model,
          ...(model.reportedAs !== undefined ||
          resolved === "" ||
          resolved === model.id
            ? {}
            : { reportedAs: resolved }),
          ...(resolved === "" ? {} : { runs: resolved }),
          ...(said.descriptor === undefined
            ? {}
            : { optionDescriptors: [said.descriptor] }),
        };
      };
      const listed = (): readonly HarnessModelView[] => {
        const rows = modelAnswer.rows;
        // Its own catalogue (an aliasing provider's) is the instance's, with the CLI's
        // levels; a stock one is the CLI's answer. Unread: the operator's own catalogue, or
        // the default alone, with no levels (no invented list).
        const offered =
          rows === undefined
            ? (configured ?? [])
            : configured !== undefined
              ? configured.map((model) => efforted(model, rows))
              : claudeCodeOfferedModels(rows);
        // The default first and never twice. One the CLI does not list is still what a
        // run naming none gets, so it is shown, with nothing known of its levels.
        return [
          offered.find((model) => model.id === defaultModel) ??
            (rows === undefined
              ? { id: defaultModel }
              : defaultModel === CLAUDE_CODE_DEFAULT_ROW
                ? (claudeCodeDefaultEntry(rows) ?? { id: defaultModel })
                : efforted({ id: defaultModel }, rows)),
          ...offered.filter((model) => model.id !== defaultModel),
        ];
      };
      const instance: HarnessInstance = {
        instanceId:
          options.instanceId ?? defaultInstanceIdForDriver(CLAUDE_CODE_DRIVER),
        driver: CLAUDE_CODE_DRIVER,
        displayName: options.displayName ?? "Claude Code",
        version,
        installed: true,
        // See `identity.ts`: `accountInfo()` needs a live session, so probing it here would
        // mean starting one per process just to ask.
        auth: "unknown",
        defaultModel,
        get notice(): string | undefined {
          return lister !== undefined && modelAnswer.rows === undefined
            ? "Claude Code could not be asked which models it offers or which thinking levels they take, so none are offered; a stored choice runs as stored."
            : undefined;
        },
        get catalogueRead(): boolean {
          return modelAnswer.rows !== undefined;
        },
        thinkingOption: CLAUDE_CODE_EFFORT_OPTION,
        refreshModels: askModels,
        // The default first and never twice, so a caller that configured its own default
        // gets a pickable list rather than one that omits the model it will actually use.
        // A getter, so a provider's name a session has since reported is on each read: an
        // aliasing instance that declared none still shows `glm-5.3-flash`, not `sonnet`,
        // once a session has said it (follow-ups A).
        get models(): readonly HarnessModelView[] {
          return listed().map((model) => {
            // The CLI's own pick names no model of its own (fuq, R1-L6): what a session on
            // it reported is an alias's model too, and naming it here would make a stored
            // full id match two entries.
            if (model.reportedAs !== undefined) return model;
            const reported = spellings.providerName(model.id);
            if (model.id === CLAUDE_CODE_DEFAULT_ROW)
              return model.runs !== undefined || reported === undefined
                ? model
                : { ...model, runs: reported };
            return reported === undefined
              ? model
              : { ...model, reportedAs: reported };
          });
        },
      };

      /**
       * Every session this process has created, running or not.
       *
       * Retained after settlement on purpose: `sessionStatus` is asked during the
       * supervisor's finalizer, *after* the session has stopped, and a record dropped at
       * close would turn every clean run into "the harness does not know this session".
       * Bounded by the process's lifetime, which is the same bound `run/supervisor.ts`
       * puts on its own settlement memory.
       */
      const sessions = new Map<string, SessionRecord>();

      /**
       * The CLI deaths seen mid-turn, by session id (slice 3 fix 2, M1): drawn in the
       * session's replay where they happened, as Pi's driver draws its process exits. The
       * transcript says nothing of a death, and without this a thread read again after one
       * showed the turn's message with no reply and no reason. Outlives the record, so a
       * resumed session still shows its earlier death; memory only, so a restarted server
       * shows none. One entry per death.
       */
      const exits = new Map<string, readonly ProcessExit[]>();

      /**
       * The record each {@link SessionRef} `createSession` handed out stands for.
       *
       * What `endSession` resolves, rather than {@link sessions}: a resume creates a record
       * under an id that may already have one, and `sessions` then names only the newer. An
       * earlier opening's close ends the earlier record — its own CLI — and leaves the newer
       * one running (A6 F5 review).
       */
      const handedOut = new WeakMap<SessionRef, SessionRecord>();

      /**
       * Every record this layer created, superseded ones included, so the finalizer reaches a
       * CLI that {@link sessions} no longer names.
       */
      const records = new Set<SessionRecord>();

      /**
       * Closes one session's query and ends its narration.
       *
       * Called when the pump sees a terminal `result`, and again from this layer's
       * finalizer for anything still open. Idempotent, because those two can race on a
       * shutdown that lands while a run is settling.
       *
       * **A single-turn session closes itself** here, when its turn ends, so a run's
       * supervisor has no close to remember. A conversation's (`multiTurn`) query stays open
       * between turns and across a Stop, so it is closed by `endSession` — which the
       * conversation spine calls on every close (A6 F5) — or by this layer's finalizer.
       */
      const closeSession = (record: SessionRecord): Effect.Effect<void> =>
        Effect.sync(() => {
          if (record.closed) return;
          record.closed = true;
          record.closedAt = Date.now();
          Deferred.doneUnsafe(record.ended, Effect.void);
          record.release?.();
          // Wakes the input iterable, which may be parked on an empty queue: it checks
          // `closed` when it wakes and returns, which ends the generator. Without this the
          // generator stays parked on a promise nothing will resolve, which leaks nothing
          // the process cares about and makes a shutdown wait for a timeout.
          record.wake?.();
          try {
            record.query?.close();
          } catch {
            // Closing a query that has already exited throws in some SDK paths. The
            // session is over either way and this must not become the run's failure.
          }
          // A CLI that goes takes its questions with it: each is withdrawn, so a dock
          // showing one hears that its request is gone before the narration ends.
          withdrawQuestions(record);
          forgetIfFinished(record);
        }).pipe(Effect.andThen(Queue.end(record.narration)));

      /**
       * Stops a session's CLI and its process group now, and waits for it, bounded.
       *
       * After {@link closeSession}, never instead of it: the query is closed first, so the
       * SDK has let go of the process and reads its exit as the end it asked for. A CLI that
       * outlives both bounds is logged, since there is nothing further to try; one whose
       * group could not be verified at spawn has only the direct child to stop, which the
       * spawn already warned about.
       */
      const stopCli = (record: SessionRecord): Effect.Effect<void> =>
        Effect.suspend(() => {
          const cli = record.cli;
          if (cli === undefined) return Effect.void;
          const running = cli.stopping;
          if (running !== undefined) return Deferred.await(running);
          const stopping = Deferred.makeUnsafe<void>();
          cli.stopping = stopping;
          return Effect.ensuring(
            stopOnce(record, cli),
            Effect.sync(() => {
              cli.stopping = undefined;
              Deferred.doneUnsafe(stopping, Effect.void);
            }),
          );
        });

      /** One stop of `cli`, the one {@link stopCli} lets run at a time. */
      const stopOnce = (
        record: SessionRecord,
        cli: OwnedCli,
      ): Effect.Effect<void> =>
        Effect.gen(function* () {
          const { child } = cli;
          cli.stopAsked = true;
          const outcome = yield* stopOwnedChild(
            {
              pid: child.pid,
              tree: cli.tree,
              exited: () =>
                child.exitCode !== null || child.signalCode !== null,
              kill: (signal) => {
                child.kill(signal);
              },
            },
            cliStopBounds,
          );
          // Nothing of it is left, so nothing is ever signalled for it again — its pid may
          // already be someone else's. A survivor is kept, for the finalizer to try again,
          // and so is its owned-process record, for the next boot.
          if (outcome !== "survived") {
            if (record.cli === cli) record.cli = undefined;
            yield* releaseContained(cli);
          }
          forgetIfFinished(record);
          if (outcome === "survived") {
            yield* Effect.logError(
              "an ended Claude Code session's CLI survived SIGKILL; it may still be running",
              {
                sessionId: record.sessionId,
                pid: child.pid,
                cause: new HarnessFailed({
                  kind: "survived_kill",
                  message: `the Claude Code CLI ${String(child.pid)} survived SIGKILL`,
                  sessionId: record.sessionId,
                }),
              },
            ).pipe(asHarnessFailure(failureInstance));
          } else if (outcome === "killed") {
            yield* Effect.logWarning(
              "an ended Claude Code session's CLI ignored SIGTERM and was killed",
              { sessionId: record.sessionId, pid: child.pid },
            );
          }
        });

      /**
       * Drops a record from {@link records} once nothing of it is left to stop: its query is
       * closed and its CLI, and everything the CLI started, are gone. {@link sessions} keeps
       * it, for the reason given there; the finalizer has nothing to do for it.
       */
      const forgetIfFinished = (record: SessionRecord): void => {
        if (record.closed && record.cli === undefined) records.delete(record);
      };

      /** Closes one session's query and stops its CLI: the whole of ending it. */
      const endRecord = (record: SessionRecord): Effect.Effect<void> =>
        Effect.andThen(closeSession(record), stopCli(record));

      // Every CLI goes with the layer, at once rather than one after another: each stop is
      // bounded, but a shutdown waiting on them in turn would wait for the sum.
      yield* Effect.addFinalizer(() =>
        Effect.forEach([...records], endRecord, {
          concurrency: "unbounded",
          discard: true,
        }),
      );

      /**
       * The SDK's `spawnClaudeCodeProcess` for one session: the CLI it was going to start,
       * started by this harness instead, `detached` so that it leads a process group of its
       * own and {@link stopCli} can stop it with every tool process it starts.
       *
       * Everything the SDK decides is unchanged — the binary (the one it carries, whose
       * build is logged as a diagnostic), the arguments, the directory — except that bit's
       * own settings are taken out of the environment ({@link agentEnvironment}).
       * What moves here is the process, and the one thing the SDK's own spawn did with it
       * that a custom one does not: reading stderr. It is drained here, because an unread
       * pipe fills and stalls the CLI, and logged as before.
       *
       * Detached, the CLI no longer gets the terminal's `SIGINT` with the server, so it is
       * stopped by this layer's finalizer. **A server killed outright runs no finalizer**,
       * and a CLI in the middle of a turn does not exit on its stdin's EOF: it finished its
       * tool (up to CC's own 600 s limit) and went on with the turn, unsupervised, for 10+
       * minutes (phase B review 2, M1). So, as for Pi (`piClient.ts`):
       *
       * - **a systemd user scope per CLI** when the server can give one
       *   ({@link ClaudeCodeHarnessOptions.containment}): `systemd-run` `exec`s the CLI in
       *   place, so the pid and the pipes the SDK talks over are the CLI's own; the scope
       *   holds every tool it starts, a Bash tool in a session of its own included, and its
       *   watcher ends the whole scope about 1.5 s after this server's pid goes
       *   (`SCOPE_SCRIPT`). That is the prompt end; and
       * - **an owned-process record** of the CLI while it runs
       *   ({@link ClaudeCodeHarnessOptions.recordDirectory}), so the next boot ends one that
       *   is still there — a `bun --watch` restart keeps the server's pid, so the watcher does
       *   not fire, and a server without a user manager has no scope at all. The record's
       *   command names the session, never the CLI's argv: that carries its MCP
       *   configuration.
       *
       * Its MCP calls into bit fail with the server gone either way: the credential dies
       * with the process that issued it.
       */
      const spawnOwnedCli =
        (record: SessionRecord) => (spawnOptions: SpawnOptions) => {
          const { child, contained } = spawnContainedCli(spawnOptions, {
            scopes,
            unitName: record.sessionId,
            description: `bit Claude Code session ${record.sessionId}`,
            memoryMax: options.memoryMax,
            serverPid,
            recordDirectory: options.recordDirectory,
            recordCommand: `Claude Code CLI of session ${record.sessionId}`,
          });
          const pid = child.pid;
          const cli: OwnedCli | undefined =
            contained === undefined
              ? undefined
              : { child, ...contained, stopping: undefined, stopAsked: false };
          record.cli = cli;
          // See `OwnedCli.tree`. Unref'd: a CLI's watch must not keep the server alive.
          const watch =
            cli === undefined
              ? undefined
              : setInterval(() => {
                  cli.tree.refresh();
                }, cliTreeRefresh);
          watch?.unref();
          record.stderrTail = "";
          record.cliExit = undefined;
          child.stderr.setEncoding("utf8");
          child.stderr.on("data", (data: string) => {
            record.stderrTail = (record.stderrTail + data).slice(-STDERR_TAIL);
            // Diagnostics only. A line on the CLI's stderr is not an outcome, and this must
            // not be able to fail the run.
            void runDetached(
              Effect.logDebug("claude code stderr", {
                sessionId: record.sessionId,
                data,
              }),
            ).catch(() => undefined);
          });
          child.stderr.on("error", () => undefined);
          child.once("exit", (code, signal) => {
            clearInterval(watch);
            // Registered before the SDK's own listener (the SDK is handed the child after
            // this), so a stream failing on this exit finds it here.
            // A process that traps a signal and exits on it says so with 128 + its number:
            // the real CLI exits 143 on a SIGTERM (er review 2, R2-N1), so name it.
            const exitSignal = signalOfExitCode(code);
            record.cliExit =
              signal ??
              `code ${String(code)}${exitSignal === undefined ? "" : ` (${exitSignal})`}`;
            // A scope stopped for memory says so: "exited (SIGTERM)" alone would read as
            // a stop someone asked for.
            if (cli?.scope?.outOfMemoryNow() === true) {
              record.cliExit = `${record.cliExit}: the session ran out of ${options.memoryMax === undefined ? "memory" : `its memory limit (${options.memoryMax})`}`;
            }
            /*
             * Not one this harness ended: a CLI that fails on its own says why on stderr,
             * and one killed by a signal — the kernel for memory, a SIGKILL or SIGTERM from
             * outside — is as much a harness failure (er fix 1, M1), as Pi's death is. A
             * stop bit asked for itself — an end, a forced end, the layer's finalizer at
             * shutdown — closes the session or marks the CLI first, and is not reported;
             * an operator's Stop is an `interrupt()`, which leaves the CLI running.
             *
             * Decided before the clean-up below: stopping what a dead CLI left in its scope
             * or group is a stop bit asks for, and marks the CLI as one (`stopAsked`). A
             * real CLI always leaves its scope's watchers, so read after it, every death
             * looked asked-for and none was reported (er fix 1, live check).
             */
            const failed = signal !== null || (code !== null && code !== 0);
            if (failed && !record.closed && cli?.stopAsked !== true) {
              record.cliFailed = true;
              const outOfMemory = cli?.scope?.outOfMemoryNow() === true;
              const exited = outOfMemory
                ? "a Claude Code CLI's scope was killed for memory"
                : signal !== null || exitSignal !== undefined
                  ? "a Claude Code CLI was killed by a signal bit did not send"
                  : "a Claude Code CLI exited with a failure";
              void runDetached(
                Effect.logError(exited, {
                  sessionId: record.sessionId,
                  code,
                  signal: signal ?? exitSignal ?? null,
                  unit: cli?.scope?.unit,
                  memoryMax: options.memoryMax,
                  stderr: record.stderrTail,
                  cause: new HarnessFailed({
                    kind: "process_exited",
                    message: `the Claude Code CLI exited ${signal === null ? `with code ${String(code)}${exitSignal === undefined ? "" : ` (${exitSignal}, which it caught)`}` : `on ${signal}`}${outOfMemory ? ", out of memory" : ""}`,
                    sessionId: record.sessionId,
                  }),
                }).pipe(asHarnessFailure(failureInstance)),
              ).catch(() => undefined);
            }
            if (cli !== undefined) {
              /*
               * Straight after the runtime reaped it, while its group's id cannot have been
               * handed on if anything is left in it: what it left running there is taken in
               * now, and if nothing is left, `record.cli` goes, so a stop asked for later —
               * an end, the finalizer — signals nothing at a pid that may be a stranger's
               * by then (A6 F5's third review).
               *
               * If something is left, it is stopped now rather than at an end that may be
               * a long way off: a CLI that died on its own — crashed, OOM-killed — leaves
               * its tools running with nobody's session over them (A6 F5's fourth review).
               * Not when a stop is already under way: that one is waiting for this exit.
               */
              cli.tree.adoptOrphanedGroup();
              if (record.cli === cli) {
                if (!cli.tree.alive()) {
                  record.cli = undefined;
                  forgetIfFinished(record);
                  void runDetached(releaseContained(cli)).catch(
                    () => undefined,
                  );
                } else if (cli.stopping === undefined) {
                  void runDetached(
                    Effect.andThen(
                      // A scope always holds its watchers for a moment after the CLI, so
                      // only a tracked tree's leftovers are news.
                      cli.scope === undefined
                        ? Effect.logWarning(
                            "a Claude Code CLI exited and left processes it started running; stopping them",
                            { sessionId: record.sessionId, pid, code, signal },
                          )
                        : Effect.logDebug(
                            "a Claude Code CLI exited; stopping its scope",
                            {
                              sessionId: record.sessionId,
                              pid,
                              unit: cli.scope.unit,
                            },
                          ),
                      stopCli(record),
                    ),
                  ).catch(() => undefined);
                }
              }
            }
          });
          if (cli !== undefined && !cli.ownsGroup && cli.scope === undefined) {
            void runDetached(
              Effect.logWarning(
                "could not verify a Claude Code CLI leads its own process group; ending its session stops the CLI only, not the tools it started",
                { sessionId: record.sessionId, pid },
              ),
            ).catch(() => undefined);
          }
          // Ended while the SDK was still starting it: nothing may run, so it is stopped as
          // soon as it exists.
          if (record.closed) {
            void runDetached(stopCli(record)).catch(() => undefined);
          }
          return child;
        };

      const recordFor = (
        operation: string,
        sessionId: string,
      ): Effect.Effect<SessionRecord, HarnessTransportError> => {
        const record = sessions.get(sessionId);
        return record === undefined
          ? Effect.fail(
              transport(
                operation,
                `this process holds no session ${sessionId}`,
                { tag: SESSION_NOT_FOUND_TAG, status: 404 },
              ),
            )
          : Effect.succeed(record);
      };

      /**
       * Drains one query into its session's narration, and settles it.
       *
       * Runs as a detached fiber for the life of the session. It is **not** what decides
       * the run's outcome — the supervisor ranks `sessionStatus` first — but it is where
       * the outcome comes *from*, because `result` is the only place the SDK states one.
       *
       * A failure from the generator completes `idle` as a failure, which the supervisor
       * reads as `waitFailed`: our stream losing its answer says nothing about what the
       * session did (DECISIONS.md §15), and the prompt is never resubmitted.
       */
      /**
       * A turn opened, at its first frame. What it is about is the background tasks that
       * notified since the last opening ({@link SessionRecord.notified}): those leave
       * {@link SessionRecord.stoppedHere}, since this turn is where the agent hears of them.
       *
       * A turn the CLI opened **on its own** (no message of the operator's waiting) is
       * **stopped at once** when a Stop all armed a quell for every task it is about
       * ({@link SessionRecord.quellFor}), inside the window: the notification turn of a
       * sub-agent a card's Stop stopped, which the operator then stopped everything after.
       * One about anything else — a timer the operator asked for after the Stop all, say
       * (A7-S review 2) — runs, as does one about nothing bit can name.
       *
       * The `interrupt()` is the one a Stop sends, marked the same way, so the turn's
       * `result` reads `interrupted`; it is not waited for, since this is the pump's own
       * loop, and one the CLI refuses is logged and leaves the turn to run.
       *
       * V2(chat): matched by order, not by content — the SDK names neither the task nor the
       * notification at the turn's `system/init` (measured), so "the notifications since
       * the last opening" stands in. A notification the CLI folds into a running turn
       * between tool rounds stays in {@link SessionRecord.notified} until the next opening,
       * where it can only keep a quell from firing, never make one fire on other work. And an
       * operator message accepted after the Stop all disarms the quell, so a stopped
       * sub-agent whose notification turn comes after it is answered by the agent.
       */
      const turnOpened = (record: SessionRecord, live: HarnessQuery): void => {
        const about = [...record.notified];
        record.notified.clear();
        for (const taskId of about) record.stoppedHere.delete(taskId);
        if (record.unanswered.size > 0) return;
        const armed =
          Date.now() < record.quellUntil &&
          about.length > 0 &&
          about.every((taskId) => record.quellFor.has(taskId));
        for (const taskId of about) record.quellFor.delete(taskId);
        if (record.quellFor.size === 0) record.quellUntil = 0;
        if (!armed) return;
        record.interrupted = true;
        record.interruptMoved = false;
        void runDetached(
          Effect.logInfo(
            "a turn Claude Code opened on its own after a Stop all, to tell the agent of background work that was stopped, is stopped as it opens",
            { sessionId: record.sessionId, tasks: about },
          ),
        ).catch(() => undefined);
        live.interrupt().catch((cause: unknown) => {
          void runDetached(
            Effect.logWarning(
              "a Claude Code session would not stop the turn it opened about a sub-agent stopped before a Stop all; the turn runs",
              { sessionId: record.sessionId, detail: String(cause) },
            ),
          ).catch(() => undefined);
        });
      };

      /**
       * The stream failed with a turn in flight and nobody here closing it: the CLI died
       * (crashed, was killed, ran out of memory) or the SDK lost it. Said in the thread as Pi
       * says its process exiting (slice 3 fix 2, M1) — live, before the narration ends, and
       * kept for the replay ({@link exits}), since the transcript holds what was finished
       * and nothing about why the turn stopped. Between turns nothing is said, as on Pi: no
       * turn was cut, and the next message resumes the session.
       *
       * The partial reply the turn was streaming is not kept, as on Pi: a block no harness
       * stored is only ever drawn while its turn runs, and this one has stopped.
       */
      const diedMidTurn = (
        record: SessionRecord,
        failure: HarnessTransportError,
      ): void => {
        if (record.closed) return;
        if (!record.turnOpen && record.unanswered.size === 0) return;
        // The CLI's own exit, or else what the SDK's failure says of it.
        const said = /terminated by signal (\w+)|exited with code (-?\d+)/.exec(
          failure.message,
        );
        const how =
          record.cliExit ??
          said?.[1] ??
          (said?.[2] === undefined ? undefined : `code ${said[2]}`);
        const exit: ProcessExit = {
          at: Date.now(),
          duringTurn: true,
          message: processExitMessage({
            process: "The Claude Code process",
            how,
            untaken: record.untaken.size,
          }),
        };
        exits.set(record.sessionId, [
          ...(exits.get(record.sessionId) ?? []),
          exit,
        ]);
        Queue.offerUnsafe(record.narration, exitNarration(exit));
      };

      const pump = (record: SessionRecord): Effect.Effect<void> =>
        Effect.gen(function* () {
          const live = record.query;
          if (live === undefined) return;
          const drained = yield* Effect.result(
            Effect.tryPromise({
              try: async () => {
                for await (const message of live) {
                  // Read before the frame is narrated: the steer that cut it is still untaken.
                  const cut = cutBySendNow(record, message);
                  const outcome = outcomeOf(
                    message,
                    stopHolds(record, message),
                    cut,
                  );
                  trackTask(record, message);
                  showTurn(record, message);
                  if (answeredUuids(message) !== undefined) {
                    record.stamped = true;
                  }
                  if (
                    message.type !== "result" &&
                    !record.turnOpen &&
                    opensTurn(message)
                  ) {
                    /*
                     * A turn has begun, the CLI's own included. A conversation that had gone
                     * idle gets a fresh `idle`, as `prompt` gives it for a message it
                     * accepts, so `waitForIdle` asked now waits for this turn.
                     */
                    record.turnOpen = true;
                    if (
                      record.multiTurn &&
                      Deferred.isDoneUnsafe(record.idle)
                    ) {
                      record.idle = Deferred.makeUnsafe<void, HarnessFailure>();
                    }
                    turnOpened(record, live);
                  }
                  if (message.type === "result") {
                    record.outcome = outcome;
                    /*
                     * The interrupt was for this turn. A conversation's query outlives it, and
                     * the next turn — a queued message running straight after, say — has not
                     * been interrupted by anyone.
                     *
                     * **Unless a Send now cut this turn before the Stop reached it** (A6 U6
                     * review 3): the CLI then stops the turn the Send now opens, B's, and that
                     * turn's `result` is the Stop's (measured, see `cutBySendNow`). Cleared
                     * there, so an untaken `now` steer — whose turn's `result` is coming —
                     * is what the flag waits on.
                     */
                    const moved = cut && record.interrupted;
                    if (record.multiTurn) record.interrupted = moved;
                    record.interruptMoved = moved;
                    record.turnShown.wrote = false;
                    record.turnShown.stopped = false;
                    record.cost = message.total_cost_usd;
                    record.tokens = message.usage as unknown as Record<
                      string,
                      unknown
                    >;
                    record.turnOpen = false;
                    answer(record, message);
                  }
                  // Before the frame's own entries: the turn that took a steer is that
                  // steer's work, so its first words sort after the take.
                  for (const entry of takenNarration(record, message)) {
                    Queue.offerUnsafe(record.narration, entry);
                  }
                  for (const entry of narrate(message, outcome, record)) {
                    Queue.offerUnsafe(record.narration, entry);
                    // An error the harness said — a provider refusal, a turn that broke or
                    // spent its retries — is a harness failure for the error reporter.
                    const failed = failedTurnLog(
                      failureInstance,
                      record.sessionId,
                      entry,
                    );
                    if (failed !== undefined)
                      void runDetached(failed).catch(() => undefined);
                  }
                  if (cut) {
                    Queue.offerUnsafe(
                      record.narration,
                      carriedNarration(record, message),
                    );
                  }
                  if (message.type !== "result") continue;
                  /*
                   * One `result` per turn, and a steered session has two of them.
                   *
                   * DECISIONS.md §24.1 measured this directly: the SDK answers a second
                   * accepted message with its own `result`, `num_turns: 1` and its own
                   * `user_message_uuids` — nothing folds. This loop used to `break` here
                   * unconditionally ("one prompt, one turn"), and under a steer that first
                   * `result` belongs to the turn the steer took over from: breaking ended
                   * narration, completed `idle` and closed the query while the directive's
                   * own turn was still to run, so the supervisor would settle a round that
                   * was about to produce its real answer.
                   *
                   * So the session is only finished when every message it has accepted has
                   * been answered — by uuid, so a turn the CLI ran on its own neither
                   * finishes it early nor leaves it waiting. See `SessionRecord.unanswered`.
                   */
                  if (record.unanswered.size > 0) continue;
                  if (record.multiTurn) {
                    /*
                     * A conversation: the turn is over and the session is not.
                     *
                     * `doneUnsafe` rather than yielding `Deferred.succeed`, because this is
                     * inside a plain `async` callback and there is nowhere to yield — and
                     * because the alternative, breaking out to complete it in Effect and
                     * re-entering the loop, would **close the query**: leaving a
                     * `for await` calls the iterator's own `return()`, which finishes the
                     * SDK's generator. That is right for a round and would make the
                     * operator's second message unanswerable.
                     */
                    Deferred.doneUnsafe(record.idle, Effect.void);
                    continue;
                  }
                  // One prompt, one turn: closing the generator here is the intent, and
                  // `settling` is set in the same microtask so a steer cannot be accepted
                  // into the gap before `closeSession` runs.
                  record.settling = true;
                  break;
                }
              },
              catch: (cause) =>
                transport(
                  "query.stream",
                  `the Claude Code stream ended in failure: ${String(cause)}${
                    !record.cliFailed || record.stderrTail.trim() === ""
                      ? ""
                      : `; the CLI's stderr ended: ${record.stderrTail.trim()}`
                  }`,
                  // The query closes after this: what was queued in the CLI goes with it.
                  { tag: SESSION_PROCESS_GONE_TAG },
                ),
            }),
          );
          if (drained._tag === "Failure") diedMidTurn(record, drained.failure);
          // The `for await` is over however it ended — an error, the single-turn `break`, or
          // a conversation's stream finishing because the CLI exited cleanly — and the
          // query with it: there is nothing left to prompt, and `closeSession` follows.
          record.settling = true;
          // After `settling`, so a switch woken by this reads the session as going: it is
          // resumed on this call stack, before `closeSession` runs.
          Deferred.doneUnsafe(record.ended, Effect.void);
          yield* drained._tag === "Failure"
            ? Deferred.fail(record.idle, drained.failure)
            : Deferred.succeed(record.idle, undefined);
          yield* closeSession(record);
        });

      /**
       * Reads the session's context window into its record, in the background.
       *
       * Bounded, its failure logged at debug and discarded, and `contextLimit` simply stays
       * unset: a read that does not answer costs a percentage on a meter and nothing else.
       * Into the layer's scope, like the pump, so it is not interrupted by the caller
       * returning and is interrupted on shutdown.
       *
       * Asked at launch and again after every model switch, because the window is the
       * *model's* as this session resolved it, and a switch can change it.
       */
      const readContextLimit = (
        record: SessionRecord,
        live: HarnessQuery,
        asked: string = record.model,
      ): Effect.Effect<void> =>
        Effect.asVoid(
          Effect.forkIn(
            Effect.ignore(
              Effect.timeout(
                Effect.tap(
                  Effect.tryPromise({
                    // `summary`: the window is the same either way, and `full` would
                    // count every category (~1 s of token-count calls) on each launch
                    // and switch for a figure nobody reads here.
                    try: () => live.getContextUsage({ detail: "summary" }),
                    catch: (cause) =>
                      transport(
                        "context_usage",
                        `the session would not report its context window: ${String(cause)}`,
                      ),
                  }),
                  (usage) =>
                    Effect.sync(() => {
                      // Asked at a launch and right after a switch returned, so the model
                      // it names is the provider's spelling of `asked` (measured:
                      // `glm-5.3` straight after `setModel("opus")` on z.ai).
                      spellings.learn(usage.model, asked);
                      const max = usage.maxTokens;
                      record.contextLimit =
                        max !== undefined && Number.isFinite(max)
                          ? max
                          : undefined;
                    }),
                ),
                controlTimeout,
              ),
              {
                log: "Debug",
                message:
                  "could not read this Claude Code session's context window; its meter will show tokens and no percentage",
              },
            ),
            harnessScope,
          ),
        );

      /**
       * Launches the query for one session, with the prompt held back.
       *
       * The gate is the point. `query()` starts with no MCP servers — see difference (2) in
       * the file header — so the registration has to go over the control channel before
       * the model sees the prompt. The input iterable therefore awaits `release` before
       * yielding, and `release` is called after `setMcpServers` has answered.
       *
       * The iterable never completes on its own. Ending it would close the CLI's stdin,
       * and a session whose input has ended is one `interrupt()` has nothing to reach; the
       * query is ended by {@link closeSession} instead, which is the one place a session's
       * lifetime is decided.
       */
      const launch = (
        record: SessionRecord,
        content: UserContent,
      ): Effect.Effect<void, HarnessTransportError> =>
        Effect.gen(function* () {
          const released = Promise.withResolvers<void>();
          record.release = released.resolve;

          /**
           * Messages waiting to be handed to the SDK, oldest first.
           *
           * **A queue rather than one message and a parked promise**, which is what this
           * was. The old shape could yield exactly once, so a second accepted message had
           * nowhere to go; `AgentHarness.prompt`'s `steer` and a multi-turn conversation
           * both need "yield again, whenever", and DECISIONS.md §24.1's probe drives the
           * SDK with this same arrangement.
           */
          const pending: SDKUserMessage[] = [];
          record.offer = (message) => {
            pending.push(message);
            const waiting = record.wake;
            record.wake = undefined;
            waiting?.();
          };
          // The opening prompt is message one. Recorded here rather than in `prompt`, so
          // that `unanswered` is true from the moment anything can be read from it.
          const opening = crypto.randomUUID();
          record.unanswered.add(opening);
          record.offer(userMessage(record, content, opening, undefined));

          const input = async function* (): AsyncGenerator<SDKUserMessage> {
            await released.promise;
            for (;;) {
              if (record.closed) return;
              const next = pending.shift();
              if (next !== undefined) {
                yield next;
                continue;
              }
              // Held open deliberately; see this function's header. `record.wake` is what
              // `offer` and `closeSession` use to get this loop moving again, so the
              // generator parks here between turns rather than ending.
              await new Promise<void>((resolve) => {
                record.wake = resolve;
              });
            }
          };

          const started = yield* Effect.try({
            try: () =>
              sdk.query({
                prompt: input(),
                options: {
                  cwd: record.directory,
                  model: record.model,
                  // The instance's folder and retry bound, when it has them. Passed here
                  // and not only at the spawn, because the SDK reads `CLAUDE_CONFIG_DIR`
                  // off `env` for its own bookkeeping beside the CLI's.
                  ...(instanceEnvironment === undefined
                    ? {}
                    : { env: instanceEnvironment }),
                  /*
                   * `resume` or `sessionId`, never both.
                   *
                   * The SDK's own doc on `sessionId`: "Cannot be used with `continue` or
                   * `resume` unless `forkSession` is also set", and a `sessionId` naming a
                   * session that already has turns is refused "already in use". So a resumed
                   * session names itself through `resume`, which the SDK documents as
                   * "Loads the conversation history from the specified session" — the same
                   * option `forkSession`'s doc points at as how a session is resumed.
                   *
                   * **No `forkSession` and no `resumeSessionAt`.** A fork would mint a new
                   * session id, which would lose the one thing a resume is for: the session
                   * index groups by `harness_session_id`, and a fork would show one
                   * conversation as two rows again. `resumeSessionAt` truncates a resume to
                   * a chosen point, which is a rewind and is nobody's intent here.
                   *
                   * V2(chat): rewinding a conversation to an earlier message is not offered.
                   * Claude Code could: `resumeSessionAt` (same session id, a new branch in
                   * the transcript).
                   * What neither undoes is what the agent wrote into bit through MCP after
                   * that message, so a rewind would leave the agent believing it had not
                   * written entries the Scope tab still shows. Proper V2: tie each MCP write
                   * to the turn that made it, then rewind conversation and writes together
                   * (or tell the agent what survived), as an in-place rewind so the session
                   * keeps one id and one row.
                   *
                   * **A resume cannot raise a dialog on this transport**, which is worth
                   * stating because the dialog is the caveat S2.5 carries. The CLI emits a
                   * `request_user_dialog` only for a `dialog_kind` the client declared in
                   * `supportedDialogKinds`, fails closed on absence, and the SDK's doc is
                   * explicit that "omitting the option entirely means no dialogs are
                   * emitted, even with `onUserDialog` wired". This query passes neither, so
                   * a dialog-gated flow degrades to its no-dialog behaviour rather than
                   * parking on an answer nothing here would give it.
                   */
                  ...(record.resumed
                    ? { resume: record.sessionId }
                    : { sessionId: record.sessionId }),
                  // Spread rather than passed as `undefined`: the SDK reads an absent
                  // `effort` as "whatever this model does", and an explicit `undefined`
                  // is the same thing said less clearly.
                  ...(record.effort === undefined
                    ? {}
                    : { effort: record.effort }),
                  // The operator's settings decide what bit does not pre-approve; stated
                  // rather than defaulted so a future default cannot change that.
                  settingSources: ["user", "project", "local"],
                  /*
                   * A skill body is text, never a command (F3 review 1, L1). Claude Code
                   * runs a `` !`cmd` `` line of a skill's body itself when an agent opens
                   * the skill, outside the tool stream: no tool call, no hook, nothing in
                   * the transcript (measured, CLI 2.1.332). With this the line reads
                   * `[shell command execution disabled by policy]` instead. For every
                   * session of every role, bit's skills and the operator's own alike; the
                   * flag layer sits above the operator's settings files.
                   */
                  settings: { disableSkillShellExecution: true },
                  // No prompt either way. `preapproved`: the operator's settings plus
                  // `preapprovedTools` are what allow a call; `full`: every call runs
                  // unless the operator's deny rules or hooks refuse it. See the header
                  // and `permissionOptions`.
                  ...permissionOptions(record),
                  // The persona, bit's role protocol and the task pointer (slice F), after
                  // Claude Code's own prompt. Passed on a resume too: the CLI keeps what it
                  // recorded for the conversation, and the same text is what it recorded.
                  ...(record.systemPrompt === undefined
                    ? {}
                    : {
                        systemPrompt: {
                          type: "preset" as const,
                          preset: "claude_code" as const,
                          append: record.systemPrompt,
                        },
                      }),
                  /*
                   * The operator's answers to `AskUserQuestion`, for a conversation only (A7-Q).
                   * See `answerHook` for what was measured and why the permission mode
                   * does not move.
                   *
                   * Only for a session opened with `operatorQuestions` — today the importer's
                   * and the goal conversation's (goal-loop slice 4b: the goal chat draws the
                   * dock and answers through `answerGoalQuestion`).
                   *
                   * V2(chat): a worker attempt and a planner round are not offered the tool —
                   * nothing draws their questions yet, so one would park the agent until the
                   * hook's day-long timeout. When the planner and worker chats are built on
                   * the shell (whose dock already takes any session's question), open them
                   * with `operatorQuestions`, give them a route to answer through, and their
                   * questions count in Needs you already (the narration bus's `waiting`).
                   */
                  ...(asksOperator(record)
                    ? { canUseTool: refuseEveryPrompt }
                    : {}),
                  /*
                   * A checking role reads the operator's proxy (round goaldef, part D): a
                   * `reads` session's read-only tools of the operator's MCP servers are
                   * allowed by `readOnlyMcpHook`, which the session's permission mode
                   * would otherwise refuse unless the operator had written an allow rule
                   * for each into the instance's settings.
                   */
                  ...sessionHooks(record),
                  /*
                   * bit's skills for the role (thin briefing D6): one local plugin each, on
                   * a resume too, since the CLI does not keep them in the transcript. Beside
                   * the operator's own plugins and skills, which `settingSources` still
                   * loads — the SDK's `skills` filter would hide those, so it is not used.
                   * `skipMcpDiscovery`, so a plugin can never bring an MCP server; its hooks
                   * would still run, which is why `skillStore.ts` keeps nothing in the
                   * folder but the skill. Absent rather than `[]` when there are none.
                   */
                  ...(record.skills.length === 0
                    ? {}
                    : {
                        plugins: record.skills.map((skill) => ({
                          type: "local" as const,
                          path: skill.pluginDir,
                          skipMcpDiscovery: true,
                        })),
                      }),
                  // Without this, a subagent's text never reaches the stream. Narration
                  // drops it (A6 U14); kept for V2 — see the header.
                  forwardSubagentText: true,
                  // Needed for `messages` to have anything to read later.
                  persistSession: true,
                  /*
                   * A block streamed as it is written (A6 F8), for a conversation only.
                   *
                   * Only the importer and goal conversations show partials, and they are
                   * the only `multiTurn` sessions (`harness/liveAgentSessions.ts`). A
                   * worker's attempt and a planner round would have each block's
                   * hundreds of frames serialised by the CLI, parsed by the SDK and
                   * mapped here only for their supervisors to drop the deltas before the
                   * bus (`narratesOnSharedBus`); the option is per `query()`, so they do
                   * not ask. Their finished blocks then carry no `blockId`, as before.
                   */
                  includePartialMessages: record.multiTurn,
                  /*
                   * A conversation's thinking carries words (A6 F8's review). Without this the
                   * API sends a thinking block's text as `""` and the operator sees an empty
                   * "Thinking" row; with it, a summary. A worker or a round shows thinking to
                   * nobody, so it does not ask.
                   *
                   * **The display alone, not the SDK's `thinking` option.** That option always
                   * adds `--thinking=adaptive` as well (unless given a budget), which turns a
                   * thinking *mode* on and is refused by Haiku 4.5; `--thinking-display`
                   * changes only what an existing thinking block shows. Measured on CLI
                   * 2.1.310: haiku-4-5 thinking 0 → 966 characters, sonnet-5 0 → 95, output
                   * tokens about the same.
                   *
                   * Set at launch and never changed for a live session, because the display
                   * mode is part of the request and moving it mid-session would break the
                   * prompt cache. A session resumed by this build from one started before it
                   * pays that break once, on its first turn.
                   *
                   * `extraArgs` is an untyped passthrough onto the CLI's argv: nothing checks
                   * the flag's name or its value. `claude --help` does not list
                   * `--thinking-display` (2.1.310 accepts it in its argument parser without
                   * documenting it), so the only check on a CLI upgrade is a real run: a
                   * multi-turn session's thinking blocks must still carry words.
                   */
                  ...(record.multiTurn
                    ? { extraArgs: { "thinking-display": "summarized" } }
                    : {}),
                  // This harness starts the CLI, so that ending the session can stop it at
                  // once; stderr is read there. See `spawnOwnedCli`.
                  spawnClaudeCodeProcess: spawnOwnedCli(record),
                },
              }),
            catch: (cause) =>
              transport(
                "query.start",
                `the Claude Agent SDK would not start a session: ${String(cause)}`,
              ),
          });
          record.query = started;

          // Forked into the *layer's* scope and not the caller's. The caller is the
          // supervisor's `prompt` call, which returns as soon as the prompt is accepted,
          // and a pump that died with it would leave `idle` uncompleted — a run that hangs
          // instead of settling. The layer's scope is also what interrupts it on shutdown,
          // so there is no fiber to leak either way.
          yield* Effect.forkIn(pump(record), harnessScope);

          /*
           * The session's context window, read beside the run rather than in it.
           *
           * Forked for two reasons. It is a control round trip to a subprocess that has
           * just started, so awaiting it here would delay the moment the prompt is accepted
           * — and the caller of this is the supervisor, which has a run to get going. And a
           * window is a *denominator*: a read that does not answer costs a percentage on a
           * meter, which must never be allowed to cost a run. See `readContextLimit`.
           */
          yield* readContextLimit(record, started);

          if (Object.keys(record.mcpServers).length > 0) {
            const registered = yield* Effect.result(
              Effect.timeout(
                Effect.tryPromise({
                  try: () => started.setMcpServers(record.mcpServers),
                  catch: (cause) =>
                    transport(
                      "mcp_set_servers",
                      `the session would not accept its MCP registration: ${String(cause)}`,
                    ),
                }),
                controlTimeout,
              ),
            );
            if (registered._tag === "Failure") {
              // Nothing has been prompted yet, so this refuses the prompt rather than
              // starting a worker with no tools — which is the failure mode that is
              // silent, because a worker with no `record_observation` simply records
              // nothing.
              yield* closeSession(record);
              return yield* registered.failure._tag === "TimeoutError"
                ? transport(
                    "mcp_set_servers",
                    "the session did not acknowledge its MCP registration within the control bound",
                    { tag: "TimeoutError" },
                  )
                : registered.failure;
            }
          }

          released.resolve();
        });

      const createSession: AgentHarness["Service"]["createSession"] = Effect.fn(
        "claudeCodeHarness.createSession",
      )(function* (input) {
        // A resume names the session it is continuing; `sessionId` is ignored beside it,
        // as the seam says and as the SDK requires. See `SessionRecord.resumed`.
        const sessionId =
          input.resume ?? input.sessionId ?? newClaudeCodeSessionId();
        const narration = yield* Queue.sliding<HarnessNarration, Cause.Done>(
          NARRATION_BUFFER,
        );
        const idle = yield* Deferred.make<void, HarnessFailure>();
        const record: SessionRecord = {
          sessionId,
          title: input.title,
          spellings,
          model: input.model,
          effort: claudeCodeEffortOf(input.options),
          switchUnsettled: false,
          switching: yield* Semaphore.make(1),
          directory: input.directory,
          mcpServers: {},
          narration,
          multiTurn: input.multiTurn === true,
          operatorQuestions: input.operatorQuestions === true,
          fetchesPages: input.fetchesPages === true,
          readsOwnFolder: input.readsOwnFolder === true,
          readOnlyMcpTools: new Set<string>(),
          permissions: input.permissions?.["claude-code"] ?? "preapproved",
          systemPrompt: input.systemPrompt,
          skills: input.skills ?? [],
          resumed: input.resume !== undefined,
          idle,
          ended: yield* Deferred.make<void>(),
          unanswered: new Set<string>(),
          untaken: new Map<string, string>(),
          takenTogether: new Map<string, readonly string[]>(),
          sentNow: new Set<string>(),
          turnShown: { wrote: false, stopped: false },
          turnOpen: false,
          stamped: false,
          settling: false,
          deliveredIds: new Set<string>(),
          slotted: new Set<string>(),
          stopHoldsSlots: false,
          query: undefined,
          release: undefined,
          offer: undefined,
          wake: undefined,
          outcome: undefined,
          cost: undefined,
          tokens: undefined,
          contextLimit: undefined,
          lastCallId: undefined,
          lastCallModel: undefined,
          calls: [],
          streamed: { messageId: undefined, index: undefined, kind: undefined },
          subagents: new Map(),
          questions: new Map<string, HeldQuestion>(),
          interrupted: false,
          pendingCompaction: undefined,
          interruptMoved: false,
          safetyStops: new ClaudeCodeStops(),
          tasks: new Map<string, TrackedTask>(),
          wakeUpSet: false,
          stoppedHere: new Set<string>(),
          notified: new Set<string>(),
          quellFor: new Set<string>(),
          quellUntil: 0,
          closed: false,
          closedAt: undefined,
          cli: undefined,
          stderrTail: "",
          cliFailed: false,
          cliExit: undefined,
        };
        sessions.set(sessionId, record);
        records.add(record);
        // `parentSessionId` is ignored: Claude Code has no lineage concept to route prompt
        // caching through, and nothing in this application passes it for a worker session.
        const ref: SessionRef = { id: sessionId };
        handedOut.set(ref, record);
        return ref;
      });

      /** One control request to a live query, bounded and mapped like the others here. */
      const control = (
        operation: string,
        run: () => Promise<unknown>,
        refused: string,
      ): Effect.Effect<void, HarnessTransportError> =>
        Effect.tryPromise({
          try: run,
          catch: (cause) =>
            transport(operation, `${refused}: ${String(cause)}`),
        }).pipe(
          Effect.timeout(controlTimeout),
          Effect.catchTag("TimeoutError", () =>
            Effect.fail(
              transport(
                operation,
                `${refused} within the control bound; whether it took the change is unknown`,
                { tag: "TimeoutError" },
              ),
            ),
          ),
          Effect.asVoid,
        );

      /**
       * Moves a session this process holds onto another model, or another effort.
       *
       * Three states of the record, three answers:
       *
       * - **Created, not yet prompted** — no query exists, so there is nothing to ask. The
       *   record is changed and `launch` starts the query on the new model and effort.
       * - **Live** — `setModel`, then `applyFlagSettings({ effortLevel })`. The model goes
       *   first so the level is applied to the model it is meant for. The record changes
       *   one field at a time, each only after its request answered, which is what makes a
       *   retry after a partial failure send exactly what is still missing.
       * - **Settling, closed, or never held** — refused with `SESSION_NOT_FOUND_TAG`. See
       *   `AgentHarness.switchModel` on why that is a refusal and not a lost switch. That
       *   includes a query that closes **while a request is waiting**: a failure seen once
       *   the record is settling, closed or replaced is reported as not found, whatever the
       *   SDK said, because there is no live query left for the switch to be uncertain about.
       *
       * Switches on one session are taken one at a time, under the record's
       * {@link SessionRecord.switching} permit, so the record's fields follow the order the
       * CLI saw the requests in.
       *
       * **The level is always sent after a model change**, even when it equals the record's:
       * the record says what *we* last set, and whether the CLI keeps a flag-layer effort
       * across `setModel` is its business. Sending it costs one control request; not sending
       * it could leave the new model at a level nobody chose for it. With no model change and
       * the same level, nothing is sent at all, which is the idempotence the seam promises.
       */
      const switchModel: AgentHarness["Service"]["switchModel"] = Effect.fn(
        "claudeCodeHarness.switchModel",
      )(function* (sessionId, model, options) {
        const notLive = (detail: string) =>
          transport(
            "session.switchModel",
            `${detail}; a resume starts on the model it is opened with`,
            { tag: SESSION_NOT_FOUND_TAG, status: 404 },
          );
        const record = sessions.get(sessionId);
        if (record === undefined) {
          return yield* notLive(
            `this process holds no live session ${sessionId}, so there is no query to switch`,
          );
        }
        // `settling` as well as `closed`, for the reason `prompt` refuses a steer on it: the
        // pump has decided the session is over and `closeSession` is one Effect boundary
        // away, so a query that still answers now is one nothing will prompt again. And a
        // record that is no longer the one held for this id was replaced by a resume, whose
        // query took its model from its own `createSession`.
        const gone = (): boolean =>
          record.settling ||
          record.closed ||
          sessions.get(sessionId) !== record;
        /*
         * A request that fails *because the query went away* is the same answer as a
         * switch that arrived a moment later, not an uncertain one. The SDK rejects every
         * pending control request when a query closes (0.3.310's `Query.performCleanup`),
         * and `setModel` is answered in about a second, so an interrupt, a stream failure
         * or a single-turn session ending inside that second is not rare. Reported as a
         * plain transport failure, the caller would keep the row on the old model and the
         * next resume — which reads the row — would start on it. Whatever the CLI did with
         * the request, that query is not coming back.
         *
         * **The rejection can arrive before the record says so.** An interrupt or a turn
         * ending marks the record first and closes the query after, but a stream that
         * fails, or ends because the CLI exited, is closed by the SDK, which rejects the
         * pending requests before the pump sees the stream end: this fiber wakes while the
         * pump has not yet set `settling`. So a failed request waits, up to
         * `STREAM_END_GRACE`, for the pump to say the stream ended before `gone()` is read.
         * A timeout does not wait; see `STREAM_END_GRACE`.
         */
        const send = (
          operation: string,
          run: () => Promise<unknown>,
          refused: string,
        ): Effect.Effect<void, HarnessTransportError> =>
          control(operation, run, refused).pipe(
            Effect.catch((failure) =>
              (failure.tag === "TimeoutError"
                ? Effect.void
                : Effect.asVoid(
                    Effect.timeoutOption(
                      Deferred.await(record.ended),
                      STREAM_END_GRACE,
                    ),
                  )
              ).pipe(
                Effect.andThen(
                  Effect.suspend(() =>
                    Effect.fail(
                      gone()
                        ? notLive(
                            `session ${sessionId}'s query closed while ${operation} was waiting on its answer`,
                          )
                        : failure,
                    ),
                  ),
                ),
              ),
            ),
          );
        // Read and written only under the permit: see `SessionRecord.switching`. The checks
        // are inside it too, because a switch that waited may find the session closed, or
        // launched, by the one it waited behind.
        return yield* Semaphore.withPermit(
          record.switching,
          Effect.gen(function* () {
            if (gone()) {
              return yield* notLive(
                `this process holds no live session ${sessionId}, so there is no query to switch`,
              );
            }
            const effort = claudeCodeEffortOf(options);
            const live = record.query;
            if (live === undefined) {
              record.model = model;
              record.effort = effort;
              return;
            }
            const unsettled = record.switchUnsettled;
            const modelChanged = unsettled || record.model !== model;
            if (!modelChanged && record.effort === effort) return;
            // Set before the first request and cleared after the last, so any failure
            // between them — including a timeout, where the CLI may have taken the change
            // anyway — leaves the next call unable to skip on the strength of a stale record.
            record.switchUnsettled = true;
            if (modelChanged) {
              yield* send(
                "query.setModel",
                () => live.setModel(model),
                `the session would not move to model ${model}`,
              );
              record.model = model;
              // The window is the model's; until the new one answers, the meter shows no
              // percentage rather than the old model's.
              record.contextLimit = undefined;
              yield* readContextLimit(record, live);
            }
            yield* send(
              "query.applyFlagSettings",
              () => live.applyFlagSettings({ effortLevel: effort ?? null }),
              `the session would not take reasoning level ${effort ?? "default"}`,
            );
            record.effort = effort;
            record.switchUnsettled = false;
          }),
        );
      });

      const registerMcpServer: AgentHarness["Service"]["registerMcpServer"] =
        Effect.fn("claudeCodeHarness.registerMcpServer")(function* (
          sessionId,
          name,
          config: McpRegistration,
        ) {
          const record = yield* recordFor("mcp.add", sessionId);
          // Keyed by name on this session's own record, so one attempt's credential is
          // not reachable from another's session even in memory.
          record.mcpServers[name] = {
            type: "http",
            url: config.url,
            // Unwrapped only here, into the object that will travel in a control
            // request body. It never reaches argv; see the file header.
            headers: Object.fromEntries(
              Object.entries(config.headers).map(([key, value]) => [
                key,
                Redacted.value(value),
              ]),
            ),
            // Blocks session startup until the server is connected, so the turn-1 prompt
            // is built with our tools present rather than without them.
            alwaysLoad: true,
            // How long the CLI lets one of bit's tools run (findings loop F4): see
            // `BIT_MCP_TOOL_TIMEOUT_MS`.
            timeout: BIT_MCP_TOOL_TIMEOUT_MS,
          } as McpServerConfig;
        });

      /**
       * Takes a registration off this session's record, and off the live session when
       * there is one.
       *
       * Two cases, and they are not equally well established:
       *
       * - **Before the prompt**, this is complete: the record is the only place the
       *   registration exists, and `launch` reads it to build the one
       *   `mcp_set_servers` request the session ever receives. A name removed here never
       *   reaches the CLI at all.
       * - **After the prompt**, this pushes the remaining set over the same control
       *   channel `launch` used. That is the capability not being foreclosed, and it is
       *   **not** something Spike B measured. What §24.2 (question 2) did measure is
       *   narrower: a *late* `registerMcpServer` through this seam reaches the CLI not at
       *   all, because the seam writes the record and nothing re-pushes it. Whether the
       *   CLI drops an already-connected server when a later `mcp_set_servers` omits it
       *   was not tested, so this is written to be harmless either way: the credential is
       *   revoked by the caller regardless, and a Claude Code registration is
       *   session-scoped (§24.2 question 3), so the entry dies with the session even if
       *   the request changes nothing.
       *
       * A name that was never registered, or a session this process does not hold, is a
       * no-op: there is nothing of ours to remove, and reporting a failure would make
       * tidy-up an outcome.
       */
      const unregisterMcpServer: AgentHarness["Service"]["unregisterMcpServer"] =
        Effect.fn("claudeCodeHarness.unregisterMcpServer")(
          function* (sessionId, name) {
            const record = sessions.get(sessionId);
            if (record === undefined) return;
            if (!(name in record.mcpServers)) return;
            delete record.mcpServers[name];
            const live = record.query;
            if (live === undefined || record.closed) return;
            const pushed = yield* Effect.result(
              Effect.timeout(
                Effect.tryPromise({
                  // A copy: the SDK is handed a snapshot of what the session should have,
                  // not the live record it would then see every later change to.
                  try: () => live.setMcpServers({ ...record.mcpServers }),
                  catch: (cause) =>
                    transport(
                      "mcp_set_servers",
                      `the session would not accept the removal of its MCP registration: ${String(cause)}`,
                    ),
                }),
                controlTimeout,
              ),
            );
            if (pushed._tag === "Failure") {
              // Logged, not raised. The record no longer carries the registration and the
              // credential behind it is revoked by the caller; a control request the CLI
              // would not take is worth knowing about and is not worth failing a settled
              // run over.
              yield* Effect.logWarning(
                "a Claude Code session would not take the removal of its MCP registration; the credential is revoked either way",
                { sessionId, name },
              );
            }
          },
        );

      /**
       * The session's first prompt, or another message into one that is already running.
       *
       * ## The `open` half is unchanged, and its refusal is still bit's own rule
       *
       * A second `open` on a prompted session is refused with the sentence
       * DECISIONS.md §24.1 quotes verbatim: carrying work on means a new attempt identity.
       * That has nothing to do with the driver — there is no second call to make on the SDK
       * — and a steer is exactly the case that is *not* carrying work on under a new
       * identity, which is why it is a different tag rather than a flag on this one.
       *
       * ## The `steer` half, and the three ways it declines
       *
       * - **Nothing has been prompted yet.** There is no query, so there is no turn to
       *   steer and nothing would receive the message.
       * - **This id has already been accepted.** Answered successfully with
       *   `delivered: false`, nothing sent. The id is the application's own and derived
       *   (`harness/messageId.ts`), so this is what makes a retried `steer_planner` safe.
       * - **The session is settling or closed.** Refused, and this is the backstop
       *   DECISIONS.md §24.1 consequence 5 asks for: a steer that lost the race against
       *   settlement must not start fresh work. On this driver it cannot — a closed query
       *   takes nothing — and the refusal is what makes that a stated answer rather than a
       *   message dropped into a generator nobody is reading.
       *
       * A steer into an **idle** multi-turn session is accepted and gets a fresh `idle`
       * deferred first, so `waitForIdle` called afterwards waits for the new turn instead
       * of returning the previous one's answer.
       */
      const prompt: AgentHarness["Service"]["prompt"] = Effect.fn(
        "claudeCodeHarness.prompt",
      )(function* (sessionId, text, delivery = OPEN_PROMPT, files) {
        const record = yield* recordFor("session.prompt", sessionId);
        // Read before any state is touched, so an unreadable file sends nothing.
        const images = yield* imageBlocks(files?.attachments ?? []);
        const content = userContent(
          files === undefined
            ? text
            : withAttachmentLines(text, files.attachments, files.uploadsFolder),
          images,
        );
        if (delivery._tag === "open") {
          // Ended before it was ever prompted: launching would start a CLI for a session
          // whose authority is already over.
          if (record.closed) {
            return yield* transport(
              "session.prompt",
              `session ${sessionId} has been ended; nothing was started`,
              { tag: SESSION_NOT_FOUND_TAG, status: 404 },
            );
          }
          if (record.query !== undefined) {
            return yield* transport(
              "session.prompt",
              `session ${sessionId} has already been prompted; carrying work on means a new attempt identity`,
            );
          }
          yield* launch(record, content);
          return { delivered: true };
        }
        if (record.query === undefined) {
          return yield* transport(
            "session.prompt",
            `session ${sessionId} has not been prompted yet, so there is no turn to steer; nothing was delivered`,
          );
        }
        if (record.deliveredIds.has(delivery.messageId)) {
          return { delivered: false };
        }
        if (record.settling || record.closed) {
          // Not found (slice 3 fix): this process holds no query for the session any more,
          // so a conversation opens one from its transcript rather than refuse the message.
          return yield* transport(
            "session.prompt",
            `session ${sessionId} has already finished the work it accepted, so a message sent now would be new work nothing is supervising; nothing was delivered`,
            { tag: SESSION_NOT_FOUND_TAG, status: 404 },
          );
        }
        const offer = record.offer;
        if (offer === undefined) {
          return yield* transport(
            "session.prompt",
            `session ${sessionId} has a query but no input channel, which this process cannot explain; nothing was delivered`,
          );
        }
        /*
         * Accepted, and from the `settling` read above to the `offer` below there is **no
         * yield**.
         *
         * That is what makes {@link SessionRecord.settling}'s claim true, and it was not
         * before: this sequence used `yield* Deferred.isDone(...)`, which is a fiber
         * suspension point — so the pump, which is where `settling = true` and
         * `closeSession` live, could interleave between the check and the claim on
         * `unanswered` that stops the pump settling. The outcome would be a steer reported
         * `delivered: true` into a query that is closing: on this driver the message is
         * dropped rather than becoming unsupervised work, so the harm is a lying receipt
         * rather than a rogue execution, but the comment stated the window was closed and
         * it was open.
         *
         * `Deferred.isDoneUnsafe` is the synchronous read (`effect@4.0.5`'s
         * `Deferred.d.ts`), and `makeUnsafe` was already synchronous — so the whole of
         * "decide, claim, offer" is now one microtask. The `offer === undefined` guard moved
         * **above** it for a second reason: nothing may be added to `unanswered` on a path
         * that then refuses, or `waitForIdle` would wait for a turn nobody started.
         */
        /*
         * A Stop wins over bit's own message (PC fix 2, R2-3): after one, a message with a
         * slot is not taken in until something else is. Read and acted on in this same
         * synchronous step, so a Stop cannot land between the check and the offer. Not
         * remembered as delivered: the caller keeps what it owes for its next message.
         */
        if (delivery.slot !== undefined && record.stopHoldsSlots) {
          return { delivered: false };
        }
        if (delivery.slot === undefined) record.stopHoldsSlots = false;
        if (Deferred.isDoneUnsafe(record.idle)) {
          record.idle = Deferred.makeUnsafe<void, HarnessFailure>();
        }
        record.deliveredIds.add(delivery.messageId);
        const uuid = claudeCodeMessageId(delivery.messageId);
        record.unanswered.add(uuid);
        record.untaken.set(uuid, delivery.messageId);
        if (delivery.slot !== undefined) record.slotted.add(uuid);
        // The operator spoke after the Stop all: what the CLI opens next may be theirs to see.
        record.quellFor.clear();
        record.quellUntil = 0;
        if (delivery.urgency === "preemptive") record.sentNow.add(uuid);
        offer(userMessage(record, content, uuid, delivery));
        return { delivered: true };
      });

      /**
       * Blocks until every message this session has accepted has been answered.
       *
       * The deferred is read when this is called rather than captured once, because a
       * multi-turn session replaces it per turn — see {@link SessionRecord.idle}. For a
       * worker or a round there is only ever one.
       */
      const waitForIdle: AgentHarness["Service"]["waitForIdle"] = Effect.fn(
        "claudeCodeHarness.waitForIdle",
      )(function* (sessionId) {
        const record = yield* recordFor("session.wait", sessionId);
        yield* Deferred.await(record.idle);
      });

      const sessionStatus: AgentHarness["Service"]["sessionStatus"] = Effect.fn(
        "claudeCodeHarness.sessionStatus",
      )(function* (sessionId) {
        const record = sessions.get(sessionId);
        if (record !== undefined) {
          /*
           * A turn is in flight exactly when one is open on the stream or a message this
           * session accepted has not been answered yet, which is what `waitForIdle`
           * already settles on (DECISIONS.md §24.1, consequence 4) rather than a second
           * notion of liveness. See `SessionRecord.unanswered`.
           *
           * **`record.outcome` is the *last completed* turn's**, set by the pump on every
           * `result`, so a steered session in its second turn holds the first turn's
           * answer while the second one runs. Suppressed here for that reason. Nothing read this
           * across turns before worker attempts could be steered, which is why it had not
           * bitten.
           *
           * `closed` is checked too: a query that ended with messages still unanswered is
           * not running, and `unanswered` alone would say it was for ever.
           */
          const running = sessionRunning(record);
          return {
            activity: running ? "running" : "idle",
            outcome: running ? undefined : record.outcome,
            cost: record.cost,
            tokens: record.tokens,
            // Beside `activity`, never in it: see `SessionStatus.background`.
            background: backgroundRunning(record),
            ...(record.closed
              ? { gone: true }
              : record.wakeUpSet || leftBehind(record.cli)
                ? { outstanding: true }
                : {}),
          };
        }
        /**
         * Not ours. The session is **not running** — that much is definite here — and
         * since `activity` exists, that is now something this seam can say.
         *
         * A Claude Code session is run by a CLI subprocess the SDK owns, and its live
         * `Query` handle — the open stream that control requests, stream input and close
         * all travel over — does not outlive the process that spawned it. The SDK offers
         * no re-attach to another process's query. So a session id this process does not
         * hold is a session that is not running, whatever the transcript on disk says.
         *
         * **The conversation does outlive it**, and that is a different claim from the
         * one above. The CLI's transcript is on disk, `getSessionMessages` reads it after
         * a restart, and a *fresh* `query({ options: { resume: id } })` continues it —
         * which {@link sessionContinuation} answers and S6 shipped.
         *
         * ## Why this used to fail, and what changed
         *
         * Reporting `{}` here was wrong, and a live crash-and-restart is what showed it:
         * recovery read `{}` as `running`, recorded `still_running`, left the row
         * `running` and bumped no fence, and nothing would ever refine it because the
         * transcript will never gain an outcome. So both branches were made to *fail*,
         * and the argument for that was sound at the time: with only an `outcome` field
         * in the seam there was no way to say "this session exists, nothing is running
         * it, and how its last turn ended is unknown" — `{}` implied `running` and
         * anything else would have invented an outcome. A refusal was the honest answer
         * available.
         *
         * `SessionActivity` is that missing sentence, and it changes the answer rather
         * than the reasoning. **A transcript this process holds now answers
         * `{ activity: "idle", outcome: undefined }`**, which `recovery/harnessStatus.ts`
         * reads as `abandoned`: the session is there, nothing is running it, nothing ever
         * recorded an outcome. That is `uncertain` for an attempt and a round — the same
         * disposition the refusal reached — but it is `uncertain` for the *stated* reason
         * rather than because we could not ask, and `abandoned` is the one answer a
         * continuation can be decided from (the design's S7.5). While the refusal stood,
         * nothing on this driver was ever continued after a restart.
         *
         * No `cost` and no `tokens`: both live on the {@link SessionRecord} this process
         * no longer has, and the transcript read here does not carry them. Absent is what
         * the seam means by "the harness does not know".
         *
         * **A session id the store has never heard of still fails**, with
         * {@link SESSION_NOT_FOUND_TAG} — `missing`, not `abandoned`. That distinction is
         * load-bearing in the other direction: `missing` says nothing about what the
         * session did, while `abandoned` asserts the conversation is still there. Nothing
         * is entitled to the second claim without having seen the transcript.
         *
         * A read that *throws* is still a failure — `unreachable`. "We could not look" is
         * not "it is not running".

         */
        const info = yield* Effect.tryPromise({
          try: (signal) => sdk.sessionInfo(sessionId, { signal }),
          catch: (cause) =>
            transport(
              "session.get",
              `could not read the Claude Code session store: ${String(cause)}`,
            ),
        });
        if (info === undefined) {
          return yield* transport(
            "session.get",
            `the Claude Code session store holds no session ${sessionId}`,
            { tag: SESSION_NOT_FOUND_TAG, status: 404 },
          );
        }
        return {
          activity: "idle",
          outcome: undefined,
          cost: undefined,
          tokens: undefined,
          gone: true,
        } satisfies SessionStatus;
      });

      /**
       * Whether the CLI still has this conversation to continue, read off its transcript.
       *
       * **Not {@link sessionStatus}**, which asks how the last turn ended and answers a
       * failure for every session this process does not hold. This asks the only question a
       * conversation needs and the transcript can answer precisely: is the chain there, and
       * where was it running.
       *
       * Three answers, from the two things `getSessionInfo` carries:
       *
       * - **No info at all** — the id is unknown to the session store. The CLI sweeps
       *   transcripts on `cleanupPeriodDays`, so for anything old enough this is the normal
       *   answer and there is nothing to wait for.
       * - **Info with no `firstPrompt`, and no user entry in the transcript** — a
       *   metadata-only transcript, which is S2.5's nastiest case: a session killed before
       *   its first prompt was saved can be neither resumed (there is no chain to load) nor
       *   created again (the id is taken), and the caller's only way on is a fresh session.
       *
       *   **`firstPrompt` alone does not say this any more** (goal-loop slice 3, measured
       *   live). The SDK fills it from the first user message that does not look like a
       *   command or system message, and "looks like" is a test on the text: anything
       *   matching `^\s*<[a-z][\w-]*[\s>]` is skipped (`sdk.mjs` 0.3.310, `DAe`). Every
       *   message bit sends begins with its `<bit_message kind="…">` tag (`@bit/prompts`),
       *   so a session whose user entries are all bit's — every importer and goal
       *   conversation after its opening — reports no `firstPrompt` at all, and was read as
       *   unresumable after a restart. So an absent `firstPrompt` is checked against the
       *   transcript itself: a user entry there is a chain to load.
       * - **Info with a `firstPrompt`** — resumable, in `cwd`. The directory is reported
       *   rather than assumed because the caller has to gate it: see
       *   {@link SessionContinuation.directory}.
       *
       * A read that *fails* is a failure, not an answer: "we could not look" and "there is
       * nothing there" are different facts and a caller that conflated them would open a new
       * session every time the disk was busy.
       */
      const sessionContinuation: AgentHarness["Service"]["sessionContinuation"] =
        Effect.fn("claudeCodeHarness.sessionContinuation")(
          function* (sessionId) {
            const info = yield* Effect.tryPromise({
              try: (signal) => sdk.sessionInfo(sessionId, { signal }),
              catch: (cause) =>
                transport(
                  "session.get",
                  `could not read the Claude Code session store: ${String(cause)}`,
                ),
            });
            /** The directory the transcript file names, read past the SDK's first 64 KB. */
            const transcriptDirectory: Effect.Effect<
              TranscriptDirectory,
              HarnessTransportError
            > =
              sdk.sessionDirectory === undefined
                ? Effect.succeed({ _tag: "absent" })
                : Effect.tryPromise({
                    try: () =>
                      sdk.sessionDirectory?.(sessionId) ??
                      Promise.resolve({ _tag: "absent" } as const),
                    catch: (cause) =>
                      transport(
                        "session.get",
                        `could not read session ${sessionId}'s transcript file: ${String(cause)}`,
                      ),
                  });
            if (info === undefined) {
              /*
               * No info is not always no transcript (goal port P2, measured live): the SDK
               * reports nothing for a session with no title and no prompt it would show,
               * and bit's tagged prompts are not shown (`claudeTranscriptFile.ts`). A
               * transcript that is there, names the directory it ran in and holds a user
               * entry is a conversation to carry on.
               */
              const found = yield* transcriptDirectory;
              // A transcript the server cannot read cannot be carried on, and reading it
              // again would fail the same way: an answer, not a transport failure.
              if (found._tag === "unreadable") {
                return { _tag: "unresumable", detail: found.sentence };
              }
              const directory =
                found._tag === "found" ? found.directory : undefined;
              const stored =
                directory !== undefined &&
                (yield* Effect.tryPromise({
                  try: () => sdk.sessionMessages(sessionId, {}),
                  catch: (cause) =>
                    transport(
                      "message.list",
                      `could not read session ${sessionId}'s transcript: ${String(cause)}`,
                    ),
                })).some((entry) => entry.type === "user");
              if (stored) {
                return {
                  _tag: "resumable",
                  directory,
                  detail: `Claude Code still holds session ${sessionId}'s transcript on disk, so the conversation can be carried on`,
                };
              }
              return {
                _tag: "unresumable",
                detail: `the Claude Code session store holds no transcript for session ${sessionId}; the CLI deletes them on its own retention schedule, so this is the ordinary answer for a conversation left for a while`,
              };
            }
            const hasUserEntry =
              info.firstPrompt !== undefined ||
              (yield* Effect.tryPromise({
                try: () => sdk.sessionMessages(sessionId, {}),
                catch: (cause) =>
                  transport(
                    "message.list",
                    `could not read session ${sessionId}'s transcript: ${String(cause)}`,
                  ),
              })).some((entry) => entry.type === "user");
            if (!hasUserEntry) {
              return {
                _tag: "unresumable",
                detail: `session ${sessionId} has a transcript with no first prompt in it, which is what a session killed before its opening message was saved leaves behind: there is no conversation to load, and the id cannot be created again either`,
              };
            }
            /*
             * The SDK reads `cwd` from the transcript's first 64 KB only (PC review 3, L3;
             * ST3c item 10). A first message larger than about 48 KB is stored first, whole,
             * in a `queue-operation` line with no `cwd`, so the first `cwd` lies past that
             * window and `info.cwd` is undefined — which the caller read as "no directory
             * to resume in" and opened a fresh session. The transcript file names it.
             */
            const directory =
              info.cwd ??
              (yield* Effect.map(transcriptDirectory, (found) =>
                found._tag === "found" ? found.directory : undefined,
              ));
            return {
              _tag: "resumable",
              directory,
              detail: `Claude Code still holds session ${sessionId}'s transcript on disk, so the conversation can be carried on`,
            };
          },
        );

      /**
       * What Claude Code calls a session: `customTitle`, and **never `summary`**.
       *
       * `SDKSessionInfo.summary` is documented as "custom title, auto-generated summary, or
       * first prompt", and the SDK builds it as a chain (`sdk.mjs`, 0.3.310): a `/rename`,
       * then the CLI's own `ai-title`, then the transcript's `last-prompt`, then a `summary`
       * entry, then the first prompt. `customTitle` is the first two of those — the SDK
       * folds `aiTitle` into it — and everything after them is a **prompt**. For every
       * session this server opens, a prompt is this server's framing: the importer's opener is
       * `assembleImporterPrompt`'s three kilobytes of rules with the operator's sentence at
       * the bottom, and a reconnected session's is `assembleImporterResumePrompt`'s.
       *
       * **And the framing cannot be trimmed back to the operator's words here**, which is the
       * reason this ignores the fallback rather than splitting it the way the replay does.
       * The SDK flattens every new line to a space and cuts the prompt at 200 characters
       * (`firstPrompt`); the CLI's `last-prompt` entry is cut at about 160. On this machine's
       * real importer transcripts it reads "You are reading the published scope of a bug
       * bounty program so that an operator can review it before any testing begins. The
       * engagement is called Acme Corp.  Th" — and today's prompts open with bit's tag, whose
       * closing tag (where `splitBitMessage` in `@bit/prompts` finds the operator's words) is
       * kilobytes further on and has been cut off. A `last-prompt` that *is* an operator's follow-up arrives the
       * same way, with nothing on it to tell it from framing. So the chain past
       * `customTitle` is unusable as a name, and a session without one is `untitled`.
       *
       * That costs little in practice: the CLI writes an `ai-title` after a session's first
       * turn in SDK mode too — every importer transcript on this machine has one ("Acme Corp
       * bug bounty scope review") — so `untitled` is a session that has barely spoken.
       *
       * `undefined` from the SDK is `forgotten`, for the reason {@link sessionContinuation}
       * gives. The SDK also answers `undefined` for a transcript with nothing to summarise,
       * which is a session with no conversation in it; it has no title either way.
       *
       * The directory is passed when this process holds the session, so the SDK reads one
       * project's folder rather than searching all of them; otherwise it searches.
       */
      // V2(chat): the CLI's `ai-title` is generated from the whole first prompt, which is
      // mostly this server's importer framing, so unrelated sessions on one target come out
      // with the same name (live in U8 on claude-haiku-4-5: two sessions with different
      // operator messages were both "Acme bug bounty scope review"). V1 shows it as the
      // harness gave it, and the D5 row's date is what tells such sessions apart: the
      // operator decided (U8, 2026-11-05) to keep the harnesses' names for V1. V2 should
      // author the title in bit, from the operator's first message rather than the framing,
      // so names are distinct and read the same on every harness, and stop reading this one
      // for the list.
      const sessionTitle: AgentHarness["Service"]["sessionTitle"] = Effect.fn(
        "claudeCodeHarness.sessionTitle",
      )(function* (sessionId) {
        const directory = sessions.get(sessionId)?.directory;
        const info = yield* Effect.tryPromise({
          try: (signal) =>
            sdk.sessionInfo(
              sessionId,
              directory === undefined ? { signal } : { dir: directory, signal },
            ),
          catch: (cause) =>
            transport(
              "session.get",
              `could not read the Claude Code session store: ${String(cause)}`,
            ),
        }).pipe(
          Effect.timeoutOrElse({
            duration: controlTimeout,
            orElse: () =>
              Effect.fail(
                transport(
                  "session.get",
                  `the Claude Code session store did not answer about session ${sessionId} in time`,
                ),
              ),
          }),
        );
        if (info === undefined) {
          return {
            _tag: "forgotten",
            detail: `the Claude Code session store holds no transcript for session ${sessionId}`,
          } satisfies SessionTitle;
        }
        const title = info.customTitle;
        return title === undefined || title.trim() === ""
          ? ({ _tag: "untitled" } satisfies SessionTitle)
          : ({ _tag: "titled", title } satisfies SessionTitle);
      });

      /**
       * How full one session's window is (A6 U9). See `AgentHarness.contextUsage`.
       *
       * A session this process holds is asked over its control channel — a read the CLI
       * answers between and during turns, in 10–60 ms with `summary` and about a second
       * with `full`, which is what the categories need. Its `apiUsage` is the last call's
       * exact usage; `null` before any call and after a compaction, and then the stored
       * transcript says which ({@link transcriptContext}) — a resumed session has no call
       * of its own yet and is not empty. A session not held, or one that would not answer,
       * is the transcript's reading alone, with the window this process last read for it.
       */
      // V2(chat): a session this process does not hold (ended, or the server restarted) is
      // measured from its transcript, whose stored `output_tokens` is the stream's start
      // snapshot, and with no window: Claude Code states one only to a live session. V1's
      // meter then shows a slightly short count and no fraction. V2 should record the
      // window per session when it is read (the import row) and read the true output from
      // the turn's `result` usage, so a reloaded meter after a restart is as exact as a live one.
      const contextUsage: AgentHarness["Service"]["contextUsage"] = Effect.fn(
        "claudeCodeHarness.contextUsage",
      )(function* (sessionId, read) {
        const record = sessions.get(sessionId);
        const live =
          record !== undefined && !record.closed ? record.query : undefined;
        const answer =
          live === undefined
            ? undefined
            : yield* Effect.tryPromise({
                try: () =>
                  live.getContextUsage({
                    detail: read.breakdown ? "full" : "summary",
                  }),
                catch: (cause) =>
                  transport(
                    "context_usage",
                    `the session would not report its context: ${String(cause)}`,
                  ),
              }).pipe(
                // The control bound, which is room enough for `full`'s token counts.
                Effect.timeoutOrElse({
                  duration: controlTimeout,
                  orElse: () => Effect.succeed(undefined),
                }),
                Effect.catch((failure) =>
                  Effect.as(
                    Effect.logDebug(
                      "a Claude Code session would not report its context; reading the transcript",
                      { sessionId, detail: failure.message },
                    ),
                    undefined,
                  ),
                ),
              );
        const max = answer?.maxTokens;
        const window =
          max !== undefined && Number.isFinite(max) && max > 0
            ? max
            : (record?.contextLimit ?? null);
        if (answer !== undefined && max !== undefined && record !== undefined) {
          record.contextLimit = window ?? undefined;
        }
        /*
         * The model the answer is about: the CLI's own `model`, which moves with its
         * `maxTokens` and its rows in one answer (measured, CLI 2.1.310: a count asked
         * beside a `setModel` came back wholly haiku-4-5's, the first after it wholly
         * sonnet-5's, at 200,000 and 1,000,000). The caller's record is written only once the
         * switch has returned, so it is the fallback, not the label.
         */
        const model =
          answer?.model !== undefined && answer.model !== ""
            ? spellings.toCatalogue(answer.model, record?.model ?? read.model)
            : undefined;
        const breakdown: HarnessContextUsage["breakdown"] =
          live === undefined
            ? { _tag: "none", reason: "not_live" }
            : answer === undefined
              ? { _tag: "none", reason: "unanswered" }
              : !read.breakdown || answer.categories === undefined
                ? { _tag: "none", reason: "not_asked" }
                : {
                    _tag: "categories",
                    model: model ?? read.model,
                    categories: claudeCodeCategories(answer.categories),
                  };
        const api = answer?.apiUsage;
        if (api !== undefined && api !== null) {
          return {
            used: callTokens(api),
            // `apiUsage` names no model: the call this stream saw with its prompt side does
            // ({@link SessionRecord.calls}). A session held since before its first call has
            // seen every call it made; a resumed one's figure before its first is unlabelled.
            usedModel:
              record === undefined
                ? null
                : (spellings.toCatalogue(
                    modelOfApiUsage(record.calls, api) ?? undefined,
                    record.model,
                  ) ?? null),
            ...(model === undefined ? {} : { model }),
            window,
            reading: "measured",
            breakdown,
          };
        }
        const directory = record?.directory;
        const stored = yield* Effect.tryPromise({
          try: (signal) =>
            sdk.sessionMessages(
              sessionId,
              directory === undefined ? { signal } : { dir: directory, signal },
            ),
          catch: (cause) =>
            transport(
              "message.list",
              `could not read session ${sessionId}'s transcript: ${String(cause)}`,
            ),
        });
        const fromTranscript = transcriptContext(stored);
        return {
          ...fromTranscript,
          usedModel:
            spellings.toCatalogue(
              fromTranscript.usedModel ?? undefined,
              record?.model ?? read.model,
            ) ?? null,
          ...(model === undefined ? {} : { model }),
          window,
          breakdown,
        };
      });

      const transcriptOf = Effect.fn("claudeCodeHarness.messages")(function* (
        sessionId: string,
        read: Parameters<AgentHarness["Service"]["messages"]>[1],
      ) {
        const record = sessions.get(sessionId);
        const directory = record?.directory;
        const entries = yield* Effect.tryPromise({
          try: (signal) =>
            sdk.sessionMessages(sessionId, {
              signal,
              ...(directory === undefined ? {} : { dir: directory }),
              ...(read?.wholeSession === true ? { whole: true } : {}),
            }),
          catch: (cause) =>
            transport(
              "message.list",
              `could not read session ${sessionId}'s transcript: ${String(cause)}`,
            ),
        });
        const kept = entries.filter((entry) => !isLocalCommandEntry(entry));
        /*
         * Every model a stored entry names stays as the transcript spells it (`glm-5.3`,
         * `claude-opus-5-5-…`): the model that ran that turn (Follow-ups T, B; operator's
         * option A, 2026-12-19). It is not mapped back to a menu alias: several aliases can
         * resolve to one model, and which one was picked when the turn ran is recorded
         * nowhere — the session's current choice is not it after a switch. Only the chat's
         * current setting says the alias.
         */
        const live = record !== undefined && !record.closed;
        const subagents: SubagentCalls = new Map();
        /*
         * Each steer this session was delivered, by the UUID the CLI stores it under, and
         * steers it took together by the last one's (`storedSteers`). The derivation is
         * one-way (`claudeCodeMessageId`), so the stored entry is named by matching it
         * against the ids this process delivered, which it holds only while it holds the
         * session.
         */
        const flat = flattenTranscript(
          kept,
          { uploadsFolder: read?.uploadsFolder },
          storedSteers(
            record?.deliveredIds ?? [],
            record?.takenTogether ?? new Map(),
            new Set(kept.map((entry) => entry.uuid)),
          ),
          { live, subagents, uncut: read?.uncut },
        );
        if (subagents.size === 0) return flat;
        yield* readSubagents(sessionId, directory, subagents, record);
        /*
         * A sub-agent is drawn as its newest state (`foldSubagents`), so its **last** part
         * is replaced by what is known of it now: its own transcript's lines, and, for a
         * session this process holds, the live record's — a sub-agent still running when
         * the page reloads says where it is, not where the transcript last was. Its earlier
         * parts stay as the transcript had them.
         */
        return newestSubagents(flat, (callId) => {
          const call = record?.subagents.get(callId) ?? subagents.get(callId);
          if (call === undefined) return undefined;
          const owned = ownedByCli(record, callId, call);
          return subagentState(
            callId,
            owned || call.status !== "running"
              ? call
              : endedWithCli(
                  call,
                  // Only this CLI's own sub-agent stopped when this process closed it.
                  record?.subagents.has(callId) === true
                    ? (record.closedAt ?? null)
                    : null,
                ),
            owned,
          );
        });
      });

      /**
       * A session's replay: its transcript ({@link transcriptOf}), with the CLI deaths this
       * process saw mid-turn put where they happened (slice 3 fix 2, M1).
       */
      const messages: AgentHarness["Service"]["messages"] = (sessionId, read) =>
        Effect.map(transcriptOf(sessionId, read), (entries) =>
          withExits(entries, exits.get(sessionId) ?? []),
        );

      /**
       * Whether the CLI this process runs for the session now is the one running a
       * sub-agent: its stream followed the call ({@link SessionRecord.subagents}) or it holds
       * the call's task ({@link SessionRecord.tasks}). **Not whether the session is held**
       * (A7-S review 2): a session continued after a restart (`CONTINUE_ON_START`) is held
       * by a new CLI, and a background sub-agent the old one ran died with it, never
       * notified — held, it read as running with a Stop the CLI then refused.
       */
      const ownedByCli = (
        record: SessionRecord | undefined,
        callId: string,
        call: SubagentCall,
      ): boolean =>
        record !== undefined &&
        !record.closed &&
        (record.subagents.has(callId) ||
          (call.taskId !== undefined && record.tasks.has(call.taskId)));

      /**
       * A sub-agent still running when its transcript ends, and not run by the session's
       * CLI now ({@link ownedByCli}), as **stopped** (A7-S review 1): a Claude Code sub-agent
       * runs inside the CLI, and a CLI goes only with its process group stopped
       * (`endSession`) or with this server gone, which takes the CLI down too (see
       * {@link spawnOwnedCli}). A background one stopped that way is never notified, so its
       * transcript alone would leave its card running for ever. `at` is when this process
       * closed the CLI, when it did; a CLI that went with an earlier server leaves no time,
       * and the card says it stopped with the session (review 2). A copy: the live record's
       * call is left as it was.
       */
      const endedWithCli = (
        call: SubagentCall,
        at: number | null,
      ): SubagentCall => {
        const ended: SubagentCall = { ...call, lines: [...call.lines] };
        endSubagent(ended, "stopped", at);
        return ended;
      };

      /**
       * Reads each replayed sub-agent's own transcript into its call (A7-S): by the task id
       * its result or notification named, else — a foreground one stopped by a Stop of the
       * turn, whose result names none — the listed sub-agent whose prompt it was given. A
       * sub-agent the session's live record already follows is left to it. A transcript
       * that cannot be read leaves its card as the parent's transcript drew it.
       *
       * V2(chat): each replay reads every replayed sub-agent's whole transcript
       * (`getSubagentMessages` parses the file entire), and a replay is read at every turn's
       * end. Measured in A7-S review 1 on a 35 MB sub-agent transcript: 40–70 ms and ~100 MB
       * of RSS per read. V1 accepts it: a sub-agent's transcript is rarely that large, and
       * the cost is one read per card per replay. V2 could keep what was read of a sub-agent
       * that has ended (its lines, count, last text and times are fixed from then on) by
       * agent id, so a later replay asks nothing, or read only the transcript's tail.
       */
      const readSubagents = (
        sessionId: string,
        directory: string | undefined,
        subagents: SubagentCalls,
        record: SessionRecord | undefined,
      ) =>
        Effect.tryPromise({
          try: async (signal) => {
            const dir =
              directory === undefined ? { signal } : { dir: directory, signal };
            const unnamed = [...subagents.values()].filter(
              (call) => call.taskId === undefined,
            );
            if (unnamed.length > 0) {
              const listed = await sdk.listSubagents(sessionId, dir);
              const named = new Set(
                [...subagents.values()].map((call) => call.taskId),
              );
              for (const agentId of listed) {
                if (named.has(agentId) || unnamed.length === 0) continue;
                const own = await sdk.subagentMessages(sessionId, agentId, dir);
                const opening = own[0]?.message as
                  { content?: unknown } | undefined;
                const prompt =
                  typeof opening?.content === "string"
                    ? firstLine(opening.content, SUBAGENT_DESCRIPTION_MAX)
                    : undefined;
                const match = unnamed.findIndex(
                  (call) => prompt !== undefined && call.task === prompt,
                );
                if (match < 0) continue;
                const call = unnamed[match];
                unnamed.splice(match, 1);
                if (call === undefined) continue;
                call.taskId = agentId;
                readSubagentTranscript(call, own);
              }
            }
            for (const [callId, call] of subagents) {
              if (
                call.taskId === undefined ||
                call.seen > 0 ||
                record?.subagents.has(callId) === true
              ) {
                continue;
              }
              readSubagentTranscript(
                call,
                await sdk.subagentMessages(sessionId, call.taskId, dir),
              );
            }
          },
          catch: (cause) => cause,
        }).pipe(
          Effect.catch((cause) =>
            Effect.logWarning(
              "a replayed sub-agent's own transcript could not be read; its card shows what the parent's transcript holds",
              { sessionId, detail: String(cause) },
            ),
          ),
        );

      /**
       * A Stop wins over bit's own message (PC fix 2, R2-3; the operator's ruling): the
       * messages this session was sent under a slot and has not taken are taken back out of
       * the CLI's queue **before** the interrupt is sent, and none is taken in afterwards
       * until something else is ({@link SessionRecord.stopHoldsSlots}).
       *
       * Measured before this (PC review 2, CLI 2.1.310): the CLI keeps a queued message
       * across an interrupt and runs it at once as a turn of its own — so bit's message
       * after a compaction restarted the agent 24 ms after the operator stopped it, and the
       * agent went on with the stopped request. An operator's own queued message still runs
       * (`queuedOnInterrupt: "runs"`); only bit's are withdrawn.
       *
       * One the CLI had already taken off its queue is not cancelled (`false`): it was
       * folded into the turn being stopped, and is narrated taken as ever. A cancel the CLI
       * does not answer in time is logged and the Stop goes on: at worst that message runs,
       * as before this fix, and the Stop's answer says a turn is running.
       */
      const withdrawSlotted = (
        record: SessionRecord,
        live: HarnessQuery,
      ): Effect.Effect<void> =>
        Effect.gen(function* () {
          record.stopHoldsSlots = true;
          const queued = [...record.untaken.keys()].filter((uuid) =>
            record.slotted.has(uuid),
          );
          if (queued.length === 0) return;
          const cancel = live.cancelAsyncMessage?.bind(live);
          if (cancel === undefined) {
            yield* Effect.logWarning(
              "this Claude Code query cannot take a queued message back, so a Stop leaves bit's own queued message where it is; it may open a turn",
              { sessionId: record.sessionId, queued: queued.length },
            );
            return;
          }
          for (const uuid of queued) {
            const cancelled = yield* Effect.result(
              Effect.timeout(
                Effect.tryPromise(() => cancel(uuid)),
                // The Stop's own bound: a CLI that will not answer must not hold it up.
                interruptTimeout,
              ),
            );
            const messageId = record.untaken.get(uuid);
            if (cancelled._tag === "Failure") {
              yield* Effect.logWarning(
                "a Stop could not take bit's own queued message back; it may open a turn",
                {
                  sessionId: record.sessionId,
                  messageId,
                  detail: String(cancelled.failure),
                },
              );
              continue;
            }
            if (!cancelled.success) continue;
            // Gone from the CLI's queue: nothing will answer it, and nothing takes it.
            record.untaken.delete(uuid);
            record.unanswered.delete(uuid);
            yield* Effect.logInfo(
              "a Stop withdrew bit's own queued message; it opens no turn",
              { sessionId: record.sessionId, messageId },
            );
          }
        });

      const interruptSession: AgentHarness["Service"]["interruptSession"] =
        Effect.fn("claudeCodeHarness.interruptSession")(function* (sessionId) {
          const record = sessions.get(sessionId);
          // A session we do not hold, or one that never started or has already finished,
          // is not a failure: `false` means "there was nothing running to interrupt",
          // which is a different fact from "we could not reach the harness".
          if (
            record === undefined ||
            record.query === undefined ||
            record.closed
          ) {
            return false;
          }
          /*
           * What a Stop has to reach, and with what — measured on 2.1.310 (A6 F5's fifth
           * review; bare SDK 0.3.310, `claude-haiku-4-5`, each task running
           * `sleep 25 && curl <listener>`, the call made 3 s after the parent turn's
           * `result`, so no turn was open):
           *
           * - A `run_in_background` **subagent**, `interrupt()`: `task_notification
           *   status=stopped` ~20 ms after the acknowledgement, its Bash dies with it and
           *   the curl never arrives. No `result` follows and no turn opens.
           * - The same subagent, `stopTask(id)`: stopped too, its own Bash with it — and the
           *   CLI then **opens a turn of its own** to tell the model so, which is more work
           *   started by a Stop. A subagent is stopped with `interrupt()`.
           * - A `run_in_background` **Bash shell**, `interrupt()`: acknowledged, and the
           *   shell runs on. It finished 25 s later, the curl arrived, and the CLI opened a
           *   turn for its notification. **`interrupt()` does not reach a shell.**
           * - The same shell, `stopTask(id)`: `task_notification status=stopped` within
           *   10 ms, no curl, no turn.
           *
           * So a Stop asks `interrupt()` — for the turn, if one runs, and every subagent —
           * then `stopTask` for every other task still listed. Task types not measured here
           * (a workflow, a monitor) are stopped the way a shell is, which is the documented
           * way to stop "a running task".
           */
          // A conversation between turns has no turn to stop, and setting `interrupted`
          // then would mark the *next* turn's `result` interrupted. A single-turn session
          // is never between turns while its query is open, so it is asked as it always
          // was. A turn the CLI started itself — a background task's notification — is a
          // turn, and is stopped like any other.
          const turn = !record.multiTurn || sessionRunning(record);
          if (!turn && !backgroundRunning(record)) return false;
          const stopping = [...record.tasks.keys()];
          // Set before asking, so a `result` arriving mid-interrupt is read as
          // `interrupted` rather than as the `error_during_execution` the SDK reports. A
          // multi-turn session's pump clears it again at that `result`. **Not set for
          // background work alone**: no `result` follows that interrupt (measured above),
          // so nothing would clear it before the operator's next turn. If the CLI opens a
          // turn of its own in the instant between this check and the interrupt reaching
          // it, that turn is stopped too and its `result` reads `failed`; the
          // conversation stays open either way.
          if (turn) {
            record.interrupted = true;
            // A Stop of its own, whatever a moved one said: see `stopHolds`.
            record.interruptMoved = false;
            /*
             * Its questions are withdrawn **before** `interrupt()` is sent (slice 3 fix, L1):
             * an answer arriving between the two was settled into a hook the interrupt then
             * aborted, and reported delivered while the CLI dropped it (2/3 live). Withdrawn
             * first, a late answer finds nothing pending and is refused, and the page offers
             * it as a message; the interrupt then ends each hook's wait.
             */
            for (const held of [...record.questions.values()]) held.retract();
          }
          const live = record.query;
          if (turn) yield* withdrawSlotted(record, live);
          const asked = yield* Effect.result(
            Effect.timeout(
              Effect.tryPromise({
                try: () => live.interrupt(),
                catch: (cause) =>
                  transport(
                    "session.interrupt",
                    `the session would not acknowledge an interrupt: ${String(cause)}`,
                  ),
              }),
              // Its own bound, not `controlTimeout`: see DEFAULT_INTERRUPT_TIMEOUT.
              interruptTimeout,
            ),
          );
          if (asked._tag === "Failure") {
            // Closed: a CLI that will not acknowledge an interrupt is one this process can
            // no longer steer, and a subprocess left behind by it is the one leak worth
            // paying a forced close for. Reported as the failure it is — `false` would say
            // nothing was running, which is the one thing this does not know.
            yield* endRecord(record);
            yield* Effect.logWarning(
              "a Claude Code session would not acknowledge an interrupt; its query was closed anyway",
              { sessionId, detail: String(asked.failure) },
            );
            return yield* transport(
              "session.interrupt",
              asked.failure._tag === "TimeoutError"
                ? "the session would not acknowledge an interrupt in time, so its query was closed"
                : `${asked.failure.detail}; its query was closed`,
            );
          }
          yield* stopTasks(record, stopping);
          /*
           * A single-turn session is over: its attempt or round ends here, so the query is
           * closed rather than left for the pump's `result`.
           *
           * **A conversation's query is kept open** (A6 F5), which is what lets the operator
           * stop a turn and carry on talking. Measured on 2.1.310 (`AgentHarness.
           * interruptSession`): the interrupted turn ends with its own `result`, a message
           * already queued behind it then runs as a turn of its own, and a later message is
           * answered normally. The interrupted turn's `result` names the message it was
           * answering, so nothing else here has to change.
           */
          if (!record.multiTurn) yield* closeSession(record);
          return turn ? true : "background";
        });

      /**
       * Stops what `interrupt()` left of the tasks listed when a Stop began, and waits,
       * bounded by {@link TASK_STOP_SETTLE_MILLIS}, for every one of them to say it is over.
       *
       * The tasks are asked **at once**, each bounded by {@link DEFAULT_TASK_STOP_TIMEOUT}
       * (`taskStopTimeout`), so one that never answers delays neither the others nor the
       * Stop beyond that bound: the whole of this takes at most `taskStopTimeout` plus the
       * settle.
       *
       * A subagent is not asked again: `interrupt()` stopped it, and a `stopTask` would
       * make the CLI open a turn about it (measured, at {@link interruptSession}). A
       * `stopTask` the CLI refuses or does not answer is logged and not acted on — the
       * session is still promptable, and the task, still listed, is reported by
       * `sessionStatus` as running rather than claimed stopped.
       */
      const stopTasks = (
        record: SessionRecord,
        stopping: readonly string[],
      ): Effect.Effect<void> =>
        Effect.gen(function* () {
          if (stopping.length === 0) return;
          const live = record.query;
          yield* Effect.forEach(
            stopping,
            (taskId) =>
              Effect.gen(function* () {
                const type = record.tasks.get(taskId)?.type;
                if (
                  type === undefined ||
                  type === "local_agent" ||
                  live === undefined
                ) {
                  return;
                }
                const stopped = yield* Effect.result(
                  Effect.timeout(
                    Effect.tryPromise(() => live.stopTask(taskId)),
                    taskStopTimeout,
                  ),
                );
                if (stopped._tag === "Failure" && record.tasks.has(taskId)) {
                  yield* Effect.logWarning(
                    "a Claude Code session would not stop a background task; it may still be running",
                    {
                      sessionId: record.sessionId,
                      taskId,
                      taskType: type,
                      detail: String(stopped.failure),
                    },
                  );
                }
              }),
            { concurrency: "unbounded", discard: true },
          );
          const settleBy = Date.now() + taskStopSettleMillis;
          while (
            !record.closed &&
            stopping.some((taskId) => record.tasks.has(taskId)) &&
            Date.now() < settleBy
          ) {
            yield* Effect.sleep("10 millis");
          }
        });

      /**
       * Stops one background sub-agent with `stopTask` on its task (A7-S). Measured in A7-S
       * Step 0 (CLI 2.1.310, haiku): `task_notification` `stopped` ~5 ms after the call, its
       * tool call in flight rejected, and the CLI then opens a turn of its own to tell the
       * agent, which is how the agent hears of it. A foreground sub-agent is
       * `not_stoppable` (the operator's decision; see {@link subagentStop}), and is stopped
       * by the turn's Stop.
       */
      const stopSubagent: AgentHarness["Service"]["stopSubagent"] = Effect.fn(
        "claudeCodeHarness.stopSubagent",
      )(function* (sessionId, callId) {
        const record = sessions.get(sessionId);
        const call = record?.subagents.get(callId);
        if (
          record === undefined ||
          record.closed ||
          record.query === undefined ||
          call === undefined ||
          call.status !== "running"
        ) {
          return "not_running" as const;
        }
        const how = subagentStop(call, true);
        if (how === "with_turn") return "not_stoppable" as const;
        const taskId = call.taskId;
        if (how !== "own" || taskId === undefined) {
          return "not_running" as const;
        }
        const live = record.query;
        // Before asking: the notification turn can open before the answer is read.
        record.stoppedHere.add(taskId);
        yield* Effect.tryPromise({
          try: () => live.stopTask(taskId),
          catch: (cause) =>
            transport(
              "task.stop",
              `the session would not stop the sub-agent: ${String(cause)}`,
            ),
        }).pipe(
          Effect.timeout(taskStopTimeout),
          Effect.catchTag("TimeoutError", () =>
            Effect.fail(
              transport(
                "task.stop",
                "the session did not acknowledge stopping the sub-agent in time",
              ),
            ),
          ),
        );
        return "stopped" as const;
      });

      /*
       * Nothing stopped of its own: the turn's Stop asks `interrupt()`, which stops every
       * background sub-agent with no turn opened after it (A6 F5, measured), where a
       * `stopTask` each would make the CLI open one per sub-agent. A foreground one goes with
       * its turn.
       *
       * **But a sub-agent a card's Stop already stopped has its notification turn still to
       * come** (A7-S review 1, measured: ~2.5 s after the Stop all, and haiku answered it).
       * So Stop all arms {@link SessionRecord.quellFor} with those sub-agents, and the pump
       * stops the turn about them as it opens ({@link turnOpened}).
       *
       * **And with every background task running as it arms** (A7-S review 3, measured
       * twice): the turn's Stop stops them — a background sub-agent by `interrupt()`, a
       * background Bash by `stopTask` — and when one's `task_notification` lands before the
       * card-stopped sub-agent's turn opens, that turn is about both. Armed with the stopped
       * sub-agent alone, it was not all armed, and haiku answered it. A task that starts
       * after the Stop all is not armed, and one that then ends other than `stopped` leaves
       * the quell ({@link trackTask}): neither is the Stop all's doing.
       */
      const stopSubagents: AgentHarness["Service"]["stopSubagents"] = (
        sessionId,
      ) =>
        Effect.sync(() => {
          const record = sessions.get(sessionId);
          if (record === undefined || record.closed) return [];
          // The stopped sub-agents, and every background task still running: the turn's
          // Stop, which comes next, stops those, so their notifications are this Stop
          // all's doing too (A7-S review 3).
          const armed = new Set(record.stoppedHere);
          for (const [taskId, task] of record.tasks) {
            if (task.background) armed.add(taskId);
          }
          if (armed.size > 0) {
            record.quellFor.clear();
            for (const taskId of armed) record.quellFor.add(taskId);
            record.quellUntil = Date.now() + notificationQuellMillis;
          }
          return [];
        });

      /*
       * The query is closed, then the CLI and its process group are stopped and waited for:
       * `Query.close()` alone ends the CLI's stdin and leaves it running for 2 s, which is
       * long enough to finish a tool call (A6 F5 review). The CLI goes, and every message
       * queued in it goes with it. Nothing is interrupted first, on purpose: an interrupt is
       * what makes the CLI go straight on to a queued message (measured;
       * `AgentHarness.interruptSession`).
       *
       * By the ref `createSession` returned, so a superseded opening's close ends its own
       * CLI and not the newer one now under the same id. See {@link handedOut}.
       */
      const endSession: AgentHarness["Service"]["endSession"] = Effect.fn(
        "claudeCodeHarness.endSession",
      )(function* (session) {
        const record = handedOut.get(session);
        if (record === undefined) return;
        yield* endRecord(record);
      });

      /** {@link AgentHarness.forceEnd}: the CLI and its group, `SIGKILL` at once (slice F). */
      const forceEnd: NonNullable<AgentHarness["Service"]["forceEnd"]> = (
        session,
      ) =>
        Effect.gen(function* () {
          const record = handedOut.get(session);
          const cli = record?.cli;
          if (record === undefined || cli === undefined) return "none" as const;
          const { child } = cli;
          cli.stopAsked = true;
          const outcome = yield* stopOwnedChild(
            {
              pid: child.pid,
              tree: cli.tree,
              exited: () =>
                child.exitCode !== null || child.signalCode !== null,
              kill: (signal) => {
                child.kill(signal);
              },
            },
            { ...cliStopBounds, terminateGrace: 0 },
          );
          if (outcome === "survived") return "survived" as const;
          if (record.cli === cli) record.cli = undefined;
          // Here as well as in the exit handler, which skips a CLI no longer `record.cli`.
          yield* releaseContained(cli);
          forgetIfFinished(record);
          return "gone" as const;
        });

      const heldQuestion = (
        sessionId: string,
        questionId: string,
      ): Effect.Effect<HeldQuestion, QuestionNotPending> => {
        const held = sessions.get(sessionId)?.questions.get(questionId);
        return held === undefined
          ? Effect.fail(
              new QuestionNotPending({
                questionId,
                reason: "settled",
                detail: `Claude Code is not waiting on question ${questionId} in session ${sessionId}: it was answered, dismissed or withdrawn, or this server never held it.`,
              }),
            )
          : Effect.succeed(held);
      };

      const pendingQuestions: AgentHarness["Service"]["pendingQuestions"] = (
        sessionId,
      ) =>
        Effect.sync(() =>
          [...(sessions.get(sessionId)?.questions.values() ?? [])].map(
            (held) => held.question,
          ),
        );

      const answerQuestion: AgentHarness["Service"]["answerQuestion"] = (
        sessionId,
        questionId,
        answers,
      ) =>
        Effect.map(heldQuestion(sessionId, questionId), (held) => {
          held.settle({ _tag: "answered", answers });
        });

      const dismissQuestion: AgentHarness["Service"]["dismissQuestion"] = (
        sessionId,
        questionId,
      ) =>
        Effect.map(heldQuestion(sessionId, questionId), (held) => {
          held.settle({ _tag: "dismissed" });
        });

      const sessionEvents: AgentHarness["Service"]["sessionEvents"] = (
        sessionId,
      ) =>
        Stream.unwrap(
          Effect.map(recordFor("event.subscribe", sessionId), (record) =>
            Stream.fromQueue(record.narration),
          ),
        );

      return AgentHarness.of({
        instance,
        newSessionId: newClaudeCodeSessionId,
        modelProvenance: claudeCodeModelProvenance(options.provider),
        /*
         * V2(chat): `installGate: installClaudeCodeGate` was here — bit's `PreToolUse` policy
         * hook, written into each session's `.claude/settings.local.json` with its script
         * under `.claude/bit-policy/` (removed 2026-11-06 at the operator's request, to be
         * redone). Nothing is written into a session's directory now; see the header on
         * what allows a call instead.
         */
        createSession,
        switchModel,
        registerMcpServer,
        unregisterMcpServer,
        // The operator's own user-scope servers of the instance's config folder: the only
        // ones a session in a folder of bit's sees (Follow-ups E, `operatorMcp.ts`).
        operatorMcpServers: Effect.sync(() =>
          readOperatorMcpServers(claudeCodeMcpFile(configDir, process.env), {
            honoursEnabled: false,
          }),
        ),
        prompt,
        waitForIdle,
        sessionStatus,
        contextUsage,
        sessionContinuation,
        sessionTitle,
        messages,
        interruptSession,
        stopSubagent,
        stopSubagents,
        queuedOnInterrupt: "runs",
        // A queued message runs at once after an interrupt, so nothing is ever held.
        holding: () => Effect.succeed(false),
        pendingQuestions,
        answerQuestion,
        dismissQuestion,
        endSession,
        forceEnd,
        sessionEvents,
      });
    }),
  );

/**
 * A session id this application mints, in Claude Code's own format.
 *
 * A UUID, because the SDK documents `sessionId` as "Must be a valid UUID" and rejects
 * anything else — which is the whole reason minting is on the harness interface rather
 * than a shared helper. `crypto.randomUUID` rather than a formatted random string: the
 * format is somebody else's and a value built by hand would be our guess at it.
 */
export const newClaudeCodeSessionId = (): string => crypto.randomUUID();

/* ── The operator's answers to `AskUserQuestion` (A7-Q) ──────────────────────────── */

/** What the operator did with a held question, or that its request went without either. */
type QuestionDecision =
  | { readonly _tag: "answered"; readonly answers: QuestionAnswers }
  | { readonly _tag: "dismissed" }
  | { readonly _tag: "withdrawn" };

/** One `AskUserQuestion` call parked in {@link answerHook}, as {@link SessionRecord.questions} holds it. */
interface HeldQuestion {
  readonly question: HarnessQuestion;
  /** Ends the wait, once: the first decision wins and the rest are ignored. */
  readonly settle: (decision: QuestionDecision) => void;
  /**
   * Stops offering the question, said as `withdrawn`, **without** ending the hook's wait
   * (slice 3 fix, L1): a Stop is about to abort the hook's signal, which ends it as the CLI
   * expects. Answering the hook here instead would let the CLI run on to its next step in
   * the moment before the interrupt lands. A later {@link settle} only ends the wait.
   */
  readonly retract: () => void;
}

/**
 * How long the Claude Code CLI lets one call of **bit's own** MCP tools run, in
 * milliseconds: the per-server `timeout` of each registration bit makes (findings loop F4).
 *
 * Without it the CLI holds an `http` MCP tool call to two limits, both measured on the CLI
 * of SDK 0.3.310 with haiku against bit's own MCP stack (`spike/toolCallLimitProbe.ts`,
 * 2026-12-01):
 *
 * - a call that takes longer than **60 s** fails with "The operation timed out."
 *   (`MCP_TOOL_TIMEOUT` raises it for every server of the session);
 * - with that raised, a call that sends no response or progress for **300 s** is aborted:
 *   "sent no response or progress for 300s; aborting. … set a per-server "timeout" (ms) to
 *   allow longer silent runs for just this server; otherwise set
 *   CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT".
 *
 * The per-server `timeout` lifts both for that server alone (a 330 s silent call completed
 * with it and with neither variable set), which is why it is set here and the environment
 * is left alone: the operator's own MCP servers keep the CLI's defaults. A positive's
 * `record_observation` waits on its triage, up to `TRIAGE_BUDGET_MS` (four minutes); ten
 * minutes leaves room for the store's work either side of it.
 */
export const BIT_MCP_TOOL_TIMEOUT_MS = 600_000;

/**
 * How long the CLI waits on {@link answerHook} for the operator, in seconds: a day.
 *
 * The hook is what holds a question open, and the CLI ends a hook at its matcher's timeout.
 * An operator may well read a question an hour later; a question left for a day has been
 * left. Measured on 2.1.310: an answer given 70 s in reached the model.
 *
 * V2(chat): a question still open after a day is withdrawn by the CLI's timeout (the dock
 * then offers the answers as a message). V2 could tell the operator before that happens.
 */
const QUESTION_HOOK_TIMEOUT_SECONDS = 86_400;

/**
 * What bit pre-approves for a session (`allowedTools`), on top of the operator's settings.
 *
 * - **bit's own MCP servers**, as registered on the record before the query starts
 *   (`registerMcpServer` comes before the first prompt, and `launch` reads the record): a
 *   server-wide rule, `mcp__<name>`, for each. A worker that cannot call
 *   `record_observation`, or an importer that cannot call `add_scope_entry`, is not doing
 *   its job, and these are bit's tools rather than the operator's.
 * - **`WebFetch`**, only for a session whose role reads pages (`fetchesPages`): the
 *   importer's whole job is reading the program's pages, and under `dontAsk` with no allow
 *   rule it cannot (measured; see the header).
 *
 * Allow rules, so the operator's deny rules still win: a denied tool is not even offered
 * (measured). The SDK warns that a bare entry here means `canUseTool` is never asked about
 * these tools, which is what is meant: {@link refuseEveryPrompt} would refuse them.
 *
 * V2(chat): a server registered after the query started (none is today) is not in this
 * list, and its tools would be refused unless the operator's settings allow them.
 */
export const preapprovedTools = (record: {
  readonly mcpServers: Record<string, unknown>;
  readonly fetchesPages: boolean;
}): string[] => [
  ...Object.keys(record.mcpServers).map((name) => `mcp__${name}`),
  ...(record.fetchesPages ? ["WebFetch"] : []),
];

/**
 * Whether a session is offered `AskUserQuestion`, answered by the operator in bit's dock
 * (A7-Q): a conversation opened with `operatorQuestions` — today the importer's and the goal
 * agent's.
 */
const asksOperator = (record: {
  readonly multiTurn: boolean;
  readonly operatorQuestions: boolean;
}): boolean => record.multiTurn && record.operatorQuestions;

/**
 * The permission options of a session's `query()`, from its role's entry in
 * `@bit/prompts`' `ROLE_PERMISSIONS` (goal-loop slice 6b) — the only place they are set.
 *
 * - **`preapproved`** (the importer): `dontAsk` with {@link preapprovedTools}. A call the
 *   operator's settings and bit's own tools do not allow is refused without a prompt.
 * - **`reads`** (the checks, the butler, the challengers; Follow-ups L): the same, and of
 *   Claude Code's own tools only {@link readsTools}, as an allowlist (`tools`). Under
 *   `dontAsk` alone such a session still ran `Read` and the shell commands Claude Code judges
 *   read-only (`ls`, `cat`, `echo`); a list of tools to take away would leave whatever a
 *   later CLI adds, and taking `Bash` away offers `Glob` and `Grep` in its place (measured,
 *   SDK 0.3.310: `bit_evidence/ful/probe/`).
 * - **`full`** (workers, the goal agent, the planner's main agent): `bypassPermissions`, which
 *   the SDK refuses without `allowDangerouslySkipPermissions`. No `allowedTools`: everything
 *   is allowed already.
 *
 * Plan mode is kept out of both a `full` session and a question session
 * ({@link QUESTION_SESSION_DISALLOWED_TOOLS}). A plain `preapproved` session is not offered
 * it, and is left exactly as the operator would run the CLI.
 *
 * **What `full` leaves in force**, measured on the CLI of SDK 0.3.310 with haiku-4-5 and the
 * operator's real settings (`src/spike/bypassProbe.ts`, 2026-11-09):
 *
 * - the operator's settings **deny rules** still refuse a call ("Permission to use Bash with
 *   command … has been denied"), and a denied tool is not offered at all;
 * - the operator's settings **`PreToolUse` hooks** still run (their input says
 *   `permission_mode: "bypassPermissions"`), and one that refuses a call still refuses it;
 * - Claude Code's own Bash check still blocks a **standalone long `sleep`** ("Blocked:
 *   standalone sleep 30. To wait for a condition, use Monitor…"), as under `dontAsk`: it is
 *   the CLI's, not a permission rule;
 * - **plan mode is not offered** at all, with or without `disallowedTools`; it is disallowed
 *   anyway, so an operator's setting can never offer it.
 *
 * And for a `full` question session (the goal agent): **`canUseTool` is never called** (the
 * SDK says so with `CLAUDE_SDK_CAN_USE_TOOL_SHADOWED`), but registering it is still what
 * makes the CLI offer `AskUserQuestion` (plain bypass: not offered; with it: offered, and
 * nothing else added). {@link answerHook} still fires under bypass and its `allow` with
 * `answers` still answers the question, so the dock works as it does under `dontAsk`.
 */
export const permissionOptions = (record: {
  readonly permissions: RolePermissions;
  readonly multiTurn: boolean;
  readonly operatorQuestions: boolean;
  readonly mcpServers: Record<string, unknown>;
  readonly fetchesPages: boolean;
  readonly readsOwnFolder?: boolean;
}): Pick<
  Options,
  | "permissionMode"
  | "allowDangerouslySkipPermissions"
  | "allowedTools"
  | "disallowedTools"
  | "tools"
> => {
  const planOff =
    record.permissions === "full" || asksOperator(record)
      ? { disallowedTools: [...QUESTION_SESSION_DISALLOWED_TOOLS] }
      : {};
  return record.permissions === "full"
    ? {
        permissionMode: "bypassPermissions",
        allowDangerouslySkipPermissions: true,
        ...planOff,
      }
    : {
        permissionMode: "dontAsk",
        allowedTools: preapprovedTools(record),
        ...(record.permissions === "reads"
          ? { tools: readsTools(record.readsOwnFolder === true) }
          : {}),
        ...planOff,
      };
};

/**
 * The only Claude Code tools of its own a `reads` session is offered (Follow-ups L): its
 * tool search, through which a triager finds the proxy's tools (Claude Code defers MCP
 * tools behind it), and `Read` for a session that reads the files bit put in its folder.
 * No shell, no file edits or writes, no sub-agents, no `Skill` (no bit skill is for these
 * roles). MCP tools are not built-in and are not affected: bit's own are allowed by
 * {@link preapprovedTools}, and of the operator's servers the read-only tools by
 * {@link readOnlyMcpHook} (round goaldef) and anything else by the operator's settings.
 * Measured (SDK 0.3.310): `tools: ["ToolSearch"]` offers `ToolSearch` and the MCP tools,
 * nothing else.
 */
export const readsTools = (readsOwnFolder: boolean): string[] => [
  ...(readsOwnFolder ? ["Read"] : []),
  "ToolSearch",
];

/**
 * An MCP tool's name as Claude Code spells it to the model and to a hook:
 * `mcp__<server>__<tool>`, each part with every character outside `[a-zA-Z0-9_-]` replaced
 * by `_`.
 */
const claudeCodeMcpToolName = (server: string, tool: string): string =>
  `mcp__${server.replace(/[^a-zA-Z0-9_-]/g, "_")}__${tool.replace(/[^a-zA-Z0-9_-]/g, "_")}`;

/**
 * The read-only tools of the MCP servers bit did not register, by the name a call carries:
 * every tool whose server marks it `readOnlyHint` (the SDK's `annotations.readOnly`). A
 * server that is not connected lists none; a tool with no hint is not read-only.
 */
export const readOnlyMcpToolNames = (
  servers: readonly {
    readonly name: string;
    readonly tools?:
      | readonly {
          readonly name: string;
          readonly annotations?: { readonly readOnly?: boolean | undefined };
        }[]
      | undefined;
  }[],
  own: ReadonlySet<string>,
): ReadonlySet<string> =>
  new Set(
    servers
      .filter((server) => !own.has(server.name))
      .flatMap((server) =>
        (server.tools ?? [])
          .filter((tool) => tool.annotations?.readOnly === true)
          .map((tool) => claudeCodeMcpToolName(server.name, tool.name)),
      ),
  );

/** How long {@link readOnlyMcpHook} waits for the CLI's list of MCP servers. */
const MCP_STATUS_TIMEOUT_MS = 5_000;

/**
 * Lets a `reads` session call the read-only tools of the operator's MCP servers (round
 * goaldef, part D; UAT item 5c).
 *
 * **What it fixes.** A triager, a report reviewer, a butler and a challenger run under
 * `dontAsk`, where a call needs an allow rule. bit pre-approves its own servers
 * ({@link preapprovedTools}) and names no proxy tool, so the proxy's tools ran only if the
 * operator had written allow rules for them into the instance's `settings.json` — which
 * nothing asked for. Seen in the operator's own run (2026-12-21, Haiku 4.5, three triage
 * runs): the triager found `mcp__caido__caido_get_request` through the tool search, the
 * call was denied "because Claude Code is running in don't ask mode", the denial told the
 * model to stop and explain to the user, and its session ended without a verdict. A worker
 * runs `full`, so the same proxy worked for it.
 *
 * **What it allows.** A `PreToolUse` hook on `mcp__.*` that answers `allow` for a tool the
 * CLI lists as read-only on a server bit did not register, and gives no decision for
 * anything else — so a tool that sends, replays or edits stays refused as before, the
 * operator's deny rules still win (a hook's `allow` does not override one), and an allow
 * rule of the operator's keeps working. It is Pi's rule for the same roles, where bit's
 * gate lets through "MCP tools whose server says `readOnlyHint: true`" (Follow-ups H). bit
 * still names no proxy and no tool: the server's own annotation decides.
 *
 * The list is asked of the CLI (`mcpServerStatus()`) when a tool it does not yet know is
 * called, since a server may connect after the session starts, and kept on the record. A
 * list that cannot be read in {@link MCP_STATUS_TIMEOUT_MS} gives no decision: the call is
 * then judged as it was before this hook existed.
 */
const readOnlyMcpHook = (record: SessionRecord): HookCallbackMatcher => ({
  matcher: "mcp__.*",
  hooks: [
    async (hookInput) => {
      if (hookInput.hook_event_name !== "PreToolUse") return {};
      const tool = hookInput.tool_name;
      if (!tool.startsWith("mcp__")) return {};
      if (!record.readOnlyMcpTools.has(tool)) {
        const read = record.query?.mcpServerStatus?.();
        if (read === undefined) return {};
        const servers = await Promise.race([
          read.catch(() => undefined),
          new Promise<undefined>((resolve) =>
            setTimeout(() => resolve(undefined), MCP_STATUS_TIMEOUT_MS),
          ),
        ]);
        if (servers === undefined) return {};
        record.readOnlyMcpTools = readOnlyMcpToolNames(
          servers,
          new Set(Object.keys(record.mcpServers)),
        );
      }
      return record.readOnlyMcpTools.has(tool)
        ? {
            hookSpecificOutput: {
              hookEventName: "PreToolUse",
              permissionDecision: "allow",
              permissionDecisionReason:
                "a read-only tool of the operator's MCP server, allowed for a checking role",
            },
          }
        : {};
    },
  ],
});

/**
 * Keeps {@link SessionRecord.wakeUpSet} for a conversation, the only session that can be
 * closed between turns while it is still wanted. The CLI names no wake-up on its stream; its
 * `Stop` hook lists those pending at each turn's end (`session_crons`), so that list is the
 * answer. Setting one counts at once, since a turn the operator stops runs no `Stop` hook.
 */
const wakeUpHooks = (record: SessionRecord): NonNullable<Options["hooks"]> => ({
  PostToolUse: [
    {
      matcher: "CronCreate|ScheduleWakeup",
      hooks: [
        () => {
          record.wakeUpSet = true;
          return Promise.resolve({});
        },
      ],
    },
  ],
  Stop: [
    {
      hooks: [
        (hookInput) => {
          if (hookInput.hook_event_name === "Stop")
            record.wakeUpSet = (hookInput.session_crons ?? []).length > 0;
          return Promise.resolve({});
        },
      ],
    },
  ],
});

/**
 * The hooks of a session's `query()`: the operator's answers for a question session
 * ({@link answerHook}), the read-only MCP tools of a `reads` one ({@link readOnlyMcpHook})
 * and a conversation's wake-ups ({@link wakeUpHooks}). Absent, not empty, when it has none.
 */
const sessionHooks = (record: SessionRecord): Pick<Options, "hooks"> => {
  const matchers = [
    ...(asksOperator(record) ? [answerHook(record)] : []),
    ...(record.permissions === "reads" ? [readOnlyMcpHook(record)] : []),
  ];
  const hooks = {
    ...(matchers.length === 0 ? {} : { PreToolUse: matchers }),
    ...(record.multiTurn ? wakeUpHooks(record) : {}),
  };
  return Object.keys(hooks).length === 0 ? {} : { hooks };
};

/**
 * The tools a question session is not offered, though registering {@link refuseEveryPrompt}
 * makes the CLI offer them: plan mode's way in and out.
 *
 * Measured on CLI 2.1.310 (A7-Q review 1, the init tool lists diffed): registering
 * `canUseTool` adds `AskUserQuestion`, `EnterPlanMode` and `ExitPlanMode` to a session's
 * tools, and nothing else. Plan mode cannot work under bit's `dontAsk`: measured with the
 * policy gate (which allowed `EnterPlanMode`; removed 2026-11-06), the session's mode moved
 * from `dontAsk` to `plan`, and from then on every pre-approved Write and MCP call was put
 * to `canUseTool` — which refuses it, as it must, since bit asks no one to approve a call —
 * and `ExitPlanMode` was refused the same way, so the session stayed stuck there. An
 * operator's allow rule for `EnterPlanMode` would do the same today. Disallowing both
 * (measured) removes them, keeps `AskUserQuestion`, keeps the mode `dontAsk`, and
 * `canUseTool` is then never called.
 *
 * This is no departure from running the CLI as the operator would: a session without
 * `operatorQuestions` registers no `canUseTool`, is offered neither tool already, and is
 * left exactly as it was. A question session is offered what that session is, plus
 * `AskUserQuestion`.
 *
 * A `full` session (slice 6b) has both disallowed too, question or not. Under
 * `bypassPermissions` neither is offered anyway (measured, {@link permissionOptions}); said
 * here so that no setting of the operator's can move a session that has no one to approve a
 * plan into plan mode.
 */
const QUESTION_SESSION_DISALLOWED_TOOLS = [
  "EnterPlanMode",
  "ExitPlanMode",
] as const;

/**
 * The permission prompt a conversation registers, and why it answers no to everything.
 *
 * Under a `full` session's `bypassPermissions` it is never asked at all (measured; see
 * {@link permissionOptions}), and is registered there for the same one reason.
 *
 * **Registered only so the CLI offers `AskUserQuestion` at all.** Measured on CLI 2.1.310
 * (SDK 0.3.310, `claude-haiku-4-5`, `src/spike/askUserQuestionProbe.ts`): a query with no
 * `canUseTool` has no `AskUserQuestion` in its tool list — the model searched for it with
 * `ToolSearch` and found "No matching deferred tools". With one registered, the tool is there.
 *
 * **It is never asked, and it would refuse if it were.** Under `dontAsk` the CLI denies a
 * call that was not pre-approved without asking the host (measured: the `AskUserQuestion`
 * call was denied "because Claude Code is running in don't ask mode" and this was not
 * called, though the policy gate of the time had answered `allow`; measured again without a
 * gate on 2026-11-06, `src/spike/permissionProbe.ts`: never called). So it loosens nothing:
 * the operator's settings and {@link preapprovedTools} stay the only things that pre-approve
 * a call, as `permissionMode: "dontAsk"` demands, and a call they did not allow is refused
 * here too rather than becoming a prompt.
 *
 * Nothing may rely on it beyond making `AskUserQuestion` offered. The one way measured to
 * reach it is plan mode (the session leaves `dontAsk`), which
 * {@link QUESTION_SESSION_DISALLOWED_TOOLS} keeps out; were it reached some other way, it
 * refuses, so the failure is a refused call rather than a loosened one.
 */
const refuseEveryPrompt: CanUseTool = (toolName) =>
  Promise.resolve({
    behavior: "deny",
    message: `${toolName} was not pre-approved by the operator's Claude Code settings or by bit, and bit asks no one to approve tool calls.`,
  });

/**
 * The narrowly scoped hook that answers `AskUserQuestion` with the operator's answers, and
 * the one change A7-Q makes to a Claude Code session's permissions.
 *
 * ## Why a hook, and not the mode
 *
 * Measured on CLI 2.1.310 (the probe above, each leg a real `claude-haiku-4-5` run, with
 * the policy gate bit had until 2026-11-06):
 *
 * - **The gate's `allow` is not an answer.** `AskUserQuestion` is a tool that needs the
 *   user; an `allow` from a `PreToolUse` hook does not stand in for one, so under `dontAsk`
 *   the call is still denied, and `canUseTool` — where T3 Code answers it — is never asked.
 * - **A `PreToolUse` hook's `allow` with `updatedInput` carrying `answers` is one.** The
 *   tool ran and the model was told `Your questions have been answered: "…"="Blue", …`.
 *   Claude Code's own dialog answers the same way (`answers` keyed by question text,
 *   multi-select comma-joined), which is T3 Code's `updatedInput` from another door.
 * - **Hooks run side by side and every one is waited for, and a `deny` wins.** With the
 *   gate answering `deny` and this hook `allow` 10 s later, the call was refused with the
 *   gate's reason at 10 s. So this hook cannot overrule another `PreToolUse` hook of the
 *   operator's that refuses the question.
 * - **A Stop aborts the wait.** `interrupt()` while this hook waited aborted its signal
 *   within 20 ms, the CLI stored "The user doesn't want to proceed with this tool use…" as
 *   the call's result and the turn ended `aborted_tools`. Settled `withdrawn` here.
 * - **A `deny` is how a dismissal reaches the model**: it read the hook's reason as the
 *   tool's error and answered "You declined to answer the questions."
 *
 * So the permission mode is unchanged. What is added is an in-process
 * `PreToolUse` callback whose matcher is `AskUserQuestion` alone, which parks the call
 * until the operator answers or dismisses it, the no-op {@link refuseEveryPrompt}, and
 * plan mode kept out ({@link QUESTION_SESSION_DISALLOWED_TOOLS}), which registering it
 * would otherwise offer.
 *
 * V2(chat): when the policy gate was there, it was asked at the same moment as this hook and
 * its answer was not known here, so a question it refused was still shown. A redone gate
 * should be asked first, from here.
 */
const answerHook = (record: SessionRecord): HookCallbackMatcher => ({
  matcher: CLAUDE_CODE_QUESTION_TOOL,
  timeout: QUESTION_HOOK_TIMEOUT_SECONDS,
  hooks: [
    (hookInput, toolUseId, { signal }) => {
      // The matcher already holds this hook to `AskUserQuestion` (measured: it did not fire
      // for an MCP tool of that name); checked again so that a matcher the CLI ever reads
      // differently answers nothing — no decision — for any other tool.
      if (
        hookInput.hook_event_name !== "PreToolUse" ||
        hookInput.tool_name !== CLAUDE_CODE_QUESTION_TOOL
      )
        return Promise.resolve({});
      const input = hookInput.tool_input;
      const id = toolUseId ?? hookInput.tool_use_id;
      const fields = questionFieldsOfInput("claude-code", input);
      // Nothing to ask the operator: no decision, so the CLI decides as it would have.
      if (fields === undefined || record.closed) return Promise.resolve({});
      return new Promise((resolve) => {
        let settled = false;
        let said = false;
        /** Takes the question off the record and says how it stopped waiting, once. */
        const say = (how: QuestionDecision["_tag"]): void => {
          if (said) return;
          said = true;
          record.questions.delete(id);
          Queue.offerUnsafe(record.narration, {
            type: "question",
            sequence: undefined,
            at: Date.now(),
            outcome: undefined,
            detail: {
              _tag: "questionSettled",
              questionId: id,
              settled: how,
            },
          });
        };
        const settle = (decision: QuestionDecision): void => {
          if (settled) return;
          settled = true;
          signal.removeEventListener("abort", withdraw);
          say(decision._tag);
          resolve(answerHookOutput(decision, input));
        };
        const withdraw = (): void => settle({ _tag: "withdrawn" });
        const question: HarnessQuestion = {
          questionId: id,
          fields,
          askedAt: Date.now(),
          callId: id,
        };
        record.questions.set(id, {
          question,
          settle,
          retract: () => say("withdrawn"),
        });
        Queue.offerUnsafe(record.narration, {
          type: "question",
          sequence: undefined,
          at: question.askedAt ?? Date.now(),
          outcome: undefined,
          detail: { _tag: "question", question },
        });
        if (signal.aborted) withdraw();
        else signal.addEventListener("abort", withdraw, { once: true });
      });
    },
  ],
});

/** What {@link answerHook} tells the CLI for each decision. */
const answerHookOutput = (
  decision: QuestionDecision,
  input: unknown,
): Awaited<ReturnType<HookCallbackMatcher["hooks"][number]>> => {
  switch (decision._tag) {
    case "answered":
      return {
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "allow",
          permissionDecisionReason: "answered by the operator in bit",
          updatedInput: {
            ...(typeof input === "object" && input !== null
              ? (input as Record<string, unknown>)
              : {}),
            // By question text, a choose-any's choices comma-joined, as the CLI's own
            // dialog answers (`AskUserQuestionOutput.answers`); a skipped one is left out.
            answers: Object.fromEntries(
              Object.entries(decision.answers)
                .filter(([, given]) => given.length > 0)
                .map(([key, given]) => [key, given.join(", ")]),
            ),
          },
        },
      };
    case "dismissed":
      return {
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "deny",
          permissionDecisionReason: QUESTION_DISMISSED_MESSAGE,
        },
      };
    case "withdrawn":
      // The CLI aborted the wait or is going: there is nobody to answer.
      return {};
  }
};

/** Settles every question a session still holds as withdrawn: its CLI is going. */
const withdrawQuestions = (record: SessionRecord): void => {
  for (const held of [...record.questions.values()]) {
    held.settle({ _tag: "withdrawn" });
  }
};
