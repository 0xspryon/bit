/**
 * A triager that never looked at the evidence may not give a verdict on it, once (Follow-ups F,
 * A; Follow-ups J, R1-L2).
 *
 * Claude Code lists MCP tools such as the proxy's by name only, behind its tool search, until
 * they are searched for. Seen live (ST5b F1): a Haiku report triager answered
 * `couldnt_check` / `proxy_unreachable` after 9 s — "the caido read tools are not loaded in
 * this session" — having called nothing but `submit_verdict`. Its report then waited for the
 * operator on `review_failed` and the worker stayed parked.
 *
 * So the first such verdict from a session that has not looked is refused, once, with a line
 * telling it to look its proxy tools up and read the cited requests first. What counts as
 * looking (the rules below) is read from the session's own messages
 * ({@link AgentHarness.messages}), which is the one view of the session both triage services
 * already hold while its verdict call is in flight. The guard is harness-neutral: a Pi
 * triager whose proxy tools are listed outright passes it as soon as it has read the cited
 * requests.
 *
 * **Once, not always.** A triager whose harness has no tool search and no proxy tool has
 * nothing to call; refused every time, its turn would end with no verdict and the claim
 * would read "triager failed" instead of the true "proxy unreachable". The second such
 * verdict of a run is taken. A messages read that fails or is slow never blocks a verdict:
 * the guard is a nudge, not a gate, and bit's own record of the call is the verdict itself.
 *
 * **Every verdict, not only `proxy_unreachable`** (Follow-ups J, R1-L2). Follow-ups I made
 * an untied session a *dismissal* — "no cited request ties this session to its actor" — and
 * a triager that read nothing can say that as easily as "the tools are gone": a lazy
 * dismissal of valid work, sent back to the worker as if it were a judgement, and after
 * three of them the worker drops a true claim. A `valid` from a session that read nothing
 * is worse still: an unchecked claim recorded as checked, which a report then rests on.
 * And `request_not_found` says the history was read and the ids were not there. So the
 * first verdict of a run, of any kind, from a session that has not looked is refused once. A session that did look is asked too — one
 * messages read, at most {@link MESSAGES_READ_TIMEOUT}, on each run's first verdict — and is
 * taken at once.
 *
 * **A tool search is a look only for `proxy_unreachable`** (Follow-ups K, fuj R1-L1). The
 * harness's own tool search — Claude Code's `ToolSearch`, Pi's `tool_search` — lists tools and
 * reads no evidence. For `proxy_unreachable` it still counts: a triager that searched and found
 * nothing may say so.
 *
 * **A look is a read of what was cited** (Follow-ups L, fuk R1-L1 and F-K2). Counting any call
 * let through a call the harness refused (a Claude Code `dontAsk` denial, a Pi gate's refusal),
 * a call that failed (an MCP error, a tool called with the wrong arguments), and a report
 * triager's `Read` of its own folder; and after one refusal a single read of one cited request
 * satisfied it. So for `valid`, `dismissed` and `request_not_found` a session has looked only
 * if it made a **successful** call to an MCP tool that is not bit's own whose input or result
 * carries a cited request's id, as a whole token (`12` is not in `123`):
 * - `valid` and `dismissed` need **every** cited id. A `valid` says the cited requests show the
 *   claim, which only a read of all of them can say; a dismissal sends true work back to the
 *   worker, and three of them drop it. Measured over 583 verdict calls in Follow-ups C–K and
 *   ST5's evidence: every one of the 83 `dismissed` answers made over MCP that were taken had
 *   read every cited id already, and 2 of about 340 such `valid`s had read only some, so the
 *   stricter rule refuses next to nothing an ordinary triager does.
 * - `request_not_found` needs **one**: one cited id the proxy does not hold is that cause
 *   whole, and the proxy answers a missing id in a successful result that names it.
 * - A claim that cites no request needs one such successful call.
 * - `proxy_unreachable` keeps its rule: any successful call but bit's own, a tool search
 *   included.
 * A refused, denied or failed call never counts, for any verdict: the harness marks each
 * failed on its result ({@link MessagePart}'s `failed`), and a call with no result yet is not a
 * success either. "Not bit's own" is read from the harnesses' own MCP naming
 * (`mcp__<server>__<tool>` on both) and bit's server prefix, so a tool search is never a read;
 * bit's code names no proxy tool.
 *
 * **The report reviewer is asked too** (Follow-ups M, item 4). Its `submit_verdict` goes
 * behind the same once-only guard: an `accepted` or a `returned` needs every cited id read, as
 * `valid` and `dismissed` do, **and** `report.md` read — a successful call of the harness's
 * file-reading tool (Claude Code's `Read`, Pi's `read`) whose input names the file as a whole
 * token; a tool search or a glob that names it reads nothing (encv item 0, R1-n1). The
 * proofs are not required: a report may have none, and which of them a claim rests on is the
 * reviewer's to judge.
 *
 * **On Pi, `proxy_unreachable` needs the proxy to have failed** (Follow-ups M, item 5; F-K1;
 * encv item 0, R1-M1 and R1-L2). Pi declares an MCP server's tools outright only when it is
 * registered `direct`; under `deferred`, and under Pi's default `codemode`, they are declared
 * once its `tool_search` loads them. On Pi that cause is a look only if
 * - a call to an MCP tool that is not bit's came back **failed**, or came back carrying a cited
 *   request's id (a proxy that reports a dead backend inside a successful result still names
 *   the id it was asked for; a successful read that names no cited id says nothing about the
 *   claim, and is no look); or
 * - the session's `tool_search` was answered, and no loadout Pi recorded
 *   ({@link MessageEntry.offered}) ever offered such a tool: the search had its chance to load
 *   the proxy and did not. A loadout alone is not enough — an MCP server Pi defers is offered
 *   by no loadout until it is searched for.
 * With no loadout to read, only the call counts. Claude Code keeps the rule above: it lists MCP
 * tools by name only until searched for, so there a search that found nothing is the true
 * answer. bit tells the two apart by the run's harness driver, which it chose when it started
 * the session (`claude-code` or `pi`), never by what a tool is called; and "not bit's" is the
 * MCP naming both harnesses use with bit's server prefix, so no proxy is named here either.
 *
 * The run's one question is marked as asked in the same step that finds it unasked, before
 * anything that can yield — the check of a taken verdict, then the read of its messages —
 * so two verdict calls of one run that arrive together cannot both be refused,
 * even when the scheduler switches fibres between two operations: the second finds the
 * question asked and is taken (Follow-ups F review 1, L1; Follow-ups G review 1, R1-L1). A
 * read that fails or is slow spends that question too; the guard does not ask again.
 */
