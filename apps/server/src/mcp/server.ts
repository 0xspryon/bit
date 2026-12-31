/**
 * The application-owned MCP server.
 *
 * Transport, protocol framing and tool dispatch are Effect's
 * (`McpServer.layerHttp`, `effect/src/ai/McpServer.ts:1649`), not ours. The ~200 lines
 * of handwritten JSON-RPC this replaces had to be read against the spec to be trusted;
 * what remains is the part that is actually ours: the auth boundary and the binding of
 * the Bun HTTP server to the Effect router.
 *
 * Shape follows T3Code (MIT) `apps/server/src/mcp/McpHttpServer.ts:183-185,861-867`.
 *
 * **Fails closed.** The auth middleware runs before any protocol handling, so a request
 * with no bearer token, an unknown token or an expired one is refused with `401` and
 * never reaches a tool, a tool list, or even `initialize`. There is no anonymous path
 * and no default caller. The resolved grant is provided as {@link McpInvocation} for the
 * duration of that request only.
 *
 * Streamable HTTP is what a harness's remote MCP client speaks. The revision served is
 * **`McpProtocol.v2026_07_28`, and only that one** — the single stateless adapter in
 * `effect/ai` (`effect/src/ai/McpProtocol.ts:211`; every other revision is
 * `StatefulRuntimeDescriptor`). It carries request-scoped metadata instead of an
 * `initialize` handshake and a protocol-level session, so there is no session table to
 * keep, expire or reconcile, and a request either carries everything it needs or is
 * refused.
 *
 * **The client has to speak it too.** A handshake-based client that opens with
 * `initialize` and speaks revisions only up to 2025-11-25 fails against this endpoint, by
 * design (Pi's built-in MCP is one: `pi-mcp-isolation-spike`). Claude Code's speaks it, and
 * Pi reaches bit through bit's own extension tools rather than MCP. Nothing is served for
 * earlier revisions — there is no fallback path to drift.
 *
 * **This module no longer serves.** It builds {@link mcpApplicationLayer} — tools,
 * handlers, protocol and the auth middleware — as routes on an ambient `HttpRouter`.
 * One listener carries those routes together with the policy route
 * (`http/controlPlane.ts`), so there is a single port and a single shutdown path. The
 * auth middleware is attached to the protocol layer rather than to the router, which is
 * what lets the two routes keep different postures on one port.
 *
 * ## Four endpoints, one per role, and why it is not one endpoint with a filter
 *
 * A worker attempt is offered `record_observation`, `record_asset` and `list_assets`; a
 * planner round is offered `create_exploration_intent`, `record_round_disposition`, the graph reads and
 * `list_harnesses`; a goal agent is offered `steer_planner`, `wake_planner` and reads (no
 * `end_goal`: ending a goal is the operator's), and **no `create_exploration_intent`**; the scope importer is offered `add_scope_entry`,
 * `record_imported_asset` and `read_scope`, and **nothing else is**. No role sees
 * another's (a goal agent has a scope read of its own, round uata: the same answer, its own
 * tool on its own path, and neither of the importer's writes). That is the slice-7 ruling extended to the fourth role, and the shape it takes
 * here is **one `McpServer` per path** — {@link MCP_PATH}, {@link PLANNER_MCP_PATH},
 * {@link GOAL_MCP_PATH}, {@link IMPORTER_MCP_PATH} — each with its own `Toolkit` and its own
 * auth middleware.
 *
 * The importer's exclusivity is the strongest claim of the four, because `add_scope_entry`
 * writes the list the agent is judged against. D13 permits it to the importer precisely
 * because the importer is a different role on a different endpoint that cannot test
 * anything — so a worker or planner that could reach it would not be a leak of a
 * convenience, it would be the defect the whole design is built to avoid.
 *
 * It is not a per-request filter over one toolkit because `effect/ai` does not offer one
 * that can see the caller. `McpServer.addTool` takes an `EnabledWhen` annotation whose
 * predicate is handed a *client profile* — protocol version, client capabilities, client
 * info — and nothing else (`effect/src/ai/McpServer.ts`, `isVisible`). It is a synchronous
 * predicate, so it cannot yield {@link McpInvocation}, and the credential is the only thing
 * that distinguishes a round from a worker. The alternative — a module-level "current
 * caller" the middleware sets — would be a mutable global read by concurrent requests,
 * which is not a thing to build an authority boundary on.
 *
 * **The boundary is still per grant, not per path**, which is what `plan/planSupervisor.ts`
 * said slice 7 would have to inherit. Each endpoint's middleware resolves the bearer *and*
 * checks the grant's tag against the role it serves: a round credential presented to the
 * worker endpoint is `401`, and an attempt credential presented to the planner endpoint is
 * `401`. So the path selects which toolkit is advertised and the grant decides whether the
 * request is served at all; knowing the planner URL buys nothing without a round
 * credential, and holding one buys nothing at the worker URL.
 *
 * That gives three independent layers over the same property, which is deliberate, because
 * DECISIONS.md §24.2 question 1 measured that the weakest of them is weaker than it looks:
 *
 * 1. **The directory.** On a harness whose MCP registration belongs to a *directory*, a
 *    worker in `targets/<id>/workspace/` sees only the workers' servers registered
 *    there, all of which point at the worker URL. A round's registration lives in
 *    `targets/<id>/planning/<roundId>/`, which is a sibling. §24.2 also showed what this
 *    does **not** do: two workers share one workspace and can use each other's
 *    credentials, so this layer separates roles and never worker from worker.
 * 2. **The path.** A worker that somehow learned the planner URL would have to be
 *    registered against it to reach it, and nothing registers a worker there.
 * 3. **The grant.** Even registered, its credential is an attempt's and the planner
 *    endpoint refuses it before protocol dispatch.
 *
 * And behind all three, the store's own authority paths refuse the write regardless of how
 * the call arrived — which is the layer slice 4 built and the one this does not replace.
 */
