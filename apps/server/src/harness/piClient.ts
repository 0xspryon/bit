/**
 * The Pi harness: one `pi --mode rpc` process per bit session, owned by bit (slice 2 of the
 * harness-instances work, 2026-11-10).
 *
 * Pi ("pi-coding-agent", 1.5.2 measured) is the generic harness for trying a new model with
 * little configuration: a provider in its `models.json` or a login in its `auth.json`, and
 * every model of it is pickable. This driver implements {@link AgentHarness} as far as the
 * importer chat needs it and the Claude Code driver does; its shapes are that driver's, its
 * transport is Pi's RPC mode (`docs/rpc.md`: JSONL commands on stdin, responses and session
 * events on stdout).
 *
 * ## Session and process identity
 *
 * **bit chooses the session id** ({@link newPiSessionId}, a UUID) and Pi stores the session
 * under it: `--session-id <id>` "opens the current directory's existing session with the ID,
 * or creates it otherwise" (`docs/cli.md`). The same flag is therefore both the create and
 * the resume, and a resume must start in the directory the session was created in, which
 * {@link AgentHarness.sessionContinuation} reports from the file's header.
 *
 * **bit's Pi sessions live where Pi keeps them** (follow-ups A): the instance's agent
 * folder's `sessions/--<cwd>--/`, Pi's own default for the directory the session runs in,
 * passed explicitly as `--session-dir` (`piSessionFiles.ts` says why). So `pi --resume` in
 * that directory lists them, `pi --session <id>` opens one, and the operator deletes them
 * with Pi's own tools; Pi deletes nothing by itself. The operator may open one — **never
 * while bit is running it**: Pi does not lock session files, and two processes appending to
 * one would interleave. A file deleted while bit is not running it is a conversation that
 * is gone: its replay says so and its resume is refused (`sessionContinuation`).
 *
 * ## Thinking level
 *
 * A model that reasons offers Pi's thinking levels as a model option (`piThinking.ts`): a
 * chosen level is `--thinking` at the process's start, a resume included (Pi honours it
 * there, measured), and `set_thinking_level` on a live switch, after any `set_model` (which
 * keeps the old level, clamped, unless Pi's settings name one for the new model). Nothing
 * chosen is nothing sent at a new session's start, where Pi starts at its default. A resume
 * and a live switch back from a chosen level are told the level Pi says it would start the
 * model at (a short probe), since Pi otherwise keeps the level it was last at.
 *
 * **One process per session, started at the session's first prompt**, not at
 * `createSession`, for the reason the Claude Code driver holds its query until then: the
 * MCP credential is minted between the two (`liveAgentSessions.ts`), and it reaches Pi only
 * when the process starts. Each process is recorded in the owned-process directory, so a
 * server that dies without its finalizers (`bun --watch`) has the orphan reaped on its next
 * boot. Measured RSS: 110–140 MB per process.
 *
 * ## Containment: one systemd user scope per process
 *
 * Pi runs every bash call as a `bash -c` in a session of its own, so a job the agent puts in
 * the background (`nohup sleep 777 &`) is reparented to the user's systemd at once and was
 * out of reach of the process-tree tracker: it survived End, shutdown and the reaper (slice
 * 2 review, M1). So, when the user manager can be reached ({@link PiHarnessOptions.containment},
 * probed once at startup), **each process starts in a scope of its own** through
 * `systemd-run --user --scope` (`userScopes.ts`, which says why that and not D-Bus): a
 * cgroup holding Pi and everything it ever starts, detached or not. Ending the session —
 * End, a Stop that ends it, the process dying, the server shutting down — stops the whole
 * cgroup (`SIGTERM`, then `cgroup.kill` after the grace). A server killed with `SIGKILL`
 * runs none of that: Pi exits on its stdin's EOF, and **the scope ends itself when Pi
 * does** — a watcher started inside it before Pi (`SCOPE_SCRIPT`, follow-ups B) stops what
 * is left; a scope whose watcher was killed too is stopped by the next boot
 * (`reapUserScopes`, `main.ts`). A Stop of a turn is still Pi's
 * `abort`, which ends the running call's process group and leaves the session's background
 * jobs alone, as before. An instance's `memoryMax` caps the scope; a scope killed for memory
 * ends the session as a process death that says so.
 *
 * Without a user manager, each process is its own process group (`detached`) and its tree
 * is followed through `/proc` ({@link stopOwnedChild}), as before, and the instance's
 * notice says what that leaves uncovered.
 *
 * ## bit's tools: an extension, and the credential on a pipe
 *
 * Pi's own MCP client cannot reach bit (it opens with `initialize`, which bit's stateless
 * 2026-07-28 endpoints refuse), so bit's tools arrive through `piBitTools.extension.ts`,
 * loaded with `-e`. The endpoint is `BIT_MCP_URL`; **the bearer is written to the process's
 * fd 3 and nowhere else**, which the extension drains and closes at load. Not the
 * environment: `/proc/<pid>/environ` keeps a process's starting environment for its whole
 * life, readable by any process of the same user — another session's agent included.
 * One credential per process, so one session cannot call another's tools (spike E,
 * `spike/piMcpIsolationProof.ts`).
 *
 * ## The operator's MCP servers: Pi's own client (Follow-ups E, item 2)
 *
 * That same client is the route to the proxy's tools. Pi (1.8.0, measured 2026-12-08) reads
 * the user-level `mcpServers` of `<agentDir>/mcp.json` in every session it starts, bit's
 * RPC sessions included — bit passes no `--no-mcp` — and starts a stdio server with Pi's
 * own environment, so with `CAIDO_ALLOW_SENSITIVE_HEADERS=1` from `agentEnvironment.ts`.
 * `caido-mcp-server` answers the `initialize` bit's endpoints refuse. The operator registers
 * the server there with `"exposure": "direct"`, so its tools are called by their own names
 * (`mcp__caido__caido_get_request`, as on Claude Code) rather than through Pi's code mode;
 * bit adds nothing and names no proxy. It reads that file only to know whether any server
 * is registered at all ({@link AgentHarness.operatorMcpServers}, `operatorMcp.ts`).
 *
 * ## A confined role's tools (Follow-ups H, ST5 F1)
 *
 * Pi has no permission gate, so a role `ROLE_PERMISSIONS.pi` confines — the checks, the
 * butler, the challengers — is started with only some of Pi's tools ({@link
 * piConfinementArgs}): bit's, the MCP tools, Pi's tool search, and `read` for a role that
 * reads its own folder. No shell, no edit or write, no codemode. The extension then holds it
 * on every call (`BIT_PI_CONFINE`): an MCP tool runs only if its server marks it read-only,
 * and `read` only inside the folders named. Decided at every process start from the call
 * that opened or resumed the session, so a resumed session runs with its resumer's role.
 *
 * ## Messages into a running session
 *
 * Pi's two queues are bit's two urgencies (`docs/rpc-commands.md`, measured):
 *
 * - `preemptive` (Send now) → `streamingBehavior: "steer"`: delivered **after the current
 *   assistant message and its tool calls finish**, before the next model call. Nothing in
 *   flight is cut short — a long reply is finished first.
 * - `queued` → `streamingBehavior: "followUp"`: delivered when the agent would otherwise
 *   stop, one at a time.
 *
 * **One steer per step boundary** too (PC fix 1, PC-2): Pi's `steeringMode` is
 * `one-at-a-time` by default, and this driver leaves it there. Measured on 1.6.1 with three
 * steers queued inside one tool call: one was taken after that call, one after the next,
 * one after the third. `set_steering_mode: "all"` delivers all three after the first — and
 * **writes `"steeringMode": "all"` into the agent folder's `settings.json`**, the operator's
 * own file, read by their Pi outside bit; there is no flag or environment variable for it.
 * So bit does not set it. A message that restates a state names a **slot**
 * (`PromptDelivery.slot`) instead, and a newer one of the same slot replaces an older one
 * still in Pi's queue ({@link sendInPlaceOf}).
 *
 * Pi's stream names no message id, so a delivered message is recognised by its words when
 * Pi takes it (the user `message_end`): the driver's own join of the text it sent to the
 * text Pi echoes, oldest first, never the caller's. The same join names a replayed user
 * message's steer ids, for a session this process holds.
 *
 * ## Stop, and what it holds back
 *
 * `abort` stops the run and answers once Pi is idle (measured: a running `bash` is killed,
 * "Command aborted", in ~10 ms). **A queued message is held, not run** — `queuedOnInterrupt:
 * "held"`: Pi keeps it in its queue and runs it after the next prompt. Pi would run the new
 * message *first*; this driver re-sequences so the held one goes first, as the Stop notice
 * tells the operator ({@link sendHeldFirst}).
 *
 * **bit's own messages are not held** (PC fix 2, R2-3): one sent under a slot and still
 * untaken when a Stop comes is withdrawn — dropped from what this driver gives again, and
 * out of Pi's queue when that is next cleared — and none is taken in until a message
 * without a slot is. A Stop wins over bit's own message.
 *
 * ## Questions for the operator (slice 3)
 *
 * A session opened with `operatorQuestions` (the importer's) is offered bit's
 * `ask_user_question` tool by the extension, which asks through Pi's extension-UI channel:
 * one `input` dialog whose title is `bit-question:<key>`, `key` a random string this driver
 * gives that process alone (`BIT_QUESTION_KEY`), and whose placeholder is the question set as
 * JSON. A dialog with exactly that title is held here and narrated as a `question`; its
 * answer or dismissal is written back as the dialog's value and becomes the tool's result.
 * **Every other dialog is still cancelled at once**: nobody is at a terminal to answer an
 * operator's own extension, and Pi would wait on it. The key is how the two are told apart,
 * never the words on the dialog. **It is not a secret**: an extension of the same process can
 * read it, and so can the agent's own shells, from `/proc/<pid>/environ` (slice 3 review,
 * measured). It is only an id no other extension would choose. Knowing it does not let a
 * shell fake a question: a dialog is a record on Pi's stdout, a socket only this driver
 * reads, and a shell opening `/proc/<pi>/fd/1` to write to it gets ENXIO. An extension the
 * operator installed can open one, and is trusted as the operator's own code is. A second
 * dialog for a call already held is cancelled, never put in the first one's place.
 *
 * A held question is withdrawn when its tool call ends without bit's answer (a Stop aborts
 * the tool's signal, which resolves the dialog empty; Pi's own day-long timeout does the
 * same), when its run settles, when the process dies, and when the session ends. Nothing
 * outlives the process that asked: a restarted server finds the question in the transcript
 * instead, unanswered, and offers it as a message (`questions.ts`, `unansweredQuestion`).
 *
 * ## When the process dies
 *
 * A Pi process that exits on its own mid-turn leaves the turn's outcome **unknown**: the
 * session file holds what was finished (Pi appends one line per entry; measured after a
 * `SIGKILL` mid-call: the user message is there, no reply), and nothing says how the turn
 * would have ended. `waitForIdle` fails, which the spine reads as uncertain, and the session
 * is closed here: nothing can be prompted into a process that is gone. The conversation is
 * carried on by a resume ({@link AgentHarness.sessionContinuation}), as on Claude Code.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";

import type { HarnessModelView, QuestionAnswers } from "@bit/contracts";
import type { RolePermissions } from "@bit/prompts";
import {
  Deferred,
  Duration,
  Effect,
  Layer,
  Queue,
  Redacted,
  Semaphore,
  Stream,
  type Cause,
} from "effect";

import type { InstalledSkill } from "../skills/skillStore";
import {
  AgentHarness,
  OPEN_PROMPT,
  SESSION_NOT_FOUND_TAG,
  SESSION_PROCESS_GONE_TAG,
  type HarnessContextUsage,
  type HarnessFailure,
  type HarnessNarration,
  type HarnessQuestion,
  type McpRegistration,
  type SessionRef,
  type SessionStatus,
  type SessionTitle,
  type TerminalOutcome,
} from "./agentHarness";
import { agentEnvironment } from "./agentEnvironment";
import {
  attachmentReader,
  withAttachmentLines,
  type MessageAttachment,
} from "./attachments";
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
import {
  HarnessDecodeError,
  HarnessProcessError,
  HarnessTransportError,
  QuestionNotPending,
} from "./errors";
import {
  PI_DRIVER,
  defaultInstanceIdForDriver,
  type HarnessInstance,
  type InstanceId,
  type ModelProvenance,
} from "./identity";
import {
  scopeHandle,
  scopeUnitFor,
  scopedCommand,
  type ScopeAvailability,
  type ScopeHandle,
} from "./userScopes";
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
  QUESTION_DISMISSED_MESSAGE,
  questionAnswersForAgent,
  questionFieldsOfInput,
} from "./questions";
import {
  PiNarrator,
  hasUserMessage,
  lastMeasuredCall,
  parsePiSession,
  piCompactionAt,
  piMessageEntries,
  promptTokensOf,
  sessionName,
  PiTranscriptError,
  type PiEvent,
  type PiSessionFile,
} from "./piTranscript";
import {
  findPiSessionFile,
  isPiSessionFileOf,
  locatePiSessionFile,
  piAgentDir,
  piSessionFolder,
  piSessionsRoot,
} from "./piSessionFiles";
import { piMcpFile, readOperatorMcpServers } from "./operatorMcp";
import {
  isPiThinkingLevel,
  PI_THINKING_OPTION,
  piThinkingDescriptor,
  piThinkingLevels,
  piThinkingOf,
  type PiThinkingLevel,
} from "./piThinking";

/**
 * Pi's environment: the server's, less every `bitOnly` name in `@bit/env`'s catalogue
 * ({@link agentEnvironment}), plus the instance's agent folder. Every Pi this server starts
 * — a session, the catalogue read, the "Pi's default" probe, `pi --version` — is given this
 * and nothing wider; the session adds only its own MCP endpoint and fd number on top.
 */
