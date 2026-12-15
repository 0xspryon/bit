/**
 * The Pi extension that offers one bit MCP endpoint's tools to one Pi session as native Pi
 * tools (`bit_<tool>`). Loaded by `piClient.ts` with `pi -e <this file>`, once per Pi process,
 * and each bit session is one Pi process.
 *
 * Promoted from `spike/piBitTools.extension.ts` (spike E, 2026-11-10), with one change: the
 * credential travels on a pipe, not in the environment.
 *
 * **Pi compiles this with jiti and it imports nothing of Pi's or bit's** — not from Pi,
 * whose package names have moved before, and not from bit, whose server modules must never
 * load inside an agent process. Only Node built-ins.
 *
 * **Why not Pi's built-in MCP.** bit's endpoints serve MCP revision 2026-07-28 only: no
 * `initialize`, every request carries its own metadata (`mcp/server.ts`). Pi's MCP client
 * speaks 2025-11-25 down to 2024-11-05 and always opens with `initialize`, which bit answers
 * 400. This speaks the stateless revision itself: one `tools/list` at load, one `tools/call`
 * per call, each a single POST.
 *
 * ## Where the credential lives
 *
 * bit writes the bearer to the Pi process's **file descriptor 3**, a pipe it closes at once,
 * and names the descriptor in `BIT_MCP_TOKEN_FD`. This reads it to the end, closes the
 * descriptor, and keeps the token in this process's memory only (a global symbol, so a Pi
 * `reload` of the extension finds it again).
 *
 * Not an environment variable, which is what the spike used. Deleting it from
 * `process.env` kept it out of the shells Pi starts, but **not out of
 * `/proc/<pi pid>/environ`**, which is the environment the process was started with and
 * which any process of the same user can read — another bit session's agent included. A
 * pipe leaves nothing to read once it is drained: not in `/proc`, not on disk.
 *
 * `BIT_MCP_URL` names the endpoint and is not a secret. Without both, no tools are offered.
 *
 * ## bit's question tool (harness-instances slice 3)
 *
 * Pi has no question tool, so a model that needs the operator asks in its reply and ends its
 * turn, and bit cannot dock the question or raise Needs you. With `BIT_QUESTION_KEY` set,
 * this also offers `ask_user_question` (Claude Code's `AskUserQuestion` input), which asks
 * through Pi's own extension-UI channel and returns the operator's answer as its result.
 *
 * **How bit tells its question from any other dialog.** In RPC mode a dialog is an
 * `extension_ui_request` on Pi's stdout, which `piClient.ts` reads. The question is one
 * `input` dialog whose `title` is `bit-question:<key>` — the key a random string bit gave
 * this process alone — and whose `placeholder` is the question set as JSON. The driver docks
 * a dialog only when its title is exactly that, and cancels every other dialog, as it did
 * before. Not `editor`, though it is meant for longer text: Pi's RPC `editor` takes no
 * abort signal (1.5.2, `rpc-mode.js`), so a Stop would leave the tool waiting; `input` is
 * resolved by the tool call's signal. Not `select`/`confirm` per question either: one
 * dialog carries the whole set, which the dock shows as one set.
 *
 * The answer comes back as the dialog's `value`: JSON `{ outcome, text }`, where `text` is
 * what the model reads, written by bit (`questions.ts`), so its words are tested beside the
 * dock's. A dismissal is thrown, so Pi stores it as the call's error, which is how the
 * replay tells a dismissed question from one that was never answered.
 *
 * ## A confined session's tools (Follow-ups H, ST5 F1)
 *
 * Pi has no permission gate, so a role bit confines (`ROLE_PERMISSIONS.pi`) is started with
 * Pi's own tool flags — no shell, no edit or write, no codemode (`piClient.ts`) — and
 * `BIT_PI_CONFINE` names it a confined session, with the folders its `read` may reach. This
 * then holds it on **every call**, whatever the flags let through, nested calls included:
 *
 * - bit's tools — the ones this extension registered — run;
 * - an MCP tool (`mcp__<server>__<tool>`) runs only if its server marks it read-only
 *   (`readOnlyHint`, which Pi reports from the server's own annotations). A missing hint
 *   is "not read-only", as MCP defines it. bit names no proxy and no tool of one;
 * - Pi's `tool_search`, which only declares tools, runs;
 * - Pi's `read` runs only for a file inside one of the folders it was given, and then reads
 *   exactly the file that was checked: see `checkedRead`;
 * - anything else is refused, with a line saying so.
 *
 * The model is not offered what would be refused, either. At the start of every turn the
 * session's declared tools are narrowed to the same set; and since an MCP server that
 * connects late registers its tools after that (measured with the Caido MCP server, whose
 * write tools were still declared on the first request), every request to the model is
 * narrowed too, just before it is sent: a tool Pi has registered that would be refused is
 * taken out of the request's tool list. A name Pi has not registered is left alone — a
 * provider may spell tools its own way — and the gate still holds whatever is declared.
 * Nor does a `tool_search` result name one (Follow-ups M, item 6): Pi's search loads every
 * match, and its answer is narrowed to the tools kept, as `narrowedSearch` says.
 */
