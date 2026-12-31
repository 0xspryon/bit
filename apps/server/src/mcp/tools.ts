/**
 * The worker attempt's toolkit: `record_observation` and `record_asset`.
 *
 * **This file used to be "the domain toolkit" and is now one role's.** It held a single
 * global `Toolkit`, which meant the tool surface was the same whatever credential was
 * presented: a planner round's session could list `record_observation` and have every
 * call refused by `store.recordObservation`'s authority path. The authority boundary was
 * never the gap — the tool *list* was. `mcp/plannerTools.ts` holds the round's toolkit and
 * `mcp/server.ts` binds each to its own endpoint, so from here on a caller is offered the
 * tools its authority covers and is refused at the door if it presents the wrong kind of
 * credential for the endpoint it reached.
 *
 * ## Why `record_asset` is here and on no other endpoint
 *
 * The target-scope design's D9 settles it on the schema rather than on taste.
 * `store.recordAsset` opens with `attemptCallerOrFail`, and migration `0010` makes
 * `asset_discoveries.intent_id` and `.attempt_id` `NOT NULL` with real foreign keys to
 * `intents` and `attempts`. A planner round has neither and a goal conversation has
 * neither, so registering this tool on those endpoints would not be a registration — it
 * would be a schema change plus a relaxation of the discovery-provenance invariant that
 * `0010`'s own commentary argues for. A discovery that cannot say which attempt found it
 * is not provenance.
 *
 * Both tools are defined once, as Effect `Tool`s over the canonical wire schemas from
 * `@bit/contracts`. Three things follow from that and used to be three separate
 * hand-maintained artefacts:
 *
 * - The advertised `inputSchema` is **derived** from the schema
 *   (`Schema.toJsonSchemaDocument` under the hood, `effect/src/ai/Tool.ts:1772-1804`),
 *   so an advertised field name is by construction a field the decoder accepts. The
 *   earlier claim that Effect 4.0.5 ships no Schema → JSON Schema conversion was simply
 *   wrong; see DECISIONS.md §16 for the correction.
 * - Arguments arrive **decoded**: snake_case on the wire, camelCase in the handler, with
 *   a typed JSON-RPC `-32602` on malformed input. No handwritten key-by-key mapper.
 * - The result is encoded through `RecordObservationResultWire`, so the worker reads
 *   snake_case fields consistent with what it sent.
 *
 * The description is part of the contract a worker reads, so it states the rules the
 * schema cannot: outcome is relative to `tested_claim` alone, a technical failure is
 * inconclusive, and provenance is not the worker's to supply.
 */
import { SessionTasks } from "../agent/sessionTasks";
import {
  ProposeConstraint,
  ReadConstraints,
  constraintRefused,
  proposeConstraintFor,
  readConstraintsHandler,
} from "./constraintTools";
import { ReadFacts, readFactsHandler } from "./factTools";
import { ReadFinding, readFindingHandler } from "./findingTools";
import {
  AwaitReportVerdict,
  SubmitReport,
  reportHandlers,
} from "./reportTools";
import { ReadTask, gatedWrite, readTaskHandler } from "./taskTool";
import {
  AssetKind,
  describeScopeState,
  END_ATTEMPT_RESULT_LINES,
  resultDismissedDetail,
  resultVoidedDetail,
  EndAttemptInputWire,
  EndAttemptResultWire,
  InconclusiveReason,
  inconclusiveReasonLines,
  NO_CITED_REQUEST_REFUSAL,
  ambiguousIdentityActorRefusal,
  ambiguousIdentityActors,
  identityGaps,
  markedAccount,
  noIdentityRequestRefusal,
  triageDismissedDetail,
  unknownIdentityActorRefusal,
  RecordAssetInputWire,
  RecordAssetResultWire,
  RecordObservationInputWire,
  RecordObservationResultWire,
  MoveObservationInputWire,
  MoveObservationResultWire,
  missingNodeRefusal,
  MEMBER_KIND_PATTERN,
  dimensionAbout,
  isMemberRefusal,
  memberKeyOf,
  type OpenQuestion,
  type UntestedDimensionInput,
  WORKER_REFUSED_MARK,
} from "@bit/contracts";
import { Effect, Option, PubSub, Schema } from "effect";
import { openQuestionsOf } from "../briefing/briefing";
import type { TreeChange } from "../persistence/surfaceStore";
import { AttemptEnds, ConstraintNotices, FactNotices } from "../run/steering";
import { Tool } from "effect/ai";
import { roleHandlers, roleToolkit } from "./roleToolkit";
import { ListAttempts, ReadAttempt, attemptReads } from "./attemptReads";
import { ReadIntentRefused, WorkerReadIntent, readIntent } from "./intentRead";
import {
  ReadObservationArgs,
  ReadObservationOutcome,
  readGoalObservation,
} from "./plannerTools";
import {
  ReadAncestorObservations,
  ReadNodeObservations,
  SurfaceReadRefused,
  surfaceReads,
} from "./surfaceReads";
import { HarnessResolver } from "../harness/resolver";
import { Triage } from "../run/triageApi";

import { McpInvocation } from "./invocation";
import { unreadableObservationDetail } from "../briefing/readable";
import {
  ASSET_OBSERVATIONS_BOUND,
  type ObservationStore,
} from "../persistence/store";
import { TargetStores, withTargetStore } from "../persistence/targetStores";