import { SessionTasks } from "../agent/sessionTasks";
import { apiPath, type PromptRole } from "@bit/contracts";
import { RETIRED_ROLE_TOOLS, ROLE_CALLER } from "@bit/prompts";
import { Context, Effect, Layer, Option, type Types } from "effect";
import {
  McpProtocol,
  McpSchema,
  McpServer,
  type Tool,
  type Toolkit,
} from "effect/ai";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";

import { McpCredentials, callerOf } from "./credentials";
import { placementGuideAnswer, type GuidedSessions } from "./placementGuide";
import {
  GoalBriefingCeiling,
  GoalPlanning,
  GoalToolkit,
  GoalToolkitLayer,
} from "./goalTools";
import { McpInvocation } from "./invocation";
import {
  PlannerHarnesses,
  PlannerToolkit,
  PlannerToolkitLayer,
} from "./plannerTools";
import { asksForTools, hiddenTools, toolsListedFor } from "./yoloTools";
import { FallbackToolkit, FallbackToolkitLayer } from "./fallbackTools";
import { EvaluatorToolkit, EvaluatorToolkitLayer } from "./evaluatorTools";
import {
  WorkerEvaluatorToolkit,
  WorkerEvaluatorToolkitLayer,
} from "./workerEvaluatorTools";
import { ImporterToolkit, ImporterToolkitLayer } from "./importerTools";
import { ChallengerToolkit, ChallengerToolkitLayer } from "./challengerTools";
import { ButlerToolkit, ButlerToolkitLayer } from "./butlerTools";
import { WorkerToolkit, WorkerToolkitLayer } from "./tools";
import { TriagerToolkit, TriagerToolkitLayer } from "./triagerTools";
import { ReviewerToolkit, ReviewerToolkitLayer } from "./reviewerTools";
import { ScopeImportProgress } from "../import/progress";
import type { CallerContext } from "../persistence/store";

export const SERVER_NAME = "bit-control-plane";
export const SERVER_VERSION = "0.1.0";
/**
 * Where a **worker attempt**'s MCP client connects. `record_observation` lives here.
 *
 * Still `MCP_PATH` rather than something role-named, because this is the path every
 * registration already written into a harness points at and renaming it would be a
 * compatibility break for no gain. What changed is that it now serves one role's toolkit
 * and refuses every other kind of credential.
 */
export const MCP_PATH = apiPath("mcp");
/**
 * Where a **planner round**'s MCP client connects.
 *
 * A sibling path rather than a sub-path of {@link MCP_PATH}: `effect/http`'s router
 * matches literal paths, and two routes where one is a prefix of the other is the kind of
 * thing that works until somebody adds a wildcard. `planner/mcp` reads as "the planner's
 * endpoint" rather than "a variant of the MCP endpoint", which is what it is.
 */
export const PLANNER_MCP_PATH = apiPath("planner/mcp");
/**
 * Where a round's **fallback main agent** connects (round fallback1): the main agent's
 * tools and `read_main_transcript`. Its credential is a round's too, so
 * the two endpoints tell them apart by the grant's `fallback` ({@link doorOf}).
 */
export const FALLBACK_MCP_PATH = apiPath("fallback/mcp");
/**
 * Where the **main agent evaluator** connects (round fallback1): `judge_main_agent` and
 * `read_main_transcript`. Exclusive for the triager's reason: its answer lets a main agent's
 * end stand, so no agent that plans a round can reach it.
 */
export const EVALUATOR_MCP_PATH = apiPath("evaluator/mcp");
/** Where the **worker evaluator** connects (round workerfb1): exclusive for the same reason. */
export const WORKER_EVALUATOR_MCP_PATH = apiPath("worker-evaluator/mcp");
/**
 * Where a **goal agent**'s MCP client connects. `steer_planner` and `wake_planner` live here.
 *
 * A third sibling path, for {@link PLANNER_MCP_PATH}'s reason. The three are peers rather
 * than a hierarchy because the roles are peers: no credential is a weaker form of another,
 * and a path that read as a sub-resource of the planner's would suggest the goal agent is a
 * kind of planner. It is the opposite — it is the thing that cannot write intents.
 */
export const GOAL_MCP_PATH = apiPath("goal/mcp");
/** A challenger stage's endpoint (goal-loop slice 4a): its own toolkit, its own credential. */
export const CHALLENGER_MCP_PATH = apiPath("challenger/mcp");
/**
 * The butler stage's endpoint (surface tree ST3b-1): `steer_attempt`, `stop_attempt`, the
 * channel tools and its reads, behind a credential minted for one round's butler.
 */
export const BUTLER_MCP_PATH = apiPath("butler/mcp");
/**
 * Where the **scope importer**'s MCP client connects. Its three tools live here (D13).
 *
 * A fourth sibling, for {@link PLANNER_MCP_PATH}'s reason, and the one whose exclusivity
 * is the most load-bearing of the four. `add_scope_entry` writes to the list the operator
 * is judged against; `DECISIONS.md` §5 names an agent widening its own scope as the defect
 * this whole model exists to avoid. The importer is allowed it because it is a different
 * role on a different endpoint, cannot test anything, and finishes before any goal exists
 * — and that argument holds only while a worker or planner genuinely cannot reach here.
 *
 * `importer/mcp` rather than `import/mcp`: the path names the role, as the other three do,
 * and `import` names the act.
 */
export const IMPORTER_MCP_PATH = apiPath("importer/mcp");
/**
 * Where a **triager**'s MCP client connects (findings loop F4): `submit_verdict`, and
 * nothing else. A sixth sibling, and exclusive for {@link IMPORTER_MCP_PATH}'s reason turned
 * round: this is the tool that accepts a worker's positive, so the endpoint refuses every
 * credential but a triage run's, and a triage run's credential opens no other endpoint.
 */
export const TRIAGER_MCP_PATH = apiPath("triager/mcp");
/**
 * Where a **report reviewer**'s MCP client connects (findings loop F6b-1): `read_finding`
 * and `submit_verdict`. Exclusive for the triager's reason: its verdict accepts a worker's
 * report, so only a review run's credential opens it, and that credential opens no other.
 */
export const REVIEWER_MCP_PATH = apiPath("reviewer/mcp");