import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  openSync,
  readFileSync,
  readlinkSync,
  realpathSync,
} from "node:fs";
import { isAbsolute, resolve, sep } from "node:path";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";

interface McpTool {
  readonly name: string;
  readonly description?: string;
  readonly inputSchema?: Record<string, unknown>;
}

interface ToolContent {
  readonly type: string;
  readonly text?: string;
}

interface CallResult {
  readonly content?: readonly ToolContent[];
  readonly structuredContent?: unknown;
  readonly isError?: boolean;
}

/** The part of a tool call's context this uses (`docs/extensions.md`, `ctx.ui`). */
interface PiToolContext {
  readonly ui: {
    input(
      title: string,
      placeholder?: string,
      options?: { signal?: AbortSignal; timeout?: number },
    ): Promise<string | undefined>;
  };
}

/** A tool as `pi.getAllTools()` describes it: the part this reads. */
interface PiToolInfo {
  readonly name: string;
  readonly annotations?: { readonly readOnlyHint?: boolean };
}

/** A `tool_call` event: the part this reads, and the input it may rewrite. */
interface PiToolCallEvent {
  readonly toolName: string;
  readonly toolCallId?: string;
  input: Record<string, unknown>;
}

/** What a `tool_call` handler answers to refuse the call. */
interface PiBlock {
  readonly block: true;
  readonly reason: string;
}

/** A `tool_result` event: the part this reads. */
interface PiToolResultEvent {
  readonly toolCallId?: string;
  readonly toolName?: string;
  readonly content?: readonly ToolContent[];
  readonly details?: unknown;
  readonly isError?: boolean;
}

/** What a `tool_result` handler answers to change the result the model reads. */
interface PiToolResultChange {
  readonly content: readonly ToolContent[];
  readonly details: unknown;
}

/** The part of Pi's extension API this uses (`docs/extensions.md`, `pi.registerTool`). */
interface PiExtensionApi {
  on?(
    event: "tool_call",
    handler: (
      event: PiToolCallEvent,
      ctx: { readonly cwd?: string },
    ) => PiBlock | undefined,
  ): void;
  on?(event: "turn_start", handler: () => void): void;
  on?(
    event: "tool_result",
    handler: (event: PiToolResultEvent) => PiToolResultChange | undefined,
  ): void;
  on?(
    event: "before_provider_request",
    handler: (event: { readonly payload: unknown }) => unknown,
  ): void;
  getAllTools?(): readonly PiToolInfo[];
  getActiveTools?(): readonly string[];
  setActiveTools?(names: readonly string[]): void;
  registerTool(definition: {
    name: string;
    label: string;
    description: string;
    promptSnippet?: string;
    promptGuidelines?: string[];
    /** `sequential` runs every call of the batch one at a time (`docs/extensions.md`). */
    executionMode?: "sequential";
    parameters: Record<string, unknown>;
    execute: (
      toolCallId: string,
      params: unknown,
      signal: AbortSignal | undefined,
      onUpdate: unknown,
      ctx: PiToolContext,
    ) => Promise<{ content: readonly ToolContent[]; details: unknown }>;
  }): void;
}

