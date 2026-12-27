/**
 * The browser-facing HTTP API, declared once.
 *
 * This module is the *only* description of what the browser app may ask the server for.
 * The server implements it with `HttpApiBuilder` and the web app derives its client with
 * `HttpApiClient.make`, so a renamed endpoint, a changed payload or a new error member
 * is a compile error on both sides rather than a runtime 404. Writing the paths and the
 * JSON shapes twice — once in a route table and once in a `fetch` wrapper — is how the
 * two drift, and it is the single thing this file exists to prevent.
 *
 * **It describes admission, not just shape.** {@link SessionGuard} is declared here, so
 * "which endpoints need a session" is part of the contract the client is generated
 * from: the client cannot call a guarded endpoint without supplying a bearer, and the
 * server cannot serve one without implementing the guard.
 *
 * **It does not describe the two routes that were already there.** `/api/v1/health` and
 * `/api/v1/mcp` keep their own admission postures and their own hand-written router
 * registrations, for the reasons recorded on `apps/server/src/http/controlPlane.ts`. They
 * are served on the same listener as this API and are deliberately not re-posted through
 * it: `/api/v1/health` admits anyone, and `/api/v1/mcp` fails closed on an MCP
 * credential. Folding either into a group that carries {@link SessionGuard} would change
 * what it admits. (A third, the unauthenticated `/api/v1/policy/decide`, went with the
 * policy gate on 2026-11-06: the A6 plan's "Policy gate removed" entry.)
 *
 * **Browser-safe.** `effect/http-api` and `effect/http` contain no `node:` or `bun:`
 * imports at any depth (verified against `effect@4.0.5`'s sources), so declaring the API
 * here does not drag server code into the browser bundle. Every module under
 * `effect/http-api` is marked `@stability unstable`; the shapes used here were checked
 * against the installed types rather than against v3 examples.
 */
import { Context, Schema } from "effect";
import {
  HttpApi,
  HttpApiEndpoint,
  HttpApiGroup,
  HttpApiMiddleware,
  HttpApiSchema,
  HttpApiSecurity,
} from "effect/http-api";

import { AgentsView } from "./agents";
import {
  AgentDeletePlan,
  AgentDeleteRefused,
  AgentDetailView,
  AgentFolderDraft,
  AgentFolderInvalid,
  AgentFolderView,
  AgentNotFound,
} from "./agentFiles";
import {
  BriefDeletePlan,
  BriefDeleteRefused,
  BriefDetailView,
  BriefFolderView,
  BriefNotFound,
} from "./briefFiles";
import { SkillFolderView } from "./skillFiles";
import { EventsQuery, EventsView } from "./eventLog";
import {
  ObservationNotFound,
  TargetObservationDetail,
  TargetObservationsQuery,
  TargetObservationsView,
} from "./targetObservations";
import {
  FactDraft,
  FactEdit,
  FactKeep,
  FactMove,
  FactMoveRefused,
  FactNotFound,
  FactsView,
} from "./facts";
import {
  FindingDetailView,
  FindingProofContentView,
  FindingProofRefused,
  FindingNotFound,
  FindingWithdrawal,
  FindingWithdrawRefused,
  FindingsView,
} from "./findings";
import {
  ConstraintApproval,
  ConstraintDraft,
  ConstraintEdit,
  ConstraintMove,
  ConstraintMoveRefused,
  ConstraintNotFound,
  ConstraintReasonRequired,
  ConstraintRejection,
  ConstraintsView,
} from "./constraints";
import {
  ConversationModelDraft,
  ConversationModelRefused,
  ConversationModelSwitched,
} from "./conversationModel";
import {
  ConversationActivity,
  ConversationStopped,
  ConversationStopRefused,
} from "./conversationTurn";
import { ConversationContext } from "./conversationContext";
import {
  TriageActionRefused,
  TriageDismissal,
  TriageNotFound,
  TriageRunNotFound,
  TriageRunView,
  TriageView,
} from "./triage";
import {
  ReportDecisionRefused,
  ReportDecisionView,
  ReportCheckedView,
  ReportRunNotFound,
  ReportRunView,
  ReportOperatorDecision,
} from "./reports";
import { CONVERSATION_MESSAGE_MAX_CHARS } from "./conversation";
import { AssetView } from "./asset";
import {
  SurfaceChangeRefused,
  SurfaceChangeView,
  SurfaceMergeDraft,
  SurfaceNodeView,
  SurfacePathUnknown,
  SurfaceSplitDraft,
  SurfaceTreeView,
} from "./surface";
import {
  ConnectionWithdrawRefused,
  ConnectionWithdrawal,
  ConnectionWithdrawn,
  PermissionChoice,
  PermissionRefused,
  PermissionSet,
  SurfaceContextsView,
} from "./executionContextViews";
import { GoalSurfaceView, SurfaceNodeRecordsView } from "./surfaceGraph";
import { ScopeEntryDraft, ScopeLabelDraft, ScopeView } from "./scope";
import { GoalDraft, GoalEndDraft, GoalPauseDraft, GoalView } from "./goal";
import {
  BriefingCeilingView,
  GoalDefaultsView,
  TargetRunLimitDraft,
  TargetRunLimitView,
  SettingsProblem,
  GoalPinDraft,
  GoalSettingsDraft,
  GoalSettingsResetDraft,
  GoalSettingsView,
  SaveAsDefaultsDraft,
  SaveAsDefaultsResult,
} from "./goalSettings";
import { GoalLinkDraft, GoalLinkRefused, GoalReadsView } from "./goalReads";
import {
  GoalConversationRefused,
  GoalConversationView,
  GoalMessageDraft,
  NewGoalSessionDraft,
  GoalSessionEnded,
  GoalSessionRefused,
  GoalSessionsView,
  GoalTurnAccepted,
} from "./goalAgent";
import {
  MessageUploadRefused,
  MessageWithFilesDraft,
  UploadedFileBytes,
  UploadedFileRefused,
} from "./messageUpload";
import {
  GoalObservationView,
  IntentDraft,
  IntentRejectDraft,
  ResumeIntentDraft,
  StopWorkerDraft,
  SuggestWorkerDraft,
  IntentRunOrder,
  IntentView,
  GoalGlanceView,
} from "./intent";
import { API_PREFIX, apiPath } from "./http";
import {
  PlanRefused,
  PlanDraft,
  PlanRoundStarted,
  PlanRoundView,
  RoundDraftView,
  RoundNarration,
  RoundNarrationSource,
  RoundNotFound,
  StageBriefingView,
  RunningRound,
} from "./plan";
import {
  GoalPlannerChannelsView,
  PlannerQuestionRefused,
} from "./plannerChannels";
import { AgentSessionsQuery, AgentSessionsView } from "./agentSessions";
import { NeedsYouCounts, NeedsYouView } from "./needsYou";
import { LiveFrame, LiveItem } from "./live";
import { GoalDecisionsView, GoalYoloDraft, YoloRefused } from "./yolo";
import {
  QuestionAnswerRequest,
  QuestionRefused,
  QuestionSettled,
} from "./question";
import { HarnessModelView, ModelOptionSelection } from "./modelOption";
import { SubagentStopped, SubagentStopRefused } from "./subagent";
import {
  ImporterConversationRefused,
  ImporterConversationView,
  ImporterMessageDraft,
  ImporterModelView,
  ImporterSessionsView,
  ImporterTurnAccepted,
  ProgramLink,
  ScopeImportView,
} from "./scopeImport";

/** Epoch milliseconds. `Schema.Finite` so NaN and Infinity are refused, not shipped. */
const EpochMillis = Schema.Finite.annotate({
  description: "Epoch milliseconds.",
});

/* ── Paths ───────────────────────────────────────────────────────────────────── */

/** Where a browser exchanges the server password for a session token. */
export const SESSION_PATH = apiPath("session");
/** The target registry, read and appended to. */
export const TARGETS_PATH = apiPath("targets");
/** The server-side folder picker. */
export const FOLDERS_PATH = apiPath("folders");
/** Which agent harnesses this server configures, and what each will run. */
export const HARNESSES_PATH = apiPath("harnesses");
/** Which model the scope importer will run on, resolved against the live catalogue. */
export const IMPORTER_MODEL_PATH = apiPath("importer-model");
/** The agents a conversation can run as: the registry, as a chip lists it. */
export const agentsPath = (targetId: string) =>
  apiPath(`targets/${encodeURIComponent(targetId)}/agents`);

/* ── Session ─────────────────────────────────────────────────────────────────── */

/**
 * What a browser sends to open a session.
 *
 * The password is the one the server generated on its first boot and printed once. It
 * travels in a request body rather than a query string so it cannot land in an access
 * log, and the control plane's router is built with the request logger disabled.
 */
export const SessionRequest = Schema.Struct({
  password: Schema.String,
});
export type SessionRequest = typeof SessionRequest.Type;

/** A granted browser session. The token is a bearer for every guarded endpoint. */
export const SessionOpened = Schema.Struct({
  token: Schema.NonEmptyString,
  issuedAt: EpochMillis,
  expiresAt: EpochMillis,
});
export type SessionOpened = typeof SessionOpened.Type;

/**
 * A refused session, with the reason the Connect screen needs.
 *
 * The screen renders two different failures against two different fields: a refused
 * password belongs to the password field, and "no server answered" belongs to the URL
 * field. Only the first is a *response*, so only the first is modelled here — a server
 * that is not running cannot send a reason, and a client that invented one would be
 * guessing. The web app classifies a transport failure as unreachable itself, and that
 * division is the whole point of this being a typed refusal rather than a bare 401.
 *
 * `no_password_set` is a real fail-closed case rather than a theoretical one: if the
 * settings row is missing or unreadable the server refuses every password instead of
 * accepting any.
 */
export class SessionRefused extends Schema.TaggedError<SessionRefused>()(
  "SessionRefused",
  {
    reason: Schema.Literals(["invalid_password", "no_password_set"]),
    detail: Schema.String,
  },
  { httpApiStatus: 401 },
) {
  override get message(): string {
    return `${this.reason}: ${this.detail}`;
  }
}

/** Signing out: the session's stored row is gone (round "lan"). */
export const SessionClosed = Schema.Struct({
  signedOut: Schema.Literal(true),
});
export type SessionClosed = typeof SessionClosed.Type;

/**
 * A request that carried no usable session.
 *
 * `missing` and `expired` are distinguished because the UI treats them differently: a
 * missing token is a first visit and lands on Connect quietly, while an expired one is
 * the "your session ended" notice. `unknown` covers a token the server holds no
 * session for: one never issued, one signed out, and every one a password change or a
 * restore ended. Sessions are stored (round "lan"), so a restart ends none of them.
 */
export class Unauthenticated extends Schema.TaggedError<Unauthenticated>()(
  "Unauthenticated",
  {
    reason: Schema.Literals(["missing", "unknown", "expired"]),
  },
  { httpApiStatus: 401 },
) {
  override get message(): string {
    return `no session: ${this.reason}`;
  }
}

/**
 * The session the guard resolved, provided to every guarded handler.
 *
 * A handler reads its identity from here rather than from a header, so an endpoint
 * cannot accidentally trust a value the client chose.
 */
export class SessionActor extends Context.Service<
  SessionActor,
  {
    readonly sessionId: string;
    readonly issuedAt: number;
    readonly expiresAt: number;
  }
>()("bit/api/SessionActor") {}

/**
 * The guard on every endpoint a browser session is required for.
 *
 * `requiredForClient` is `true`, so the generated client will not compile without a
 * client-side middleware that attaches the token. That is deliberate: forgetting the
 * bearer should be a type error, not a 401 discovered by clicking.
 *
 * **This is not the MCP bearer.** The two registries are separate services with separate
 * token spaces (`apps/server/src/http/browserSessions.ts` and
 * `apps/server/src/mcp/credentials.ts`), and neither resolver can see the other's map, so
 * an MCP credential cannot open a browser session and a session token cannot satisfy the
 * MCP route. One registry with a kind flag would make that a code review away from being
 * untrue.
 */
export class SessionGuard extends HttpApiMiddleware.Service<
  SessionGuard,
  {
    provides: SessionActor;
    requires: never;
  }
>()("bit/api/SessionGuard", {
  requiredForClient: true,
  security: { bearer: HttpApiSecurity.bearer },
  error: Unauthenticated,
}) {}

/**
 * The body-size limit on every route that creates, checks or ends a browser session: the
 * three `/session` endpoints (round "lan"). A body over the server's limit is refused
 * `413` before the endpoint decodes its payload or runs its handler. Server-side only: it
 * asks nothing of the client, whose sign-in is a few dozen bytes.
 */
export class AuthBodyLimit extends HttpApiMiddleware.Service<AuthBodyLimit>()(
  "bit/api/AuthBodyLimit",
) {}

/**
 * What a reload needs to know to stay signed in.
 *
 * The probe exists so the web app can answer "is this stored token still good?" without
 * side effects and without guessing. It also hands back the two roots the New target
 * dialog needs, so the browser does not hardcode a path it cannot verify.
 */
export const SessionProbe = Schema.Struct({
  sessionId: Schema.String,
  issuedAt: EpochMillis,
  expiresAt: EpochMillis,
  /** The only directory the folder picker will look inside. */
  workspaceRoot: Schema.String,
  /**
   * Where every target's directory lives (`HUNT_ROOT`): a target's database is
   * `<huntRoot>/<id>/hunt.sqlite`. `control.sqlite` is elsewhere, under `BIT_CONFIG_DIR`.
   */
  huntRoot: Schema.String,
});
export type SessionProbe = typeof SessionProbe.Type;

/* ── Targets ─────────────────────────────────────────────────────────────────── */

/**
 * Why a listed target cannot be opened.
 *
 * A target is listed whether or not it is available — a registry row whose directory is
 * gone is the only remaining record that the engagement happened, so it is never hidden.
 * The reason says which of the two independent things went wrong: the filesystem
 * (`*_missing`) or the schema (`schema_unavailable`, `never_migrated`).
 */
export const TargetUnavailableReason = Schema.Literals([
  /** `<fleet root>/targets/<id>/` is not there. */
  "folder_missing",
  /** The directory is there but `hunt.sqlite` is not. */
  "database_missing",
  /** The folder the operator picked for this engagement is not there. */
  "workspace_missing",
  /** The last fleet sweep could not migrate this target's file. */
  "schema_unavailable",
  /** No sweep has ever looked at this target in this installation. */
  "never_migrated",
]);
export type TargetUnavailableReason = typeof TargetUnavailableReason.Type;

/**
 * One row of the target rail.
 *
 * Everything here is answerable from the control tier plus a `stat`, and it stays that
 * way now that the per-target store resolver exists. Counting what one target holds means
 * opening that target's file; a list of N targets would open N databases to draw one
 * screen. So the rail opens nothing, and the counts arrive with {@link TargetView} when a
 * target is actually opened.
 */
export const TargetSummary = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  scopeNote: Schema.String,
  /** The folder the operator picked, or `null` for a target registered without one. */
  workspacePath: Schema.NullOr(Schema.String),
  /** `<fleet root>/targets/<id>` — the directory `rm -rf` deletes. */
  dataDirectory: Schema.String,
  createdAt: EpochMillis,
  archivedAt: Schema.NullOr(EpochMillis),
  /**
   * When this target's own files were last written, from the filesystem.
   *
   * Not "when the agent last did something", which would need the event log. It is the
   * honest answer available without opening the target's database, and it falls back to
   * `createdAt` when nothing can be stat'd.
   */
  lastActivityAt: EpochMillis,
  available: Schema.Boolean,
  unavailableReason: Schema.NullOr(TargetUnavailableReason),
  /** Operator-facing prose: what the last sweep, or this check, found. */
  detail: Schema.String,
  /** The highest hunt-chain migration id that target's file holds. */
  appliedThrough: Schema.NullOr(Schema.Int),
});
export type TargetSummary = typeof TargetSummary.Type;

/**
 * How much one target's own database holds.
 *
 * These are the numbers the hunt view's header shows, and the first numbers in this
 * application that come from a target's own `hunt.sqlite` rather than from the registry.
 * Reading them means opening that file, which is why {@link TargetSummary} — one row per
 * target in a list of all of them — still has none of them: the rail answers from
 * `control.sqlite` plus a `stat` and opens nothing, and opening N databases to draw a
 * list would make the cheap screen the expensive one.
 *
 * **Every field is named after the table it counts.** The sidebar says "Hunts" and
 * "Findings"; the schema has `intents` and no findings table at all. Which stored thing
 * those labels name is a question the flow that designs those screens answers, and a
 * field called `findings` would have to be filled with something — so there isn't one. A
 * screen showing a number it cannot source is the one failure an operator cannot see
 * through.
 *
 * A snapshot, not a subscription: a running attempt may have added to the file between
 * this being read and being rendered.
 */
export const TargetCounts = Schema.Struct({
  goals: Schema.Int,
  intents: Schema.Int,
  attempts: Schema.Int,
  /** Attempts still `running` or `uncertain` — the only count here that can fall. */
  unsettledAttempts: Schema.Int,
  observations: Schema.Int,
  assets: Schema.Int,
  /**
   * Of {@link assets}, those no scope entry and no label covers (round estate): the rail's
   * "not covered" badge on Scope. Counted off the one read that implements the scope
   * ladder, so it is the Surface graph's "Not covered" figure.
   */
  uncoveredAssets: Schema.Int,
  events: Schema.Int,
  /**
   * Constraints that wait for the operator (surface tree ST3b-2): a policy rule, or one a
   * goal's butler sent on. The rail's count.
   */
  waitingConstraints: Schema.Int,
  /** Live findings, the ones not withdrawn (round findpage): the rail's quiet count. */
  findings: Schema.Int,
});
export type TargetCounts = typeof TargetCounts.Type;

/**
 * One opened target: the row the rail already had, plus what its own file holds.
 *
 * The summary is repeated rather than referenced so a deep link works on a cold start.
 * Opening `/t/<id>` in a fresh tab has no rail to read a name and a scope note out of, and
 * a header that waited for the list before it could render would show an empty frame
 * first. One request answers the whole header.
 */
export const TargetView = Schema.Struct({
  target: TargetSummary,
  counts: TargetCounts,
  /**
   * Up to 20 latest persisted reconciliation outcomes whose status is still current.
   * A normal settlement after a `still_running` sweep removes that stale notice. This
   * is not the full recovery audit history, which remains in the target database.
   */
  recoveries: Schema.Array(
    Schema.Struct({
      attemptId: Schema.String,
      /** The intent and goal it ran under, so a page can say it where the work is. */
      intentId: Schema.String,
      goalId: Schema.NullOr(Schema.String),
      status: Schema.String,
      disposition: Schema.String,
      observedStatus: Schema.String,
      detail: Schema.String,
      reconciledAt: EpochMillis,
    }),
  ),
});
export type TargetView = typeof TargetView.Type;

/**
 * No target under that id.
 *
 * `invalid_target_id` is distinguished from `unknown_target` because they are different
 * facts: the first is a string that could never name a target — a target id becomes a
 * directory name, and the rule is on `persistence/fleet.ts` — and the second is a
 * well-formed id nothing is registered under. A deep link to a target that was never
 * created and a deep link someone truncated are different mistakes.
 */
export class TargetNotFound extends Schema.TaggedError<TargetNotFound>()(
  "TargetNotFound",
  {
    reason: Schema.Literals(["unknown_target", "invalid_target_id"]),
    targetId: Schema.String,
    detail: Schema.String,
  },
  { httpApiStatus: 404 },
) {
  override get message(): string {
    return `${this.reason} (${this.targetId}): ${this.detail}`;
  }
}