/**
 * Authenticated MCP requests served, in total and per caller scope.
 *
 * The total is what it always was: enough to assert a worker really reached us.
 *
 * **The per-scope tally is new, and it is there to make one invisible failure visible.**
 * DECISIONS.md §24.2 caveat 1 measured that a registration can be connected and
 * *not yet callable*: the tool registry reloads behind a lock and a debounce, and in 3 of
 * 8 first prompts after a registration the model reported the tool was not exposed and
 * the endpoint saw no call. There is no API to read that registry, so a readiness check is
 * not available — what is available is the other side of the wire. If a round settles with
 * no disposition and this tally says its scope made **zero** requests, the round never had
 * its tools; if the tally is non-zero, the round had them and chose to say nothing. Those
 * are different facts about a planner and without this they are the same empty round.
 *
 * **Who reads it, and how far it goes.** `plan/planSupervisor.ts`'s `settle` calls
 * {@link countFor} on every settlement path and puts the figure on the
 * `a planner round settled` log line; when it is zero *and* the round recorded no
 * disposition it also logs a warning naming this caveat. `PlanRoundStopped` carries the
 * same figure for a stop. **It goes no further than that: it is not on the round row and
 * not on `plan.round.settled`.** The tally is in-process memory, so a restart forgets it
 * and a durable field would be null for every round a startup sweep settles — which is
 * why the distinction is available to an operator reading logs at the moment it matters
 * and is not recoverable from the rows afterwards. An earlier version of this comment
 * described the diagnostic without anything reading the counter at all; a review found
 * that, and this paragraph is the correction.
 *
 * Keyed by caller scope rather than by round id because the scope is what the middleware
 * has in hand (`callerOf(grant).callerScope`) and it names exactly one caller of exactly
 * one kind — `<targetId>/round/<roundId>` for a round. Counted after the bearer resolves,
 * so an unauthenticated probe cannot move anybody's number.
 *
 * In memory and unbounded for the life of the process, like the credential registry
 * itself: one entry per caller that has ever called, which is bounded by the work this
 * process has actually done.
 */
export class McpCallCounter extends Context.Service<
  McpCallCounter,
  {
    readonly increment: (callerScope: string) => Effect.Effect<void>;
    readonly count: Effect.Effect<number>;
    /** How many authenticated requests one caller scope has made. Zero if none. */
    readonly countFor: (callerScope: string) => Effect.Effect<number>;
  }
>()("bit/mcp/McpCallCounter") {
  static readonly layer = Layer.sync(McpCallCounter, () => {
    let calls = 0;
    const byScope = new Map<string, number>();
    return McpCallCounter.of({
      increment: (callerScope) =>
        Effect.sync(() => {
          calls += 1;
          byScope.set(callerScope, (byScope.get(callerScope) ?? 0) + 1);
        }),
      count: Effect.sync(() => calls),
      countFor: (callerScope) =>
        Effect.sync(() => byScope.get(callerScope) ?? 0),
    });
  });
}

/**
 * What a call of a tool this endpoint's role once had is answered (surface tree ST3b-1), by
 * the caller kind the endpoint serves: `@bit/prompts`' {@link RETIRED_ROLE_TOOLS}, keyed
 * through {@link ROLE_CALLER}.
 */
const RETIRED_TOOLS: Readonly<
  Partial<Record<Door, Readonly<Record<string, string>>>>
> = Object.fromEntries(
  Object.entries(RETIRED_ROLE_TOOLS).flatMap(([role, tools]) => {
    const tag = ROLE_CALLER[role as PromptRole];
    return tag === undefined || tools === undefined ? [] : [[tag, tools]];
  }),
);

/**
 * The answer to a `tools/call` naming a tool the endpoint's role no longer has, or
 * `undefined` for any other request.
 *
 * **Why this is not a tool.** An endpoint serves exactly its role's list, and the registry
 * answers a name outside it "Tool 'x' not found" — the same lookup lists and calls a tool
 * (`effect/src/ai/internal/mcpCore.ts`, `isVisible` in both), so a tool cannot be callable
 * and unlisted. A retired name is answered here instead, after the credential resolved and
 * before protocol dispatch: an ordinary tool **result** with `isError`, which a model reads
 * as a refusal with a reason, where "not found" reads as a typo to retry.
 *
 * **Who can reach it.** Both harnesses take a session's tool list from this server when the
 * session loads, and a credential does not outlive the process that minted it — so a
 * session that listed `steer_attempt` under an older build cannot present a credential this
 * build accepts. What reaches this is a session that names the tool from memory: a model
 * that carries the name from its prompt history, or a harness that passes an unlisted name
 * through. It is the sentence that case reads, not a boundary: nothing is steered or
 * stopped either way.
 */
export const retiredToolAnswer = (
  retired: Readonly<Record<string, string>>,
  body: unknown,
):
  | {
      readonly name: string;
      readonly response: Readonly<Record<string, unknown>>;
    }
  | undefined => {
  if (typeof body !== "object" || body === null || Array.isArray(body))
    return undefined;
  const call = body as {
    readonly method?: unknown;
    readonly id?: unknown;
    readonly params?: unknown;
  };
  if (call.method !== "tools/call") return undefined;
  // A notification carries no id and gets no answer; nothing to say to it.
  if (typeof call.id !== "string" && typeof call.id !== "number")
    return undefined;
  const name =
    typeof call.params === "object" && call.params !== null
      ? (call.params as { readonly name?: unknown }).name
      : undefined;
  if (typeof name !== "string" || !Object.hasOwn(retired, name))
    return undefined;
  return {
    name,
    response: {
      jsonrpc: "2.0",
      id: call.id,
      result: {
        content: [{ type: "text", text: retired[name] }],
        isError: true,
      },
    },
  };
};

/**
 * The paging arguments a read does not take, each with the one it does (Follow-ups D,
 * RV-N1). An argument a tool's parameters do not name is dropped by the decoder, so a
 * `cursor:` or `next_after:` sent to a list read answered its first page again, as if the
 * call had worked. The names are the ones an answer carries (`cursor`, `next_after`) or
 * another read takes (`since`, `after`).
 */