export const RECORD_OBSERVATION_DESCRIPTION = [
  "Record one bounded observation as durable evidence.",
  "",
  "An observation is knowledge, whatever kind of intent you work: record as many as",
  "you learn things, on any intent. It is never the result of a finding, fact-check or",
  "verification intent — that goes in end_attempt, beside your verdict.",
  "",
  "An observation speaks to exactly one narrow tested_claim. Outcome is relative to",
  "that claim alone: 'positive' supports it under the cases you recorded, 'negative'",
  "means it was not supported under those cases (never an unbounded 'not",
  "vulnerable'), and 'inconclusive' means the test could not decide it. A timeout,",
  "error or broken test is inconclusive, not negative.",
  "",
  "Outcome says whether the claim held, never whether you found a weakness. When the",
  "observation answers your intent, tested_claim is your intent's claim as the intent",
  "states it — what a yes to its question asserts — in its own direction: never its",
  "opposite, and never the weakness you found reworded as the claim. If the intent's",
  "claim did not hold, record that claim with outcome 'negative', whatever made it",
  "fail, and cite the requests that show it; a weakness that refutes the claim is a",
  "negative of that claim, not a positive of another one. Only an observation about",
  "something your intent does not ask states a claim of its own, and the same rule",
  "holds for it: positive when that claim held, negative when it did not.",
  "",
  "An inconclusive outcome must say why in inconclusive_reason, one of:",
  ...inconclusiveReasonLines(),
  "It is in addition to your interpretation and limitations, not instead of them. Leave",
  "inconclusive_reason out for a positive or negative outcome: given with one, the call is",
  "refused and nothing is recorded.",
  "",
  "result_line is what you observed, in the terms of tested_claim, in one line of your",
  "own words: for example 'The second redemption was accepted; the total dropped to 0.'",
  "It is not your interpretation and not a conclusion about the goal. The planner sees",
  "only this line for each observation unless it opens the full record, so a line that",
  "overstates what you saw misleads every round after yours. It is refused, and nothing",
  "is recorded, if it is blank, has a line break, or is 200 characters or longer.",
  "",
  "One claim usually needs more than one case. A case is one identity, or one",
  "ordering, or one endpoint pairing that you tested the claim under; use several",
  "when the claim needs them (owner versus other tenant, authenticated versus",
  "anonymous, before versus after a limit was hit) and one when it does not. Give",
  "each case its own id, purpose, actors, ordered actions, window and bounds.",
  "",
  "Record what you saw on the action that produced it, not once for the whole",
  "observation: every action names the actor that performed it, the endpoint, the",
  "method, its own request_count and its own observed_behavior. Keep",
  "observed_behavior free of interpretation; put your reading across the cases in the",
  "top-level interpretation. Actions are a sequence, so list them in the order you",
  "performed them; if requests genuinely overlapped in time, say so in the action's",
  "description, because a list cannot show it.",
  "",
  "An actor's account is null when it was unauthenticated, and its role is null when",
  "the role is unknown or does not apply. client_identity must describe what you",
  "actually varied: a request header is a request header, not an address. Use",
  "relationships for the ownership or tenancy facts a case depends on, as",
  "subject/relation/object.",
  "",
  "Record limitations and untested_dimensions honestly \u2014 the next session relies on",
  "them to pick up what you did not cover. Each untested_dimension you record becomes",
  "an addressable open question with its own address, which later work can claim.",
  "A dimension about one thing the request carried is { question, about }: about names",
  "a member your assets entry lists (cookie: session) or a node's path, and the planner",
  "sees the question with that node. When other work in this goal already asked about",
  "that node, or about a member of the same name elsewhere, the call is refused once",
  "with 'known_questions', listing those questions: leave out each of yours that asks",
  "the same thing, keep the new ones, and send the call again under the same",
  "operation_id \u2014 it is then recorded as sent.",
  "",
  "If your briefing listed open questions and this observation takes one on, put its",
  "exact address in addresses_dimensions (for example obs_000003_attempt-x#u1). Nothing",
  "is inferred from wording: a question you do not name stays open no matter how",
  "closely your claim resembles it, and an address that does not exist, or belongs to",
  "another intent, is refused and nothing is recorded. Send an empty list when this",
  "observation addresses no earlier question. Naming an address does not close the",
  "question \u2014 it records that you took it on, and your outcome says what came of that.",
  "",
  "List in assets every endpoint or host this observation is about \u2014 at least one,",
  "or nothing is recorded: relation 'tested'",
  "for the requests your tested_claim is about, 'used' for a supporting call the test",
  "needed (a login, a token, a setup request). An endpoint is its absolute url and the",
  "method you used; a host is its url with no method. One entry per asset and relation",
  "for the whole observation, not per case. An endpoint not recorded yet is recorded by",
  "this call, so you need not record_asset it first. A url that cannot be read refuses",
  "the whole call and nothing is recorded. The result lists each asset linked, with",
  "created (recorded by this call) and scope_state. When no endpoint applies \u2014 a claim",
  "about a host or service as a whole \u2014 link the host: its url, no method.",
  "When the observation is about something the request carried besides its url and",
  "method, list it in that entry's members by kind and name: cookie: session,",
  "header: x-tenant, query: state, body: user.id, path: id, fragment: access_token;",
  "what its response returned is response body: avatar or response header: x-request-id",
  "(a cookie the response set is cookie: \u2026).",
  "Each becomes a node of the target's surface tree (a cookie or header under the",
  "host, the rest under the request's operation) that every sighting is linked to.",
  "",
  "Name in node where your claim sits on that tree; its description gives the rule.",
  "The result's placed line says where it went and what that covers. If that is not",
  "the level your claim holds for, move_observation moves it.",
  "",
  "List in requests the stored proxy requests this observation rests on, by the id the",
  "proxy's MCP tools returned: { caido_id, kind: 'sent' } for a request you sent in this",
  "attempt, { caido_id, kind: 'referenced', why_not_replayed } for one that already",
  "existed and that you did not replay because it changes state or is one-time. A",
  "positive outcome must cite at least one, or nothing is recorded; other outcomes may.",
  "Cite as well, for each session the claim depends on, its identity request: one",
  "request to the app's endpoint that names the signed-in account (such as /api/me or",
  "the profile page), sent with that session, whose answer you checked names the account",
  "you think — if it names another, you mixed up your sessions; fix that first. Mark it",
  "with identifies set to the actor's id from your cases. A positive is refused when an",
  "actor with an account has no cited request marked identifies for it; an actor with no",
  "account needs none. A login ties no session. With no identity endpoint in the app, the",
  "claim is inconclusive with inconclusive_reason no_identity_endpoint. The triager reads",
  "only what you cite, and dismisses a session no cited request ties to its account.",
  "",
  "A positive is checked by a triager against the requests it cites before this call",
  "returns, which can take a few minutes: wait for it. The result's triage says what it",
  "came to. 'valid': recorded. 'pending': recorded and awaiting a check the triager could",
  "not make now; carry on, and do not record it again. A dismissal is a refusal of",
  "'triage_dismissed' carrying the triager's reason: nothing was recorded. Fix the",
  "evidence and record the claim again under a new operation_id; after the third",
  "dismissal in your attempt of positives citing any of the same requests, however each",
  "claim was worded, record it as inconclusive with inconclusive_reason triage_dismissed",
  "instead.",
  "",
  "Provenance (target, intent, attempt, session) is derived from your authenticated",
  "session and cannot be set here. operation_id is yours: reuse the same value to",
  "retry a call safely, and a new value for a genuinely new observation.",
  "",
  "A refusal of 'stale' means this attempt is no longer the live one \u2014 it was settled or",
  "recovered while you were working. Nothing you send under it will be recorded, and",
  "observations you recorded earlier are unaffected and still stored. Stop and report;",
  "do not retry under a new operation_id.",
].join("\n");

/**
 * A refusal the worker is meant to read and act on.
 *
 * `failureMode: "return"` keeps it a tool *result* rather than a transport error: a
 * receipt conflict is information the worker needs ("you already used that
 * operation_id"), not a reason to tear down its turn.
 */
/**
 * `record_observation` with no asset link (goal port G2, B.7): refused at the tool, so every
 * observation's line in the planner's briefing can name what it touched (its flow), and
 * coverage by asset what it tested. Any relation
 * counts — a summary or flow observation can honestly link only what it `used` — and a
 * claim about a host or service as a whole links the host. The store itself still accepts
 * an observation without links: one recorded before links existed, and the fixtures.
 */
export const NO_ASSET_LINK_REFUSAL =
  'record_observation needs at least one asset link in assets, and this call had none, so nothing was recorded. Link each endpoint your tested_claim is about as { "url": "http://host:port/path", "method": "GET", "relation": "tested" }, and a login or token request the test needed as { "url": …, "method": …, "relation": "used" }. When no endpoint applies — a claim about a host or a service as a whole — link the host: { "url": "http://host:port/", "relation": "tested" } with no method. Then send the observation again under the same operation_id.';

/**
 * What is wrong with an observation's identity requests (Follow-ups M; operator,
 * 2026-12-15), or `undefined`: a mark naming no actor of its cases, or one naming an actor
 * that acts as several accounts across them (encv R1-L1), on any outcome; and, on
 * a positive, an authenticated actor no cited request is marked as the identity request for
 * ({@link identityGaps}).
 */
export const identityProblem = (input: {
  readonly outcome: string;
  readonly cases: readonly {
    readonly actors: readonly {
      readonly id: string;
      readonly account: string | null;
    }[];
  }[];
  readonly requests?:
    | readonly {
        readonly caidoId: string;
        readonly identifies?: string | undefined;
      }[]
    | undefined;
}): string | undefined => {
  const actors = input.cases.flatMap((each) => each.actors);
  const ids = [...new Set(actors.map((actor) => actor.id))];
  const marks = (input.requests ?? []).flatMap((request) =>
    request.identifies === undefined
      ? []
      : [
          {
            caidoId: request.caidoId,
            actorId: request.identifies,
            account: markedAccount(actors, request.identifies),
          },
        ],
  );
  const unknown = [
    ...new Set(
      marks
        .filter((mark) => !ids.includes(mark.actorId))
        .map((mark) => mark.actorId),
    ),
  ];
  if (unknown.length > 0) return unknownIdentityActorRefusal(unknown, ids);
  const ambiguous = ambiguousIdentityActors(actors, [
    ...new Set(marks.map((mark) => mark.actorId)),
  ]);
  if (ambiguous.length > 0) return ambiguousIdentityActorRefusal(ambiguous);
  if (input.outcome !== "positive") return undefined;
  const gaps = identityGaps(actors, marks);
  return gaps.length === 0 ? undefined : noIdentityRequestRefusal(gaps);
};

export class RecordObservationRefused extends Schema.TaggedError<RecordObservationRefused>()(
  "RecordObservationRefused",
  {
    reason: Schema.Literals([
      "conflict",
      "unauthorized",
      "invalid",
      "stale",
      "stored",
      "unavailable",
      // Its session has not read its task's current revision (goal port slice F).
      "task_unread",
      // The triager dismissed the positive (findings loop F4): `detail` is its reason,
      // which dismissal of the claim this was, and what to do next.
      "triage_dismissed",
      // A finding intent's worker has not read each intent it builds on (findings loop
      // F5): `detail` names the ones still unread.
      "intents_unread",
      // Its dimensions are about a node other work already asked about (encv): `detail`
      // lists those questions, once per call; the same call sent again is taken.
      "known_questions",
    ]),
    detail: Schema.String,
  },
) {}

/**
 * What a dimension's `about` is matched on (encv): a member's key — the questions on any
 * member of that name count, wherever it hangs — or, for any other node, its path.
 */
export const questionSubjectOf = (
  about: string,
): { readonly member?: string; readonly path: string } => {
  const spelled = memberKeyOf(about);
  if (!isMemberRefusal(spelled)) return { member: spelled.key, path: about };
  const tail = new RegExp(` (${MEMBER_KIND_PATTERN}): (.+)$`, "iu").exec(about);
  if (tail !== null) {
    const member = memberKeyOf(`${tail[1] ?? ""}: ${tail[2] ?? ""}`);
    if (!isMemberRefusal(member)) return { member: member.key, path: about };
  }
  return { path: about };
};

/**
 * How many attempts' shown calls `record_observation` remembers at once (fun, R1-n3): far
 * more than run at a time, so only an attempt long ended is forgotten.
 */
export const SHOWN_QUESTIONS_ATTEMPTS = 256;

/**
 * The calls already shown the known questions, by attempt, then operation_id: the same call
 * sent again is taken as it is. Bounded (fun, R1-n3): past `limit` attempts the one shown a
 * list longest ago goes. Its own value so the bound is tested (fun fix 1, L1: Q4).
 */