const PROTOCOL = "2026-07-28";

/**
 * The name prefix of every tool this offers: `bit_<tool>`. Kept equal to `@bit/contracts`'
 * `PI_BIT_TOOL_PREFIX` (which reduces it again), checked by `piToolName.test.ts`: this file
 * is loaded by Pi on its own and imports nothing of bit's.
 */
const PREFIX = "bit";

const parseBody = (text: string): unknown => {
  const trimmed = text.trim();
  if (trimmed.startsWith("{")) return JSON.parse(trimmed);
  // An event-stream answer: the last `data:` line carrying a JSON-RPC response.
  let found: unknown;
  for (const line of text.split("\n")) {
    if (!line.startsWith("data:")) continue;
    const payload = line.slice(5).trim();
    if (payload.startsWith("{")) found = JSON.parse(payload);
  }
  if (found === undefined)
    throw new Error("bit MCP: no JSON-RPC response in the answer");
  return found;
};

/**
 * One POST, answered with its status and whole body.
 *
 * `node:http`, not `fetch` (findings loop F4): Node's `fetch` gives up when no response
 * headers arrive within 300 s (`UND_ERR_HEADERS_TIMEOUT`, measured on Node 24 against bit's
 * MCP endpoint, which answers a tool call only once the tool returns), and a positive's
 * `record_observation` waits on its triage. A plain request has no such clock: the call
 * lasts as long as bit takes to answer it, or until Pi aborts it with `signal`.
 */
const post = (
  url: string,
  headers: Record<string, string>,
  body: string,
  signal?: AbortSignal,
): Promise<{ readonly status: number; readonly text: string }> =>
  new Promise((resolve, reject) => {
    const target = new URL(url);
    const send = target.protocol === "https:" ? httpsRequest : httpRequest;
    const request = send(
      target,
      {
        method: "POST",
        headers: { ...headers, "content-length": Buffer.byteLength(body) },
        ...(signal === undefined ? {} : { signal }),
      },
      (response) => {
        const chunks: Buffer[] = [];
        response.on("data", (chunk: Buffer) => chunks.push(chunk));
        response.on("error", reject);
        response.on("end", () => {
          resolve({
            status: response.statusCode ?? 0,
            text: Buffer.concat(chunks).toString("utf8"),
          });
        });
      },
    );
    request.on("error", reject);
    request.end(body);
  });

const rpc = async (
  url: string,
  token: string,
  method: string,
  params: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<Record<string, unknown>> => {
  const name = typeof params.name === "string" ? params.name : undefined;
  const response = await post(
    url,
    {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      authorization: `Bearer ${token}`,
      "mcp-method": method,
      "mcp-protocol-version": PROTOCOL,
      ...(name === undefined ? {} : { "mcp-name": name }),
    },
    JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method,
      params: {
        ...params,
        _meta: {
          "io.modelcontextprotocol/protocolVersion": PROTOCOL,
          "io.modelcontextprotocol/clientInfo": {
            name: "bit-pi-extension",
            version: "1",
          },
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      },
    }),
    signal,
  );
  const text = response.text;
  if (response.status < 200 || response.status >= 300)
    throw new Error(
      `bit MCP ${method}: HTTP ${String(response.status)} ${text.slice(0, 200)}`,
    );
  const body = parseBody(text) as {
    result?: Record<string, unknown>;
    error?: { message?: string };
  };
  if (body.error !== undefined)
    throw new Error(`bit MCP ${method}: ${body.error.message ?? "error"}`);
  return body.result ?? {};
};

/** Drains the credential's descriptor and closes it; `undefined` when none was given. */
const readToken = (): string | undefined => {
  const named = process.env.BIT_MCP_TOKEN_FD;
  delete process.env.BIT_MCP_TOKEN_FD;
  if (named === undefined || !/^\d+$/.test(named)) return undefined;
  const fd = Number(named);
  try {
    const token = readFileSync(fd, "utf8").trim();
    return token === "" ? undefined : token;
  } finally {
    try {
      closeSync(fd);
    } catch {
      // Already closed.
    }
  }
};