export const piEnvironment = (
  base: Record<string, string | undefined>,
  agentDir: string | undefined,
): Record<string, string | undefined> => ({
  ...agentEnvironment(base),
  ...(agentDir === undefined ? {} : { PI_CODING_AGENT_DIR: agentDir }),
});

/** A model of a configured catalogue. */
export interface PiModelConfig {
  /** `provider/model`, as Pi names it (`zai/glm-5.3-flash`). */
  readonly id: string;
  readonly label?: string | undefined;
}

/**
 * What a confined Pi session may run beyond bit's tools (Follow-ups H): the folders Pi's
 * `read` may reach, checked against the file each call opens. Empty: no `read`.
 */
export interface PiConfinement {
  readonly readRoots: readonly string[];
}

/**
 * A session's confinement, from `createSession`'s Pi entry: `undefined` for `full`, and a
 * confined one — the default, as Claude Code's is — otherwise. A role that reads its folder
 * (the report reviewer) may read it and its skills' folders; another reads only its skills,
 * which Pi opens with `read`, and with none reads nothing.
 */
export const piConfinementOf = (input: {
  readonly permissions?: { readonly pi: RolePermissions } | undefined;
  readonly readsOwnFolder?: boolean | undefined;
  readonly directory: string;
  readonly skills?: readonly InstalledSkill[] | undefined;
}): PiConfinement | undefined =>
  (input.permissions?.pi ?? "preapproved") === "full"
    ? undefined
    : {
        readRoots: [
          ...(input.readsOwnFolder === true ? [input.directory] : []),
          ...(input.skills ?? []).map((skill) => skill.skillDir),
        ],
      };

/**
 * Pi's own tool flags for a confined session (Follow-ups H, ST5 F1), measured on Pi 1.8.0:
 *
 * - `--tools` is an allowlist: bit's tools (`bit_*`, which matches the extension's tools
 *   though they register after an `await`), the MCP tools (`mcp__*`, which also leaves out
 *   Pi's three MCP resource tools), Pi's `tool_search`, and `read` only with a folder to
 *   read. The operator's `defaultTools` setting does not widen it, nor does another
 *   extension's tool.
 * - `--exclude-tools` then takes Pi's shell, file and codemode tools out whatever else
 *   selected them: the floor, should the extension not load.
 *
 * Which MCP tools may run — those their server marks read-only — is the extension's to hold
 * (`piBitTools.extension.ts`): Pi's flags cannot say it. `[]` for a `full` session.
 */
export const piConfinementArgs = (
  confinement: PiConfinement | undefined,
  operatorQuestions = false,
): readonly string[] => {
  if (confinement === undefined) return [];
  const reads = confinement.readRoots.length > 0;
  return [
    "--tools",
    [
      ...(reads ? ["read"] : []),
      "bit_*",
      ...(operatorQuestions ? ["ask_user_question"] : []),
      "mcp__*",
      "tool_search",
    ].join(","),
    "--exclude-tools",
    [
      "bash",
      "edit",
      "write",
      "powershell",
      "grep",
      "find",
      "ls",
      "codemode",
      ...(reads ? [] : ["read"]),
    ].join(","),
  ];
};

export interface PiHarnessOptions {
  readonly instanceId?: InstanceId | undefined;
  readonly displayName?: string | undefined;
  /** The `pi` command; `pi` on the server's `PATH` when absent. */
  readonly binary?: string | undefined;
  /**
   * Pi's agent folder (`PI_CODING_AGENT_DIR`): its `auth.json`, `models.json`, settings and
   * extensions. Absent: whatever the server's environment says, which is the operator's
   * `~/.pi/agent`. bit passes it as a path and opens nothing in it but its `sessions`
   * folder, where Pi stores this instance's sessions (`piSessionFiles.ts`).
   */
  readonly agentDir?: string | undefined;
  /**
   * The picker's catalogue. Absent: every model Pi lists for the providers it holds
   * credentials for, asked when bit needs the list (fup, item 1).
   */
  readonly models?: readonly PiModelConfig[] | undefined;
  /** How long one answer of Pi's catalogue is reused. Defaults to {@link PI_MODELS_REUSE}. */
  readonly modelListReuse?: Duration.Input | undefined;
  readonly defaultModel?: string | undefined;
  /** The owned-process record directory (`ownedProcesses.ts`); none when absent. */
  readonly recordDirectory?: string | undefined;
  /** The extension file; this module's sibling when absent. For tests. */
  readonly extensionPath?: string | undefined;
  /** How long one command may take to be answered. */
  readonly controlTimeout?: Duration.Input | undefined;
  /** How long a new process may take to accept its first prompt. */
  readonly startTimeout?: Duration.Input | undefined;
  /** How long a Stop may take to be acknowledged before the process is killed. */
  readonly interruptTimeout?: Duration.Input | undefined;
  /** How long an end waits for each of its two polite asks ({@link END_ABORT_BOUND}). */
  readonly endAbortBound?: Duration.Input | undefined;
  readonly stopBounds?: StopBounds | undefined;
  /**
   * Whether each process starts in a systemd user scope of its own (`userScopes.ts`), as
   * the server's startup probe found it. Absent: no scope, and nothing said about it — for
   * tests of the uncontained path; `main.ts` always passes the probe's answer.
   */
  readonly containment?: ScopeAvailability | undefined;
  /**
   * The cap on one session's scope, Pi and everything it started (systemd's syntax: `2G`),
   * with no swap. Absent: no cap. Applied only when {@link containment} is available.
   */
  readonly memoryMax?: string | undefined;
}

const DEFAULT_CONTROL_TIMEOUT: Duration.Input = "30 seconds";
/** Pi starts in ~0.3 s; the extension's `tools/list` and a cold `jiti` compile add more. */
const DEFAULT_START_TIMEOUT: Duration.Input = "60 seconds";
const DEFAULT_INTERRUPT_TIMEOUT: Duration.Input = "10 seconds";
/** Pi's own shutdown waits for pending work, so a short grace before `SIGKILL`. */
const DEFAULT_STOP_BOUNDS: StopBounds = {
  terminateGrace: 2_000,
  killGrace: 2_000,
  poll: 50,
};
/** How long an end gives Pi to drop its queue and stop its run before the signals. */
const END_ABORT_BOUND: Duration.Input = "3 seconds";
const TREE_REFRESH_MILLIS = 1_000;
const STDERR_TAIL = 4_096;
const NARRATION_BUFFER = 512;

/** The fd the extension reads the credential from. */
const TOKEN_FD = 3;

/**
 * The title prefix of bit's question dialog; the process's key follows it. The extension's
 * `QUESTION_DIALOG`, which cannot import this.
 */
export const PI_QUESTION_DIALOG = "bit-question:";

/** The extension file, beside this module (`.ts` from source, `.js` once built). */
const defaultExtensionPath = (): string =>
  new URL(
    import.meta.url.endsWith(".ts")
      ? "./piBitTools.extension.ts"
      : "./piBitTools.extension.js",
    import.meta.url,
  ).pathname;

const transport = (
  operation: string,
  detail: string,
  options?: { readonly tag?: string; readonly status?: number },
): HarnessTransportError =>
  new HarnessTransportError({
    operation,
    status: options?.status,
    tag: options?.tag ?? "PiError",
    detail,
    cause: detail,
  });

const notFound = (operation: string, detail: string) =>
  transport(operation, detail, { tag: SESSION_NOT_FOUND_TAG, status: 404 });

/** A session id this application mints in Pi's format: a UUID, which Pi's id rule admits. */
export const newPiSessionId = (): string => crypto.randomUUID();

/** `provider/model` → the provider and model an attempt row records. */
export const piModelProvenance = (model: string): ModelProvenance => {
  const slash = model.indexOf("/");
  return slash <= 0
    ? { providerId: "pi", modelId: model }
    : { providerId: model.slice(0, slash), modelId: model.slice(slash + 1) };
};

// ---------------------------------------------------------------------------------------
// One RPC process
// ---------------------------------------------------------------------------------------

type Response = {
  readonly success: boolean;
  readonly data?: unknown;
  readonly error?: string;
};

/** A `pi --mode rpc` this harness started, and the line protocol over it. */
interface RpcProcess {
  readonly child: ChildProcess;
  readonly tree: ProcessTree | undefined;
  /** The process's systemd scope; `undefined` when it runs uncontained. */
  readonly scope: ScopeHandle | undefined;
  readonly record: string | undefined;
  readonly pending: Map<string, (response: Response) => void>;
  next: number;
  exited: boolean;
  stderrTail: string;
  stopping: Deferred.Deferred<void> | undefined;
}

/**
 * Whether Pi's agent left a command running (`ScopeHandle.leftBehind`). Pi reports none: its
 * shell tool ends with the shell. `false` for a Pi outside a scope, where nothing can say.
 */
const leftBehind = (rpc: RpcProcess | undefined): boolean =>
  rpc?.child.pid !== undefined && rpc.scope?.leftBehind(rpc.child.pid) === true;

/** Writes one command and waits for its response, bounded. */
const command = (
  rpc: RpcProcess,
  body: Record<string, unknown>,
  timeout: Duration.Input,
): Effect.Effect<Response, HarnessTransportError> => {
  const operation = `pi.${String(body.type)}`;
  return Effect.callback<Response, HarnessTransportError>((resume) => {
    // Not-found, as every other path that finds the process gone says it: a message that
    // arrives between the exit and `died` (which first asks the scope about memory, a few
    // ms) then reopens the session instead of closing its period as refused (pi-cgroup
    // review, L3).
    if (rpc.exited) {
      resume(Effect.fail(notFound(operation, "the Pi process has exited")));
      return;
    }
    rpc.next += 1;
    const id = `bit-${String(rpc.next)}`;
    rpc.pending.set(id, (response) => resume(Effect.succeed(response)));
    try {
      rpc.child.stdin?.write(`${JSON.stringify({ ...body, id })}\n`);
    } catch (cause) {
      rpc.pending.delete(id);
      resume(
        Effect.fail(
          transport(
            operation,
            `could not write to the Pi process: ${String(cause)}`,
          ),
        ),
      );
    }
    return Effect.sync(() => {
      rpc.pending.delete(id);
    });
  }).pipe(
    Effect.timeoutOrElse({
      duration: timeout,
      orElse: () =>
        Effect.fail(
          transport(operation, "the Pi process did not answer in time"),
        ),
    }),
  );
};

/** A response that must have succeeded, as its data. */
const succeeded = (
  operation: string,
  response: Response,
): Effect.Effect<unknown, HarnessTransportError> =>
  response.success
    ? Effect.succeed(response.data)
    : Effect.fail(
        transport(
          operation,
          `Pi refused: ${response.error ?? "no reason given"}`,
        ),
      );

/**
 * Splits a byte stream into records on LF only (`docs/rpc.md`: not `readline`, which also
 * splits on U+2028/U+2029 inside JSON strings), each decoded and handed to `onRecord`.
 */
const lineReader = (onRecord: (record: Record<string, unknown>) => void) => {
  let buffered: Buffer = Buffer.alloc(0);
  return (chunk: Buffer) => {
    buffered = buffered.length === 0 ? chunk : Buffer.concat([buffered, chunk]);
    for (;;) {
      const at = buffered.indexOf(0x0a);
      if (at < 0) return;
      let line = buffered.subarray(0, at).toString("utf8");
      buffered = buffered.subarray(at + 1);
      if (line.endsWith("\r")) line = line.slice(0, -1);
      if (line.trim() === "") continue;
      try {
        const value: unknown = JSON.parse(line);
        if (typeof value === "object" && value !== null)
          onRecord(value as Record<string, unknown>);
      } catch {
        // Not a protocol record: stdout is Pi's, and nothing else should be on it.
      }
    }
  };
};

// ---------------------------------------------------------------------------------------
// The catalogue, read at startup and again whenever bit needs it
// ---------------------------------------------------------------------------------------

/** One model as Pi's `get_available_models` lists it, as far as this reads it. */
interface ListedModel {
  readonly id: string;
  readonly name: string | undefined;
  readonly contextWindow: number | undefined;
  readonly images: boolean;
  /** The thinking levels it offers, by Pi's rule (`piThinking.ts`); `[]` for none. */
  readonly levels: readonly PiThinkingLevel[];
}

const listedModel = (value: unknown): ListedModel | undefined => {
  if (typeof value !== "object" || value === null) return undefined;
  const model = value as Record<string, unknown>;
  if (typeof model.provider !== "string" || typeof model.id !== "string")
    return undefined;
  return {
    id: `${model.provider}/${model.id}`,
    name: typeof model.name === "string" ? model.name : undefined,
    contextWindow:
      typeof model.contextWindow === "number" && model.contextWindow > 0
        ? model.contextWindow
        : undefined,
    images: Array.isArray(model.input) && model.input.includes("image"),
    levels: piThinkingLevels(model),
  };
};