const NODE_READ_MISNAMED = {
  cursor: "since",
  after: "since",
  next_after: "since",
};
const LIST_READ_MISNAMED = {
  cursor: "after",
  next_after: "after",
  since: "after",
};
export const MISNAMED_ARGUMENTS: Readonly<
  Record<string, Readonly<Record<string, string>>>
> = {
  read_node_observations: NODE_READ_MISNAMED,
  read_ancestor_observations: NODE_READ_MISNAMED,
  list_intents: LIST_READ_MISNAMED,
  list_observations: LIST_READ_MISNAMED,
  list_open_questions: LIST_READ_MISNAMED,
  read_surface: { cursor: "after", next_after: "after", since: "after" },
};

/**
 * The answer to a `tools/call` of a read that sends a paging argument under a name it does
 * not take ({@link MISNAMED_ARGUMENTS}), or `undefined` for any other request: a tool
 * result with `isError`, the read's refusal shape, naming the argument to send instead.
 * Nothing is read.
 */
export const misnamedArgumentAnswer = (
  body: unknown,
):
  | {
      readonly name: string;
      readonly argument: string;
      readonly response: Readonly<Record<string, unknown>>;
    }
  | undefined => {
  if (typeof body !== "object" || body === null || Array.isArray(body))
    return undefined;
  const call = body as {
    readonly method?: unknown;
    readonly id?: unknown;
    readonly params?: unknown;
  };
  if (call.method !== "tools/call") return undefined;
  if (typeof call.id !== "string" && typeof call.id !== "number")
    return undefined;
  const params =
    typeof call.params === "object" && call.params !== null
      ? (call.params as {
          readonly name?: unknown;
          readonly arguments?: unknown;
        })
      : undefined;
  const name = params?.name;
  if (typeof name !== "string" || !Object.hasOwn(MISNAMED_ARGUMENTS, name))
    return undefined;
  const args = params?.arguments;
  if (typeof args !== "object" || args === null || Array.isArray(args))
    return undefined;
  const misnamed = MISNAMED_ARGUMENTS[name] ?? {};
  const argument = Object.keys(args).find((key) =>
    Object.hasOwn(misnamed, key),
  );
  if (argument === undefined) return undefined;
  const right = misnamed[argument] ?? "";
  // What the read answers its place in: read_surface `next_after`, every other `cursor`.
  const answered = name === "read_surface" ? "next_after" : "cursor";
  const detail = `${name} takes no ${argument} argument: it takes ${right}. ${
    argument === answered
      ? `The ${answered} its answer gives goes back as ${right}: send the same call with ${right} in place of ${argument}.`
      : `Send the same call with ${right} in place of ${argument}.`
  } Nothing was read.`;
  return {
    name,
    argument,
    response: {
      jsonrpc: "2.0",
      id: call.id,
      result: {
        content: [
          { type: "text", text: JSON.stringify({ reason: "invalid", detail }) },
        ],
        isError: true,
      },
    },
  };
};

const bearerOf = (header: string | undefined): string =>
  header !== undefined && header.toLowerCase().startsWith("bearer ")
    ? header.slice(7).trim()
    : "";

/** Which endpoint a caller belongs at: its kind, and a fallback main agent's its own. */
type Door = CallerContext["_tag"] | "fallback";

const doorOf = (caller: CallerContext): Door =>
  caller._tag === "round" && caller.fallback === true
    ? "fallback"
    : caller._tag;

/** How a refused request is described in a log line, per kind of caller. */
const ROLE_NAMES: Readonly<Record<Door, string>> = {
  attempt: "a worker attempt",
  round: "a planner round",
  fallback: "a planner round's fallback main agent",
  challenger: "a challenger stage of a planner round",
  butler: "the butler stage of a planner round",
  evaluator: "the evaluator of a planner round's main agent",
  worker_evaluator: "the evaluator of a worker's attempt",
  goal: "a goal agent",
  importer: "the scope importer",
  triager: "a triager's run",
  reviewer: "a report reviewer's run",
};

/**
 * Resolves the presented credential into the caller it authenticates, or refuses the
 * request outright.
 *
 * Note what this does *not* do: there is no fallback identity, and no path where a
 * missing credential produces an empty tool list instead of a refusal. An agent that
 * silently loses the toolkit is far harder to diagnose than one that gets a 401.
 *
 * **A grant of any of the three kinds resolves here, and {@link callerOf} is what turns
 * it into the right caller** — a worker attempt, a planner round or a goal agent, tagged,
 * with the credential's own bookkeeping (`issuedAt`, `expiresAt`) dropped. Nothing
 * downstream decides what kind of caller it has by looking at which fields are present:
 * it reads the tag.
 *
 * ## `serves` is the second half of the boundary
 *
 * Each endpoint is built with the one caller kind it serves, and a resolved grant of any
 * other kind is refused `401` **before protocol dispatch** — so a worker credential
 * presented to the planner endpoint does not get a tool list, an `initialize`, or the
 * knowledge that the path exists. This is what keeps the tool surface a function of the
 * *grant* and not merely of the URL: the path chooses which toolkit is advertised, and
 * this check is why reaching the right path with the wrong credential gets nothing.
 *
 * The refusal is deliberately the **same `401` with the same body** as an unknown token.
 * A distinct status or sentence for "valid credential, wrong endpoint" would tell a caller
 * that the credential it holds is real, which is a fact a caller at the wrong door has no
 * business learning. The distinction is in the log, where the operator is.
 *
 * It is *not* a substitute for the store's authority paths, which still refuse a caller of
 * the wrong kind for the write attempted. Those cover the writes; this covers the door.
 */