/**
 * Where the endpoint and its bearer stay after the first load, in this process's memory
 * only: a Pi `reload` runs this factory again, and by then fd 3 is closed and the variables
 * are gone. Never the environment, which the agent's shells inherit.
 */
const KEPT = Symbol.for("bit.piBitTools.endpoint");
type Kept = { readonly url: string; readonly token: string };
const holder = globalThis as { [KEPT]?: Kept };

/** The question tool's name: `questions.ts`'s `PI_QUESTION_TOOL`, which this cannot import. */
const QUESTION_TOOL = "ask_user_question";

/** The dialog title's prefix; the key follows it. `piClient.ts`'s `PI_QUESTION_DIALOG`. */
const QUESTION_DIALOG = "bit-question:";

/**
 * How long a question waits before Pi resolves its dialog empty: a day, as Claude Code's
 * question hook does (`claudeCodeClient.ts`, `QUESTION_HOOK_TIMEOUT_SECONDS`).
 */
const QUESTION_TIMEOUT_MS = 86_400_000;

const QUESTION_PARAMETERS: Record<string, unknown> = {
  type: "object",
  properties: {
    questions: {
      type: "array",
      minItems: 1,
      maxItems: 4,
      description:
        "The questions to ask, 1 to 4, shown to the operator together.",
      items: {
        type: "object",
        properties: {
          question: {
            type: "string",
            description:
              "The full question, ending with a question mark: clear on its own.",
          },
          header: {
            type: "string",
            description:
              "A short label for the question, at most 12 characters.",
          },
          options: {
            type: "array",
            maxItems: 4,
            description:
              "Two to four choices, when there are clear ones; leave out for an open question. The operator can always answer in their own words instead.",
            items: {
              type: "object",
              properties: {
                label: {
                  type: "string",
                  description: "The choice, in 1 to 5 words.",
                },
                description: {
                  type: "string",
                  description: "What choosing it means.",
                },
              },
              required: ["label"],
            },
          },
          multiSelect: {
            type: "boolean",
            description: "true when the operator may choose several options.",
          },
        },
        required: ["question"],
      },
    },
  },
  required: ["questions"],
};

/** The dialog's answer: what the driver writes as the `input` dialog's value. */
interface QuestionReply {
  readonly outcome: "answered" | "dismissed";
  readonly text: string;
  readonly answers?: unknown;
}

const replyOf = (value: string): QuestionReply | undefined => {
  try {
    const reply = JSON.parse(value) as Partial<QuestionReply> | null;
    return reply !== null &&
      (reply.outcome === "answered" || reply.outcome === "dismissed") &&
      typeof reply.text === "string"
      ? (reply as QuestionReply)
      : undefined;
  } catch {
    return undefined;
  }
};

/** Kept beside the endpoint, for a Pi `reload`: the variable is gone by then. */
const QUESTION_KEPT = Symbol.for("bit.piBitTools.questionKey");
const questionHolder = globalThis as { [QUESTION_KEPT]?: string };

/** Offers `ask_user_question`, asked through the dialog only bit's driver answers. */
const registerQuestionTool = (pi: PiExtensionApi, key: string): void => {
  pi.registerTool({
    name: QUESTION_TOOL,
    label: "Ask the operator",
    // Two questions in one assistant message would otherwise run at once, and bit's dock
    // shows one question at a time: the second was held unseen until a reload (slice 3
    // review, M1). Sequential makes Pi run the whole batch one call at a time.
    executionMode: "sequential",
    description:
      "Ask the operator — the person running this session in bit — one to four questions, and wait for their answers. Use it when you need a decision or information only they have and cannot go on well without it; do not ask what you can find out yourself. Give options when there are clear choices; they can always answer in their own words, or decline and reply in the chat instead.",
    promptSnippet: "Ask the operator questions and wait for their answers",
    promptGuidelines: [
      "When you need the operator's decision or information to continue, call ask_user_question rather than ending your reply with a question.",
    ],
    parameters: QUESTION_PARAMETERS,
    execute: async (toolCallId, params, signal, _onUpdate, ctx) => {
      const questions = (params as { questions?: unknown } | null)?.questions;
      if (!Array.isArray(questions) || questions.length === 0)
        throw new Error(
          `${QUESTION_TOOL} needs at least one question, as { "questions": [{ "question": "…" }] }.`,
        );
      const value = await ctx.ui.input(
        `${QUESTION_DIALOG}${key}`,
        JSON.stringify({ callId: toolCallId, questions }),
        {
          timeout: QUESTION_TIMEOUT_MS,
          ...(signal === undefined ? {} : { signal }),
        },
      );
      if (signal?.aborted === true)
        throw new Error(
          "The questions were withdrawn before the operator answered: the turn was stopped, or the session ended.",
        );
      const reply = value === undefined ? undefined : replyOf(value);
      if (reply === undefined)
        throw new Error(
          "No answer came: the questions could not be put to the operator, or went unanswered for a day. Ask in your reply instead.",
        );
      if (reply.outcome === "dismissed") throw new Error(reply.text);
      return {
        content: [{ type: "text", text: reply.text }],
        details: { answers: reply.answers ?? {} },
      };
    },
  });
};