/**
 * The target is registered, and it will not open.
 *
 * This is the partial-failure policy of `persistence/fleet.ts` arriving at the HTTP
 * surface: a target whose directory is gone, whose database is missing or whose schema
 * did not migrate is refused **by name, on its own route**, while every other target
 * keeps being served from the same listener. One unreadable file is one failed request,
 * never a failed process.
 *
 * `reason` is {@link TargetUnavailableReason}, the same vocabulary the rail dims a row
 * with, and `detail` is the same sentence. That is deliberate: the list and this route
 * cannot disagree about why a target cannot be opened, because they are reading the same
 * check.
 *
 * `409` rather than `404` — the row exists — and rather than `503`, which is about the
 * server rather than about one of the things it holds. It is a conflict between what the
 * registry records and what is on disk, and it is the operator's to resolve: put the
 * folder back, or restart so the next sweep re-migrates the file.
 */
export class TargetUnavailable extends Schema.TaggedError<TargetUnavailable>()(
  "TargetUnavailable",
  {
    reason: TargetUnavailableReason,
    targetId: Schema.String,
    detail: Schema.String,
  },
  { httpApiStatus: 409 },
) {
  override get message(): string {
    return `${this.reason} (${this.targetId}): ${this.detail}`;
  }
}

/**
 * Which harness and model an import runs on, when the operator picked one (D15).
 *
 * **{@link RunDraft}'s instance, model and options fields, spelled the same way and meaning
 * the same things**, rather than a new shape: the picker on the create-target screen is the
 * picker in the composer, and a second vocabulary for "which model" would be a second
 * resolution path. All are optional and so is the whole struct, so a draft that says nothing about
 * the model gets D15's rule applied to the live catalogue — which is the common case,
 * because the screen preselects what that rule already answered.
 *
 * **`modelOptions` is `RunDraft`'s too, and means the same thing.** The importer is a
 * conversation now (S2), so reasoning depth on it is a control for something: the session
 * reads the program's pages and then takes the operator's follow-ups, and a second turn on
 * a hard page is where thinking harder pays. The same {@link ModelOptionSelection}s, the
 * same resolution rules in `modelOption.ts`, and the same load-bearing absence: a
 * selection is here only if the operator *set* it, so an empty list would claim an opinion
 * and stop the harness applying its own default. Options the resolved model does not offer
 * are dropped on arrival, as a run's are.
 */
export const ImportModelDraft = Schema.Struct({
  instanceId: Schema.optional(Schema.String),
  model: Schema.optional(Schema.String),
  modelOptions: Schema.optional(Schema.Array(ModelOptionSelection)),
});
export type ImportModelDraft = typeof ImportModelDraft.Type;

/** What the New target screen submits. */
export const TargetDraft = Schema.Struct({
  /** A folder inside the configured workspace root. */
  workspacePath: Schema.NonEmptyString,
  name: Schema.NonEmptyString,
  /**
   * A note for people, not for the agent.
   *
   * Still `scope_note` in the registry and still the target card's human description. It
   * stopped being presented as something machine-readable when the structured scope
   * landed, and the field that replaced its old job is {@link programLinks} below.
   */
  scopeNote: Schema.String,
  /**
   * The program's own pages, for the scope importer to read (D13).
   *
   * **Empty is the normal case and is not a degraded one.** A target with no program page
   * is still one click: the links are optional, the primary button never renames, and a
   * target created with none is identical to one whose every link yielded nothing — both
   * have no scope yet and the Scope page says what that means.
   *
   * **Not bounded here, and the ceiling is applied rather than enforced.** One session
   * reads all of them (D15), so they share one context window and there has to be a limit
   * — but a draft carrying nine links is accepted and the first `SCOPE_IMPORT_MAX_LINKS`
   * are read, with the rest reported on `ScopeImportView.droppedLinks` and shown on the
   * panel. An operator who pasted nine pages wants the first eight read far more than they
   * want the creation refused for a bound they cannot see from the form.
   *
   * Each link is a {@link ProgramLink}: an absolute `http` or `https` URL, checked on the
   * server rather than trusted from the browser's `type="url"`, because
   * `importerPrompt.ts` interpolates these into the prompt and says of itself that
   * everything in it is this application's own words or a URL the operator typed.
   *
   * **Optional, and absent means the same as empty**, which is the opposite of how
   * {@link RunDraft}'s `modelOptions` treats the distinction. There the difference is
   * load-bearing: an empty list of options would claim an opinion where there is none and
   * would stop a model applying its own default. Here there is no third thing an absent
   * list could mean — no links and zero links are both "import nothing" — so demanding the
   * field would be demanding that every caller say "nothing" out loud.
   */
  programLinks: Schema.optional(Schema.Array(ProgramLink)),
  /**
   * Which model the importer runs on, when the operator chose.
   *
   * Absent means "resolve the default against the live catalogue", which is what the
   * screen sends when the operator leaves the picker alone. It is meaningless without
   * {@link programLinks}: no links means no importer, and a model choice with no agent to
   * run is a control for nothing — so a draft carrying one and no links is accepted and the
   * choice is simply never used, rather than refused for a contradiction the operator
   * cannot see.
   */
  importModel: Schema.optional(ImportModelDraft),
});
export type TargetDraft = typeof TargetDraft.Type;

/**
 * A registered target, and the import that was started alongside it.
 *
 * **A wrapper rather than two more fields on {@link TargetSummary}**, because that struct
 * is one row of the target list and an `importId` on every row would be a field that is
 * null for every target but the one just created. Creation is the only moment an import
 * handle exists, so it belongs on creation's own answer.
 *
 * {@link scopeImport} being null is not a failure. It is what "no program links" looks
 * like, and per D15 it is also what "links were given and this server has no harness to
 * read them with" looks like — in which case {@link importDetail} says so and the operator
 * lands on a target that is created, registered and entirely usable with no scope.
 */
export const TargetCreated = Schema.Struct({
  target: TargetSummary,
  /** The import to watch, when one started. */
  scopeImport: Schema.NullOr(
    Schema.Struct({
      importId: Schema.String,
      /** As resolved, never as asked: the picker's choice may have been a dead instance. */
      harnessInstanceId: Schema.String,
      model: Schema.String,
    }),
  ),
  /**
   * Why no import is running, when links were given and one could not start.
   *
   * Null when {@link scopeImport} is set, and null when no links were given — there is
   * nothing to explain about an import nobody asked for.
   */
  importDetail: Schema.NullOr(Schema.String),
});
export type TargetCreated = typeof TargetCreated.Type;

/**
 * What the Auto-load page submits: the program's pages for one import on a target that
 * already exists.
 *
 * The same two fields {@link TargetDraft} carries for the same job, and the same rules —
 * each link an absolute `http` or `https` URL checked on the server, the model absent unless
 * the operator overrode it. This is the only way to start an import: the create-target
 * screen no longer sends them, and a target is created from a folder, a name and a note.
 */
export const ScopeImportDraft = Schema.Struct({
  programLinks: Schema.Array(ProgramLink),
  importModel: Schema.optional(ImportModelDraft),
});
export type ScopeImportDraft = typeof ScopeImportDraft.Type;

/**
 * The import that started against an existing target, or why none did.
 *
 * The same two fields {@link TargetCreated} answers with, for the same reason: a refusal to
 * *start* an import (no harness, a picked instance that is not ready, no links) is a value
 * the page can print beside the form rather than an error that unmounts it. The target is
 * untouched either way.
 */
export const ScopeImportStartResult = Schema.Struct({
  scopeImport: TargetCreated.fields.scopeImport,
  importDetail: TargetCreated.fields.importDetail,
});
export type ScopeImportStartResult = typeof ScopeImportStartResult.Type;

/**
 * What the Auto-load page's composer sends to open a conversation with the importer.
 *
 * The operator's first message, and the model pick exactly as {@link ScopeImportDraft}
 * carries it — absent unless the operator overrode something, so the server applies D15's
 * rule to the catalogue it observed. **No links**: a conversation opened here may have
 * none, and a page the operator wants read is one they type into the message, where the
 * server finds it (the importer conversation design, S3.4).
 */
export const ImporterConversationDraft = Schema.Struct({
  text: ImporterMessageDraft.fields.text,
  importModel: Schema.optional(ImportModelDraft),
  /**
   * The agent the conversation runs as (`AgentView.id`), chosen on the composer's agent
   * chip before the first message; absent for the server's default (`defaultAgentId`).
   *
   * Only here, on the opening message: the agent is pinned once a conversation has started,
   * so a later message ({@link ImporterMessageDraft}) has no such field. An id the server's
   * registry does not define, or an agent an import session cannot be opened as, is
   * refused `agent_unavailable` with nothing opened — never opened as another agent.
   */
  agentId: Schema.optional(Schema.String),
});
export type ImporterConversationDraft = typeof ImporterConversationDraft.Type;

/**
 * A scope import this server cannot show.
 *
 * In-process and not a row, which is what makes `unknown_import` the common reason rather
 * than an exotic one: the importer's progress lives in this process's memory for the life
 * of the import, so a restart forgets it. That is deliberate — what the import *wrote* is
 * durable in `scope_entries` and `asset_imports`, and the panel is a receipt for a write
 * that has already landed rather than the record of it. An operator who reloads onto a
 * forgotten import is sent to Assets, where the entries are.
 */
export class ScopeImportNotFound extends Schema.TaggedError<ScopeImportNotFound>()(
  "ScopeImportNotFound",
  {
    reason: Schema.Literals(["unknown_import", "invalid_target_id"]),
    importId: Schema.String,
    detail: Schema.String,
  },
  { httpApiStatus: 404 },
) {
  override get message(): string {
    return `${this.reason} (${this.importId}): ${this.detail}`;
  }
}

/**
 * No model this server can run an import on.
 *
 * Reached when no harness came up at all, so there is no catalogue to resolve D15's rule
 * against. Reported rather than answered with a guess: a model id this server invented
 * would be a control that offers the operator a choice the server cannot honour, and the
 * create-target screen's checkbox is better disabled than lying.
 */
export class ImporterModelUnavailable extends Schema.TaggedError<ImporterModelUnavailable>()(
  "ImporterModelUnavailable",
  {
    reason: Schema.Literals(["no_harness"]),
    detail: Schema.String,
  },
  { httpApiStatus: 409 },
) {
  override get message(): string {
    return `${this.reason}: ${this.detail}`;
  }
}

/**
 * A refused registration.
 *
 * `targetId` carries the id involved so the dialog can offer to open the target that
 * already holds the folder, which is the state the design brief calls "Already a
 * target". A duplicate is refused rather than adopted, because an id is a directory
 * full of somebody's evidence.
 *
 * `workspace_contains_fleet_root` is the one reason here that is about the *layout*
 * rather than about the registry, and it is a refusal at creation because the
 * alternative is a target that cannot do anything. Every non-worker session on a target
 * — planner round, goal agent, scope importer — runs in a directory under this server's
 * fleet root, and a directory inside the folder where that target's workers run is
 * refused. So a workspace folder that *contains* the fleet root
 * is a target whose first planner round, first conversation and first import are all
 * refused for the same reason, discovered one at a time. `targetId` is the id that would
 * have been registered: there is nothing to open instead.
 */
export class TargetRefused extends Schema.TaggedError<TargetRefused>()(
  "TargetRefused",
  {
    reason: Schema.Literals([
      "duplicate_target",
      "duplicate_workspace",
      "invalid_name",
      "workspace_contains_fleet_root",
    ]),
    /** The id that was refused, or the id already holding that folder. */
    targetId: Schema.String,
    detail: Schema.String,
  },
  { httpApiStatus: 409 },
) {
  override get message(): string {
    return `${this.reason} (${this.targetId}): ${this.detail}`;
  }
}

/* ── Runs ────────────────────────────────────────────────────────────────────── */

/** Where a browser starts a run against one target, and lists what is running. */
export const RUNS_PATH = apiPath("runs");

/**
 * What the run control submits: which existing intent to run, and optionally how.
 *
 * **A run claims an intent that already exists; it does not mint one.** Until the goal
 * lifecycle, one typed instruction became a goal, an intent and an attempt all at once, and
 * that 1:1:1 minting is exactly what this contract no longer does. The prompt the worker
 * receives is the intent's own `question`, so there is no free text here to disagree with
 * it. An intent is added under a goal first ({@link IntentDraft}); starting a run is
 * choosing one.
 *
 * The server refuses, naming the reason ({@link RunRefused}), an intent that does not
 * exist, belongs to another target, is not `open` (naming the attempt holding it, when
 * that is why), or whose goal has ended.
 *
 * Which agent runs it is still the operator's to say, and both fields below are optional
 * and mean the same thing when absent: "whatever this server would pick" — except that an
 * intent may now carry a *suggestion*. The order is the operator's explicit pick, then the
 * intent's suggestion, then the server's default. The server's default is the first ready
 * instance in its own configuration order and that instance's default model, and the
 * response says which it actually used, so a client that sends neither still gets
 * provenance back.
 */
export const RunDraft = Schema.Struct({
  /** The intent to run. It must be `open`, in this target, under an active goal. */
  intentId: Schema.NonEmptyString,
  /**
   * Which configured harness to run on. Absent means the intent's suggestion, then the
   * server's default.
   *
   * The id from {@link HarnessInstanceView}, never a driver slug: a driver names an
   * implementation and an instance names a configuration of one, and only the second is
   * something a run can be pinned to. An id this server does not configure, or one whose
   * harness did not come up, is refused `harness_not_ready` — never silently swapped for a
   * working one, because an attempt records which instance ran it and a quiet substitution
   * would make that record a lie. **This applies to an explicit pick only**: a dead
   * *suggestion* on the intent falls back to the default and the response says so
   * ({@link RunStarted.instanceFallback}).
   */
  instanceId: Schema.optional(Schema.String),
  /**
   * Which model, inside that instance. Absent means the instance's default.
   *
   * Meaningful only against an instance: `openai/gpt-5.6-luna` is a name Pi's catalogue
   * gives and `claude-sonnet-5` is one Claude Code's does, and neither resolves without
   * knowing which harness was asked. Not validated against the instance's listed models —
   * that list is what the picker *offers*, and whether a model can run is the harness's
   * answer to give.
   */
  model: Schema.optional(Schema.String),
  /**
   * What was chosen *of* that model: reasoning depth, and whatever else a model offers.
   *
   * Each entry names an option by the harness's own id — `effort` on Claude Code,
   * `thinkingLevel` on Pi — and carries one value. `@bit/contracts`'s `modelOption.ts` holds the
   * shapes and the resolution rules, and both this field's producer and its consumer use
   * them, so a browser cannot normalise a value differently from the server that runs it.
   *
   * **Absent rather than `[]` when nothing was chosen**, and that distinction is
   * load-bearing: a selection is only here if an operator *set* it, so an empty list would
   * claim an opinion where there is none and would stop a model from applying its own
   * default. Options the named model does not offer are dropped on arrival rather than
   * refused — a browser holding a stale catalogue is the expected case, not a client
   * error — and a value outside a descriptor's choices falls back to that descriptor's
   * default.
   */
  modelOptions: Schema.optional(Schema.Array(ModelOptionSelection)),
});
export type RunDraft = typeof RunDraft.Type;

/**
 * A started run, answered before the run is anywhere near finished.
 *
 * This is the whole point of the endpoint: the response says "it is running and here is
 * its name", not "here is what it found". Everything in it is already durable by the time
 * it is sent — the attempt row exists, the harness session exists and has been prompted —
 * so an operator who reloads immediately can find the run by this `attemptId`.
 */
export const RunStarted = Schema.Struct({
  attemptId: Schema.String,
  targetId: Schema.String,
  intentId: Schema.String,
  goalId: Schema.String,
  /** The harness's own session id, which is also what observations record as provenance. */
  harnessSessionId: Schema.String,
  /**
   * Which configured harness ran it — one account or configuration of one agent harness.
   *
   * The identity everything routes by, and what the attempt row is pinned to: changing
   * harness is a new attempt, not a retarget. The *driver* (`claude-code`, `pi`) is
   * deliberately not here and is not stored either; it is derived from this id against the
   * server's current configuration, so a reconfigured instance cannot leave two copies of
   * the same fact disagreeing.
   *
   * A stock single-account installation reports the driver's own slug here, which is why
   * this reads as `claude-code` for the stock instance today.
   */
  instanceId: Schema.String,
  /**
   * The *model's* provider and the model, inside that instance.
   *
   * Not the harness: more than one harness can route Anthropic models, so `anthropic` here
   * does not mean Claude Code ran it. `instanceId` is the field that says which harness did.
   */
  providerId: Schema.String,
  modelId: Schema.String,
  startedAt: EpochMillis,
  /**
   * Non-null only when the intent *suggested* an instance this server could not give it.
   *
   * The run went ahead on the server's default and this says what was wanted and why it was
   * not honoured, so the substitution is visible rather than silent. Null in every other
   * case, including an intent with no suggestion: it is an account of a suggestion that
   * failed, never a restatement of a choice that worked. An operator's explicit
   * `instanceId` never produces it — that is refused `harness_not_ready` instead, because
   * running somewhere the operator did not pick is not something to report after the fact.
   */
  instanceFallback: Schema.NullOr(
    Schema.Struct({
      /** The instance id the intent suggested. */
      requested: Schema.String,
      /** Why it could not be used, in the resolver's own sentence. */
      reason: Schema.String,
    }),
  ),
});
export type RunStarted = typeof RunStarted.Type;

/**
 * One run this server is supervising right now.
 *
 * **Per process, not per database.** This is read from the supervisor's own fiber map, so
 * it answers "what is this server driving" — which is a different question from "which
 * attempt rows say `running`". A row left `running` by a process that died is not here,
 * because nothing is running it; the startup sweep is what settles those.
 */
export const RunningAttempt = Schema.Struct({
  attemptId: Schema.String,
  targetId: Schema.String,
  intentId: Schema.String,
  harnessSessionId: Schema.String,
  startedAt: EpochMillis,
});
export type RunningAttempt = typeof RunningAttempt.Type;

/**
 * A stopped run, with what stopping it actually did.
 *
 * `status` and `credentialsRevoked` are reported rather than assumed because a stop makes
 * two promises beyond "the fiber is gone": the attempt is settled, and its write authority
 * is withdrawn. An operator — and a test — can read both here instead of taking them on
 * trust.
 */
export const RunStopped = Schema.Struct({
  attemptId: Schema.String,
  targetId: Schema.String,
  harnessSessionId: Schema.String,
  /** What the attempt row holds now. `uncertain` when settling could not be confirmed. */
  status: Schema.String,
  /** Live MCP grants dropped for this attempt. Zero is normal on a second stop. */
  credentialsRevoked: Schema.Int,
  stoppedAt: EpochMillis,
  /**
   * Set when the goal agent's stop request, approved by the operator, had already stopped
   * it (slice 6a fix 4, L4): when they approved it. This stop and its reason were not
   * recorded — the first stop recorded on an attempt is its stop.
   */
  alreadyStoppedAtGoalAgentRequest: Schema.optional(EpochMillis),
});
export type RunStopped = typeof RunStopped.Type;

/**
 * A run this server will not start or stop.
 *
 * One error with several reasons rather than one error type each, because the browser does one thing
 * with all of them — shows the sentence next to the compose box — and the reasons differ
 * only in what an operator does next:
 *
 * - `no_harness` — this server has no harness to run a worker in. It still serves
 *   everything else, which is why this is a refused request rather than a server that
 *   would not boot.
 * - `target_unavailable` — that target's own database could not be opened. The same
 *   condition {@link TargetUnavailable} describes, reached from the write side.
 * - `harness_not_ready` — the instance the run named is not configured on this server, or
 *   is configured and would not start. Nothing at all was written: not a row, not an
 *   attempt folder. The operator picks a different harness, or installs the one they picked.
 * - `harness_unreachable` — the harness did not answer while the run was being set up.
 *   Nothing was prompted; if an attempt row was written it is left for the startup sweep.
 * - `store_unavailable` — the target's database could not be written to.
 * - `unknown_attempt` — nothing is running under that id *in this process*.
 * - `intent_not_found`, `intent_wrong_target`, `intent_not_open`, `goal_not_active` — the
 *   intent a run named cannot be claimed, each for the reason it says. The store established
 *   each from the row; none is inferred. Nothing was written and the intent is left as it
 *   was.
 *
 * `409` for all of them. Each has a defensible status of its own — `503` for `no_harness`,
 * `404` for `unknown_attempt` — and a tagged error carries one, so the choice is between
 * five error types the client must handle separately and one status that is honest for
 * every case: the server is not in a state to do what was asked. The reason is in the
 * body, typed, which is what the client branches on.
 */