const authMiddlewareFor = (
  serves: Door,
  options?: { readonly placementGuide?: GuidedSessions | undefined },
) =>
  HttpRouter.middleware<{ provides: McpInvocation }>()(
    Effect.gen(function* () {
      const credentials = yield* McpCredentials;
      const counter = yield* McpCallCounter;
      // The worker sessions answered with the placement guide (`mcp/placementGuide.ts`): the
      // process's one set, handed in, which the run supervisor re-arms on a compaction.
      const guided = serves === "attempt" ? options?.placementGuide : undefined;
      return Effect.fnUntraced(function* (
        httpEffect: Effect.Effect<
          HttpServerResponse.HttpServerResponse,
          Types.unhandled,
          McpInvocation
        >,
      ) {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const token = bearerOf(request.headers["authorization"]);
        const grant =
          token === "" ? undefined : yield* credentials.resolve(token);
        if (grant === undefined) {
          yield* Effect.logWarning("refused an MCP request", {
            serves,
            reason:
              token === "" ? "missing_bearer_token" : "unknown_or_expired",
          });
          return HttpServerResponse.text("unauthorized", { status: 401 });
        }
        const door = doorOf(grant);
        if (door !== serves) {
          yield* Effect.logWarning(
            "refused an MCP request: the credential is not this endpoint's role",
            {
              serves,
              presented: door,
              callerScope: grant.callerScope,
              detail: `this endpoint serves ${ROLE_NAMES[serves]} and the credential is ${ROLE_NAMES[door]}`,
            },
          );
          return HttpServerResponse.text("unauthorized", { status: 401 });
        }
        const caller = callerOf(grant);
        yield* counter.increment(caller.callerScope);
        // A tool this role no longer has is answered here (see `retiredToolAnswer`), and a
        // read sent a paging argument under a name it does not take
        // (`misnamedArgumentAnswer`). The body read is cached on the request, so the
        // transport reads the same text after.
        if (request.method === "POST") {
          const body = yield* Effect.option(request.json);
          const retired = RETIRED_TOOLS[serves];
          const answer =
            Option.isSome(body) && retired !== undefined
              ? retiredToolAnswer(retired, body.value)
              : undefined;
          if (answer !== undefined) {
            yield* Effect.logWarning(
              "refused a call of a tool this endpoint's role no longer has",
              { serves, tool: answer.name, callerScope: caller.callerScope },
            );
            return HttpServerResponse.jsonUnsafe(answer.response);
          }
          const misnamed = Option.isSome(body)
            ? misnamedArgumentAnswer(body.value)
            : undefined;
          if (misnamed !== undefined) {
            yield* Effect.logInfo(
              "refused a read sent a paging argument it does not take",
              {
                serves,
                tool: misnamed.name,
                argument: misnamed.argument,
                callerScope: caller.callerScope,
              },
            );
            return HttpServerResponse.jsonUnsafe(misnamed.response);
          }
          // A worker session's first record_observation, whatever its arguments, is
          // answered with the placement guide and records nothing (`mcp/placementGuide.ts`).
          const guide =
            guided !== undefined &&
            caller._tag === "attempt" &&
            Option.isSome(body)
              ? placementGuideAnswer(guided, caller, body.value)
              : undefined;
          if (guide !== undefined) {
            yield* Effect.logInfo(
              "answered a worker session's first record_observation with the placement guide; nothing was recorded",
              { serves, callerScope: caller.callerScope },
            );
            return HttpServerResponse.jsonUnsafe(guide);
          }
        }
        const answered = Effect.provideService(
          httpEffect,
          McpInvocation,
          caller,
        );
        // A round's list follows whether it opened in YOLO mode (`mcp/yoloTools.ts`).
        const listing =
          request.method === "POST" && hiddenTools(caller).length > 0
            ? yield* Effect.option(request.json)
            : Option.none<unknown>();
        return Option.isSome(listing) && asksForTools(listing.value)
          ? yield* Effect.flatMap(answered, (response) =>
              toolsListedFor(caller, response),
            )
          : yield* answered;
      });
    }),
  ).layer;

/**
 * **The one answer form of every bit tool: its JSON, once, in one text block** (ST3c, item
 * 11; ST2 review 2 F2, review 3 R6 and R8).
 *
 * `McpServer.registerToolkit` advertises each tool's success schema as its `outputSchema`
 * and writes a success twice: as `structuredContent`, and again as its JSON in
 * `content[0].text` (`effect/src/ai/McpServer.ts`, `toolResultContent`). Each harness read
 * one half — Claude Code `structuredContent`, Pi's bit extension the text — so the wire
 * carried every answer twice (`read_surface` on 3,611 nodes: 243 KB of JSON in a 493 KB
 * answer). ST2 then sent `read_surface` as `structuredContent` alone, which a client that
 * reads only `content` cannot see at all.
 *
 * So every tool now says no `outputSchema` and answers with `content` alone:
 * - **Sent once.** One copy of the JSON, the same bytes the text half always carried.
 * - **Every client reads it.** `content` is the one field of a tool result that every MCP
 *   client reads. MCP's "SHOULD also return the serialized JSON in a text block" applies to
 *   structured results. A server MUST send `structuredContent` only for a tool that
 *   declares an `outputSchema`, and Claude Code's client enforces that. A tool that
 *   declares none answers in text and conforms.
 * - **Claude Code** gives the model the text, and that text is what its inline limit
 *   counts (`agent/sessionTasks.ts`). **Pi's extension** (`piBitTools.extension.ts`)
 *   prints the text, as it always did.
 *
 * A refusal is untouched: it has only ever been text, with `isError`.
 */
const textOnlyTool = (tool: McpSchema.Tool): McpSchema.Tool => {
  if (tool.outputSchema === undefined) return tool;
  // The spread is meant: a copy of the tool's own fields, without its output schema.
  // oxlint-disable-next-line typescript/no-misused-spread
  return new McpSchema.Tool({ ...tool, outputSchema: undefined });
};

/** A result with its `structuredContent` dropped: the text block already holds its JSON. */
export const textOnlyResult = <A>(result: A): A | McpSchema.CallToolResult =>
  result instanceof McpSchema.CallToolResult &&
  result.structuredContent !== undefined
    ? // The spread is meant: it takes the result's own fields, and the constructor it is
      // handed to makes a CallToolResult of them again — a copy without the structured half.
      // oxlint-disable-next-line typescript/no-misused-spread
      new McpSchema.CallToolResult({ ...result, structuredContent: undefined })
    : result;