/** Kept for a Pi `reload`, as the endpoint is. */
const CONFINE_KEPT = Symbol.for("bit.piBitTools.confine");
const confineHolder = globalThis as { [CONFINE_KEPT]?: Confinement };

/** What a confined session may run beyond bit's tools; see the header. */
export interface Confinement {
  /** The real paths of the folders `read` may reach; empty: no `read` at all. */
  readonly readRoots: readonly string[];
}

/** The confinement `BIT_PI_CONFINE` names; `undefined` when unset (a `full` session). */
export const confinementOf = (
  value: string | undefined,
): Confinement | undefined => {
  if (value === undefined) return undefined;
  // Unreadable is still confined, with nothing to read: a confined session never runs wider.
  try {
    const parsed = JSON.parse(value) as { readRoots?: unknown };
    const roots = Array.isArray(parsed.readRoots)
      ? parsed.readRoots.filter(
          (root): root is string =>
            typeof root === "string" && isAbsolute(root),
        )
      : [];
    return { readRoots: roots };
  } catch {
    return { readRoots: [] };
  }
};

/** Pi's own: the spaces its path rules turn into a plain one (`utils/paths.js`). */
const UNICODE_SPACES = /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/u;

const realOf = (path: string): string | undefined => {
  try {
    return realpathSync(path);
  } catch {
    return undefined;
  }
};

const inside = (root: string, path: string): boolean =>
  path === root || path.startsWith(root.endsWith(sep) ? root : `${root}${sep}`);

/** Where a descriptor of this process is opened again: the file it holds, whatever its name now. */
const pinnedPath = (fd: number): string => `/proc/self/fd/${fd}`;

/**
 * How a confined `read` opens the file it checked (Follow-ups J, R1-n1).
 *
 * - **Not through a link at the path's end**: the open fails instead. The `/proc/self/fd`
 *   check in {@link checkedRead} would refuse a file outside reached that way, but only
 *   after it was opened, and opening is itself an act on that file: a device or a FIFO
 *   outside answers the open. With the flag, a name swapped for a link after the check opens
 *   nothing outside at all.
 * - **Not blocking**: a FIFO planted in the folder would otherwise hold the call open.
 */
export const openForRead = (real: string): number =>
  openSync(
    real,
    fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK,
  );

/**
 * Opens the file a `read` of `asked` lands on, when that file is inside one of `roots`, and
 * answers the path that reads **that file**: this process's own descriptor for it
 * (`/proc/self/fd/<fd>`), which Pi's `read` opens again, so it reads the file that was
 * checked even if the name is swapped for a link the moment after (Follow-ups H review 1,
 * R1-L1: a path check alone read outside 7 times in 60). The caller closes `fd` once the
 * read is done. Otherwise it answers why not, with nothing opened.
 *
 * What is checked is the opened file, not the string:
 * - the path's real location — symlinks followed — must be inside a root, and is then opened
 *   without following a link at its end;
 * - the opened file must be a plain file with **one** name: a hard link planted in the folder
 *   names a file outside under a name inside, which no path check can see;
 * - where the kernel says the opened file is (`/proc/self/fd`) must still be inside a root: a
 *   folder above it swapped for a link between the check and the open is caught here.
 *
 * A path Pi would rewrite by its own rules — a leading `@` or `~`, a `file://` URL, a Unicode
 * space — is refused rather than second-guessed, so what is checked is what is read.
 */