export const shownCallsMemory = (limit: number = SHOWN_QUESTIONS_ATTEMPTS) => {
  const shown = new Map<string, Set<string>>();
  return {
    has: (attemptId: string, operationId: string): boolean =>
      shown.get(attemptId)?.has(operationId) === true,
    remember: (attemptId: string, operationId: string): void => {
      const calls = shown.get(attemptId) ?? new Set<string>();
      calls.add(operationId);
      // Re-inserted, so the map's order is the order attempts were last shown a list.
      shown.delete(attemptId);
      shown.set(attemptId, calls);
      while (shown.size > limit) {
        const oldest = shown.keys().next().value;
        if (oldest === undefined) break;
        shown.delete(oldest);
      }
    },
    forget: (attemptId: string): void => {
      shown.delete(attemptId);
    },
  };
};

/** How many known questions the once-per-call answer lists. */
const KNOWN_QUESTIONS_SHOWN = 10;

/**
 * What `record_observation` answers, once, to dimensions about a node with questions
 * already open on it (encv): those questions, and what to do with a duplicate.
 */
export const knownQuestionsDetail = (
  questions: readonly OpenQuestion[],
): string =>
  [
    "Nothing was recorded yet: your untested dimensions are about a node that other work already asked about — that node, or a member of the same name elsewhere in this goal. Its open questions:",
    ...questions
      .slice(0, KNOWN_QUESTIONS_SHOWN)
      .map(
        (question) =>
          `- [${question.address}] ${question.dimension} (about ${question.about ?? "?"}; ${question.status})`,
      ),
    ...(questions.length > KNOWN_QUESTIONS_SHOWN
      ? [
          `- … and ${String(questions.length - KNOWN_QUESTIONS_SHOWN)} more: list_open_questions is not yours to call, so judge by these.`,
        ]
      : []),
    "For each dimension of yours that asks what one of these already asks, leave it out of untested_dimensions: one question is enough, and your observation still records what you saw on the member through its assets entry. Keep every dimension that asks something new. Then send the observation again under the same operation_id: this list is shown once per call, and that call is recorded as you send it.",
  ].join("\n");

/** `move_observation` refused (round ptree): `detail` says why and what it takes. */
export class MoveObservationRefused extends Schema.TaggedError<MoveObservationRefused>()(
  "MoveObservationRefused",
  {
    reason: Schema.Literals([
      "unauthorized",
      "invalid",
      "stale",
      "stored",
      "unavailable",
      "task_unread",
    ]),
    detail: Schema.String,
  },
) {}

export const MOVE_OBSERVATION_DESCRIPTION = [
  "Move one of your observations to another node of the surface tree: the node its claim",
  "is about, the lowest one that still covers everything it says, as record_observation's",
  "node describes.",
  "Only the node changes: the claim, the outcome, the evidence and the triage stay as",
  "recorded. Only a node on the path of a url the observation lists is accepted, and",
  "only you, in the session that recorded it, may move it while your attempt runs.",
  "The result is the same placed line record_observation's result carries.",
].join("\n");

export const MoveObservation = Tool.make("move_observation", {
  description: MOVE_OBSERVATION_DESCRIPTION,
  parameters: MoveObservationInputWire,
  success: MoveObservationResultWire,
  failure: MoveObservationRefused,
  failureMode: "return",
}).addDependency(McpInvocation);

export const RecordObservation = Tool.make("record_observation", {
  description: RECORD_OBSERVATION_DESCRIPTION,
  parameters: RecordObservationInputWire,
  success: RecordObservationResultWire,
  failure: RecordObservationRefused,
  failureMode: "return",
  // `addDependency` makes the caller identity a *request-level* requirement rather
  // than something the handler layer closes over. The transport must supply it on
  // every call, which is precisely the property we want to be unable to forget.
}).addDependency(McpInvocation);

export const RECORD_ASSET_DESCRIPTION = [
  "Record one asset you have discovered on this target's estate.",
  "",
  "An asset is either a host — one network service, by address and port — or an",
  "endpoint, which is one method on one path of one host. Send kind: 'host' with",
  "method: null, or kind: 'endpoint' with the method you used. A host has no method and",
  "an endpoint cannot do without one.",
  "",
  "url is the asset as you actually observed it, as an absolute URL. For a host only",
  "its scheme, host and port are read; for an endpoint the path is read too. Whatever",
  "you send is kept verbatim on the discovery record, so nothing about how you found it",
  "is lost to normalisation.",
  "",
  "Identity is canonical, and two things follow that are worth knowing before you call",
  "this a second time. The same service written three ways is one asset: host names are",
  "lowercased and a default port is made explicit, so http://x, http://X. and",
  "http://x:80 are one row. And the query string and fragment are NOT part of identity:",
  "/search?q=a and /search?q=b are one endpoint. Do not call this once per parameter",
  "value — you would be writing a request log rather than an inventory of a surface.",
  "",
  "Record what you find whether or not it is in scope. An asset outside the authorized",
  "scope is still recorded, kept and shown to the operator, because recording it is how",
  "the operator comes to know it exists. Recording is not a claim of authorization and",
  "it does not grant any: it is bookkeeping about what is out there. What you must not",
  "do is test something the scope does not cover. For what you reach only through an",
  "in-scope host, your scope block says what you may do.",
  "",
  "operation is for an endpoint whose URL does not say what it does — a GraphQL endpoint,",
  "a JSON-RPC or gRPC service, an MCP server — where one method and path carry many",
  "operations. Send { protocol, key } to record one of them: graphql with the schema",
  "coordinate (Query.orders, Mutation.refundOrder), grpc with the request path without",
  "a gateway's prefix (/package.Service/Method, the same for gRPC-web and Connect),",
  "jsonrpc with the body's method (orders.refund), mcp with tools/call <tool name>,",
  "resources/read <uri template> or prompts/get <prompt name>. An MCP resource is keyed",
  "by the template every such resource shares, not by the one you read:",
  "resources/read order://{id} is right,",
  "resources/read order://201 is wrong. Call this once per operation, with the same url and",
  "method: the endpoint stays one asset and each operation is kept under it. Leave",
  "operation out (or null) for a plain HTTP endpoint, whose method and path are its",
  "operation. A key bit cannot read is refused with what a valid one looks like, and",
  "nothing is recorded.",
  "",
  "note is how you found this and why it matters. It is kept with the discovery and is",
  "never used as identity, so write it for the next person rather than for a matcher.",
  "",
  "Provenance (target, intent, attempt, session) is derived from your authenticated",
  "session and cannot be set here. operation_id is yours: reuse the same value to retry",
  "a call safely, and a new value for a genuinely new discovery.",
  "",
  "Two fields in the result mean different things and are easy to confuse. created is",
  "false when your discovery merged onto an asset that already existed — that is new",
  "provenance about a known thing, and both facts are kept. replayed is true only when",
  "you reused an operation_id and nothing was written at all.",
  "",
  "node in the result is where bit put the asset in the target's surface tree: its",
  "method and path with an id-like part as {id}, so /orders/101 and /orders/102 are",
  "one node. operation_node is the operation you declared, as bit keeps it — which",
  "may not be as you sent it: resources/read order://201 is kept as",
  "resources/read order://{id}.",
].join("\n");

/**
 * A refusal the worker is meant to read and act on.
 *
 * Same reasons and the same `failureMode: "return"` as {@link RecordObservationRefused},
 * for the same argument: a worker that cannot tell its discovery was not stored is a
 * worker that carries on as though it had. `invalid` is the one that will actually be
 * met, because it is what an unparseable `url` or a kind/method mismatch comes back as,
 * and the detail carries `assetIdentityOf`'s own sentence.
 */
export class RecordAssetRefused extends Schema.TaggedError<RecordAssetRefused>()(
  "RecordAssetRefused",
  {
    reason: Schema.Literals([
      "conflict",
      "unauthorized",
      "invalid",
      "stale",
      "stored",
      "unavailable",
      // Its session has not read its task's current revision (goal port slice F).
      "task_unread",
      // A finding intent's worker has not read each intent it builds on (F5).
      "intents_unread",
    ]),
    detail: Schema.String,
  },
) {}

export const RecordAsset = Tool.make("record_asset", {
  description: RECORD_ASSET_DESCRIPTION,
  parameters: RecordAssetInputWire,
  success: RecordAssetResultWire,
  failure: RecordAssetRefused,
  failureMode: "return",
}).addDependency(McpInvocation);

/**
 * One asset as `list_assets` reports it.
 *
 * snake_case, like every other MCP payload, and declared here rather than in contracts
 * because nothing in the browser reads it — the browser has its own camelCase `AssetView`
 * over the same row. Two shapes over one row is deliberate: the agent needs the identity
 * and how it came to be known, and the screen needs fields to group and sort by.
 */