/**
 * `McpServer.toolkit`, with the text-only form ({@link textOnlyResult}) applied where a tool is added to the
 * registry. The same shared `McpServer.layer` value underneath, which is what
 * {@link roleEndpoint}'s `Layer.fresh` relies on.
 */
const toolkitRegistration = <Tools extends Record<string, Tool.Any>>(
  toolkit: Toolkit.Toolkit<Tools>,
) =>
  Layer.effectDiscard(
    Effect.gen(function* () {
      const registry = yield* McpServer.McpServer;
      return yield* McpServer.registerToolkit(toolkit).pipe(
        Effect.provideService(
          McpServer.McpServer,
          McpServer.McpServer.of({
            ...registry,
            addTool: (options) =>
              registry.addTool({
                ...options,
                tool: textOnlyTool(options.tool),
                handle: (payload) =>
                  Effect.map(options.handle(payload), textOnlyResult),
              }),
          }),
        ),
      );
    }),
  ).pipe(Layer.provide(McpServer.McpServer.layer));

/**
 * `McpInvocation` is a per-request service, so it cannot be in a registration layer's
 * requirements — the auth middleware provides it on each request instead. Same
 * assertion, and the same reason, as T3Code's `toolkitRegistration`
 * (`apps/server/src/mcp/McpHttpServer.ts:777-782`), now made four times because there are
 * four toolkits.
 */
const workerRegistration = toolkitRegistration(WorkerToolkit);
const workerRegistered = workerRegistration as Layer.Layer<
  never,
  never,
  Exclude<Layer.Services<typeof workerRegistration>, McpInvocation>
>;

const plannerRegistration = toolkitRegistration(PlannerToolkit);
const plannerRegistered = plannerRegistration as Layer.Layer<
  never,
  never,
  Exclude<Layer.Services<typeof plannerRegistration>, McpInvocation>
>;

const fallbackRegistration = toolkitRegistration(FallbackToolkit);
const fallbackRegistered = fallbackRegistration as Layer.Layer<
  never,
  never,
  Exclude<Layer.Services<typeof fallbackRegistration>, McpInvocation>
>;

const evaluatorRegistration = toolkitRegistration(EvaluatorToolkit);
const evaluatorRegistered = evaluatorRegistration as Layer.Layer<
  never,
  never,
  Exclude<Layer.Services<typeof evaluatorRegistration>, McpInvocation>
>;

const workerEvaluatorRegistration = toolkitRegistration(WorkerEvaluatorToolkit);
const workerEvaluatorRegistered = workerEvaluatorRegistration as Layer.Layer<
  never,
  never,
  Exclude<Layer.Services<typeof workerEvaluatorRegistration>, McpInvocation>
>;

const challengerRegistration = toolkitRegistration(ChallengerToolkit);
const challengerRegistered = challengerRegistration as Layer.Layer<
  never,
  never,
  Exclude<Layer.Services<typeof challengerRegistration>, McpInvocation>
>;

const butlerRegistration = toolkitRegistration(ButlerToolkit);
const butlerRegistered = butlerRegistration as Layer.Layer<
  never,
  never,
  Exclude<Layer.Services<typeof butlerRegistration>, McpInvocation>
>;

const goalRegistration = toolkitRegistration(GoalToolkit);
const goalRegistered = goalRegistration as Layer.Layer<
  never,
  never,
  Exclude<Layer.Services<typeof goalRegistration>, McpInvocation>
>;

const triagerRegistration = toolkitRegistration(TriagerToolkit);
const triagerRegistered = triagerRegistration as Layer.Layer<
  never,
  never,
  Exclude<Layer.Services<typeof triagerRegistration>, McpInvocation>
>;

const reviewerRegistration = toolkitRegistration(ReviewerToolkit);
const reviewerRegistered = reviewerRegistration as Layer.Layer<
  never,
  never,
  Exclude<Layer.Services<typeof reviewerRegistration>, McpInvocation>
>;

const importerRegistration = toolkitRegistration(ImporterToolkit);
const importerRegistered = importerRegistration as Layer.Layer<
  never,
  never,
  Exclude<Layer.Services<typeof importerRegistration>, McpInvocation>
>;

/**
 * One role's endpoint: its toolkit, on its path, behind its own auth.
 *
 * ## `Layer.fresh` around the whole pair is load-bearing, and two wrong versions of it
 * both failed in ways worth recording
 *
 * `McpServer.layerHttp` ends in `Layer.provideMerge(McpServer.layer)` and
 * `McpServer.toolkit` ends in `Layer.provide(McpServer.layer)` — the **same shared layer
 * value** in both. Layer memoisation is by reference within one build, so:
 *
 * - **With no `fresh` at all**, both roles' registrations and both transports resolved to
 *   one `McpServer`: one registry, one tool list, seven tools on both paths. The role split
 *   existed only in the auth middleware, which is exactly the half-measure this slice is
 *   supposed to remove. The test asserting a worker is offered `record_observation` and
 *   nothing else is what found it.
 * - **With `fresh` on the transport alone**, the transport got a *new* `McpServer` and each
 *   registration kept the shared one, so both paths served an **empty** tool list. The same
 *   test found that too, one line later.
 *
 * So it wraps the pair. `Layer.fresh` rebuilds its argument against a brand-new memo map
 * (`effect/src/Layer.ts`: `self.build(makeMemoMapUnsafe(), scope)`), and the pair is
 * exactly the graph that must be per-role: the registration, the transport, the protocol
 * runtime and the auth middleware. Everything this endpoint *requires* — the ambient
 * `HttpRouter`, `McpCredentials`, `McpCallCounter`, the toolkit's own services — is
 * provided from **outside** the fresh boundary and arrives as context rather than being
 * rebuilt, which is what keeps both endpoints on one router and one credential registry.
 *
 * The cost is one server fiber and one notification queue per role, which is what two
 * independent MCP servers on one listener costs.
 *
 * `Layer.provide` rather than `provideMerge`, so this layer's output is `never`: merging
 * `McpServer` out of both would be ambiguous and, worse, would invite a caller to add a
 * tool to "the" registry when there are two.
 */