export const checkedRead = (
  asked: unknown,
  cwd: string,
  roots: readonly string[],
  // A test passes its own, to swap a name or a folder between the check and the open.
  open: (real: string) => number = openForRead,
):
  | { readonly ok: true; readonly path: string; readonly fd: number }
  | { readonly ok: false; readonly reason: string } => {
  const refuse = (reason: string) => ({ ok: false as const, reason });
  if (typeof asked !== "string" || asked.trim() === "")
    return refuse("read needs a path.");
  if (
    asked.startsWith("@") ||
    asked.startsWith("~") ||
    asked.startsWith("file:") ||
    UNICODE_SPACES.test(asked)
  )
    return refuse(
      `${asked} is not a plain path: give the file's path relative to your folder, as the message lists it.`,
    );
  const notInFolder = refuse(
    `${asked} is not in your folder: this session reads only the files bit put there. Nothing was read.`,
  );
  const realRoots = roots.flatMap((root) => {
    const found = realOf(root);
    return found === undefined ? [] : [found];
  });
  const inFolder = (path: string | undefined): path is string =>
    path !== undefined &&
    !UNICODE_SPACES.test(path) &&
    realRoots.some((root) => inside(root, path));
  const real = realOf(isAbsolute(asked) ? resolve(asked) : resolve(cwd, asked));
  if (!inFolder(real)) return notInFolder;
  let fd: number;
  try {
    fd = open(real);
  } catch {
    return notInFolder;
  }
  const kept = ((): string | undefined => {
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile())
        return `${asked} is not a file: give the path of a file in your folder. Nothing was read.`;
      if (stat.nlink !== 1)
        return `${asked} is a second name for a file bit did not put in your folder. Nothing was read.`;
      return inFolder(readlinkSync(pinnedPath(fd)))
        ? undefined
        : notInFolder.reason;
    } catch {
      return notInFolder.reason;
    }
  })();
  if (kept !== undefined) {
    closeSync(fd);
    return refuse(kept);
  }
  return { ok: true, path: pinnedPath(fd), fd };
};

/**
 * Whether a confined session may run `name`, `read` aside: bit's own tools, Pi's tool search,
 * and an MCP tool its server marks read-only.
 */
const allowedTool = (
  name: string,
  own: ReadonlySet<string>,
  tools: readonly PiToolInfo[],
): boolean =>
  own.has(name) ||
  name === "tool_search" ||
  (name.startsWith("mcp__") &&
    tools.find((tool) => tool.name === name)?.annotations?.readOnlyHint ===
      true);

/** A tool entry's name in a provider request: `name` (Anthropic, OpenAI Responses) or `function.name` (Chat Completions). */
const entryName = (entry: unknown): string | undefined => {
  if (typeof entry !== "object" || entry === null) return undefined;
  const named = entry as { name?: unknown; function?: { name?: unknown } };
  if (typeof named.name === "string") return named.name;
  return typeof named.function?.name === "string"
    ? named.function.name
    : undefined;
};

/**
 * A provider request with the tools taken out that Pi has registered and `runs` refuses, or
 * `undefined` when there is nothing to take out (Pi then sends the payload as it was). Reads
 * a top-level `tools` list, and a Gemini-style entry's `functionDeclarations`. Any other
 * shape is left as it is: the gate still refuses the call.
 */
