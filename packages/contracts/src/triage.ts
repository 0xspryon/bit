/**
 * Citations and triage (findings loop F4).
 *
 * ## Citations
 *
 * An observation may cite the stored proxy requests it rests on, and a **positive** one
 * must cite at least one. A citation is plain data: the proxy's own id for the request, and
 * whether this attempt **sent** it or only **referenced** one that already existed (with why
 * it was not replayed). bit stores them untouched and never talks to the proxy: reading a
 * cited request is the agents' own MCP tooling.
 *
 * ## Triage
 *
 * A positive is checked by a fresh **triager** session before the worker's
 * `record_observation` call returns. The triager sees only the claim and the cited requests
 * and answers one of three ways ({@link TriageVerdict}); what bit keeps is the claim's
 * {@link TriageStatus}:
 *
 * - `running` — a triager is checking it now. The observation is not recorded yet.
 * - `valid` — checked, or confirmed by the operator. The observation is recorded and counts.
 * - `dismissed` — the stored requests do not show what is claimed. No observation counts;
 *   the claim, its conditions, its citations and the reason stay as a **triage record**
 *   under the attempt that made it.
 * - `pending` — it could not be checked, for a typed {@link TriageCause}. The observation is
 *   recorded as positive, its intent cannot close, and only a re-triage or the operator
 *   moves it.
 *
 * Browser-safe: Effect Schema only.
 */
import { Schema, SchemaTransformation } from "effect";

import { optionalNone } from "./none";

/** Whether the attempt sent the cited request, or cites one that already existed. */
export const CitedRequestKind = Schema.Literals([
  "sent",
  "referenced",
]).annotate({
  description:
    "sent: this attempt sent the request with the proxy's send tools. referenced: the request already existed and was not replayed.",
});
export type CitedRequestKind = typeof CitedRequestKind.Type;

/** The most requests one observation may cite. */
export const MAX_CITED_REQUESTS = 40;

/** The most characters of a cited request's id, and of why it was not replayed. */
export const MAX_REQUEST_ID_CHARS = 128;
export const MAX_NOT_REPLAYED_CHARS = 500;

/**
 * The proxy's id for a request, as text. A number is read as its digits: proxies hand out
 * integer ids, and a model that sends `5010` for `"5010"` means the same request.
 */
const RequestId = Schema.Union([Schema.String, Schema.Finite])
  .annotate({
    description:
      "The stored request's id, exactly as the proxy's MCP tools returned it.",
  })
  .pipe(
    Schema.decodeTo(
      Schema.String.check(
        Schema.makeFilter<string>(
          (value) =>
            value.length === 0
              ? "a cited request needs its id"
              : value.length > MAX_REQUEST_ID_CHARS
                ? `a request id holds at most ${String(MAX_REQUEST_ID_CHARS)} characters`
                : undefined,
          { expected: "a request id" },
        ),
      ),
      SchemaTransformation.transform<string, string | number>({
        decode: (value) => String(value).trim(),
        encode: (value) => value,
      }),
    ),
  );

const citedRequestFields = {
  /** The proxy's id for the stored request. Named for the proxy bit is run with today. */
  caidoId: RequestId,
  kind: CitedRequestKind,
  /**
   * Why a referenced request was not replayed: it changes state, or it is one-time or
   * expiring. Absent for a request this attempt sent.
   */
  whyNotReplayed: optionalNone(
    Schema.String.check(Schema.isMaxLength(MAX_NOT_REPLAYED_CHARS)),
    {
      description:
        "For a referenced request: why you did not replay it (it changes state, or it is one-time or expiring). Leave it out for a request you sent.",
    },
  ),
  /**
   * The actor this request is the **identity request** for (Follow-ups M; operator,
   * 2026-12-15): a request to the app's identity endpoint, sent with that actor's session,
   * whose response names the signed-in account. The actor's id from the cases. bit cannot
   * see cookies; it can see that the worker said which request ties each session.
   */
  identifies: optionalNone(
    Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(64)),
    {
      description:
        "For an identity request only: the id of the actor (from your cases) whose session sent it — a request to the app's endpoint that names the signed-in account, such as /api/me or the profile page, whose response you checked names that actor's account. Leave it out for any other request.",
    },
  ),
};

/** One request an observation cites. */
export const CitedRequest = Schema.Struct(citedRequestFields);
export type CitedRequest = typeof CitedRequest.Type;