export class RunRefused extends Schema.TaggedError<RunRefused>()(
  "RunRefused",
  {
    reason: Schema.Literals([
      "no_harness",
      "target_unavailable",
      /**
       * **Historical** (goal port W1): another run held this engagement's folder. The
       * one-worker-per-folder rule existed for OpenCode's per-folder MCP registration and the
       * removed policy gate; each attempt now works in a folder of its own and nothing
       * produces this reason. Kept so refusals stored before W1 still decode.
       */
      "workspace_busy",
      /**
       * The target already runs as many attempts as its "Run at most (whole target)" allows
       * (goal port W1), across all its goals. The detail names the running attempts. A chain's
       * next worker is never refused it: it takes its finishing worker's place.
       */
      "target_at_capacity",
      /**
       * The harness instance this run named is not one this server can give it.
       *
       * Kept apart from `harness_unreachable` because **nothing was asked**. That one
       * means a harness was there and did not answer while a run was being set up; this
       * one means the instance is not configured here at all, or is configured and did not
       * come up — a fact about this server's configuration, with a different fix. The
       * detail names the instance and lists the ones this server is driving.
       *
       * Never a fallback onto a working harness. An attempt records the instance that ran
       * it, and quietly substituting another would make that record wrong.
       */
      "harness_not_ready",
      "harness_unreachable",
      "store_unavailable",
      "unknown_attempt",
      /** Nothing is stored under that intent id. Nothing was claimed or written. */
      "intent_not_found",
      /** The intent exists in a different target. A run cannot cross targets. */
      "intent_wrong_target",
      /**
       * The intent is not `open`: it is claimed (the detail names the attempt holding it),
       * answered, abandoned or only proposed. This is also what a second tab gets when it
       * runs an intent the first already started.
       */
      "intent_not_open",
      /**
       * The intent's goal has ended. Ending a goal blocks new dispatch under it, though it
       * does not interrupt a run already going; the detail names the goal's status.
       */
      "goal_not_active",
      /**
       * The operator stopped the attempt while it was still starting (slice 5a fix 3, F1):
       * its row, if one was written, is settled `interrupted` and its place under the
       * target's "Run at most (whole target)" is given back.
       */
      "stopped",
      /**
       * Resume in another worker… named a worker definition this target cannot run it as
       * (goal-loop slice 5b): not a worker definition here, or archived and not the chain
       * worker's own. Nothing was claimed.
       */
      "definition_unavailable",
    ]),
    detail: Schema.String,
    /**
     * On an `unknown_attempt` for a worker the goal agent's approved stop request had
     * already stopped (slice 6a fix 4, L4): when the operator approved it, in epoch
     * milliseconds, for the browser to say in its own time zone (slice 6b). The detail
     * says the same without the time.
     */
    alreadyStoppedAtGoalAgentRequest: Schema.optionalKey(EpochMillis),
  },
  { httpApiStatus: 409 },
) {
  override get message(): string {
    return `${this.reason}: ${this.detail}`;
  }
}

/* ── Goals ───────────────────────────────────────────────────────────────────── */

/**
 * No goal under that id in this target.
 *
 * One refusal for the two ways a goal can fail to be there, because to a browser they are
 * the same answer: the id names nothing *in the target it asked about*. A goal that exists
 * in another target's file is not found here — a goal id is a handle into one target's
 * evidence, and a request that crossed targets has been built from the wrong pieces, not
 * from a goal the operator should be told about.
 *
 * `404`, with the sentence the store or the handler produced in `detail`.
 */
export class GoalNotFound extends Schema.TaggedError<GoalNotFound>()(
  "GoalNotFound",
  { targetId: Schema.String, goalId: Schema.String, detail: Schema.String },
  { httpApiStatus: 404 },
) {
  override get message(): string {
    return `no goal '${this.goalId}' in target '${this.targetId}': ${this.detail}`;
  }
}

/**
 * A goal change the server will not make.
 *
 * - `already_ended` — the goal has ended already (completed or ended by the operator).
 *   Ending is one-way, so this is a refusal and never an overwrite; `detail` names the
 *   status it holds and who ended it, which is the sentence a second tab's operator needs
 *   to see. Pausing or resuming an ended goal is refused the same way.
 *
 * `409`, like {@link RunRefused}: the request is well formed and the state of the world is
 * what stops it.
 */
export class GoalRefused extends Schema.TaggedError<GoalRefused>()(
  "GoalRefused",
  {
    reason: Schema.Literals(["already_ended"]),
    goalId: Schema.String,
    detail: Schema.String,
  },
  { httpApiStatus: 409 },
) {
  override get message(): string {
    return `${this.reason} (${this.goalId}): ${this.detail}`;
  }
}

/**
 * A settings save the server will not store, with every problem named (goal-loop slice 2).
 *
 * The record's shape decoded, but it breaks the settings' rules (`goalSettingsProblems`):
 * a definition the target does not have, a harness, model or thinking level this server
 * does not offer, a challenger with no brief. Each problem carries the field it is about,
 * so the form shows the sentence next to that field. `400`: the request is what is wrong.
 */
export class GoalSettingsInvalid extends Schema.TaggedError<GoalSettingsInvalid>()(
  "GoalSettingsInvalid",
  {
    /** `"defaults"` for the target's defaults, else the goal's id. */
    record: Schema.String,
    problems: Schema.Array(SettingsProblem),
    detail: Schema.String,
  },
  { httpApiStatus: 400 },
) {
  override get message(): string {
    return `invalid settings (${this.record}): ${this.detail}`;
  }
}

/**
 * A settings save made over a version that is no longer the latest.
 *
 * `version` guards concurrent edits of one settings record — a target's goal defaults, or
 * one goal's settings — so two tabs editing the same record cannot overwrite each other
 * silently: the second save is refused naming the version it started from and the one that
 * is current, and the operator reloads the record before saving again. `409`, like
 * {@link GoalRefused}: the request is well formed and the state of the world refuses it.
 *
 * - `stale` — the record moved on since the edit started.
 * - `goal_ended` — a goal that has ended keeps the settings it ended with.
 */
export class GoalSettingsConflict extends Schema.TaggedError<GoalSettingsConflict>()(
  "GoalSettingsConflict",
  {
    reason: Schema.Literals(["stale", "goal_ended"]),
    /** `"defaults"` for the target's defaults, else the goal's id. */
    record: Schema.String,
    /** The version the save started from. */
    expected: Schema.Int,
    /** The version the record is at now. */
    current: Schema.Int,
    detail: Schema.String,
  },
  { httpApiStatus: 409 },
) {
  override get message(): string {
    return `${this.reason} (${this.record}): ${this.detail}`;
  }
}

/**
 * A refused scope change.
 *
 * Three reasons, because they lead the operator to three different actions and the Scope
 * tab shows them differently:
 *
 * - `invalid` — the value is not a host, an apex or a block. The normaliser's own
 *   sentence comes through in `detail`, naming the remedy rather than the rule, so the
 *   form can show it verbatim.
 * - `contradiction` — the entry's kind and value already exist under the opposite
 *   effect. An entry cannot be in and out at once; `detail` names the existing row. This
 *   is the one refusal in the whole flow, and A4 gives it the only danger-red in the
 *   screen for that reason.
 * - `not_found` — the entry or asset named is not this target's. A control that appears to
 *   work and does nothing is an anti-goal, so this is a refusal rather than a shrug.
 *
 * `409` rather than `400`, because `contradiction` is a conflict with stored state rather
 * than a malformed request, and one status for one error keeps the client's branching on
 * `reason` where the three sentences are.
 */
export class ScopeRefused extends Schema.TaggedError<ScopeRefused>()(
  "ScopeRefused",
  {
    reason: Schema.Literals(["invalid", "contradiction", "not_found"]),
    detail: Schema.String,
  },
  { httpApiStatus: 409 },
) {
  override get message(): string {
    return `${this.reason}: ${this.detail}`;
  }
}

/**
 * The briefing a planner round would be given for one goal, and how big it is.
 *
 * **The rendered text, not the structured briefing.** A planner round is prompted with
 * `rendered` and nothing else, so that string is what "exactly what the planner will be
 * given" means and what the panel shows. The structured `GoalBriefing` is not on the wire
 * beside it: it would roughly double a payload that is allowed to reach `maxChars`, to
 * carry the same facts a second time for a reader that renders text. The few structured
 * fields a reader has to be able to *check* rather than read are here as fields.
 *
 * `sizeChars` is `rendered.length` and `maxChars` is this installation's ceiling, so a
 * panel can show how close a goal is to it without a second request.
 */
export const GoalBriefingView = Schema.Struct({
  targetId: Schema.String,
  goalId: Schema.String,
  /**
   * The text a planner round receives, built by the same renderer (goal port G2): what
   * changed since the previous round sits in it, where a round's own opening sits — only
   * the round's "why it started" line is the round's, decided when it starts.
   */
  rendered: Schema.String,
  /** Its length in characters. An approximation of cost: see the server's module note. */
  sizeChars: Schema.Int,
  /** The ceiling in force, from `GOAL_BRIEFING_MAX_CHARS`. Over it, this is a refusal. */
  maxChars: Schema.Int,
  /** The graph sequence it was prepared at. Provenance, not a snapshot. */
  preparedAtSequence: Schema.Number,
  /** How many intents the text carries. */
  intentCount: Schema.Int,
  /**
   * How many observations it names, which is every one the goal holds — each on one line,
   * with its full record one `read_observation` away (thin briefing 2).
   */
  observationCount: Schema.Int,
});
export type GoalBriefingView = typeof GoalBriefingView.Type;

/**
 * The goal's briefing is too big to hand a planner, so none was built.
 *
 * **A refusal rather than a shorter briefing, which is the whole point.** A planner given
 * a silently-shortened brief would reason from a gap it cannot see, so the server returns
 * nothing and names both numbers: what the briefing rendered to, and the ceiling it went
 * over. An operator can then raise `GOAL_BRIEFING_MAX_CHARS`, or split the goal, with the
 * actual figures in hand rather than a guess.
 *
 * `409`, like {@link GoalRefused}: the request is well formed and the state of the world
 * is what stops it. Not a `413`, which is about a request body, and not a `500`, which
 * would claim the server is broken when it is working exactly as configured.
 */
export class GoalBriefingRefused extends Schema.TaggedError<GoalBriefingRefused>()(
  "GoalBriefingRefused",
  {
    reason: Schema.Literals(["too_large"]),
    goalId: Schema.String,
    /** What the briefing rendered to, in characters. */
    sizeChars: Schema.Int,
    /** The ceiling it exceeded. */
    maxChars: Schema.Int,
    detail: Schema.String,
  },
  { httpApiStatus: 409 },
) {
  override get message(): string {
    return `${this.reason} (${this.goalId}): ${this.detail}`;
  }
}

/* ── Intents ─────────────────────────────────────────────────────────────────── */

/**
 * No intent under that id in this target. One refusal for a missing id and another
 * target's, for the reason {@link GoalNotFound} gives. `404`.
 */
export class IntentNotFound extends Schema.TaggedError<IntentNotFound>()(
  "IntentNotFound",
  { targetId: Schema.String, intentId: Schema.String, detail: Schema.String },
  { httpApiStatus: 404 },
) {
  override get message(): string {
    return `no intent '${this.intentId}' in target '${this.targetId}': ${this.detail}`;
  }
}

/**
 * An intent change the server will not make.
 *
 * - `invalid` — the submission does not resolve against stored state: an anchor that is an
 *   intent, a goal or nothing recorded, an anchor from another goal, a dimension address
 *   that names nothing. `detail` is the store's own sentence and **is written to teach**
 *   (what the id actually is, why that cannot anchor an intent, how to express a new
 *   direction); a client shows it as written. This is the only thing `invalid` is claimed
 *   to mean — the store gives no finer reason.
 * - `not_rejectable` — Reject… was asked of an intent that is not proposed or open: its
 *   chain is running, it has an outcome, or it is already rejected. `detail` says which.
 * - `not_allowed` — another row action the intent's status does not allow (Approve,
 *   Reopen, Suggest a worker…, Resume in another worker…). `detail` says which status it is.
 *
 * `409`, like {@link GoalRefused}.
 */
export class IntentRefused extends Schema.TaggedError<IntentRefused>()(
  "IntentRefused",
  {
    reason: Schema.Literals(["invalid", "not_rejectable", "not_allowed"]),
    detail: Schema.String,
  },
  { httpApiStatus: 409 },
) {
  override get message(): string {
    return `${this.reason}: ${this.detail}`;
  }
}

/* ── Harnesses ───────────────────────────────────────────────────────────────── */

/**
 * One configured harness instance, as the picker sees it.
 *
 * ## The two eligibility predicates, and why this carries both answers
 *
 * `enabled` and `ready` are kept apart on the server (`harness/resolver.ts`, adopted from
 * T3Code) because disabling is immediate while an observation lingers: `enabled` is what
 * the operator says now, `ready` folds in what the last look said. The server already
 * applies the weaker one — every row here is one it is *configured* to drive — so what
 * travels is the stronger answer plus its reason.
 *
 * **The consequence is the rule: an unusable instance stays listed.** A picker that dropped
 * a harness the operator had configured would answer "why is Pi missing?" with
 * silence. So an instance that will not start is here, not offered, and says what it said.
 *
 * ## What `ready` can honestly mean
 *
 * **Not "authenticated".** Pi fails only at prompt time on a stale provider login; the Claude Agent SDK's `accountInfo()` needs a live session. So
 * `auth` is `unknown` on every instance today and folding it into `ready` would make every
 * working installation read as broken. `ready` means the server built the harness and is
 * holding it: the binary is there, the version floor is met, and a run can be handed over.
 *
 * The cost is stated rather than hidden: **an instance that is installed but not logged in
 * reads as ready**, and the first thing an operator sees is a refused run. The alternative
 * was a probe whose answer would be a guess, and a guess here would say a login is fine
 * when it is not.
 */
export const HarnessInstanceView = Schema.Struct({
  /** What a run names, and what an attempt row is pinned to. */
  instanceId: Schema.String,
  /**
   * Which implementation this is a configuration of: `claude-code`, `pi`.
   *
   * Shown, never routed by. It is re-derived from the instance against this server's
   * current configuration and is deliberately not stored against a run (migration `0014`),
   * so a browser that dispatched on it would be dispatching on something the server has
   * refused to persist.
   */
  driver: Schema.String,
  /** For the operator's screen. Never an identity. */
  displayName: Schema.String,
  /** The harness's own version string, as it reported it. */
  version: Schema.String,
  /** Whether a run may be sent here. See this struct's header on what it means. */
  ready: Schema.Boolean,
  /**
   * Why not, when it is not ready. Always set when `ready` is false.
   *
   * The harness's own words about why it would not start, so a row that is visible always
   * has something to say for itself.
   */
  reason: Schema.optional(Schema.String),
  /** What to do about it: install something, upgrade something. */
  setup: Schema.optional(Schema.String),
  /**
   * Whether the harness says it can reach its provider.
   *
   * `unknown` is the answer on every instance today and is a real answer rather than a
   * missing one — see this struct's header.
   */
  auth: Schema.Literals(["authenticated", "unauthenticated", "unknown"]),
  /** Whether a run that names no instance lands here. */
  isDefault: Schema.Boolean,
  /** The model a run on this instance gets when it names none. Always in `models`. */
  defaultModel: Schema.String,
  /**
   * Every model this instance offers, in the form a run names one.
   *
   * What the picker searches. Observed when the server built the harness, so a model added
   * to the harness's catalogue since then is not here until a restart — and an operator may
   * still name one that is not listed, because whether a model runs is the harness's answer
   * rather than this list's.
   *
   * Each entry carries its own `optionDescriptors`: what that model can be asked for
   * beyond itself. They are per *model* rather than per instance because that is where
   * they come from — a harness reports options per model and two models of one provider
   * genuinely differ — see `modelOption.ts`.
   */
  models: Schema.Array(HarnessModelView),
  /**
   * Something the operator should know about an instance that *is* ready, in a sentence —
   * a Pi instance whose sessions run without their own cgroup, say. Absent when there is
   * nothing to say.
   */
  notice: Schema.optional(Schema.String),
  /**
   * Whether {@link models} is this instance's catalogue as read. False for an instance that
   * is not ready (its listing is a placeholder) or whose catalogue could not be read: its
   * models are then not known right now, which is not the same as "not listed". Absent on
   * older answers, and read as true.
   */
  catalogueKnown: Schema.optional(Schema.Boolean),
  /**
   * True when this instance was asked for this answer and had not answered in time (fuq,
   * R1-L7): its {@link models} are what it said last, {@link notice} says so, and
   * {@link catalogueKnown} is false. The ask goes on, so asking again shortly gets its
   * answer. Absent: it answered, or was not asked.
   */
  answering: Schema.optional(Schema.Boolean),
});
export type HarnessInstanceView = typeof HarnessInstanceView.Type;

/* ── Transcripts ─────────────────────────────────────────────────────────────── */

/**
 * One attempt's conversation, replayed from its harness session as the **same items the live
 * stream carries** (bug-forge C1): what the attempt transcript page draws in the chat's look,
 * read-only: the shape a chat renders, and the way a round's stage is replayed ({@link RoundNarration}).
 *
 * The four sources are a round's: `harness` (what is shown can disappear), `pending` (the
 * attempt runs and nothing has come back yet), `forgotten` (the harness will not or cannot
 * answer about the session) and `none` (it holds nothing, or there was never a session).
 * `200` for all four; the attempt not being this target's is {@link AttemptNotFound}.
 *
 * Every item carries `attemptId`, so a live item of the same attempt joins the replay.
 */
export const AttemptNarration = Schema.Struct({
  attemptId: Schema.String,
  targetId: Schema.String,
  /** The goal and intent it ran under: the page's header and its way back. */
  goalId: Schema.String,
  intentId: Schema.String,
  harnessSessionId: Schema.NullOr(Schema.String),
  source: RoundNarrationSource,
  /** True only for `harness`. */
  ephemeral: Schema.Boolean,
  /** A sentence for the operator; the screen shows it only when there is nothing else. */
  note: Schema.String,
  items: Schema.Array(LiveItem),
  /** Messages this answer stopped short of. */
  truncated: Schema.Boolean,
  /**
   * The attempt's own committed records, oldest first, as the live feed projects them
   * (`origin: "record"`): Run started, what its worker recorded, Run settled (bug-forge C1
   * fix 2, M1). Read from the target's file whatever the harness answered, so the page
   * places them among the conversation without the browser's live window having to hold
   * them. At most the newest 1 000.
   */
  records: Schema.Array(LiveItem),
  /** How many of the attempt's records {@link records} leaves out: `0` unless it has more than it sends. */
  recordsOmitted: Schema.Int,
});
export type AttemptNarration = typeof AttemptNarration.Type;

/**
 * One triager session as its read-only page draws it (findings loop F4, A7 E9): the run,
 * the claim it checked, the attempt that made the claim — where the page links back to —
 * and the session's conversation in the shape an attempt's is replayed in (its items carry
 * the run's id as their `attemptId`, so the same transcript mount draws them).
 */