export const narrowedRequest = (
  payload: unknown,
  registered: ReadonlySet<string>,
  runs: (name: string) => boolean,
): unknown => {
  if (typeof payload !== "object" || payload === null) return undefined;
  const tools = (payload as { tools?: unknown }).tools;
  if (!Array.isArray(tools)) return undefined;
  const refused = (name: string | undefined): boolean =>
    name !== undefined && registered.has(name) && !runs(name);
  let changed = false;
  const kept = tools.flatMap((entry: unknown) => {
    const declarations = (entry as { functionDeclarations?: unknown } | null)
      ?.functionDeclarations;
    if (Array.isArray(declarations)) {
      const left = declarations.filter(
        (declaration: unknown) => !refused(entryName(declaration)),
      );
      if (left.length === declarations.length) return [entry];
      changed = true;
      return left.length === 0
        ? []
        : [{ ...(entry as object), functionDeclarations: left }];
    }
    if (!refused(entryName(entry))) return [entry];
    changed = true;
    return [];
  });
  return changed ? { ...(payload as object), tools: kept } : undefined;
};

/**
 * A `tool_search` result with the tools taken out that `runs` refuses (Follow-ups M, item 6),
 * or `undefined` when it loaded none of them (Pi then keeps the result as it was). Pi's search
 * loads every match into the active tools and answers "Loaded N tools. They are available from
 * your next call:" with a `- name: description` line each, and the names in `details.loaded`;
 * a tool the gate refuses is narrowed out again before the next request, so a result that
 * named it told the model of a tool it would never be offered. The text is rebuilt in the same
 * words from the lines of the tools kept; with none kept it is Pi's own answer to a search
 * that matched nothing.
 */
export const narrowedSearch = (
  event: PiToolResultEvent,
  runs: (name: string) => boolean,
): PiToolResultChange | undefined => {
  if (event.toolName !== "tool_search" || event.isError === true)
    return undefined;
  const details = event.details as { loaded?: unknown } | undefined;
  const loaded = Array.isArray(details?.loaded)
    ? details.loaded.filter((name): name is string => typeof name === "string")
    : [];
  const kept = loaded.filter(runs);
  if (kept.length === loaded.length) return undefined;
  const lines = (event.content ?? []).flatMap((part) =>
    part.type === "text" && part.text !== undefined
      ? part.text.split("\n")
      : [],
  );
  const lineOf = (name: string): string =>
    lines.find((line) => line.startsWith(`- ${name}:`)) ?? `- ${name}`;
  const text =
    kept.length === 0
      ? "No matching tools found."
      : `Loaded ${String(kept.length)} tool${kept.length === 1 ? "" : "s"}. They are available from your next call:\n${kept.map(lineOf).join("\n")}`;
  return {
    content: [{ type: "text", text }],
    details: { ...(details as object), loaded: kept },
  };
};

/**
 * Holds a confined session to its tools (see the header): a `tool_call` gate and, at each
 * turn's start, in each request to the model and in each `tool_search` result, the declared
 * tools narrowed to the same set. Registered before anything
 * that can fail, so a session whose bit tools did not load is still held.
 */
export const confine = (
  pi: PiExtensionApi,
  confinement: Confinement,
  own: ReadonlySet<string>,
): void => {
  const tools = () => pi.getAllTools?.() ?? [];
  const runs = (name: string): boolean =>
    name === "read"
      ? confinement.readRoots.length > 0
      : allowedTool(name, own, tools());
  // The files a `read` holds open until its result (see `checkedRead`), by call.
  const held = new Map<string, number>();
  const release = (fd: number | undefined): void => {
    if (fd === undefined) return;
    try {
      closeSync(fd);
    } catch {
      // Already closed: nothing is held.
    }
  };
  pi.on?.("tool_call", (event, ctx) => {
    if (event.toolName === "read" && confinement.readRoots.length > 0) {
      const checked = checkedRead(
        event.input.path,
        ctx.cwd ?? process.cwd(),
        confinement.readRoots,
      );
      if (!checked.ok) return { block: true, reason: checked.reason };
      event.input.path = checked.path;
      const id = event.toolCallId ?? checked.path;
      release(held.get(id));
      held.set(id, checked.fd);
      return undefined;
    }
    return runs(event.toolName)
      ? undefined
      : {
          block: true,
          reason: `${event.toolName} is not available to this session: bit runs it with its own tools, the proxy's read tools and nothing else. Nothing was run.`,
        };
  });
  pi.on?.("tool_result", (event) => {
    const id = event.toolCallId;
    if (id !== undefined) {
      release(held.get(id));
      held.delete(id);
    }
    const searched = narrowedSearch(event, runs);
    if (searched !== undefined) {
      // What it loaded and the gate refuses is taken off the active tools now, not at the
      // next turn, so the loadout Pi records never offers it.
      const active = pi.getActiveTools?.();
      if (active !== undefined) {
        const left = active.filter(runs);
        if (left.length !== active.length) pi.setActiveTools?.(left);
      }
    }
    return searched;
  });
  pi.on?.("turn_start", () => {
    // A read whose result never came (a call stopped before it ran) lets go of its file here.
    for (const fd of held.values()) release(fd);
    held.clear();
    const active = pi.getActiveTools?.();
    if (active === undefined) return;
    const kept = active.filter(runs);
    if (kept.length !== active.length) pi.setActiveTools?.(kept);
  });
  pi.on?.("before_provider_request", (event) =>
    narrowedRequest(
      event.payload,
      new Set(tools().map((tool) => tool.name)),
      runs,
    ),
  );
};