/** The snake_case encoding of {@link CitedRequest}: what `record_observation` takes. */
export const CitedRequestWire = Schema.Struct(citedRequestFields).pipe(
  Schema.encodeKeys({
    caidoId: "caido_id",
    whyNotReplayed: "why_not_replayed",
  }),
);

/**
 * A cited request as stored and shown: the id, how it is cited and, when given, why — and
 * the actor it is the identity request for (Follow-ups M), absent on every other request
 * and on every citation stored before.
 */
export const StoredCitedRequest = Schema.Struct({
  caidoId: Schema.String,
  kind: CitedRequestKind,
  whyNotReplayed: Schema.NullOr(Schema.String),
  identifies: Schema.optionalKey(Schema.String),
});
export type StoredCitedRequest = typeof StoredCitedRequest.Type;

/**
 * One citation in a line: `5010 (sent)`, `4991 (referenced: it deletes the cart)`,
 * `5020 (sent, identifies alice)`.
 */
export const citedRequestWords = (request: StoredCitedRequest): string =>
  `${request.caidoId} (${request.kind}${
    request.whyNotReplayed === null ? "" : `: ${request.whyNotReplayed}`
  }${request.identifies === undefined ? "" : `, identifies ${request.identifies}`})`;

/* ── Identity requests (Follow-ups M) ──────────────────────────────────────────── */

/** An actor of a claim's cases, as the identity rule reads it. */
export interface IdentityActor {
  readonly id: string;
  /** Null: unauthenticated, which needs no identity request. */
  readonly account: string | null;
}

/** A cited request marked as an actor's identity request, with that actor's account. */
export interface IdentityMark {
  readonly caidoId: string;
  readonly actorId: string;
  /** The account the marked actor acts as in the cases; null when bit cannot tell. */
  readonly account: string | null;
}

const sameAccount = (a: string, b: string): boolean =>
  a.trim().toLowerCase() === b.trim().toLowerCase();

/**
 * The authenticated actors of a claim no cited request is marked as the identity request
 * for (Follow-ups M; operator, 2026-12-15), each once, in the order the cases name them. An
 * actor is covered by a mark on the **account** it acts as: one identity request ties a
 * session, whatever id each case gave its actor, and covers only the account it identifies
 * (encv item 0, R1-L1) — a mark on `attacker` where `attacker` is alice does not cover a
 * case whose `attacker` is bob. A mark whose account bit cannot tell (null) covers the actor
 * id it names. An actor with no account was unauthenticated and needs none.
 *
 * One function for the observation and the report, so the two cannot come to disagree.
 */
export const identityGaps = (
  actors: readonly IdentityActor[],
  marks: readonly IdentityMark[],
): readonly IdentityActor[] => {
  const gaps: IdentityActor[] = [];
  for (const actor of actors) {
    const account = actor.account;
    if (account === null || account.trim() === "") continue;
    if (
      marks.some((mark) =>
        mark.account === null
          ? mark.actorId === actor.id
          : sameAccount(mark.account, account),
      )
    )
      continue;
    if (gaps.some((gap) => gap.id === actor.id && gap.account === account))
      continue;
    gaps.push(actor);
  }
  return gaps;
};

/**
 * The actor ids that act as more than one account across a claim's cases (encv item 0,
 * R1-L1), each with those accounts: a mark on one of them cannot say which account its
 * request identifies. An unauthenticated case (a null or blank account) is not an account
 * (fun, R1-L2): an actor that is alice in one case and logged out in another has one
 * account, and its mark identifies alice.
 */
export const ambiguousIdentityActors = (
  actors: readonly IdentityActor[],
  ids: readonly string[],
): readonly { readonly id: string; readonly accounts: readonly string[] }[] =>
  ids.flatMap((id) => {
    const accounts: string[] = [];
    for (const actor of actors) {
      if (actor.id !== id) continue;
      if (actor.account === null || actor.account.trim() === "") continue;
      const account = actor.account.trim();
      if (
        !accounts.some((each) => each.toLowerCase() === account.toLowerCase())
      )
        accounts.push(account);
    }
    return accounts.length > 1 ? [{ id, accounts }] : [];
  });

/**
 * The account a mark on an actor id identifies: the first account that id acts as in the
 * cases, its logged-out cases passed over (fun, R1-L2), or null when it has none. With no
 * {@link ambiguousIdentityActors ambiguity} there is at most one.
 */