import {
  BIT_MCP_SERVER_PREFIX,
  type ReviewVerdict,
  type TriagerCause,
  type TriageVerdict,
} from "@bit/contracts";
import { Deferred, Duration, Effect, Option } from "effect";

import type {
  HarnessFailure,
  MessageEntry,
  MessagePart,
} from "../harness/agentHarness";

/** How long a verdict call waits for the session's messages before it is taken unread. */
const MESSAGES_READ_TIMEOUT = Duration.seconds(3);

/** The one line a refused triager reads, as `submit_verdict`'s refusal detail. */
export const PROXY_NOT_LOOKED_UP =
  "you have not read the cited requests with the proxy's tools in this session, so no verdict was taken: every verdict rests on the cited requests as the proxy stores them, and a call that was refused or failed reads nothing. If the proxy's tools are not in your tool list, look them up with your tool search, if you have one, then read every cited request and answer again; answer couldnt_check with cause proxy_unreachable only if they are still missing or fail";

/**
 * The one line a refused report reviewer reads (Follow-ups M, item 4): its verdict rests on
 * the report and the cited requests, so it reads both first.
 */
export const REPORT_NOT_READ =
  "you have not read report.md and every cited request in this session, so no verdict was taken: a verdict on a report rests on the report as bit copied it into your folder and on the cited requests as the proxy stores them, and a call that was refused or failed reads nothing. Read report.md with your file-reading tool and every cited request with the proxy's read tools (if they are not in your tool list, look them up with your tool search, if you have one), then answer again";

/** bit's own tool on a triager's endpoint: a call to it is not a look at the proxy. */
const OWN_TOOL = "submit_verdict";

/** What a verdict call answers, as far as the guard asks. */
export interface VerdictAsked {
  readonly verdict: TriageVerdict | ReviewVerdict;
  readonly cause: TriagerCause | null;
}

/**
 * What a run's session is held to beyond its cited ids: the harness driver bit started it on
 * (`proxy_unreachable` on Pi, Follow-ups M item 5), and the files of its folder it must read
 * (`report.md` for a report reviewer, item 4).
 */
export interface LookScope {
  readonly driver?: string | undefined;
  readonly files?: readonly string[] | undefined;
}

/**
 * Whether a tool search counts as having looked, for this verdict: only for
 * `proxy_unreachable`, which a triager that searched and found nothing may give. Every other
 * verdict rests on the cited requests as read.
 */
export const searchCounts = (asked: VerdictAsked): boolean =>
  asked.verdict === "couldnt_check" && asked.cause === "proxy_unreachable";

/** Whether this verdict needs every cited id read, or one: see the module's doc. */
export const readsEvery = (asked: VerdictAsked): boolean =>
  asked.verdict === "valid" ||
  asked.verdict === "dismissed" ||
  asked.verdict === "accepted" ||
  asked.verdict === "returned";