/**
 * How long one answer of Pi's catalogue is reused (fup, item 1): the picker, the settings
 * and a save that arrive together share one probe, and nothing older is served.
 */
export const PI_MODELS_REUSE = Duration.seconds(5);

/** A program and its arguments, as `spawn` takes them. */
interface Command {
  readonly file: string;
  readonly args: readonly string[];
}

/** What the startup read found: Pi's version, its models, and its own default model. */
interface Probe {
  readonly version: string;
  readonly models: readonly ListedModel[];
  readonly defaultModel: string | undefined;
  /** The thinking level the probe's process started at, for its model. */
  readonly thinkingLevel: PiThinkingLevel | undefined;
}

const probeFailure = (detail: string, diagnostics = "") =>
  new HarnessProcessError({ operation: "spawn", detail, diagnostics });

/**
 * Asks Pi for its version and catalogue: a short-lived RPC process with no session and
 * nothing loaded (`--offline` too, so no catalogue refresh goes to the network), asked
 * `get_available_models` and `get_state`, then closed.
 *
 * **The RPC command rather than `pi --list-models`**: both list only the providers Pi holds
 * credentials for (measured: 51 models of the operator's two providers, in ~0.3 s), but the
 * command answers JSON with each model's window and input types, which the context meter and
 * the image rule need, where `--list-models` prints a table for people.
 */
const probePi = (
  binary: string,
  env: Record<string, string | undefined>,
  timeout: Duration.Input,
  /** Started on this model, in this directory: what Pi starts that model at there. */
  on?: { readonly model: string; readonly cwd: string },
  /** How the command is started: in a scope of its own where sessions get one (L5). */
  wrap: (command: Command) => Command = (command) => command,
): Effect.Effect<Probe, HarnessProcessError> =>
  Effect.callback<Probe, HarnessProcessError>((resume) => {
    let child: ChildProcess;
    try {
      const command = wrap({
        file: binary,
        args: [
          "--mode",
          "rpc",
          "--no-session",
          "--offline",
          "--no-extensions",
          "--no-skills",
          "--no-prompt-templates",
          "--no-context-files",
          ...(on === undefined ? [] : ["--model", on.model]),
        ],
      });
      child = spawn(command.file, command.args, {
        cwd: on?.cwd ?? tmpdir(),
        env,
        stdio: ["pipe", "pipe", "pipe"],
      });
    } catch (cause) {
      resume(
        Effect.fail(
          probeFailure(`could not start ${binary}: ${String(cause)}`),
        ),
      );
      return;
    }
    let stderr = "";
    let done = false;
    const answers: { models?: unknown; state?: unknown; version?: string } = {};
    const finish = (result: Effect.Effect<Probe, HarnessProcessError>) => {
      if (done) return;
      done = true;
      child.stdin?.end();
      child.kill("SIGTERM");
      resume(result);
    };
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (data: string) => {
      stderr = (stderr + data).slice(-STDERR_TAIL);
    });
    child.on("error", (cause) =>
      finish(
        Effect.fail(
          probeFailure(`could not start ${binary}: ${cause.message}`, stderr),
        ),
      ),
    );
    child.on("exit", (code) =>
      finish(
        Effect.fail(
          probeFailure(
            `${binary} exited (code ${String(code)}) before listing its models`,
            stderr,
          ),
        ),
      ),
    );
    child.stdout?.on(
      "data",
      lineReader((record) => {
        if (record.type !== "response") return;
        if (record.success !== true) {
          finish(
            Effect.fail(
              probeFailure(
                `${binary} refused ${String(record.command)}: ${String(record.error)}`,
                stderr,
              ),
            ),
          );
          return;
        }
        if (record.id === "models") answers.models = record.data;
        if (record.id === "state") answers.state = record.data;
        if (answers.models === undefined || answers.state === undefined) return;
        const listed = (answers.models as { models?: unknown } | undefined)
          ?.models as unknown;
        const models = Array.isArray(listed)
          ? listed.flatMap((value) => {
              const model = listedModel(value);
              return model === undefined ? [] : [model];
            })
          : [];
        const state = answers.state as
          { model?: unknown; thinkingLevel?: unknown } | undefined;
        const current = listedModel(state?.model);
        finish(
          Effect.succeed({
            version: "unknown",
            models,
            defaultModel: current?.id,
            thinkingLevel: isPiThinkingLevel(state?.thinkingLevel)
              ? state.thinkingLevel
              : undefined,
          }),
        );
      }),
    );
    child.stdin?.write(
      `${JSON.stringify({ id: "models", type: "get_available_models" })}\n${JSON.stringify({ id: "state", type: "get_state" })}\n`,
    );
    return Effect.sync(() => {
      done = true;
      child.kill("SIGKILL");
    });
  }).pipe(
    Effect.timeoutOrElse({
      duration: timeout,
      orElse: () =>
        Effect.fail(probeFailure(`${binary} did not list its models in time`)),
    }),
  );

/** `pi --version`, or `unknown`. A diagnostic, like the Claude Code build. */
const piVersion = (
  binary: string,
  env: Record<string, string | undefined>,
): Effect.Effect<string> =>
  Effect.callback<string>((resume) => {
    let out = "";
    let child: ChildProcess;
    try {
      child = spawn(binary, ["--version"], {
        env,
        stdio: ["ignore", "pipe", "ignore"],
      });
    } catch {
      resume(Effect.succeed("unknown"));
      return;
    }
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (data: string) => {
      out += data;
    });
    child.on("error", () => resume(Effect.succeed("unknown")));
    child.on("exit", () => {
      const version = out.trim().split("\n")[0]?.trim() ?? "";
      resume(Effect.succeed(version === "" ? "unknown" : version));
    });
    return Effect.sync(() => {
      child.kill("SIGKILL");
    });
  }).pipe(
    Effect.timeoutOrElse({
      duration: "10 seconds",
      orElse: () => Effect.succeed("unknown"),
    }),
  );

// ---------------------------------------------------------------------------------------
// The harness
// ---------------------------------------------------------------------------------------

/** One message this driver gave Pi that Pi has not yet taken into the conversation. */
interface Delivery {
  /** The application's id; `undefined` for an opening prompt. */
  readonly messageId: string | undefined;
  readonly text: string;
  readonly images: readonly PiImage[];
  /** Pi's queue for it while a run is in flight; none for an opening prompt. */
  readonly behavior: "steer" | "followUp" | undefined;
  /** The slot it fills (`PromptDelivery.slot`): a newer one of the same slot replaces it. */
  readonly slot?: string | undefined;
}

interface PiImage {
  readonly type: "image";
  readonly data: string;
  readonly mimeType: string;
}

/** What reading one session's file found (`readSession`). */
type SessionRead =
  | { readonly _tag: "read"; readonly file: PiSessionFile }
  | { readonly _tag: "missing" }
  | { readonly _tag: "gone"; readonly detail: string };

/** One `ask_user_question` dialog this driver holds for the operator. */
interface HeldPiQuestion {
  readonly question: HarnessQuestion;
  /** Pi's id for the dialog, which the answer is written back under. */
  readonly dialogId: string;
  /** The process that asked: an answer goes to it or nowhere. */
  readonly rpc: RpcProcess;
}

/** What the extension reads from the dialog's value (`piBitTools.extension.ts`). */
type QuestionReply =
  | {
      readonly outcome: "answered";
      readonly text: string;
      readonly answers: Readonly<Record<string, readonly string[]>>;
    }
  | { readonly outcome: "dismissed"; readonly text: string };

interface SessionRecord {
  readonly sessionId: string;
  readonly title: string;
  readonly directory: string;
  readonly multiTurn: boolean;
  readonly resumed: boolean;
  /** From `createSession`'s `systemPrompt`: `--append-system-prompt` at every start (slice F). */
  readonly systemPrompt: string | undefined;
  /** From `createSession`'s `skills`: one `--skill` each, at every start (thin briefing). */
  readonly skills: readonly InstalledSkill[];
  model: string;
  /** The thinking level chosen for {@link model}; `undefined` for Pi's default. */
  thinking: PiThinkingLevel | undefined;
  /** From `createSession`: whether the process is offered bit's question tool. */
  readonly operatorQuestions: boolean;
  /**
   * From `createSession`'s `permissions` (Pi's entry): what a confined session may run, or
   * `undefined` for a `full` one ({@link piConfinementArgs}, Follow-ups H).
   */
  readonly confinement: PiConfinement | undefined;
  /** The key bit's question dialogs carry in their title; see the header. */
  readonly questionKey: string;
  /** The questions this session's process is waiting on, by question id (its tool call). */
  readonly questions: Map<string, HeldPiQuestion>;
  /** The registration the process starts with: one credential, one session. */
  mcp:
    | { readonly name: string; readonly url: string; readonly token: string }
    | undefined;
  readonly narration: Queue.Queue<HarnessNarration, Cause.Done>;
  readonly narrator: PiNarrator;
  /** Replaced per turn of a multi-turn session, as on Claude Code. */
  idle: Deferred.Deferred<void, HarnessFailure>;
  readonly switching: Semaphore.Semaphore;
  /**
   * One permit, held by a delivery from its idle check to its last send (slice 2 review,
   * L5): two messages arriving within one `clear_queue` round trip after a Stop would
   * otherwise both take the held message and send it twice, or reach Pi out of order.
   */
  readonly delivering: Semaphore.Semaphore;
  rpc: RpcProcess | undefined;
  /** The opening prompt has been given; a second is refused. */
  started: boolean;
  /** The opening prompt's user message has not been seen yet. */
  openUnseen: boolean;
  closed: boolean;
  /** A run is in flight: from a prompt Pi started, or `agent_start`, to `agent_settled`. */
  busy: boolean;
  /** Prompt commands sent and not yet answered. */
  pendingPrompts: number;
  /** Messages Pi has queued and not yet taken, oldest first. */
  untaken: Delivery[];
  /**
   * bit's own messages a Stop withdrew ({@link Delivery.slot}; PC fix 2, R2-3): no longer
   * {@link untaken} — nothing gives them again — though Pi's queue may still hold their
   * words until it is next cleared ({@link queueStale}). Kept only so that one Pi had
   * already taken off its queue when the Stop came, and still writes into the stopped
   * turn, is joined to its own id and not to the operator's oldest message.
   */
  withdrawn: Delivery[];
  /**
   * Pi's queue holds a message this driver no longer counts ({@link withdrawn}): the next
   * message into the idle session takes the queue back first, as after any Stop that left
   * one held (`sendHeldFirst`).
   */
  queueStale: boolean;
  /**
   * A Stop landed on a run of this session and nothing but bit's own messages has come
   * since (PC fix 2, R2-3): a message with a slot is not taken in (`delivered: false`).
   * Cleared by the next message without a slot.
   */
  stopHoldsSlots: boolean;
  readonly deliveredIds: Set<string>;
  /** The words of each steer Pi took, with its ids, oldest first: the replay's join. */
  readonly taken: { readonly text: string; readonly ids: readonly string[] }[];
  outcome: TerminalOutcome | undefined;
  /** The session file, once found. */
  file: string | undefined;
}