const roleEndpoint = <RIn>(options: {
  readonly path: HttpRouter.PathInput;
  readonly serves: Door;
  readonly registration: Layer.Layer<never, never, RIn>;
  readonly placementGuide?: GuidedSessions | undefined;
}) =>
  options.registration
    .pipe(
      Layer.provide(
        McpServer.layerHttp({
          name: SERVER_NAME,
          version: SERVER_VERSION,
          path: options.path,
          protocols: [McpProtocol.v2026_07_28],
        }).pipe(
          Layer.provide(
            authMiddlewareFor(options.serves, {
              placementGuide: options.placementGuide,
            }),
          ),
        ),
      ),
    )
    .pipe(Layer.fresh);

/**
 * The whole MCP application: four endpoints, their tools, handlers, protocol and auth.
 *
 * A function rather than a constant because the planner's `list_harnesses` needs the
 * harness catalogue, and that has to be **passed in as a value**. The reason is on
 * `main.ts`'s `endpoint`: this layer is built inside `HttpRouter.toWebHandler`'s own memo
 * map, so anything *provided to* it is built a second time — for `HarnessResolver` that
 * would mean a second set of built harnesses. {@link PlannerHarnesses} is the small, credential-free reduction that crosses
 * the boundary instead, and {@link PlannerHarnesses.none} is the honest default for a
 * server that configures no harness.
 */