export const AssetListingWire = Schema.Struct({
  asset_id: Schema.String,
  kind: AssetKind,
  identity: Schema.String,
  host: Schema.String,
  port: Schema.Int,
  method: Schema.NullOr(Schema.String),
  path: Schema.NullOr(Schema.String),
  /** How many separate operations have recorded it. */
  discoveries: Schema.Int,
  /** The attempt that found it first. Null only if no discovery row exists. */
  first_attempt_id: Schema.NullOr(Schema.String),
  /**
   * How many times the scope importer recorded it off a program page (D14).
   *
   * **Here so that `discoveries: 0` reads as provenance rather than as an absence**, which
   * matters to a worker for the same reason it matters to the operator's screen: a host
   * with no discovery and no import is a row nothing accounts for, and a host with no
   * discovery and an import is one the program's own page named. The second is a host
   * worth starting from; the first would be a reason to look twice.
   *
   * Zero for anything a worker found. Both counts can be non-zero on one asset, which is
   * what "the importer read this host and you later discovered it" looks like.
   */
  imports: Schema.Int,
  /** The program page it was first read off, or null if it was never imported. */
  first_source_url: Schema.NullOr(Schema.String),
  /**
   * Whether this asset is inside the client's authorized estate.
   *
   * **This field is the other half of D10.** Returning an out-of-scope row is only half
   * the rule; the rule is that it comes back *labelled*. The whole argument for
   * returning it is that an agent which cannot see a host is a known one will rediscover
   * it — and an agent that can see the host but not that it is excluded will go on to
   * test it, which is worse. One field per row closes both.
   *
   * The same two fields `record_asset` reports on the write, from the same ladder and the
   * same renderer, so the answer an agent is given when it records a host and the answer
   * it is given when it lists the estate cannot differ.
   */
  scope_state: Schema.Literals(["in", "out"]),
  /** What decided `scope_state`, in words: an entry, a hand label, or nothing at all. */
  scope_detail: Schema.String,
  /**
   * The observations that tested it, newest first, with their outcome (goal port G1): at
   * most {@link ASSET_OBSERVATIONS_SHOWN}, the rest counted in `tested_by_more`. Empty for
   * an asset no observation linked as tested — which is not the same as "untested": an
   * observation recorded without links names its endpoints only in its text.
   */
  tested_by: Schema.Array(
    Schema.Struct({
      observation_id: Schema.String,
      outcome: Schema.String,
      /** Why an inconclusive outcome is inconclusive (findings loop F1); absent for none. */
      inconclusive_reason: Schema.optionalKey(InconclusiveReason),
      /** Its worker's model refused part of the test: it counts for no answer. */
      worker_refused: Schema.optionalKey(Schema.String),
    }),
  ),
  tested_by_more: Schema.Int,
  /** The observations that needed it (a login, a token), newest first, bounded the same. */
  used_by: Schema.Array(Schema.String),
  used_by_more: Schema.Int,
});

/**
 * How many linked observations `list_assets` names per asset and relation (goal port G1):
 * the store's own bound, so the read and the tool cannot disagree (G2).
 */
export const ASSET_OBSERVATIONS_SHOWN = ASSET_OBSERVATIONS_BOUND;

export const ListAssetsOutcome = Schema.Struct({
  /** How many assets this target holds. The same number as `assets.length`. */
  total: Schema.Int,
  assets: Schema.Array(AssetListingWire),
});

export const LIST_ASSETS_DESCRIPTION = [
  "Every asset recorded on this target so far, oldest first: what the whole hunt has",
  "found, not only what you found.",
  "",
  "Read it before recording. An asset already here does not need recording again, and",
  "a host somebody else already found is a host you can start from rather than",
  "rediscover. Recording it again is harmless — a second discovery on a known asset is",
  "new provenance and is kept — but it is a call you did not need to make.",
  "",
  "Nothing is withheld from this list. An asset outside the authorized scope is",
  "returned like any other, because an agent that cannot see a host it already found",
  "will find it again, and again, with nothing telling it the host is known. Seeing an",
  "asset here is not authorization to test it: what you may test is what the authorized",
  "scope covers, and that is stated in your prompt.",
  "",
  "Every row carries scope_state and scope_detail, which say whether the operator's",
  "scope covers it and what decided that — an entry they typed, a label they set by",
  "hand, or nothing at all. Read them before you act on a row: out means recorded and",
  "known, not authorized. For what you reach only through an in-scope host, your scope",
  "block says what you may do.",
  "",
  "Two rows are worth telling apart. An asset with discoveries: 0 and imports: 1 or more",
  "was read off the program's own scope page before any hunt began — the program named it,",
  "so it is a good place to start. An asset with both at zero should not exist; if you see",
  "one, record what you find about it and say so.",
  "",
  "tested_by names the observations that tested an asset, newest first with their",
  "outcome, and used_by the ones that only needed it (a login, a token); each shows at",
  "most five and counts the rest. Read them before you test an endpoint again: what was",
  "already tested, and how it came out, is one read_attempt away. An empty tested_by is",
  "not proof nothing tested it: an observation recorded without links names its",
  "endpoints only in its text.",
  "",
  "identity is what uniqueness is on. For a host it is host:port; for an endpoint it is",
  "METHOD scheme//host:port/path, with the query string and fragment excluded. Two URLs",
  "that differ only by a query parameter are one asset here.",
  "",
  "The whole list comes back in one answer; there is no paging and no filter.",
].join("\n");

/**
 * A refusal of the read.
 *
 * Its own class rather than {@link RecordAssetRefused}, because a read has no `conflict`
 * and no `stale`: there is no receipt to collide with and no write authority to have
 * been superseded. A reason a tool can never return is a reason a model may still plan
 * for, so the list is the list this tool can actually produce.
 */
export class ListAssetsRefused extends Schema.TaggedError<ListAssetsRefused>()(
  "ListAssetsRefused",
  {
    reason: Schema.Literals(["unauthorized", "stored", "unavailable"]),
    detail: Schema.String,
  },
) {}

export const ListAssets = Tool.make("list_assets", {
  description: LIST_ASSETS_DESCRIPTION,
  parameters: Tool.EmptyParams,
  success: ListAssetsOutcome,
  failure: ListAssetsRefused,
  failureMode: "return",
}).addDependency(McpInvocation);

/**
 * A worker's `read_observation` (surface tree ST2): one observation of its goal in full.
 * The node reads return a line per observation; this is the record behind a line. Scoped
 * to the goal the worker's intent is under: another goal's id reads as an unknown one.
 */
export const WorkerReadObservation = Tool.make("read_observation", {
  description: [
    "One observation of the goal you are working under, in full: its claim, outcome, the",
    "assets it linked, every case with its actors and ordered actions, the worker's",
    "interpretation and its limitations, and the untested dimensions it raised.",
    "",
    "read_node_observations and read_ancestor_observations return one line per",
    "observation. Read one here before you repeat its test, build on it or contradict",
    "it. Only observations of your goal and of the goals it reads can be read.",
  ].join("\n"),
  parameters: ReadObservationArgs,
  success: ReadObservationOutcome,
  failure: SurfaceReadRefused,
  failureMode: "return",
}).addDependency(McpInvocation);

export const END_ATTEMPT_DESCRIPTION = [
  "End your attempt yourself, once: the last thing you do in it.",
  "",
  "verdict is 'positive' when your observations confirm the intent's claim, 'negative'",
  "when they rule it out, and 'inconclusive' when you cannot get further either way.",
  "The claim is the intent's, as the intent states it — what a yes to its question",
  "asserts — and the verdict says whether it held, never whether you found a weakness:",
  "a claim refuted by what you found is 'negative', whatever that finding means. A",
  "positive verdict needs at least one positive observation you recorded in this",
  "attempt, or it is refused and nothing is recorded; it completes the intent. On a",
  "finding intent it needs an accepted report of the intent instead, and that report is",
  "enough: you may end positive on it with no positive observation of this attempt.",
  "",
  "An inconclusive verdict must say why in inconclusive_reason, one of:",
  ...inconclusiveReasonLines(),
  "Leave inconclusive_reason out for a positive or negative verdict, and for an end without",
  "a verdict: given with one of those, the call is refused and nothing is recorded.",
  "",
  "reason is one paragraph: why this verdict, naming the observation ids it rests on.",
  "",
  ...END_ATTEMPT_RESULT_LINES,
  "",
  "handoff_summary is required unless the verdict is positive: the note the next worker",
  "on this intent starts from — what you tried, naming the requests and endpoints; what",
  "you saw; what you could not tell; and what you would try next. A positive verdict",
  "hands nothing on, so a summary given with it is not kept.",
  "",
  "While your goal winds down (bit told you so), verdict is optional: give one only if",
  "your evidence settles the intent; with none the attempt ends paused, and the worker",
  "that resumes it starts from your summary.",
  "",
  "operation_id is yours: a retry under the same value is answered again and changes",
  "nothing; an attempt ends once, so a second call under another value is refused. After",
  "it returns, call no more tools: bit ends your session within seconds — at once if you",
  "start another tool call — and your writes are refused.",
].join("\n");

export class EndAttemptRefused extends Schema.TaggedError<EndAttemptRefused>()(
  "EndAttemptRefused",
  {
    reason: Schema.Literals([
      "conflict",
      "unauthorized",
      "invalid",
      "stale",
      "stored",
      "unavailable",
      "task_unread",
      // The triager dismissed the positive result (findings loop F5): `detail` is its
      // reason. The attempt was not ended and carries on.
      "triage_dismissed",
      // The result's check came to nothing (F5 review 1, N3): the positive observation
      // it rested on was dismissed while it was checked. Nobody dismissed the result,
      // so it is not said under the code that means the triager did (F5 review 2, N2).
      "result_voided",
      // A finding intent's worker has not read each intent it builds on (F5).
      "intents_unread",
    ]),
    detail: Schema.String,
  },
) {}