export default async function bitTools(pi: PiExtensionApi): Promise<void> {
  // `BIT_PI_CONFINE` makes the session confined: JSON `{ "readRoots": ["/abs", …] }`.
  // Read by name, as every variable bit reads is, and taken out once read.
  const confined = confinementOf(process.env.BIT_PI_CONFINE);
  delete process.env.BIT_PI_CONFINE;
  if (confined !== undefined) confineHolder[CONFINE_KEPT] = confined;
  const confinement = confineHolder[CONFINE_KEPT];
  // bit's own tools, by name, as they are registered below: the only ones a confined
  // session's gate lets through unasked.
  const own = new Set<string>();
  if (confinement !== undefined) confine(pi, confinement, own);
  const givenKey = process.env.BIT_QUESTION_KEY;
  delete process.env.BIT_QUESTION_KEY;
  if (givenKey !== undefined && givenKey !== "")
    questionHolder[QUESTION_KEPT] = givenKey;
  const questionKey = questionHolder[QUESTION_KEPT];
  if (questionKey !== undefined) {
    registerQuestionTool(pi, questionKey);
    own.add(QUESTION_TOOL);
  }

  const token = readToken();
  const named = process.env.BIT_MCP_URL;
  delete process.env.BIT_MCP_URL;
  if (named !== undefined && token !== undefined)
    holder[KEPT] = { url: named, token };
  const kept = holder[KEPT];
  // No endpoint: this session was given no bit tools, and runs without them.
  if (named === undefined && kept === undefined) return;
  // An endpoint without its bearer is a session bit meant to have tools for: refuse to run
  // without them, loudly, as an unreachable endpoint already does (slice 2 review, L2).
  if (kept === undefined)
    throw new Error(
      "bit's tools: BIT_MCP_URL is set but no credential arrived on the descriptor named by BIT_MCP_TOKEN_FD",
    );
  const { url } = kept;
  const bearer = kept.token;

  const listed = await rpc(url, bearer, "tools/list", {});
  const tools = (listed.tools ?? []) as readonly McpTool[];
  for (const tool of tools) {
    own.add(`${PREFIX}_${tool.name}`);
    pi.registerTool({
      name: `${PREFIX}_${tool.name}`,
      label: tool.name,
      description: tool.description ?? tool.name,
      parameters: tool.inputSchema ?? { type: "object", properties: {} },
      execute: async (_toolCallId, params, signal) => {
        const result = (await rpc(
          url,
          bearer,
          "tools/call",
          { name: tool.name, arguments: params ?? {} },
          signal,
        )) as CallResult;
        // Every bit tool answers with its JSON in one text block (ST3c, item 11; the form
        // `textOnlyResult` in mcp/server.ts names): that text is the answer. A server that
        // sent only structuredContent (ST2's read_surface) is read from it all the same.
        const content =
          result.content !== undefined && result.content.length > 0
            ? result.content
            : [
                {
                  type: "text",
                  text: JSON.stringify(result.structuredContent ?? {}),
                },
              ];
        if (result.isError === true) {
          throw new Error(content.map((part) => part.text ?? "").join("\n"));
        }
        return { content, details: result.structuredContent ?? {} };
      },
    });
  }
}