export const markedAccount = (
  actors: readonly IdentityActor[],
  actorId: string,
): string | null =>
  actors.find(
    (actor) =>
      actor.id === actorId &&
      actor.account !== null &&
      actor.account.trim() !== "",
  )?.account ?? null;

/** What `record_observation` says to a mark on an actor id that acts as several accounts. */
export const ambiguousIdentityActorRefusal = (
  ambiguous: readonly {
    readonly id: string;
    readonly accounts: readonly string[];
  }[],
): string =>
  `identifies names ${ambiguous.map((each) => `${each.id}, which acts as ${each.accounts.join(" and ")} in different cases`).join("; ")}, so bit cannot tell which account the marked request identifies, and nothing was recorded. An identity request ties one account: give the actor a different id in each case where it is a different account (for example ${ambiguous[0]?.id ?? "attacker"}_${ambiguous[0]?.accounts[0] ?? "a"}), and mark each identity request with the id of the actor whose session sent it. Then send the observation again under the same operation_id.`;

const actorWords = (actors: readonly IdentityActor[]): string =>
  actors
    .map((actor) => `${actor.id} (account ${actor.account ?? "none"})`)
    .join(", ");

/** How a worker sends and cites an identity request: one sentence, in every refusal. */
const IDENTITY_REQUEST_HOW =
  "For each, send one request to the app's identity endpoint — the one that names the signed-in account, such as /api/me or the profile page — with that actor's session, check that its response names that account (if it names another, you have mixed up your sessions: fix that first), and cite it in requests with identifies set to the actor's id";

/**
 * What `record_observation` says to a positive whose authenticated actors are not all
 * covered by an identity request ({@link identityGaps}).
 */
export const noIdentityRequestRefusal = (
  gaps: readonly IdentityActor[],
): string =>
  `This positive depends on ${actorWords(gaps)}, and no cited request is marked as the identity request for ${gaps.length === 1 ? "that actor" : "those actors"}, so nothing was recorded. ${IDENTITY_REQUEST_HOW}: { "caido_id": "<id>", "kind": "sent", "identifies": "${gaps[0]?.id ?? "<actor id>"}" }. An unauthenticated actor (account null) needs none. If the app has no such endpoint, record the claim as inconclusive with inconclusive_reason no_identity_endpoint. Then send the observation again under the same operation_id.`;

/** What `record_observation` says to a mark naming no actor of its cases. */
export const unknownIdentityActorRefusal = (
  unknown: readonly string[],
  known: readonly string[],
): string =>
  `identifies names ${unknown.join(", ")}, which is no actor of this observation's cases${known.length === 0 ? "" : ` (they are ${known.join(", ")})`}, so nothing was recorded. Set identifies to the id of the actor whose session sent that identity request, or leave it out. Then send the observation again under the same operation_id.`;

/**
 * What `submit_report` says to a report whose observations' authenticated actors are not
 * all covered by a cited identity request. `marked` is what the worker's observations
 * already marked for those actors, by actor: the ids to add to cited_requests.
 */
export const reportNoIdentityRequestRefusal = (
  gaps: readonly IdentityActor[],
  marked: readonly IdentityMark[],
): string => {
  const known = marked.filter((mark) =>
    gaps.some(
      (gap) =>
        gap.id === mark.actorId ||
        (mark.account !== null &&
          gap.account !== null &&
          sameAccount(mark.account, gap.account)),
    ),
  );
  return `This report rests on positives whose cases name ${actorWords(gaps)}, and none of the requests it cites is an identity request for ${gaps.length === 1 ? "that actor" : "those actors"}, so nothing was recorded. ${
    known.length > 0
      ? `Your observations marked ${known.map((mark) => `request ${mark.caidoId} as identifying ${mark.actorId}`).join(", ")}: add ${known.length === 1 ? "it" : "them"} to cited_requests. `
      : ""
  }A report cites only requests your observations cite, and an observation's requests carry the identifies mark: ${IDENTITY_REQUEST_HOW.replace(/^For each, /u, "for an actor with none, ")}, in an observation, then cite it here. If the app has no such endpoint, end the attempt inconclusive with inconclusive_reason no_identity_endpoint.`;
};