export const EndAttempt = Tool.make("end_attempt", {
  description: END_ATTEMPT_DESCRIPTION,
  parameters: EndAttemptInputWire,
  success: EndAttemptResultWire,
  failure: EndAttemptRefused,
  failureMode: "return",
}).addDependency(McpInvocation);

/**
 * The worker's toolkit, and only the worker's.
 *
 * **One tool, and the narrowness is now the point rather than an accident of there being
 * nothing else yet.** Until this slice `mcp/tools.ts` held one global toolkit, so a
 * planner round's session could list `record_observation` and every call it made was
 * refused by the store's authority path. The boundary held; the tool surface simply did
 * not match it. `mcp/plannerTools.ts` is the sibling for a round, and `mcp/server.ts` is
 * where each is bound to its own endpoint and its own caller kind.
 *
 * So the rule this name carries: **a tool goes in here only if a worker attempt's
 * credential may use it.** Anything a round or a goal agent writes belongs in that role's
 * toolkit, because an advertised tool that always refuses is a turn the model spends
 * finding that out.
 *
 * `record_asset` satisfies that rule for the reason the file header gives: its write is
 * an attempt's, by the shape of `asset_discoveries`, and no other role has an attempt to
 * record one against.
 */
// Built from the role list in `@bit/prompts` (`mcp/roleToolkit.ts`): its names, its order.
export const WorkerToolkit = roleToolkit("worker", {
  read_task: ReadTask,
  record_observation: RecordObservation,
  move_observation: MoveObservation,
  record_asset: RecordAsset,
  // A rule about how the target may be tested, proposed for its goal's butler (surface
  // tree ST3b-2), and the approved ones by node.
  propose_constraint: ProposeConstraint,
  read_constraints: ReadConstraints,
  read_facts: ReadFacts,
  // One finding of the target, by id (findings loop F6a).
  read_finding: ReadFinding,
  list_assets: ListAssets,
  // Its own intent, and the exploration intents a finding intent builds on (findings
  // loop F5): the read the read gate waits for.
  read_intent: WorkerReadIntent,
  // Read-only, and scoped in code to the worker's own intent (goal-loop slice 5a).
  list_attempts: ListAttempts,
  read_attempt: ReadAttempt,
  // What its goal recorded on a node and on its ancestors, and one observation in full
  // (surface tree ST2): how a worker gets what is already known, by cursor.
  read_node_observations: ReadNodeObservations,
  read_ancestor_observations: ReadAncestorObservations,
  read_observation: WorkerReadObservation,
  // Its report on a finding intent, and the wait for its verdict (findings loop F6b-1).
  submit_report: SubmitReport,
  await_report_verdict: AwaitReportVerdict,
  // Its own end (bug-forge C3, A12 W4): verdict, reason, handoff summary.
  end_attempt: EndAttempt,
});

/** The reasons both worker tools refuse with. One list, so the two cannot diverge. */
type WorkerRefusalReason =
  "conflict" | "unauthorized" | "invalid" | "stale" | "stored" | "unavailable";

/**
 * Turns the store's failures into a refusal one worker tool can act on.
 *
 * One mapper for both handlers, because the store's vocabulary is the same under each of
 * them and a second copy is the one that drifts. `plannerTools.ts`'s `asRefusal` is the
 * sibling for the round's tools, and this is deliberately the same shape: a structurally
 * typed view of the failure, a `switch` on its tag, and no hand-narrowing of the union.
 *
 * `consequence` is what keeps the sentences specific, and it is a whole clause rather
 * than a noun because the three tools have two different consequences. A worker has to
 * read "this asset was NOT recorded" after a failed write and "nothing was read" after a
 * failed read; a shared noun would have produced "this asset was NOT recorded" for a
 * list call, which is false and is the kind of sentence that makes an agent retry a
 * write it never made.
 *
 * Two cases are not a flattening, and they are why this is a `switch` rather than a
 * passthrough. A `MutationError` keeps its own four reasons, because `conflict`,
 * `stale`, `unauthorized` and `invalid` lead a worker to four different next actions.
 * And a `DatabaseError` becomes `unavailable` with a sentence naming the consequence — a
 * worker that cannot tell its write did not land is a worker that carries on as though
 * it had.
 */
const workerRefusal = (
  failure: {
    readonly _tag: string;
    readonly reason?: string;
    readonly detail?: string;
    readonly message?: string;
    readonly targetId?: string;
  },
  consequence: string,
): { readonly reason: WorkerRefusalReason; readonly detail: string } => {
  switch (failure._tag) {
    case "MutationError": {
      const detail =
        failure.detail ?? failure.message ?? "that call was refused";
      switch (failure.reason) {
        case "conflict":
          return { reason: "conflict", detail };
        case "unauthorized":
          return { reason: "unauthorized", detail };
        case "stale":
          return { reason: "stale", detail };
        default:
          return { reason: "invalid", detail };
      }
    }
    case "StoredRowError":
      return {
        reason: "stored",
        detail:
          failure.message ?? "a stored row no longer matches the contract",
      };
    /**
     * The credential names a target this server cannot open.
     *
     * Only reachable through a credential, so it is not a model error and not an
     * argument problem: the attempt was authorised against a target whose database has
     * since become unopenable — archived, moved, or left unmigrated by the last sweep.
     * Reported with the resolver's own sentence, because the operator fixing it is the
     * one who moved the folder.
     */
    case "FleetError":
      return {
        reason: "unavailable",
        detail: `the store for target '${failure.targetId ?? "unknown"}' could not be opened, so ${consequence}: ${failure.detail ?? failure.message ?? "no detail"}`,
      };
    default:
      return {
        reason: "unavailable",
        detail: `this target's database could not be reached, so ${consequence}`,
      };
  }
};

/**
 * Borrows the caller's own target store for one tool call and maps what it refused with.
 *
 * **Only `Effect.catch`, and no `catchCause`.** A typed failure is the store's answer and
 * is mapped by {@link workerRefusal}; a *defect* is a bug here and is left to propagate,
 * where `effect/ai`'s own `internalToolError` logs it and answers with a scrubbed
 * message. Catching the cause instead would turn every typed refusal into `unavailable`,
 * so a receipt conflict and an unopenable database would read the same to a worker —
 * which is the mistake `plannerTools.ts` records having paid for.
 *
 * `unavailable` is the one reason that gets a log line, because it is the one that says
 * nothing about what the worker asked for and everything about this server.
 */
const onWorkersStore = <A, E>(
  stores: TargetStores["Service"],
  options: {
    readonly targetId: string;
    readonly tool: string;
    /** The clause the refusal ends with: what did or did not happen to the caller's call. */
    readonly consequence: string;
    readonly refuse: (input: {
      readonly reason: WorkerRefusalReason;
      readonly detail: string;
    }) => E;
  },
  body: (store: ObservationStore["Service"]) => Effect.Effect<
    A,
    {
      readonly _tag: string;
      readonly reason?: string;
      readonly detail?: string;
      readonly message?: string;
      readonly targetId?: string;
    }
  >,
): Effect.Effect<A, E> =>
  withTargetStore(stores, options.targetId, body).pipe(
    Effect.catch((error) => {
      const refusal = workerRefusal(error, options.consequence);
      return refusal.reason === "unavailable"
        ? Effect.andThen(
            Effect.logError(`${options.tool} could not reach the store`, {
              targetId: options.targetId,
              failure: error._tag,
              cause: error,
              detail: refusal.detail,
            }),
            Effect.fail(options.refuse(refusal)),
          )
        : Effect.fail(options.refuse(refusal));
    }),
  );

/**
 * The handlers.
 *
 * Provenance comes from {@link McpInvocation}, which the transport's auth middleware
 * provides per request from the presented credential. Nothing the model sent can reach
 * it, which is the whole point of the credential boundary. That is what makes
 * `record_asset` safe to offer without a target argument: the asset lands in the file the
 * credential names, and there is no argument here that reaches the resolver.
 *
 * **Each write is dispatched to the target the credential names.** This layer used to
 * yield `ObservationStore` once, here, at construction — and that single yield *was* the
 * pin that limited the whole process to one target: every authenticated write went to
 * whichever database the entrypoint had resolved at startup, whatever the credential
 * said. What replaces it is {@link TargetStores}, yielded in the same place, with the
 * store reached inside each handler by {@link onWorkersStore}.
 *
 * Three things make that safe rather than merely more flexible:
 *
 * - **`caller.targetId` is not the model's to choose.** It comes from
 *   {@link McpInvocation}, which the auth middleware builds from the presented bearer and
 *   nothing else. A worker that names another target in its arguments is describing a
 *   resource it has no way to address.
 * - **The resolver is still one instance.** It is yielded at layer construction, not per
 *   request, so this route shares the same reference-counted handles as the browser API
 *   reading the same target — one connection and one write lock per file, rather than two
 *   contending.
 * - **The borrow is request-shaped.** `withTargetStore` holds the reference for the
 *   length of the write and returns it, which is what the resolver is for. The handle
 *   stays warm for the idle TTL, so a worker recording twenty assets opens the file once.
 */