export const TriageSessionView = Schema.Struct({
  run: TriageRunView,
  triage: TriageView,
  /** The attempt's number within its intent, and the intent's question; null if gone. */
  attemptNumber: Schema.NullOr(Schema.Int),
  question: Schema.NullOr(Schema.String),
  /** The run's place among its claim's runs: "run 2 of 3". */
  runs: Schema.Int,
  narration: AttemptNarration,
});
export type TriageSessionView = typeof TriageSessionView.Type;

/**
 * One check session on a report, read-only (findings loop F6b-2, A7 E10): a triage or a
 * review run, the report it was given and its conversation, in the shape a triager
 * session's page reads.
 */
export const ReportSessionView = Schema.Struct({
  run: ReportRunView,
  report: ReportCheckedView,
  /** The attempt's number within its intent, and the intent's question; null if gone. */
  attemptNumber: Schema.NullOr(Schema.Int),
  question: Schema.NullOr(Schema.String),
  /** How many runs the report's stage has had: "run 2 of 3". */
  runs: Schema.Int,
  narration: AttemptNarration,
});
export type ReportSessionView = typeof ReportSessionView.Type;

/**
 * The operator's message to a running worker, from its attempt page (bug-forge C3, A12 W2).
 *
 * **bit stores nothing of it**: the route delivers it into the attempt's harness session —
 * on top of the worker's current step, as the planner's and the goal agent's steers are — and
 * answers. The words live in the harness's own transcript, which the page replays; a page
 * watching the attempt sees them on the live stream as they are sent.
 */
export const AttemptMessageDraft = Schema.Struct({
  message: Schema.String.check(
    Schema.isNonEmpty(),
    Schema.isMaxLength(CONVERSATION_MESSAGE_MAX_CHARS),
  ),
});
export type AttemptMessageDraft = typeof AttemptMessageDraft.Type;

export const AttemptMessageSent = Schema.Struct({
  attemptId: Schema.String,
  /** When the harness took it, by this server's clock. */
  sentAt: EpochMillis,
  /** The harness's own word on whether it went straight in (false: queued behind work). */
  delivered: Schema.Boolean,
});
export type AttemptMessageSent = typeof AttemptMessageSent.Type;

/**
 * Why a message to a worker was not sent: `not_running` — nothing runs under that attempt
 * in this server (finished, another target's, or left by a process that is gone);
 * `winding_down` — its goal's Pause or End has reached it; `finishing` — its turn is over and
 * it is being settled; `not_delivered` — the harness would not take it. Nothing was sent.
 */
export class AttemptMessageRefused extends Schema.TaggedError<AttemptMessageRefused>()(
  "AttemptMessageRefused",
  {
    reason: Schema.Literals([
      "not_running",
      "winding_down",
      "finishing",
      "not_delivered",
    ]),
    detail: Schema.String,
  },
  { httpApiStatus: 409 },
) {}

/**
 * An attempt that is not in the target this request named.
 *
 * Its own refusal rather than an empty transcript, because the two are different mistakes:
 * a transcript nobody kept is normal, and an attempt id that does not belong to this target
 * is a request built from the wrong pieces.
 */
export class AttemptNotFound extends Schema.TaggedError<AttemptNotFound>()(
  "AttemptNotFound",
  { targetId: Schema.String, attemptId: Schema.String },
  { httpApiStatus: 404 },
) {
  override get message(): string {
    return `no attempt '${this.attemptId}' is recorded in target '${this.targetId}'`;
  }
}

/* ── Folders ─────────────────────────────────────────────────────────────────── */

export const FolderEntry = Schema.Struct({
  name: Schema.String,
  path: Schema.String,
});
export type FolderEntry = typeof FolderEntry.Type;

/** One directory's immediate subdirectories, with the root that bounds the picker. */
export const FolderListing = Schema.Struct({
  /** The configured root. Nothing above this is reachable. */
  root: Schema.String,
  path: Schema.String,
  /** `null` at the root, so the picker cannot offer a way out of it. */
  parent: Schema.NullOr(Schema.String),
  entries: Schema.Array(FolderEntry),
});
export type FolderListing = typeof FolderListing.Type;

/**
 * A path the server will not look at.
 *
 * This endpoint hands a browser a view of the filesystem, so every refusal is explicit
 * and each one names which rule it broke. `traversal` and `symlink` are separate from
 * `outside_root` on purpose: a `..` segment and a symlink out of the root are refused
 * *before* resolution and *after* resolution respectively, and knowing which check fired
 * is the difference between a bug in the picker and an attempt to leave the root.
 */
export class PathRefused extends Schema.TaggedError<PathRefused>()(
  "PathRefused",
  {
    reason: Schema.Literals([
      /** Not an absolute path. */
      "not_absolute",
      /** Contains a `.` or `..` segment. Refused as written, never normalised. */
      "traversal",
      /** Resolves, through a link, to somewhere other than where it is written. */
      "symlink",
      /** Resolves outside the configured root. */
      "outside_root",
      /** The server has no permission to read it. */
      "denied",
    ]),
    path: Schema.String,
    detail: Schema.String,
  },
  { httpApiStatus: 403 },
) {
  override get message(): string {
    return `${this.reason} (${this.path}): ${this.detail}`;
  }
}

/** A path inside the root that is not a directory we can list. */
export class PathNotFound extends Schema.TaggedError<PathNotFound>()(
  "PathNotFound",
  {
    reason: Schema.Literals(["not_found", "not_a_directory"]),
    path: Schema.String,
    detail: Schema.String,
  },
  { httpApiStatus: 404 },
) {
  override get message(): string {
    return `${this.reason} (${this.path}): ${this.detail}`;
  }
}

/* ── Groups ──────────────────────────────────────────────────────────────────── */

/**
 * The one unguarded group: exchanging a password for a token.
 *
 * It is its own group rather than an unguarded endpoint inside the guarded one, because
 * `HttpApiGroup.middleware` applies to the endpoints added *before* it and nothing in the
 * type system would stop a later edit from adding an endpoint on the wrong side of that
 * line. Two groups make the boundary structural.
 */
export class SessionApiGroup extends HttpApiGroup.make("session").add(
  HttpApiEndpoint.post("open", "/session", {
    payload: SessionRequest,
    success: SessionOpened,
    error: SessionRefused,
  }).middleware(AuthBodyLimit),
) {}

/**
 * What the web app needs to report its errors (release design §6), or `null` when this
 * server reports none (`BIT_ERROR_DSN` unset). The browser posts its envelopes to
 * {@link ERROR_TUNNEL_PATH} on this server, never to `dsn`'s host: only the server reaches
 * the operator's Rustrak, over the VPN. `dsn` is still handed over because the SDK needs one
 * to build an envelope, and the tunnel forwards only an envelope that names this one.
 */
export const ErrorReportingConfig = Schema.Struct({
  dsn: Schema.String,
  release: Schema.String,
  environment: Schema.String,
});
export type ErrorReportingConfig = typeof ErrorReportingConfig.Type;

/**
 * Where the web app's error SDK posts its envelopes: bit's own tunnel, behind the session
 * guard, which forwards them to Rustrak (release design §6). Hand-registered on the
 * server (`http/errorTunnel.ts`): its body is a Sentry envelope, not JSON.
 */
export const ERROR_TUNNEL_PATH = apiPath("errors");