/** Where a triaged claim stands. See this module's header. */
export const TriageStatus = Schema.Literals([
  "running",
  "valid",
  "dismissed",
  "pending",
]);
export type TriageStatus = typeof TriageStatus.Type;

/** What a triager answers. `couldnt_check` leaves the claim pending. */
export const TriageVerdict = Schema.Literals([
  "valid",
  "dismissed",
  "couldnt_check",
]);
export type TriageVerdict = typeof TriageVerdict.Type;

/**
 * Why a claim could not be checked. A closed set, because each is acted on differently:
 * start the proxy, select the right project, try again, look at the triager's session.
 */
export const TriageCause = Schema.Literals([
  "proxy_unreachable",
  "request_not_found",
  "timed_out",
  "triager_failed",
]);
export type TriageCause = typeof TriageCause.Type;

/** The causes a triager itself can name, with `couldnt_check`: the rest are bit's to see. */
export const TriagerCause = Schema.Literals([
  "proxy_unreachable",
  "request_not_found",
]);
export type TriagerCause = typeof TriagerCause.Type;

/** Each cause as a chip says it. */
export const TRIAGE_CAUSE_LABELS: Readonly<Record<TriageCause, string>> = {
  // Either way in (Follow-ups E review 1, M1-2): no proxy MCP server registered for the
  // triager's instance — no triager starts — or one registered that did not answer, or hid
  // the session headers a claim's account is told by (Follow-ups J, F-I4).
  proxy_unreachable: "No proxy access",
  request_not_found: "Cited request not found",
  timed_out: "Timed out",
  triager_failed: "Triager failed",
};

/** Each cause as the card's first sentence says it. */
export const TRIAGE_CAUSE_SENTENCES: Readonly<Record<TriageCause, string>> = {
  proxy_unreachable:
    "Could not be checked: the triager had no proxy access — no proxy MCP server is registered for its instance, or the one registered did not answer or hid the session headers.",
  request_not_found:
    "Could not be checked: a cited request is not in the proxy's history.",
  timed_out: "Could not be checked: the triager timed out.",
  triager_failed:
    "Could not be checked: the triager failed — its session ended without a verdict.",
};

/**
 * How one claim is named where a line names it (F5 review 1, L1): a positive observation by
 * its id — or by the claim's own id while it is being checked — and an attempt's **result**
 * as the result. A result's row carries the observation it rests on (`observationId`), and
 * naming the result by it said of a checked, valid observation that it "could not be
 * checked".
 */
export const triageClaimName = (claim: {
  readonly subject?: "observation" | "result" | undefined;
  readonly observationId: string | null;
  readonly triageId: string;
}): string =>
  claim.subject === "result"
    ? `result ${claim.triageId}`
    : (claim.observationId ?? claim.triageId);

/**
 * What a triage-pending card says first (A9b K6): the cause, that nothing waits on the
 * worker, and the two ways forward.
 */
export const triagePendingSentence = (
  cause: TriageCause | null,
  workerRunning: boolean,
): string =>
  `${cause === null ? "Could not be checked." : TRIAGE_CAUSE_SENTENCES[cause]} ${
    workerRunning
      ? "The worker is not waiting on it."
      : "The worker has finished."
  } Re-triage, or decide yourself.`;

/** Who settled a claim: the triager, or the operator from the card. */
export const TriageDecider = Schema.Literals(["triager", "operator"]);
export type TriageDecider = typeof TriageDecider.Type;

/** What started one run of the triager on a claim. */
export const TriageTrigger = Schema.Literals([
  /** The worker's own `record_observation` call. */
  "call",
  /** The one automatic re-triage, for a claim a server stop interrupted. */
  "restart",
  /** The operator's Re-triage. */
  "operator",
  /** The one more try before a claim is marked unchecked, while its goal is in YOLO mode. */
  "yolo",
]);
export type TriageTrigger = typeof TriageTrigger.Type;

/**
 * How many of one attempt's positive observations the triager may dismiss, **however each
 * is worded** (Follow-ups L, fui R1-p1). Counted per attempt — the attempt that opened its
 * harness session, so the count survives a Resume — and not per claim text: a reworded
 * claim was a fresh "1 of 3". On the last one the worker is told to record the claim as
 * inconclusive (`triage_dismissed`), and a further positive in the attempt is refused
 * without a triage. A result's dismissals are counted apart (`MAX_RESULT_DISMISSALS`).
 */