/** A call of the session that came back without failing: its tool, input and output. */
interface Succeeded {
  readonly tool: string | undefined;
  readonly input: string;
  readonly output: string;
}

/**
 * The session's calls that came back, each with whether it failed: each `toolCall` whose
 * `toolResult` is there. A refusal, a denial and an error all read as a failed result on both
 * harnesses; a call still waiting for its result has not come back.
 */
const answeredCalls = (
  messages: readonly MessageEntry[],
): readonly (Succeeded & { readonly failed: boolean })[] => {
  const parts = messages.flatMap((entry) => entry.parts);
  const results = new Map<
    string,
    Extract<MessagePart, { _tag: "toolResult" }>
  >();
  for (const part of parts)
    if (part._tag === "toolResult") results.set(part.callId, part);
  return parts.flatMap((part) => {
    if (part._tag !== "toolCall") return [];
    const result = results.get(part.callId);
    return result === undefined
      ? []
      : [
          {
            tool: part.tool,
            input: part.input,
            output: result.output,
            failed: result.failed,
          },
        ];
  });
};

/** How much of a refusal's own text {@link refusedLastCall} quotes. */
const REFUSAL_QUOTE_CHARS = 200;

/**
 * Why a check's session ended with no verdict, when its messages say (round goaldef, part
 * D): its last tool call came back refused, denied or failed, and it called nothing after.
 * Read live in the operator's run of 2026-12-21: two Haiku triagers were denied their proxy
 * read by Claude Code ("Permission to use mcp__caido__caido_get_request has been denied
 * because Claude Code is running in don't ask mode"), stopped to ask for the permission,
 * and the claim read only "ended without a verdict". The words are appended to that
 * reason, so the operator sees what to fix; empty when the last call succeeded or the
 * session made none.
 */
export const refusedLastCall = (messages: readonly MessageEntry[]): string => {
  const last = answeredCalls(messages).at(-1);
  if (last === undefined || !last.failed) return "";
  const said = last.output.replace(/\s+/g, " ").trim();
  return `; its last tool call${last.tool === undefined ? "" : ` (${last.tool})`} was refused or failed${
    said === ""
      ? ""
      : `: "${said.length > REFUSAL_QUOTE_CHARS ? `${said.slice(0, REFUSAL_QUOTE_CHARS)}…` : said}"`
  }`;
};

/**
 * {@link refusedLastCall} for a session whose messages are still to be read: empty when
 * the read fails or takes longer than a verdict call's own read may.
 */
export const whyNoVerdict = (
  read: Effect.Effect<readonly MessageEntry[], HarnessFailure>,
): Effect.Effect<string> =>
  read.pipe(
    Effect.timeoutOption(MESSAGES_READ_TIMEOUT),
    Effect.map((messages) =>
      Option.isSome(messages) ? refusedLastCall(messages.value) : "",
    ),
    Effect.catch(() => Effect.succeed("")),
  );

/** The session's calls that succeeded ({@link answeredCalls} not marked failed). */
const succeededCalls = (
  messages: readonly MessageEntry[],
): readonly Succeeded[] =>
  answeredCalls(messages).filter((call) => !call.failed);

/** bit's own tool: `submit_verdict` under either harness's spelling. */
const isOwn = (tool: string): boolean => tool.endsWith(OWN_TOOL);

/**
 * The harness's own file-reading tool: Claude Code's `Read`, Pi's `read` — the one a
 * reviewer's folder is read with (encv item 0, R1-n1). A tool search, a glob or a grep whose
 * input names a file has not read it.
 */
const isFileRead = (tool: string): boolean => tool.toLowerCase() === "read";

/**
 * An MCP tool that is not bit's: `mcp__<server>__<tool>` on both harnesses, with a server
 * bit did not register. A call the harness did not name may be one, and is judged by what
 * it carries.
 */
const isOtherMcpTool = (tool: string | undefined): boolean =>
  tool === undefined ||
  (tool.startsWith("mcp__") &&
    !tool.startsWith(`mcp__${BIT_MCP_SERVER_PREFIX}`));

/**
 * Whether `text` carries `id` as a whole token: not inside a longer id or number, so `12`
 * is not in `123`, `412`, `12.5` or `req-12`, and is in `{"ids":["12"]}` or `id:12`.
 */