/** Everything a signed-in browser may ask for. Guarded as a whole. */
export class FleetApiGroup extends HttpApiGroup.make("fleet")
  .add(
    HttpApiEndpoint.get("probe", "/session", {
      success: SessionProbe,
    }).middleware(AuthBodyLimit),
    /**
     * Signing out: deletes the session the request's own bearer resolved to, so the token
     * stops working everywhere, not only in the tab that held it (round "lan"). Guarded like
     * every endpoint here — a request without a live session has nothing to end.
     */
    HttpApiEndpoint.delete("signOut", "/session", {
      success: SessionClosed,
    }).middleware(AuthBodyLimit),
    /**
     * The web app's error reporting: the DSN, release and environment, or `null` when the
     * server reports none. Guarded, so a page that is not signed in never starts the SDK.
     */
    HttpApiEndpoint.get("errorReporting", "/error-reporting", {
      success: Schema.NullOr(ErrorReportingConfig),
    }),
    HttpApiEndpoint.get("targets", "/targets", {
      success: Schema.Array(TargetSummary),
    }),
    /**
     * One target, with what its own database holds.
     *
     * The id is a path parameter rather than a query one because it identifies the
     * resource rather than filtering it, and because that is the URL a deep link to a
     * target is built from. `params` is where `effect/http-api` declares a path
     * parameter's schema (`HttpApiEndpoint.make`'s options in `effect@4.0.5`), and the
     * generated client takes it as `{ params: { targetId } }` — so a caller cannot build
     * this URL by string concatenation and cannot omit the id.
     *
     * It is in the guarded group with everything else: opening a target reads an
     * engagement's recorded evidence, which is the last thing that should answer without
     * a session.
     */
    HttpApiEndpoint.get("target", "/targets/:targetId", {
      params: { targetId: Schema.String },
      success: TargetView,
      error: [TargetNotFound, TargetUnavailable],
    }),
    /** What waits for the operator on one target, across its goals (round needsyou). */
    HttpApiEndpoint.get("needsYou", "/targets/:targetId/needs-you", {
      params: { targetId: Schema.String },
      success: NeedsYouView,
      error: [TargetNotFound, TargetUnavailable],
    }),
    /**
     * How much waits on each available target, by the same derivation (round needsyou). It
     * opens every target's file, which is why {@link TargetSummary} does not carry it: the
     * list of targets answers at once, and its numbers follow.
     */
    HttpApiEndpoint.get("needsYouCounts", "/needs-you", {
      success: NeedsYouCounts,
    }),
    /**
     * Registers a target, and starts the scope importer when links were given.
     *
     * **It still starts no hunt, and that is load-bearing** (D13). It registers the row,
     * migrates the file, and — when {@link TargetDraft.programLinks} is non-empty — starts
     * one agent session whose only tools write scope entries and assets. No goal, no
     * intent, no attempt, no run. The operator's review of what the importer wrote is the
     * only control on it, and that review rests entirely on there being a real gap between
     * the import and the first execution. A default goal, an auto-run or a "start hunting"
     * affordance here would remove the one thing standing between a scraped page and a
     * live hunt.
     */
    HttpApiEndpoint.post("createTarget", "/targets", {
      payload: TargetDraft,
      success: TargetCreated,
      error: [TargetRefused, PathRefused, PathNotFound],
    }),
    /**
     * Starts one scope import against a target that already exists, and answers at once.
     *
     * **The Auto-load page's only write.** Creating a target no longer takes program links;
     * the importer is started from the Scope page, with the target already in hand. The
     * target must be one this server can open — the same `TargetNotFound` and
     * `TargetUnavailable` as reading it — because an import writes into its database.
     *
     * It starts nothing but the importer, for `createTarget`'s reason (D13): no goal, no
     * intent, no attempt, no run. Nothing here is idempotent. Two requests start two imports
     * writing into one scope, and the server does not tell them apart — the page holds the
     * running one's id and shows its panel instead of its form, which is the only thing
     * between an operator and a second session.
     *
     * A refusal to start (no harness, a dead picked instance, no links) is a value on the
     * answer, not an error, so the form stays on screen beside the sentence.
     */
    HttpApiEndpoint.post(
      "startScopeImport",
      "/targets/:targetId/scope-import",
      {
        params: { targetId: Schema.String },
        payload: ScopeImportDraft,
        success: ScopeImportStartResult,
        error: [TargetNotFound, TargetUnavailable],
      },
    ),
    /**
     * One scope import's progress: its links, its tool calls and its totals.
     *
     * A read the panel polls rather than a stream, because the import outlives the panel.
     * "Continue in background" is a navigation away from a screen, not a change of mode:
     * the session keeps reading and keeps writing whether or not anybody has this open.
     *
     * The import is under its target in the path because that is the file it writes to and
     * the target it is scoped by, and the id is checked against the target before anything
     * is looked up.
     */
    HttpApiEndpoint.get(
      "scopeImport",
      "/targets/:targetId/scope-import/:importId",
      {
        params: { targetId: Schema.String, importId: Schema.String },
        success: ScopeImportView,
        error: [ScopeImportNotFound],
      },
    ),
    /**
     * Stops one import, keeping everything it has already written.
     *
     * A `POST` to a sub-resource rather than a `DELETE`, for the reason `stopRun` is: it
     * removes nothing. Every entry and every asset written before the stop stays, which is
     * what makes stopping early a decision rather than a loss — the design's own copy says
     * so, and D15 makes it a property of the design by having the session write as it
     * reads rather than at the end.
     *
     * Answers with the import as it stands at the stop, so the panel's last render is the
     * receipt for exactly what landed.
     */
    HttpApiEndpoint.post(
      "stopScopeImport",
      "/targets/:targetId/scope-import/:importId/stop",
      {
        params: { targetId: Schema.String, importId: Schema.String },
        success: ScopeImportView,
        error: [ScopeImportNotFound],
      },
    ),
    /**
     * The harness sessions this target's scope imports have run on, newest first, each with
     * what it wrote.
     *
     * **An index and not a history.** Nothing said in a session is stored or returned here;
     * a row is the harness's id for a session this server opened, with the figures counted
     * from what that session left on the target. Reading the conversation is the harness's
     * to answer. The figures are counted on read rather than kept, so they cannot be wrong
     * about a session that is still writing.
     */
    HttpApiEndpoint.get(
      "importerSessions",
      "/targets/:targetId/importer-sessions",
      {
        params: { targetId: Schema.String },
        success: ImporterSessionsView,
        error: [TargetNotFound, TargetUnavailable],
      },
    ),
    /**
     * One page of the long-running agent sessions this target has, of any kind (A7 U8b):
     * a tab (Active, Ended, All), narrowed by the query's filters, grouped, and paged here
     * rather than in the browser, with the tabs' unfiltered counts.
     *
     * **A read-time union** of the goal, importer, worker and planner indexes; there is no
     * table behind it. See {@link AgentSessionsView}.
     */
    HttpApiEndpoint.get("agentSessions", "/targets/:targetId/agent-sessions", {
      params: { targetId: Schema.String },
      query: AgentSessionsQuery,
      success: AgentSessionsView,
      error: [TargetNotFound, TargetUnavailable],
    }),
    /**
     * Opens a conversation with the importer: a new session, the operator's message its
     * first turn. Answers once the session has the message, with the new import's id.
     *
     * **It does not need links**, unlike {@link startScopeImport}, whose empty list is
     * answered "nothing was asked for". Here the operator's message is the thing asked
     * for. It starts nothing but the importer (D13): no goal, no intent, no attempt, no run.
     */
    HttpApiEndpoint.post(
      "openImporterConversation",
      "/targets/:targetId/importer-sessions",
      {
        params: { targetId: Schema.String },
        // JSON, or the same JSON under `message` with files beside it (A6 F9).
        payload: [ImporterConversationDraft, MessageWithFilesDraft],
        success: ImporterTurnAccepted.pipe(HttpApiSchema.status(202)),
        error: [
          ImporterConversationRefused,
          MessageUploadRefused,
          TargetNotFound,
          TargetUnavailable,
        ],
      },
    ),
    /**
     * Says something to one import's session, and answers without waiting for the turn.
     *
     * A live session is given the message as a steer at the draft's `urgency`: `queued` by
     * default — work in flight finishes, then the message runs — or `preemptive`, which lands
     * it at the harness's next step boundary and throws away the rest of the work in flight
     * (DECISIONS.md §24.1). An import the operator ended is refused, because
     * its authority is over. An import whose session this server no longer holds — closed
     * after a refused prompt, or lost to a restart — gets a fresh session under a **new
     * import id**, which the answer carries and says so. An id this target does not hold is a
     * `404`.
     *
     * **Files travel in the same request** (A6 F9): a `multipart/form-data` body with this
     * draft's JSON under `message` and each file under `files` ({@link MessageWithFilesDraft}).
     * They are checked and stored in the session's own directory before the message is
     * delivered, and a refusal ({@link MessageUploadRefused}) stores and delivers nothing.
     * The first message ({@link openImporterConversation}) and a goal's take the same form.
     */
    HttpApiEndpoint.post(
      "sendImporterMessage",
      "/targets/:targetId/importer-sessions/:importId/messages",
      {
        params: { targetId: Schema.String, importId: Schema.String },
        // JSON, or the same JSON under `message` with files beside it (A6 F9).
        payload: [ImporterMessageDraft, MessageWithFilesDraft],
        success: ImporterTurnAccepted.pipe(HttpApiSchema.status(202)),
        error: [
          ImporterConversationRefused,
          MessageUploadRefused,
          ScopeImportNotFound,
          TargetNotFound,
          TargetUnavailable,
        ],
      },
    ),
    /**
     * One file the operator sent with a message, as stored (A6 U13): what a replayed
     * attachment, which carries only its path, is shown and opened from.
     *
     * The path is the attachment's own (`MessageAttachmentView.path`) and is **only a
     * request**: the server re-derives it — inside this target's directory as
     * `<import|goal>/<id>/uploads/<name>`, no `..`, no link anywhere along it, the file
     * opened being the file checked, a regular file with one link — and serves nothing else
     * ({@link UploadedFileRefused}). Its bytes are always `application/octet-stream`, sent
     * `nosniff`; the browser types the blob from the attachment.
     */
    HttpApiEndpoint.get("uploadedFile", "/targets/:targetId/uploads", {
      params: { targetId: Schema.String },
      query: { path: Schema.String },
      success: UploadedFileBytes,
      error: [UploadedFileRefused, TargetNotFound, TargetUnavailable],
    }),
    /**
     * Stops the turn running in one import's session, and keeps the conversation (A6 F5).
     *
     * **Not {@link stopScopeImport}**, which ends the import and its authority for good. This
     * interrupts the harness's turn and nothing else: the session stays open in this server,
     * its credential stays live, and the next message continues it under the same import.
     * What was written before the stop stays written.
     *
     * Addressed by import id and applied to the import that holds the session now, as a
     * message is. A session this server does not hold, or one with nothing running, is a
     * `200` that says so ({@link ConversationStopped.outcome}), not a refusal. A harness that
     * would not acknowledge the stop is {@link ConversationStopRefused}. An id this target
     * does not hold is a `404`.
     */
    HttpApiEndpoint.post(
      "stopImporterTurn",
      "/targets/:targetId/importer-sessions/:importId/stop",
      {
        params: { targetId: Schema.String, importId: Schema.String },
        success: ConversationStopped,
        error: [
          ConversationStopRefused,
          ScopeImportNotFound,
          TargetNotFound,
          TargetUnavailable,
        ],
      },
    ),
    /**
     * Stops one sub-agent the import's agent started, and nothing else (A7-S, E7).
     *
     * `callId` is the calling tool call's id ({@link SubagentView.callId}). Only a sub-agent
     * whose view says `stop: "own"` can be stopped this way: a Claude Code background
     * sub-agent (its task is stopped; the CLI then opens a turn to tell the agent).
     * One that runs inside the turn, has ended, or this server cannot reach is
     * {@link SubagentStopRefused}. Applied to the import holding the session now, as a Stop
     * is; an id this target does not hold is a `404`.
     */
    HttpApiEndpoint.post(
      "stopImporterSubagent",
      "/targets/:targetId/importer-sessions/:importId/subagents/:callId/stop",
      {
        params: {
          targetId: Schema.String,
          importId: Schema.String,
          callId: Schema.String,
        },
        success: SubagentStopped,
        error: [
          SubagentStopRefused,
          ScopeImportNotFound,
          TargetNotFound,
          TargetUnavailable,
        ],
      },
    ),
    /**
     * E7's **Stop all**: every running sub-agent the import's agent started that can be
     * stopped on its own, then the turn and background work as {@link stopImporterTurn}
     * stops them (A7-S). Sub-agents first, so a background one's end is in the session
     * before the turn's Stop lands, and not a reason to open a turn after it. Answered as a
     * Stop is.
     */
    HttpApiEndpoint.post(
      "stopImporterAll",
      "/targets/:targetId/importer-sessions/:importId/subagents/stop",
      {
        params: { targetId: Schema.String, importId: Schema.String },
        success: ConversationStopped,
        error: [
          ConversationStopRefused,
          ScopeImportNotFound,
          TargetNotFound,
          TargetUnavailable,
        ],
      },
    ),
    /**
     * Answers the question one import's agent is waiting on (A7-Q, E3/E4).
     *
     * Addressed by import id and applied to the import that holds the session now, as a
     * Stop is; `questionId` is the harness's id for the request (`PendingQuestion`). The
     * answers are checked against the questions first (`questionAnswersProblem`). A question
     * the harness no longer waits on — answered, dismissed, withdrawn by a Stop, forgotten by
     * a restart, or another session's — is {@link QuestionRefused} `settled`, and the dock
     * then offers the answers as a message. An id this target does not hold is a `404`.
     */
    HttpApiEndpoint.post(
      "answerImporterQuestion",
      "/targets/:targetId/importer-sessions/:importId/questions/:questionId/answer",
      {
        params: {
          targetId: Schema.String,
          importId: Schema.String,
          questionId: Schema.String,
        },
        payload: QuestionAnswerRequest,
        success: QuestionSettled,
        error: [
          QuestionRefused,
          ScopeImportNotFound,
          TargetNotFound,
          TargetUnavailable,
        ],
      },
    ),
    /**
     * Dismisses the question one import's agent is waiting on (A7-Q): the harness's request
     * is cancelled and the agent is told the operator declined, and carries on. A question
     * read back from the transcript, whose request is already gone, is only put away: the
     * session's replay stops offering it while this server runs. Refused and addressed as
     * {@link answerImporterQuestion} is.
     */
    HttpApiEndpoint.post(
      "dismissImporterQuestion",
      "/targets/:targetId/importer-sessions/:importId/questions/:questionId/dismiss",
      {
        params: {
          targetId: Schema.String,
          importId: Schema.String,
          questionId: Schema.String,
        },
        success: QuestionSettled,
        error: [
          QuestionRefused,
          ScopeImportNotFound,
          TargetNotFound,
          TargetUnavailable,
        ],
      },
    ),
    /**
     * Whether a turn, or background work, is running in one import's session (A6 U6).
     *
     * What the chat polls to offer Stop, rather than counting the messages it sent: a turn
     * the harness opened by itself (a background task's notification on Claude Code) and
     * background work outside any turn are both the harness's to report. Addressed by
     * import id and answered for the import that holds the session now, as a Stop is. A
     * read: a harness that cannot answer is reported from what this server delivered alone.
     * An id this target does not hold is a `404`.
     */
    HttpApiEndpoint.get(
      "importerActivity",
      "/targets/:targetId/importer-sessions/:importId/activity",
      {
        params: { targetId: Schema.String, importId: Schema.String },
        success: ConversationActivity,
        error: [ScopeImportNotFound, TargetNotFound, TargetUnavailable],
      },
    ),
    /**
     * How full one import's context window is, and what fills it where the harness says
     * (A6 U9): the crumb bar's meter. Asked by the chat on opening the session, after each
     * turn and after a model switch — never per model call, and never polled.
     *
     * `breakdown=1` asks for the categories too, which on Claude Code costs a token count
     * per category (about a second, measured): the chat asks for them when the operator
     * opens the meter. Pi gives no breakdown either way. Answered for the import
     * holding the session now, as {@link importerActivity} is. A read: a harness that
     * cannot answer is reported as a reading with nothing measured, not refused. An id this
     * target does not hold is a `404`.
     */
    HttpApiEndpoint.get(
      "importerContext",
      "/targets/:targetId/importer-sessions/:importId/context",
      {
        params: { targetId: Schema.String, importId: Schema.String },
        query: { breakdown: Schema.optional(Schema.Literal("1")) },
        success: ConversationContext,
        error: [ScopeImportNotFound, TargetNotFound, TargetUnavailable],
      },
    ),
    /**
     * One importer session's conversation, replayed from the harness (S6).
     *
     * **Oldest first and all of them**, which is what `AgentHarness.messages` promises: a
     * conversation is read
     * to pick up where it left off, and a replay that started at the newest would hand an
     * operator the end of a thread with no beginning. `truncated` says when the answer
     * stopped short, and it stops short of the **oldest**.
     *
     * Reduced to the `{ type, text, error }` shape the goal replay already answers with, so
     * the chat needs no second renderer. A `user` entry is the operator's own words, with
     * this server's framing trimmed off at the delimiter it wrote itself.
     *
     * The import is checked against the target first, so a stale deep link is a `404` rather
     * than a `200` about somebody else's session. After that this **cannot fail**: every way
     * of having no prose is one of {@link ImporterConversationSource}'s five answers with a
     * sentence of its own.
     */
    HttpApiEndpoint.get(
      "importerMessages",
      "/targets/:targetId/importer-sessions/:importId/messages",
      {
        params: { targetId: Schema.String, importId: Schema.String },
        success: ImporterConversationView,
        error: [ScopeImportNotFound, TargetNotFound, TargetUnavailable],
      },
    ),
    /**
     * Moves one import's session onto another model of its harness, or other options of
     * its model (A6 F4).
     *
     * The harness is the import's own, read from its row: a model that instance's catalogue
     * does not list is refused, so a model of another harness always is. A live session is
     * switched at once and takes it from its next model call; one this server does not hold
     * has only its record changed, and the next message reopens it on the new model. The
     * record changes only after the harness accepted — an uncertain answer leaves it as it
     * was. One switch at a time per import; a second while one is in flight is refused, not
     * queued. An id this target does not hold is a `404`.
     */
    HttpApiEndpoint.post(
      "switchImporterModel",
      "/targets/:targetId/importer-sessions/:importId/model",
      {
        params: { targetId: Schema.String, importId: Schema.String },
        payload: ConversationModelDraft,
        success: ConversationModelSwitched,
        error: [
          ConversationModelRefused,
          ScopeImportNotFound,
          TargetNotFound,
          TargetUnavailable,
        ],
      },
    ),
    /**
     * Which model an import would run on right now (D15).
     *
     * **A request rather than a constant in the browser bundle**, and `modelOption.ts`'s
     * doctrine is the reason: a descriptor is observed when the server built the harness
     * and replaced wholesale when it is rebuilt. A preferred model id compiled into the
     * create-target screen would outlive the catalogue entry it names, and the screen would
     * go on offering a choice the server could not honour.
     *
     * So the rule — the preferred free model, or the other harness's small one when the
     * catalogue does not offer it — runs once, on the server, over what the harnesses
     * actually reported, and the picker preselects the answer instead of re-deriving it.
     */
    HttpApiEndpoint.get("importerModel", "/importer-model", {
      success: ImporterModelView,
      error: [ImporterModelUnavailable],
    }),
    /**
     * The agents a conversation can run as, for the agent chip: **this target's**
     * definitions for the role the importer's conversation admits (goal-loop slice 3).
     *
     * A request rather than a list in the browser bundle, for `importerModel`'s reason: the
     * registry is the server's, and a list compiled into the screen would go on offering an
     * agent after the server stopped defining it. Each entry is its label and what it can
     * write; its prompt and its grant stay on the server, which applies them.
     */
    HttpApiEndpoint.get("agents", "/targets/:targetId/agents", {
      params: { targetId: Schema.String },
      success: AgentsView,
      error: [TargetNotFound, TargetUnavailable],
    }),
    HttpApiEndpoint.get("folders", "/folders", {
      query: { path: Schema.optional(Schema.String) },
      success: FolderListing,
      error: [PathRefused, PathNotFound],
    }),
    /**
     * Starts a run against one target, and answers immediately.
     *
     * **The response must not wait for the run**, which is the property this endpoint
     * exists to have. A run takes minutes or hours; the request returns as soon as the
     * attempt row, the harness session, the credential and the prompt are all in place,
     * and a supervisor fiber in the server's own scope owns everything after that.
     *
     * The target is a path parameter for the same reason as `target` above: it identifies
     * the resource the run writes to, and it is the id the write boundary dispatches on.
     * `TargetNotFound` and `TargetUnavailable` are the same refusals opening the target
     * gives, from the same checks, so the compose box cannot disagree with the rail about
     * whether a target can be worked on.
     */
    HttpApiEndpoint.post("startRun", "/targets/:targetId/runs", {
      params: { targetId: Schema.String },
      payload: RunDraft,
      success: RunStarted,
      error: [RunRefused, TargetNotFound, TargetUnavailable],
    }),
    /**
     * Stops one run: interrupts it, settles its attempt, revokes its authority.
     *
     * A `POST` to a sub-resource rather than a `DELETE` on the run, because it does not
     * remove anything — the attempt row and everything the run recorded stay, settled.
     * Deleting evidence is not a thing this API does.
     */
    HttpApiEndpoint.post("stopRun", "/targets/:targetId/runs/:attemptId/stop", {
      params: { targetId: Schema.String, attemptId: Schema.String },
      // Stop worker…'s optional reason (goal-loop slice 5a, H4g). An empty body is a stop
      // with no reason, as before.
      payload: Schema.UndefinedOr(StopWorkerDraft),
      success: RunStopped,
      error: [RunRefused],
    }),
    /**
     * Every run this server is supervising, across all targets.
     *
     * Not under `/targets/:id` because it is a fact about the *process*: the supervisor
     * holds one fiber map for the whole server, and a browser showing two open targets
     * wants both answered in one request rather than one per tab. A client that wants one
     * target's runs filters by `targetId`.
     *
     * It is what lets a reloaded tab find the run it started: the start response is the
     * only other place an `attemptId` appears, and a browser that lost it would otherwise
     * have no way back to a run that is still going.
     */
    HttpApiEndpoint.get("runs", "/runs", {
      success: Schema.Array(RunningAttempt),
    }),
    /**
     * Which agent harnesses this server configures, ready or not.
     *
     * A fact about the *process* and not about any target, like `runs`: the picker on every
     * open target's composer shows the same list, and one request answers all of them.
     *
     * **It lists unusable instances too**, with their reason — see
     * {@link HarnessInstanceView}. A client filters by `ready` to decide what to offer and
     * shows the rest with what they said, which is the one behaviour this endpoint exists
     * to make possible.
     *
     * **Each answer is asked now** (fup, item 1), every instance's on its own, for a few
     * seconds at most (fuq, R1-L7). `instance` asks that one alone (fuq, R1-L1: a picker
     * asks the instance it shows, so another instance that is slow to answer does not hold
     * it); the others are listed as they last answered. An id this server does not
     * configure asks nothing.
     */
    HttpApiEndpoint.get("harnesses", "/harnesses", {
      query: { instance: Schema.optional(Schema.String) },
      success: Schema.Array(HarnessInstanceView),
    }),
    /**
     * The server's ceiling on a rendered goal briefing, in characters: a fact about the
     * process, like `harnesses`, read from `@bit/env`. Goal settings show it read-only (A9
     * H6, A10 T1). Before this route the number appeared only inside a refusal.
     */
    HttpApiEndpoint.get("briefingCeiling", "/briefing-ceiling", {
      success: BriefingCeilingView,
    }),
    /**
     * One attempt's conversation as chat items (bug-forge C1): the attempt transcript page.
     * `200` in every case but an attempt this target does not hold.
     */
    HttpApiEndpoint.get(
      "attemptNarration",
      "/targets/:targetId/attempts/:attemptId/narration",
      {
        params: { targetId: Schema.String, attemptId: Schema.String },
        success: AttemptNarration,
        error: [AttemptNotFound, TargetNotFound, TargetUnavailable],
      },
    ),
    /**
     * The operator's message to a running worker (bug-forge C3, A12 W2): delivered at its next
     * step boundary, its claim kept. Nothing of the text is stored (see
     * {@link AttemptMessageDraft}).
     */
    HttpApiEndpoint.post(
      "messageAttempt",
      "/targets/:targetId/attempts/:attemptId/messages",
      {
        params: { targetId: Schema.String, attemptId: Schema.String },
        payload: AttemptMessageDraft,
        success: AttemptMessageSent,
        error: [
          AttemptMessageRefused,
          AttemptNotFound,
          TargetNotFound,
          TargetUnavailable,
        ],
      },
    ),
    /**
     * The goals of one target, newest first, each with what hangs under it.
     *
     * Wrapped in an object rather than a bare array so a field can be added beside `goals`
     * without breaking every client. Read-only and cheap: one statement over the target's
     * own file, so a list refresh costs a worker nothing.
     */
    HttpApiEndpoint.get("goals", "/targets/:targetId/goals", {
      params: { targetId: Schema.String },
      success: Schema.Struct({ goals: Schema.Array(GoalView) }),
      error: [TargetNotFound, TargetUnavailable],
    }),
    /**
     * Every asset the hunt has recorded on one target, oldest first.
     *
     * The read the Surface graph's scope chips, filters and asset cards are built on (round
     * estate; the Assets screen's Estate tab before it). Each asset names the node it hangs
     * on, so the page puts it on that node's row.
     *
     * **Nothing is filtered out.** An asset no in-scope entry covers is returned like any
     * other, because the whole point of the estate view is that a discovery is recorded,
     * kept, displayed and labelled rather than hidden. The scope state each row is shown
     * under is a separate question, answered where the entries are.
     *
     * Wrapped in an object rather than a bare array, so a field can be added beside
     * `assets` — a per-host aggregate, say — without breaking every client. Read-only and
     * one statement over the target's own file.
     */
    HttpApiEndpoint.get("assets", "/targets/:targetId/assets", {
      params: { targetId: Schema.String },
      success: Schema.Struct({
        assets: Schema.Array(AssetView),
      }),
      error: [TargetNotFound, TargetUnavailable],
    }),
    /**
     * One target's surface tree: every node with its path, its level and how many assets
     * and observations are on it and below it (surface tree ST1).
     *
     * The skeleton only — no asset and no observation is in it. Parents come before their
     * children and siblings are ordered by path, so the list is a tree read top to bottom.
     * Read-only.
     */
    HttpApiEndpoint.get("surface", "/targets/:targetId/surface", {
      params: { targetId: Schema.String },
      success: SurfaceTreeView,
      error: [TargetNotFound, TargetUnavailable],
    }),
    /**
     * The one node a path names.
     *
     * The path is matched exactly, as bit printed it. One that names no node is refused as
     * {@link SurfacePathUnknown}, which carries the nearest paths that do exist — the
     * same resolution a merge and a split run on the paths they are given.
     */
    HttpApiEndpoint.get("surfaceNode", "/targets/:targetId/surface/node", {
      params: { targetId: Schema.String },
      query: { path: Schema.String },
      success: SurfaceNodeView,
      error: [SurfacePathUnknown, TargetNotFound, TargetUnavailable],
    }),
    /**
     * What was reached through the target's hosts (round contexts3): every service and file
     * server behind them with its ways in, its status and its impact — as one goal reads them,
     * or, with no `goal`, by every goal's observations. Read-only.
     */
    HttpApiEndpoint.get(
      "surfaceContexts",
      "/targets/:targetId/surface/contexts",
      {
        params: { targetId: Schema.String },
        query: { goal: Schema.optional(Schema.String) },
        success: SurfaceContextsView,
        error: [GoalNotFound, TargetNotFound, TargetUnavailable],
      },
    ),
    /**
     * The operator takes one observation's part in one way in back, with a reason. It stops
     * counting there and stays in the history; the observation itself is not touched. No
     * agent has a tool for it.
     */
    HttpApiEndpoint.post(
      "withdrawConnection",
      "/targets/:targetId/surface/contexts/withdraw",
      {
        params: { targetId: Schema.String },
        payload: ConnectionWithdrawal,
        success: ConnectionWithdrawn,
        error: [ConnectionWithdrawRefused, TargetNotFound, TargetUnavailable],
      },
    ),
    /**
     * The operator sets what agents may do with what they reach through an in-scope host, for
     * the target or for one service of it (round contexts4). Appended, never overwritten;
     * running workers it reaches are told. The goal agent sets one through its own tool.
     */
    HttpApiEndpoint.post(
      "setServicePermission",
      "/targets/:targetId/surface/contexts/permission",
      {
        params: { targetId: Schema.String },
        payload: PermissionChoice,
        success: PermissionSet,
        error: [PermissionRefused, TargetNotFound, TargetUnavailable],
      },
    ),
    /**
     * The operator merges path segments into one template.
     *
     * A correction to the tree's one inference, made here by the operator; a round's butler
     * has a tool of its own over the same merge (round graphids). The merged segments stay
     * merged for whatever is recorded later.
     */
    HttpApiEndpoint.post(
      "mergeSurfaceNodes",
      "/targets/:targetId/surface/merge",
      {
        params: { targetId: Schema.String },
        payload: SurfaceMergeDraft,
        success: SurfaceChangeView,
        error: [
          SurfacePathUnknown,
          SurfaceChangeRefused,
          TargetNotFound,
          TargetUnavailable,
        ],
      },
    ),
    /**
     * The operator splits raw path segments out of a template, each into a literal node of
     * its own that stays literal for whatever is recorded later.
     */
    HttpApiEndpoint.post(
      "splitSurfaceTemplate",
      "/targets/:targetId/surface/split",
      {
        params: { targetId: Schema.String },
        payload: SurfaceSplitDraft,
        success: SurfaceChangeView,
        error: [
          SurfacePathUnknown,
          SurfaceChangeRefused,
          TargetNotFound,
          TargetUnavailable,
        ],
      },
    ),
    /**
     * One target's authored scope, and the block an agent would be given right now.
     *
     * Read-only. `promptBlock` is rendered by the same function both prompt paths use, so
     * the preview an operator checks is the bytes an agent gets rather than a second
     * renderer's impression of them.
     */
    HttpApiEndpoint.get("scope", "/targets/:targetId/scope", {
      params: { targetId: Schema.String },
      success: ScopeView,
      error: [TargetNotFound, TargetUnavailable],
    }),
    /**
     * Adds one scope entry.
     *
     * `201` would be wrong here: adding an entry that already exists is a deliberate
     * no-op rather than a conflict, so this is not reliably a creation. It answers with
     * the whole scope instead of the new row, because every scope change moves the
     * prompt block the operator is reading beside the list.
     *
     * Refused as {@link ScopeRefused} when the value cannot be normalised, or when it
     * would contradict an entry that already exists under the opposite effect.
     */
    HttpApiEndpoint.post("addScopeEntry", "/targets/:targetId/scope/entries", {
      params: { targetId: Schema.String },
      payload: ScopeEntryDraft,
      success: ScopeView,
      error: [ScopeRefused, TargetNotFound, TargetUnavailable],
    }),
    /**
     * Removes one scope entry.
     *
     * A `POST` to a sub-resource rather than a `DELETE`, which is this API's convention
     * throughout. Removing an entry that is not there is refused rather than answered
     * cheerfully: a control that appears to work and does nothing is one of the scope
     * design's named anti-goals.
     */
    HttpApiEndpoint.post(
      "removeScopeEntry",
      "/targets/:targetId/scope/entries/:entryId/remove",
      {
        params: { targetId: Schema.String, entryId: Schema.String },
        success: ScopeView,
        error: [ScopeRefused, TargetNotFound, TargetUnavailable],
      },
    ),
    /**
     * Promotes, excludes, or withdraws a label on one host or one asset.
     *
     * One route for all three, because they are one control with two directions plus an
     * undo — which is how the scope view presents them, and how the store implements
     * them. **It never touches the typed entries**, and no amount of labelling can widen
     * or narrow the list the operator authored: a label beats an entry for one subject and
     * leaves the entry exactly as written, which is what lets the view say which entry was
     * overridden rather than losing the fact a carve-out was made.
     *
     * Answers with the whole scope, because a label changes what the agent is told and the
     * preview beside the list has to move with it.
     */
    HttpApiEndpoint.post("labelScope", "/targets/:targetId/scope/labels", {
      params: { targetId: Schema.String },
      payload: ScopeLabelDraft,
      success: ScopeView,
      error: [ScopeRefused, TargetNotFound, TargetUnavailable],
    }),
    /**
     * Creates a goal under one target.
     *
     * `201`, because a resource now exists that did not. The body is {@link GoalDraft}: a
     * browser sends the objective and an optional label, and **the server mints the goal
     * id and the operation id** — see the draft for why neither is the browser's to name.
     * An objective that is empty after trimming is refused by the payload decoder before
     * a handler runs, so nothing is written for it.
     */
    HttpApiEndpoint.post("createGoal", "/targets/:targetId/goals", {
      params: { targetId: Schema.String },
      payload: GoalDraft,
      success: GoalView.pipe(HttpApiSchema.status(201)),
      error: [TargetNotFound, TargetUnavailable],
    }),
    /** One goal, with its counts. Refused as {@link GoalNotFound} if this target lacks it. */
    HttpApiEndpoint.get("goal", "/targets/:targetId/goals/:goalId", {
      params: { targetId: Schema.String, goalId: Schema.String },
      success: GoalView,
      error: [GoalNotFound, TargetNotFound, TargetUnavailable],
    }),
    /**
     * Ends a goal as `met` or `abandoned`, as the operator.
     *
     * A `POST` to a sub-resource rather than a `DELETE` or a `PATCH`, for the reason
     * {@link stopRun} is one: nothing is removed, and this is a recorded act with a reason
     * rather than an edit of a field. The ender is not in the body — this route is the
     * operator's, so `endedBy` is `operator` by construction.
     *
     * **It stops nothing.** An attempt already running under the goal keeps running; ending
     * blocks new dispatch and planner wake-ups, and the stop control remains the only way to
     * stop an attempt. A goal that is already ended is refused as {@link GoalRefused}, naming
     * what ended it.
     */
    /** The target's goal defaults: what a new goal copies. */
    HttpApiEndpoint.get("goalDefaults", "/targets/:targetId/goal-defaults", {
      params: { targetId: Schema.String },
      success: GoalDefaultsView,
      error: [TargetNotFound, TargetUnavailable],
    }),
    /**
     * Saves the target's goal defaults over the version the edit started from. Each save
     * bumps the version and is recorded on the target's event log as `goal.defaults.saved`.
     */
    HttpApiEndpoint.put(
      "saveGoalDefaults",
      "/targets/:targetId/goal-defaults",
      {
        params: { targetId: Schema.String },
        payload: GoalSettingsDraft,
        success: GoalDefaultsView,
        error: [
          GoalSettingsInvalid,
          GoalSettingsConflict,
          TargetNotFound,
          TargetUnavailable,
        ],
      },
    ),
    /**
     * Saves the target's "Run at most (whole target)" (goal port W1): how many attempts of
     * all its goals run at once. Takes effect at the next start; nothing running is stopped.
     */
    HttpApiEndpoint.put("saveTargetRunLimit", "/targets/:targetId/run-limit", {
      params: { targetId: Schema.String },
      payload: TargetRunLimitDraft,
      success: TargetRunLimitView,
      error: [GoalSettingsInvalid, TargetNotFound, TargetUnavailable],
    }),
    /**
     * Target settings › Agents (A10 T2, bug-forge D): the folder this target reads its agent
     * definition files from, the records bit holds from it, and the files it refused. A read
     * of what bit holds — the folder itself is read only by a scan (10 s after launch, a
     * Refresh, or a new path).
     */
    HttpApiEndpoint.get("agentFolder", "/targets/:targetId/agent-definitions", {
      params: { targetId: Schema.String },
      success: AgentFolderView,
      error: [TargetNotFound, TargetUnavailable],
    }),
    /** Points this target at another folder and loads it at once, as Refresh does. */
    HttpApiEndpoint.put(
      "setAgentFolder",
      "/targets/:targetId/agent-definitions/folder",
      {
        params: { targetId: Schema.String },
        payload: AgentFolderDraft,
        success: AgentFolderView,
        error: [AgentFolderInvalid, TargetNotFound, TargetUnavailable],
      },
    ),
    /**
     * Refresh: reads the folder again — the only read. A folder that cannot be read keeps the
     * last loaded set and says why beside the field.
     */
    HttpApiEndpoint.post(
      "refreshAgents",
      "/targets/:targetId/agent-definitions/refresh",
      {
        params: { targetId: Schema.String },
        success: AgentFolderView,
        error: [TargetNotFound, TargetUnavailable],
      },
    ),
    /** One definition, read-only (A10 T5, T6): its file as bit read it, and where it is used. */
    HttpApiEndpoint.get(
      "agentDetail",
      "/targets/:targetId/agent-definitions/agents/:name",
      {
        params: { targetId: Schema.String, name: Schema.String },
        success: AgentDetailView,
        error: [AgentNotFound, TargetNotFound, TargetUnavailable],
      },
    ),
    /**
     * What deleting a definition would do (A10 T7b): every place it is used and what happens
     * there, or why it is refused. Changes nothing.
     */
    HttpApiEndpoint.get(
      "agentDeletePlan",
      "/targets/:targetId/agent-definitions/agents/:name/delete-plan",
      {
        params: { targetId: Schema.String, name: Schema.String },
        success: AgentDeletePlan,
        error: [AgentNotFound, TargetNotFound, TargetUnavailable],
      },
    ),
    /**
     * Deletes a definition whose file is missing (A10 T7b): removes it from bit's database
     * and from every setting that names it, in one transaction. bit never deletes a file.
     */
    HttpApiEndpoint.delete(
      "deleteAgent",
      "/targets/:targetId/agent-definitions/agents/:name",
      {
        params: { targetId: Schema.String, name: Schema.String },
        success: AgentFolderView,
        error: [
          AgentNotFound,
          AgentDeleteRefused,
          TargetNotFound,
          TargetUnavailable,
        ],
      },
    ),
    /**
     * Target settings › Briefs (A10 B1, bug-forge E): every one of bit's moments, what bit
     * sends for it, and the files of `briefs/` it refused. A read of what bit holds — the
     * folder is read only by a scan, which reads `agents/` and `briefs/` together.
     */
    HttpApiEndpoint.get(
      "briefFolder",
      "/targets/:targetId/agent-definitions/briefs",
      {
        params: { targetId: Schema.String },
        success: BriefFolderView,
        error: [TargetNotFound, TargetUnavailable],
      },
    ),
    /**
     * A target's skills (findings loop F3): every skill folder bit holds from the last scan
     * — offered, or not offered with its reason — and the scan's summary. A read of what bit
     * holds: the folder is read only by a scan, the one Agents' and Briefs' Refresh run.
     */
    HttpApiEndpoint.get(
      "skillFolder",
      "/targets/:targetId/agent-definitions/skills",
      {
        params: { targetId: Schema.String },
        success: SkillFolderView,
        error: [TargetNotFound, TargetUnavailable],
      },
    ),
    /**
     * A target's facts (findings loop F2): the approved set — what every agent on the target
     * is told. Retired facts are on no list. Every write below answers the page as it stands
     * afterwards. The goal agent's saves on their word (round savepause1) go through its tools.
     */
    HttpApiEndpoint.get("facts", "/targets/:targetId/facts", {
      params: { targetId: Schema.String },
      success: FactsView,
      error: [TargetNotFound, TargetUnavailable],
    }),
    /**
     * The operator writes a fact: approved on save, on a node of the surface tree or (no
     * path) on the whole target (surface tree ST4). A path that names no node is `409` with
     * the nearest that exist; nothing was written.
     */
    HttpApiEndpoint.post("writeFact", "/targets/:targetId/facts", {
      params: { targetId: Schema.String },
      payload: FactDraft,
      success: FactsView,
      error: [FactMoveRefused, TargetNotFound, TargetUnavailable],
    }),
    /**
     * Changes an approved fact's text. It stays approved, and a contradicted mark on it is
     * cleared: the operator has decided (ST4). A mark other than the one the edit answers is
     * `409` (ST4 fix 1, RV-L1).
     */
    HttpApiEndpoint.patch("editFact", "/targets/:targetId/facts/:factId", {
      params: { targetId: Schema.String, factId: Schema.String },
      payload: FactEdit,
      success: FactsView,
      error: [FactNotFound, FactMoveRefused, TargetNotFound, TargetUnavailable],
    }),
    /** Moves an approved fact to another node, or (no path) to the whole target (ST4). */
    HttpApiEndpoint.post("moveFact", "/targets/:targetId/facts/:factId/move", {
      params: { targetId: Schema.String, factId: Schema.String },
      payload: FactMove,
      success: FactsView,
      error: [FactNotFound, FactMoveRefused, TargetNotFound, TargetUnavailable],
    }),
    /**
     * *Keep as is* (ST4): the operator keeps a fact a check contradicted, as it reads, and
     * its mark is cleared. A fact without a mark is `409`, and so is one whose mark is not
     * the one the request answers (ST4 fix 1, RV-L1): a newer check marked it since.
     */
    HttpApiEndpoint.post("keepFact", "/targets/:targetId/facts/:factId/keep", {
      params: { targetId: Schema.String, factId: Schema.String },
      payload: FactKeep,
      success: FactsView,
      error: [FactNotFound, FactMoveRefused, TargetNotFound, TargetUnavailable],
    }),
    /** Retires an approved fact. There is no restore: bringing it back is writing it again. */
    HttpApiEndpoint.post(
      "retireFact",
      "/targets/:targetId/facts/:factId/retire",
      {
        params: { targetId: Schema.String, factId: Schema.String },
        success: FactsView,
        error: [
          FactNotFound,
          FactMoveRefused,
          TargetNotFound,
          TargetUnavailable,
        ],
      },
    ),
    /**
     * One page of a target's observations across all its goals, newest first (A17, round
     * obev), filtered and paged here: search over claim and result line, outcome (or
     * triage pending), and goal. Dismissed positives included, marked so.
     */
    HttpApiEndpoint.get("observations", "/targets/:targetId/observations", {
      params: { targetId: Schema.String },
      query: TargetObservationsQuery,
      success: TargetObservationsView,
      error: [TargetNotFound, TargetUnavailable],
    }),
    /** One observation in full, for the Observations page's panel (A17 O3/O4). */
    HttpApiEndpoint.get(
      "observation",
      "/targets/:targetId/observations/:observationId",
      {
        params: { targetId: Schema.String, observationId: Schema.String },
        success: TargetObservationDetail,
        error: [ObservationNotFound, TargetNotFound, TargetUnavailable],
      },
    ),
    /**
     * One page of the target's event log, newest first (A18, round obev): search and the
     * kind groups are applied here. Read-only.
     */
    HttpApiEndpoint.get("events", "/targets/:targetId/events", {
      params: { targetId: Schema.String },
      query: EventsQuery,
      success: EventsView,
      error: [TargetNotFound, TargetUnavailable],
    }),
    /**
     * A target's findings (findings loop F6a): what its finding intents confirmed, needs the
     * operator first, then newest; withdrawn ones included. `needsYou` is the page's own count of the first.
     */
    HttpApiEndpoint.get("findings", "/targets/:targetId/findings", {
      params: { targetId: Schema.String },
      success: FindingsView,
      error: [TargetNotFound, TargetUnavailable],
    }),
    /**
     * One finding (findings loop F6a), at its current revision or, with `revision`, an old
     * one shown read-only. A finding or revision this target does not hold is `404`.
     */
    HttpApiEndpoint.get("finding", "/targets/:targetId/findings/:findingId", {
      params: { targetId: Schema.String, findingId: Schema.String },
      query: { revision: Schema.optional(Schema.String) },
      success: FindingDetailView,
      error: [FindingNotFound, TargetNotFound, TargetUnavailable],
    }),
    /**
     * One proof file of a finding (findings loop F6b-2, A14 P1), as captured. Reads only a
     * file its accepted report listed, and only inside that finding's own proofs folder by
     * real path: a name with `..`, an absolute one, a link out of the folder, or a folder
     * that is itself a link is refused, `404`.
     */
    HttpApiEndpoint.get(
      "findingProof",
      "/targets/:targetId/findings/:findingId/proof",
      {
        params: { targetId: Schema.String, findingId: Schema.String },
        query: { file: Schema.String },
        success: FindingProofContentView,
        error: [
          FindingNotFound,
          FindingProofRefused,
          TargetNotFound,
          TargetUnavailable,
        ],
      },
    ),
    /**
     * The operator withdraws a finding, with a reason (findings loop F6a). Not a revision,
     * and there is no un-withdraw. A blank reason, or a finding already withdrawn, is `409`;
     * nothing changed. Answers the finding as it stands afterwards.
     */
    HttpApiEndpoint.post(
      "withdrawFinding",
      "/targets/:targetId/findings/:findingId/withdraw",
      {
        params: { targetId: Schema.String, findingId: Schema.String },
        payload: FindingWithdrawal,
        success: FindingDetailView,
        error: [
          FindingNotFound,
          FindingWithdrawRefused,
          TargetNotFound,
          TargetUnavailable,
        ],
      },
    ),
    /**
     * A target's constraints (surface tree ST3b-2): the rules that wait for the operator,
     * the approved ones by node in tree order, and how many proposals are still with a
     * goal's butler. Rejected and retired ones are on no list. Every write below answers
     * the view as it stands afterwards, and tells the workers running where the rule
     * reaches, or reached, once it is committed.
     */
    HttpApiEndpoint.get("constraints", "/targets/:targetId/constraints", {
      params: { targetId: Schema.String },
      success: ConstraintsView,
      error: [TargetNotFound, TargetUnavailable],
    }),
    /** The operator writes a constraint: approved on save. */
    HttpApiEndpoint.post("writeConstraint", "/targets/:targetId/constraints", {
      params: { targetId: Schema.String },
      payload: ConstraintDraft,
      success: ConstraintsView,
      error: [ConstraintMoveRefused, TargetNotFound, TargetUnavailable],
    }),
    /** Approves one that waits, as proposed or with the operator's wording. */
    HttpApiEndpoint.post(
      "approveConstraint",
      "/targets/:targetId/constraints/:constraintId/approve",
      {
        params: { targetId: Schema.String, constraintId: Schema.String },
        payload: ConstraintApproval,
        success: ConstraintsView,
        error: [
          ConstraintNotFound,
          ConstraintMoveRefused,
          TargetNotFound,
          TargetUnavailable,
        ],
      },
    ),
    /** Rejects one that waits. The reason is required; no agent is told. */
    HttpApiEndpoint.post(
      "rejectConstraint",
      "/targets/:targetId/constraints/:constraintId/reject",
      {
        params: { targetId: Schema.String, constraintId: Schema.String },
        payload: ConstraintRejection,
        success: ConstraintsView,
        error: [
          ConstraintNotFound,
          ConstraintMoveRefused,
          ConstraintReasonRequired,
          TargetNotFound,
          TargetUnavailable,
        ],
      },
    ),
    /** Changes an approved rule's wording. A new revision. */
    HttpApiEndpoint.patch(
      "editConstraint",
      "/targets/:targetId/constraints/:constraintId",
      {
        params: { targetId: Schema.String, constraintId: Schema.String },
        payload: ConstraintEdit,
        success: ConstraintsView,
        error: [
          ConstraintNotFound,
          ConstraintMoveRefused,
          TargetNotFound,
          TargetUnavailable,
        ],
      },
    ),
    /** Moves an approved rule to another node, or to the whole target. A new revision. */
    HttpApiEndpoint.post(
      "moveConstraint",
      "/targets/:targetId/constraints/:constraintId/move",
      {
        params: { targetId: Schema.String, constraintId: Schema.String },
        payload: ConstraintMove,
        success: ConstraintsView,
        error: [
          ConstraintNotFound,
          ConstraintMoveRefused,
          TargetNotFound,
          TargetUnavailable,
        ],
      },
    ),
    /**
     * Retires an approved rule: no agent is given it from now on, workers running where it
     * reached are told, and the next planning round of each goal is told which of its
     * intents ended blocked by it.
     */
    HttpApiEndpoint.post(
      "retireConstraint",
      "/targets/:targetId/constraints/:constraintId/retire",
      {
        params: { targetId: Schema.String, constraintId: Schema.String },
        success: ConstraintsView,
        error: [
          ConstraintNotFound,
          ConstraintMoveRefused,
          TargetNotFound,
          TargetUnavailable,
        ],
      },
    ),
    /** Deletes a constraint for good. No agent is told, and no planner. */
    HttpApiEndpoint.delete(
      "deleteConstraint",
      "/targets/:targetId/constraints/:constraintId",
      {
        params: { targetId: Schema.String, constraintId: Schema.String },
        success: ConstraintsView,
        error: [
          ConstraintNotFound,
          ConstraintMoveRefused,
          TargetNotFound,
          TargetUnavailable,
        ],
      },
    ),
    /**
     * Re-triage (findings loop F4): checks a pending positive again from its stored claim
     * and citations, with a fresh triager session and no worker. Answers once the check has
     * started; the claim's state changes when it ends.
     */
    HttpApiEndpoint.post(
      "retriage",
      "/targets/:targetId/triage/:triageId/retriage",
      {
        params: { targetId: Schema.String, triageId: Schema.String },
        success: TriageView,
        error: [
          TriageNotFound,
          TriageActionRefused,
          TargetNotFound,
          TargetUnavailable,
        ],
      },
    ),
    /** Mark valid: the operator confirms a pending positive without the triager. */
    HttpApiEndpoint.post(
      "markTriageValid",
      "/targets/:targetId/triage/:triageId/mark-valid",
      {
        params: { targetId: Schema.String, triageId: Schema.String },
        success: TriageView,
        error: [
          TriageNotFound,
          TriageActionRefused,
          TargetNotFound,
          TargetUnavailable,
        ],
      },
    ),
    /**
     * Dismiss: the operator dismisses a pending positive, with a reason. It no longer
     * counts, its intent reopens for the next worker, and the reason is in that worker's
     * handoff.
     */
    HttpApiEndpoint.post(
      "dismissTriage",
      "/targets/:targetId/triage/:triageId/dismiss",
      {
        params: { targetId: Schema.String, triageId: Schema.String },
        payload: TriageDismissal,
        success: TriageView,
        error: [
          TriageNotFound,
          TriageActionRefused,
          TargetNotFound,
          TargetUnavailable,
        ],
      },
    ),
    /**
     * The operator's decision on a report whose review failed (findings loop F6b-1): Re-run
     * gives the failed stage a fresh session, Accept stores the finding as the reviewer's
     * acceptance would, Return sends it back to the worker with the operator's notes.
     */
    HttpApiEndpoint.post(
      "decideReport",
      "/targets/:targetId/reports/:reportId/decision",
      {
        params: { targetId: Schema.String, reportId: Schema.String },
        payload: ReportOperatorDecision,
        success: ReportDecisionView,
        error: [ReportDecisionRefused, TargetNotFound, TargetUnavailable],
      },
    ),
    /** One triager session, read-only: what it checked, what it did and its verdict. */
    HttpApiEndpoint.get(
      "triageSession",
      "/targets/:targetId/triage-runs/:runId",
      {
        params: { targetId: Schema.String, runId: Schema.String },
        success: TriageSessionView,
        error: [TriageRunNotFound, TargetNotFound, TargetUnavailable],
      },
    ),
    /** One check session on a report, read-only: what it was given, what it did, its verdict. */
    HttpApiEndpoint.get(
      "reportSession",
      "/targets/:targetId/report-runs/:runId",
      {
        params: { targetId: Schema.String, runId: Schema.String },
        success: ReportSessionView,
        error: [ReportRunNotFound, TargetNotFound, TargetUnavailable],
      },
    ),
    /** Refresh from Briefs: the same scan as Agents' Refresh, answered as Briefs shows it. */
    HttpApiEndpoint.post(
      "refreshBriefs",
      "/targets/:targetId/agent-definitions/briefs/refresh",
      {
        params: { targetId: Schema.String },
        success: BriefFolderView,
        error: [TargetNotFound, TargetUnavailable],
      },
    ),
    /** One brief, read-only (A10 B4, B5): its stored text and its file as bit read it. */
    HttpApiEndpoint.get(
      "briefDetail",
      "/targets/:targetId/agent-definitions/briefs/:moment",
      {
        params: { targetId: Schema.String, moment: Schema.String },
        success: BriefDetailView,
        error: [BriefNotFound, TargetNotFound, TargetUnavailable],
      },
    ),
    /** What deleting a brief's stored copy does (A10 B7). Changes nothing. */
    HttpApiEndpoint.get(
      "briefDeletePlan",
      "/targets/:targetId/agent-definitions/briefs/:moment/delete-plan",
      {
        params: { targetId: Schema.String, moment: Schema.String },
        success: BriefDeletePlan,
        error: [BriefNotFound, TargetNotFound, TargetUnavailable],
      },
    ),
    /**
     * Deletes bit's stored copy of a brief whose file is missing (A10 B7): the moment goes
     * back to bit's text. bit never deletes a file.
     */
    HttpApiEndpoint.delete(
      "deleteBrief",
      "/targets/:targetId/agent-definitions/briefs/:moment",
      {
        params: { targetId: Schema.String, moment: Schema.String },
        success: BriefFolderView,
        error: [
          BriefNotFound,
          BriefDeleteRefused,
          TargetNotFound,
          TargetUnavailable,
        ],
      },
    ),
    /**
     * One goal's surface tree (SGP): every node with that goal's counts, as its agents'
     * `read_surface` reads them — the store's `surfaceStructure(goalId)`, as it is. Its
     * observation counts take the goals it reads (ST4) and leave dismissed ones out.
     * Read-only. A goal another target holds is not found here.
     */
    HttpApiEndpoint.get(
      "goalSurface",
      "/targets/:targetId/goals/:goalId/surface",
      {
        params: { targetId: Schema.String, goalId: Schema.String },
        success: GoalSurfaceView,
        error: [GoalNotFound, TargetNotFound, TargetUnavailable],
      },
    ),
    /**
     * What one goal has recorded on one node (SGP): its observations there, its questions
     * about it, and its unfinished intents that name it — each with its goal. Read-only.
     * A path that names no node is {@link SurfacePathUnknown} with the nearest that exist.
     */
    HttpApiEndpoint.get(
      "goalSurfaceNode",
      "/targets/:targetId/goals/:goalId/surface/node",
      {
        params: { targetId: Schema.String, goalId: Schema.String },
        query: { path: Schema.String },
        success: SurfaceNodeRecordsView,
        error: [
          GoalNotFound,
          SurfacePathUnknown,
          TargetNotFound,
          TargetUnavailable,
        ],
      },
    ),
    /**
     * The goals one goal reads (surface tree ST4): their observations reach it as its own.
     * With the goals that read it and the target's others it could read.
     */
    HttpApiEndpoint.get("goalReads", "/targets/:targetId/goals/:goalId/reads", {
      params: { targetId: Schema.String, goalId: Schema.String },
      success: GoalReadsView,
      error: [GoalNotFound, TargetNotFound, TargetUnavailable],
    }),
    /**
     * Links a goal to read another's observations. A goal to itself, one not of this target,
     * or a link that exists is `409`, and nothing changed. Takes effect at the next read.
     */
    HttpApiEndpoint.post(
      "linkGoalRead",
      "/targets/:targetId/goals/:goalId/reads",
      {
        params: { targetId: Schema.String, goalId: Schema.String },
        payload: GoalLinkDraft,
        success: GoalReadsView,
        error: [
          GoalLinkRefused,
          GoalNotFound,
          TargetNotFound,
          TargetUnavailable,
        ],
      },
    ),
    /** Removes a link: the goal stops reading the other's observations at its next read. */
    HttpApiEndpoint.post(
      "unlinkGoalRead",
      "/targets/:targetId/goals/:goalId/reads/:sourceGoalId/unlink",
      {
        params: {
          targetId: Schema.String,
          goalId: Schema.String,
          sourceGoalId: Schema.String,
        },
        success: GoalReadsView,
        error: [
          GoalLinkRefused,
          GoalNotFound,
          TargetNotFound,
          TargetUnavailable,
        ],
      },
    ),
    /** One goal's settings, with where they came from and what changed since. */
    HttpApiEndpoint.get(
      "goalSettings",
      "/targets/:targetId/goals/:goalId/settings",
      {
        params: { targetId: Schema.String, goalId: Schema.String },
        success: GoalSettingsView,
        error: [GoalNotFound, TargetNotFound, TargetUnavailable],
      },
    ),
    /** Saves one goal's settings over the version the edit started from. */
    HttpApiEndpoint.put(
      "saveGoalSettings",
      "/targets/:targetId/goals/:goalId/settings",
      {
        params: { targetId: Schema.String, goalId: Schema.String },
        payload: GoalSettingsDraft,
        success: GoalSettingsView,
        error: [
          GoalSettingsInvalid,
          GoalNotFound,
          GoalSettingsConflict,
          TargetNotFound,
          TargetUnavailable,
        ],
      },
    ),
    /** Copies the target's current defaults over one goal's settings, and re-stamps it. */
    HttpApiEndpoint.post(
      "resetGoalSettings",
      "/targets/:targetId/goals/:goalId/settings/reset",
      {
        params: { targetId: Schema.String, goalId: Schema.String },
        payload: GoalSettingsResetDraft,
        success: GoalSettingsView,
        error: [
          // Only in YOLO mode: the defaults' fallback main agent would not do.
          GoalSettingsInvalid,
          GoalNotFound,
          GoalSettingsConflict,
          TargetNotFound,
          TargetUnavailable,
        ],
      },
    ),
    /** Makes one goal's saved settings the target's goal defaults. */
    HttpApiEndpoint.post(
      "saveGoalSettingsAsDefaults",
      "/targets/:targetId/goals/:goalId/settings/save-as-defaults",
      {
        params: { targetId: Schema.String, goalId: Schema.String },
        payload: SaveAsDefaultsDraft,
        success: SaveAsDefaultsResult,
        error: [
          GoalSettingsInvalid,
          GoalNotFound,
          GoalSettingsConflict,
          TargetNotFound,
          TargetUnavailable,
        ],
      },
    ),
    /** Pins a goal to the top of the list, or unpins it. */
    HttpApiEndpoint.post("pinGoal", "/targets/:targetId/goals/:goalId/pin", {
      params: { targetId: Schema.String, goalId: Schema.String },
      payload: GoalPinDraft,
      success: GoalView,
      error: [GoalNotFound, TargetNotFound, TargetUnavailable],
    }),
    HttpApiEndpoint.post("endGoal", "/targets/:targetId/goals/:goalId/end", {
      params: { targetId: Schema.String, goalId: Schema.String },
      payload: GoalEndDraft,
      success: GoalView,
      error: [GoalNotFound, GoalRefused, TargetNotFound, TargetUnavailable],
    }),
    /**
     * Pauses a running goal or resumes a paused one: the row's Pause/Resume slot and the
     * goal page's Pause. Paused means no new planner rounds and no new attempts start;
     * Resume clears that. Idempotent: pausing a paused goal answers it as it is. An ended
     * goal is refused as {@link GoalRefused}.
     */
    HttpApiEndpoint.post(
      "pauseGoal",
      "/targets/:targetId/goals/:goalId/pause",
      {
        params: { targetId: Schema.String, goalId: Schema.String },
        payload: GoalPauseDraft,
        success: GoalView,
        error: [GoalNotFound, GoalRefused, TargetNotFound, TargetUnavailable],
      },
    ),
    /**
     * Turns YOLO mode on or off for a goal (round yolo1). On goes through the one function
     * every asker goes through: refused as {@link YoloRefused}, naming what is missing, when
     * no fallback main agent of another family could stand in. Off always works. Setting it
     * to what it is answers the goal as it is.
     */
    HttpApiEndpoint.post(
      "setGoalYolo",
      "/targets/:targetId/goals/:goalId/yolo",
      {
        params: { targetId: Schema.String, goalId: Schema.String },
        payload: GoalYoloDraft,
        success: GoalView,
        error: [YoloRefused, GoalNotFound, TargetNotFound, TargetUnavailable],
      },
    ),
    /** What was decided for the operator on a goal, newest first (round yolo1). */
    HttpApiEndpoint.get(
      "goalDecisions",
      "/targets/:targetId/goals/:goalId/decisions",
      {
        params: { targetId: Schema.String, goalId: Schema.String },
        success: GoalDecisionsView,
        error: [GoalNotFound, TargetNotFound, TargetUnavailable],
      },
    ),
    /**
     * The intents under one goal, oldest first, each with its anchors, status and attempt
     * count.
     *
     * Wrapped in an object for the reason `goals` is. A goal another target holds is not
     * found here ({@link GoalNotFound}).
     */
    HttpApiEndpoint.get("intents", "/targets/:targetId/goals/:goalId/intents", {
      params: { targetId: Schema.String, goalId: Schema.String },
      success: Schema.Struct({
        intents: Schema.Array(IntentView),
        /**
         * The order a planner round set, while at least one intent it lists waits to start
         * ({@link IntentView.runsNext}); absent otherwise: they start oldest first.
         */
        runOrder: Schema.optionalKey(IntentRunOrder),
      }),
      error: [GoalNotFound, TargetNotFound, TargetUnavailable],
    }),
    /**
     * Overview's At a glance (goal-loop slice 5b, A9 H1): a count per intent status, the
     * totals of attempts and observations, and the intents whose status changed last. One
     * derivation (`goalGlance`) over the same intent views {@link intents} answers, so
     * Overview and the Intents tab never disagree.
     */
    HttpApiEndpoint.get(
      "goalGlance",
      "/targets/:targetId/goals/:goalId/glance",
      {
        params: { targetId: Schema.String, goalId: Schema.String },
        success: GoalGlanceView,
        error: [GoalNotFound, TargetNotFound, TargetUnavailable],
      },
    ),
    /**
     * The observations recorded under one goal, as a digest an anchor can be chosen from.
     *
     * In store order, oldest first. Read-only, and **not the record**: see
     * {@link GoalObservationView}. It exists so the add-intent form can offer real evidence
     * to anchor to and real untested dimensions to address, rather than asking an operator
     * to type an id nobody can be expected to remember.
     */
    HttpApiEndpoint.get(
      "goalObservations",
      "/targets/:targetId/goals/:goalId/observations",
      {
        params: { targetId: Schema.String, goalId: Schema.String },
        success: Schema.Struct({
          observations: Schema.Array(GoalObservationView),
        }),
        error: [GoalNotFound, TargetNotFound, TargetUnavailable],
      },
    ),
    /**
     * The briefing a planner round would be given for one goal.
     *
     * Read-only, and the planner's input object built before anything consumes it: an
     * operator can see exactly what a round will be prompted with, and how close it is to
     * the ceiling, rather than finding out when a round refuses.
     *
     * **It omits nothing** (the spec's decision 11). Every intent of the goal and every
     * observation under all of them, in full. Over `GOAL_BRIEFING_MAX_CHARS` it is
     * {@link GoalBriefingRefused} naming both numbers and carrying no briefing at all,
     * because a shortened brief is the failure this route exists to make impossible.
     */
    HttpApiEndpoint.get(
      "goalBriefing",
      "/targets/:targetId/goals/:goalId/briefing",
      {
        params: { targetId: Schema.String, goalId: Schema.String },
        success: GoalBriefingView,
        error: [
          GoalBriefingRefused,
          GoalNotFound,
          TargetNotFound,
          TargetUnavailable,
        ],
      },
    ),
    /**
     * Adds an intent under a goal, by hand.
     *
     * `201`. The body is {@link IntentDraft}; **the server mints the intent id and the
     * operation id**, and the write is the store's existing `addIntent`, so its anchoring
     * rule is enforced there and not restated here. A refusal of that rule comes back as
     * {@link IntentRefused} with the store's sentence, which is meant to be read.
     */
    HttpApiEndpoint.post(
      "createIntent",
      "/targets/:targetId/goals/:goalId/intents",
      {
        params: { targetId: Schema.String, goalId: Schema.String },
        payload: IntentDraft,
        success: IntentView.pipe(HttpApiSchema.status(201)),
        error: [GoalNotFound, IntentRefused, TargetNotFound, TargetUnavailable],
      },
    ),
    /**
     * Rejects a proposed or open intent, as the operator (goal-loop slice 5a): it must not be
     * tested. The reason is required. Refused as {@link IntentRefused} `not_rejectable` for
     * any other status, and as {@link IntentNotFound} when this target has no such intent.
     */
    HttpApiEndpoint.post(
      "rejectIntent",
      "/targets/:targetId/intents/:intentId/reject",
      {
        params: { targetId: Schema.String, intentId: Schema.String },
        payload: IntentRejectDraft,
        success: IntentView,
        error: [
          IntentNotFound,
          IntentRefused,
          TargetNotFound,
          TargetUnavailable,
        ],
      },
    ),
    /**
     * Suggest a worker… (H4f): adds a worker to the end of a proposed, open or claimed
     * intent's chain, recorded in its history as suggested by you. A claimed intent's
     * running attempt is not touched; the new worker runs when the chain reaches it.
     */
    HttpApiEndpoint.post(
      "suggestWorker",
      "/targets/:targetId/intents/:intentId/workers",
      {
        params: { targetId: Schema.String, intentId: Schema.String },
        payload: SuggestWorkerDraft,
        success: IntentView,
        error: [
          IntentNotFound,
          IntentRefused,
          TargetNotFound,
          TargetUnavailable,
        ],
      },
    ),
    /**
     * Resume in another worker… (H4g): starts a new attempt on an open intent from a stopped
     * or uncertain attempt, as the chosen chain worker, with the "Next-worker handoff" brief
     * and read-only access to the earlier attempts. The chain then carries on after it.
     */
    HttpApiEndpoint.post(
      "resumeIntent",
      "/targets/:targetId/intents/:intentId/resume",
      {
        params: { targetId: Schema.String, intentId: Schema.String },
        payload: ResumeIntentDraft,
        success: RunStarted,
        error: [RunRefused, TargetNotFound, TargetUnavailable],
      },
    ),
    /**
     * Approves a proposed intent, as the operator: it becomes `open` and may run (goal-loop
     * slice 4a). Anything not `proposed` is refused `not_abandonable`'s sibling, `invalid`.
     */
    HttpApiEndpoint.post(
      "approveIntent",
      "/targets/:targetId/intents/:intentId/approve",
      {
        params: { targetId: Schema.String, intentId: Schema.String },
        success: IntentView,
        error: [
          IntentNotFound,
          IntentRefused,
          TargetNotFound,
          TargetUnavailable,
        ],
      },
    ),
    /**
     * Reopens an intent, as the operator: a completed, rejected or planner-closed intent
     * becomes `open` again (goal-loop slice 5a). Its history, its attempts and its earlier
     * outcome stay on record.
     */
    HttpApiEndpoint.post(
      "reopenIntent",
      "/targets/:targetId/intents/:intentId/reopen",
      {
        params: { targetId: Schema.String, intentId: Schema.String },
        success: IntentView,
        error: [
          IntentNotFound,
          IntentRefused,
          TargetNotFound,
          TargetUnavailable,
        ],
      },
    ),
    /**
     * Opens one planner round on a goal, and answers without waiting for it.
     *
     * **One optional field, and nothing about where the round runs.** A round's directory
     * and the engagement folder it must not sit inside are facts about this installation's
     * filesystem layout; a browser that could name any of them would be choosing where an
     * agent runs. Even the harness and the model are absent, unlike `startRun`: nothing but
     * the operator has an opinion about where planning happens, and that opinion is server
     * configuration today rather than a per-round pick. The one thing it may carry is a
     * `directive` for the round's main agent ({@link PlanDraft}, ST3c item 12), which goes
     * into its opening exactly as a goal agent's `steer_planner` directive does when no
     * round is live. Any other field is ignored.
     *
     * The prompt is the goal's objective plus the goal briefing, assembled server-side. It
     * answers as soon as the round is durable and prompted, exactly as {@link startRun}
     * does — a round takes minutes, and a request that waited for it would time out.
     *
     * Four refusals and each is a different thing to do about it.
     * {@link GoalBriefingRefused} is the same error the briefing panel already renders,
     * with the same two numbers, because "this goal's brief is over the ceiling" is one
     * fact and the round is refused on it **having started nothing** — no round row, no
     * directory, no session. {@link PlanRefused} is everything else about the round, the
     * goal or the harness. The other two are the target.
     */
    HttpApiEndpoint.post("plan", "/targets/:targetId/goals/:goalId/plan", {
      params: { targetId: Schema.String, goalId: Schema.String },
      // Two payloads, so an empty body is no directive rather than a 400: HttpApi decodes an
      // empty JSON body as `null` only when a payload's encoded form is `null`, and the JSON
      // codec of `Schema.Undefined` is.
      payload: [PlanDraft, Schema.Undefined],
      success: PlanRoundStarted.pipe(HttpApiSchema.status(201)),
      error: [
        PlanRefused,
        GoalBriefingRefused,
        GoalNotFound,
        TargetNotFound,
        TargetUnavailable,
      ],
    }),
    /**
     * The planner rounds of one goal, newest first, each with what it concluded.
     *
     * The **rows**, which is what makes this a different question from {@link rounds}: a
     * row that says `running` is a round nothing settled, and a process that died leaves
     * exactly that. This is where a disposition is read from, and it is the only place a
     * settled round's answer survives a refresh.
     *
     * Wrapped in an object for the reason `goals` is.
     */
    HttpApiEndpoint.get(
      "goalRounds",
      "/targets/:targetId/goals/:goalId/rounds",
      {
        params: { targetId: Schema.String, goalId: Schema.String },
        /**
         * How many of the newest rounds to read (goal port G2, G1 review L4): 50 when
         * absent, at most 1000. The list is polled while a round runs.
         */
        query: { limit: Schema.optional(Schema.FiniteFromString) },
        success: Schema.Struct({
          rounds: Schema.Array(PlanRoundView),
          /** How many rounds the goal has, listed or not (goal port G2). */
          total: Schema.optional(Schema.Int),
          /**
           * A round "Plan automatically" could not start since the goal's last round began
           * (goal port B1): bit's sentence, which names a down or removed instance. The loop
           * tries again on its next check. Absent when there is none.
           */
          loopRefusal: Schema.optional(
            Schema.Struct({
              at: Schema.Number,
              detail: Schema.String,
              trigger: Schema.optional(Schema.String),
            }),
          ),
        }),
        error: [GoalNotFound, TargetNotFound, TargetUnavailable],
      },
    ),
    /**
     * One goal's planner narration, replayed from the harness.
     *
     * **The other half of {@link goalRounds}, and the halves are not interchangeable.**
     * That one answers from our rows: a round's status and what it concluded, which
     * survive anything. This one answers from the harness's own retention: the prose, which
     * this build never persisted (the goal and planner flow's decision 14) and therefore
     * cannot promise. A planner chat shows both, with each round's row as its heading and
     * this as what is under it.
     *
     * `200` in every case, including a goal whose rounds the harness has entirely
     * forgotten, for the reason the `transcript` route is a 200 with `source: "absent"`:
     * "gone" is the ordinary end state of anything old enough, and an error status would
     * make a browser treat the common case as a fault. Each round says for itself which of
     * {@link RoundNarrationSource}'s four answers it got.
     *
     * Read-only and makes no claim to be live: a round in flight narrates onto the
     * `live` stream, where the items carry {@link LiveItem.roundId}. This is what a
     * **refresh** gets, and joining the two is the client's job.
     *
     * **That join is by the client's own arrival order, not by any index on this shape.**
     * There is no index the two channels share: `AgentHarness.messages` carries none at
     * all, so a replayed item's `replay:<n>` id is a position in *this answer* and a
     * render key — see {@link RoundNarration.items}, which says what it is not. The browser instead records
     * the in-process narration publish counter before this request leaves and treats live
     * narration at or below it as already replayed. The residual overlap is accepted and
     * disclosed: the replayed block is labelled a replay rather than claiming completeness.
     *
     * Each round also says what it left out — {@link RoundNarration.omittedBlank} and
     * {@link RoundNarration.promptOmitted} — because an omission a reader cannot count is
     * indistinguishable from a round that said less than it did.
     */
    /**
     * One round's drafts, each with its suggestions and the intent it became, and the intents
     * its main agent promoted or closed (goal-loop slice 4a: Drafts and Promoted, H3/H3b).
     */
    HttpApiEndpoint.get(
      "roundDrafts",
      "/targets/:targetId/goals/:goalId/rounds/:roundId/drafts",
      {
        params: {
          targetId: Schema.String,
          goalId: Schema.String,
          roundId: Schema.String,
        },
        success: Schema.Struct({
          roundId: Schema.String,
          drafts: Schema.Array(RoundDraftView),
          promoted: Schema.Array(IntentView),
        }),
        error: [RoundNotFound, TargetNotFound, TargetUnavailable],
      },
    ),
    /** One stage's exact message, stored when it was sent: the Briefing button (H3). */
    HttpApiEndpoint.get(
      "stageBriefing",
      "/targets/:targetId/goals/:goalId/rounds/:roundId/stages/:stage/briefing",
      {
        params: {
          targetId: Schema.String,
          goalId: Schema.String,
          roundId: Schema.String,
          stage: Schema.NumberFromString,
        },
        success: StageBriefingView,
        error: [RoundNotFound, TargetNotFound, TargetUnavailable],
      },
    ),
    /**
     * One stage's transcript, replayed from its harness session (read-only, H3). `200` in
     * every case: a stage the harness forgot says so, which is a state and not an error.
     */
    HttpApiEndpoint.get(
      "stageNarration",
      "/targets/:targetId/goals/:goalId/rounds/:roundId/stages/:stage/narration",
      {
        params: {
          targetId: Schema.String,
          goalId: Schema.String,
          roundId: Schema.String,
          stage: Schema.NumberFromString,
        },
        success: RoundNarration,
        error: [RoundNotFound, TargetNotFound, TargetUnavailable],
      },
    ),
    /**
     * One goal's conversation, replayed from the harness.
     *
     * The goal agent's prose, replayed from its harness session, and it is the **only** way
     * a reloaded tab sees a word of it: operator messages and agent turns are not stored
     * (the goal and planner flow's decision 15). What is durable is the graph the
     * conversation moved — the rounds it woke, the intents those added, the
     * goal's own ending — and every one of those is on the same page from rows.
     *
     * `200` in every case. A goal nobody has talked to answers `source: "absent"`, and a
     * conversation the harness has deleted answers `source: "forgotten"` with a sentence,
     * because for a goal last opened weeks ago that is the expected answer and not a
     * fault. {@link GoalConversationSource} is the five answers, and three of them are
     * empty for different reasons the view must not flatten.
     *
     * The join with the live tail is {@link goalNarration}'s: the browser records the
     * in-process narration publish counter before this request leaves and drops live
     * narration at or below it. There is no index the two channels share.
     */
    HttpApiEndpoint.get(
      "goalConversation",
      "/targets/:targetId/goals/:goalId/conversation",
      {
        params: { targetId: Schema.String, goalId: Schema.String },
        query: { session: Schema.optional(Schema.String) },
        success: GoalConversationView,
        error: [GoalNotFound, TargetNotFound, TargetUnavailable],
      },
    ),
    /**
     * Says something to one goal's agent, and answers without waiting for the turn.
     *
     * `202`: the message has been given to a live session and the turn is the model's to
     * take. The agent's reply arrives on the {@link live} feed as activity, carrying
     * {@link LiveItem.goalId}; what it *does* arrives there too, as records.
     *
     * **The first message creates the session**, in `targets/<id>/goal/<goalId>/` under a
     * credential with no clock expiry, with the goal toolkit registered on it — and a
     * later message is delivered into that same session, queued behind whatever it is
     * doing rather than cutting it off unless the draft's `urgency` is `preemptive`. {@link GoalTurnAccepted.conversation} says which
     * of the two happened, and `priorUnavailable` is how a first message *after a restart*
     * is told from a first message ever.
     *
     * The payload is the operator's words and nothing else: see {@link GoalMessageDraft}
     * on why no model, harness, session or directory is nameable here.
     */
    HttpApiEndpoint.post(
      "sendGoalMessage",
      "/targets/:targetId/goals/:goalId/conversation",
      {
        params: { targetId: Schema.String, goalId: Schema.String },
        query: { session: Schema.optional(Schema.String) },
        // JSON, or the same JSON under `message` with files beside it (A6 F9).
        payload: [GoalMessageDraft, MessageWithFilesDraft],
        success: GoalTurnAccepted.pipe(HttpApiSchema.status(202)),
        error: [
          GoalConversationRefused,
          MessageUploadRefused,
          GoalNotFound,
          TargetNotFound,
          TargetUnavailable,
        ],
      },
    ),
    /**
     * Stops the turn running in one goal's conversation, and keeps the conversation (A6 F5).
     *
     * {@link stopImporterTurn} for a goal: the harness's turn is interrupted, the session
     * stays open with its credential, and the next message continues it. A goal whose
     * conversation this server does not hold, or holds idle, is a `200` that says so. A
     * goal this target does not hold is a `404`.
     */
    HttpApiEndpoint.post(
      "stopGoalTurn",
      "/targets/:targetId/goals/:goalId/conversation/stop",
      {
        params: { targetId: Schema.String, goalId: Schema.String },
        query: { session: Schema.optional(Schema.String) },
        success: ConversationStopped,
        error: [
          ConversationStopRefused,
          GoalNotFound,
          TargetNotFound,
          TargetUnavailable,
        ],
      },
    ),
    /**
     * Moves one goal's conversation onto another model of its harness, or other options of
     * its model (A6 F4).
     *
     * `switchImporterModel` for a goal, with the same rules: the harness is the one the
     * conversation's row records and is never changed here, a model outside its catalogue
     * is refused, a live session is switched at once, and one this server does not hold has
     * its record changed for the next message to reopen on. A goal nobody has talked to has
     * no harness yet and is refused as `no_session`.
     */
    HttpApiEndpoint.post(
      "switchGoalModel",
      "/targets/:targetId/goals/:goalId/conversation/model",
      {
        params: { targetId: Schema.String, goalId: Schema.String },
        query: { session: Schema.optional(Schema.String) },
        payload: ConversationModelDraft,
        success: ConversationModelSwitched,
        error: [
          ConversationModelRefused,
          GoalNotFound,
          TargetNotFound,
          TargetUnavailable,
        ],
      },
    ),
    /**
     * Answers the question the goal agent is waiting on the operator for (goal-loop slice
     * 4b; A7-Q's dock, in the goal chat): the harness's request gets the answers and the
     * agent carries on. Refused as {@link answerImporterQuestion} is. A goal this target does
     * not hold is a `404`.
     */
    HttpApiEndpoint.post(
      "answerGoalQuestion",
      "/targets/:targetId/goals/:goalId/conversation/questions/:questionId/answer",
      {
        params: {
          targetId: Schema.String,
          goalId: Schema.String,
          questionId: Schema.String,
        },
        query: { session: Schema.optional(Schema.String) },
        payload: QuestionAnswerRequest,
        success: QuestionSettled,
        error: [
          QuestionRefused,
          GoalNotFound,
          TargetNotFound,
          TargetUnavailable,
        ],
      },
    ),
    /** Dismisses the goal agent's question: it is told the operator declined, and carries on. */
    HttpApiEndpoint.post(
      "dismissGoalQuestion",
      "/targets/:targetId/goals/:goalId/conversation/questions/:questionId/dismiss",
      {
        params: {
          targetId: Schema.String,
          goalId: Schema.String,
          questionId: Schema.String,
        },
        query: { session: Schema.optional(Schema.String) },
        success: QuestionSettled,
        error: [
          QuestionRefused,
          GoalNotFound,
          TargetNotFound,
          TargetUnavailable,
        ],
      },
    ),
    /**
     * A goal's goal-agent sessions, newest first (goal-loop slice 6a, A9 H2b): the Chat tab's
     * session picker. Each with its state — needs your attention, running, idle (held or
     * dormant after a restart) or ended — and when it was last active.
     */
    HttpApiEndpoint.get(
      "goalSessions",
      "/targets/:targetId/goals/:goalId/sessions",
      {
        params: { targetId: Schema.String, goalId: Schema.String },
        success: GoalSessionsView,
        error: [GoalNotFound, TargetNotFound, TargetUnavailable],
      },
    ),
    /**
     * New session (A9 H2b): opens a fresh goal-agent session with this first message — on
     * the harness, model and options the draft names (round uata, UAT item 10: the picks
     * staged in a new session's model pill), else on the goal's goal-agent pill. The goal's
     * other sessions are not touched. `202` with the new session's id in
     * {@link GoalTurnAccepted.goalSessionId}. A goal nobody has talked to yet opens its
     * first session this way too, named after the goal as it always is.
     */
    HttpApiEndpoint.post(
      "newGoalSession",
      "/targets/:targetId/goals/:goalId/sessions",
      {
        params: { targetId: Schema.String, goalId: Schema.String },
        payload: [NewGoalSessionDraft, MessageWithFilesDraft],
        success: GoalTurnAccepted.pipe(HttpApiSchema.status(202)),
        error: [
          GoalConversationRefused,
          MessageUploadRefused,
          GoalNotFound,
          TargetNotFound,
          TargetUnavailable,
        ],
      },
    ),
    /**
     * Ends one goal-agent session from the picker (slice 6a): its turn is cut, its harness
     * session ended, its MCP registration taken back and its credential revoked, and the
     * critical actions it had waiting are withdrawn (nothing of them is sent). Its transcript
     * stays the harness's and still replays. The goal's other sessions keep their authority.
     */
    HttpApiEndpoint.post(
      "endGoalSession",
      "/targets/:targetId/goals/:goalId/sessions/:goalSessionId/end",
      {
        params: {
          targetId: Schema.String,
          goalId: Schema.String,
          goalSessionId: Schema.String,
        },
        success: GoalSessionEnded,
        error: [
          GoalSessionRefused,
          GoalNotFound,
          TargetNotFound,
          TargetUnavailable,
        ],
      },
    ),
    /**
     * One goal's planner questions and planner notes, newest first (goal-loop slice 4b, A9
     * H1): what Overview's "Questions from the planner" and "Notes to the planner" draw.
     */
    HttpApiEndpoint.get(
      "plannerChannels",
      "/targets/:targetId/goals/:goalId/planner-channels",
      {
        params: { targetId: Schema.String, goalId: Schema.String },
        success: GoalPlannerChannelsView,
        error: [GoalNotFound, TargetNotFound, TargetUnavailable],
      },
    ),
    /**
     * Answer on a planner question (H1): sends the "Answer the planner's question" brief to
     * the goal agent, which works the answer out with the operator, confirms it in the dock
     * and records it with `answer_planner_question`. Until slice 6 brings several sessions
     * per goal, the brief goes into the goal's current conversation, opening one if none is
     * open. Answers with the turn it started; nothing is recorded as answered here.
     */
    HttpApiEndpoint.post(
      "answerPlannerQuestion",
      "/targets/:targetId/goals/:goalId/planner-questions/:questionId/answer",
      {
        params: {
          targetId: Schema.String,
          goalId: Schema.String,
          questionId: Schema.String,
        },
        success: GoalTurnAccepted.pipe(HttpApiSchema.status(202)),
        error: [
          PlannerQuestionRefused,
          GoalConversationRefused,
          GoalNotFound,
          TargetNotFound,
          TargetUnavailable,
        ],
      },
    ),
    /**
     * Reopen on an answered planner question (H1e): it is open again, its answer kept as an
     * earlier answer. Answers with the goal's channels as they now stand.
     */
    HttpApiEndpoint.post(
      "reopenPlannerQuestion",
      "/targets/:targetId/goals/:goalId/planner-questions/:questionId/reopen",
      {
        params: {
          targetId: Schema.String,
          goalId: Schema.String,
          questionId: Schema.String,
        },
        success: GoalPlannerChannelsView,
        error: [
          PlannerQuestionRefused,
          GoalNotFound,
          TargetNotFound,
          TargetUnavailable,
        ],
      },
    ),
    /**
     * Dismiss on an open planner question (round uata, UAT item 4): one that became moot is
     * withdrawn — no longer open, no longer in Needs you, not listed in a later
     * briefing. Nothing is recorded as its answer. Answers with the goal's channels as they
     * now stand. An ended goal's open question can be dismissed too.
     */
    HttpApiEndpoint.post(
      "dismissPlannerQuestion",
      "/targets/:targetId/goals/:goalId/planner-questions/:questionId/dismiss",
      {
        params: {
          targetId: Schema.String,
          goalId: Schema.String,
          questionId: Schema.String,
        },
        success: GoalPlannerChannelsView,
        error: [
          PlannerQuestionRefused,
          GoalNotFound,
          TargetNotFound,
          TargetUnavailable,
        ],
      },
    ),
    /**
     * Stops one planner round, settling it and withdrawing its authority.
     *
     * The round is in the path under its goal, which is what makes the two refusals
     * different questions. {@link RoundNotFound} is the row: no such round in this goal.
     * {@link PlanRefused} with `unknown_round` is the fiber map: the row is here and *this
     * process is not driving it* — a round that already settled, or one a dead process left
     * behind for the startup sweep. Neither is actionable in the same way, so neither is
     * answered with the other.
     *
     * Answers with the round's own row, re-read after the stop, rather than with a shape of
     * its own — see `plan.ts`'s header. By the time it returns the harness has been asked to
     * interrupt, the row is `interrupted`, the round's credential is revoked and its write
     * fence is superseded. **The prompt is never resubmitted** and there is no resume: work
     * carried on after an interruption is a new round.
     */
    HttpApiEndpoint.post(
      "stopRound",
      "/targets/:targetId/goals/:goalId/rounds/:roundId/stop",
      {
        params: {
          targetId: Schema.String,
          goalId: Schema.String,
          roundId: Schema.String,
        },
        success: PlanRoundView,
        error: [
          PlanRefused,
          RoundNotFound,
          GoalNotFound,
          TargetNotFound,
          TargetUnavailable,
        ],
      },
    ),
    /**
     * **Stop butler** (ST3c, B): ends one round's butler stage and nothing else. The round
     * carries on to its chain as a round whose butler did not finish — its main agent is told
     * so, and the notes wait for the next round's butler. The stage reads `interrupted` with
     * `STAGE_BUTLER_STOPPED` ("stopped" in the stage list). Answers with the round's row,
     * re-read once the stage has ended. `PlanRefused` `butler_not_running`: no butler stage of
     * that round runs in this process — it ended, on its own or by an earlier stop, and the
     * record holds that end once. `PlanRefused` `butler_already_ended`: the stop raced the
     * butler's own end and lost — the end recorded first stands and nothing was stopped
     * (fix 1, RV-N2). Stop round is unchanged.
     */
    HttpApiEndpoint.post(
      "stopButler",
      "/targets/:targetId/goals/:goalId/rounds/:roundId/butler/stop",
      {
        params: {
          targetId: Schema.String,
          goalId: Schema.String,
          roundId: Schema.String,
        },
        success: PlanRoundView,
        error: [
          PlanRefused,
          RoundNotFound,
          GoalNotFound,
          TargetNotFound,
          TargetUnavailable,
        ],
      },
    ),
    /**
     * Every planner round this server is supervising right now, across all targets.
     *
     * The sibling of {@link runs}, for the same reason and with the same shape: it is a
     * fact about the *process*, the supervisor holds one fiber map for the whole server,
     * and a reloaded tab has no other way to find a round it started — the start response
     * is the only other place a round id appears.
     *
     * **Not answerable from {@link goalRounds}.** A round in flight and a row saying
     * `running` are different claims, and the difference is exactly what decides which
     * refusal "Plan next" would get: `goal_busy` when a fiber holds the goal, and
     * `round_conflict` when only a row does. A control that guessed from the rows would
     * tell an operator to wait for a round that nothing is driving.
     */
    HttpApiEndpoint.get("rounds", "/rounds", {
      success: Schema.Array(RunningRound),
    }),
    /**
     * One target's live transcript, as Server-Sent Events.
     *
     * **This is not the `transcript` endpoint above with a stream bolted on, and the two
     * are not interchangeable.** That one answers with the artefact a *settled* attempt
     * left behind — our content-hashed file, or the harness's own copy while it lasts —
     * and it answers once, after the fact. This one is the target's event log being read
     * in store-assigned order behind a cursor, with what the harness is saying right now
     * merged alongside it. One is a document; this is a position in a
     * log plus a live feed. `@bit/contracts`'s `live.ts` is where the two channels and
     * what each promises are written down.
     *
     * **Per target, not per attempt.** The cursor belongs to a target's event log — §8:
     * "cursors belong to a particular target event log, not a global sequence across
     * independent target files" — and an attempt's own events are a subset of that log, so
     * a per-attempt stream would be a filter over this one with a cursor that could not be
     * resumed. A client that wants one attempt filters on {@link LiveItem.attemptId}.
     *
     * `cursor` is optional and its absence is **not** "from now": absent means the server
     * picks a start far enough back to fill a screen and says in the opening frame how
     * much it skipped. A client that has a cursor passes it and is answered from exactly
     * there. A negative or fractional value is clamped rather than refused — it can only
     * ask for *more* history than exists, which reads from the beginning.
     *
     * `partials=1` asks for the partial items of a block still being written
     * ({@link LiveItem.streaming}); without it none are sent, which is what keeps a tab one
     * deploy behind — which would show each as a reply of its own — seeing exactly what it
     * always did. `live.ts` says how a client applies them.
     *
     * The refusals are the same three the rest of this target's routes give, from the same
     * check, because watching a target is reading it: a stream that opened against a
     * target the rail says is unavailable would be the one place those two disagree.
     */
    HttpApiEndpoint.get("live", "/targets/:targetId/live", {
      params: { targetId: Schema.String },
      query: {
        cursor: Schema.optional(Schema.FiniteFromString),
        partials: Schema.optional(Schema.Literal("1")),
      },
      success: HttpApiSchema.StreamSse({ data: LiveFrame }),
      error: [TargetNotFound, TargetUnavailable],
    }),
  )
  .middleware(SessionGuard) {}

/**
 * The browser-facing API, under the one served version prefix.
 *
 * `prefix` is applied to the whole API rather than written into each path so
 * {@link API_PREFIX} stays the single answer to "where do our endpoints live", shared
 * with the three hand-registered routes through `apiPath`.
 */
export class BitApi extends HttpApi.make("bit")
  .add(SessionApiGroup, FleetApiGroup)
  .prefix(API_PREFIX) {}