export const MAX_TRIAGE_DISMISSALS = 3;

/** The most characters of a verdict's or an operator's reason. */
export const MAX_TRIAGE_REASON_CHARS = 2_000;

/**
 * One claim's identity within an attempt: the tested claim with case, punctuation and
 * spacing folded away. Dismissals are kept under it, but an observation's are **counted**
 * across all of its attempt's keys (Follow-ups L, fui R1-p1): a claim reworded is another
 * key, never a fresh count. It holds letters, digits and spaces only.
 */
export const triageClaimKey = (testedClaim: string): string =>
  testedClaim
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();

/** What a result's claim key starts with ({@link resultClaimKey}); no observation's can. */
export const RESULT_CLAIM_KEY_PREFIX = "result:";

/**
 * A **result's** identity within an attempt, for counting its dismissals (F5 review 1, N4):
 * its own namespace, so an observation worded exactly as the result's claim never shares
 * the result's three — nor the other way round. An observation's key holds letters,
 * digits and spaces only, so no observation can spell this one.
 */
export const resultClaimKey = (resultClaim: string): string =>
  `${RESULT_CLAIM_KEY_PREFIX}${triageClaimKey(resultClaim)}`;

/** What a worker is told when its positive was checked and stands. */
export const TRIAGE_VALID_DETAIL =
  "The triager checked this positive against the requests you cited: valid. It is recorded.";

/** What a worker is told when its positive could not be checked. */
export const triagePendingDetail = (cause: TriageCause): string =>
  `This positive is recorded and awaits a check: ${TRIAGE_CAUSE_SENTENCES[
    cause
  ].replace(
    /^Could not be checked: /u,
    "",
  )} Nothing waits on you: carry on, and do not record it again. Its intent stays open until the check is made.`;

/**
 * What a worker is told when the triager dismissed its positive: the reason, which
 * dismissal this is among its attempt's positives on any of the same requests (Follow-ups
 * M, ful R1-L1), and what to do next.
 */
export const triageDismissedDetail = (
  reason: string,
  dismissal: number,
): string =>
  dismissal >= MAX_TRIAGE_DISMISSALS
    ? `The triager dismissed this positive, and nothing was recorded (dismissal ${String(dismissal)} of ${String(MAX_TRIAGE_DISMISSALS)} in this attempt on any of these requests): ${reason} Record no further positive on these requests: record this claim as inconclusive with inconclusive_reason "triage_dismissed", say in limitations what the triager found missing, and carry on.`
    : `The triager dismissed this positive, and nothing was recorded (dismissal ${String(dismissal)} of ${String(MAX_TRIAGE_DISMISSALS)} in this attempt on any of these requests, however each claim is worded): ${reason} If the claim still holds, fix the evidence — send or cite the requests that show it — and record it again under a new operation_id.`;

/**
 * What a worker is told when it records a positive whose cited requests overlap three
 * dismissed positives of its attempt.
 */
export const TRIAGE_STRIKES_REFUSAL = `The triager has dismissed ${String(MAX_TRIAGE_DISMISSALS)} of this attempt's positives that cite any of the same requests, however each claim was worded, so this one was not sent and nothing was recorded. Record it as inconclusive with inconclusive_reason "triage_dismissed", and carry on. A positive on requests of its own, such as a separate control, has its own count.`;

/** What `record_observation` says when a positive cites no request. */
export const NO_CITED_REQUEST_REFUSAL =
  'A positive observation must cite at least one stored proxy request in requests, and this call cited none, so nothing was recorded. Send the request with the proxy\'s send tools and cite the id it returns as { "caido_id": "<id>", "kind": "sent" }; cite a request that already existed, and that you did not replay because it changes state or is one-time, as { "caido_id": "<id>", "kind": "referenced", "why_not_replayed": "<why>" }. Then send the observation again under the same operation_id.';