export const carriesId = (text: string, id: string): boolean => {
  const escaped = id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?<![\\w.-])${escaped}(?![\\w.-])`).test(text);
};

/**
 * Whether a session's messages show it looked, for this verdict on these cited ids (the
 * module's doc has the rule).
 */
export const looked = (
  messages: readonly MessageEntry[],
  asked: VerdictAsked,
  cited: readonly string[],
  scope: LookScope = {},
): boolean => {
  if (searchCounts(asked) && scope.driver === "pi")
    return piUnreachable(messages, cited);
  const calls = succeededCalls(messages);
  if (searchCounts(asked))
    return calls.some((call) => call.tool === undefined || !isOwn(call.tool));
  const files = scope.files ?? [];
  const readFile = (file: string) =>
    calls.some(
      (call) =>
        call.tool !== undefined &&
        isFileRead(call.tool) &&
        carriesId(call.input, file),
    );
  if (!files.every(readFile)) return false;
  const reads = calls.filter((call) => isOtherMcpTool(call.tool));
  const ids = [...new Set(cited)];
  if (ids.length === 0) return reads.length > 0;
  const read = (id: string) =>
    reads.some(
      (call) => carriesId(call.input, id) || carriesId(call.output, id),
    );
  return readsEvery(asked) ? ids.every(read) : ids.some(read);
};

/** Pi's own tool search: what loads a deferred MCP server's tools into its loadout. */
const PI_TOOL_SEARCH = "tool_search";

/**
 * Whether a Pi session may say the proxy is unreachable (the module's doc has the rule): a call
 * to an MCP tool that is not bit's came back failed or carrying a cited id, or an answered
 * tool search left every loadout without one.
 */
const piUnreachable = (
  messages: readonly MessageEntry[],
  cited: readonly string[],
): boolean => {
  const named = (tool: string | undefined): tool is string =>
    tool !== undefined && isOtherMcpTool(tool);
  const calls = answeredCalls(messages);
  if (
    calls.some(
      (call) =>
        named(call.tool) &&
        (call.failed ||
          cited.some(
            (id) => carriesId(call.input, id) || carriesId(call.output, id),
          )),
    )
  )
    return true;
  const searched = calls.some(
    (call) => call.tool === PI_TOOL_SEARCH && !call.failed,
  );
  const loadouts = messages.flatMap((entry) =>
    entry.offered === undefined ? [] : [entry.offered],
  );
  return (
    searched &&
    loadouts.length > 0 &&
    !loadouts.some((tools) => tools.some((tool) => named(tool)))
  );
};

interface Watched {
  readonly read: Effect.Effect<readonly MessageEntry[], HarnessFailure>;
  /** The ids of the requests the claim or report cites, as the triager was given them. */
  readonly cited: readonly string[];
  /** The run's harness driver and the files it must read ({@link LookScope}). */
  readonly scope: LookScope;
  /** Done once the run's verdict is taken: a later call is answered with it, not refused. */
  readonly given: Deferred.Deferred<void>;
  /** The run's one question was asked: a later verdict is never refused. */
  asked: boolean;
}

/** The guard of one triage service: its open runs, by run id. */
export interface ProxyLookups {
  /**
   * A run's session is open: its messages can be read until {@link forget}, and what it
   * reads is matched against the request ids its claim or report cites.
   */
  readonly watch: (
    runId: string,
    read: Effect.Effect<readonly MessageEntry[], HarnessFailure>,
    given: Deferred.Deferred<void>,
    cited: readonly string[],
    scope?: LookScope,
  ) => Effect.Effect<void>;
  readonly forget: (runId: string) => Effect.Effect<void>;
  /**
   * Whether this run's verdict is to be refused now: its first verdict call, of any kind,
   * from a session that has not looked as that verdict needs ({@link looked}), before any
   * verdict of the run was taken.
   */
  readonly refuse: (
    runId: string,
    asked: VerdictAsked,
  ) => Effect.Effect<boolean>;
}

export const makeProxyLookups = (): ProxyLookups => {
  const runs = new Map<string, Watched>();
  return {
    watch: (runId, read, given, cited, scope = {}) =>
      Effect.sync(() => {
        runs.set(runId, { read, cited, scope, given, asked: false });
      }),
    forget: (runId) =>
      Effect.sync(() => {
        runs.delete(runId);
      }),
    refuse: (runId, asked) =>
      Effect.gen(function* () {
        const run = runs.get(runId);
        if (run === undefined || run.asked) return false;
        // Marked before anything that can yield — the check of a taken verdict, then the
        // read: the scheduler may switch fibres at any operation once a fibre's budget runs
        // out, so a call that arrives meanwhile must already find the question asked.
        run.asked = true;
        if (yield* Deferred.isDone(run.given)) return false;
        const messages = yield* run.read.pipe(
          Effect.timeoutOption(MESSAGES_READ_TIMEOUT),
          Effect.orElseSucceed(() => Option.none()),
        );
        return (
          Option.isSome(messages) &&
          !looked(messages.value, asked, run.cited, run.scope)
        );
      }),
  };
};