export const piHarness = (
  options: PiHarnessOptions,
): Layer.Layer<AgentHarness, HarnessProcessError> =>
  Layer.effect(
    AgentHarness,
    Effect.gen(function* () {
      const binary = options.binary ?? "pi";
      // A process's callbacks run outside any Effect context: their logs go through the
      // loggers this harness was built under, the error reporter's among them
      // (`harnessFailure.ts`).
      const runDetached = yield* detachedRunner;
      const failureInstance: string =
        options.instanceId ?? defaultInstanceIdForDriver(PI_DRIVER);
      const controlTimeout = options.controlTimeout ?? DEFAULT_CONTROL_TIMEOUT;
      const startTimeout = options.startTimeout ?? DEFAULT_START_TIMEOUT;
      const interruptTimeout =
        options.interruptTimeout ?? DEFAULT_INTERRUPT_TIMEOUT;
      const endAbortBound = options.endAbortBound ?? END_ABORT_BOUND;
      const stopBounds = options.stopBounds ?? DEFAULT_STOP_BOUNDS;
      const extensionPath = options.extensionPath ?? defaultExtensionPath();
      const memoryMax = options.memoryMax;
      const scopes =
        options.containment?._tag === "available"
          ? options.containment.scopes
          : undefined;
      /** What the operator is told once, at startup and on the instance's row. */
      const notice =
        options.containment?._tag === "unavailable"
          ? `Pi sessions run without a cgroup of their own (${options.containment.reason}), so a job an agent leaves running in the background can outlive its session${memoryMax === undefined ? "" : `, and memoryMax ${memoryMax} is not applied`}.`
          : scopes !== undefined &&
              memoryMax !== undefined &&
              !scopes.memoryController
            ? `memoryMax ${memoryMax} is not enforced: the systemd user manager has no memory controller to give a session's scope.`
            : undefined;
      const environment = (): Record<string, string | undefined> =>
        piEnvironment(process.env, options.agentDir);

      /** Where Pi keeps this instance's sessions: `<agentDir>/sessions`. */
      const sessionsRoot = piSessionsRoot(
        options.agentDir ?? piAgentDir(environment()),
      );

      /**
       * A short-lived Pi of this server's — the catalogue read, the "Pi's default" probe —
       * in a scope of its own where sessions get one, under the instance's `memoryMax`
       * (follow-ups A review, L5): it loads Pi as a session does, and nothing of Pi's runs
       * outside a scope while scopes are available. `pi --version` is not: it prints and
       * exits, and starts nothing.
       */
      const probeScope =
        (purpose: string) =>
        (command: Command): Command =>
          scopes === undefined
            ? command
            : scopedCommand(scopeUnitFor(scopes, purpose), {
                description: `bit Pi ${purpose}`,
                memoryMax,
                watchedPid: process.pid,
                file: command.file,
                args: command.args,
              });

      const version = yield* piVersion(binary, environment());
      const probe = yield* probePi(
        binary,
        environment(),
        "30 seconds",
        undefined,
        probeScope("catalogue-probe"),
      );
      /**
       * Pi's catalogue as it last answered (fup, item 1: asked again whenever bit needs the
       * list, by {@link askModels}); empty while it could not be asked.
       */
      let listed = new Map(probe.models.map((model) => [model.id, model]));
      /**
       * What Pi said of its models when it last **answered** (fuq, R1-L3): never emptied by
       * an ask that fails. A session already running reads this — its model's window, whether
       * it takes images, whether it has levels to resume at — because a later ask that
       * failed says nothing new about the model it runs: a running session's window going
       * to "unknown" while Pi is merely slow to list was the bug. The picker and the
       * settings read {@link listed}, so a failed ask still offers no list.
       */
      let answered = listed;
      /** Whether the last ask was answered: an unread catalogue offers no list. */
      let read = true;
      const view = (
        id: string,
        label: string | undefined,
      ): HarnessModelView => {
        const known = listed.get(id);
        const name = label ?? known?.name;
        const window = known?.contextWindow;
        const compaction =
          window === undefined ? undefined : piCompactionAt(window);
        const thinking = piThinkingDescriptor(known?.levels ?? []);
        return {
          id,
          ...(name === undefined || name === "" ? {} : { label: name }),
          ...(thinking === undefined ? {} : { optionDescriptors: [thinking] }),
          ...(window === undefined ? {} : { contextLimit: window }),
          ...(compaction === undefined ? {} : { compactionAt: compaction }),
        };
      };
      const catalogueOf = (): readonly HarnessModelView[] =>
        options.models === undefined
          ? [...listed.keys()].map((id) => view(id, undefined))
          : options.models.map((model) => view(model.id, model.label));
      const catalogue = catalogueOf();
      const unlisted = (options.models ?? []).filter(
        (model) => !listed.has(model.id),
      );
      if (unlisted.length > 0) {
        yield* Effect.logWarning(
          "a Pi instance names models Pi does not list for its credentials; they are offered, and Pi will refuse them if it cannot run them",
          {
            instanceId: options.instanceId,
            models: unlisted.map((model) => model.id).join(", "),
          },
        );
      }
      const defaultModel =
        options.defaultModel ??
        options.models?.[0]?.id ??
        (probe.defaultModel !== undefined && listed.has(probe.defaultModel)
          ? probe.defaultModel
          : undefined) ??
        catalogue[0]?.id;
      if (defaultModel === undefined) {
        return yield* Effect.fail(
          probeFailure(
            "Pi lists no model it holds credentials for: log into a provider (`pi`, then `/login`) or add one to the agent folder's models.json",
          ),
        );
      }
      /**
       * Asks Pi for its catalogue again (fup, item 1), as the startup read did: asks that
       * arrive together share one probe, and an answer is reused for
       * {@link PI_MODELS_REUSE}. A failed ask leaves the catalogue unread, never the last
       * answer standing in for it.
       */
      const unlistedWarning = modelListingWarning(failureInstance);
      const askModels: Effect.Effect<void> = Effect.asVoid(
        yield* Effect.cachedWithTTL(
          probePi(
            binary,
            environment(),
            "30 seconds",
            undefined,
            probeScope("catalogue-probe"),
          ).pipe(
            Effect.match({
              onSuccess: (answer) => {
                listed = new Map(
                  answer.models.map((model) => [model.id, model]),
                );
                answered = listed;
                read = true;
              },
              onFailure: (failure) => {
                listed = new Map();
                read = false;
                return failure;
              },
            }),
            // Said once per run of failures, and reported as the harness's (er fix 1, L1).
            Effect.flatMap((failure) =>
              failure === undefined
                ? unlistedWarning.listed
                : unlistedWarning.failed(
                    "Pi did not list its models; no models or thinking levels are offered until it does",
                    {
                      instanceId: options.instanceId,
                      detail: failure.detail,
                      cause: new HarnessFailed({
                        kind: "models_unlisted",
                        message: failure.detail,
                      }),
                    },
                  ),
            ),
          ),
          options.modelListReuse ?? PI_MODELS_REUSE,
        ),
      );
      /** A session's model's window, as Pi last answered (R1-L3: kept through a failed ask). */
      const windowOf = (model: string): number | undefined =>
        answered.get(model)?.contextWindow;
      /**
       * The levels `model` offers, as Pi's catalogue last said: empty while it is unread,
       * for a choice being made now (a switch).
       */
      const levelsOf = (model: string): readonly PiThinkingLevel[] =>
        listed.get(model)?.levels ?? [];
      /** {@link levelsOf} for a session already running: as Pi last answered (R1-L3). */
      const runningLevelsOf = (model: string): readonly PiThinkingLevel[] =>
        answered.get(model)?.levels ?? [];

      const instance: HarnessInstance = {
        instanceId: options.instanceId ?? defaultInstanceIdForDriver(PI_DRIVER),
        driver: PI_DRIVER,
        displayName: options.displayName ?? "Pi",
        version,
        installed: true,
        // Pi lists only the providers it holds credentials for, so a model it lists is one
        // it believes it can run; whether the provider accepts the key is a prompt away.
        auth: "unknown",
        defaultModel,
        // The default first and never twice. Unread: the operator's catalogue, or the
        // default alone, with nothing known of either (no invented list).
        get models(): readonly HarnessModelView[] {
          const current = catalogueOf();
          if (!read)
            return options.models === undefined
              ? [view(defaultModel, undefined)]
              : current;
          return [
            current.find((model) => model.id === defaultModel) ??
              view(defaultModel, undefined),
            ...current.filter((model) => model.id !== defaultModel),
          ];
        },
        get notice(): string | undefined {
          const unread = read
            ? undefined
            : "Pi could not be asked which models it offers or which thinking levels they take, so none are offered; a stored choice runs as stored.";
          return unread === undefined
            ? notice
            : notice === undefined
              ? unread
              : `${unread} ${notice}`;
        },
        get catalogueRead(): boolean {
          return read;
        },
        thinkingOption: PI_THINKING_OPTION,
        refreshModels: askModels,
      };

      const sessions = new Map<string, SessionRecord>();
      /**
       * The process exits seen mid-turn, by session id: drawn in the session's replay where
       * they happened. Outlives the record, so a resumed session still shows its earlier
       * death; memory only, so a restarted server shows none. One entry per death.
       */
      const exits = new Map<string, readonly ProcessExit[]>();
      const handedOut = new WeakMap<SessionRef, SessionRecord>();
      const records = new Set<SessionRecord>();

      /**
       * The session's file where Pi keeps it, found by id as Pi finds it; in the folder of
       * the directory it runs in first, when this process holds it. `undefined`: Pi holds
       * no such session — never written, or deleted in Pi or by hand.
       */
      const findFile = (sessionId: string): string | undefined =>
        findPiSessionFile(
          sessionsRoot,
          sessionId,
          sessions.get(sessionId)?.directory,
        );

      /**
       * Whether a missing file is one Pi has not written yet — a session this process
       * created and still runs — rather than one Pi no longer has.
       */
      const notWrittenYet = (record: SessionRecord | undefined): boolean =>
        record !== undefined && !record.resumed && !record.closed;

      /** The sentence for a session whose file Pi no longer has. */
      const goneSentence = (sessionId: string): string =>
        `Pi no longer has session ${sessionId}: its file is not in ${sessionsRoot}, so it was deleted in Pi (its session picker, Ctrl+D) or by hand, or never written`;

      /** The sentence for a session whose file was deleted while a Pi process ran it. */
      const headerlessSentence = (sessionId: string, path: string): string =>
        `Pi no longer has session ${sessionId}: its file was deleted while a Pi process was running it, and that process wrote what came after into a new file at ${path} without the session's header, which Pi cannot open as a session either`;

      /**
       * Reads and parses one session's file. `missing`: there is none. `gone`: there is a
       * file under its name but no session in it (`PiSessionFileState`'s `headerless`), which
       * is as gone as a deleted one and said so — never an unreadable session (follow-ups A
       * review, L3), and never "not written yet" either.
       */
      const readSession = (
        operation: string,
        sessionId: string,
      ): Effect.Effect<SessionRead, HarnessFailure> =>
        Effect.suspend((): Effect.Effect<SessionRead, HarnessFailure> => {
          const record = sessions.get(sessionId);
          // The remembered path only while it is still there, and still the session's: the
          // operator may delete the file in Pi between two reads, and a process still
          // running the session then writes a headerless one in its place.
          const remembered =
            record?.file !== undefined && existsSync(record.file)
              ? record.file
              : undefined;
          const state =
            remembered === undefined
              ? locatePiSessionFile(sessionsRoot, sessionId, record?.directory)
              : isPiSessionFileOf(remembered, sessionId)
                ? ({ _tag: "found", path: remembered } as const)
                : ({ _tag: "headerless", path: remembered } as const);
          if (record !== undefined) {
            record.file = state?._tag === "found" ? state.path : undefined;
          }
          if (state === undefined) {
            return Effect.succeed({ _tag: "missing" } satisfies SessionRead);
          }
          if (state._tag === "headerless") {
            return Effect.succeed({
              _tag: "gone",
              detail: headerlessSentence(sessionId, state.path),
            } satisfies SessionRead);
          }
          const path = state.path;
          let text: string;
          try {
            text = readFileSync(path, "utf8");
          } catch (cause) {
            return Effect.fail(
              transport(operation, `could not read ${path}: ${String(cause)}`),
            );
          }
          const parsed = parsePiSession(text, path);
          return parsed instanceof PiTranscriptError
            ? Effect.fail(
                new HarnessDecodeError({
                  operation,
                  status: undefined,
                  detail: parsed.detail,
                  cause: parsed,
                }),
              )
            : Effect.succeed({
                _tag: "read",
                file: parsed,
              } satisfies SessionRead);
        });

      const offer = (
        record: SessionRecord,
        entries: readonly HarnessNarration[],
      ) => {
        for (const entry of entries) {
          Queue.offerUnsafe(record.narration, entry);
          // An error Pi said — a provider refusal, retries spent — is a harness failure for
          // the error reporter.
          const failed = failedTurnLog(
            failureInstance,
            record.sessionId,
            entry,
          );
          if (failed !== undefined)
            void runDetached(failed).catch(() => undefined);
        }
      };

      /** The idle deferred, made fresh when the last one is done: a new turn begins. */
      const turnBegins = (record: SessionRecord) => {
        if (Deferred.isDoneUnsafe(record.idle))
          record.idle = Deferred.makeUnsafe<void, HarnessFailure>();
      };

      /** Answers `waitForIdle` once nothing is running and nothing is on its way in. */
      const settleIfIdle = (record: SessionRecord) => {
        if (record.busy || record.pendingPrompts > 0) return;
        Deferred.doneUnsafe(record.idle, Effect.void);
        if (!record.multiTurn && !record.closed) {
          void runDetached(endRecord(record)).catch(() => undefined);
        }
      };

      /**
       * Takes the first queued message whose words are `text`, or the oldest. One a Stop
       * withdrew that Pi had already taken off its queue is still its own (R2-3): it is
       * looked for before the oldest stands in for it.
       */
      const take = (
        record: SessionRecord,
        text: string,
      ): Delivery | undefined => {
        const index = record.untaken.findIndex((each) => each.text === text);
        if (index < 0) {
          const gone = record.withdrawn.findIndex((each) => each.text === text);
          if (gone >= 0) return record.withdrawn.splice(gone, 1)[0];
        }
        const at = index >= 0 ? index : record.untaken.length > 0 ? 0 : -1;
        if (at < 0) return undefined;
        const [delivery] = record.untaken.splice(at, 1);
        return delivery;
      };

      /** One record from the process: a response, an extension dialog, or an event. */
      const onRecord = (
        record: SessionRecord,
        rpc: RpcProcess,
        value: Record<string, unknown>,
      ) => {
        if (value.type === "response") {
          const id = typeof value.id === "string" ? value.id : undefined;
          const resolve = id === undefined ? undefined : rpc.pending.get(id);
          if (id !== undefined && resolve !== undefined) {
            rpc.pending.delete(id);
            resolve({
              success: value.success === true,
              data: value.data,
              ...(typeof value.error === "string"
                ? { error: value.error }
                : {}),
            });
          }
          return;
        }
        if (value.type === "extension_ui_request") {
          const method = value.method;
          if (typeof value.id !== "string") return;
          if (
            method === "input" &&
            record.operatorQuestions &&
            value.title === `${PI_QUESTION_DIALOG}${record.questionKey}`
          ) {
            holdQuestion(record, rpc, value.id, value.placeholder);
            return;
          }
          // A dialog an extension of the operator's opened: nobody is at a terminal to
          // answer it, and Pi waits for an answer, so it is cancelled at once. Fire-and-
          // forget requests (`notify`, `setStatus`, …) need nothing.
          if (
            method === "select" ||
            method === "confirm" ||
            method === "input" ||
            method === "editor"
          ) {
            dialogResponse(rpc, value.id, { cancelled: true });
          }
          return;
        }
        if (typeof value.type !== "string") return;
        const event = value as PiEvent;
        if (event.type === "agent_start") {
          record.busy = true;
          turnBegins(record);
        }
        const narrated = record.narrator.narrate(event);
        for (const entry of narrated) {
          if (entry.outcome !== undefined) record.outcome = entry.outcome;
        }
        offer(record, narrated);
        // A question call that ended without bit's answer — a Stop aborted it, or Pi's own
        // timeout resolved its dialog — is waiting on nobody any more.
        if (
          event.type === "tool_execution_end" &&
          typeof event.toolCallId === "string"
        ) {
          settleQuestion(record, event.toolCallId, "withdrawn");
        }
        if (event.type === "agent_settled") {
          withdrawQuestions(record);
          record.busy = false;
          settleIfIdle(record);
        }
      };

      /** Writes one answer to an extension dialog; `false` when it could not be written. */
      const dialogResponse = (
        rpc: RpcProcess,
        id: string,
        body: { readonly cancelled: true } | { readonly value: string },
      ): boolean => {
        if (rpc.exited) return false;
        try {
          rpc.child.stdin?.write(
            `${JSON.stringify({ type: "extension_ui_response", id, ...body })}\n`,
          );
          return true;
        } catch {
          // The process is going; nothing waits on this answer any more.
          return false;
        }
      };

      /**
       * Takes one of bit's question dialogs: its set read as the dock's fields, held, and
       * narrated. A set with no question in it is answered at once, so the tool says so.
       */
      const holdQuestion = (
        record: SessionRecord,
        rpc: RpcProcess,
        dialogId: string,
        placeholder: unknown,
      ) => {
        const payload = ((): unknown => {
          try {
            return typeof placeholder === "string"
              ? (JSON.parse(placeholder) as unknown)
              : undefined;
          } catch {
            return undefined;
          }
        })();
        const fields = questionFieldsOfInput("pi", payload);
        const callId =
          typeof payload === "object" &&
          payload !== null &&
          typeof (payload as { callId?: unknown }).callId === "string"
            ? (payload as { callId: string }).callId
            : undefined;
        if (fields === undefined || record.closed) {
          dialogResponse(rpc, dialogId, {
            value: JSON.stringify({
              outcome: "dismissed",
              text: record.closed
                ? "The session is ending, so the questions were not put to the operator."
                : "None of the questions had any text, so nothing was asked. Each needs a `question`.",
            } satisfies QuestionReply),
          });
          return;
        }
        const questionId = callId ?? dialogId;
        // A second dialog for a call already held (an extension of the operator's that
        // knows the key can open one): cancelled, so the first stays the one the operator
        // answers and its dialog is not orphaned under a replaced entry.
        if (record.questions.has(questionId)) {
          dialogResponse(rpc, dialogId, { cancelled: true });
          return;
        }
        const question: HarnessQuestion = {
          questionId,
          fields,
          askedAt: Date.now(),
          callId,
        };
        record.questions.set(questionId, { question, dialogId, rpc });
        offer(record, [
          {
            type: "question",
            sequence: undefined,
            at: question.askedAt ?? Date.now(),
            outcome: undefined,
            detail: { _tag: "question", question },
          },
        ]);
      };

      /** Lets go of one held question, once, and says how it stopped waiting. */
      const settleQuestion = (
        record: SessionRecord,
        questionId: string,
        settled: "answered" | "dismissed" | "withdrawn",
      ): HeldPiQuestion | undefined => {
        const held = record.questions.get(questionId);
        if (held === undefined) return undefined;
        record.questions.delete(questionId);
        offer(record, [
          {
            type: "question",
            sequence: undefined,
            at: Date.now(),
            outcome: undefined,
            detail: { _tag: "questionSettled", questionId, settled },
          },
        ]);
        return held;
      };

      /** Withdraws every question a session still holds: its run or its process is over. */
      const withdrawQuestions = (record: SessionRecord) => {
        for (const questionId of [...record.questions.keys()])
          settleQuestion(record, questionId, "withdrawn");
      };

      /** The narrator's hooks for one record: the steer join, and the model windows. */
      const narratorFor = (record: () => SessionRecord) =>
        new PiNarrator(crypto.randomUUID().slice(0, 8), {
          taken: (text) => {
            const self = record();
            if (self.openUnseen) {
              self.openUnseen = false;
              return undefined;
            }
            const delivery = take(self, text);
            if (delivery?.messageId === undefined) return undefined;
            self.taken.push({ text, ids: [delivery.messageId] });
            return [delivery.messageId];
          },
          window: windowOf,
          // A prompt command Pi has not answered: it answers one that starts a run only
          // after the run is prepared, compaction included (PC fix 1, PC-1).
          promptInFlight: () => record().pendingPrompts > 0,
        });

      /** The process went away without this harness ending it: the turn is uncertain. */
      const died = (
        record: SessionRecord,
        rpc: RpcProcess,
        code: number | null,
        signal: string | null,
        outOfMemory: boolean,
      ) => {
        for (const [, resolve] of rpc.pending)
          resolve({ success: false, error: "the Pi process exited" });
        rpc.pending.clear();
        if (record.rpc === rpc && !record.closed) {
          const running = record.busy || record.pendingPrompts > 0;
          record.closed = true;
          record.busy = false;
          const exited = outOfMemory
            ? "a Pi session's scope was killed for memory"
            : "a Pi process exited on its own";
          void runDetached(
            Effect.logError(exited, {
              sessionId: record.sessionId,
              code,
              signal,
              running,
              unit: rpc.scope?.unit,
              memoryMax,
              stderr: rpc.stderrTail,
              cause: new HarnessFailed({
                kind: "process_exited",
                message: `${exited} (${signal ?? `code ${String(code)}`})`,
                sessionId: record.sessionId,
              }),
            }).pipe(asHarnessFailure(failureInstance)),
          ).catch(() => undefined);
          const lost =
            record.untaken.length === 0
              ? ""
              : ` ${record.untaken.length === 1 ? "A message" : `${String(record.untaken.length)} messages`} sent while it ran had not been read yet, and went with it.`;
          // Said even between turns when it was memory: the session ended for a reason the
          // operator can act on, and nothing else would tell them (a crash between turns is
          // only noticed by the next message, which resumes the session).
          if (running || outOfMemory) {
            const when = running ? " while a turn was in flight" : "";
            const what = outOfMemory
              ? `was stopped${when}: ${
                  memoryMax === undefined
                    ? "the machine ran out of memory and the kernel killed a process of this session"
                    : `the session ran out of its memory limit (${memoryMax})`
                }, and everything it had started was stopped with it.`
              : `exited (${signal ?? `code ${String(code)}`})${when}.`;
            const exit: ProcessExit = {
              at: Date.now(),
              duringTurn: running,
              // A plain death mid-turn is said in the words every harness uses
              // (`processExitMessage`); a memory stop has its own reason to give.
              message:
                running && !outOfMemory
                  ? processExitMessage({
                      process: "The Pi process",
                      how: signal ?? `code ${String(code)}`,
                      untaken: record.untaken.length,
                    })
                  : running
                    ? `The Pi process running this session ${what} What it finished is kept; how the turn would have ended is not known.${lost}`
                    : `The Pi process running this session ${what} What it finished is kept, and the next message carries the conversation on.`,
            };
            // Kept for the replay (slice 3 fix, L2): Pi's file says nothing of a death, and
            // a thread read again after it would lose the only line saying why the turn
            // stopped.
            exits.set(record.sessionId, [
              ...(exits.get(record.sessionId) ?? []),
              exit,
            ]);
            offer(record, [exitNarration(exit)]);
          }
          withdrawQuestions(record);
          Deferred.doneUnsafe(
            record.idle,
            running
              ? Effect.fail(
                  transport(
                    "pi.process",
                    outOfMemory
                      ? `the Pi session ran out of ${memoryMax === undefined ? "memory" : `its memory limit (${memoryMax})`} mid-turn and was stopped; the turn's outcome is not known`
                      : `the Pi process exited (${signal ?? `code ${String(code)}`}) mid-turn; the turn's outcome is not known`,
                    // What was queued in it is gone with it (`SESSION_PROCESS_GONE_TAG`).
                    { tag: SESSION_PROCESS_GONE_TAG },
                  ),
                )
              : Effect.void,
          );
          Queue.endUnsafe(record.narration);
        }
      };

      /**
       * The level a **resume** at "Pi's default" starts at (follow-ups A review, M1): what Pi
       * starts the model at here when told nothing, asked of Pi (`defaultLevel`). Pi takes
       * no `--thinking` on a resume as "keep the file's last level", so a session left at
       * `low` and switched to the default while no process held it — the switch only
       * recorded — would resume at `low` under a chip saying "Pi's default". A new session
       * needs nothing: Pi starts it at its default. `undefined` for a model with no levels,
       * and where Pi would not say (logged): the resume then keeps the file's level, as
       * before, rather than failing over a setting.
       */
      const resumedAtDefault = (
        record: SessionRecord,
      ): Effect.Effect<PiThinkingLevel | undefined> =>
        !record.resumed || runningLevelsOf(record.model).length === 0
          ? Effect.succeed(undefined)
          : defaultLevel(record.model, record.directory).pipe(
              Effect.catch((failure) =>
                Effect.as(
                  Effect.logWarning(
                    "Pi would not say which thinking level is its default; the session resumes at the level its file last recorded",
                    { sessionId: record.sessionId, detail: failure.detail },
                  ),
                  undefined,
                ),
              ),
            );

      /** Starts the session's process and gives it its opening prompt. */
      const launch = (
        record: SessionRecord,
        delivery: Delivery,
      ): Effect.Effect<void, HarnessFailure> =>
        Effect.gen(function* () {
          // Pi's own folder for the directory, made as Pi makes it for its default.
          const folder = piSessionFolder(sessionsRoot, record.directory);
          if (record.resumed && findFile(record.sessionId) === undefined) {
            /*
             * Deleted since the resume was decided (Pi's picker, or by hand). Pi would take
             * `--session-id` for a new, empty session under the old id and the agent would
             * answer without its history, so the resume is refused instead.
             */
            return yield* Effect.fail(
              notFound(
                "pi.spawn",
                `${goneSentence(record.sessionId)}; there is no conversation to carry on`,
              ),
            );
          }
          try {
            mkdirSync(folder, { recursive: true });
          } catch (cause) {
            return yield* Effect.fail(
              transport(
                "pi.spawn",
                `could not create Pi's session folder ${folder}: ${String(cause)}`,
              ),
            );
          }
          const thinking = record.thinking ?? (yield* resumedAtDefault(record));
          const args = [
            "--mode",
            "rpc",
            "--session-dir",
            folder,
            "--session-id",
            record.sessionId,
            "--model",
            record.model,
            // A resume too: Pi applies the flag over the level the file recorded (measured).
            ...(thinking === undefined ? [] : ["--thinking", thinking]),
            // A resume keeps the name it was given; naming it again appends another
            // `session_info` entry (measured).
            ...(record.resumed ? [] : ["--name", record.title]),
            // The persona, bit's role protocol and the task pointer (slice F). Pi does not
            // keep it in the session file, so a resume is given it again.
            ...(record.systemPrompt === undefined
              ? []
              : ["--append-system-prompt", record.systemPrompt]),
            // bit's skills for the role (thin briefing D6), beside the operator's own; Pi
            // does not keep them in the session file, so a resume is given them again.
            ...record.skills.flatMap((skill) => ["--skill", skill.skillDir]),
            // A confined role's tools (Follow-ups H): on a resume too, from this call's role.
            ...piConfinementArgs(record.confinement, record.operatorQuestions),
            "-e",
            extensionPath,
          ];
          const mcp = record.mcp;
          // In a scope of its own when the user manager can give one: `systemd-run`
          // execs Pi in place, so the pid, the pipes and fd 3 below are Pi's own.
          const unit =
            scopes === undefined
              ? undefined
              : scopeUnitFor(scopes, record.sessionId);
          const launched =
            unit === undefined
              ? { file: binary, args }
              : scopedCommand(unit, {
                  description: `bit Pi session ${record.sessionId}`,
                  memoryMax,
                  // Ended with the server too, not only when Pi exits (bug-forge B fix 2).
                  watchedPid: process.pid,
                  file: binary,
                  args,
                });
          let child: ChildProcess;
          try {
            child = spawn(launched.file, launched.args, {
              cwd: record.directory,
              env: {
                ...environment(),
                ...(mcp === undefined
                  ? {}
                  : {
                      BIT_MCP_URL: mcp.url,
                      BIT_MCP_TOKEN_FD: String(TOKEN_FD),
                    }),
                ...(record.operatorQuestions
                  ? { BIT_QUESTION_KEY: record.questionKey }
                  : {}),
                // What the extension holds a confined session to, on every call.
                ...(record.confinement === undefined
                  ? {}
                  : { BIT_PI_CONFINE: JSON.stringify(record.confinement) }),
              },
              stdio:
                mcp === undefined
                  ? ["pipe", "pipe", "pipe"]
                  : ["pipe", "pipe", "pipe", "pipe"],
              detached: true,
            });
          } catch (cause) {
            return yield* Effect.fail(
              transport(
                "pi.spawn",
                `could not start ${binary}: ${String(cause)}`,
              ),
            );
          }
          // The credential, written once and closed: the extension drains it at load.
          if (mcp !== undefined) {
            const pipe = child.stdio[TOKEN_FD] as NodeJS.WritableStream | null;
            pipe?.end(`${mcp.token}\n`);
          }
          const pid = child.pid;
          const ownsGroup = pid !== undefined && leadsOwnGroup(pid);
          const scope =
            unit === undefined || scopes === undefined || pid === undefined
              ? undefined
              : scopeHandle(scopes, unit);
          const rpc: RpcProcess = {
            child,
            scope,
            // The scope holds everything Pi starts; the tracker is the fallback without it.
            tree:
              scope ??
              (pid === undefined
                ? undefined
                : trackProcessTree(pid, ownsGroup)),
            record:
              pid === undefined || options.recordDirectory === undefined
                ? undefined
                : recordOwnedProcess(options.recordDirectory, {
                    pid,
                    command: `${binary} ${args.join(" ")}`,
                  }),
            pending: new Map(),
            next: 0,
            exited: false,
            stderrTail: "",
            stopping: undefined,
          };
          record.rpc = rpc;
          const watch = setInterval(
            () => rpc.tree?.refresh(),
            TREE_REFRESH_MILLIS,
          );
          watch.unref();
          child.stdout?.on(
            "data",
            lineReader((value) => onRecord(record, rpc, value)),
          );
          child.stderr?.setEncoding("utf8");
          child.stderr?.on("data", (data: string) => {
            rpc.stderrTail = (rpc.stderrTail + data).slice(-STDERR_TAIL);
          });
          child.stdin?.on("error", () => undefined);
          child.once("error", (cause) => {
            rpc.stderrTail = `${rpc.stderrTail}\n${cause.message}`.slice(
              -STDERR_TAIL,
            );
          });
          child.once("exit", (code, signal) => {
            clearInterval(watch);
            rpc.exited = true;
            rpc.tree?.adoptOrphanedGroup();
            if (rpc.stopping === undefined) {
              void runDetached(
                Effect.gen(function* () {
                  // Asked before the scope is stopped: its own count says whether the
                  // kernel killed anything in it for memory.
                  const outOfMemory =
                    rpc.scope === undefined
                      ? false
                      : yield* rpc.scope.outOfMemory;
                  died(record, rpc, code, signal, outOfMemory);
                  // Whatever it left running — in its scope, or in its group — goes too.
                  yield* stopRpc(rpc);
                }),
              ).catch(() => undefined);
            }
          });
          if (pid !== undefined && !ownsGroup && scope === undefined) {
            yield* Effect.logWarning(
              "could not verify a Pi process leads its own process group; ending its session stops Pi only, not the shells it started",
              { sessionId: record.sessionId, pid },
            );
          }
          const sent = yield* Effect.result(
            sendPrompt(record, delivery, startTimeout),
          );
          if (sent._tag === "Failure") {
            yield* endRecord(record);
            return yield* Effect.fail(
              transport(
                "pi.prompt",
                `${sent.failure.detail}${rpc.stderrTail.trim() === "" ? "" : `; Pi's stderr ended: ${rpc.stderrTail.trim()}`}`,
              ),
            );
          }
        });

      /**
       * One `prompt` command, counted while it is unanswered. The opening prompt is not in
       * `untaken`: it has no id to join.
       */
      const sendPrompt = (
        record: SessionRecord,
        delivery: Delivery,
        timeout: Duration.Input,
        asFollowUp = false,
      ): Effect.Effect<void, HarnessTransportError> =>
        Effect.gen(function* () {
          const rpc = record.rpc;
          if (rpc === undefined) {
            return yield* Effect.fail(
              transport("pi.prompt", "the session has no Pi process"),
            );
          }
          if (delivery.messageId !== undefined) record.untaken.push(delivery);
          record.pendingPrompts += 1;
          const answered = yield* Effect.result(
            command(
              rpc,
              asFollowUp
                ? {
                    type: "follow_up",
                    message: delivery.text,
                    ...(delivery.images.length === 0
                      ? {}
                      : { images: delivery.images }),
                  }
                : {
                    type: "prompt",
                    message: delivery.text,
                    ...(delivery.behavior === undefined
                      ? {}
                      : { streamingBehavior: delivery.behavior }),
                    ...(delivery.images.length === 0
                      ? {}
                      : { images: delivery.images }),
                  },
              timeout,
            ),
          );
          record.pendingPrompts -= 1;
          const forget = () => {
            const at = record.untaken.indexOf(delivery);
            if (at >= 0) record.untaken.splice(at, 1);
          };
          if (answered._tag === "Failure") {
            forget();
            settleIfIdle(record);
            return yield* Effect.fail(answered.failure);
          }
          const response = answered.success;
          if (!response.success) {
            forget();
            settleIfIdle(record);
            return yield* Effect.fail(
              transport(
                "pi.prompt",
                `Pi refused the message: ${response.error ?? "no reason given"}`,
              ),
            );
          }
          const disposition = (
            response.data as { disposition?: unknown } | undefined
          )?.disposition;
          if (disposition === "started") record.busy = true;
          if (disposition === "handled") forget();
          settleIfIdle(record);
        });

      /**
       * A message into a session Pi is holding queued messages for after a Stop: the held
       * ones first, then this one, as the Stop notice says (`turnStop.ts`). Pi would run the
       * new prompt first and the held follow-ups after it (measured), so the queue is taken
       * back (`clear_queue`) and given again in the order bit's records keep it — this
       * driver's own copies, images included, which `clear_queue`'s texts are not.
       */
      const sendHeldFirst = (
        record: SessionRecord,
        delivery: Delivery,
      ): Effect.Effect<void, HarnessTransportError> =>
        Effect.gen(function* () {
          const rpc = record.rpc;
          if (rpc === undefined) {
            return yield* Effect.fail(
              transport("pi.prompt", "the session has no Pi process"),
            );
          }
          yield* Effect.flatMap(
            command(rpc, { type: "clear_queue" }, controlTimeout),
            (response) => succeeded("pi.clear_queue", response),
          );
          // Pi's queue is empty: what a Stop withdrew is gone from it too (R2-3).
          record.queueStale = false;
          record.withdrawn = [];
          // A held message this one replaces (its slot) is not given again.
          const held = record.untaken
            .splice(0)
            .filter(
              (each) =>
                delivery.slot === undefined || each.slot !== delivery.slot,
            );
          const [first, ...rest] = [...held, delivery];
          if (first === undefined) return;
          yield* sendPrompt(record, first, controlTimeout);
          for (const each of rest)
            yield* sendPrompt(record, each, controlTimeout, true);
        });

      /**
       * A message into a running session in place of the queued ones of its slot (PC fix 1,
       * PC-2; `PromptDelivery.slot`). Pi takes one steer per step boundary, so bit's own
       * messages would otherwise wait behind each other; and Pi can only take its whole
       * queue back, not one message. So: `clear_queue`, then everything Pi was still
       * holding is given again in its order — this driver's own copies, as
       * {@link sendHeldFirst} gives them — with the new message where the first replaced
       * one stood.
       *
       * Only what `clear_queue` **returned** is given again; a message this driver still
       * counts untaken that is not in that answer is on its way as it was, and giving it
       * again would deliver it twice.
       *
       * What that answer holds, read from Pi 1.6.1's source and measured (PC fix 2):
       * `clear_queue` returns Pi's own list of queued texts, and a text leaves that list
       * only when Pi **writes** the message (`message_start`) — the same event this driver
       * narrates it taken on. So the two agree except for an event still on its way here.
       * Two consequences. A prompt Pi is taking in through a compaction of its own is never
       * in the window either: this driver sends one message at a time (`delivering`), so
       * that prompt has been answered, and its message written, before anything else goes
       * in. And a steer Pi has taken off its queue *for the step it is preparing*, with a
       * compaction in flight before it is written, **is still in the answer** — a
       * replacement made in that window would give it again and Pi would write it twice
       * (measured). bit's own messages do not come in that window: each follows a
       * compaction's end, by which time Pi has written the steer it held.
       */
      const sendInPlaceOf = (
        record: SessionRecord,
        delivery: Delivery,
      ): Effect.Effect<void, HarnessTransportError> =>
        Effect.gen(function* () {
          const rpc = record.rpc;
          if (rpc === undefined) {
            return yield* Effect.fail(
              transport("pi.prompt", "the session has no Pi process"),
            );
          }
          const cleared = yield* command(
            rpc,
            { type: "clear_queue" },
            controlTimeout,
          );
          yield* succeeded("pi.clear_queue", cleared);
          const texts = (value: unknown): readonly string[] =>
            Array.isArray(value)
              ? value.filter((each): each is string => typeof each === "string")
              : [];
          const data = cleared.data as
            { steering?: unknown; followUp?: unknown } | undefined;
          // Each returned text joined to this driver's own copy, oldest first.
          const back: Delivery[] = [];
          const giveBack = (
            text: string,
            behavior: "steer" | "followUp",
          ): void => {
            const at = record.untaken.findIndex((each) => each.text === text);
            const [own] = at < 0 ? [] : record.untaken.splice(at, 1);
            // One this driver did not queue (an extension's): given back as it was.
            back.push(
              own ?? { messageId: undefined, text, images: [], behavior },
            );
          };
          for (const text of texts(data?.steering)) giveBack(text, "steer");
          for (const text of texts(data?.followUp)) giveBack(text, "followUp");
          const replaced = (each: Delivery) =>
            each.messageId !== undefined && each.slot === delivery.slot;
          const first = back.findIndex(replaced);
          const order =
            first < 0
              ? [...back, delivery]
              : [
                  ...back.slice(0, first),
                  delivery,
                  ...back.slice(first).filter((each) => !replaced(each)),
                ];
          const dropped = back.filter(replaced);
          yield* Effect.logInfo(
            dropped.length === 0
              ? "a message with a slot found nothing of its slot left in Pi's queue; it is queued behind what Pi holds"
              : "a queued message was replaced by a newer one of its slot",
            {
              sessionId: record.sessionId,
              slot: delivery.slot,
              messageId: delivery.messageId,
              replaced: dropped.map((each) => each.messageId),
              givenBack: back.length - dropped.length,
            },
          );
          let failed: HarnessTransportError | undefined;
          for (const each of order) {
            const sent = yield* Effect.result(
              sendPrompt(record, each, controlTimeout),
            );
            if (sent._tag === "Success") continue;
            if (each === delivery) failed = sent.failure;
            else
              yield* Effect.logWarning(
                "a message taken back from Pi's queue could not be given again; it was not delivered",
                {
                  sessionId: record.sessionId,
                  messageId: each.messageId,
                  detail: sent.failure.detail,
                },
              );
          }
          if (failed !== undefined) return yield* Effect.fail(failed);
        });

      /** Stops a process and everything it started, once at a time, bounded. */
      const stopRpc = (rpc: RpcProcess): Effect.Effect<void> =>
        Effect.suspend(() => {
          const running = rpc.stopping;
          if (running !== undefined) return Deferred.await(running);
          const stopping = Deferred.makeUnsafe<void>();
          rpc.stopping = stopping;
          return Effect.gen(function* () {
            try {
              rpc.child.stdin?.end();
            } catch {
              // Already closed.
            }
            const outcome = yield* stopOwnedChild(
              {
                pid: rpc.child.pid,
                tree: rpc.tree,
                exited: () =>
                  rpc.child.exitCode !== null || rpc.child.signalCode !== null,
                kill: (signal) => {
                  rpc.child.kill(signal);
                },
              },
              stopBounds,
            );
            if (outcome === "survived") {
              yield* Effect.logError(
                "an ended Pi session's process survived SIGKILL; it may still be running",
                {
                  pid: rpc.child.pid,
                  unit: rpc.scope?.unit,
                  cause: new HarnessFailed({
                    kind: "survived_kill",
                    message: `the Pi process ${String(rpc.child.pid)} survived SIGKILL`,
                  }),
                },
              ).pipe(asHarnessFailure(failureInstance));
            } else if (rpc.record !== undefined) {
              forgetOwnedProcess(rpc.record);
            }
            // An emptied scope unloads by itself; one that ended `failed` (killed for
            // memory) stays listed until it is cleared.
            if (rpc.scope !== undefined) yield* rpc.scope.release;
          }).pipe(
            Effect.ensuring(
              Effect.sync(() => Deferred.doneUnsafe(stopping, Effect.void)),
            ),
          );
        });

      /**
       * Ends one session: its queue dropped and its run stopped, so nothing queued runs on,
       * then the process and its group stopped. Idempotent.
       */
      const endRecord = (record: SessionRecord): Effect.Effect<void> =>
        Effect.gen(function* () {
          const rpc = record.rpc;
          const wasOpen = !record.closed;
          record.closed = true;
          if (rpc !== undefined && !rpc.exited && rpc.stopping === undefined) {
            if (record.busy || record.untaken.length > 0) {
              yield* Effect.ignore(
                command(rpc, { type: "clear_queue" }, endAbortBound),
              );
              yield* Effect.ignore(
                command(rpc, { type: "abort" }, endAbortBound),
              );
            }
          }
          if (rpc !== undefined) {
            // Marked first, so the exit is not read as a death.
            if (rpc.stopping === undefined && !rpc.exited) {
              yield* stopRpc(rpc);
            } else if (rpc.stopping !== undefined) {
              yield* Deferred.await(rpc.stopping);
            }
          }
          record.busy = false;
          withdrawQuestions(record);
          Deferred.doneUnsafe(record.idle, Effect.void);
          if (wasOpen) Queue.endUnsafe(record.narration);
          if (rpc === undefined || rpc.exited) records.delete(record);
        });

      yield* Effect.addFinalizer(() =>
        Effect.forEach([...records], endRecord, {
          concurrency: "unbounded",
          discard: true,
        }),
      );

      const recordFor = (
        operation: string,
        sessionId: string,
      ): Effect.Effect<SessionRecord, HarnessTransportError> => {
        const record = sessions.get(sessionId);
        return record === undefined
          ? Effect.fail(
              notFound(
                operation,
                `this process holds no Pi session ${sessionId}`,
              ),
            )
          : Effect.succeed(record);
      };

      const imagesOf = (
        model: string,
        attachments: readonly MessageAttachment[],
      ): Effect.Effect<readonly PiImage[], HarnessTransportError> =>
        // Only to a model Pi says takes images: the path line reaches every model anyway.
        answered.get(model)?.images !== true
          ? Effect.succeed([])
          : Effect.forEach(
              attachments.filter((file) => file.kind === "image"),
              (image) =>
                Effect.try({
                  try: () => ({
                    type: "image" as const,
                    data: readFileSync(image.path).toString("base64"),
                    mimeType: image.mimeType,
                  }),
                  catch: (cause) =>
                    transport(
                      "pi.prompt",
                      `the attached image ${image.path} could not be read (${cause instanceof Error ? cause.message : String(cause)}); nothing was sent`,
                    ),
                }),
            );

      const createSession: AgentHarness["Service"]["createSession"] = Effect.fn(
        "piHarness.createSession",
      )(function* (input) {
        const sessionId = input.resume ?? input.sessionId ?? newPiSessionId();
        const narration = yield* Queue.sliding<HarnessNarration, Cause.Done>(
          NARRATION_BUFFER,
        );
        const idle = yield* Deferred.make<void, HarnessFailure>();
        // Idle until something is given: a `waitForIdle` before any prompt answers at once.
        Deferred.doneUnsafe(idle, Effect.void);
        // The narrator's hooks read the record it narrates for, made just below.
        const holder: { record?: SessionRecord } = {};
        const record: SessionRecord = {
          sessionId,
          title: input.title,
          directory: input.directory,
          multiTurn: input.multiTurn === true,
          resumed: input.resume !== undefined,
          systemPrompt: input.systemPrompt,
          skills: input.skills ?? [],
          model: input.model,
          thinking: piThinkingOf(input.options),
          // As on Claude Code: only a conversation draws questions, and only one that says so.
          operatorQuestions:
            input.multiTurn === true && input.operatorQuestions === true,
          confinement: piConfinementOf(input),
          questionKey: crypto.randomUUID(),
          questions: new Map(),
          mcp: undefined,
          narration,
          narrator: narratorFor(() => holder.record as SessionRecord),
          idle,
          switching: yield* Semaphore.make(1),
          delivering: yield* Semaphore.make(1),
          rpc: undefined,
          started: false,
          openUnseen: false,
          closed: false,
          busy: false,
          pendingPrompts: 0,
          untaken: [],
          withdrawn: [],
          queueStale: false,
          stopHoldsSlots: false,
          deliveredIds: new Set(),
          taken: [],
          outcome: undefined,
          file: undefined,
        };
        holder.record = record;
        sessions.set(sessionId, record);
        records.add(record);
        // `options` is the thinking level, applied when the process starts (`launch`).
        // `parentSessionId` and `fetchesPages` have nothing to configure on Pi: it has no
        // sub-agents and reads pages with its shell.
        const ref: SessionRef = { id: sessionId };
        handedOut.set(ref, record);
        return ref;
      });

      /**
       * The level Pi starts `model` at in `directory` when told nothing: a short-lived
       * process asked, as the startup read is (its settings' level for the model, else its
       * default, clamped). What "Pi's default" is on a live switch back from a chosen level.
       */
      const defaultLevel = (
        model: string,
        directory: string,
      ): Effect.Effect<PiThinkingLevel, HarnessTransportError> =>
        probePi(
          binary,
          environment(),
          controlTimeout,
          { model, cwd: directory },
          probeScope("thinking-probe"),
        ).pipe(
          Effect.mapError((failure) =>
            transport("pi.thinking_default", failure.detail),
          ),
          Effect.flatMap((probe) =>
            probe.thinkingLevel === undefined
              ? Effect.fail(
                  transport(
                    "pi.thinking_default",
                    `Pi did not say which thinking level it starts ${model} at`,
                  ),
                )
              : Effect.succeed(probe.thinkingLevel),
          ),
        );

      /**
       * A model and a thinking level, applied to the live process in Pi's order:
       * `set_model` first (it carries the old level across, clamped, or applies Pi's
       * settings' level for the new model), then `set_thinking_level` for a chosen level —
       * or, back to Pi's default from a chosen one, the level Pi says it would start the
       * model at. A repeat sends nothing. Not yet started: only the record changes, and the
       * first prompt starts on it.
       */
      const switchModel: AgentHarness["Service"]["switchModel"] = Effect.fn(
        "piHarness.switchModel",
      )(function* (sessionId, model, options) {
        const record = sessions.get(sessionId);
        if (record === undefined || record.closed) {
          return yield* notFound(
            "pi.set_model",
            `this process holds no live Pi session ${sessionId}`,
          );
        }
        // Resolved against `model`'s descriptor by the caller; a level it does not offer
        // cannot arrive, but one for a model Pi did not list is not sent either.
        const chosen = piThinkingOf(options);
        // While the catalogue is unread, a stored level is sent as stored (fup, item 1).
        const thinking =
          chosen !== undefined && (!read || levelsOf(model).includes(chosen))
            ? chosen
            : undefined;
        return yield* Semaphore.withPermit(record.switching)(
          Effect.gen(function* () {
            if (record.model === model && record.thinking === thinking) return;
            const rpc = record.rpc;
            if (rpc === undefined) {
              record.model = model;
              record.thinking = thinking;
              return;
            }
            if (record.model !== model) {
              const { providerId, modelId } = piModelProvenance(model);
              const response = yield* command(
                rpc,
                { type: "set_model", provider: providerId, modelId },
                controlTimeout,
              );
              yield* succeeded("pi.set_model", response);
              record.model = model;
            }
            // Back to the default from a chosen level: Pi keeps the chosen one otherwise.
            const level =
              thinking ??
              (record.thinking !== undefined && levelsOf(model).length > 0
                ? yield* defaultLevel(model, record.directory)
                : undefined);
            if (level !== undefined) {
              const response = yield* command(
                rpc,
                { type: "set_thinking_level", level },
                controlTimeout,
              );
              yield* succeeded("pi.set_thinking_level", response);
            }
            record.thinking = thinking;
          }),
        );
      });

      const registerMcpServer: AgentHarness["Service"]["registerMcpServer"] =
        Effect.fn("piHarness.registerMcpServer")(function* (
          sessionId,
          name,
          config: McpRegistration,
        ) {
          const record = yield* recordFor("pi.mcp.add", sessionId);
          const header = Object.entries(config.headers).find(
            ([key]) => key.toLowerCase() === "authorization",
          )?.[1];
          if (header === undefined) {
            return yield* transport(
              "pi.mcp.add",
              "the registration carries no authorization header for the extension to present",
            );
          }
          if (record.rpc !== undefined) {
            // The credential reaches Pi only as its process starts. Not an authority
            // problem — the session simply never sees these tools — and nothing in bit
            // registers late today.
            yield* Effect.logWarning(
              "a Pi session was given an MCP registration after its process started; it will not see those tools",
              { sessionId, name },
            );
          }
          // Unwrapped only here, into the record the spawn writes to the process's fd 3.
          const bearer = Redacted.value(header);
          record.mcp = {
            name,
            url: config.url,
            token: bearer.replace(/^Bearer\s+/i, ""),
          };
        });

      /**
       * Takes a registration off the record. A running process keeps the token it read at
       * start in memory: the caller revokes it, so a call with it is refused by bit (401).
       */
      const unregisterMcpServer: AgentHarness["Service"]["unregisterMcpServer"] =
        (sessionId, name) =>
          Effect.sync(() => {
            const record = sessions.get(sessionId);
            if (record?.mcp?.name === name) record.mcp = undefined;
          });

      /**
       * The opening prompt starts the process; a steer goes into Pi's queue for its
       * urgency, or starts a turn in an idle multi-turn session. The refusals are the Claude
       * Code driver's, for its reasons: a second `open`, a steer before any prompt, a steer
       * into a session that has ended or whose process is gone. A repeated message id is
       * answered `delivered: false` with nothing sent.
       */
      const prompt: AgentHarness["Service"]["prompt"] = Effect.fn(
        "piHarness.prompt",
      )(function* (sessionId, text, delivery = OPEN_PROMPT, files) {
        const record = yield* recordFor("pi.prompt", sessionId);
        const words =
          files === undefined
            ? text
            : withAttachmentLines(text, files.attachments, files.uploadsFolder);
        const images = yield* imagesOf(record.model, files?.attachments ?? []);
        if (delivery._tag === "open") {
          if (record.closed) {
            return yield* notFound(
              "pi.prompt",
              `session ${sessionId} has been ended; nothing was started`,
            );
          }
          if (record.started) {
            return yield* transport(
              "pi.prompt",
              `session ${sessionId} has already been prompted; carrying work on means a new attempt identity`,
            );
          }
          record.started = true;
          record.openUnseen = true;
          turnBegins(record);
          yield* launch(record, {
            messageId: undefined,
            text: words,
            images,
            behavior: undefined,
          });
          return { delivered: true };
        }
        if (!record.started) {
          return yield* transport(
            "pi.prompt",
            `session ${sessionId} has not been prompted yet, so there is no turn to steer; nothing was delivered`,
          );
        }
        if (record.deliveredIds.has(delivery.messageId)) {
          return { delivered: false };
        }
        const rpc = record.rpc;
        if (record.closed || rpc === undefined || rpc.exited) {
          // Not found (slice 3 fix, L2): no process here holds this session any more, so
          // the caller opens one from its file — the message is not lost to a refusal.
          return yield* notFound(
            "pi.prompt",
            `session ${sessionId} has ended or its Pi process is gone, so a message sent now would reach nothing; nothing was delivered`,
          );
        }
        const message: Delivery = {
          messageId: delivery.messageId,
          text: words,
          images,
          // `next_step` is a steer too: Pi's steer waits for the step in flight (PC).
          behavior: delivery.urgency === "queued" ? "followUp" : "steer",
          ...(delivery.slot === undefined ? {} : { slot: delivery.slot }),
        };
        /*
         * A Stop wins over bit's own message (PC fix 2, R2-3): after one, a message with a
         * slot is not taken in until something else is — into the idle session it would
         * start a run. Not remembered as delivered: the caller keeps what it owes for its
         * next message.
         */
        if (message.slot !== undefined && record.stopHoldsSlots) {
          return { delivered: false };
        }
        if (message.slot === undefined) record.stopHoldsSlots = false;
        record.deliveredIds.add(delivery.messageId);
        const sent = yield* Effect.result(
          Semaphore.withPermit(record.delivering)(
            Effect.suspend(() => {
              const idle = !record.busy && record.pendingPrompts === 0;
              if (idle) turnBegins(record);
              // Held after a Stop, or still in Pi's queue though a Stop withdrew it.
              if (idle && (record.untaken.length > 0 || record.queueStale))
                return sendHeldFirst(record, message);
              // An untaken message of its slot is replaced, not queued behind (PC-2).
              return message.slot !== undefined &&
                record.untaken.some((each) => each.slot === message.slot)
                ? sendInPlaceOf(record, message)
                : sendPrompt(record, message, controlTimeout);
            }),
          ),
        );
        if (sent._tag === "Failure") {
          record.deliveredIds.delete(delivery.messageId);
          // The process died while the message was going in (goal port slice F, P8 review
          // F1): that is the session gone, as above, not a Pi that refused it — so a
          // conversation reopens it from its file and says its process ended.
          if (record.closed || record.rpc?.exited === true) {
            return yield* notFound(
              "pi.prompt",
              `session ${sessionId}'s Pi process exited while the message was being sent; nothing was delivered`,
            );
          }
          return yield* Effect.fail(sent.failure);
        }
        return { delivered: true };
      });

      const waitForIdle: AgentHarness["Service"]["waitForIdle"] = Effect.fn(
        "piHarness.waitForIdle",
      )(function* (sessionId) {
        const record = yield* recordFor("pi.wait", sessionId);
        yield* Deferred.await(record.idle);
      });

      /**
       * Running while a run is in flight or a prompt is on its way in. A session this
       * process does not hold is not running — its process would be this process's — and
       * is `idle` with no outcome when its file is there, which recovery reads as
       * abandoned; one with no file is not found.
       */
      const sessionStatus: AgentHarness["Service"]["sessionStatus"] = Effect.fn(
        "piHarness.sessionStatus",
      )(function* (sessionId) {
        const record = sessions.get(sessionId);
        if (record !== undefined) {
          const running =
            !record.closed && (record.busy || record.pendingPrompts > 0);
          return {
            activity: running ? "running" : "idle",
            outcome: running ? undefined : record.outcome,
            ...(record.closed || record.rpc?.exited === true
              ? { gone: true }
              : leftBehind(record.rpc)
                ? { outstanding: true }
                : {}),
          } satisfies SessionStatus;
        }
        if (findFile(sessionId) === undefined) {
          return yield* notFound("pi.session", goneSentence(sessionId));
        }
        return {
          activity: "idle",
          outcome: undefined,
          gone: true,
        } satisfies SessionStatus;
      });

      /**
       * From the session's file, live or not: the newest call Pi measured is the reading
       * (`promptTokens` + output, the seam's per-call figure), and the window is the model's
       * as Pi listed it. Not `get_session_stats`'s `contextUsage`, which adds an estimate of
       * what came after that call; the seam's figure is the last call's.
       */
      const contextUsage: AgentHarness["Service"]["contextUsage"] = Effect.fn(
        "piHarness.contextUsage",
      )(function* (sessionId, read) {
        const record = sessions.get(sessionId);
        const model = record?.model ?? read.model;
        const window = windowOf(model) ?? null;
        const breakdown: HarnessContextUsage["breakdown"] = {
          _tag: "none",
          reason: "harness_gives_none",
        };
        const file = yield* Effect.result(readSession("pi.context", sessionId));
        if (file._tag === "Failure") {
          return {
            used: null,
            usedModel: null,
            window,
            reading: "unread",
            breakdown,
          } satisfies HarnessContextUsage;
        }
        const stored = file.success;
        if (
          stored._tag === "gone" ||
          (stored._tag === "missing" && !notWrittenYet(record))
        ) {
          // Gone (deleted in Pi), not "no call yet" and not "could not be asked": Pi was
          // asked, and nothing is left to measure.
          return {
            used: null,
            usedModel: null,
            window,
            reading: "gone",
            breakdown,
          } satisfies HarnessContextUsage;
        }
        const call =
          stored._tag === "read" ? lastMeasuredCall(stored.file) : undefined;
        if (call === undefined) {
          return {
            used: null,
            usedModel: null,
            window,
            reading: "no_call_yet",
            breakdown,
          } satisfies HarnessContextUsage;
        }
        if (call.after) {
          return {
            used: null,
            usedModel: null,
            window,
            reading: "compacted",
            breakdown,
          } satisfies HarnessContextUsage;
        }
        return {
          used: promptTokensOf(call.usage) + call.usage.output,
          usedModel: call.model,
          model,
          window,
          reading: "measured",
          breakdown,
        } satisfies HarnessContextUsage;
      });

      const sessionContinuation: AgentHarness["Service"]["sessionContinuation"] =
        Effect.fn("piHarness.sessionContinuation")(function* (sessionId) {
          const read = yield* readSession("pi.session", sessionId);
          if (read._tag !== "read") {
            return {
              _tag: "unresumable",
              detail: `${read._tag === "gone" ? read.detail : goneSentence(sessionId)}; there is no conversation to carry on`,
            };
          }
          const file = read.file;
          if (!hasUserMessage(file.entries)) {
            return {
              _tag: "unresumable",
              detail: `session ${sessionId}'s file holds no message: it was ended before its opening message was saved, so there is no conversation to carry on`,
            };
          }
          return {
            _tag: "resumable",
            directory: file.header.cwd,
            detail: `Pi still holds session ${sessionId}'s file, so the conversation can be carried on`,
          };
        });

      /**
       * The session's `session_info` name. Pi titles nothing on its own, so it is the name
       * bit gave it at creation (`--name`), which the importer reads as no title
       * (`importerTitle.ts`).
       */
      const sessionTitle: AgentHarness["Service"]["sessionTitle"] = Effect.fn(
        "piHarness.sessionTitle",
      )(function* (sessionId) {
        const read = yield* readSession("pi.session", sessionId);
        if (read._tag !== "read") {
          return {
            _tag: "forgotten",
            detail:
              read._tag === "gone" ? read.detail : goneSentence(sessionId),
          } satisfies SessionTitle;
        }
        const name = sessionName(read.file.entries);
        return name === undefined || name.trim() === ""
          ? ({ _tag: "untitled" } satisfies SessionTitle)
          : ({ _tag: "titled", title: name } satisfies SessionTitle);
      });

      /**
       * The session's file, read whether or not a process holds it: Pi appends one line per
       * finished entry, so the file is the record live too, and reading it costs no round
       * trip into a process that may be busy.
       */
      const messages: AgentHarness["Service"]["messages"] = Effect.fn(
        "piHarness.messages",
      )(function* (sessionId, read) {
        const stored = yield* readSession("pi.messages", sessionId);
        const record = sessions.get(sessionId);
        if (stored._tag === "gone") {
          // Deleted while a process of this session's ran: what it wrote since is no session.
          return yield* notFound("pi.messages", stored.detail);
        }
        if (stored._tag === "missing") {
          // A new session of this process's: Pi writes the file once the first reply is
          // in, so nothing yet. Anything else — one never held here, a resume, an ended
          // one — had a file, and Pi no longer has it: a replay says the transcript is gone.
          if (notWrittenYet(record)) return [];
          return yield* notFound("pi.messages", goneSentence(sessionId));
        }
        const joined = [...(record?.taken ?? [])];
        const entries = piMessageEntries(stored.file, {
          reader: attachmentReader({ uploadsFolder: read?.uploadsFolder }),
          steerIds: (text) => {
            const at = joined.findIndex((each) => each.text === text);
            if (at < 0) return undefined;
            const [found] = joined.splice(at, 1);
            return found?.ids;
          },
          uncut: read?.uncut,
        });
        return withExits(entries, exits.get(sessionId) ?? []);
      });

      const interruptSession: AgentHarness["Service"]["interruptSession"] =
        Effect.fn("piHarness.interruptSession")(function* (sessionId) {
          const record = sessions.get(sessionId);
          const rpc = record?.rpc;
          if (
            record === undefined ||
            rpc === undefined ||
            record.closed ||
            rpc.exited
          ) {
            return false;
          }
          if (!record.busy && record.pendingPrompts === 0) return false;
          /*
           * The questions it holds are withdrawn **before** the `abort` is written (slice 3
           * review, L1). Pi resolves a held dialog empty on `abort` and drops a value written
           * after it, so an answer arriving between the two was reported delivered and
           * lost. Withdrawn first, an answer either was written ahead of the `abort` (Pi
           * reads its input in order, so the tool gets it) or finds nothing pending and is
           * refused (`QuestionNotPending`), and the page offers it as a message, as after
           * any withdrawal.
           */
          withdrawQuestions(record);
          /*
           * And bit's own untaken messages (PC fix 2, R2-3; the operator's ruling): a Stop
           * wins over them. In one synchronous step, before the `abort` is written, they
           * stop being this driver's to give — Pi holds a queued message after a Stop and
           * this driver gives the held ones again ahead of the operator's next message
           * (`sendHeldFirst`), which would put bit's stale message at the head of the turn
           * the operator asks for next. Pi's own copy goes when the queue is next cleared
           * (`queueStale`), and no new one is taken in meanwhile (`stopHoldsSlots`). The
           * operator's own held messages are untouched.
           */
          record.stopHoldsSlots = true;
          const own = record.untaken.filter((each) => each.slot !== undefined);
          if (own.length > 0) {
            record.untaken = record.untaken.filter(
              (each) => each.slot === undefined,
            );
            record.withdrawn.push(...own);
            record.queueStale = true;
            yield* Effect.logInfo(
              "a Stop withdrew bit's own queued message; it opens no turn",
              { sessionId, messageIds: own.map((each) => each.messageId) },
            );
          }
          // `abort` answers once Pi is idle, after its `agent_settled` (measured).
          const asked = yield* Effect.result(
            command(rpc, { type: "abort" }, interruptTimeout),
          );
          if (asked._tag === "Failure" || !asked.success.success) {
            yield* endRecord(record);
            const detail =
              asked._tag === "Failure"
                ? asked.failure.detail
                : `Pi refused: ${asked.success.error ?? "no reason given"}`;
            yield* Effect.logWarning(
              "a Pi session would not acknowledge a Stop; its process was stopped",
              { sessionId, detail },
            );
            return yield* transport(
              "pi.abort",
              `${detail}; its process was stopped`,
            );
          }
          if (!record.multiTurn) yield* endRecord(record);
          return true;
        });

      const endSession: AgentHarness["Service"]["endSession"] = (session) =>
        Effect.suspend(() => {
          const record = handedOut.get(session);
          return record === undefined ? Effect.void : endRecord(record);
        });

      /**
       * {@link AgentHarness.forceEnd}: the process and its scope, `SIGKILL` at once, even
       * while a polite stop of it is still waiting (slice F, P8 review F2).
       */
      const forceEnd: NonNullable<AgentHarness["Service"]["forceEnd"]> = (
        session,
      ) =>
        Effect.gen(function* () {
          const rpc = handedOut.get(session)?.rpc;
          if (rpc === undefined) return "none" as const;
          const outcome = yield* stopOwnedChild(
            {
              pid: rpc.child.pid,
              tree: rpc.tree,
              exited: () =>
                rpc.child.exitCode !== null || rpc.child.signalCode !== null,
              kill: (signal) => {
                rpc.child.kill(signal);
              },
            },
            { ...stopBounds, terminateGrace: 0 },
          );
          if (outcome === "survived") return "survived" as const;
          if (rpc.scope !== undefined) yield* rpc.scope.release;
          return "gone" as const;
        });

      const pendingQuestions: AgentHarness["Service"]["pendingQuestions"] = (
        sessionId,
      ) =>
        Effect.sync(() =>
          [...(sessions.get(sessionId)?.questions.values() ?? [])].map(
            (held) => held.question,
          ),
        );

      /**
       * Writes the operator's decision into the held dialog and lets the question go. The
       * question is settled only once the answer is written: a process that cannot be
       * written to took nothing, and the caller says so (`harness_unreachable`).
       */
      const decide = (
        sessionId: string,
        questionId: string,
        reply: (held: HeldPiQuestion) => QuestionReply,
      ): Effect.Effect<void, HarnessFailure | QuestionNotPending> =>
        Effect.suspend(
          (): Effect.Effect<void, HarnessFailure | QuestionNotPending> => {
            const record = sessions.get(sessionId);
            const held = record?.questions.get(questionId);
            if (record === undefined || held === undefined) {
              return Effect.fail(
                new QuestionNotPending({
                  questionId,
                  reason: "settled",
                  detail: `Pi is not waiting on question ${questionId} in session ${sessionId}: it was answered, dismissed or withdrawn, or this server never held it.`,
                }),
              );
            }
            const answer = reply(held);
            if (
              !dialogResponse(held.rpc, held.dialogId, {
                value: JSON.stringify(answer),
              })
            ) {
              return Effect.fail(
                transport(
                  "pi.extension_ui_response",
                  `the Pi process holding question ${questionId} could not be written to`,
                ),
              );
            }
            settleQuestion(record, questionId, answer.outcome);
            return Effect.void;
          },
        );

      const answerQuestion: AgentHarness["Service"]["answerQuestion"] = (
        sessionId,
        questionId,
        answers: QuestionAnswers,
      ) =>
        decide(sessionId, questionId, (held) => ({
          outcome: "answered",
          text: questionAnswersForAgent(held.question.fields, answers),
          // By question text, for the call's details: what a reader of the session file sees.
          answers: Object.fromEntries(
            held.question.fields.map((field) => [
              field.question,
              answers[field.key] ?? [],
            ]),
          ),
        }));

      const dismissQuestion: AgentHarness["Service"]["dismissQuestion"] = (
        sessionId,
        questionId,
      ) =>
        decide(sessionId, questionId, () => ({
          outcome: "dismissed",
          text: QUESTION_DISMISSED_MESSAGE,
        }));

      const sessionEvents: AgentHarness["Service"]["sessionEvents"] = (
        sessionId,
      ) =>
        Stream.unwrap(
          Effect.map(recordFor("pi.events", sessionId), (record) =>
            Stream.fromQueue(record.narration),
          ),
        );

      return AgentHarness.of({
        instance,
        newSessionId: newPiSessionId,
        modelProvenance: piModelProvenance,
        createSession,
        switchModel,
        registerMcpServer,
        unregisterMcpServer,
        // The operator's own, from the agent folder's `mcp.json`, which Pi's built-in MCP
        // client reads in every session (Follow-ups E, `operatorMcp.ts`).
        operatorMcpServers: Effect.sync(() =>
          readOperatorMcpServers(
            piMcpFile(options.agentDir ?? piAgentDir(environment())),
            { honoursEnabled: true },
          ),
        ),
        prompt,
        waitForIdle,
        sessionStatus,
        contextUsage,
        sessionContinuation,
        sessionTitle,
        messages,
        interruptSession,
        // Pi has no sub-agents of its own.
        stopSubagent: () => Effect.succeed("not_running"),
        stopSubagents: () => Effect.succeed([]),
        queuedOnInterrupt: "held",
        holding: (sessionId) =>
          Effect.sync(() => {
            const record = sessions.get(sessionId);
            // A process that ended took what it held with it (`died`).
            return (
              record !== undefined &&
              !record.closed &&
              record.untaken.length > 0
            );
          }),
        pendingQuestions,
        answerQuestion,
        dismissQuestion,
        endSession,
        forceEnd,
        sessionEvents,
      });
    }),
  );