/** One run of the triager on a claim: a session of its own. */
export const TriageRunView = Schema.Struct({
  runId: Schema.String,
  /** Which run of the claim this is, from 1. */
  number: Schema.Int,
  trigger: TriageTrigger,
  /** The harness's id for the triager's session, or null when none opened. */
  sessionId: Schema.NullOr(Schema.String),
  instanceId: Schema.NullOr(Schema.String),
  /**
   * The driver of the harness it ran on (`claude-code`, `pi`), as recorded when it started
   * (F4 review 2, N2), so a run still says which harness it ran on after its instance is
   * removed. The page no longer warns on it: a check is confined on both harnesses since
   * Follow-ups H. Absent for an older run.
   */
  driver: Schema.optionalKey(Schema.String),
  model: Schema.NullOr(Schema.String),
  thinking: Schema.NullOr(Schema.String),
  startedAt: Schema.Finite,
  endedAt: Schema.NullOr(Schema.Finite),
  /** What it answered; null while it runs and when it ended without a verdict. */
  verdict: Schema.NullOr(TriageVerdict),
  /** Why it left the claim pending, when it did. */
  cause: Schema.NullOr(TriageCause),
  /** Its reason, in its own words: untrusted agent text. */
  reason: Schema.NullOr(Schema.String),
});
export type TriageRunView = typeof TriageRunView.Type;

/**
 * One triaged claim as the browser reads it: an observation's triage state, a pending
 * card, or a dismissed record under its attempt.
 */
export const TriageView = Schema.Struct({
  triageId: Schema.String,
  /**
   * What was checked (findings loop F5): an `observation` — a positive a worker recorded —
   * or a `result`, the positive result of a fact-check or verification attempt, checked
   * inside its `end_attempt`. Absent on a claim read by an older build: an observation.
   */
  subject: Schema.optionalKey(Schema.Literals(["observation", "result"])),
  /**
   * The observation it became; null while running and for a claim dismissed in its call.
   * For a `result`, the attempt's positive observation the result rests on.
   */
  observationId: Schema.NullOr(Schema.String),
  attemptId: Schema.String,
  intentId: Schema.String,
  goalId: Schema.NullOr(Schema.String),
  status: TriageStatus,
  cause: Schema.NullOr(TriageCause),
  /** The triager's reason, or the operator's for a Dismiss. Untrusted text. */
  reason: Schema.NullOr(Schema.String),
  decidedBy: Schema.NullOr(TriageDecider),
  /**
   * Which dismissal in its attempt this was (1–3), for a dismissed one: of the attempt's
   * observations, or of its result. Before Follow-ups L an observation's was counted per
   * claim text, so an older record may say "1" for a reworded claim.
   */
  dismissal: Schema.NullOr(Schema.Int),
  testedClaim: Schema.String,
  resultLine: Schema.String,
  requests: Schema.Array(StoredCitedRequest),
  runs: Schema.Array(TriageRunView),
  /** Since when bit has given up checking it (YOLO mode); absent for any other. */
  uncheckedAt: Schema.optionalKey(Schema.Finite),
  createdAt: Schema.Finite,
  updatedAt: Schema.Finite,
});
export type TriageView = typeof TriageView.Type;

/** What an observation carries of its triage: enough for its chip and its line. */
export const ObservationTriage = Schema.Struct({
  triageId: Schema.String,
  status: Schema.Literals(["valid", "pending"]),
  cause: Schema.NullOr(TriageCause),
  decidedBy: Schema.NullOr(TriageDecider),
  /**
   * bit tried to check it once more in YOLO mode, could not, and gave up (round yolo1). It
   * holds nothing back, supports no finding and no close; the operator can still check it.
   */
  unchecked: Schema.optionalKey(Schema.Literal(true)),
  /**
   * **Contested by its attempt's result check** (F5 review 1, L8 / M3). Present when the
   * newest settled check of the result its worker ended with — over a request this
   * observation cites — came to *dismissed*.
   *
   * Its worker is its harness session (F5 review 2, L5): the attempt that recorded it, or
   * one that reopened the same session after a pause or a Resume. The guard, the gate and
   * the dismissal count follow the session, and so does the mark.
   *
   * The two triage points can disagree on identical evidence: seen live, a weak triager
   * called an observation valid and then dismissed the attempt's result over the same
   * request. bit does not decide which check was right, and it does not dismiss the
   * observation — the same triager may be the one that is wrong. It stops presenting the
   * observation as settled: the mark travels with the observation's triage state, so
   * every reader of one has the other. It goes when a later check of that session's
   * result over one of the same requests stands as valid.
   */
  contested: Schema.optionalKey(
    Schema.Struct({
      /** The result claim whose dismissal contests it. */
      triageId: Schema.String,
      /** The triager's reason, or the operator's. Untrusted text. */
      reason: Schema.NullOr(Schema.String),
      decidedBy: Schema.NullOr(TriageDecider),
      /**
       * The attempt whose result check it was, when that is **another** attempt of the
       * same harness session — the one that carried the session on, or the one it
       * continued (L5). Absent when it was the observation's own attempt.
       */
      byAttemptId: Schema.optionalKey(Schema.String),
      /**
       * The requests this observation cites that the dismissed result check was over: what
       * the mark matched on (F6a review 2, L1), so a reader that flags those requests needs
       * no second read of the check.
       */
      requestIds: Schema.optionalKey(Schema.Array(Schema.String)),
    }),
  ),
});
export type ObservationTriage = typeof ObservationTriage.Type;