export const WorkerToolkitLayer = WorkerToolkit.toLayer(
  Effect.gen(function* () {
    const stores = yield* TargetStores;
    const surface = surfaceReads(stores);
    // The resolver, when this process has one, for read_attempt's transcript.
    const resolver = yield* Effect.serviceOption(HarnessResolver);
    // Every live session's task and write gate (goal port slice F), when this process has it.
    const gated = gatedWrite(
      Option.getOrUndefined(yield* Effect.serviceOption(SessionTasks)),
    );
    const read_task = yield* readTaskHandler;
    // A finding intent's report and its verdict (findings loop F6b-1).
    const reports = yield* reportHandlers;
    // Where a committed end_attempt is announced (bug-forge C3 fix 2, M1), when this process
    // runs a supervisor to hear it.
    const ends = yield* Effect.serviceOption(AttemptEnds);
    // The triage service (findings loop F4), when this process runs one: a positive is
    // checked before its call returns. Without it — a suite with no harness — a positive is
    // recorded as it was before triage existed.
    const triage = yield* Effect.serviceOption(Triage);
    // Where a constraint or a fact (surface tree ST4) that followed a gRPC re-declaration
    // is told, after the write's commit (ST3b-2 review 1, M1), when this process runs
    // workers.
    const notices = yield* Effect.serviceOption(ConstraintNotices);
    const factNotices = yield* Effect.serviceOption(FactNotices);
    /** Tells what a record write moved, and answers the write's result without it. */
    const told = <A extends object>(
      targetId: string,
      written: A & {
        readonly treeChanges?: readonly TreeChange[] | undefined;
      },
    ): Effect.Effect<A> =>
      Effect.gen(function* () {
        const { treeChanges, ...result } = written;
        for (const change of treeChanges ?? []) {
          const telling =
            "constraint" in change
              ? Option.isSome(notices)
                ? notices.value.tell(targetId, change)
                : undefined
              : Option.isSome(factNotices)
                ? factNotices.value.tell(targetId, change)
                : undefined;
          if (telling !== undefined)
            yield* telling.pipe(
              Effect.catchCause((cause) =>
                Effect.logWarning(
                  "a rule or fact that followed a gRPC declaration could not be told to the workers it reaches",
                  { targetId, id: change.id, cause },
                ),
              ),
            );
        }
        return result as unknown as A;
      });
    /**
     * The calls already shown the questions on what their dimensions are about (encv), by
     * attempt, then operation_id: the same call sent again is taken as it is. Bounded
     * (fun, R1-n3): an attempt's entry goes when its `end_attempt` commits, and past
     * {@link SHOWN_QUESTIONS_ATTEMPTS} attempts the oldest goes too — one that ended
     * without the call (stopped, recovered) is forgotten that way. Forgetting costs at most
     * one more showing of a list, never a refusal that cannot be passed.
     */
    const shownQuestions = shownCallsMemory();
    /**
     * What `record_observation` says, once per call, to dimensions about a node that other
     * work already asked about ({@link knownQuestionsDetail}), or undefined: the open
     * questions of the worker's goal about that node — or, for a member, about any member
     * of the same name in the goal (`query: state` on two redirects) — raised by
     * another attempt. A question the call addresses, or the one the worker's own intent
     * was made to address, is not other work and is never listed (fun, R1-M1): the list
     * fires only on a question that duplicates someone else's. A store that cannot be read
     * shows nothing: the check is a nudge, never a gate.
     */
    const knownQuestions = (
      caller: { readonly targetId: string } & (
        | {
            readonly _tag: "attempt";
            readonly attemptId: string;
            readonly intentId: string;
          }
        | { readonly _tag: Exclude<string, "attempt"> }
      ),
      input: {
        readonly operationId: string;
        readonly untestedDimensions: readonly UntestedDimensionInput[];
        readonly addressesDimensions: readonly string[];
      },
    ): Effect.Effect<string | undefined> =>
      Effect.gen(function* () {
        if (caller._tag !== "attempt" || !("attemptId" in caller))
          return undefined;
        const subjects = input.untestedDimensions.flatMap((dimension) => {
          const about = dimensionAbout(dimension);
          return about === undefined ? [] : [questionSubjectOf(about)];
        });
        if (subjects.length === 0) return undefined;
        if (shownQuestions.has(caller.attemptId, input.operationId))
          return undefined;
        const found = yield* withTargetStore(stores, caller.targetId, (store) =>
          Effect.gen(function* () {
            const own = yield* store.intent(caller.intentId);
            if (own === undefined) return [];
            const read = yield* Effect.all({
              observations: store.observationsForGoal(own.goalId),
              dimensions: store.dimensionsForGoal(own.goalId),
              links: store.dimensionLinksForGoal(own.goalId),
              schedules: store.dimensionSchedulesForGoal(own.goalId),
            });
            const ownAttempt = new Set(
              read.observations
                .filter(
                  (each) => each.provenance.attemptId === caller.attemptId,
                )
                .map((each) => each.observationId),
            );
            // What this call and its intent take on is the worker's own work.
            const addressed = new Set([
              ...input.addressesDimensions,
              ...(own.addressesDimension === null
                ? []
                : [own.addressesDimension]),
            ]);
            return openQuestionsOf(
              read.observations,
              read.dimensions,
              read.links,
              read.schedules,
            ).filter(
              (question) =>
                !ownAttempt.has(question.raisedBy.observationId) &&
                !addressed.has(question.address) &&
                question.about !== undefined &&
                subjects.some((subject) =>
                  subject.member === undefined
                    ? question.about === subject.path
                    : question.about?.endsWith(` ${subject.member}`) === true,
                ),
            );
          }),
        ).pipe(Effect.orElseSucceed(() => []));
        if (found.length === 0) return undefined;
        shownQuestions.remember(caller.attemptId, input.operationId);
        return knownQuestionsDetail(found);
      });
    /**
     * A positive's `record_observation`: the claim is persisted as triage running, its
     * triage runs (or the one already in flight for this operation id is joined), and the
     * call answers what it came to — the recorded observation, or the dismissal as a
     * refusal the worker reads.
     */
    const triaged = (
      service: Triage["Service"],
      caller: Parameters<ObservationStore["Service"]["beginTriage"]>[0] & {
        readonly targetId: string;
      },
      input: Parameters<ObservationStore["Service"]["beginTriage"]>[1],
    ) =>
      Effect.gen(function* () {
        const dismissed = (reason: string, dismissal: number) =>
          new RecordObservationRefused({
            reason: "triage_dismissed",
            detail: triageDismissedDetail(reason, dismissal),
          });
        const begun = yield* onWorkersStore(
          stores,
          {
            targetId: caller.targetId,
            tool: "record_observation",
            consequence: "this observation was NOT recorded",
            refuse: (refusal) => new RecordObservationRefused(refusal),
          },
          (store) => store.beginTriage(caller, input),
        );
        if (begun._tag === "replayed") return begun.result;
        if (begun._tag === "dismissed")
          return yield* dismissed(begun.reason, begun.dismissal);
        const settled = yield* service
          .check(
            caller.targetId,
            begun.triageId,
            // Its own attempt, so a Stop of it cuts this triage from the first instant.
            caller._tag === "attempt" ? caller.attemptId : undefined,
          )
          .pipe(
            Effect.mapError(
              (failure) =>
                new RecordObservationRefused({
                  reason: "unavailable",
                  detail: `${failure.detail}. Send the same observation again under the same operation_id: it is answered with what the triage came to, and a verdict already given is not asked for again`,
                }),
            ),
          );
        if (settled._tag === "dismissed")
          return yield* dismissed(settled.reason, settled.dismissal);
        // Never an observation's: a result's triage answers `end_attempt` (F5).
        if (settled._tag !== "recorded")
          return yield* new RecordObservationRefused({
            reason: "unavailable",
            detail:
              "this observation's triage could not be read back; send the same observation again under the same operation_id",
          });
        // A call that joined a triage already in flight wrote nothing itself.
        return begun._tag === "running"
          ? { ...settled.result, replayed: true }
          : yield* told(caller.targetId, {
              ...settled.result,
              treeChanges: settled.treeChanges,
            });
      });
    /**
     * The read gate of a finding intent (findings loop F5): its worker must have read each
     * exploration intent it builds on before its first write. Checked against the file on
     * every write (`store.unreadLinkedIntents`), so it holds across a Resume, a reopened
     * session and a server restart; an intent of any other kind links nothing and passes.
     * The refusal names what is still unread and how to read it.
     */
    const readGated = <A, E, R, F>(
      caller: McpInvocation["Service"],
      write: Effect.Effect<A, E, R>,
      refuse: (detail: string) => F,
      /** How the refused call is sent again, once the reads are made. */
      again: string,
    ): Effect.Effect<A, E | F, R> =>
      caller._tag !== "attempt"
        ? write
        : Effect.flatMap(
            withTargetStore(stores, caller.targetId, (store) =>
              store.unreadLinkedIntents(caller.attemptId),
            ).pipe(
              /*
               * A read that fails does not open the gate: the write is refused with why.
               * Except a target this server cannot open at all — the write then fails the
               * same way, with its own sentence about what was not recorded.
               */
              Effect.catch((failure) =>
                Effect.succeed<readonly string[] | { readonly failed: string }>(
                  failure._tag === "FleetError"
                    ? []
                    : { failed: failure.message },
                ),
              ),
            ),
            (unread): Effect.Effect<A, E | F, R> =>
              "failed" in unread
                ? Effect.fail(
                    refuse(
                      `bit could not check which linked intents you have read (${unread.failed}), so nothing was recorded. ${again}`,
                    ),
                  )
                : unread.length === 0
                  ? write
                  : Effect.fail(
                      refuse(
                        `This is a finding intent: read each exploration intent it builds on before you record anything. Still unread: ${unread.join(", ")}. Call read_intent(intent_id) for ${unread.length === 1 ? "it" : "each"}; nothing was recorded, and your attempt carries on. ${again}`,
                      ),
                    ),
          );
    return WorkerToolkit.of(
      // Held to the role list at run time too: a handler not listed, or a listed tool
      // with no handler, stops the endpoint from being built (`mcp/roleToolkit.ts`).
      roleHandlers("worker", {
        read_task,
        /**
         * One intent in full (findings loop F5): the worker's own, or one its finding
         * intent builds on — whose read is recorded for the read gate. Any other id is
         * refused the same way whether or not it exists.
         */
        read_node_observations: surface.read_node_observations,
        read_ancestor_observations: surface.read_ancestor_observations,
        read_constraints: readConstraintsHandler(stores),
        read_facts: readFactsHandler(stores),
        read_finding: readFindingHandler(stores),
        submit_report: reports.submit_report,
        await_report_verdict: reports.await_report_verdict,
        // A proposal is a write: behind the task gate and a finding intent's read gate,
        // like record_asset (surface tree ST3b-2).
        propose_constraint: Effect.fn("propose_constraint")(function* (input) {
          const caller = yield* McpInvocation;
          return yield* readGated(
            caller,
            gated(proposeConstraintFor(stores, caller, input), (detail) =>
              constraintRefused("task_unread", detail),
            ),
            (detail) => constraintRefused("intents_unread", detail),
            "Then send this proposal again under the same operation_id.",
          );
        }),
        // One observation of the worker's own goal in full (surface tree ST2).
        read_observation: Effect.fn("read_observation")(function* (input) {
          const caller = yield* McpInvocation;
          const unreadable = (
            reason: SurfaceReadRefused["reason"],
            detail: string,
          ) => new SurfaceReadRefused({ reason, detail, nearest: [] });
          if (caller._tag !== "attempt")
            return yield* unreadable(
              "unauthorized",
              "this read is a worker attempt's and this credential is not one; nothing was read",
            );
          const found = yield* withTargetStore(
            stores,
            caller.targetId,
            (store) =>
              Effect.gen(function* () {
                const own = yield* store.intent(caller.intentId);
                return own === undefined
                  ? undefined
                  : yield* readGoalObservation(
                      store,
                      own.goalId,
                      input.observation_id,
                    );
              }),
          ).pipe(
            Effect.catch((failure) =>
              Effect.andThen(
                Effect.logError("read_observation could not reach the store", {
                  targetId: caller.targetId,
                  failure: failure._tag,
                  cause: failure,
                }),
                Effect.fail(
                  unreadable(
                    "unavailable",
                    "this target's record could not be reached, so nothing was read; the same call can be sent again",
                  ),
                ),
              ),
            ),
          );
          if (found === undefined)
            return yield* unreadable(
              "invalid",
              unreadableObservationDetail(
                input.observation_id,
                "your goal",
                "read_node_observations names the observations recorded on a node.",
              ),
            );
          return found;
        }),
        read_intent: Effect.fn("read_intent")(function* (input) {
          const caller = yield* McpInvocation;
          if (caller._tag !== "attempt")
            return yield* new ReadIntentRefused({
              reason: "unauthorized",
              detail:
                "this read is a worker attempt's and this credential is not one; nothing was read",
            });
          return yield* withTargetStore(stores, caller.targetId, (store) =>
            Effect.gen(function* () {
              const own = yield* store.intent(caller.intentId);
              const linked = own?.linkedIntentIds ?? [];
              if (
                input.intent_id !== caller.intentId &&
                !linked.includes(input.intent_id)
              )
                return yield* new ReadIntentRefused({
                  reason: "not_yours",
                  detail: `'${input.intent_id}' is not your intent or one it builds on, so nothing was read. You can read ${[caller.intentId, ...linked].join(", ")}.`,
                });
              const found = yield* readIntent(store, input.intent_id, {
                full: true,
              });
              if (found === undefined)
                return yield* new ReadIntentRefused({
                  reason: "unknown_intent",
                  detail: `'${input.intent_id}' is not recorded; nothing was read.`,
                });
              // Remembered in the file, under the attempt that opened this session.
              if (linked.includes(input.intent_id))
                yield* store.markIntentRead(caller.attemptId, input.intent_id);
              return found;
            }),
          ).pipe(
            Effect.catch((failure) =>
              failure._tag === "ReadIntentRefused"
                ? Effect.fail(failure)
                : Effect.fail(
                    new ReadIntentRefused({
                      reason: "unavailable",
                      detail: `this target's database could not be read, so nothing was read: ${failure.message}`,
                    }),
                  ),
            ),
          );
        }),
        record_observation: Effect.fn("record_observation")(function* (input) {
          const caller = yield* McpInvocation;
          return yield* readGated(
            caller,
            gated(
              (input.assets ?? []).length === 0
                ? Effect.fail(
                    new RecordObservationRefused({
                      reason: "invalid",
                      detail: NO_ASSET_LINK_REFUSAL,
                    }),
                  )
                : // Where its claim sits (round ptree): named by the worker, never filled
                  // in from the intent, so a call that lists assets without it is refused
                  // with the nodes it takes.
                  input.node === undefined
                  ? withTargetStore(stores, caller.targetId, (store) =>
                      store.observationNodeCandidates(
                        caller.targetId,
                        input.assets ?? [],
                      ),
                    ).pipe(
                      Effect.orElseSucceed(() => [] as readonly string[]),
                      Effect.flatMap((accepted) =>
                        Effect.fail(
                          new RecordObservationRefused({
                            reason: "invalid",
                            detail: missingNodeRefusal(accepted),
                          }),
                        ),
                      ),
                    )
                  : // A positive rests on stored requests (findings loop F4): one that cites
                    // none is refused here, before a triager is spent on it.
                    input.outcome === "positive" &&
                      (input.requests ?? []).length === 0
                    ? Effect.fail(
                        new RecordObservationRefused({
                          reason: "invalid",
                          detail: NO_CITED_REQUEST_REFUSAL,
                        }),
                      )
                    : // A session is tied by an identity request (Follow-ups M): a positive
                      // names one for each authenticated actor of its cases, refused here
                      // before a triager is spent on it.
                      identityProblem(input) !== undefined
                      ? Effect.fail(
                          new RecordObservationRefused({
                            reason: "invalid",
                            detail: identityProblem(input) ?? "",
                          }),
                        )
                      : // Questions already open on what its dimensions are about (encv),
                        // shown once per call before a triager is spent on it.
                        knownQuestions(caller, input).pipe(
                          Effect.flatMap((shown) =>
                            shown !== undefined
                              ? Effect.fail(
                                  new RecordObservationRefused({
                                    reason: "known_questions",
                                    detail: shown,
                                  }),
                                )
                              : input.outcome === "positive" &&
                                  Option.isSome(triage)
                                ? triaged(triage.value, caller, input)
                                : onWorkersStore(
                                    stores,
                                    {
                                      targetId: caller.targetId,
                                      tool: "record_observation",
                                      consequence:
                                        "this observation was NOT recorded",
                                      refuse: (refusal) =>
                                        new RecordObservationRefused(refusal),
                                    },
                                    (store) =>
                                      store.recordObservation(caller, input),
                                  ).pipe(
                                    Effect.flatMap((written) =>
                                      told(caller.targetId, written),
                                    ),
                                  ),
                          ),
                        ),
              (detail) =>
                new RecordObservationRefused({ reason: "task_unread", detail }),
            ),
            (detail) =>
              new RecordObservationRefused({
                reason: "intents_unread",
                detail,
              }),
            "Then send this observation again under the same operation_id.",
          );
        }),
        // Its own observation to another node (round ptree): a write, behind the task gate.
        move_observation: Effect.fn("move_observation")(function* (input) {
          const caller = yield* McpInvocation;
          return yield* gated(
            onWorkersStore(
              stores,
              {
                targetId: caller.targetId,
                tool: "move_observation",
                consequence: "the observation was NOT moved",
                refuse: (refusal) =>
                  new MoveObservationRefused({
                    reason:
                      refusal.reason === "conflict"
                        ? "invalid"
                        : refusal.reason,
                    detail: refusal.detail,
                  }),
              },
              (store) =>
                store.moveObservation(caller, {
                  observationId: input.observation_id,
                  node: input.node,
                }),
            ),
            (detail) =>
              new MoveObservationRefused({ reason: "task_unread", detail }),
          );
        }),
        record_asset: Effect.fn("record_asset")(function* (input) {
          const caller = yield* McpInvocation;
          return yield* readGated(
            caller,
            gated(
              onWorkersStore(
                stores,
                {
                  targetId: caller.targetId,
                  tool: "record_asset",
                  consequence: "this asset was NOT recorded",
                  refuse: (refusal) => new RecordAssetRefused(refusal),
                },
                (store) => store.recordAsset(caller, input),
              ).pipe(
                Effect.flatMap((written) => told(caller.targetId, written)),
              ),
              (detail) =>
                new RecordAssetRefused({ reason: "task_unread", detail }),
            ),
            (detail) =>
              new RecordAssetRefused({ reason: "intents_unread", detail }),
            "Then send this asset again under the same operation_id.",
          );
        }),
        /**
         * The estate, as the whole hunt has recorded it.
         *
         * No scope filter and no paging. D10 is explicit that scope state is never a filter
         * on what the agent can read: ScopeWeaver drops out-of-scope ids from a read
         * *silently*, and silently is the problem — an agent that cannot see a host it
         * already found will find it again, because nothing tells it the host is known.
         * Returning the row removes the rediscovery loop.
         *
         * The caller's target is the credential's, so there is no argument here that
         * reaches another engagement's estate.
         */
        list_assets: Effect.fn("list_assets")(function* () {
          const caller = yield* McpInvocation;
          const listed = yield* onWorkersStore(
            stores,
            {
              targetId: caller.targetId,
              tool: "list_assets",
              consequence: "nothing was read",
              refuse: (refusal) =>
                new ListAssetsRefused({
                  // `conflict` and `stale` cannot reach a read, so they are not in this
                  // tool's reason list. Mapped to `unavailable` rather than widened: a
                  // reason that cannot happen is better absent than declared.
                  reason:
                    refusal.reason === "unauthorized" ||
                    refusal.reason === "stored"
                      ? refusal.reason
                      : "unavailable",
                  detail: refusal.detail,
                }),
            },
            /*
             * `assetsWithScope`, because the label is part of the answer.
             *
             * It is the one read that implements the D5 ladder — asset label over host
             * label over entries — and D5 says plainly that no caller should assemble it.
             * Mapping the rows here and deciding their state here would have been a second
             * implementation of the ladder on the agent's side of the house, which is the
             * anti-goal about two code paths that can disagree. It also filters to this
             * target's own rows, which is what the credential already means.
             */
            (store) =>
              Effect.all({
                assets: store.assetsWithScope(caller.targetId),
                linked: store.assetObservations(caller.targetId),
              }),
          );
          const { assets, linked } = listed;
          // The store reads the newest few per relation and counts the rest (goal port G2,
          // G1 review L5), so nothing here holds every link of a much-used asset.
          const bounded = <A>(items: readonly A[], total: number) => ({
            shown: items.slice(0, ASSET_OBSERVATIONS_SHOWN),
            more: Math.max(
              0,
              total - Math.min(items.length, ASSET_OBSERVATIONS_SHOWN),
            ),
          });
          // Counted off the same array it returns, so `total` and `assets.length` cannot
          // disagree.
          return {
            total: assets.length,
            assets: assets.map(({ asset, scope }) => {
              const entry = linked.get(asset.id);
              const refs = entry?.refs ?? [];
              const tested = bounded(
                refs.filter((ref) => ref.relation === "tested"),
                entry?.tested ?? 0,
              );
              const used = bounded(
                refs.filter((ref) => ref.relation === "used"),
                entry?.used ?? 0,
              );
              return {
                asset_id: asset.id,
                kind:
                  asset.kind === "endpoint"
                    ? ("endpoint" as const)
                    : ("host" as const),
                identity: asset.identity,
                host: asset.host,
                port: asset.port,
                method: asset.method,
                path: asset.path,
                discoveries: asset.discoveries,
                first_attempt_id: asset.first_attempt_id,
                imports: asset.imports,
                first_source_url: asset.first_source_url,
                scope_state: scope.state,
                scope_detail: describeScopeState(scope),
                tested_by: tested.shown.map((ref) => ({
                  observation_id: ref.observationId,
                  outcome: ref.outcome,
                  ...(ref.inconclusiveReason === null
                    ? {}
                    : { inconclusive_reason: ref.inconclusiveReason }),
                  ...(ref.workerRefused === true
                    ? { worker_refused: WORKER_REFUSED_MARK }
                    : {}),
                })),
                tested_by_more: tested.more,
                used_by: used.shown.map((ref) => ref.observationId),
                used_by_more: used.more,
              };
            }),
          };
        }),
        ...attemptReads(stores, Option.getOrUndefined(resolver)),
        end_attempt: Effect.fn("end_attempt")(function* (input) {
          const caller = yield* McpInvocation;
          const refuse = (refusal: {
            readonly reason: WorkerRefusalReason;
            readonly detail: string;
          }) => new EndAttemptRefused(refusal);
          const store = {
            targetId: caller.targetId,
            tool: "end_attempt",
            consequence: "your attempt was NOT ended",
            refuse,
          };
          /**
           * The end itself. Where a triager runs, a positive fact-check or verification
           * result is checked before the attempt ends (findings loop F5): the claim is
           * opened under this call's operation id, its triage is run — or the one already
           * in flight for it is joined — and the end is written when it is valid or could
           * not be checked. A dismissal is a refusal the worker reads, and the attempt
           * carries on.
           */
          const ending = Option.isNone(triage)
            ? onWorkersStore(stores, store, (target) =>
                target.recordAttemptEnd(caller, input),
              )
            : Effect.gen(function* () {
                const dismissed = (
                  kind: Parameters<typeof resultDismissedDetail>[0]["kind"],
                  reason: string,
                  dismissal: number,
                  /** Voided, not dismissed (F5 review 1, N3): whose decision it was. */
                  voidedBy?: "triager" | "operator",
                ) =>
                  voidedBy === undefined
                    ? new EndAttemptRefused({
                        reason: "triage_dismissed",
                        detail: resultDismissedDetail({
                          kind,
                          reason,
                          dismissal,
                        }),
                      })
                    : new EndAttemptRefused({
                        reason: "result_voided",
                        detail: resultVoidedDetail({ kind, reason }),
                      });
                const begun = yield* onWorkersStore(stores, store, (target) =>
                  target.beginAttemptEnd(caller, input),
                );
                if (begun._tag === "ended") return begun.result;
                if (begun._tag === "dismissed")
                  return yield* dismissed(
                    begun.resultKind,
                    begun.reason,
                    begun.dismissal,
                    begun.voidedBy,
                  );
                const settled = yield* triage.value
                  .check(
                    caller.targetId,
                    begun.triageId,
                    // Its own attempt, so a Stop of it cuts this triage at once.
                    caller._tag === "attempt" ? caller.attemptId : undefined,
                  )
                  .pipe(
                    Effect.mapError(
                      (failure) =>
                        new EndAttemptRefused({
                          reason: "unavailable",
                          detail: `${failure.detail}. Your attempt was NOT ended. Send the same end_attempt call again under the same operation_id: it is answered with what the check came to, and nothing is checked twice`,
                        }),
                    ),
                  );
                if (settled._tag === "dismissed")
                  return yield* dismissed(
                    settled.resultKind ?? "fact_check",
                    settled.reason,
                    settled.dismissal,
                    settled.voidedBy,
                  );
                if (settled._tag !== "ended")
                  return yield* new EndAttemptRefused({
                    reason: "unavailable",
                    detail:
                      "the check of this result could not be read back, and your attempt was NOT ended; send the same end_attempt call again under the same operation_id",
                  });
                // A call that joined a check already in flight wrote nothing itself.
                return begun._tag === "running"
                  ? { ...settled.result, replayed: true }
                  : settled.result;
              });
          const gatedEnd = gated(
            ending,
            (detail) =>
              new EndAttemptRefused({ reason: "task_unread", detail }),
          );
          const result = yield* input.verdict === undefined ||
          input.verdict === null
            ? // A wind-down's end without a verdict is never held back by the read gate.
              gatedEnd
            : readGated(
                caller,
                gatedEnd,
                (detail) =>
                  new EndAttemptRefused({ reason: "intents_unread", detail }),
                "When you have finished testing, send end_attempt again.",
              );
          // The end is committed: tell the supervisor, which ends the session after its
          // grace (bug-forge C3 fix 2, M1). From here, not from the worker's narration, so an
          // end a Claude Code sub-agent made — whose frames the narration never carries — is
          // seen too. A replay committed nothing new: its first call already said so.
          // Its calls shown known questions are forgotten with it (fun, R1-n3).
          shownQuestions.forget(result.attemptId);
          if (!result.replayed && Option.isSome(ends))
            yield* PubSub.publish(ends.value.published, {
              targetId: caller.targetId,
              attemptId: result.attemptId,
            });
          return result;
        }),
      }),
    );
  }),
);