export const mcpApplicationLayer = (options?: {
  readonly harnesses?: Layer.Layer<PlannerHarnesses> | undefined;
  /**
   * The two planning operations the goal agent's tools reach, as an already-built value.
   *
   * Passed in rather than required for {@link PlannerHarnesses}' reason, and the cost of
   * getting it wrong is higher: this layer is built inside `HttpRouter.toWebHandler`'s own
   * memo map, so a `PlanSupervisor` *required* here would be built a second time — a second
   * fiber map, a second set of goal claims, and two processes' worth of supervision inside
   * one process. {@link GoalPlanning.unavailable} is the honest default for a server with
   * no harness.
   */
  readonly planning?: Layer.Layer<GoalPlanning> | undefined;
  /**
   * The ceiling `get_goal_briefing` bounds its read by, from `GOAL_BRIEFING_MAX_CHARS`.
   *
   * A third value across this boundary, and the reason it is here rather than read inside
   * the toolkit is the reason the other two are: `main.ts` is the one place this process's
   * configuration is read. Omitted, the toolkit uses
   * {@link GoalBriefingCeiling.default} — which is what every other call site falls back to
   * for an operator who has configured nothing, and is therefore a true answer rather than
   * a convenient one.
   */
  readonly briefingCeiling?: Layer.Layer<GoalBriefingCeiling> | undefined;
  /**
   * The registry the importer's tool calls are recorded into, as an already-built value.
   *
   * A fourth value across this boundary, for {@link planning}'s reason and with a failure
   * that is quiet in the same way: the "Loading the scope" panel reads this registry
   * through the browser API, and the importer's toolkit writes to it. If it were
   * *required* here it would be built a second time inside `HttpRouter.toWebHandler`'s own
   * memo map, and the two halves would be looking at different maps — so every call would
   * land, every entry would be written, and the panel would show an import that had made
   * no calls at all. Nothing would fail; the receipt would just be blank.
   *
   * Omitted, {@link ScopeImportProgress.none} answers every read `undefined`, which the
   * browser route reports as `ScopeImportNotFound`. That is the honest default for a
   * server with no harness, because such a server starts no imports.
   */
  readonly scopeImports?: Layer.Layer<ScopeImportProgress> | undefined;
  /**
   * The run supervisor and the harness resolver, as built values (goal-loop slice 5a): the
   * main agent's `steer_attempt` delivers through the supervisor, and `read_attempt` reads a
   * transcript through the resolver. Handed across the router's memo-map boundary for the
   * reason `planning` is — a second supervisor would steer nothing. Absent in tests that do
   * not need them: the tools then say no worker runs here.
   */
  /**
   * The worker chain's services the planner's tools read, each optionally: the run
   * supervisor's steer (`WorkerSteering`) and stop (`WorkerStopping`, slice 6c), the goal
   * loop's signals (`LoopSignals`) and the resolver. Any subset of them: typed as a layer
   * that provides nothing the tools *require*, since every one is read with `serviceOption`.
   */
  readonly workers?: Layer.Layer<never> | undefined;
  /**
   * Every live session's task and write gate (goal port slice F), as the built instance the
   * supervisors register into — `bit_read_task` and every gated write read it. Handed across
   * for `planning`'s reason: a second registry would hold no session, so every gate would
   * be open and every task unreadable. Absent: {@link SessionTasks.none}.
   */
  readonly tasks?: Layer.Layer<SessionTasks> | undefined;
  /**
   * The placement guide's guided set (`mcp/placementGuide.ts`), as the built value the run
   * supervisor re-arms, for `tasks`' reason: a set built inside the router's memo map would
   * be one no compaction clears. Given, a worker session's first `record_observation` is
   * answered with the guide and records nothing; absent, no guide, so a test that records
   * first thing records.
   */
  readonly placementGuide?: GuidedSessions | undefined;
}) =>
  Layer.mergeAll(
    roleEndpoint({
      path: MCP_PATH,
      serves: "attempt",
      placementGuide: options?.placementGuide,
      registration: workerRegistered.pipe(
        Layer.provide(WorkerToolkitLayer),
        Layer.provide(options?.workers ?? Layer.empty),
        Layer.provide(options?.tasks ?? SessionTasks.none),
      ),
    }),
    roleEndpoint({
      path: PLANNER_MCP_PATH,
      serves: "round",
      registration: plannerRegistered.pipe(
        Layer.provide(PlannerToolkitLayer),
        Layer.provide(options?.harnesses ?? PlannerHarnesses.none),
        Layer.provide(options?.workers ?? Layer.empty),
        Layer.provide(options?.tasks ?? SessionTasks.none),
      ),
    }),
    /**
     * A round's fallback main agent (round fallback1): the same services as the main
     * agent's. `fallbackStage.test.ts` reads `tools/list` off this path and drives each of
     * the two credentials at the other's.
     */
    roleEndpoint({
      path: FALLBACK_MCP_PATH,
      serves: "fallback",
      registration: fallbackRegistered.pipe(
        Layer.provide(FallbackToolkitLayer),
        Layer.provide(options?.harnesses ?? PlannerHarnesses.none),
        Layer.provide(options?.workers ?? Layer.empty),
        Layer.provide(options?.tasks ?? SessionTasks.none),
      ),
    }),
    /** The main agent evaluator's endpoint (round fallback1): its answer and its one read. */
    roleEndpoint({
      path: EVALUATOR_MCP_PATH,
      serves: "evaluator",
      registration: evaluatorRegistered.pipe(
        Layer.provide(EvaluatorToolkitLayer),
        Layer.provide(options?.workers ?? Layer.empty),
      ),
    }),
    /** The worker evaluator's endpoint (round workerfb1): the same two, on one attempt. */
    roleEndpoint({
      path: WORKER_EVALUATOR_MCP_PATH,
      serves: "worker_evaluator",
      registration: workerEvaluatorRegistered.pipe(
        Layer.provide(WorkerEvaluatorToolkitLayer),
        Layer.provide(options?.workers ?? Layer.empty),
      ),
    }),
    /**
     * The goal agent's endpoint.
     *
     * The third `Layer.fresh` pair, and the trap this module's header records applies to it
     * exactly as to the other two: without `fresh` around the registration-and-transport
     * pair all three paths would serve one merged toolkit, and with `fresh` on the
     * transport alone all three would serve an empty one.
     *
     * **What catches either is `plannerTools.test.ts` and `goalTools.test.ts`**, each of
     * which reads `tools/list` off its own endpoint and asserts the whole list. Not
     * `server.test.ts`: that file drives {@link MCP_PATH} only and never names the other
     * two paths, so it would pass with all three toolkits merged. An earlier version of
     * this comment named it, which is the kind of claim that makes a protection look
     * tested when the test is somewhere else.
     */
    roleEndpoint({
      path: CHALLENGER_MCP_PATH,
      serves: "challenger",
      registration: challengerRegistered.pipe(
        Layer.provide(ChallengerToolkitLayer),
        Layer.provide(options?.tasks ?? SessionTasks.none),
      ),
    }),
    /**
     * The butler's endpoint (surface tree ST3b-1). Its steer and stop go through the run
     * supervisor, handed across in `workers` as the planner's did; the planner endpoint
     * keeps `workers` for `read_attempt`'s resolver and the loop's signals.
     * `plannerTools.test.ts` reads `tools/list` off this path and drives this credential at
     * the others.
     */
    roleEndpoint({
      path: BUTLER_MCP_PATH,
      serves: "butler",
      registration: butlerRegistered.pipe(
        Layer.provide(ButlerToolkitLayer),
        Layer.provide(options?.workers ?? Layer.empty),
        Layer.provide(options?.tasks ?? SessionTasks.none),
      ),
    }),
    roleEndpoint({
      path: GOAL_MCP_PATH,
      serves: "goal",
      registration: goalRegistered.pipe(
        Layer.provide(GoalToolkitLayer),
        Layer.provide(options?.planning ?? GoalPlanning.unavailable),
        Layer.provide(options?.briefingCeiling ?? GoalBriefingCeiling.default),
        // `read_attempt`'s transcript (slice 6a), through the resolver the workers' tools use.
        Layer.provide(options?.workers ?? Layer.empty),
        Layer.provide(options?.tasks ?? SessionTasks.none),
      ),
    }),
    /**
     * The scope importer's endpoint: `add_scope_entry`, `record_imported_asset`,
     * `read_scope`, and nothing else anywhere else (D13) — the two writes on this path
     * only; the goal endpoint has a read of the same name and answer (round uata).
     *
     * The fourth `Layer.fresh` pair. This module's header records what happens without it
     * — one merged toolkit on every path — and that failure mode is worse here than for
     * the other three, because the tool it would leak is the one that writes to the
     * authorization boundary. A worker offered `add_scope_entry` is the exact defect
     * `DECISIONS.md` §5 identifies in ScopeWeaver's `AddAutoScope`, and it would arrive
     * not as a decision but as a layer that was not wrapped.
     *
     * `importerTools.test.ts` reads `tools/list` off this path and off the other three, and
     * drives this credential at theirs, which is what catches it.
     */
    roleEndpoint({
      path: IMPORTER_MCP_PATH,
      serves: "importer",
      registration: importerRegistered.pipe(
        Layer.provide(ImporterToolkitLayer),
        Layer.provide(options?.scopeImports ?? ScopeImportProgress.none),
      ),
    }),
    /**
     * The triager's endpoint (findings loop F4): `submit_verdict` alone. The sixth
     * `Layer.fresh` pair; `triagerTools.test.ts` reads `tools/list` off this path and
     * drives this credential at the others. Its handler reads the triage service from
     * `workers`, as the worker's `record_observation` does.
     */
    roleEndpoint({
      path: TRIAGER_MCP_PATH,
      serves: "triager",
      registration: triagerRegistered.pipe(
        Layer.provide(TriagerToolkitLayer),
        Layer.provide(options?.workers ?? Layer.empty),
      ),
    }),
    /**
     * The report reviewer's endpoint (findings loop F6b-1): `read_finding` and
     * `submit_verdict`. The seventh pair; its handler reads the review service from
     * `workers`, as the triager's reads the triage service.
     */
    roleEndpoint({
      path: REVIEWER_MCP_PATH,
      serves: "reviewer",
      registration: reviewerRegistered.pipe(
        Layer.provide(ReviewerToolkitLayer),
        Layer.provide(options?.workers ?? Layer.empty),
      ),
    }),
  );