/** The mark's words, wherever an observation is named in a line. */
export const CONTESTED_MARK = "contested by its attempt's result check";

/** An observation's triage in a line an agent reads: `triage valid`, `triage pending (…)`. */
export const observationTriageWords = (triage: {
  readonly status: string;
  readonly cause: TriageCause | null;
  readonly decidedBy?: TriageDecider | null;
  readonly unchecked?: true | undefined;
  readonly contested?:
    | {
        readonly decidedBy: TriageDecider | null;
        readonly byAttemptId?: string | undefined;
      }
    | undefined;
}): string =>
  `${
    triage.status === "valid"
      ? triage.decidedBy === "operator"
        ? "triage: marked valid by the operator"
        : "triage: valid"
      : triage.status === "pending"
        ? `triage pending (${
            triage.cause === null
              ? "not checked"
              : TRIAGE_CAUSE_LABELS[triage.cause].toLowerCase()
          }) — ${triage.unchecked === true ? "unchecked: bit tried twice and could not check it, so it counts as inconclusive and supports no finding and no close" : "its intent stays open until it is checked"}`
        : `triage: ${triage.status}`
  }${
    // Never said as settled once its own attempt's result check disagreed (L8 / M3).
    triage.contested === undefined
      ? ""
      : ` · ${CONTESTED_MARK}: ${triage.contested.decidedBy === "operator" ? "the operator" : "the triager"} dismissed the result ${
          triage.contested.byAttemptId === undefined
            ? "its attempt ended with"
            : // The same worker, working as another attempt of its session (L5).
              `attempt ${triage.contested.byAttemptId} ended with, in the same worker session,`
        } over a request this observation cites. Read why before you build on it (read_attempt lists the dismissal and its reason), and check it yourself`
  }`;

/** What the operator's three actions on a pending positive are called. */
export const TriageAction = Schema.Literals([
  "retriage",
  "mark_valid",
  "dismiss",
]);
export type TriageAction = typeof TriageAction.Type;

/** No claim of this id on this target. */
export class TriageNotFound extends Schema.TaggedError<TriageNotFound>()(
  "TriageNotFound",
  { triageId: Schema.String, detail: Schema.String },
  { httpApiStatus: 404 },
) {
  override get message(): string {
    return this.detail;
  }
}

/**
 * An action on a positive that was not taken, in a sentence: it is no longer waiting for a
 * check (`not_pending`), a check of it is already running (`check_running`), a Dismiss came
 * without its reason (`reason_required`), no triager can be run here (`unavailable`), or a
 * result was to be marked valid whose positive observation is gone (`nothing_under_it`).
 * Nothing changed.
 */
export class TriageActionRefused extends Schema.TaggedError<TriageActionRefused>()(
  "TriageActionRefused",
  {
    reason: Schema.Literals([
      "not_pending",
      "check_running",
      "reason_required",
      "unavailable",
      "nothing_under_it",
    ]),
    detail: Schema.String,
  },
  { httpApiStatus: 409 },
) {
  override get message(): string {
    return this.detail;
  }
}

/** The operator's Dismiss of a pending positive: the reason is required. */
export const TriageDismissal = Schema.Struct({
  reason: Schema.optional(Schema.String),
});
export type TriageDismissal = typeof TriageDismissal.Type;

/** No run of this id on this target. */
export class TriageRunNotFound extends Schema.TaggedError<TriageRunNotFound>()(
  "TriageRunNotFound",
  { runId: Schema.String, detail: Schema.String },
  { httpApiStatus: 404 },
) {
  override get message(): string {
    return this.detail;
  }
}
