/**
 * The server's implementation of {@link BitApi}, as routes for the one listener.
 *
 * The declaration lives in `@bit/contracts`; this file is the other half of it. Nothing
 * here chooses a path, a status code or a JSON shape — all of those come from the
 * contract, which is why the web client cannot be out of step with this file without a
 * compile error somewhere.
 *
 * **It is merged onto the existing router, not given a listener of its own.** The result
 * of {@link browserApiRoutes} needs only `HttpRouter.HttpRouter`, so
 * `ControlPlaneEndpoint` can merge it beside the three hand-registered routes. One port,
 * one origin, one shutdown path — and the three existing routes keep their own admission
 * postures untouched, because this API's guard is attached to this API's endpoints by the
 * contract rather than to the router.
 *
 * **Where a target's own database is opened, and where it is not.** The target rail is
 * answerable from `control.sqlite` plus a `stat`, and still is: `GET /targets` opens no
 * target file, because a list of N targets would otherwise open N databases to draw one
 * screen. `GET /targets/:targetId` is the one route that opens one, and it does it
 * through `persistence/targetStores.ts` — a reference-counted resolver keyed by target id,
 * borrowed for the length of the request. `ObservationStore` is deliberately **not** in
 * this file's context: the only way to reach a target's store here is to pass a target id
 * to that resolver, so "which target is this handler reading?" is answered by the type
 * rather than by care.
 *
 * **No CORS, deliberately.** The browser reaches these routes same-origin: in
 * development through the Vite dev server's `/api` proxy, and in a packaged deployment
 * from a server that also serves the built app. The alternative — `HttpRouter.cors` — is
 * `{ global: true }` and would apply to `/api/v1/mcp` as well, changing what a route
 * with a deliberately chosen posture will answer to a cross-origin caller. A browser pointed at a different origin therefore fails as
 * unreachable, which is visible and honest, rather than being quietly permitted.
 */
import { Triage, noTriage, type TriageUnavailable } from "../run/triageApi";
import { ReportReview, noReportReview } from "../run/reportReviewApi";
import type { StoredTriage, TriageRefused } from "../persistence/triageStore";
import { triageRunView, triageView } from "./triageViews";
import { eventRowView } from "./eventLogViews";
import {
  SettingsConflict,
  SettingsGoalMissing,
  type StoredGoalDefaults,
  type StoredGoalSettings,
} from "../persistence/goalSettingsStore";
import {
  AttemptNotFound,
  AuthBodyLimit,
  BitApi,
  dimensionsOf,
  GoalBriefingRefused,
  GoalNotFound,
  GoalMessageDraft,
  NewGoalSessionDraft,
  PlannerQuestionRefused,
  YoloRefused,
  type GoalPlannerChannelsView,
  GoalRefused,
  GoalSettingsConflict,
  GoalSettingsInvalid,
  builtInGoalSettings,
  targetConcurrentProblem,
  type GoalDefaultsView,
  type GoalSettingsView,
  ImporterConversationDraft,
  ImporterConversationRefused,
  ImporterMessageDraft,
  ImporterModelUnavailable,
  IntentNotFound,
  IntentRefused,
  type LiveItem,
  MESSAGE_FIELD,
  MessageUploadRefused,
  UploadedFileRefused,
  RoundNotFound,
  type PlanRefused,
  RunRefused,
  ScopeImportNotFound,
  ScopeRefused,
  SessionActor,
  SessionGuard,
  TargetNotFound,
  TargetRefused,
  ConnectionWithdrawRefused,
  PermissionRefused,
  SurfaceChangeRefused,
  SurfacePathUnknown,
  TargetUnavailable,
  Unauthenticated,
  type AgentSessionActivity,
  type AssetScopeLabel,
  type AssetView,
  type AttemptNarration,
  type GoalBriefingView,
  type GoalObservationView,
  type GoalView,
  goalIsOpen,
  liveFindingCount,
  goalSettingsCheck,
  goalSettingsProblems,
  normalizedGoalSettings,
  type GoalSettings,
  type SettingsCatalogue,
  type SettingsCheckScope,
  type HarnessInstanceView,
  type HostScopeLabel,
  type IntentView,
  type PlanRoundView,
  type RoundNoteView,
  type ScopeEntry,
  type ScopeImportView,
  type ScopeState,
  type ScopeView,
  type TargetCounts,
  FactMoveRefused,
  FactNotFound,
  FindingNotFound,
  FindingProofRefused,
  type FindingDetailView,
  FindingWithdrawRefused,
  WITHDRAW_REASON_MAX_CHARS,
  ConstraintMoveRefused,
  ConstraintNotFound,
  ConstraintReasonRequired,
  type ConstraintsView,
  TriageActionRefused,
  TriageNotFound,
  ObservationNotFound,
  DEFAULT_EVENT_PAGE_SIZE,
  DEFAULT_OBSERVATION_PAGE_SIZE,
  parseEventGroups,
  TriageRunNotFound,
  ReportRunNotFound,
  type TriageSessionView,
  type ReportSessionView,
  type FactsView,
  GoalLinkRefused,
  type GoalReadsView,
  type TargetSummary,
  goalGlance,
  SPECIFIC_REASON_REFUSAL,
  isSpecificReason,
  type ErrorReportingConfig,
  stageWords,
} from "@bit/contracts";
import {
  Context,
  Effect,
  Fiber,
  Layer,
  Redacted,
  Schema,
  Stream,
  type Duration,
  Option,
} from "effect";
import {
  HttpEffect,
  HttpServer,
  HttpServerRequest,
  HttpServerResponse,
  type Multipart,
} from "effect/http";
import { HttpApiBuilder } from "effect/http-api";

import {
  checkedDirectory,
  directoryExists,
  fileExists,
  lastWrittenAt,
  listFolder,
} from "./folders";
import { BrowserSessions } from "./browserSessions";
import { errorTunnelRoutes } from "./errorTunnel";
import { capacityWaits, intentPlaces, intentViewsOf } from "./intentViews";
import { needsYouCountOf, needsYouViewOf } from "./needsYouViews";
import {
  pageAgentSessions,
  unionAgentSessions,
  STAGE_SESSIONS_LISTED,
  CHECK_SESSIONS_LISTED,
  WORKER_SESSIONS_LISTED,
} from "./agentSessions";
import {
  DEFAULT_GOAL_BRIEFING_MAX_CHARS,
  buildGoalBriefing,
} from "../briefing/goalBriefing";
import {
  FleetStore,
  HUNT_FILE,
  isTargetId,
  type TargetRow,
} from "../persistence/fleet";
import * as identifier from "../persistence/identifier";
import {
  ObservationStore,
  operatorScope,
  type MutationError,
  type AssetObservations,
  type StoredAssetWithProvenance,
  type StoredGoal,
  type StoredRound,
  type StoredSteer,
} from "../persistence/store";
import { parkedStopRefusal } from "../persistence/parked";
import { sentBackCounts } from "../persistence/reportStore";
import { TargetStores, withTargetStore } from "../persistence/targetStores";
import { proofsOnDisk, readProofFile } from "./findingProofs";
import { observationConnections, surfaceContexts } from "./surfaceContextViews";
import { surfaceNodeRecords } from "./surfaceGraphViews";
import type { SurfaceRefused } from "../persistence/surfaceStore";
import type { FactChange, FactWriteRefused } from "../persistence/factStore";
import type { GoalLinkWriteRefused } from "../persistence/goalReadsStore";
import type {
  ConstraintChange,
  ConstraintWriteRefused,
} from "../persistence/constraintStore";
import type { StoredStage } from "../persistence/chainStore";
import {
  answerQuestionMessage,
  renderScopeBlock,
  type ServicesForPrompt,
  renderWhatChanged,
} from "@bit/prompts";
import { isWithin } from "../harness/roleDirectory";
import {
  askHarnessModels,
  HarnessResolver,
  isReady,
} from "../harness/resolver";
import {
  DEFAULT_AGENT_ID,
  agentById,
  unknownAgentDetail,
} from "../agent/registry";
import {
  agentDefinitionsFor,
  briefText,
  workerChoiceProblem,
  importerAgentsFor,
} from "../agent/promptTexts";
import {
  agentDeletePlan,
  agentDetail,
  agentFolderView,
  deleteAgent,
  initialiseAgents,
  refreshAgents,
  setAgentFolder,
} from "../agent/agentSets";
import {
  briefDeletePlan,
  briefDetail,
  briefFolderView,
  deleteBrief,
  refreshBriefs,
} from "../agent/briefSets";
import { skillFolderView } from "../agent/skillSets";
import { chooseImporterModel } from "../import/importerModel";
import { importSessionAgent } from "../import/importerHistory";
import { importerSessionTitles } from "../import/importerTitle";
import { ScopeImporter } from "../import/scopeImporter";
import { GoalConversations } from "../plan/goalConversation";
import { GoalCriticalActions } from "../plan/criticalActions";
import { GoalWindDowns } from "../plan/goalWindDown";
import { goalAgentStopAction } from "../plan/criticalQuestion";
import { isCriticalActionId } from "../plan/criticalQuestion";
import { YoloMode } from "../plan/yoloMode";
import { isYoloRequestId } from "../plan/yoloQuestion";
import { YoloRequests } from "../plan/yoloRequests";
import { decisionView } from "./yoloViews";
import { PlanSupervisor, whatChangedOf } from "../plan/planSupervisor";
import { LoopSignals, announce } from "../run/steering";
import { roundNarration } from "../plan/roundNarration";
import { liveTranscript, projectEvent } from "../run/liveTranscript";
import { RunNarrations, type NarrationSubject } from "../run/narration";
import { activityKey } from "../run/sessionActivity";
import { waitingWords } from "../harness/questions";
import { RunSupervisor } from "../run/supervisor";
import {
  attemptNarration,
  forceStoppedRun,
  serverStoppedRun,
} from "../run/attemptNarration";
import { sessionSiblings } from "../run/sessionSlices";
import {
  DEFAULT_UPLOAD_LIMITS,
  readStoredUpload,
  readUploadParts,
  type ReadUpload,
  type UploadLimits,
} from "../upload/uploads";

/** What the browser API needs to know about this installation. */
export interface BrowserApiConfig {
  /**
   * The one directory the folder picker may look inside, already `realpath`'d.
   *
   * Configuration, not a request parameter: a browser can narrow its view of the
   * filesystem but never widen it.
   */
  readonly workspaceRoot: string;
  /**
   * How long a live connection may go without sending a frame. Defaults to
   * `LIVE_HEARTBEAT`.
   *
   * **For tests, and the reason is worth stating so nobody mistakes it for a knob.** The
   * claim that needs checking is that an *idle* connection stays open past the listener's
   * own idle timeout because the heartbeat keeps it warm — the thing that was broken, and
   * broken in a way only a real socket shows. Against the real twenty-second heartbeat and
   * the real sixty-second timeout that is a minute-long test, so both are shortened
   * together and the mechanism is exercised at the same ratio. Nothing in the server passes
   * this.
   */
  readonly liveHeartbeat?: Duration.Input | undefined;
  /** How long a caught-up reader waits before reading again. Defaults to `LIVE_SWEEP`. */
  readonly liveSweep?: Duration.Input | undefined;
  /**
   * How long a read waits for one harness's list of models before it goes on without it.
   * Defaults to `HARNESS_ANSWER_WAIT`. For tests, as {@link liveHeartbeat} is.
   */
  readonly harnessAnswerWait?: Duration.Input | undefined;
  /**
   * The ceiling on a rendered goal briefing, in characters. Defaults to
   * {@link DEFAULT_GOAL_BRIEFING_MAX_CHARS}.
   *
   * Real configuration, unlike the two above: `main.ts` reads
   * `GOAL_BRIEFING_MAX_CHARS` and passes it, and the number is reported back on every
   * briefing so an operator can see what is in force. A goal whose briefing exceeds it is
   * refused naming both figures, never shortened.
   */
  readonly goalBriefingMaxChars?: number | undefined;
  /**
   * The per-file ceiling on an attachment, in bytes. Defaults to 50 MiB
   * (`upload/uploads.ts`'s `DEFAULT_UPLOAD_MAX_BYTES`), for every message's files.
   *
   * Real configuration, like {@link goalBriefingMaxChars}: `main.ts` reads
   * `UPLOAD_MAX_BYTES` and passes it, and the refusal above it names this number so an
   * operator can see what is in force and decide whether to raise it. **Enforced on this
   * side and nowhere else**: the browser is never told the figure, which is why there is no
   * second copy of it to keep in step and why a hand-made request is refused by exactly the
   * same check the composer's upload is.
   */
  readonly uploadMaxBytes?: number | undefined;
  /**
   * How many files one message may carry. Defaults to 100 (`DEFAULT_UPLOAD_MAX_FILES`).
   */
  readonly uploadMaxFiles?: number | undefined;
  /** The per-image ceiling, in bytes. Defaults to 10 MiB; never above {@link uploadMaxBytes}. */
  readonly uploadMaxImageBytes?: number | undefined;
  /** The ceiling on one request's files together, in bytes. Defaults to 100 MiB. */
  readonly uploadMaxTotalBytes?: number | undefined;
  /**
   * What the web app reports its errors with (release design §6), or `undefined` when
   * `BIT_ERROR_DSN` is unset: `GET /api/v1/error-reporting` then answers `null` and the
   * browser starts no SDK.
   */
  readonly errorReporting?: ErrorReportingConfig | undefined;
}

/** The upload caps in force, each the configured figure or its default (`upload/uploads.ts`). */
const uploadLimitsOf = (config: BrowserApiConfig): UploadLimits => ({
  maxImageBytes:
    config.uploadMaxImageBytes ?? DEFAULT_UPLOAD_LIMITS.maxImageBytes,
  maxFileBytes: config.uploadMaxBytes ?? DEFAULT_UPLOAD_LIMITS.maxFileBytes,
  maxFiles: config.uploadMaxFiles ?? DEFAULT_UPLOAD_LIMITS.maxFiles,
  maxTotalBytes:
    config.uploadMaxTotalBytes ?? DEFAULT_UPLOAD_LIMITS.maxTotalBytes,
});

/**
 * A message endpoint's payload as the draft and its files (A6 F9).
 *
 * A JSON body is the draft, with no files, exactly as before. A multipart body is read
 * here, under every cap, and its `message` field decoded with **the same schema** the JSON
 * body is — so a message with files is checked exactly as one without them, and nothing
 * about the files can widen what the draft may say.
 *
 * V2(chat): uploads are one request with no lifecycle — no signed upload URLs, no pending
 * state or sweep of abandoned files (they live as long as the session's directory), the
 * browser's MIME type trusted after the allow-list, no image compression, HEIC/HEIF
 * refused. Proper V2: T3's two-step upload (signed, size-pinned URL; claim on send;
 * pending sweep), byte sniffing, compression to fit the limit, HEIC conversion if wanted.
 * And uploads are read whole into memory (bounded by UPLOAD_MAX_TOTAL_BYTES); proper
 * V2 streams each part to disk as it arrives.
 */
export const messageWithFiles = <A, I>(
  payload: A | Stream.Stream<Multipart.Part, Multipart.MultipartError>,
  draft: Schema.Codec<A, I>,
  limits: UploadLimits,
): Effect.Effect<
  { readonly draft: A; readonly uploads: readonly ReadUpload[] },
  MessageUploadRefused
> =>
  Stream.isStream(payload)
    ? Effect.gen(function* () {
        const read = yield* readUploadParts(payload, limits, [MESSAGE_FIELD]);
        const field = read.fields.get(MESSAGE_FIELD);
        if (field === undefined) {
          return yield* new MessageUploadRefused({
            reason: "no_message",
            detail: `that request carries files but no '${MESSAGE_FIELD}' field, so there was no message to send them with and nothing was stored. A message with files is the message's JSON under '${MESSAGE_FIELD}' and each file under 'files'.`,
          });
        }
        const decoded = yield* Schema.decodeUnknownEffect(
          Schema.fromJsonString(draft),
        )(field).pipe(
          Effect.mapError(
            (issue) =>
              new MessageUploadRefused({
                reason: "no_message",
                detail: `that request's '${MESSAGE_FIELD}' field is not a message this endpoint takes (${issue.message}), so nothing was stored or sent.`,
              }),
          ),
        );
        return { draft: decoded, uploads: read.files };
      })
    : Effect.succeed({ draft: payload, uploads: [] });

/**
 * The configuration the handlers read, as a service.
 *
 * A service rather than a closure argument so the handler groups can be declared at
 * module scope — which is where `HttpApiBuilder.group` wants them, so the route table is
 * built once — while the root they enforce is still supplied per installation, and
 * substitutable in a test without rebuilding the group.
 */
export class BrowserApiSettings extends Context.Service<
  BrowserApiSettings,
  BrowserApiConfig
>()("bit/http/BrowserApiSettings") {}

/* ── The guard ───────────────────────────────────────────────────────────────── */

/**
 * Resolves the bearer against the browser session registry.
 *
 * `HttpApiSecurity.bearer` hands an empty redacted string when the header is absent
 * rather than failing first (`HttpApiBuilder.securityDecode`), which is what lets
 * `missing` be reported as itself instead of as an unknown token. All three reasons are
 * `401`; they differ only in what the Connect screen says, and that difference is the
 * whole reason the error is typed.
 *
 * The resolved session is provided as {@link SessionActor} so a handler reads its
 * identity from the context rather than from a header it would have to trust.
 */
/**
 * The routes whose bodies carry a message's files (A6 F9): an importer conversation's first
 * message, a later one, and a goal's. Matched on the request's own path, at its end, so the
 * API prefix the router is mounted under does not matter.
 */
const UPLOAD_ROUTE =
  /\/targets\/[^/]+\/(?:importer-sessions(?:\/[^/]+\/messages)?|goals\/[^/]+\/conversation)$/;

/**
 * The most of an unauthenticated body the guard reads before its `401`: every file the caps
 * allow together, and room beside them for the `message` field (32,000 characters, JSON
 * escaped) and each part's headers. A body past it is a composer's message no server could
 * take anyway.
 */
export const guardDrainBytes = (limits: UploadLimits): number =>
  limits.maxTotalBytes + 1024 * 1024 + limits.maxFiles * 4 * 1024;

/**
 * How much of a refused request's body the guard reads first, in bytes: `0` for anything
 * but a multipart `POST` to an upload route ({@link UPLOAD_ROUTE}), or one that says it is
 * longer than {@link guardDrainBytes}.
 */
export const guardDrainBudget = (
  request: {
    readonly method: string;
    readonly originalUrl: string;
    readonly headers: Readonly<Record<string, string | undefined>>;
  },
  limits: UploadLimits,
): number => {
  if (request.method !== "POST") return 0;
  const type = request.headers["content-type"] ?? "";
  if (!type.toLowerCase().startsWith("multipart/form-data")) return 0;
  let path: string;
  try {
    path = new URL(request.originalUrl, "http://bit.invalid").pathname;
  } catch {
    return 0;
  }
  if (!UPLOAD_ROUTE.test(path)) return 0;
  const cap = guardDrainBytes(limits);
  const declared = Number(request.headers["content-length"] ?? Number.NaN);
  return Number.isFinite(declared) && declared > cap ? 0 : cap;
};

/**
 * A refusal of the guard's, answered once an upload's body has been read to its end (U13
 * review 1), and only an upload's (review 2).
 *
 * The handler's own upload refusals already read the rest of the body before answering
 * (`upload/uploads.ts`'s `readUploadParts`), because a server that answers while a body is
 * still arriving closes a socket with unread data in it, which resets the connection — and
 * the reset makes the peer's kernel throw away the answer it had received. The browser
 * straight to Bun copes; Vite's dev proxy, the way the operator's browser reaches this
 * server, loses the `401` and answers `502`, so a signed-out tab sending a file read "no
 * server answered" instead of signing out (measured: a 1 MiB file, 2 of 3 tries). A proxy
 * cannot pass through an answer it never got, so the fix is here: read first, then refuse.
 *
 * **Only where a composer's files go, and only as far as the caps** ({@link
 * guardDrainBudget}): round 1 read any multipart body on any guarded route up to the
 * listener's ceiling, so anyone without a session could make the server read ~128 MiB per
 * request to any route. Now a multipart `POST` to one of the three message routes is read
 * up to what the upload caps allow; a body that says it is longer, or turns out longer, is
 * refused at once as before, and through Vite that is a `502` — a body no message could be.
 * Nothing read is kept. A stream that fails (the client went away) only ends the reading.
 */
const refuseUnauthenticated = (
  reason: Unauthenticated["reason"],
  limits: UploadLimits,
): Effect.Effect<never, Unauthenticated, HttpServerRequest.HttpServerRequest> =>
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const budget = guardDrainBudget(request, limits);
    if (budget > 0) {
      let read = 0;
      yield* request.stream.pipe(
        Stream.takeWhile((chunk) => {
          read += chunk.length;
          return read <= budget;
        }),
        Stream.runDrain,
        Effect.ignore,
      );
    }
    return yield* new Unauthenticated({ reason });
  });

export const sessionGuardLayer: Layer.Layer<
  SessionGuard,
  never,
  BrowserSessions | BrowserApiSettings
> = Layer.effect(
  SessionGuard,
  Effect.gen(function* () {
    const sessions = yield* BrowserSessions;
    const limits = uploadLimitsOf(yield* BrowserApiSettings);
    return SessionGuard.of({
      bearer: Effect.fnUntraced(function* (httpEffect, { credential }) {
        const token = Redacted.value(credential);
        if (token.length === 0) {
          return yield* refuseUnauthenticated("missing", limits);
        }
        const lookup = yield* sessions.resolve(token);
        if (lookup._tag === "Expired") {
          return yield* refuseUnauthenticated("expired", limits);
        }
        if (lookup._tag === "Unknown") {
          return yield* refuseUnauthenticated("unknown", limits);
        }
        return yield* Effect.provideService(
          httpEffect,
          SessionActor,
          lookup.session,
        );
      }),
    });
  }),
);

/**
 * The largest body a `/session` route takes: 0.5 MiB (round "lan"). A sign-in is a few
 * dozen bytes; the probe and sign-out carry none.
 */
export const AUTH_BODY_LIMIT_BYTES = 512 * 1024;

/**
 * {@link AuthBodyLimit}, decided on the request's headers before anything reads the body.
 *
 * - A `Content-Length` over {@link AUTH_BODY_LIMIT_BYTES}, or one that is not a number, is
 *   `413`; at or under it the endpoint runs as usual.
 * - A body without a `Content-Length` (`Transfer-Encoding: chunked`) is `411`, whatever its
 *   size: its length is only known by reading it, and no browser sends a sign-in that way.
 * - No body at all (no `Content-Length`, no `Transfer-Encoding`) runs the endpoint.
 *
 * The refusal says `Connection: close`, as `HttpApiBuilder`'s own `413` does: the unread body
 * is still on the socket.
 */
export const authBodyLimitLayer: Layer.Layer<AuthBodyLimit> = Layer.succeed(
  AuthBodyLimit,
  (httpEffect) =>
    Effect.flatMap(HttpServerRequest.HttpServerRequest, (request) => {
      const declared = request.headers["content-length"];
      if (declared === undefined) {
        return request.headers["transfer-encoding"] === undefined
          ? httpEffect
          : Effect.succeed(
              HttpServerResponse.empty({
                status: 411,
                headers: { connection: "close" },
              }),
            );
      }
      return Number(declared) <= AUTH_BODY_LIMIT_BYTES
        ? httpEffect
        : Effect.succeed(
            HttpServerResponse.empty({
              status: 413,
              headers: { connection: "close" },
            }),
          );
    }),
);

/* ── Describing a target ─────────────────────────────────────────────────────── */

/**
 * Turns one registry row into a rail row, with real availability.
 *
 * The registry service is a parameter rather than something this reads out of the
 * context, and that is not style: a requirement yielded inside an `HttpApi` handler
 * becomes a *per-request* requirement of the route, which the web handler would then
 * demand a context for on every call. Captured once when the handler group is built, it
 * is a layer requirement and stays one.
 *
 * Availability is two independent questions and this answers both, because the UI has
 * one dimmed state and needs to say which one fired:
 *
 * - **The filesystem.** Is `targets/<id>/` there, is `hunt.sqlite` inside it, and — when
 *   the operator recorded one — is the engagement's own folder still there? A target
 *   whose directory was deleted stays listed and dimmed. It is never dropped: the
 *   registry row is the last remaining record that the engagement happened, and a list
 *   that silently shrinks is how an operator loses track of what they tested.
 * - **The schema.** Did the last sweep migrate that file? `never_migrated` is separate
 *   from `schema_unavailable` because they need different answers: one has not been
 *   looked at, the other was looked at and refused.
 *
 * The filesystem is checked first. A missing folder explains a missing schema, so
 * reporting the schema state of a directory that is not there would be misleading.
 *
 * `lastActivityAt` is the newest mtime of the target's database or its directory. That is
 * the honest meaning of "last activity" without opening the file: when something last
 * wrote to this target. It falls back to `createdAt` so the column is never blank.
 */
export const describeTarget = Effect.fnUntraced(function* (
  fleet: FleetStore["Service"],
  row: TargetRow,
) {
  const dataDirectory = fleet.paths.targetDirectory(row.targetId);
  const huntFile = `${dataDirectory}/${HUNT_FILE}`;
  const state = yield* fleet.schemaState(row.targetId);

  const folderPresent = directoryExists(dataDirectory);
  const databasePresent = fileExists(huntFile);
  const workspacePresent =
    row.workspacePath === undefined ? true : directoryExists(row.workspacePath);

  const lastActivityAt = Math.max(
    row.createdAt,
    lastWrittenAt(huntFile) ?? 0,
    lastWrittenAt(dataDirectory) ?? 0,
  );

  const base = {
    id: row.targetId,
    name: row.name,
    scopeNote: row.scopeNote,
    workspacePath: row.workspacePath ?? null,
    dataDirectory,
    createdAt: row.createdAt,
    archivedAt: row.archivedAt ?? null,
    lastActivityAt,
    appliedThrough: state?.appliedThrough ?? null,
  };

  if (!folderPresent) {
    return {
      ...base,
      available: false,
      unavailableReason: "folder_missing",
      detail: `${dataDirectory} is not on disk. bit created nothing in its place and nothing has been deleted from the registry; this target becomes readable again once the folder is back and bit is restarted.`,
    } satisfies TargetSummary;
  }
  if (!databasePresent) {
    return {
      ...base,
      available: false,
      unavailableReason: "database_missing",
      detail: `${huntFile} is not there. The target's folder exists but holds no database.`,
    } satisfies TargetSummary;
  }
  if (!workspacePresent) {
    return {
      ...base,
      available: false,
      unavailableReason: "workspace_missing",
      detail: `${row.workspacePath ?? ""} is not on disk. What this target recorded is intact; the folder it was about is gone.`,
    } satisfies TargetSummary;
  }
  if (state === undefined) {
    return {
      ...base,
      available: false,
      unavailableReason: "never_migrated",
      detail:
        "no fleet sweep has looked at this target in this installation; restart the server to sweep it",
    } satisfies TargetSummary;
  }
  if (state.state !== "ready") {
    return {
      ...base,
      available: false,
      unavailableReason: "schema_unavailable",
      detail: state.detail,
    } satisfies TargetSummary;
  }
  return {
    ...base,
    available: true,
    unavailableReason: null,
    detail: state.detail,
  } satisfies TargetSummary;
});

/**
 * The registry row for a target that can be opened, or the refusal that says why not.
 *
 * Extracted because two routes now have to agree about it — `GET /targets/:id` and
 * `POST /targets/:id/runs` — and "reading a target is refused for these reasons but
 * writing to it is refused for those" is a divergence nobody would notice until an
 * operator hit it. The order is the one recorded on the `target` handler: the id before
 * any path is built, the registry before the filesystem, and {@link describeTarget}'s own
 * answer before anything is opened.
 */
/**
 * The goal this target holds under that id, or {@link GoalNotFound}.
 *
 * Extracted for the two conversation routes, which both need exactly this check and nothing
 * else from the store. Every other goal route reads something *with* the goal and does the
 * ownership check inside that read; these two read nothing from the target's own database —
 * the conversation lives in a harness and in this process's memory — so without this they
 * would answer `200` for a goal id that belongs to another target.
 *
 * `orDie` for the store itself, like every other goal route here: a target the rail said
 * was openable whose database then will not answer is not a condition a browser can act on.
 */
const ownedGoal = Effect.fnUntraced(function* (
  stores: TargetStores["Service"],
  targetId: string,
  goalId: string,
) {
  const goal = yield* withTargetStore(stores, targetId, (store) =>
    store.loadGoal(goalId),
  ).pipe(Effect.orDie);
  if (goal === undefined || goal.targetId !== targetId) {
    return yield* new GoalNotFound({
      targetId,
      goalId,
      detail: `no goal '${goalId}' is recorded in this target`,
    });
  }
  return goal;
});

/**
 * The most of one attempt's own records the attempt narration route sends (bug-forge C1
 * fix 2, M1): the newest, the rest counted in `recordsOmitted`. An attempt writes a handful —
 * its start, what it recorded, its end — so this is a bound on a runaway worker, not a page.
 */
export const ATTEMPT_RECORDS_SENT = 1000;

/**
 * An attempt's records as the narration route sends them: projected as the live feed
 * projects them, kept only where that projection says the item is about this attempt (the
 * one rule both channels share), and the ones the cap left out counted — never dropped
 * silently (bug-forge C1 fix 2, M1; tested on its own in C2, review 3 L-a).
 */
export const attemptRecordsOf = (
  recorded: {
    readonly events: ReadonlyArray<Parameters<typeof projectEvent>[0]>;
    readonly total: number;
  },
  attemptId: string,
): {
  readonly records: ReadonlyArray<LiveItem>;
  readonly recordsOmitted: number;
} => ({
  records: recorded.events
    .map(projectEvent)
    .filter((item) => item.attemptId === attemptId),
  recordsOmitted: Math.max(0, recorded.total - recorded.events.length),
});

/**
 * One fact write, then the Facts page as it stands (findings loop F2), told to the workers
 * running where it reaches once it committed (surface tree ST4), as a constraint's is
 * ({@link constraintsAfter}). A fact that is not on the page is `404`; one in the wrong state
 * for the move, or a node path that names no node, is `409`; neither changed anything. Any
 * other failure is a defect.
 */
const factsAfter = <E extends { readonly _tag: string }>(
  stores: TargetStores["Service"],
  tell: (targetId: string, change: FactChange) => Effect.Effect<number>,
  targetId: string,
  write: (store: ObservationStore["Service"]) => Effect.Effect<unknown, E>,
): Effect.Effect<FactsView, FactNotFound | FactMoveRefused> =>
  withTargetStore(stores, targetId, (store) => write(store)).pipe(
    Effect.tap((written) =>
      typeof written === "object" && written !== null && "notices" in written
        ? tell(targetId, written as FactChange)
        : Effect.void,
    ),
    Effect.andThen(
      withTargetStore(stores, targetId, (store) =>
        store.factsForTarget(targetId),
      ),
    ),
    Effect.catch((error) => {
      const refused = error as unknown as FactWriteRefused;
      if (error._tag !== "FactWriteRefused") return Effect.die(error);
      return Effect.fail(
        refused.reason === "unknown"
          ? new FactNotFound({ factId: refused.factId, detail: refused.detail })
          : new FactMoveRefused({
              factId: refused.factId,
              detail: refused.detail,
              ...(refused.nearest === undefined
                ? {}
                : { nearest: refused.nearest }),
            }),
      );
    }),
  );

/**
 * One goal-link write, then that goal's Reads from as it stands (surface tree ST4). Nothing
 * is told: reads are pull-only, so a link takes effect at the next read. A goal that is not
 * this target's is `404`; a link that cannot be made or removed is `409`; neither changed
 * anything. Any other failure is a defect.
 */
const goalReadsAfter = <E extends { readonly _tag: string }>(
  stores: TargetStores["Service"],
  targetId: string,
  goalId: string,
  write: (store: ObservationStore["Service"]) => Effect.Effect<unknown, E>,
): Effect.Effect<GoalReadsView, GoalNotFound | GoalLinkRefused> =>
  withTargetStore(stores, targetId, (store) =>
    Effect.andThen(write(store), store.goalReads(targetId, goalId)),
  ).pipe(
    Effect.catch((error) => {
      const refused = error as unknown as GoalLinkWriteRefused;
      if (error._tag !== "GoalLinkWriteRefused") return Effect.die(error);
      return Effect.fail(
        refused.reason === "unknown_goal"
          ? new GoalNotFound({
              targetId,
              goalId: refused.goalId,
              detail: refused.detail,
            })
          : new GoalLinkRefused({
              reason: refused.reason,
              detail: refused.detail,
            }),
      );
    }),
    Effect.filterOrFail(
      <V>(view: V | undefined): view is V => view !== undefined,
      () =>
        new GoalNotFound({
          targetId,
          goalId,
          detail: `no goal '${goalId}' is recorded in this target`,
        }),
    ),
  );

/**
 * One constraint write, then the Constraints view as it stands (surface tree ST3b-2).
 *
 * **The order is the point.** The write commits first; only then are the workers running
 * where the rule reaches, or reached, told (`tell`: the run supervisor's steer) — a notice
 * sent from inside the transaction could name a rule that then rolled back. Telling is best
 * effort and never fails the request: a worker that misses the steer is told the same
 * change after its next compaction, at its next reopen, and by the next round's butler.
 *
 * A constraint that is not on the page is `404`; a move it cannot take — the wrong state,
 * a node path that names no node (with the nearest that exist) — is `409`; neither changed
 * anything. Any other failure is a defect.
 */
const constraintsAfter = <E extends { readonly _tag: string }>(
  stores: TargetStores["Service"],
  tell: (targetId: string, change: ConstraintChange) => Effect.Effect<number>,
  targetId: string,
  write: (store: ObservationStore["Service"]) => Effect.Effect<unknown, E>,
): Effect.Effect<ConstraintsView, ConstraintNotFound | ConstraintMoveRefused> =>
  withTargetStore(stores, targetId, (store) => write(store)).pipe(
    Effect.tap((written) =>
      typeof written === "object" && written !== null && "notices" in written
        ? tell(targetId, written as ConstraintChange)
        : Effect.void,
    ),
    Effect.andThen(
      withTargetStore(stores, targetId, (store) =>
        store.constraintsView(targetId),
      ),
    ),
    Effect.catch((error) => {
      const refused = error as unknown as ConstraintWriteRefused;
      if (error._tag !== "ConstraintWriteRefused") return Effect.die(error);
      return Effect.fail(
        refused.reason === "unknown"
          ? new ConstraintNotFound({
              constraintId: refused.constraintId,
              detail: refused.detail,
            })
          : new ConstraintMoveRefused({
              constraintId: refused.constraintId,
              detail: refused.detail,
              nearest: refused.nearest,
            }),
      );
    }),
  );

/**
 * A surface refusal as the contract's two errors: a path that names no node is a `404`
 * with the nearest paths that exist, and a change the tree cannot do is a `409`.
 */
const surfaceRefusal = (
  refused: SurfaceRefused,
): SurfacePathUnknown | SurfaceChangeRefused =>
  refused.reason === "unknown_path"
    ? new SurfacePathUnknown({
        path: refused.path,
        nearest: refused.nearest,
        detail: refused.detail,
      })
    : new SurfaceChangeRefused({ detail: refused.detail });

/** A request's node path: trimmed; blank is the whole target. */
const constraintNodePath = (path: string | null): string | null => {
  const trimmed = (path ?? "").trim();
  return trimmed === "" ? null : trimmed;
};

/** A request's why: absent stays absent (keep what is stored); blank is none. */
const constraintWhy = (
  why: string | null | undefined,
): string | null | undefined => {
  if (why === undefined) return undefined;
  const trimmed = (why ?? "").trim();
  return trimmed === "" ? null : trimmed;
};

/**
 * A finding's page with its proofs as they stand on disk (findings loop F6b-2, A14 P1/P7):
 * the store's record of them, then the folder read — outside any transaction.
 */
const withProofs = Effect.fnUntraced(function* (
  stores: TargetStores["Service"],
  targetId: string,
  detail: FindingDetailView,
) {
  const stored = yield* withTargetStore(stores, targetId, (store) =>
    store.findingProofs(targetId, detail.finding.findingId),
  ).pipe(Effect.orDie);
  if (stored === undefined || stored.folder === null) return detail;
  const folder = stored.folder;
  return {
    ...detail,
    proofs: yield* Effect.sync(() => proofsOnDisk({ ...stored, folder })),
  };
});

const openableTarget = Effect.fnUntraced(function* (
  fleet: FleetStore["Service"],
  targetId: string,
) {
  if (!isTargetId(targetId)) {
    return yield* new TargetNotFound({
      reason: "invalid_target_id",
      targetId,
      detail:
        "a target id is 1-64 characters of lowercase a-z, 0-9, '-' or '_', starting with a letter or digit; this cannot name a target",
    });
  }
  const row = yield* fleet.target(targetId).pipe(Effect.orDie);
  if (row === undefined) {
    return yield* new TargetNotFound({
      reason: "unknown_target",
      targetId,
      detail: `no target '${targetId}' is registered on this server`,
    });
  }
  const described = yield* describeTarget(fleet, row).pipe(Effect.orDie);
  if (!described.available) {
    return yield* new TargetUnavailable({
      reason: described.unavailableReason ?? "schema_unavailable",
      targetId,
      detail: described.detail,
    });
  }
  return row;
});

/* ── Goals ───────────────────────────────────────────────────────────────────── */

// `operatorScope` — who a mutation made through the browser is recorded as — is defined
// beside `HostContext` in the store, because the run supervisor acts as the operator too.

/**
 * One stored goal as the contract's view of it, field by field.
 *
 * Not a spread: the store describes what a file holds and the contract describes a
 * screen, and a field added to either should be a compile error here instead of a number
 * that silently never arrives.
 */
export const goalViewOf = (
  goal: StoredGoal,
  windDown: GoalView["windDown"],
): GoalView => ({
  goalId: goal.goalId,
  targetId: goal.targetId,
  title: goal.title,
  // The definition (round goaldef): an unset criterion is left out, everywhere.
  endsOnFinding: goal.endsOnFinding,
  ...(goal.positiveCriterion === null
    ? {}
    : { positiveCriterion: goal.positiveCriterion }),
  ...(goal.negativeCriterion === null
    ? {}
    : { negativeCriterion: goal.negativeCriterion }),
  ...(goal.endBasis === null ? {} : { endBasis: goal.endBasis }),
  status: goal.status,
  createdAt: goal.createdAt,
  startedAt: goal.startedAt,
  endedAt: goal.endedAt,
  endedBy: goal.endedBy,
  endReason: goal.endReason,
  endedInRound:
    goal.endedRoundId === null
      ? null
      : {
          roundId: goal.endedRoundId,
          number: goal.endedRoundNumber,
          nothingNewRounds:
            goal.status === "completed_not_met" ? goal.endedRoundStreak : null,
        },
  counts: {
    intents: goal.intentCount,
    attempts: goal.attemptCount,
    observations: goal.observationCount,
  },
  intentStatus: goal.intentStatus,
  unknownOutcomes: goal.unknownOutcomes,
  // Proposals the operator declined (F8b fix 2): the Goals list's "declined".
  ...(goal.proposalsDeclined > 0
    ? { proposalsDeclined: goal.proposalsDeclined }
    : {}),
  pinned: goal.pinned,
  attention: goal.attention,
  updatedAt: goal.updatedAt,
  windDown,
  ...(goal.pausedByPlanner === null
    ? {}
    : { pausedByPlanner: goal.pausedByPlanner }),
  ...(goal.yolo === null ? {} : { yolo: goal.yolo }),
});

/** A target's goal defaults as the defaults page reads them; built-in while none are saved. */
const goalDefaultsView = (
  targetId: string,
  saved: StoredGoalDefaults | undefined,
  catalogue: SettingsCatalogue,
  /** The target's "Run at most (whole target)" (goal port W1). */
  targetMaxConcurrent: number,
): GoalDefaultsView => ({
  targetId,
  targetMaxConcurrent,
  settings: saved?.settings ?? builtInGoalSettings(),
  version: saved?.version ?? 0,
  updatedAt: saved?.updatedAt ?? null,
  updatedBy: saved?.updatedBy ?? null,
  builtIn: builtInGoalSettings(),
  definitions: catalogue.definitions,
  // Checked against itself as the stored record, so a pill naming an instance taken out of
  // the configuration shows as the warning a save would keep it under (D3).
  warnings: goalSettingsCheck(
    saved?.settings ?? builtInGoalSettings(),
    catalogue,
    {
      previous: saved?.settings,
    },
  ).warnings,
});

/** One goal's settings as its Settings tab reads them. */
const goalSettingsView = (
  stored: StoredGoalSettings,
  defaultsVersion: number,
  catalogue: SettingsCatalogue,
  /** The target's "Run at most (whole target)" (goal port W1). */
  targetMaxConcurrent: number,
): GoalSettingsView => ({
  goalId: stored.goalId,
  targetMaxConcurrent,
  settings: stored.settings,
  version: stored.version,
  origin: stored.origin,
  // H6 does not show the goal agent (it is chosen in the Chat tab), so its strip never
  // says the goal agent changed.
  changedSince: stored.changedSince.filter(
    (section) => section !== "goal_agent",
  ),
  defaultsVersion,
  definitions: catalogue.definitions,
  // The goal agent is picked in the Chat tab's composer and checked there, not on H6.
  warnings: goalSettingsCheck(stored.settings, catalogue, {
    goalAgent: false,
    previous: stored.settings,
  }).warnings,
});

/**
 * Refuses a goal id this target's file does not hold, or holds under another target, as the
 * store's own missing-goal refusal so {@link settingsRefusal} answers it as `GoalNotFound`.
 */
const settingsGoal = (
  store: Pick<ObservationStore["Service"], "loadGoal">,
  targetId: string,
  goalId: string,
) =>
  Effect.gen(function* () {
    const goal = yield* store.loadGoal(goalId);
    if (goal === undefined || goal.targetId !== targetId) {
      return yield* new SettingsGoalMissing({ goalId });
    }
    return goal;
  });

/**
 * Keeps the two refusals an operator can act on, and turns everything else — a file that
 * would not open or answer, a stored record this build cannot read — into a defect, as the
 * other goal routes do.
 */
const keepSettingsRefusals = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    Effect.catch((error) =>
      error instanceof GoalSettingsConflict ||
      error instanceof GoalNotFound ||
      error instanceof GoalSettingsInvalid
        ? Effect.fail(error)
        : Effect.die(error),
    ),
  );

/** {@link keepSettingsRefusals} for a route that can only miss its goal. */
const keepGoalNotFound = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    Effect.catch((error) =>
      error instanceof GoalNotFound ? Effect.fail(error) : Effect.die(error),
    ),
  );

/** {@link keepSettingsRefusals} for the defaults, which belong to no goal. */
const keepConflict = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    Effect.catch((error) =>
      error instanceof GoalSettingsConflict ||
      error instanceof GoalSettingsInvalid
        ? Effect.fail(error)
        : Effect.die(error),
    ),
  );

/**
 * Refuses a settings record that breaks the settings' rules, naming every problem: the one
 * check every save route runs (goal defaults, a goal's settings, Save as defaults), against
 * the definitions the target may name and the harnesses this server configures.
 */
const checkSettings = (
  record: string,
  settings: GoalSettings,
  catalogue: SettingsCatalogue,
  scope: SettingsCheckScope = {},
): Effect.Effect<void, GoalSettingsInvalid> => {
  const problems = goalSettingsProblems(settings, catalogue, scope);
  return problems.length === 0
    ? Effect.void
    : Effect.fail(
        new GoalSettingsInvalid({
          record,
          problems,
          detail: problems.map((problem) => problem.message).join(" "),
        }),
      );
};

/** The store's settings refusals, as the contract's. */
const settingsRefusal = (targetId: string) =>
  Effect.catchTags({
    SettingsConflict: (conflict: SettingsConflict) =>
      Effect.fail(
        new GoalSettingsConflict({
          reason: conflict.reason,
          record: conflict.record,
          expected: conflict.expected,
          current: conflict.current,
          detail: conflict.detail,
        }),
      ),
    SettingsGoalMissing: (missing: SettingsGoalMissing) =>
      Effect.fail(
        new GoalNotFound({
          targetId,
          goalId: missing.goalId,
          detail: `no goal '${missing.goalId}' is recorded in this target`,
        }),
      ),
  });

/**
 * One stored asset as the Surface graph reads it.
 *
 * Field by field rather than by spreading the row, for `goalView`'s reason: the store
 * describes a table and the contract describes a screen, and this is where a divergence
 * becomes a compile error instead of a silently missing field. It is also where the
 * snake_case the file holds becomes the camelCase the browser API speaks.
 */
const assetView = (
  asset: StoredAssetWithProvenance,
  scope: ScopeState,
  linked: AssetObservations | undefined,
  nodeId: string | undefined,
): AssetView => ({
  scope,
  nodeId: nodeId ?? null,
  testedCount: linked?.tested ?? 0,
  usedCount: linked?.used ?? 0,
  observations: (linked?.refs ?? []).map((ref) => ({
    observationId: ref.observationId,
    relation: ref.relation,
    outcome: ref.outcome,
    ...(ref.inconclusiveReason === null
      ? {}
      : { inconclusiveReason: ref.inconclusiveReason }),
    ...(ref.workerRefused === true ? { workerRefused: true as const } : {}),
    testedClaim: ref.testedClaim,
    resultLine: ref.resultLine,
    intentId: ref.intentId,
    goalId: ref.goalId,
  })),
  assetId: asset.id,
  // The column is `TEXT` with a `CHECK`, so the store types it as `string`; the contract
  // narrows it to the two kinds. A third value in the column would be a row the schema
  // already refuses, and this cast is what keeps the view's type honest about that.
  kind: asset.kind === "endpoint" ? "endpoint" : "host",
  identity: asset.identity,
  host: asset.host,
  port: asset.port,
  scheme: asset.scheme,
  method: asset.method,
  path: asset.path,
  firstSeenAt: asset.first_seen_at,
  discoveries: asset.discoveries,
  firstAttemptId: asset.first_attempt_id,
  firstIntentId: asset.first_intent_id,
  lastDiscoveredAt: asset.last_discovered_at,
  imports: asset.imports,
  firstSourceUrl: asset.first_source_url,
});

/**
 * One target's scope as the Scope tab reads it, with the block the agent would get.
 *
 * `promptBlock` comes from `renderScopeBlock` — the same function both prompt paths call
 * — rather than from anything assembled here. That is what makes the preview panel's
 * claim true: it is the bytes an agent would be given, not a second rendering of the same
 * lists. The `worker` variant is previewed because it is the longer of the two; the
 * planner's differs only in dropping the `record_asset` line.
 */
const scopeView = (
  scope: {
    readonly entries: readonly ScopeEntry[];
    readonly hostLabels: readonly HostScopeLabel[];
    readonly assetLabels: readonly {
      readonly label: AssetScopeLabel;
      readonly identity: string;
      readonly host: string;
    }[];
  },
  services: ServicesForPrompt,
): ScopeView => ({
  entries: scope.entries.map((entry) => ({
    entryId: entry.entryId,
    effect: entry.effect,
    kind: entry.kind,
    value: entry.value,
    source: entry.source,
    note: entry.note,
    createdAt: entry.createdAt,
  })),
  hostLabels: scope.hostLabels.map((label) => ({
    host: label.host,
    state: label.state,
    reason: label.reason,
    setBy: label.setBy,
    setAt: label.setAt,
  })),
  assetLabels: scope.assetLabels.map((labelled) => ({
    assetId: labelled.label.assetId,
    identity: labelled.identity,
    state: labelled.label.state,
    reason: labelled.label.reason,
    setBy: labelled.label.setBy,
    setAt: labelled.label.setAt,
  })),
  promptBlock:
    renderScopeBlock({
      scope: {
        entries: scope.entries,
        hostLabels: scope.hostLabels,
        assetLabels: scope.assetLabels,
      },
      audience: "worker",
      services,
    }) ?? null,
});

/** The whole view, read after a change on the connection that made it. */
const readScopeView = (store: ObservationStore["Service"], targetId: string) =>
  Effect.all([
    store.targetScope(targetId),
    store.targetPermissions(targetId),
  ]).pipe(Effect.map(([scope, permissions]) => scopeView(scope, permissions)));

/**
 * What a refused scope change becomes at the HTTP surface.
 *
 * The store's `MutationError` reasons do not map one-to-one, and the translation is the
 * point rather than an inconvenience: `conflict` from `addScopeEntry` is always D2's
 * contradiction, and it becomes its own reason so the Scope tab can give it the one
 * danger-red banner in the screen. An `invalid` that names a missing row becomes
 * `not_found`, because "you typed something unparseable" and "that entry is gone" are
 * different problems with different next actions.
 *
 * **Which of the two it is comes off `MutationError.absent`, not out of the sentence.**
 * This function used to sniff `detail` for "nothing was removed" and "is not an asset
 * of", which made the HTTP status a property of the store's prose: rewording a refusal
 * for an operator would silently have moved a 404 to a 400, with nothing failing
 * anywhere. The store sets a typed field on the refusals that are about a row that is not
 * there, and this reads that.
 */
const scopeRefusal = (error: MutationError): ScopeRefused => {
  if (error.reason === "conflict") {
    return new ScopeRefused({
      reason: "contradiction",
      detail: error.detail,
    });
  }
  return new ScopeRefused({
    reason: error.absent === true ? "not_found" : "invalid",
    detail: error.detail,
  });
};

/**
 * What a refused mutation becomes at the HTTP surface, for the goal routes.
 *
 * `invalid` is "no such goal here" — a missing id or one from another target.
 *
 * `conflict` is **not** taken to mean "already ended", because the store raises it for two
 * different things: a goal that is already `met` or `abandoned`, and an operation id
 * reused with different input. The error carries only a reason and a sentence, and
 * matching on the sentence would be the kind of check that rots silently, so the claim is
 * checked against the row instead: the goal is read again, and `already_ended` is said
 * only if it really is no longer active (ending is one-way, so a conflict that was about
 * the ending is always still true when it is re-read). The other `conflict` is unreachable
 * today, because the handler mints a fresh operation id for every request; if that ever
 * stops being true it arrives here as a defect, which is honest, rather than as a 409 that
 * tells an operator their goal was already ended when it was not.
 *
 * The other two reasons cannot be reached from these routes: `unauthorized` and `stale`
 * are about a worker's credential, and a browser has none. They are defects if they ever
 * appear, because mapping them to a refusal an operator can act on would be inventing a
 * situation.
 *
 * Exported for its test: the unreachable branch cannot be driven over HTTP.
 */
export const goalRefusal = (
  store: Pick<ObservationStore["Service"], "loadGoal">,
  targetId: string,
  goalId: string,
  error: MutationError,
) =>
  Effect.gen(function* () {
    if (error.reason === "invalid") {
      return yield* new GoalNotFound({
        targetId,
        goalId,
        detail: error.detail,
      });
    }
    if (error.reason === "conflict") {
      const goal = yield* store.loadGoal(goalId);
      if (goal !== undefined && !goalIsOpen(goal.status)) {
        return yield* new GoalRefused({
          reason: "already_ended",
          goalId,
          detail: error.detail,
        });
      }
    }
    return yield* Effect.die(error);
  });

/**
 * One stored round as the contract's view of it, field by field.
 *
 * Not a spread, for {@link goalView}'s reason. `intentsAdded` is not a column — the store
 * counts the round's own `create_exploration_intent` receipts — which is why it arrives beside the row
 * rather than on it.
 */
const planRoundView = (
  round: StoredRound & { readonly intentsAdded: number },
  extra: {
    readonly number: number;
    readonly stages: readonly StoredStage[];
    readonly closed: number;
    readonly steers?: readonly StoredSteer[] | undefined;
    readonly notes?: readonly RoundNoteView[] | undefined;
  } = { number: 0, stages: [], closed: 0 },
): PlanRoundView => ({
  number: extra.number,
  notes: extra.notes ?? [],
  steers: (extra.steers ?? []).map((steer) => ({
    messageId: steer.messageId,
    directive: steer.directive,
    urgency: steer.urgency,
    state: steer.state,
    reason: steer.reason,
    queuedAt: steer.queuedAt,
    settledAt: steer.settledAt,
  })),
  stages: extra.stages.map((stage) => ({
    stage: stage.stage,
    kind: stage.kind,
    definitionId: stage.definitionId,
    brief: stage.brief,
    requested: stage.requested,
    ran: stage.ran,
    status: stage.status,
    failure: stage.failure,
    harnessSessionId: stage.harnessSessionId,
    startedAt: stage.startedAt,
    endedAt: stage.endedAt,
    drafts: 0,
    suggestions: 0,
    given: { drafts: stage.givenDrafts, suggestions: stage.givenSuggestions },
    messageChars: stage.messageChars,
    safetyStops: stage.safetyStops,
    check: stage.check,
    recordedEnd:
      stage.recordedEnd === null
        ? null
        : {
            disposition: stage.recordedEnd.disposition,
            rationale: stage.recordedEnd.rationale,
            ...(stage.recordedEnd.constraintId === undefined
              ? {}
              : { constraintId: stage.recordedEnd.constraintId }),
          },
  })),
  notChecked: round.notChecked,
  stopped: round.stopped,
  closed: extra.closed,
  nothingNew: round.nothingNew,
  nothingNewStreak: round.nothingNewStreak,
  nothingNewInFlight: round.nothingNewInFlight,
  startedBy: round.startedBy,
  startedFor: round.startedFor,
  notMetAfter: round.chain?.endAsNotMetAfter ?? null,
  roundId: round.roundId,
  goalId: round.goalId,
  targetId: round.targetId,
  status: round.status,
  disposition: round.disposition,
  dispositionRationale: round.dispositionRationale,
  ...(round.pauseConstraintId === null
    ? {}
    : { pauseConstraintId: round.pauseConstraintId }),
  ...(round.pauseConstraintRule === null
    ? {}
    : { pauseConstraintRule: round.pauseConstraintRule }),
  // A pause after this round that no agent recorded is bit's own (round yolo1).
  ...(round.pauseAgent === null
    ? round.pausedGoal
      ? { pause: { by: "bit" as const, tookEffect: true } }
      : {}
    : { pause: { by: round.pauseAgent, tookEffect: round.pausedGoal } }),
  budget: round.budget,
  intentsAdded: round.intentsAdded,
  harnessSessionId: round.harnessSessionId,
  instanceId: round.harnessInstanceId,
  providerId: round.providerId,
  modelId: round.modelId,
  startedAtSequence: round.startedAtSequence,
  startedAt: round.startedAt,
  endedAt: round.endedAt,
});

/** A goal's planner questions and notes, newest first (goal-loop slice 4b). */
const plannerChannelsView = (
  store: ObservationStore["Service"],
  goalId: string,
) =>
  Effect.map(
    Effect.all({
      questions: store.plannerQuestions(goalId),
      notes: store.plannerNotes(goalId),
    }),
    (read): GoalPlannerChannelsView => ({ goalId, ...read }),
  );

/**
 * A goal's rounds as views: each with its number, its stages (with what each saved) and how
 * many drafts its main agent closed. `rounds` is newest first, as the store reads them.
 */
/**
 * The Briefing tab's stand-in for a round's "why it started" line (goal port G2): the tab
 * shows the next round's briefing before anything has started one.
 */
export const NEXT_ROUND_WHY =
  "WHY THIS ROUND STARTED: decided when it starts — the goal's heartbeat, an intent reaching an outcome, Plan next, or the goal agent.";

/**
 * How many rounds the Planner tab's list reads at a time (goal port G2, G1 review L4): the
 * newest this many unless the request asks for more, up to {@link GOAL_ROUNDS_MAX}.
 */
export const GOAL_ROUNDS_PAGE = 50;
export const GOAL_ROUNDS_MAX = 1000;

/**
 * Each round's view, with its number in the goal: its stages, drafts, steers and notes read
 * for the whole set at once — four reads (five statements) whatever the set's size, where a
 * read per round made the polled Planner tab linear in the goal's rounds (goal port G2, G1
 * review L4).
 */
const roundViews = (
  store: ObservationStore["Service"],
  goalId: string,
  rounds: readonly {
    readonly round: StoredRound & { readonly intentsAdded: number };
    readonly number: number;
  }[],
) =>
  Effect.gen(function* () {
    const intents = yield* store.intentsForGoal(goalId);
    const ids = rounds.map((each) => each.round.roundId);
    const stagesOf = yield* store.roundStagesFor(ids);
    const draftsOf = yield* store.roundDraftsFor(ids);
    const steersOf = yield* store.roundSteersFor(ids);
    const notesOf = yield* store.roundNotesFor(ids);
    return rounds.map(({ round, number }) => {
      const stages = stagesOf.get(round.roundId) ?? [];
      const drafts =
        stages.length === 0 ? [] : (draftsOf.get(round.roundId) ?? []);
      const steers =
        stages.length === 0 ? [] : (steersOf.get(round.roundId) ?? []);
      const view = planRoundView(round, {
        number,
        stages,
        steers,
        notes: notesOf.get(round.roundId) ?? [],
        closed: intents.filter(
          (intent) => intent.closure?.roundId === round.roundId,
        ).length,
      });
      return {
        ...view,
        stages: view.stages.map((stage) => ({
          ...stage,
          drafts: drafts.filter((draft) => draft.stage === stage.stage).length,
          suggestions: drafts.reduce(
            (sum, draft) =>
              sum +
              draft.suggestions.filter(
                (suggestion) => suggestion.stage === stage.stage,
              ).length,
            0,
          ),
        })),
      };
    });
  });

/**
 * What a refused `addIntent` becomes at the HTTP surface.
 *
 * The handler has already established that the goal exists in this target, so the refusals
 * left are the store's anchoring rule's, and they arrive as `invalid`: "the submission does
 * not resolve against stored state". That is all `IntentRefused.reason` claims, and the
 * store's sentence — which names what the offending id actually is and how to correct it —
 * is passed through unchanged for the operator to read.
 *
 * `conflict` (an operation id reused), `unauthorized` (a goal from another target) and
 * `stale` (a worker's revoked credential) cannot be reached from this route: the handler
 * mints a fresh operation id, checks the goal against the target first, and a browser holds
 * no credential. They are defects if they ever appear, because a refusal an operator could
 * act on would be an invented one. Exported for its test; the unreachable branch cannot be
 * driven over HTTP.
 */
export const addIntentRefusal = (error: MutationError) =>
  error.reason === "invalid"
    ? Effect.fail(
        new IntentRefused({ reason: "invalid", detail: error.detail }),
      )
    : Effect.die(error);

/**
 * What a refused `abandonIntent` becomes, for the abandon route.
 *
 * `invalid` is "no such intent here" — a missing id or another target's, the only two
 * things the store gives it for on this operation.
 *
 * `conflict` is **not** taken to mean "not abandonable", for the reason {@link goalRefusal}
 * gives: the store raises it for an operation id reused with different input as well. So
 * the claim is checked against the row — `not_abandonable` is said only if the intent is
 * really no longer `open` or `proposed` when re-read. Anything else is a defect.
 */
export const rejectRefusal = (
  store: Pick<ObservationStore["Service"], "intent">,
  targetId: string,
  intentId: string,
  error: MutationError,
) =>
  Effect.gen(function* () {
    if (error.reason === "invalid") {
      return yield* new IntentNotFound({
        targetId,
        intentId,
        detail: error.detail,
      });
    }
    if (error.reason === "conflict") {
      const intent = yield* store.intent(intentId);
      if (
        intent !== undefined &&
        intent.status !== "open" &&
        intent.status !== "proposed"
      ) {
        return yield* new IntentRefused({
          reason: "not_rejectable",
          detail: error.detail,
        });
      }
    }
    return yield* Effect.die(error);
  });

/** A round this goal does not hold, as the typed 404 every round route answers. */
const roundNotFound = (
  targetId: string,
  params: { readonly goalId: string; readonly roundId: string },
) =>
  Effect.fail(
    new RoundNotFound({
      targetId,
      goalId: params.goalId,
      roundId: params.roundId,
      detail: `no planner round '${params.roundId}' is recorded under goal '${params.goalId}' in this target`,
    }),
  );

/**
 * What a refused approve or reopen becomes (goal-loop slice 4a): `invalid` from the store is
 * an intent this target does not have; `conflict` is one in the wrong state or under a goal
 * that has ended, refused `invalid` with the store's sentence.
 */
const intentMoveRefusal = (
  targetId: string,
  intentId: string,
  error: MutationError,
): Effect.Effect<never, IntentNotFound | IntentRefused> =>
  error.reason === "invalid"
    ? Effect.fail(
        new IntentNotFound({ targetId, intentId, detail: error.detail }),
      )
    : Effect.fail(
        new IntentRefused({ reason: "invalid", detail: error.detail }),
      );

/* ── Deriving an id ──────────────────────────────────────────────────────────── */

/**
 * Turns an operator's name into a target id, or returns `undefined` if it cannot.
 *
 * A target id is a directory name and `isTargetId` is the only gate on it, so this
 * produces a *candidate* and lets that gate decide. Lowercasing and replacing runs of
 * anything else with a single `-` is enough for the names people actually type; what it
 * deliberately does not do is silently fall back to a generated id, because an operator
 * who typed `../etc` should be told their name was refused rather than handed a target
 * called `target-7`.
 */
export const toTargetId = (name: string): string | undefined => {
  const candidate = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64)
    .replace(/-+$/g, "");
  return isTargetId(candidate) ? candidate : undefined;
};

/* ── Handlers ────────────────────────────────────────────────────────────────── */

const sessionHandlers = HttpApiBuilder.group(
  BitApi,
  "session",
  Effect.fn(function* (handlers) {
    const sessions = yield* BrowserSessions;
    return handlers.handleAll({
      /**
       * A refused password is a typed `401`; a database fault is a `500`.
       *
       * `Effect.catchTag` rather than `orDie` over the whole effect, because the two
       * failures must not collapse into one: the first is an answer the Connect screen
       * renders against the password field, and the second is this server being broken,
       * which no field on that screen can usefully describe.
       */
      open: ({ payload }) =>
        sessions.open(payload.password).pipe(
          Effect.map((issued) => ({
            token: Redacted.value(issued.token),
            issuedAt: issued.session.issuedAt,
            expiresAt: issued.session.expiresAt,
          })),
          Effect.catchTag("DatabaseError", Effect.die),
        ),
    });
  }),
);

const fleetHandlers = HttpApiBuilder.group(
  BitApi,
  "fleet",
  Effect.fn(function* (handlers) {
    const fleet = yield* FleetStore;
    const config = yield* BrowserApiSettings;
    const sessions = yield* BrowserSessions;
    // Yielded once, here, where the group is built — not inside a handler. A requirement
    // resolved per request becomes a per-request requirement of the route; resolved here
    // it is a layer requirement, which is what the caller provides once at startup.
    const stores = yield* TargetStores;
    // Same reason, same place: the supervisor holds the fiber map for the whole process,
    // so resolving it per request would be asking for a second one.
    const supervisor = yield* RunSupervisor;
    // And the resolver holds the built harnesses. One per process, resolved here, for exactly the reason the two above are.
    const harnesses = yield* HarnessResolver;
    /**
     * A goal's planner channels, with each chat named by its harness title where it has one
     * (fix 1: Overview names the chat as the design does, never by a bare session id). Asked
     * of the harness after the rows, on the importer list's short budget: a harness that is
     * down costs the titles and nothing else.
     */
    const titledChannels = (targetId: string, goalId: string) =>
      Effect.gen(function* () {
        const read = yield* withTargetStore(stores, targetId, (store) =>
          Effect.all({
            view: plannerChannelsView(store, goalId),
            session: store.goalSession(goalId),
          }),
        ).pipe(Effect.orDie);
        const ids = new Set<string>();
        for (const note of read.view.notes)
          if (note.harnessSessionId !== null) ids.add(note.harnessSessionId);
        for (const question of read.view.questions)
          for (const answer of [
            ...(question.answer === null ? [] : [question.answer]),
            ...question.earlierAnswers,
          ])
            if (answer.harnessSessionId !== null)
              ids.add(answer.harnessSessionId);
        const titles =
          ids.size === 0
            ? new Map<string, string>()
            : yield* importerSessionTitles({
                resolver: harnesses,
                sessions: [...ids].map((harnessSessionId) => ({
                  harnessSessionId,
                  harnessInstanceId: read.session?.harnessInstanceId ?? null,
                })),
              });
        const title = (id: string | null) =>
          id === null ? null : (titles.get(id) ?? null);
        return {
          ...read.view,
          notes: read.view.notes.map((note) => ({
            ...note,
            chatTitle: title(note.harnessSessionId),
          })),
          questions: read.view.questions.map((question) => ({
            ...question,
            answer:
              question.answer === null
                ? null
                : {
                    ...question.answer,
                    chatTitle: title(question.answer.harnessSessionId),
                  },
            earlierAnswers: question.earlierAnswers.map((answer) => ({
              ...answer,
              chatTitle: title(answer.harnessSessionId),
            })),
          })),
        } satisfies GoalPlannerChannelsView;
      });
    /**
     * Every configured harness instance as the browser sees it, ready or not. `unanswered`:
     * the instances asked for this view that had not answered in time (fuq, R1-L7), each
     * shown as not answered yet, with what it said last.
     */
    const harnessViews = (
      unanswered: ReadonlySet<string> = new Set(),
    ): HarnessInstanceView[] =>
      harnesses.instances.map((listing): HarnessInstanceView => {
        const late = unanswered.has(listing.instance.instanceId);
        /*
         * Not led by the instance's name (fuq review 1, Q1-n2): the picker heads every notice
         * with it. And "what it said last" only where its last ask was answered: after one
         * that failed, what is shown is the failed ask's, which is not a list of its own.
         */
        const notice = late
          ? listing.instance.catalogueRead === false
            ? "It has not answered yet which models it offers, and it could not be asked the time before either, so no list of its own is shown and nothing is checked against it; open the picker again in a moment."
            : "It has not answered yet which models it offers, so what it said last is shown and nothing is checked against it; open the picker again in a moment."
          : listing.instance.notice;
        return {
          instanceId: listing.instance.instanceId,
          driver: listing.instance.driver,
          displayName: listing.instance.displayName,
          version: listing.instance.version,
          ready: isReady(listing),
          ...(listing.reason === undefined ? {} : { reason: listing.reason }),
          ...(listing.setup === undefined ? {} : { setup: listing.setup }),
          auth: listing.instance.auth,
          isDefault: listing.isDefault,
          defaultModel: listing.instance.defaultModel,
          models: listing.instance.models,
          ...(notice === undefined ? {} : { notice }),
          ...(late ? { answering: true } : {}),
          // A placeholder listing, a catalogue that could not be read, or one still being
          // asked, is not a list a settings check may refuse a model against.
          catalogueKnown:
            isReady(listing) &&
            listing.instance.catalogueRead !== false &&
            !late,
        };
      });
    /**
     * The instances a settings record's pills run on, for {@link settingsCatalogue} to ask
     * (fuq, R1-L7): each pill's harness, or `null` for the instance a pill naming none runs
     * on. A pill naming nothing at all is checked against nothing, so asks nothing — but
     * for a fallback main agent's and its main agent's, whose families are compared
     * whatever they name (round fallback1).
     */
    const pillInstances = (
      settings: GoalSettings | undefined,
    ): (string | null)[] =>
      settings === undefined
        ? []
        : [
            settings.goalAgent,
            ...settings.plannerChain.map((agent) => agent.pill),
            settings.defaultWorker.pill,
            settings.triager.pill,
            settings.reportReviewer.pill,
            settings.butler.pill,
          ]
            .flatMap((pill) =>
              pill.harness !== null
                ? [pill.harness]
                : pill.model !== null || pill.thinking !== null
                  ? [null]
                  : [],
            )
            .concat(
              settings.fallbackMain === null
                ? []
                : [
                    settings.fallbackMain.harness,
                    settings.plannerChain.at(-1)?.pill.harness ?? null,
                    settings.mainEvaluator.pill.harness,
                  ],
            )
            // The two whose families are compared, and the evaluator (round workerfb1).
            .concat(
              settings.fallbackWorker === null
                ? []
                : [
                    settings.fallbackWorker.pill.harness,
                    settings.defaultWorker.pill.harness,
                    settings.workerEvaluator.pill.harness,
                  ],
            );
    /**
     * What a target's settings are checked against: its loaded agents (`agentDefinitionsFor`,
     * goal port slice F) and this server's harnesses. One read, outside any transaction.
     */
    const settingsCatalogue = (
      targetId: string,
      ...records: readonly (GoalSettings | undefined)[]
    ): Effect.Effect<SettingsCatalogue> =>
      withTargetStore(stores, targetId, (store) =>
        agentDefinitionsFor(store, targetId),
      ).pipe(
        Effect.orDie,
        // The models as the harnesses say them now (fup, item 1): every settings read and
        // every save is checked against an answer of the last few seconds — from only the
        // instances the records' pills run on (fuq, R1-L7). No record: definitions only.
        Effect.flatMap((definitions) =>
          Effect.map(
            askHarnessModels(
              harnesses,
              records.flatMap(pillInstances),
              config.harnessAnswerWait,
            ),
            (unanswered) => ({
              definitions,
              instances: harnessViews(unanswered),
            }),
          ),
        ),
      );
    /** The target's "Run at most (whole target)" (goal port W1), for the settings views. */
    const targetMaxOf = (targetId: string): Effect.Effect<number> =>
      withTargetStore(stores, targetId, (store) =>
        store.targetRunLimit(targetId),
      ).pipe(
        Effect.orDie,
        Effect.map((limit) => limit.maxConcurrent),
      );
    /** Approve or reopen, as the operator, answered with the intent as it now stands. */
    const operatorIntentMove = (
      params: { readonly targetId: string; readonly intentId: string },
      move: "approve" | "reopen",
    ) =>
      Effect.gen(function* () {
        const row = yield* openableTarget(fleet, params.targetId);
        const host = {
          callerScope: operatorScope(row.targetId),
          targetId: row.targetId,
        };
        const moved = yield* withTargetStore(stores, row.targetId, (store) =>
          Effect.gen(function* () {
            yield* (
              move === "approve"
                ? store.approveIntent(host, params.intentId)
                : store.reopenIntent(host, params.intentId)
            ).pipe(
              Effect.catchTag("MutationError", (error) =>
                intentMoveRefusal(row.targetId, params.intentId, error),
              ),
            );
            const intent = yield* store.intent(params.intentId);
            return intent === undefined
              ? undefined
              : (yield* intentViewsOf(store, [intent]))[0];
          }),
        ).pipe(
          Effect.catchTag("FleetError", Effect.die),
          Effect.catchTag("DatabaseError", Effect.die),
          Effect.catchTag("StoredRowError", Effect.die),
        );
        if (moved === undefined) {
          return yield* Effect.die(
            new Error(
              `intent ${params.intentId} was moved and could not be read back`,
            ),
          );
        }
        if (moved.status === "open")
          yield* announce(signals, {
            _tag: "intentOpened",
            targetId: row.targetId,
            goalId: moved.goalId,
            intentId: moved.intentId,
          });
        return moved;
      });
    // The plan supervisor, for the same reason and in the same place as `RunSupervisor`
    // above: it holds the fiber map for the whole process, and `main.ts` hands this layer
    // the instance the rest of the program uses rather than letting a second one be built
    // inside the router's own memo map — which would be a second credential registry and a
    // round whose bearer the MCP endpoint rejects.
    const planner = yield* PlanSupervisor;
    /**
     * Stop round's and Stop butler's one body (ST3c, B): the round must be this goal's, the
     * stop runs, and the round's row is read back **after** it — the stop is what makes it
     * true. A row read before would be the running one.
     */
    const stoppedRound = Effect.fnUntraced(function* (
      params: {
        readonly targetId: string;
        readonly goalId: string;
        readonly roundId: string;
      },
      stopIt: Effect.Effect<unknown, PlanRefused>,
    ) {
      const row = yield* openableTarget(fleet, params.targetId);
      const before = yield* withTargetStore(stores, row.targetId, (store) =>
        store.loadRound(params.roundId),
      ).pipe(Effect.orDie);
      if (
        before === undefined ||
        before.targetId !== row.targetId ||
        before.goalId !== params.goalId
      ) {
        return yield* new RoundNotFound({
          targetId: row.targetId,
          goalId: params.goalId,
          roundId: params.roundId,
          detail: `no planner round '${params.roundId}' is recorded under goal '${params.goalId}' in this target`,
        });
      }
      yield* stopIt;
      const settled = yield* withTargetStore(stores, row.targetId, (store) =>
        Effect.flatMap(store.roundsForGoal(params.goalId), (rounds) => {
          const index = rounds.findIndex(
            (round) => round.roundId === params.roundId,
          );
          const round = rounds[index];
          return round === undefined
            ? Effect.succeed([])
            : roundViews(store, params.goalId, [
                { round, number: rounds.length - index },
              ]);
        }),
      ).pipe(Effect.orDie);
      const found = settled.find((round) => round.roundId === params.roundId);
      if (found === undefined) {
        // The row was there a moment ago and the stop succeeded, so its disappearance is
        // not something an operator can act on. Nothing deletes a round row.
        return yield* Effect.die(
          new Error(
            `planner round ${params.roundId} was stopped and could not be read back`,
          ),
        );
      }
      return found;
    });
    // The goal loop's signals (slice 6c), when the process runs one: an approval, a reopen,
    // a settings save and a pause or resume each tell the loop to look again.
    const signals = yield* Effect.serviceOption(LoopSignals);
    // The in-process bus the live transcript's activity channel reads. Same place, same
    // reason — and for this one it is load-bearing beyond tidiness: it is a single `PubSub`
    // that the supervisor publishes into, so a second instance would be a bus with a
    // publisher and no subscriber on one side and a subscriber and no publisher on the
    // other. `main.ts` records how instances are handed across the router's own memo map.
    const narrations = yield* RunNarrations;
    // The goal conversations, for the reason `PlanSupervisor` is here: it holds every live
    // goal session in this process, each with a credential that has no clock expiry, and a
    // second instance built inside the router's memo map would be a second set of sessions
    // whose grants the first one could not close.
    const conversations = yield* GoalConversations;
    // Critical actions (slice 6a): answered from the goal chat's dock, by question id.
    const critical = yield* GoalCriticalActions;
    // The goals' wind-down (slice 6d): what a goal's view says while its agents wrap up.
    const windDowns = yield* GoalWindDowns;
    // Triage (findings loop F4): Re-triage starts a check through the one service whose
    // triager sessions and credentials this process holds.
    // Taken optionally: a process that runs no triager (a suite without one) refuses a
    // Re-triage in a sentence, and Mark valid and Dismiss still work.
    const triageService = Option.getOrElse(
      yield* Effect.serviceOption(Triage),
      () => noTriage,
    );
    // The report pipeline (findings loop F6b-1): the operator's decision on a report whose
    // review failed goes through the one service that runs its checks. A process with no
    // harness has none, and refuses in a sentence.
    const reportService = Option.getOrElse(
      yield* Effect.serviceOption(ReportReview),
      () => noReportReview,
    );
    /**
     * One of the operator's actions on a pending positive, answered with the claim as it
     * now stands. A claim that is not this target's is `TriageNotFound`; one the action no
     * longer fits is refused in a sentence, and nothing changed.
     */
    const triageAction = <E extends { readonly _tag: string }>(
      targetId: string,
      triageId: string,
      act: (
        store: ObservationStore["Service"],
        claim: StoredTriage,
      ) => Effect.Effect<unknown, E>,
    ) =>
      Effect.gen(function* () {
        const row = yield* openableTarget(fleet, targetId);
        const missing = new TriageNotFound({
          triageId,
          detail: `No positive with triage ${triageId} is recorded on this target.`,
        });
        const refusal = (failure: {
          readonly _tag: string;
        }): Effect.Effect<never, TriageNotFound | TriageActionRefused> => {
          const refused = failure as unknown as TriageRefused;
          if (failure._tag === "TriageUnavailable") {
            const unavailable = failure as unknown as TriageUnavailable;
            return Effect.fail(
              new TriageActionRefused({
                reason:
                  unavailable.busy === true ? "check_running" : "unavailable",
                detail: unavailable.detail,
              }),
            );
          }
          if (failure._tag !== "TriageRefused") return Effect.die(failure);
          return refused.reason === "not_found"
            ? Effect.fail(missing)
            : Effect.fail(
                new TriageActionRefused({
                  reason:
                    refused.reason === "check_running"
                      ? "check_running"
                      : refused.reason === "reason_required"
                        ? "reason_required"
                        : refused.reason === "nothing_under_it"
                          ? "nothing_under_it"
                          : "not_pending",
                  detail: refused.detail,
                }),
              );
        };
        const claim = yield* withTargetStore(stores, row.targetId, (store) =>
          store.triage(triageId),
        ).pipe(Effect.orDie);
        if (claim === undefined || claim.targetId !== row.targetId)
          return yield* missing;
        yield* withTargetStore(stores, row.targetId, (store) =>
          act(store, claim),
        ).pipe(Effect.catch(refusal));
        const after = yield* withTargetStore(stores, row.targetId, (store) =>
          store.triage(triageId),
        ).pipe(Effect.orDie);
        return triageView(after ?? claim);
      });
    /**
     * A goal as a browser reads it, with its wind-down: the clock from the goal's row, what
     * still runs and its deadline from the driver — or, before the driver has looked, the
     * goal's own window from its clock.
     */
    const goalView = (goal: StoredGoal): GoalView => {
      if (goal.windDown === null) return goalViewOf(goal, null);
      const status = windDowns.status(goal.goalId);
      return goalViewOf(goal, {
        why: goal.windDown.why,
        startedAt: goal.windDown.startedAt,
        agents: status?.agents ?? 0,
        deadlineAt:
          status?.deadlineAt ?? goal.windDown.startedAt + windDowns.windowMs,
      });
    };
    /** YOLO mode's one way in and out (round yolo1); a process without it turns nothing on. */
    const yoloMode = Option.getOrUndefined(
      yield* Effect.serviceOption(YoloMode),
    );
    const yoloRequests = Option.getOrUndefined(
      yield* Effect.serviceOption(YoloRequests),
    );
    const noYolo = new YoloRefused({
      reason: "unavailable",
      detail: "This server runs no agents, so YOLO mode was not changed.",
    });
    /**
     * A goal as its own page reads it: in YOLO mode, with why its fallback main agent cannot
     * stand in now, when it cannot. Read as it is asked: nothing is turned off over it.
     */
    const goalViewNow = (goal: StoredGoal) =>
      Effect.gen(function* () {
        const view = goalView(goal);
        if (view.yolo === undefined || yoloMode === undefined) return view;
        const settings = yield* withTargetStore(
          stores,
          goal.targetId,
          (store) => store.goalSettings(goal.goalId),
        ).pipe(Effect.option);
        if (Option.isNone(settings)) return view;
        const problem = yield* yoloMode.fallbackProblem(
          settings.value.settings,
        );
        return problem === undefined
          ? view
          : { ...view, yolo: { ...view.yolo, fallbackProblem: problem } };
      });
    /**
     * Answer's briefs already sent, by target, goal and question (goal port P4 review, low):
     * the goal-agent session each opened (`undefined` while the send is in flight) and how
     * many earlier answers the question had then. Answer opens a new goal-agent session with
     * the brief (slice 6a); a second Answer is refused while the question is still open,
     * nothing was reopened since, and the session the first one opened is still held — so a
     * double click or a second tab does not open two sessions with the same brief. After a
     * restart, that session's end or a Reopen, Answer opens another.
     */
    const answerBriefs = new Map<
      string,
      { sessionId: string | undefined; readonly reopens: number }
    >();
    // This group's own scope, which lasts as long as the server's routes do: what Answer
    // opens is not the request's to cut short (round chatquestion).
    const groupScope = yield* Effect.scope;
    // The scope importer, in the same place and for the same reason as the supervisors
    // above: it holds every live import's fiber, scope and credential, and a second
    // instance built inside the router's own memo map would mint importer credentials into
    // a registry the MCP middleware does not read — a session with a perfectly good token
    // and no tools, which is the failure `main.ts`'s header records having been observed
    // for workers.
    const importer = yield* ScopeImporter;

    /**
     * Reads or stops one import, after checking it belongs to the target in the path.
     *
     * **The target check is this function's whole reason to exist.** The progress registry
     * is keyed by import id alone, because an import id is minted here and is never
     * operator-supplied — so the registry does not need the target to find an entry, and
     * a route that passed the id straight through would answer one target's screen with
     * another target's receipt. An import whose `targetId` does not match the path is
     * reported as unknown rather than as a mismatch: a caller holding an id for a target
     * they are not asking about has no business learning that the id is real.
     */
    const readImport = Effect.fnUntraced(function* (
      targetId: string,
      importId: string,
      read: (importId: string) => Effect.Effect<ScopeImportView | undefined>,
    ) {
      if (!isTargetId(targetId)) {
        return yield* new ScopeImportNotFound({
          reason: "invalid_target_id",
          importId,
          detail:
            "a target id is 1-64 characters of lowercase a-z, 0-9, '-' or '_', starting with a letter or digit; this cannot name a target",
        });
      }
      const view = yield* read(importId);
      if (view === undefined || view.targetId !== targetId) {
        return yield* new ScopeImportNotFound({
          reason: "unknown_import",
          importId,
          detail: `no scope import '${importId}' is in progress on target '${targetId}'. An import's progress lives in this server's memory for the life of the import, so a restart forgets it — what it wrote is on the target's Scope page and Surface graph either way.`,
        });
      }
      return view;
    });

    const summaries = Effect.fnUntraced(function* () {
      const rows = yield* fleet.targets();
      const summaries: TargetSummary[] = [];
      for (const row of rows) summaries.push(yield* describeTarget(fleet, row));
      return summaries;
    });

    /**
     * The questions this target's agents hold their sessions with, as this process knows them
     * (round needsyou). Held is asked of the registries: a summary can outlive its session.
     */
    const askedOn = (targetId: string) =>
      Effect.flatMap(narrations.waitingOn(targetId), (asked) =>
        Effect.filter(asked, ({ subject }) =>
          subject._tag === "goal"
            ? Effect.sync(
                () => conversations.live(subject.goalSessionId) !== undefined,
              )
            : subject._tag === "import"
              ? importer.holds(subject.importId)
              : Effect.succeed(false),
        ),
      );

    return handlers.handleAll({
      /**
       * Confirms a session is still good, and says where the picker may look.
       *
       * The guard has already resolved the bearer by the time this runs, so reaching
       * the body at all is the answer. It exists because the web app keeps its token in
       * `localStorage` and has to distinguish "still signed in" from "this token is
       * stale" on a reload, and guessing from a cached screen is how an app shows an
       * operator a target list that is no longer theirs.
       */
      probe: () =>
        Effect.map(SessionActor, (actor) => ({
          sessionId: actor.sessionId,
          issuedAt: actor.issuedAt,
          expiresAt: actor.expiresAt,
          workspaceRoot: config.workspaceRoot,
          huntRoot: fleet.paths.huntRoot,
        })),

      /** Signing out ends the request's own session: its stored row goes (round "lan"). */
      signOut: () =>
        Effect.flatMap(SessionActor, (actor) =>
          sessions
            .end(actor.sessionId)
            .pipe(Effect.as({ signedOut: true } as const)),
        ),

      /** The web app's error reporting, or `null` when this server reports none. */
      errorReporting: () => Effect.succeed(config.errorReporting ?? null),

      /** Every registered target, archived ones included, with real availability. */
      targets: () => summaries().pipe(Effect.orDie),

      /** What waits for the operator on one target, across its goals (round needsyou). */
      needsYou: Effect.fn(function* ({ params }) {
        const row = yield* openableTarget(fleet, params.targetId);
        const asked = yield* askedOn(row.targetId);
        const read = yield* withTargetStore(stores, row.targetId, (store) =>
          needsYouViewOf(store, row.targetId, asked),
        ).pipe(Effect.orDie);
        return { ...read, goals: read.goals.map(goalView) };
      }),

      /**
       * How much waits on each available target (round needsyou). One file after another: a
       * list's numbers are not worth holding every engagement's database open at once for. A
       * target that cannot be read is left out, and the others are answered.
       */
      needsYouCounts: Effect.fn(function* () {
        const targets: { targetId: string; waiting: number }[] = [];
        for (const target of yield* summaries().pipe(Effect.orDie)) {
          if (!target.available) continue;
          const asked = yield* askedOn(target.id);
          const waiting = yield* withTargetStore(stores, target.id, (store) =>
            needsYouCountOf(store, target.id, asked),
          ).pipe(Effect.option);
          if (Option.isSome(waiting))
            targets.push({ targetId: target.id, waiting: waiting.value });
        }
        return { targets };
      }),

      /**
       * Opens one target and reads what its own database holds.
       *
       * The order is the point of this handler, and each step rules out the next step's
       * ambiguity:
       *
       * 1. **The id, before any path exists.** `isTargetId` is the only gate on a string
       *    that is about to become a directory name, and it runs here so nothing — not
       *    even a `stat` — is attempted against whatever arrived in the URL.
       * 2. **The registry.** A well-formed id nothing is registered under is a `404`
       *    naming the id, which is what a stale deep link deserves.
       * 3. **Availability, from the same check the rail uses.** {@link describeTarget}
       *    answers the filesystem and the schema questions, and an unavailable target is
       *    refused with *that* reason and *that* sentence. The list and this route cannot
       *    disagree about why a target will not open, because there is one check.
       * 4. **Then, and only then, a file is opened** — through the resolver, keyed by this
       *    target, borrowed for the length of the read and returned when it finishes.
       *
       * Step 4 can still fail: the registry can change between step 3 and step 4, and
       * `huntFileFor` re-checks. That race is reported as `schema_unavailable` with the
       * resolver's own words rather than as a `500`, because from the operator's seat it
       * is the same situation step 3 reports, discovered a moment later.
       *
       * A `DatabaseError` from the *read* is a different thing and is a defect: the file
       * opened, migrated and then failed to answer `SELECT COUNT(*)`. Nothing an operator
       * can do with that belongs on this screen.
       */
      target: Effect.fn(function* ({ params }) {
        const targetId = params.targetId;
        if (!isTargetId(targetId)) {
          return yield* new TargetNotFound({
            reason: "invalid_target_id",
            targetId,
            detail:
              "a target id is 1-64 characters of lowercase a-z, 0-9, '-' or '_', starting with a letter or digit; this cannot name a target",
          });
        }

        const row = yield* fleet.target(targetId).pipe(Effect.orDie);
        if (row === undefined) {
          return yield* new TargetNotFound({
            reason: "unknown_target",
            targetId,
            detail: `no target '${targetId}' is registered on this server`,
          });
        }

        const target = yield* describeTarget(fleet, row).pipe(Effect.orDie);
        if (!target.available) {
          return yield* new TargetUnavailable({
            // `describeTarget` sets a reason whenever it sets `available: false`; the
            // fallback keeps the two in step without a non-null assertion.
            reason: target.unavailableReason ?? "schema_unavailable",
            targetId,
            detail: target.detail,
          });
        }

        const counts = yield* withTargetStore(stores, targetId, (store) =>
          store.counts(),
        ).pipe(
          Effect.catchTag("FleetError", (error) =>
            Effect.fail(
              new TargetUnavailable({
                reason:
                  error.reason === "unknown_target"
                    ? "database_missing"
                    : "schema_unavailable",
                targetId,
                detail: error.detail,
              }),
            ),
          ),
          Effect.catchTag("DatabaseError", Effect.die),
          Effect.catchTag("StoredRowError", Effect.die),
        );

        const recoveries = yield* withTargetStore(stores, targetId, (store) =>
          store.recentRecoveries(),
        ).pipe(Effect.orDie);

        return {
          target,
          // Field by field rather than by spreading the store's own shape. The contract
          // and the store are allowed to diverge — the store counts tables, the contract
          // describes a screen — and this is where a divergence becomes a compile error
          // instead of a silently missing number.
          counts: {
            goals: counts.goals,
            intents: counts.intents,
            attempts: counts.attempts,
            unsettledAttempts: counts.unsettledAttempts,
            observations: counts.observations,
            assets: counts.assets,
            // Off the scope ladder's one read, so the rail's badge is the graph's figure.
            uncoveredAssets: yield* withTargetStore(stores, targetId, (store) =>
              store.assetsWithScope(targetId),
            ).pipe(
              Effect.map(
                (assets) =>
                  assets.filter((each) => each.scope.by._tag === "default")
                    .length,
              ),
              Effect.orDie,
            ),
            events: counts.events,
            waitingConstraints: yield* withTargetStore(
              stores,
              targetId,
              (store) => store.waitingConstraintCount(targetId),
            ).pipe(Effect.orDie),
            findings: yield* withTargetStore(stores, targetId, (store) =>
              store.findingsForTarget(targetId),
            ).pipe(Effect.map(liveFindingCount), Effect.orDie),
          } satisfies TargetCounts,
          recoveries: recoveries.map((recovery) => ({
            attemptId: recovery.attempt_id,
            intentId: recovery.intent_id,
            goalId: recovery.goal_id,
            status: recovery.status,
            disposition: recovery.disposition,
            observedStatus: recovery.observed_status,
            detail: recovery.detail,
            reconciledAt: recovery.last_reconciled_at,
          })),
        };
      }),

      /**
       * Registers a target, migrates its file, and reports what that produced.
       *
       * The order is: check the folder with the picker's own rules, derive and check the
       * id, refuse a folder that cannot host this target at all, refuse a folder that is
       * already somebody's target, register, migrate, then describe. The folder is
       * checked *first* so a permission problem is reported as a permission problem
       * rather than as a failed registration — that is the dialog's "that folder cannot
       * be read" state, and it must not be reachable only after a row has been written.
       *
       * A failed migration is **not** an error here. The row stays, the target is listed
       * as unavailable with the failure text, and its neighbours keep serving. That is
       * the fleet's partial-failure policy, ratified for creation; the reasoning is
       * recorded on `persistence/fleet.ts`.
       */
      createTarget: Effect.fn(function* ({ payload }) {
        const workspacePath = yield* checkedDirectory({
          root: config.workspaceRoot,
          path: payload.workspacePath,
        });

        const targetId = toTargetId(payload.name);
        if (targetId === undefined) {
          return yield* new TargetRefused({
            reason: "invalid_name",
            targetId: payload.name,
            // A sentence, capitalised: it is shown to the operator after a lead-in of its
            // own ("That name cannot be used."), and a lower-case fragment there read as
            // a fragment of someone else's sentence.
            detail:
              "A target's name becomes a directory name: it needs at least one letter or digit, and only a-z, 0-9, '-' and '_' are kept",
          });
        }

        /*
         * A workspace folder that would hold this target's own fleet directory.
         *
         * **Refused here because every session on such a target is refused later.** The
         * target's data lives at `fleet.paths.targetDirectory(targetId)`, and every
         * non-worker role directory — a planner round's, a goal agent's, a scope
         * import's — is made under it. `roleDirectory` (`harness/roleDirectory.ts`) refuses
         * a role directory inside the workspace, for the reason recorded there: a worker
         * that can reach a planner's directory can read and tamper with its machinery. So a
         * folder that contains this target's fleet directory
         * produces a target that cannot plan, cannot converse and cannot import — the
         * operator finds out one session at a time, starting with whichever they open
         * first, and nothing they do on the target changes the answer.
         *
         * **The containment test is `isWithin`, imported from `harness/roleDirectory.ts`**, not a
         * prefix comparison written here. The two checks are one question asked at two
         * moments, and the failure mode of two implementations is a folder that passes
         * creation and fails every session — exactly what this refusal exists to stop.
         * `isWithin` also resolves symlinks, which a second implementation would have
         * got wrong first.
         *
         * **Only this direction is refused.** A workspace *inside* the fleet root is a
         * supported layout and the scope fixture uses it (`fixture/scopeFixture.ts`
         * nominates `<hunt root>/workspaces/<id>`): the role directories are siblings of
         * the workspace there, not inside it, and every session starts. What is refused
         * is exactly `dataDirectory` and the folders above it: a workspace above the fleet
         * root (the reported case), the fleet root itself, and the two folders inside the
         * fleet root that still hold this target's data — `<root>/targets` and
         * `<root>/targets/<id>`. "Inside the fleet root" is neither the test nor a
         * description of it, and the refusal's own sentence must not claim it is.
         *
         * **Here and not in `fleet.register`, on layering rather than on the fixtures.**
         * The registry stores a workspace path; it does not own the rule that relates one
         * to the fleet layout, and the rule needs `targetDirectory(targetId)`, which is
         * the registry's own layout being compared against its caller's argument.
         * `createTarget` is the only production caller of `register`, and `workspace_path`
         * is write-once, so the only path that can record a doomed workspace is the one
         * checked here. It is *not* true that a check in `register` would refuse the
         * fixtures: `fixture/scopeFixture.ts` nominates `<hunt root>/workspaces/<id>`,
         * which this check allows, and `spike/persistenceProof.ts` registers with no
         * `workspacePath` at all. The reason is the layering, and the fixtures are
         * evidence about neither.
         */
        const dataDirectory = fleet.paths.targetDirectory(targetId);
        const fleetInside = yield* Effect.try({
          try: () => isWithin(workspacePath, dataDirectory),
          // A path that cannot be resolved refuses rather than permits, as it does for a
          // role directory: "cannot tell whether it is inside" must not read as "is not".
          catch: (cause) =>
            new TargetRefused({
              reason: "workspace_contains_fleet_root",
              targetId,
              detail: `${workspacePath} could not be compared with ${dataDirectory}, the directory this server would record this target in (${String(cause)}); refusing rather than registering a target whose sessions may all be refused later`,
            }),
        });
        if (fleetInside) {
          /*
           * The sentence says what was tested, which is **not** "inside the fleet root".
           *
           * The test is containment of this target's own directory, and the three shapes
           * that fire it do not share a simpler description: a folder above the fleet
           * root (the reported case) *contains* it, `<root>/targets` is *inside* it, and
           * the fleet root itself *is* it. The first wording said "contains this server's
           * fleet root" and advised "pick a folder outside" it, so on the reported case it
           * advised the folder it had just refused, on `<root>/targets` it asserted
           * something false, and on the fleet root it said that root contains itself. Both
           * halves are now stated against `dataDirectory`, which is the thing compared.
           *
           * The advice is necessary *and* sufficient, where "outside the fleet root" was
           * neither: the refused set is exactly `dataDirectory` and its ancestors, so a
           * folder elsewhere inside the root — `<root>/workspaces/<id>`, which the scope
           * fixture uses and which this check deliberately allows — is named as fine. The
           * `HUNT_ROOT` clause is correct for every case and is kept as it was.
           */
          return yield* new TargetRefused({
            reason: "workspace_contains_fleet_root",
            targetId,
            detail: `${workspacePath} is ${dataDirectory} — the directory this server would record this target in — or one of the folders above it, so that directory would sit inside the very folder where this target's workers run. Every planner, goal and import session runs in a directory under ${dataDirectory}, and one that sits inside the workspace is refused, so the target could be created and then do nothing. Pick a folder that is neither ${dataDirectory} nor one of the folders above it — a folder elsewhere, such as ${fleet.paths.configDir}/workspaces/${targetId}, is fine — or restart this server with HUNT_ROOT set outside the folder you want to use`,
          });
        }

        const registered = yield* fleet.targets().pipe(Effect.orDie);
        const holder = registered.find(
          (row) => row.workspacePath === workspacePath,
        );
        if (holder !== undefined) {
          return yield* new TargetRefused({
            reason: "duplicate_workspace",
            targetId: holder.targetId,
            detail: `${workspacePath} is already registered as '${holder.name}'`,
          });
        }
        if (registered.some((row) => row.targetId === targetId)) {
          return yield* new TargetRefused({
            reason: "duplicate_target",
            targetId,
            detail: `a target is already registered under the id '${targetId}'; an id names a directory of recorded evidence and is never reused`,
          });
        }

        const row = yield* fleet
          .register({
            targetId,
            name: payload.name,
            scopeNote: payload.scopeNote,
            workspacePath,
          })
          .pipe(
            // `register` re-checks the id and the duplicate, so these are races rather
            // than the common path: two dialogs submitted at once. Reported as the same
            // refusals the checks above would have given.
            Effect.catchTag("FleetError", (error) =>
              error.reason === "duplicate_target"
                ? new TargetRefused({
                    reason: "duplicate_target",
                    targetId,
                    detail: error.detail,
                  })
                : error.reason === "invalid_target_id"
                  ? new TargetRefused({
                      reason: "invalid_name",
                      targetId,
                      detail: error.detail,
                    })
                  : Effect.die(error),
            ),
            Effect.catchTag("DatabaseError", Effect.die),
          );

        yield* fleet.migrateTarget(targetId).pipe(Effect.orDie);
        /*
         * Its agent definitions folder (A10, bug-forge D): `<workspace>/agent_definitions/`
         * filled in, its `agents/` seeded with bit's default definitions when it holds no
         * `.md` file, and scanned, so the import below and the first goal have their agents
         * with no setup. A folder bit cannot use is said in Target settings › Agents, and
         * the target is created anyway: every session needing an agent is refused by name.
         */
        yield* initialiseAgents(fleet, stores, targetId).pipe(
          Effect.catchCause((cause) =>
            Effect.logError(
              "a new target's agent definitions folder could not be prepared",
              { targetId, cause },
            ),
          ),
        );
        const target = yield* describeTarget(fleet, row).pipe(Effect.orDie);

        /*
         * The import, when links were given — and nothing else, ever.
         *
         * **This is the point where D13's load-bearing property is kept or lost.**
         * Creating a target starts no hunt: no goal, no intent, no attempt, no run. The
         * operator's review of what the importer wrote is the only control on a scope
         * scraped off a page they did not author, and that review is a real step only
         * because there is a genuine gap between the import finishing and the first
         * execution starting. Anything added here that began work — a default goal, an
         * auto-run, a "start hunting" affordance — would close that gap, and the review
         * would have to become an explicit confirmation step first.
         *
         * What is started is one agent session whose entire tool surface is three writes
         * to this target's scope and estate. It cannot test anything.
         */
        const started = yield* importer.start({
          targetId,
          targetName: payload.name,
          workspacePath,
          links: payload.programLinks ?? [],
          ...(payload.importModel === undefined
            ? {}
            : { choice: payload.importModel }),
        });
        return {
          target,
          scopeImport:
            started._tag === "started"
              ? {
                  importId: started.importId,
                  harnessInstanceId: started.harnessInstanceId,
                  model: started.model,
                }
              : null,
          importDetail: started._tag === "refused" ? started.detail : null,
        };
      }),

      /**
       * Lists one folder inside the configured root.
       *
       * The query parameter is optional and absent means the root, which is what the
       * dialog asks for when it opens. Every refusal comes straight from `folders.ts`;
       * nothing is softened here.
       */
      folders: ({ query }) =>
        listFolder({
          root: config.workspaceRoot,
          ...(query.path === undefined ? {} : { path: query.path }),
        }),

      /**
       * Starts a run against one target, and answers without waiting for it.
       *
       * The checks before the supervisor is asked are the *same* checks `target` runs,
       * in the same order and with the same words: a string that cannot name a target, a
       * well-formed id nothing is registered under, and a target the filesystem or the
       * schema says cannot be opened. Writing to a target has to be refused for exactly
       * the reasons reading it is refused, or the compose box and the rail disagree about
       * whether an engagement can be worked on.
       *
       * The engagement's own folder is where the harness session runs. It is read from the
       * registry row rather than taken from the request — the folder is a fact about the
       * target, recorded when the operator picked it — and a target registered without one
       * falls back to the picker's root, which is the only other directory this server has
       * been told it may look at.
       *
       * Everything after that belongs to {@link RunSupervisor}: by the time it returns,
       * the attempt row,
       * the harness session, the credential and the prompt are all in place, with a fiber
       * in the server's own scope owning the rest. This handler has no part in how the
       * run ends.
       *
       * **"Run at most (whole target)".** A start past the target's cap is refused
       * `target_at_capacity`, naming what runs (goal port W1). The guard is in the
       * supervisor rather than here, because it has to hold for every caller and because it
       * keys off what is actually running rather than off rows saying so. Each attempt works
       * in a folder of its own inside the target's, so two of them never share a cwd.
       *
       * **The harness and the model are the operator's now, and both are optional.**
       * Passed through verbatim rather than validated here: whether an instance can be run
       * on is the resolver's answer (`harness_not_ready`, naming what it said) and whether
       * a model exists is the harness's, and a second copy of either check in this handler
       * would be a second thing to keep in step. Absent means the server's own default
       * instance and that instance's default model, and the response says which were used
       * either way — so a client that sends neither still gets provenance back.
       */
      startRun: Effect.fn(function* ({ params, payload }) {
        const row = yield* openableTarget(fleet, params.targetId);
        const started = yield* supervisor.start({
          targetId: row.targetId,
          workspace: row.workspacePath ?? config.workspaceRoot,
          // A target without a folder runs in the root itself, as before (goal port W1).
          targetFolder: row.workspacePath !== undefined,
          // The intent to claim. Everything the run is *about* — the prompt, the goal, the
          // question — comes from that intent, which is why none of them is below.
          intentId: payload.intentId,
          ...(payload.instanceId === undefined
            ? {}
            : { instanceId: payload.instanceId }),
          ...(payload.model === undefined ? {} : { model: payload.model }),
          // Forwarded as sent and resolved by the supervisor against the model's own
          // descriptors, not here: this route has no harness and so cannot know what the
          // named model offers. Absent stays absent, which is how a harness is told to
          // apply its own default rather than one we chose for it.
          ...(payload.modelOptions === undefined
            ? {}
            : { modelOptions: payload.modelOptions }),
          title: `bit: ${row.name}`,
        });
        return started;
      }),

      /**
       * Stops one run.
       *
       * The target id in the path is checked against the run the supervisor is holding
       * rather than used to find it. Attempt ids are unique across targets, so the path
       * does not need it to resolve the run — but a stop aimed at the wrong target is a
       * mistake worth refusing rather than silently honouring, because the two ids
       * together are what a browser tab believes it is looking at.
       */
      stopRun: Effect.fn(function* ({ params, payload }) {
        /*
         * Whether the goal agent's stop request, approved by the operator, stopped it first
         * (slice 6a fix 4, L4): the first stop recorded on an attempt is its stop, so this
         * one and its reason were not recorded, and the operator is told rather than left
         * to think their own reason is on the attempt.
         */
        const approvedAgentStop = Effect.gen(function* () {
          const found = yield* withTargetStore(
            stores,
            params.targetId,
            (store) =>
              Effect.gen(function* () {
                const attempt = yield* store.loadAttempt(
                  params.attemptId,
                  params.targetId,
                );
                const actionId = goalAgentStopAction(
                  attempt?.stop_reason ?? null,
                );
                if (attempt === undefined || actionId === undefined)
                  return undefined;
                return yield* store.criticalAction(actionId);
              }),
          );
          return found?.settledAt ?? found?.claimedAt ?? undefined;
        }).pipe(Effect.orElseSucceed(() => undefined));
        /*
         * Why a parked attempt's stop did nothing (F6c fix 1, n3), in words that fit: it
         * was stopped already, its stop could not be recorded, or it is parked no more.
         * `undefined` for an attempt that was never parked — the running-attempt refusal
         * stands — and when the row cannot be read.
         */
        const notStoppedAsParked = withTargetStore(
          stores,
          params.targetId,
          (store) =>
            Effect.gen(function* () {
              const attempt = yield* store.loadAttempt(
                params.attemptId,
                params.targetId,
              );
              if (attempt === undefined) return undefined;
              const intent = yield* store.intent(attempt.intent_id);
              return intent === undefined
                ? undefined
                : parkedStopRefusal(attempt, intent);
            }),
        ).pipe(Effect.orElseSucceed(() => undefined));
        const parkedStop = Effect.flatMap(
          fleet
            .target(params.targetId)
            .pipe(Effect.orElseSucceed(() => undefined)),
          (row) =>
            row === undefined
              ? Effect.succeed(undefined)
              : supervisor.stopParked({
                  targetId: params.targetId,
                  attemptId: params.attemptId,
                  reason: payload?.reason,
                  workspace: row.workspacePath ?? config.workspaceRoot,
                  targetFolder: row.workspacePath !== undefined,
                  title: `bit: ${row.name}`,
                }),
        );
        const stopped = yield* supervisor
          .stop(params.attemptId, payload?.reason)
          .pipe(
            Effect.catchTag("RunRefused", (refused) =>
              refused.reason !== "unknown_attempt"
                ? Effect.fail(refused)
                : // Nothing runs under it, yet it may be a worker parked on its report
                  // (findings loop F6c): its stop is recorded and its claim released.
                  Effect.flatMap(parkedStop, (parked) =>
                    parked !== undefined
                      ? Effect.succeed(parked)
                      : Effect.flatMap(
                          Effect.all({
                            approvedAt: approvedAgentStop,
                            parkedWords: notStoppedAsParked,
                          }),
                          ({ approvedAt, parkedWords }) =>
                            Effect.fail(
                              approvedAt === undefined
                                ? parkedWords === undefined
                                  ? refused
                                  : // It was parked, so nothing "runs under it" (n3).
                                    new RunRefused({
                                      reason: "unknown_attempt",
                                      detail: parkedWords,
                                    })
                                : new RunRefused({
                                    reason: "unknown_attempt",
                                    // The time is the browser's to say, in its own zone.
                                    detail:
                                      "This worker was already stopped at the goal agent's request, with your approval. Nothing more was stopped, and your reason was not recorded.",
                                    alreadyStoppedAtGoalAgentRequest:
                                      approvedAt,
                                  }),
                            ),
                        ),
                  ),
            ),
          );
        if (stopped.targetId !== "" && stopped.targetId !== params.targetId) {
          return yield* new RunRefused({
            reason: "unknown_attempt",
            detail: `${params.attemptId} is running against target '${stopped.targetId}', not '${params.targetId}'`,
          });
        }
        const approvedAt = yield* approvedAgentStop;
        return approvedAt === undefined
          ? stopped
          : { ...stopped, alreadyStoppedAtGoalAgentRequest: approvedAt };
      }),

      /** Every run this process is supervising. See the contract for why it is not scoped. */
      runs: () => supervisor.running,

      /**
       * Which harnesses this server configures, ready or not.
       *
       * Straight off the resolver, which settled the list when the layer was built: it is
       * configuration plus what this process observed bringing each one up, so there is
       * nothing to ask and no failure mode.
       *
       * **Unusable instances are included, with their reason.** `isReady` decides the
       * `ready` flag and nothing filters on it, which is the point: a picker that dropped
       * a configured harness would leave an operator with no way to find out why it is
       * missing. The `reason` is the harness's own sentence about why it would not start.
       */
      /**
       * Which model an import would run on right now (D15).
       *
       * **The rule runs here and only here**, over `harnesses.instances` — the catalogue
       * this server actually observed when it built them. `modelOption.ts`'s doctrine is
       * why it is not a constant the browser holds: a descriptor is observed at build and
       * replaced wholesale on rebuild, so a model id compiled into the create-target screen
       * would outlive the catalogue entry it names and keep offering a choice the server
       * could not honour. The picker preselects this answer instead of deriving its own,
       * which is also what keeps the screen and the import from disagreeing about what the
       * default is.
       */
      importerModel: () => {
        const choice = chooseImporterModel(harnesses.instances);
        return choice === undefined
          ? Effect.fail(
              new ImporterModelUnavailable({
                reason: "no_harness",
                detail:
                  "no agent harness on this server is ready, so there is no catalogue to resolve a model against and no import can run",
              }),
            )
          : Effect.succeed(choice);
      },

      /**
       * The agents an importer conversation can run as on this target, as the chip lists
       * them: this target's definitions whose role the importer's session admits.
       */
      agents: Effect.fn(function* ({ params }) {
        const row = yield* openableTarget(fleet, params.targetId);
        const agents = yield* withTargetStore(stores, row.targetId, (store) =>
          importerAgentsFor(store, row.targetId),
        ).pipe(Effect.orDie);
        return { agents, defaultAgentId: DEFAULT_AGENT_ID };
      }),

      /**
       * Starts one import against a target that already exists.
       *
       * The Auto-load page's write, and `createTarget`'s import step lifted out of it: the
       * same `importer.start`, on the same inputs, so an import started here is
       * indistinguishable from one started at creation. What changed is only who asks and
       * when — the operator, from the Scope page, with the target open.
       *
       * The target is checked with {@link openableTarget}, the check every other write to a
       * target's database goes through, so this refuses for the reasons reading the target
       * does. Empty links are answered as a refusal *value*, not passed through: the
       * importer's own answer to none is `none`, which on the create path means "nothing was
       * asked for" and here would be a click that appears to do nothing.
       *
       * D13 holds, for the same reason it does on `createTarget`: this starts one session
       * whose only tools write scope entries and assets. No goal, no intent, no attempt.
       */
      startScopeImport: Effect.fn(function* ({ params, payload }) {
        const row = yield* openableTarget(fleet, params.targetId);
        const links = payload.programLinks;
        if (links.length === 0) {
          return {
            scopeImport: null,
            importDetail:
              "no program links were given, so there was nothing to read",
          };
        }
        const started = yield* importer.start({
          targetId: row.targetId,
          targetName: row.name,
          workspacePath: row.workspacePath ?? null,
          links,
          ...(payload.importModel === undefined
            ? {}
            : { choice: payload.importModel }),
        });
        return {
          scopeImport:
            started._tag === "started"
              ? {
                  importId: started.importId,
                  harnessInstanceId: started.harnessInstanceId,
                  model: started.model,
                }
              : null,
          importDetail: started._tag === "refused" ? started.detail : null,
        };
      }),

      /**
       * One import's progress, for the "Loading the scope" panel.
       *
       * The id is checked against the target before anything is looked up, and an import
       * belonging to another target is `unknown_import` rather than returned — the
       * registry is keyed by import id alone, so this route is the only thing that keeps
       * one target's panel from reading another's receipt.
       */
      scopeImport: Effect.fn(function* ({ params }) {
        return yield* readImport(params.targetId, params.importId, (importId) =>
          importer.view(importId),
        );
      }),

      /**
       * The harness sessions this target's imports have run on, newest first.
       *
       * The tallies come from the target's own file, counted on read (`0024`); `running` is
       * the one field this process answers itself, from the live registry. A session counts
       * as running if **any** of its runs is: the figure is for the session, and a session
       * continued under a fresh import id is still one session.
       *
       * The registry is keyed by import id and `readImport` checks an id against its target
       * before answering. This does not need that check: the ids it asks about were read off
       * this target's own rows, so they cannot belong to another.
       */
      importerSessions: Effect.fn(function* ({ params }) {
        const row = yield* openableTarget(fleet, params.targetId);
        const sessions = yield* withTargetStore(stores, row.targetId, (store) =>
          store.importSessions(row.targetId),
        ).pipe(Effect.orDie);
        // Asked of the harness, after the rows and never instead of them: this never fails
        // and is held to a short budget, so a harness that is down costs the list its
        // titles and nothing else. `import/importerTitle.ts` says why the list waits at all.
        const titles = yield* importerSessionTitles({
          resolver: harnesses,
          sessions,
        });
        return {
          sessions: yield* Effect.forEach(sessions, (session) =>
            Effect.map(
              Effect.forEach(session.importIds, (importId) =>
                importer.view(importId),
              ),
              (views) => ({
                sessionId: session.harnessSessionId,
                harnessInstanceId: session.harnessInstanceId,
                model: session.model,
                ...(session.modelOptions === null ||
                session.modelOptions.length === 0
                  ? {}
                  : { modelOptions: session.modelOptions }),
                openedAt: session.openedAt,
                title: titles.get(session.harnessSessionId) ?? null,
                running: views.some((view) => view?.status === "running"),
                endedAt: session.endedAt,
                endedReason: session.endedReason,
                importId: session.latestImportId,
                agentId: session.agentId,
                tally: {
                  entriesIn: session.entriesIn,
                  entriesOut: session.entriesOut,
                  assets: session.assets,
                },
              }),
            ),
          ),
        };
      }),

      /**
       * Opens a conversation with the importer, its first turn the operator's message.
       *
       * **Not `startScopeImport` with empty links**, which that route answers "nothing was
       * asked for". The operator's message is what was asked for here, and the importer's
       * `start` treats it so (the importer conversation design, S3.4). The model pick is
       * passed exactly as `startScopeImport` passes it.
       */
      openImporterConversation: Effect.fn(function* ({ params, payload }) {
        const row = yield* openableTarget(fleet, params.targetId);
        // The target first, so a request for one this server does not hold is a 404 before
        // a byte of its body is read.
        const { draft, uploads } = yield* messageWithFiles(
          payload,
          ImporterConversationDraft,
          uploadLimitsOf(config),
        );
        /*
         * The agent the chip chose, resolved here where its id was read, so one this server
         * does not define is refused before anything is opened — never quietly opened as the
         * default. Its authority is checked by the importer's `startWith`, on every open path.
         */
        const agent =
          draft.agentId === undefined ? undefined : agentById(draft.agentId);
        if (draft.agentId !== undefined && agent === undefined) {
          return yield* new ImporterConversationRefused({
            reason: "agent_unavailable",
            detail: unknownAgentDetail(draft.agentId),
          });
        }
        return yield* importer.converse({
          targetId: row.targetId,
          targetName: row.name,
          workspacePath: row.workspacePath ?? null,
          text: draft.text,
          ...(agent === undefined ? {} : { agent }),
          ...(uploads.length === 0 ? {} : { uploads }),
          ...(draft.importModel === undefined
            ? {}
            : { choice: draft.importModel }),
        });
      }),

      /**
       * Says something to one import's session (S3).
       *
       * The target is checked first, as every route here checks it; the import is checked
       * against the target by the importer, which reads its row from this target's own file
       * — so an id belonging to another target is `unknown_import`, never delivered.
       */
      sendImporterMessage: Effect.fn(function* ({ params, payload }) {
        const row = yield* openableTarget(fleet, params.targetId);
        const { draft, uploads } = yield* messageWithFiles(
          payload,
          ImporterMessageDraft,
          uploadLimitsOf(config),
        );
        return yield* importer.send({
          targetId: row.targetId,
          importId: params.importId,
          text: draft.text,
          ...(uploads.length === 0 ? {} : { uploads }),
          ...(draft.urgency === undefined ? {} : { urgency: draft.urgency }),
        });
      }),

      /**
       * Stops the turn running in one import's session, and keeps the conversation (A6 F5).
       *
       * The target is checked here and the import inside the importer, against this target's
       * own file, as a message is: an id of another target is a `404`, never stopped. Not
       * `stopScopeImport`, which ends the import's authority; this leaves it open.
       */
      stopImporterTurn: Effect.fn(function* ({ params }) {
        const row = yield* openableTarget(fleet, params.targetId);
        return yield* importer.stopTurn({
          targetId: row.targetId,
          importId: params.importId,
        });
      }),

      /**
       * Stops one sub-agent of one import's session (A7-S, E7). The target is checked here
       * and the import inside the importer, as a Stop's are: a call id is only ever looked
       * up in the session of an import this target holds.
       */
      stopImporterSubagent: Effect.fn(function* ({ params }) {
        const row = yield* openableTarget(fleet, params.targetId);
        return yield* importer.stopSubagent({
          targetId: row.targetId,
          importId: params.importId,
          callId: params.callId,
        });
      }),

      /** E7's Stop all for one import's session (A7-S), checked as a Stop is. */
      stopImporterAll: Effect.fn(function* ({ params }) {
        const row = yield* openableTarget(fleet, params.targetId);
        return yield* importer.stopAll({
          targetId: row.targetId,
          importId: params.importId,
        });
      }),

      /**
       * Answers the question one import's agent is waiting on (A7-Q). The target is checked
       * here and the import inside the importer, as a Stop's are.
       */
      answerImporterQuestion: Effect.fn(function* ({ params, payload }) {
        const row = yield* openableTarget(fleet, params.targetId);
        return yield* importer.answerQuestion({
          targetId: row.targetId,
          importId: params.importId,
          questionId: params.questionId,
          answers: payload.answers,
        });
      }),

      /**
       * Dismisses the question one import's agent is waiting on (A7-Q): the agent is told the
       * operator declined. Checked as an answer is.
       */
      dismissImporterQuestion: Effect.fn(function* ({ params }) {
        const row = yield* openableTarget(fleet, params.targetId);
        return yield* importer.dismissQuestion({
          targetId: row.targetId,
          importId: params.importId,
          questionId: params.questionId,
        });
      }),

      /**
       * Whether a turn, or background work, is running in one import's session (A6 U6). The
       * target is checked here and the import inside the importer, as a Stop's are.
       */
      importerActivity: Effect.fn(function* ({ params }) {
        const row = yield* openableTarget(fleet, params.targetId);
        return yield* importer.activity({
          targetId: row.targetId,
          importId: params.importId,
        });
      }),

      /**
       * How full one import's context window is (A6 U9). The target is checked here and the
       * import inside the importer, as its activity's are.
       */
      importerContext: Effect.fn(function* ({ params, query }) {
        const row = yield* openableTarget(fleet, params.targetId);
        return yield* importer.context({
          targetId: row.targetId,
          importId: params.importId,
          breakdown: query.breakdown === "1",
        });
      }),

      /**
       * One import session's conversation, replayed from the harness (S6).
       *
       * The target is checked here and the import inside the importer — which reads the row
       * from this target's own file — so a stale deep link, or an id belonging to another
       * target, is a `404` rather than a `200` about somebody else's session. After that
       * this route **cannot fail**: every way of having no prose is one of
       * `ImporterConversationSource`'s five answers with a sentence, and for a session last
       * opened weeks ago "the harness has deleted it" is the expected answer rather than a
       * fault.
       *
       * Three things it says that no other route can. `live` is whether *this process* holds
       * the session. `continuation` is whether the next message will continue it, resume it,
       * open a new one, or be refused — asked of the harness, with the same function `send`
       * acts on, so the composer this enables is one that will work. And `source: "absent"`
       * is an import whose session was never created, which is a different fact from a
       * conversation whose words are gone.
       */
      /**
       * Moves one import's session onto another model of its harness (A6 F4).
       *
       * The target is checked here and everything else in the importer, which reads the
       * import's row from this target's own file: an id of another target is a `404`, and a
       * model outside the row's harness instance's catalogue is refused before the harness
       * is asked anything.
       */
      switchImporterModel: Effect.fn(function* ({ params, payload }) {
        const row = yield* openableTarget(fleet, params.targetId);
        return yield* importer.switchModel({
          targetId: row.targetId,
          importId: params.importId,
          model: payload.model,
          ...(payload.modelOptions === undefined
            ? {}
            : { modelOptions: payload.modelOptions }),
        });
      }),

      /**
       * One stored upload's bytes, for an attachment a replay drew with its path only (A6
       * U13). `readStoredUpload` re-derives the path inside this target's own directory and
       * serves nothing it cannot: the path came out of a transcript, so it is a request,
       * never an address. Read off disk once per request, under the per-file cap.
       *
       * Every answer is `X-Content-Type-Options: nosniff`, so a browser opening the bytes
       * never second-guesses `application/octet-stream` into something it would run — the
       * agent works in that folder and can put anything there.
       */
      uploadedFile: Effect.fn(function* ({ params, query }) {
        yield* HttpEffect.appendPreResponseHandler((_request, response) =>
          Effect.succeed(
            HttpServerResponse.setHeader(
              response,
              "x-content-type-options",
              "nosniff",
            ),
          ),
        );
        const row = yield* openableTarget(fleet, params.targetId);
        const read = readStoredUpload(
          fleet.paths.targetDirectory(row.targetId),
          query.path,
          uploadLimitsOf(config).maxFileBytes,
        );
        if (read._tag === "refused") {
          return yield* new UploadedFileRefused({
            reason: read.reason,
            detail: read.detail,
          });
        }
        return read.bytes;
      }),

      importerMessages: Effect.fn(function* ({ params }) {
        const row = yield* openableTarget(fleet, params.targetId);
        /*
         * The import's own row, read here rather than inside the importer.
         *
         * `transcript`'s arrangement one route up, and for its two reasons. It is where the
         * harness session id and the pinned instance live, which is what the read needs. And
         * it is what tells an import this target does not hold — a genuine mistake, refused —
         * from an import whose prose is gone, which is the *normal* end state of anything old
         * enough and answers `200` with a sentence. The row also carries a third thing
         * neither of those is: `confirmedAt`, which is null for an import whose session was
         * never created, where nothing was ever said.
         */
        const session = yield* withTargetStore(stores, row.targetId, (store) =>
          store.importSession(params.importId),
        ).pipe(Effect.orDie);
        if (session === undefined || session.targetId !== row.targetId) {
          return yield* new ScopeImportNotFound({
            reason: "unknown_import",
            importId: params.importId,
            detail: `no scope import '${params.importId}' is recorded on target '${row.targetId}', so there is no conversation to read`,
          });
        }
        return yield* importer.replay({
          targetId: row.targetId,
          importId: params.importId,
          recorded: {
            harnessSessionId: session.harnessSessionId,
            harnessInstanceId: session.harnessInstanceId,
            endedReason: session.endedReason,
            endedAt: session.endedAt,
            confirmedAt: session.confirmedAt,
            agentId: session.agentId,
          },
        });
      }),

      /**
       * Stops one import, keeping everything it has already written.
       *
       * The same target check, and the same refusal for an import of another target: a
       * stop is a mutation, and a route that would stop any import given its id would let
       * one target's screen reach into another's work.
       */
      stopScopeImport: Effect.fn(function* ({ params }) {
        return yield* readImport(params.targetId, params.importId, (importId) =>
          importer.stop(importId),
        );
      }),

      /** The server's briefing ceiling, for the settings pages to show read-only. */
      briefingCeiling: () =>
        Effect.succeed({
          maxChars:
            config.goalBriefingMaxChars ?? DEFAULT_GOAL_BRIEFING_MAX_CHARS,
        }),

      // The picker's list: each harness asked now (fup, item 1), never a list kept from the
      // start.
      // Each answering on its own (fuq, R1-L7): one slow or hung instance holds neither
      // the others' answers nor the list past `HARNESS_ANSWER_WAIT`, and shows as not
      // answered yet.
      harnesses: ({ query }) =>
        Effect.map(
          askHarnessModels(
            harnesses,
            query.instance === undefined ? "all" : [query.instance],
            config.harnessAnswerWait,
          ),
          harnessViews,
        ),

      /**
       * One attempt's conversation as chat items (bug-forge C1), for the attempt transcript
       * page: the replay a round's stage gets, for a worker's session.
       */
      attemptNarration: Effect.fn(function* ({ params }) {
        const row = yield* openableTarget(fleet, params.targetId);
        const found = yield* withTargetStore(stores, row.targetId, (store) =>
          Effect.gen(function* () {
            const attempt = yield* store.loadAttempt(
              params.attemptId,
              row.targetId,
            );
            if (attempt === undefined) return undefined;
            const intent = yield* store.intent(attempt.intent_id);
            const recorded = yield* store.attemptEvents(
              params.attemptId,
              ATTEMPT_RECORDS_SENT,
            );
            const intentAttempts = yield* store.attemptsForIntent(
              attempt.intent_id,
            );
            return {
              attempt,
              goalId: intent?.goalId ?? "",
              recorded,
              intentAttempts,
            };
          }),
        ).pipe(Effect.orDie);
        if (found === undefined) {
          return yield* new AttemptNotFound({
            targetId: row.targetId,
            attemptId: params.attemptId,
          });
        }
        const read = yield* attemptNarration({
          resolver: harnesses,
          attemptId: params.attemptId,
          harnessSessionId: found.attempt.harness_session_id,
          harnessInstanceId: found.attempt.harness_instance_id,
          running: found.attempt.status === "running",
          endAt: found.attempt.end_at,
          serverStopped: serverStoppedRun(found.attempt),
          forceStopped: forceStoppedRun(found.attempt),
          continues: found.attempt.continues_attempt_id !== null,
          startedAt: found.attempt.started_at,
          endedAt: found.attempt.ended_at,
          siblings: sessionSiblings(found.attempt, found.intentAttempts),
          // The operator's messages its worker has not taken yet (bug-forge C3 fix 2, L1),
          // from the supervisor's memory: nothing of them is stored.
          untaken: (written) =>
            supervisor.untakenMessages({
              targetId: row.targetId,
              attemptId: params.attemptId,
              written,
            }),
        });
        return {
          attemptId: params.attemptId,
          targetId: row.targetId,
          goalId: found.goalId,
          intentId: found.attempt.intent_id,
          harnessSessionId: found.attempt.harness_session_id,
          ...read,
          ...attemptRecordsOf(found.recorded, params.attemptId),
        } satisfies AttemptNarration;
      }),

      /**
       * Re-triage (findings loop F4): the request is logged, then a fresh triager session
       * checks the stored claim in the background. Answers once the check has started.
       *
       * The Event-log entry is written by the triage service once it has taken the claim
       * for one check (F4 review 1, N3): two requests at once log one entry, for the one
       * run, and a request that is refused — a check already running, no harness — logs
       * none.
       */
      retriage: Effect.fn(function* ({ params }) {
        return yield* triageAction(
          params.targetId,
          params.triageId,
          (store, claim) =>
            // A claim that is already settled is refused as that, by the store's own
            // check, whatever this server can run: the record is never written for it.
            claim.status !== "pending"
              ? store.recordRetriageRequested(claim.triageId)
              : triageService.retriage(
                  claim.targetId,
                  claim.triageId,
                  "operator",
                  store.recordRetriageRequested(claim.triageId),
                ),
        );
      }),

      /** Mark valid: the operator's own confirmation, logged; the intent's chain is told. */
      markTriageValid: Effect.fn(function* ({ params }) {
        return yield* triageAction(
          params.targetId,
          params.triageId,
          (store, claim) =>
            Effect.andThen(
              store.resolvePendingTriage(claim.triageId, {
                status: "valid",
                decidedBy: "operator",
                reason: null,
              }),
              triageService.decided({
                targetId: claim.targetId,
                triageId: claim.triageId,
                intentId: claim.intentId,
              }),
            ),
        );
      }),

      /** Dismiss, with its reason: logged; the intent reopens for the next worker. */
      dismissTriage: Effect.fn(function* ({ params, payload }) {
        return yield* triageAction(
          params.targetId,
          params.triageId,
          (store, claim) =>
            Effect.andThen(
              store.resolvePendingTriage(claim.triageId, {
                status: "dismissed",
                decidedBy: "operator",
                reason: payload.reason ?? "",
              }),
              triageService.decided({
                targetId: claim.targetId,
                triageId: claim.triageId,
                intentId: claim.intentId,
              }),
            ),
        );
      }),

      /**
       * The operator's Re-run, Accept or Return on a report whose review failed (findings
       * loop F6b-1). A report that is not this target's, or no longer waits, is refused.
       */
      decideReport: Effect.fn(function* ({ params, payload }) {
        const row = yield* openableTarget(fleet, params.targetId);
        const move = yield* reportService.decide(
          row.targetId,
          params.reportId,
          payload,
        );
        return {
          reportId: move.reportId,
          state: move.state,
          findingId: move.findingId,
        };
      }),

      /**
       * One triager session, read-only (A7 E9): its run, the claim it checked and its
       * conversation as the harness still holds it. Nothing here can message it.
       */
      triageSession: Effect.fn(function* ({ params }) {
        const row = yield* openableTarget(fleet, params.targetId);
        const found = yield* withTargetStore(stores, row.targetId, (store) =>
          Effect.gen(function* () {
            const run = yield* store.triageRun(params.runId);
            if (run === undefined || run.targetId !== row.targetId)
              return undefined;
            const claim = yield* store.triage(run.triageId);
            if (claim === undefined) return undefined;
            const intent = yield* store.intent(claim.intentId);
            const attempts = yield* store.attemptsForIntent(claim.intentId);
            return { run, claim, intent, attempts };
          }),
        ).pipe(Effect.orDie);
        if (found === undefined)
          return yield* new TriageRunNotFound({
            runId: params.runId,
            detail: `No triager session ${params.runId} is recorded on this target.`,
          });
        const { run, claim } = found;
        const read = yield* attemptNarration({
          resolver: harnesses,
          attemptId: run.runId,
          harnessSessionId: run.harnessSessionId,
          harnessInstanceId: run.instanceId,
          running: run.endedAt === null,
          startedAt: run.startedAt,
          endedAt: run.endedAt,
          siblings: [],
          untaken: () => Effect.succeed([]),
        });
        const at = found.attempts.findIndex(
          (attempt) => attempt.id === claim.attemptId,
        );
        return {
          run: triageRunView(run),
          triage: triageView(claim),
          attemptNumber: at < 0 ? null : at + 1,
          question: found.intent?.question ?? null,
          runs: claim.runs.length,
          narration: {
            attemptId: run.runId,
            targetId: row.targetId,
            goalId: claim.goalId ?? "",
            intentId: claim.intentId,
            harnessSessionId: run.harnessSessionId,
            ...read,
            records: [],
            recordsOmitted: 0,
          },
        } satisfies TriageSessionView;
      }),

      /**
       * One check session on a report, read-only (findings loop F6b-2, A7 E10): its run,
       * the report it was given and its conversation as the harness still holds it.
       * Nothing here can message it.
       */
      reportSession: Effect.fn(function* ({ params }) {
        const row = yield* openableTarget(fleet, params.targetId);
        const found = yield* withTargetStore(stores, row.targetId, (store) =>
          Effect.gen(function* () {
            const run = yield* store.reportRun(params.runId);
            if (run === undefined || run.targetId !== row.targetId)
              return undefined;
            const report = yield* store.report(run.reportId);
            if (report === undefined) return undefined;
            const runs = yield* store.reportRuns(run.reportId);
            const ofIntent = yield* store.reportsOfIntent(report.intentId);
            const intent = yield* store.intent(report.intentId);
            const attempts = yield* store.attemptsForIntent(report.intentId);
            return { run, report, runs, ofIntent, intent, attempts };
          }),
        ).pipe(Effect.orDie);
        if (found === undefined)
          return yield* new ReportRunNotFound({
            runId: params.runId,
            detail: `No check session ${params.runId} is recorded on this target's reports.`,
          });
        const { run, report } = found;
        const read = yield* attemptNarration({
          resolver: harnesses,
          attemptId: run.runId,
          harnessSessionId: run.harnessSessionId,
          harnessInstanceId: run.instanceId,
          running: run.endedAt === null,
          startedAt: run.startedAt,
          endedAt: run.endedAt,
          siblings: [],
          untaken: () => Effect.succeed([]),
        });
        // Which return or dismissal of its worker session it was: the one count, so the
        // page says what its row in the list says — a third return, stored accepted,
        // included (F6b-2 review 1, L3).
        const count =
          sentBackCounts(found.ofIntent).get(report.reportId)?.count ?? null;
        const at = found.attempts.findIndex(
          (attempt) => attempt.id === report.attemptId,
        );
        return {
          run: {
            runId: run.runId,
            stage: run.stage,
            number: run.number,
            sessionId: run.harnessSessionId,
            instanceId: run.instanceId,
            driver: run.driver,
            model: run.model,
            startedAt: run.startedAt,
            endedAt: run.endedAt,
            verdict: run.verdict,
            cause: run.cause,
            reason: run.reason,
          },
          report: {
            reportId: report.reportId,
            goalId: report.goalId,
            intentId: report.intentId,
            attemptId: report.attemptId,
            state: report.state,
            claim: report.claim,
            impact: report.impact,
            limitations: report.limitations,
            markerResults: report.markerResults,
            citedRequests: report.citedRequests,
            identities: report.identities,
            proofFiles: report.proofFiles,
            findingId: report.findingId,
            count,
          },
          attemptNumber: at < 0 ? null : at + 1,
          question: found.intent?.question ?? null,
          runs: found.runs.filter((each) => each.stage === run.stage).length,
          narration: {
            attemptId: run.runId,
            targetId: row.targetId,
            goalId: report.goalId,
            intentId: report.intentId,
            harnessSessionId: run.harnessSessionId,
            ...read,
            records: [],
            recordsOmitted: 0,
          },
        } satisfies ReportSessionView;
      }),

      /**
       * The operator's message to a running worker (bug-forge C3, A12 W2): handed to the
       * supervisor, which delivers it into the attempt's session and stores nothing of it.
       * An attempt this target does not hold is `AttemptNotFound`; one that runs nowhere
       * here, or winds down, a typed refusal. Nothing on this path logs the words.
       */
      messageAttempt: Effect.fn(function* ({ params, payload }) {
        const row = yield* openableTarget(fleet, params.targetId);
        const attempt = yield* withTargetStore(stores, row.targetId, (store) =>
          store.loadAttempt(params.attemptId, row.targetId),
        ).pipe(Effect.orDie);
        if (attempt === undefined) {
          return yield* new AttemptNotFound({
            targetId: row.targetId,
            attemptId: params.attemptId,
          });
        }
        const sent = yield* supervisor.operatorMessage({
          targetId: row.targetId,
          attemptId: params.attemptId,
          message: payload.message,
        });
        return {
          attemptId: params.attemptId,
          sentAt: sent.sentAt,
          delivered: sent.delivered,
        };
      }),

      /**
       * One page of this target's long-running agent sessions, of every kind that has an
       * index (A7 U8b).
       *
       * **A read-time union** (`http/agentSessions.ts`): the goal, importer, worker and
       * planner indexes are read from this target's own file and folded into one shape, and
       * what this process holds is asked of its own registries — the goal conversations' and
       * the importer's — because liveness is stored nowhere. An importer session is live when
       * this process **holds** it, between turns as well as during one. What each session is
       * doing comes from the narration bus's summaries (`run/sessionActivity.ts`), which are
       * memory: no harness is asked. All the ids a registry is asked about were read off this
       * target's rows, so no other target's session can be answered for.
       *
       * Then filtered, grouped and paged (`pageAgentSessions`). Titles are asked of the
       * harnesses only when the browser asks (`titles=1`), and only for the importer rows on
       * the page: a refresh while sessions narrate asks for none, and keeps the ones it has.
       */
      agentSessions: Effect.fn(function* ({ params, query }) {
        const row = yield* openableTarget(fleet, params.targetId);
        const read = yield* withTargetStore(stores, row.targetId, (store) =>
          Effect.all({
            goals: store.goalSessionsForTarget(row.targetId),
            importers: store.importSessions(row.targetId),
            workers: store.workerSessionsForTarget(
              row.targetId,
              WORKER_SESSIONS_LISTED,
            ),
            planners: store.plannerSessionsForTarget(row.targetId),
            stages: store.stageSessionsForTarget(
              row.targetId,
              STAGE_SESSIONS_LISTED,
            ),
            // The triager's runs (findings loop F4): each a check session of its own.
            checks: store.triageRuns(row.targetId, CHECK_SESSIONS_LISTED),
            // The runs on reports (findings loop F6b-2): triage and review check sessions.
            reportChecks: store.reportRunsOfTarget(
              row.targetId,
              CHECK_SESSIONS_LISTED,
            ),
            claims: store.triageRunCountsByClaim(row.targetId),
            goalNames: store.goals(),
          }),
        ).pipe(Effect.orDie);
        // "Held", not "a run is in flight": a session is open between turns (S2), and the
        // registry is the only thing that knows. Asked of every import id the session has had.
        const importers = yield* Effect.forEach(read.importers, (session) =>
          Effect.map(
            Effect.forEach(session.importIds, (importId) =>
              importer.holds(importId),
            ),
            (holds) => ({
              ...session,
              held: holds.some(Boolean),
              agentDefined: importSessionAgent(session.agentId) !== undefined,
            }),
          ),
        );
        // Only the instances this process could send to now: a configured harness that is
        // down (`isReady` false) would refuse the message, so its dormant sessions are not
        // offered as carried on by one (A7 U8b review).
        const instancesRun = new Set<string>(
          harnesses.instances
            .filter(isReady)
            .map((listing) => listing.instance.instanceId),
        );
        // Every subject a row could have narrated under, read from memory once.
        const subjects: NarrationSubject[] = [
          ...read.goals.map((goal) => ({
            _tag: "goal" as const,
            goalId: goal.goalId,
            goalSessionId: goal.goalSessionId,
          })),
          ...read.importers.flatMap((session) =>
            session.importIds.map((importId) => ({
              _tag: "import" as const,
              importId,
            })),
          ),
          ...read.workers.sessions.map((attempt) => ({
            _tag: "attempt" as const,
            attemptId: attempt.attemptId,
          })),
          ...read.planners.flatMap((lineage) =>
            lineage.round === null
              ? []
              : [{ _tag: "round" as const, roundId: lineage.round.roundId }],
          ),
          ...read.stages
            .filter((stage) => stage.status === "running")
            .map((stage) => ({
              _tag: "round" as const,
              roundId: stage.roundId,
            })),
        ];
        const summaries = new Map<string, AgentSessionActivity>();
        const waiting = new Map<string, string>();
        yield* Effect.forEach(
          subjects,
          (subject) =>
            Effect.all([
              narrations.activity(subject),
              narrations.waiting(subject),
            ]).pipe(
              Effect.map(([found, question]) => {
                if (found !== undefined)
                  summaries.set(activityKey(subject), found);
                if (question !== undefined)
                  waiting.set(activityKey(subject), waitingWords(question));
              }),
            ),
          { discard: true },
        );
        const page = pageAgentSessions(
          unionAgentSessions({
            goals: read.goals,
            goalLive: conversations.live,
            importers,
            instanceRun: (instanceId) => instancesRun.has(instanceId),
            driverOf: (instanceId) =>
              harnesses.instances.find(
                (listing) => listing.instance.instanceId === instanceId,
              )?.instance.driver,
            workers: read.workers,
            planners: read.planners,
            stages: read.stages,
            checks: read.checks.map((check) => ({
              run: check.run,
              subject: check.subject,
              observationId: check.observationId,
              attemptId: check.attemptId,
              intentId: check.intentId,
              goalId: check.goalId,
              goalName:
                read.goalNames.find((goal) => goal.goalId === check.goalId)
                  ?.title ?? null,
              dismissal: check.dismissal,
              runs: read.claims.get(check.run.triageId) ?? check.run.number,
              pending: check.triageStatus === "pending",
              unchecked: check.unchecked,
            })),
            checking: triageService.checking,
            reportChecks: read.reportChecks.map((check) => ({
              ...check,
              goalName:
                read.goalNames.find((goal) => goal.goalId === check.goalId)
                  ?.title ?? null,
            })),
            reportChecking: reportService.checking,
            activity: (subject) => summaries.get(activityKey(subject)),
            waiting: (subject) => waiting.get(activityKey(subject)),
          }),
          {
            tab: query.tab ?? "active",
            needsYou: query.needsYou === "1",
            agent: query.agent,
            q: query.q ?? "",
            page: query.page ?? 1,
            pageSize: Number(query.pageSize ?? "25"),
            timeZone: query.tz ?? "UTC",
            showChecks: query.checks === "1",
          },
        );
        const titles =
          query.titles === "1"
            ? yield* importerSessionTitles({
                resolver: harnesses,
                sessions: page.sessions.flatMap((session) =>
                  session.kind === "importer"
                    ? [
                        {
                          harnessSessionId: session.sessionId,
                          harnessInstanceId: session.harnessInstanceId,
                        },
                      ]
                    : [],
                ),
              })
            : new Map<string, string>();
        return {
          ...page,
          sessions: page.sessions.map((session) => ({
            ...session,
            title:
              session.kind === "importer"
                ? (titles.get(session.sessionId) ?? null)
                : null,
          })),
        };
      }),

      /**
       * The open target's goals, newest first.
       *
       * Filtered by `targetId` after the read, not trusted from the file. A target's goals
       * live in that target's own database, so the filter removes nothing on a healthy
       * file; what it guards is a misfiled row, which becomes a missing goal rather than
       * another engagement's objective on this engagement's screen.
       */
      goals: Effect.fn(function* ({ params }) {
        const row = yield* openableTarget(fleet, params.targetId);
        const goals = yield* withTargetStore(stores, row.targetId, (store) =>
          store.goals(),
        ).pipe(Effect.orDie);
        return {
          goals: goals
            .filter((goal) => goal.targetId === row.targetId)
            .map(goalView),
        };
      }),

      /**
       * Every asset recorded on the open target, oldest first.
       *
       * Filtered by `targetId` after the read for the same reason the goals route is:
       * a target's assets live in that target's own database, so the filter removes
       * nothing on a healthy file; what it guards is a misfiled row, which becomes a
       * missing asset rather than another engagement's estate on this engagement's
       * screen.
       *
       * **No scope filtering, and that is the behaviour rather than an omission.** An
       * asset no in-scope entry covers is returned like any other. Hiding it is what the
       * design's goals rule out — a discovery is recorded, kept, displayed and labelled —
       * and a route that dropped rows would make the Surface graph quietly disagree with
       * `counts.assets`.
       */
      assets: Effect.fn(function* ({ params }) {
        const row = yield* openableTarget(fleet, params.targetId);
        // `assetsWithScope` is the one read that implements the D5 ladder, and it already
        // filters to this target. A handler that read the assets and the scope separately
        // and joined them here would be a second implementation of the ladder.
        const { assets, linked, nodes } = yield* withTargetStore(
          stores,
          row.targetId,
          (store) =>
            Effect.all({
              assets: store.assetsWithScope(row.targetId),
              // Each asset's observations (goal port G1).
              linked: store.assetObservations(row.targetId),
              // The node each hangs on (round estate): the Surface graph's row for it.
              nodes: store.assetNodes(row.targetId),
            }),
        ).pipe(Effect.orDie);
        return {
          assets: assets.map((entry) =>
            assetView(
              entry.asset,
              entry.scope,
              linked.get(entry.asset.id),
              nodes.get(entry.asset.id),
            ),
          ),
        };
      }),

      /** One target's surface tree: the skeleton, with counts (surface tree ST1). */
      surface: Effect.fn(function* ({ params }) {
        const row = yield* openableTarget(fleet, params.targetId);
        return yield* withTargetStore(stores, row.targetId, (store) =>
          Effect.gen(function* () {
            const nodes = yield* store.surfaceTree(row.targetId);
            // Every goal's, by the same rules as one goal's (round graphids).
            const { counts, unplacedPositives } = yield* store.surfaceCounts(
              row.targetId,
            );
            return { nodes, counts, unplacedPositives };
          }),
        ).pipe(Effect.orDie);
      }),

      /** The node one path names, or the nearest paths that exist. */
      surfaceNode: Effect.fn(function* ({ params, query }) {
        const row = yield* openableTarget(fleet, params.targetId);
        return yield* withTargetStore(stores, row.targetId, (store) =>
          store.resolveSurfacePath(row.targetId, query.path),
        ).pipe(
          // A read changes nothing, so the one refusal it has is the unknown path.
          Effect.catchTag("SurfaceRefused", (refused) => {
            const refusal = surfaceRefusal(refused);
            return refusal._tag === "SurfacePathUnknown"
              ? Effect.fail(refusal)
              : Effect.die(refused);
          }),
          Effect.catchTag("FleetError", Effect.die),
          Effect.catchTag("DatabaseError", Effect.die),
        );
      }),

      /** What was reached through the target's hosts, for one goal or all of it. */
      surfaceContexts: Effect.fn(function* ({ params, query }) {
        const row = yield* openableTarget(fleet, params.targetId);
        const goalId = query.goal ?? null;
        const view = yield* withTargetStore(stores, row.targetId, (store) =>
          Effect.gen(function* () {
            if (goalId !== null) {
              const goal = yield* store.loadGoal(goalId);
              if (goal === undefined || goal.targetId !== row.targetId)
                return undefined;
            }
            return yield* surfaceContexts(store, row.targetId, goalId);
          }),
        ).pipe(Effect.orDie);
        if (view === undefined) {
          return yield* new GoalNotFound({
            targetId: row.targetId,
            goalId: goalId ?? "",
            detail: `no goal '${goalId ?? ""}' is recorded in this target`,
          });
        }
        return view;
      }),

      /** The operator takes one observation's part in one way in back. */
      withdrawConnection: Effect.fn(function* ({ params, payload }) {
        const row = yield* openableTarget(fleet, params.targetId);
        return yield* withTargetStore(stores, row.targetId, (store) =>
          store.withdrawConnection({ targetId: row.targetId }, payload),
        ).pipe(
          Effect.catchTag("ConnectionRefused", (refused) =>
            Effect.fail(
              new ConnectionWithdrawRefused({ detail: refused.detail }),
            ),
          ),
          Effect.catchTag("FleetError", Effect.die),
          Effect.catchTag("DatabaseError", Effect.die),
        );
      }),

      /**
       * The operator sets what agents may do with what they reach through a host. Written
       * first; the running workers it reaches are told after the commit, also when the
       * browser has gone meanwhile.
       */
      setServicePermission: Effect.fn(function* ({ params, payload }) {
        const row = yield* openableTarget(fleet, params.targetId);
        const change = yield* withTargetStore(stores, row.targetId, (store) =>
          store.setServicePermission(row.targetId, {
            ...payload,
            by: { by: "operator" },
          }),
        ).pipe(
          Effect.tap((set) =>
            supervisor.tellPermissionChange(row.targetId, set),
          ),
          Effect.uninterruptible,
          Effect.catchTag("OptionRefused", (refused) =>
            Effect.fail(new PermissionRefused({ detail: refused.detail })),
          ),
          Effect.catchTag("FleetError", Effect.die),
          Effect.catchTag("DatabaseError", Effect.die),
        );
        return { changed: change.changed };
      }),

      /**
       * The operator's two corrections to the tree. Each is one transaction in the store,
       * and the tree is read after it, on the same connection: what the browser gets back
       * is the tree the correction left.
       */
      mergeSurfaceNodes: Effect.fn(function* ({ params, payload }) {
        const row = yield* openableTarget(fleet, params.targetId);
        return yield* withTargetStore(stores, row.targetId, (store) =>
          Effect.gen(function* () {
            const path = yield* store.mergeSurfaceNodes(row.targetId, {
              paths: payload.paths,
              ...(payload.name === undefined ? {} : { name: payload.name }),
            });
            return {
              paths: [path],
              nodes: yield* store.surfaceTree(row.targetId),
            };
          }),
        ).pipe(
          Effect.catchTag("SurfaceRefused", (refused) =>
            Effect.fail(surfaceRefusal(refused)),
          ),
          Effect.catchTag("FleetError", Effect.die),
          Effect.catchTag("DatabaseError", Effect.die),
        );
      }),

      splitSurfaceTemplate: Effect.fn(function* ({ params, payload }) {
        const row = yield* openableTarget(fleet, params.targetId);
        return yield* withTargetStore(stores, row.targetId, (store) =>
          Effect.gen(function* () {
            const paths = yield* store.splitSurfaceTemplate(row.targetId, {
              path: payload.path,
              segments: payload.segments,
            });
            return { paths, nodes: yield* store.surfaceTree(row.targetId) };
          }),
        ).pipe(
          Effect.catchTag("SurfaceRefused", (refused) =>
            Effect.fail(surfaceRefusal(refused)),
          ),
          Effect.catchTag("FleetError", Effect.die),
          Effect.catchTag("DatabaseError", Effect.die),
        );
      }),

      /** One target's authored scope, and the block an agent would be given now. */
      scope: Effect.fn(function* ({ params }) {
        const row = yield* openableTarget(fleet, params.targetId);
        return yield* withTargetStore(stores, row.targetId, (store) =>
          readScopeView(store, row.targetId),
        ).pipe(Effect.orDie);
      }),

      /**
       * Adds one entry, as the operator.
       *
       * `source: "operator"` is set here and is not in the payload: a browser that could
       * name its own source could mark a row it typed as `imported`, and the operator's
       * review of the imported list would then be reviewing the wrong rows.
       */
      addScopeEntry: Effect.fn(function* ({ params, payload }) {
        const row = yield* openableTarget(fleet, params.targetId);
        const scope = yield* withTargetStore(stores, row.targetId, (store) =>
          Effect.gen(function* () {
            yield* store
              .addScopeEntry(
                {
                  callerScope: operatorScope(row.targetId),
                  targetId: row.targetId,
                },
                {
                  effect: payload.effect,
                  kind: payload.kind,
                  value: payload.value,
                  source: "operator",
                },
              )
              .pipe(
                Effect.catchTag("MutationError", (error) =>
                  Effect.fail(scopeRefusal(error)),
                ),
              );
            return yield* readScopeView(store, row.targetId);
          }),
        ).pipe(
          // Not `orDie` over the whole thing: that would turn the refusal just produced
          // into a defect. What is left to die is what an operator can do nothing about.
          Effect.catchTag("FleetError", Effect.die),
          Effect.catchTag("DatabaseError", Effect.die),
          Effect.catchTag("StoredRowError", Effect.die),
        );
        return scope;
      }),

      removeScopeEntry: Effect.fn(function* ({ params }) {
        const row = yield* openableTarget(fleet, params.targetId);
        const scope = yield* withTargetStore(stores, row.targetId, (store) =>
          Effect.gen(function* () {
            yield* store
              .removeScopeEntry(
                {
                  callerScope: operatorScope(row.targetId),
                  targetId: row.targetId,
                },
                params.entryId,
              )
              .pipe(
                Effect.catchTag("MutationError", (error) =>
                  Effect.fail(scopeRefusal(error)),
                ),
              );
            return yield* readScopeView(store, row.targetId);
          }),
        ).pipe(
          Effect.catchTag("FleetError", Effect.die),
          Effect.catchTag("DatabaseError", Effect.die),
          Effect.catchTag("StoredRowError", Effect.die),
        );
        return scope;
      }),

      /**
       * Promotes, excludes or withdraws one label.
       *
       * Six combinations over one route — two subjects crossed with three directions —
       * dispatched here rather than at six endpoints, because the operator is using one
       * control and a route per combination would be six places for the authority
       * argument to be got wrong.
       *
       * `cleared` deletes the row. Nothing stores a cleared state: the subject goes back
       * to being decided by the entries, and the event log keeps the fact that a label was
       * withdrawn.
       */
      labelScope: Effect.fn(function* ({ params, payload }) {
        const row = yield* openableTarget(fleet, params.targetId);
        const caller = {
          callerScope: operatorScope(row.targetId),
          targetId: row.targetId,
        };
        const reason =
          payload.reason === undefined || payload.reason === ""
            ? null
            : payload.reason;
        const scope = yield* withTargetStore(stores, row.targetId, (store) =>
          Effect.gen(function* () {
            /*
             * Four branches rather than a nested conditional building one Effect.
             *
             * The two subjects' store methods answer with different shapes, so a ternary
             * chain over them produces a union of two unrelated `Effect` types that
             * inference cannot reconcile against one `catchTag`. Yielding inside each
             * branch keeps each call's own type local, and the handler's own answer —
             * the refreshed scope — is read once at the end regardless of which ran.
             */
            const subject = payload.subject;
            if (subject._tag === "host") {
              if (payload.state === "cleared") {
                yield* store
                  .clearHostScopeLabel(caller, subject.host)
                  .pipe(
                    Effect.catchTag("MutationError", (error) =>
                      Effect.fail(scopeRefusal(error)),
                    ),
                  );
              } else {
                yield* store
                  .setHostScopeLabel(caller, {
                    host: subject.host,
                    state: payload.state,
                    reason,
                  })
                  .pipe(
                    Effect.catchTag("MutationError", (error) =>
                      Effect.fail(scopeRefusal(error)),
                    ),
                  );
              }
            } else if (payload.state === "cleared") {
              yield* store
                .clearAssetScopeLabel(caller, subject.assetId)
                .pipe(
                  Effect.catchTag("MutationError", (error) =>
                    Effect.fail(scopeRefusal(error)),
                  ),
                );
            } else {
              yield* store
                .setAssetScopeLabel(caller, {
                  assetId: subject.assetId,
                  state: payload.state,
                  reason,
                })
                .pipe(
                  Effect.catchTag("MutationError", (error) =>
                    Effect.fail(scopeRefusal(error)),
                  ),
                );
            }
            return yield* readScopeView(store, row.targetId);
          }),
        ).pipe(
          Effect.catchTag("FleetError", Effect.die),
          Effect.catchTag("DatabaseError", Effect.die),
          Effect.catchTag("StoredRowError", Effect.die),
        );
        return scope;
      }),

      /**
       * Creates a goal, minting both of the identities the store needs.
       *
       * The goal id and the operation id are generated here, not taken from the request:
       * see `GoalDraft`. Because the operation id is fresh per request, the store's
       * receipt protects against a transaction being applied twice, not against an
       * operator pressing the button twice — which is two goals, as it should be.
       *
       * A refusal from the store is a defect here. The only ones it can give a freshly
       * minted id are a collision with an existing goal id (never reused, and
       * time-sortable ids do not repeat) or a receipt conflict (the operation id is also
       * fresh), so either one is this server being broken rather than anything the
       * operator did.
       */
      createGoal: Effect.fn(function* ({ params, payload }) {
        // The new goal copies the defaults (or the built-in ones) **without checking them**,
        // by decision: a goal is a snapshot of its defaults, and a check here would refuse
        // to create goals at all while, say, a harness the defaults name is gone. Anything
        // wrong with the copy is marked on the goal's Settings tab, as after a Reset.
        const row = yield* openableTarget(fleet, params.targetId);
        const goalId = identifier.newGoalId();
        const created = yield* withTargetStore(stores, row.targetId, (store) =>
          Effect.gen(function* () {
            yield* store.openGoal(
              {
                callerScope: operatorScope(row.targetId),
                targetId: row.targetId,
              },
              {
                operationId: identifier.prefixed("op"),
                goalId,
                title: payload.title,
                settingsFrom: payload.settingsFrom ?? "defaults",
                // The definition (round goaldef): ticked unless the form unticked it.
                endsOnFinding: payload.endsOnFinding ?? true,
                ...(payload.positiveCriterion === undefined
                  ? {}
                  : { positiveCriterion: payload.positiveCriterion }),
                ...(payload.negativeCriterion === undefined
                  ? {}
                  : { negativeCriterion: payload.negativeCriterion }),
              },
            );
            return yield* store.loadGoal(goalId);
          }),
        ).pipe(Effect.orDie);
        if (created === undefined) {
          return yield* Effect.die(
            new Error(`goal ${goalId} was written and could not be read back`),
          );
        }
        // A new goal arms its loop's heartbeat (slice 6c), when it plans by itself.
        yield* announce(signals, {
          _tag: "goalChanged",
          targetId: row.targetId,
          goalId: created.goalId,
        });
        return yield* goalViewNow(created);
      }),

      /** One goal. A goal another target holds is not found here. */
      goal: Effect.fn(function* ({ params }) {
        const row = yield* openableTarget(fleet, params.targetId);
        const goal = yield* withTargetStore(stores, row.targetId, (store) =>
          store.loadGoal(params.goalId),
        ).pipe(Effect.orDie);
        if (goal === undefined || goal.targetId !== row.targetId) {
          return yield* new GoalNotFound({
            targetId: row.targetId,
            goalId: params.goalId,
            detail: `no goal '${params.goalId}' is recorded in this target`,
          });
        }
        return yield* goalViewNow(goal);
      }),

      /** Target settings › Agents: the folder and the set last loaded (goal port slice F). */
      agentFolder: Effect.fn(function* ({ params }) {
        const row = yield* openableTarget(fleet, params.targetId);
        return yield* agentFolderView(
          fleet,
          stores,
          row.targetId,
          importer.holds,
        ).pipe(Effect.orDie);
      }),

      /** Points the target at another folder and loads it, as Refresh does. */
      setAgentFolder: Effect.fn(function* ({ params, payload }) {
        const row = yield* openableTarget(fleet, params.targetId);
        return yield* setAgentFolder(
          fleet,
          stores,
          row.targetId,
          payload.folder,
          importer.holds,
        ).pipe(
          Effect.catch((error) =>
            error._tag === "AgentFolderInvalid"
              ? Effect.fail(error)
              : Effect.die(error),
          ),
        );
      }),

      /** Refresh: the only read of the folder. */
      refreshAgents: Effect.fn(function* ({ params }) {
        const row = yield* openableTarget(fleet, params.targetId);
        return yield* refreshAgents(
          fleet,
          stores,
          row.targetId,
          importer.holds,
        ).pipe(Effect.orDie);
      }),

      /** One definition, read-only (A10 T5, T6). */
      agentDetail: Effect.fn(function* ({ params }) {
        const row = yield* openableTarget(fleet, params.targetId);
        return yield* agentDetail(
          fleet,
          stores,
          row.targetId,
          params.name,
          importer.holds,
        ).pipe(
          Effect.catch((error) =>
            error._tag === "AgentNotFound"
              ? Effect.fail(error)
              : Effect.die(error),
          ),
        );
      }),

      /** What deleting a definition would do, or why it is refused (A10 T7b). */
      agentDeletePlan: Effect.fn(function* ({ params }) {
        const row = yield* openableTarget(fleet, params.targetId);
        return yield* agentDeletePlan(
          fleet,
          stores,
          row.targetId,
          params.name,
          importer.holds,
        ).pipe(
          Effect.catch((error) =>
            error._tag === "AgentNotFound"
              ? Effect.fail(error)
              : Effect.die(error),
          ),
        );
      }),

      /** Deletes a definition whose file is missing (A10 T7b), in one transaction. */
      deleteAgent: Effect.fn(function* ({ params }) {
        const row = yield* openableTarget(fleet, params.targetId);
        return yield* deleteAgent(
          fleet,
          stores,
          row.targetId,
          params.name,
          importer.holds,
        ).pipe(
          Effect.catch((error) =>
            error._tag === "AgentNotFound" ||
            error._tag === "AgentDeleteRefused"
              ? Effect.fail(error)
              : Effect.die(error),
          ),
        );
      }),

      /** Target settings › Briefs (A10 B1, bug-forge E): every moment, what bit sends. */
      briefFolder: Effect.fn(function* ({ params }) {
        const row = yield* openableTarget(fleet, params.targetId);
        return yield* briefFolderView(fleet, stores, row.targetId).pipe(
          Effect.orDie,
        );
      }),

      /** A target's skills as bit holds them, and the last scan's summary (findings F3). */
      skillFolder: Effect.fn(function* ({ params }) {
        const row = yield* openableTarget(fleet, params.targetId);
        return yield* skillFolderView(fleet, stores, row.targetId).pipe(
          Effect.orDie,
        );
      }),

      /** A target's facts: the approved set by node (findings F2, surface tree ST4). */
      facts: Effect.fn(function* ({ params }) {
        const row = yield* openableTarget(fleet, params.targetId);
        // A read: nothing here can be refused.
        return yield* factsAfter(
          stores,
          supervisor.tellFactChange,
          row.targetId,
          () => Effect.void,
        ).pipe(Effect.orDie);
      }),

      writeFact: Effect.fn(function* ({ params, payload }) {
        const row = yield* openableTarget(fleet, params.targetId);
        return yield* factsAfter(
          stores,
          supervisor.tellFactChange,
          row.targetId,
          (store) =>
            store.writeFact(
              row.targetId,
              payload.body,
              constraintNodePath(payload.nodePath ?? null),
            ),
        ).pipe(
          // A new fact has no id to be missing: only its node path can be refused.
          Effect.catchTag("FactNotFound", Effect.die),
        );
      }),

      editFact: Effect.fn(function* ({ params, payload }) {
        const row = yield* openableTarget(fleet, params.targetId);
        return yield* factsAfter(
          stores,
          supervisor.tellFactChange,
          row.targetId,
          (store) =>
            store.editFact(
              row.targetId,
              params.factId,
              payload.body,
              payload.answersMark,
            ),
        );
      }),

      moveFact: Effect.fn(function* ({ params, payload }) {
        const row = yield* openableTarget(fleet, params.targetId);
        return yield* factsAfter(
          stores,
          supervisor.tellFactChange,
          row.targetId,
          (store) =>
            store.moveFact(
              row.targetId,
              params.factId,
              constraintNodePath(payload.nodePath),
            ),
        );
      }),

      keepFact: Effect.fn(function* ({ params, payload }) {
        const row = yield* openableTarget(fleet, params.targetId);
        return yield* factsAfter(
          stores,
          supervisor.tellFactChange,
          row.targetId,
          (store) =>
            store.keepFact(row.targetId, params.factId, payload.answersMark),
        );
      }),

      retireFact: Effect.fn(function* ({ params }) {
        const row = yield* openableTarget(fleet, params.targetId);
        return yield* factsAfter(
          stores,
          supervisor.tellFactChange,
          row.targetId,
          (store) => store.retireFact(row.targetId, params.factId),
        );
      }),

      /** A target's findings (findings loop F6a): needs the operator first, then newest. */
      /**
       * One page of the target's observations across all goals (A17, round obev): every
       * record, dismissed ones included, filtered and paged here, newest first.
       */
      observations: Effect.fn(function* ({ params, query }) {
        const row = yield* openableTarget(fleet, params.targetId);
        return yield* withTargetStore(stores, row.targetId, (store) =>
          store.targetObservationsPage({
            q: query.q,
            outcome: query.outcome,
            goal: query.goal,
            page:
              query.page === undefined || !Number.isFinite(query.page)
                ? 1
                : query.page,
            pageSize:
              query.pageSize === undefined
                ? DEFAULT_OBSERVATION_PAGE_SIZE
                : Number(query.pageSize),
          }),
        ).pipe(Effect.orDie);
      }),

      /** One observation in full, for the page's panel (A17 O3/O4). */
      observation: Effect.fn(function* ({ params }) {
        const row = yield* openableTarget(fleet, params.targetId);
        const detail = yield* withTargetStore(stores, row.targetId, (store) =>
          Effect.gen(function* () {
            const found = yield* store.targetObservationDetail(
              params.observationId,
            );
            return found === undefined
              ? undefined
              : {
                  ...found,
                  connections: yield* observationConnections(
                    store,
                    row.targetId,
                    params.observationId,
                  ),
                };
          }),
        ).pipe(Effect.orDie);
        if (detail === undefined)
          return yield* new ObservationNotFound({
            observationId: params.observationId,
            detail: `No observation '${params.observationId}' is recorded on this target.`,
          });
        return {
          row: detail.row,
          observation: detail.observation,
          dimensions: detail.dimensions,
          assets: detail.assets,
          placedOn: detail.placedOn,
          connections: detail.connections,
          ...(detail.triage === undefined
            ? {}
            : { triage: triageView(detail.triage) }),
          intent: detail.intent,
          attempt: detail.attempt,
        };
      }),

      /** One page of the target's event log, newest first (A18, round obev). */
      events: Effect.fn(function* ({ params, query }) {
        const row = yield* openableTarget(fleet, params.targetId);
        const page = yield* withTargetStore(stores, row.targetId, (store) =>
          store.eventsPage({
            q: query.q,
            groups: parseEventGroups(query.groups),
            page:
              query.page === undefined || !Number.isFinite(query.page)
                ? 1
                : query.page,
            pageSize:
              query.pageSize === undefined
                ? DEFAULT_EVENT_PAGE_SIZE
                : Number(query.pageSize),
          }),
        ).pipe(Effect.orDie);
        return {
          events: page.events.map((event) =>
            eventRowView(row.targetId, page, event),
          ),
          total: page.total,
          all: page.all,
          page: page.page,
          pageSize: page.pageSize,
        };
      }),

      findings: Effect.fn(function* ({ params }) {
        const row = yield* openableTarget(fleet, params.targetId);
        return yield* withTargetStore(stores, row.targetId, (store) =>
          store.findingsForTarget(row.targetId),
        ).pipe(Effect.orDie);
      }),

      /** One finding, current or (with `revision`) an old revision read-only (F6a). */
      finding: Effect.fn(function* ({ params, query }) {
        const row = yield* openableTarget(fleet, params.targetId);
        const revision =
          query.revision === undefined ||
          !/^[1-9]\d{0,8}$/u.test(query.revision)
            ? undefined
            : Number(query.revision);
        if (query.revision !== undefined && revision === undefined)
          return yield* new FindingNotFound({
            findingId: params.findingId,
            detail: `'${query.revision}' is not a revision number.`,
          });
        const detail = yield* withTargetStore(stores, row.targetId, (store) =>
          store.findingDetail(row.targetId, params.findingId, revision),
        ).pipe(Effect.orDie);
        if (detail === undefined)
          return yield* new FindingNotFound({
            findingId: params.findingId,
            detail:
              revision === undefined
                ? `${params.findingId} is not a finding of this target.`
                : `${params.findingId} has no revision ${String(revision)}.`,
          });
        return yield* withProofs(stores, row.targetId, detail);
      }),

      /**
       * One proof file of a finding (findings loop F6b-2, A14 P1): only a file its accepted
       * report listed, only inside its own proofs folder by real path (`findingProofs.ts`).
       */
      findingProof: Effect.fn(function* ({ params, query }) {
        const row = yield* openableTarget(fleet, params.targetId);
        const stored = yield* withTargetStore(stores, row.targetId, (store) =>
          store.findingProofs(row.targetId, params.findingId),
        ).pipe(Effect.orDie);
        if (stored === undefined)
          return yield* new FindingNotFound({
            findingId: params.findingId,
            detail: `${params.findingId} is not a finding of this target.`,
          });
        if (stored.folder === null)
          return yield* new FindingProofRefused({
            findingId: params.findingId,
            reason: "not_a_proof",
            detail: `${params.findingId} has no proofs.`,
          });
        const read = readProofFile(
          params.findingId,
          { ...stored, folder: stored.folder },
          query.file,
        );
        if (read._tag === "refused")
          return yield* new FindingProofRefused({
            findingId: params.findingId,
            reason: read.reason,
            detail: read.detail,
          });
        return read.view;
      }),

      /** The operator withdraws a finding with a reason (F6a): not a revision, no undo. */
      withdrawFinding: Effect.fn(function* ({ params, payload }) {
        const row = yield* openableTarget(fleet, params.targetId);
        const reason = payload.reason.trim();
        if (reason.length > WITHDRAW_REASON_MAX_CHARS)
          return yield* new FindingWithdrawRefused({
            findingId: params.findingId,
            detail: `The reason is ${String(reason.length)} characters; at most ${String(WITHDRAW_REASON_MAX_CHARS)}. Nothing changed.`,
          });
        yield* withTargetStore(stores, row.targetId, (store) =>
          store.withdrawFinding(row.targetId, params.findingId, reason),
        ).pipe(
          Effect.catch((error) => {
            if (error._tag !== "FindingWriteRefused") return Effect.die(error);
            return Effect.fail(
              error.reason === "unknown_finding"
                ? new FindingNotFound({
                    findingId: params.findingId,
                    detail: error.detail,
                  })
                : new FindingWithdrawRefused({
                    findingId: params.findingId,
                    detail: error.detail,
                  }),
            );
          }),
        );
        const detail = yield* withTargetStore(stores, row.targetId, (store) =>
          store.findingDetail(row.targetId, params.findingId),
        ).pipe(Effect.orDie);
        if (detail === undefined)
          return yield* Effect.die("withdrawn finding vanished");
        return yield* withProofs(stores, row.targetId, detail);
      }),

      /** A target's constraints: what waits for the operator, and the approved by node. */
      constraints: Effect.fn(function* ({ params }) {
        const row = yield* openableTarget(fleet, params.targetId);
        // A read: nothing here can be refused.
        return yield* constraintsAfter(
          stores,
          supervisor.tellConstraintChange,
          row.targetId,
          () => Effect.void,
        ).pipe(Effect.orDie);
      }),

      writeConstraint: Effect.fn(function* ({ params, payload }) {
        const row = yield* openableTarget(fleet, params.targetId);
        return yield* constraintsAfter(
          stores,
          supervisor.tellConstraintChange,
          row.targetId,
          (store) =>
            store.writeConstraint(row.targetId, {
              nodePath: constraintNodePath(payload.nodePath),
              kind: payload.kind,
              rule: payload.rule,
              why: constraintWhy(payload.why) ?? null,
            }),
        ).pipe(
          // A new constraint has no id to be missing: only its node path can be refused.
          Effect.catchTag("ConstraintNotFound", Effect.die),
        );
      }),

      approveConstraint: Effect.fn(function* ({ params, payload }) {
        const row = yield* openableTarget(fleet, params.targetId);
        return yield* constraintsAfter(
          stores,
          supervisor.tellConstraintChange,
          row.targetId,
          (store) =>
            store.approveConstraint(row.targetId, params.constraintId, {
              rule: payload.rule,
              why: constraintWhy(payload.why),
            }),
        );
      }),

      rejectConstraint: Effect.fn(function* ({ params, payload }) {
        const row = yield* openableTarget(fleet, params.targetId);
        // Said in a sentence, not left to the decoder's empty 400.
        const reason = (payload.reason ?? "").trim();
        if (reason === "")
          return yield* new ConstraintReasonRequired({
            detail:
              "A rejection needs a reason: say in a sentence why the rule is not kept. Nothing was rejected.",
          });
        return yield* constraintsAfter(
          stores,
          supervisor.tellConstraintChange,
          row.targetId,
          (store) =>
            store.rejectConstraint(row.targetId, params.constraintId, reason),
        );
      }),

      editConstraint: Effect.fn(function* ({ params, payload }) {
        const row = yield* openableTarget(fleet, params.targetId);
        return yield* constraintsAfter(
          stores,
          supervisor.tellConstraintChange,
          row.targetId,
          (store) =>
            store.editConstraint(row.targetId, params.constraintId, {
              rule: payload.rule,
              why: constraintWhy(payload.why),
            }),
        );
      }),

      moveConstraint: Effect.fn(function* ({ params, payload }) {
        const row = yield* openableTarget(fleet, params.targetId);
        return yield* constraintsAfter(
          stores,
          supervisor.tellConstraintChange,
          row.targetId,
          (store) =>
            store.moveConstraint(
              row.targetId,
              params.constraintId,
              constraintNodePath(payload.nodePath),
            ),
        );
      }),

      retireConstraint: Effect.fn(function* ({ params }) {
        const row = yield* openableTarget(fleet, params.targetId);
        return yield* constraintsAfter(
          stores,
          supervisor.tellConstraintChange,
          row.targetId,
          (store) => store.retireConstraint(row.targetId, params.constraintId),
        );
      }),

      /** Deleting tells no agent and no planner: the store answers with no notices. */
      deleteConstraint: Effect.fn(function* ({ params }) {
        const row = yield* openableTarget(fleet, params.targetId);
        return yield* constraintsAfter(
          stores,
          supervisor.tellConstraintChange,
          row.targetId,
          (store) => store.deleteConstraint(row.targetId, params.constraintId),
        );
      }),

      /** Refresh from Briefs: the one scan of agents and briefs. */
      refreshBriefs: Effect.fn(function* ({ params }) {
        const row = yield* openableTarget(fleet, params.targetId);
        return yield* refreshBriefs(fleet, stores, row.targetId).pipe(
          Effect.orDie,
        );
      }),

      /** One brief, read-only (A10 B4, B5). */
      briefDetail: Effect.fn(function* ({ params }) {
        const row = yield* openableTarget(fleet, params.targetId);
        return yield* briefDetail(
          fleet,
          stores,
          row.targetId,
          params.moment,
        ).pipe(
          Effect.catch((error) =>
            error._tag === "BriefNotFound"
              ? Effect.fail(error)
              : Effect.die(error),
          ),
        );
      }),

      /** What deleting a brief's stored copy does (A10 B7). */
      briefDeletePlan: Effect.fn(function* ({ params }) {
        const row = yield* openableTarget(fleet, params.targetId);
        return yield* briefDeletePlan(
          fleet,
          stores,
          row.targetId,
          params.moment,
        ).pipe(
          Effect.catch((error) =>
            error._tag === "BriefNotFound"
              ? Effect.fail(error)
              : Effect.die(error),
          ),
        );
      }),

      /** Deletes the stored copy of a brief whose file is missing (A10 B7). */
      deleteBrief: Effect.fn(function* ({ params }) {
        const row = yield* openableTarget(fleet, params.targetId);
        return yield* deleteBrief(
          fleet,
          stores,
          row.targetId,
          params.moment,
        ).pipe(
          Effect.catch((error) =>
            error._tag === "BriefNotFound" ||
            error._tag === "BriefDeleteRefused"
              ? Effect.fail(error)
              : Effect.die(error),
          ),
        );
      }),

      /**
       * The target's goal defaults: the saved record, or the built-in one while the target
       * has saved none (version 0). Read-only and transaction-free.
       */
      goalDefaults: Effect.fn(function* ({ params }) {
        const row = yield* openableTarget(fleet, params.targetId);
        const saved = yield* withTargetStore(stores, row.targetId, (store) =>
          store.goalDefaults(row.targetId),
        ).pipe(Effect.orDie);
        return goalDefaultsView(
          row.targetId,
          saved,
          yield* settingsCatalogue(
            row.targetId,
            saved?.settings ?? builtInGoalSettings(),
          ),
          yield* targetMaxOf(row.targetId),
        );
      }),

      /**
       * Saves the target's goal defaults over the version the edit started from.
       *
       * The version check and the write are one transaction in the store, so of two tabs
       * saving over the same version exactly one wins and the other is refused
       * `GoalSettingsConflict` naming both numbers. The save is logged on the target's
       * event log (`goal.defaults.saved`). Goals that already exist are not touched: they
       * hold copies.
       */
      saveGoalDefaults: Effect.fn(function* ({ params, payload }) {
        const row = yield* openableTarget(fleet, params.targetId);
        // `default` is stored as `null`, whoever sent it (H4).
        const settings = normalizedGoalSettings(payload.settings);
        // The record as stored: D3's unchanged pills, and the chain, so an archived
        // challenger already in it may stay and one being added is refused (fix 1, L3).
        const stored = yield* withTargetStore(stores, row.targetId, (store) =>
          store.goalDefaults(row.targetId),
        ).pipe(Effect.orDie);
        // One ask for the check and the answer (fuq, R1-L7): asked twice, a harness that
        // does not answer would hold the save twice as long.
        const catalogue = yield* settingsCatalogue(
          row.targetId,
          settings,
          stored?.settings,
        );
        yield* checkSettings("defaults", settings, catalogue, {
          previous: stored?.settings,
        });
        const saved = yield* keepConflict(
          withTargetStore(stores, row.targetId, (store) =>
            store
              .saveGoalDefaults(row.targetId, settings, payload.version)
              .pipe(settingsRefusal(row.targetId)),
          ),
        );
        return goalDefaultsView(
          row.targetId,
          saved,
          catalogue,
          yield* targetMaxOf(row.targetId),
        );
      }),

      /**
       * Saves the target's "Run at most (whole target)" (goal port W1). Nothing running is
       * stopped: the next start counts against it. Every goal of the target is told its
       * settings changed, so the loop checks for work that now has room.
       */
      saveTargetRunLimit: Effect.fn(function* ({ params, payload }) {
        const row = yield* openableTarget(fleet, params.targetId);
        const problem = targetConcurrentProblem(payload.maxConcurrent);
        if (problem !== undefined) {
          return yield* new GoalSettingsInvalid({
            record: "target",
            problems: [{ path: "maxConcurrent", message: problem }],
            detail: problem,
          });
        }
        const saved = yield* withTargetStore(stores, row.targetId, (store) =>
          Effect.gen(function* () {
            const limit = yield* store.saveTargetRunLimit(
              row.targetId,
              payload.maxConcurrent,
            );
            const goals = yield* store.runningGoals();
            return { limit, goals };
          }),
        ).pipe(Effect.orDie);
        for (const goalId of saved.goals)
          yield* announce(signals, {
            _tag: "goalChanged",
            targetId: row.targetId,
            goalId,
          });
        return {
          targetId: row.targetId,
          maxConcurrent: saved.limit.maxConcurrent,
          updatedAt: saved.limit.updatedAt,
        };
      }),

      /**
       * One goal's surface tree (SGP): `surfaceStructure` as its agents read it, unchanged,
       * and beside it what only the page counts (round graphids).
       */
      goalSurface: Effect.fn(function* ({ params }) {
        const row = yield* openableTarget(fleet, params.targetId);
        const read = yield* withTargetStore(stores, row.targetId, (store) =>
          Effect.gen(function* () {
            const goal = yield* store.loadGoal(params.goalId);
            if (goal === undefined || goal.targetId !== row.targetId)
              return undefined;
            const { counts, unplacedPositives } = yield* store.surfaceCounts(
              row.targetId,
              params.goalId,
            );
            return {
              nodes: yield* store.surfaceStructure(params.goalId),
              counts,
              unplacedPositives,
            };
          }),
        ).pipe(Effect.orDie);
        if (read === undefined) {
          return yield* new GoalNotFound({
            targetId: row.targetId,
            goalId: params.goalId,
            detail: `no goal '${params.goalId}' is recorded in this target`,
          });
        }
        return { goalId: params.goalId, ...read };
      }),

      /** What one goal has recorded on one node (SGP), from the agents' own reads. */
      goalSurfaceNode: Effect.fn(function* ({ params, query }) {
        const row = yield* openableTarget(fleet, params.targetId);
        const view = yield* withTargetStore(stores, row.targetId, (store) =>
          Effect.gen(function* () {
            const goal = yield* store.loadGoal(params.goalId);
            if (goal === undefined || goal.targetId !== row.targetId)
              return undefined;
            return yield* surfaceNodeRecords(
              store,
              row.targetId,
              params.goalId,
              query.path,
            );
          }),
        ).pipe(
          // A read changes nothing, so the one refusal it has is the unknown path.
          Effect.catchTags({
            SurfaceRefused: (refused) => {
              const refusal = surfaceRefusal(refused);
              return refusal._tag === "SurfacePathUnknown"
                ? Effect.fail(refusal)
                : Effect.die(refused);
            },
            FleetError: Effect.die,
            DatabaseError: Effect.die,
            StoredRowError: Effect.die,
          }),
        );
        if (view === undefined) {
          return yield* new GoalNotFound({
            targetId: row.targetId,
            goalId: params.goalId,
            detail: `no goal '${params.goalId}' is recorded in this target`,
          });
        }
        return view;
      }),

      /** One goal's settings, where they came from and what changed since. */
      /** The goals one goal reads (surface tree ST4), and those it could. */
      goalReads: Effect.fn(function* ({ params }) {
        const row = yield* openableTarget(fleet, params.targetId);
        return yield* goalReadsAfter(
          stores,
          row.targetId,
          params.goalId,
          () => Effect.void,
        ).pipe(Effect.catchTag("GoalLinkRefused", Effect.die));
      }),

      linkGoalRead: Effect.fn(function* ({ params, payload }) {
        const row = yield* openableTarget(fleet, params.targetId);
        return yield* goalReadsAfter(
          stores,
          row.targetId,
          params.goalId,
          (store) =>
            store.linkGoalRead(
              row.targetId,
              params.goalId,
              payload.sourceGoalId,
            ),
        );
      }),

      unlinkGoalRead: Effect.fn(function* ({ params }) {
        const row = yield* openableTarget(fleet, params.targetId);
        return yield* goalReadsAfter(
          stores,
          row.targetId,
          params.goalId,
          (store) =>
            store.unlinkGoalRead(
              row.targetId,
              params.goalId,
              params.sourceGoalId,
            ),
        );
      }),

      goalSettings: Effect.fn(function* ({ params }) {
        const row = yield* openableTarget(fleet, params.targetId);
        const read = yield* keepGoalNotFound(
          withTargetStore(stores, row.targetId, (store) =>
            Effect.gen(function* () {
              yield* settingsGoal(store, row.targetId, params.goalId);
              const goal = yield* store.goalSettings(params.goalId);
              const defaults = yield* store.goalDefaults(row.targetId);
              return { goal, defaultsVersion: defaults?.version ?? 0 };
            }).pipe(settingsRefusal(row.targetId)),
          ),
        );
        return goalSettingsView(
          read.goal,
          read.defaultsVersion,
          yield* settingsCatalogue(row.targetId, read.goal.settings),
          yield* targetMaxOf(row.targetId),
        );
      }),

      /** Saves one goal's settings over the version the edit started from. */
      saveGoalSettings: Effect.fn(function* ({ params, payload }) {
        const row = yield* openableTarget(fleet, params.targetId);
        const read = yield* keepSettingsRefusals(
          withTargetStore(stores, row.targetId, (store) =>
            Effect.gen(function* () {
              yield* settingsGoal(store, row.targetId, params.goalId);
              const settings = normalizedGoalSettings(payload.settings);
              const stored = yield* store.goalSettings(params.goalId);
              // H6 does not show the goal agent (it is picked in the Chat tab's composer
              // and checked there), so a goal's own save does not check it either.
              // One ask for the check and the answer (fuq, R1-L7).
              const catalogue = yield* settingsCatalogue(
                row.targetId,
                settings,
                stored.settings,
              );
              yield* checkSettings(params.goalId, settings, catalogue, {
                goalAgent: false,
                previous: stored.settings,
                inYolo: (yield* store.yoloOf(params.goalId)) !== undefined,
              });
              const goal = yield* store.saveGoalSettings(
                params.goalId,
                settings,
                payload.version,
              );
              const defaults = yield* store.goalDefaults(row.targetId);
              return {
                goal,
                defaultsVersion: defaults?.version ?? 0,
                catalogue,
              };
            }).pipe(settingsRefusal(row.targetId)),
          ),
        );
        yield* announce(signals, {
          _tag: "goalChanged",
          targetId: row.targetId,
          goalId: params.goalId,
        });
        return goalSettingsView(
          read.goal,
          read.defaultsVersion,
          read.catalogue,
          yield* targetMaxOf(row.targetId),
        );
      }),

      /**
       * Copies the target's current defaults over one goal's settings.
       *
       * **A copy, not a check** (fix round 2, by decision). A goal is a snapshot of its
       * defaults, and refusing to copy them because, say, a harness they name has since gone
       * would strand the operator with no way back to the defaults. Whatever is wrong with
       * the copy shows on the goal's Settings tab as marked fields, and the next save there
       * is checked.
       *
       * But for one thing: a goal in YOLO mode keeps a fallback main agent of another family
       * (round yolo1), so defaults that would take it away are refused.
       */
      resetGoalSettings: Effect.fn(function* ({ params, payload }) {
        const row = yield* openableTarget(fleet, params.targetId);
        const read = yield* keepSettingsRefusals(
          withTargetStore(stores, row.targetId, (store) =>
            Effect.gen(function* () {
              yield* settingsGoal(store, row.targetId, params.goalId);
              if ((yield* store.yoloOf(params.goalId)) !== undefined) {
                const copied =
                  (yield* store.goalDefaults(row.targetId))?.settings ??
                  builtInGoalSettings();
                const problems = goalSettingsProblems(
                  copied,
                  yield* settingsCatalogue(row.targetId, copied),
                  { goalAgent: false, inYolo: true },
                ).filter((problem) => problem.path === "fallbackMain");
                if (problems.length > 0)
                  return yield* new GoalSettingsInvalid({
                    record: params.goalId,
                    problems,
                    detail: problems
                      .map((problem) => problem.message)
                      .join(" "),
                  });
              }
              const goal = yield* store.resetGoalSettings(
                row.targetId,
                params.goalId,
                payload.version,
              );
              const defaults = yield* store.goalDefaults(row.targetId);
              return { goal, defaultsVersion: defaults?.version ?? 0 };
            }).pipe(settingsRefusal(row.targetId)),
          ),
        );
        yield* announce(signals, {
          _tag: "goalChanged",
          targetId: row.targetId,
          goalId: params.goalId,
        });
        return goalSettingsView(
          read.goal,
          read.defaultsVersion,
          yield* settingsCatalogue(row.targetId, read.goal.settings),
          yield* targetMaxOf(row.targetId),
        );
      }),

      /** One goal's saved settings become the target's goal defaults. */
      saveGoalSettingsAsDefaults: Effect.fn(function* ({ params, payload }) {
        const row = yield* openableTarget(fleet, params.targetId);
        const saved = yield* keepSettingsRefusals(
          withTargetStore(stores, row.targetId, (store) =>
            Effect.gen(function* () {
              yield* settingsGoal(store, row.targetId, params.goalId);
              // What would become the defaults is the goal's saved record, checked as any
              // defaults save is since every new goal will copy it — except the goal agent,
              // which H6 does not show and the store does not copy (the defaults keep theirs).
              const current = yield* store.goalSettings(params.goalId);
              const defaults = yield* store.goalDefaults(row.targetId);
              // One ask for the check and both answers (fuq, R1-L7).
              const catalogue = yield* settingsCatalogue(
                row.targetId,
                current.settings,
                defaults?.settings,
              );
              yield* checkSettings(
                "defaults",
                current.settings,
                catalogue,
                // The defaults are what changes here, so a pill on an instance no longer
                // configured is kept only where the defaults already hold it (D3), and an
                // archived challenger only where they already name it (fix 1, L3).
                {
                  goalAgent: false,
                  previous: defaults?.settings,
                },
              );
              const moved = yield* store.saveGoalSettingsAsDefaults(
                row.targetId,
                params.goalId,
                payload.goalVersion,
                payload.defaultsVersion,
              );
              return { ...moved, catalogue };
            }).pipe(settingsRefusal(row.targetId)),
          ),
        );
        return {
          goal: goalSettingsView(
            saved.goal,
            saved.defaults.version,
            saved.catalogue,
            yield* targetMaxOf(row.targetId),
          ),
          defaults: goalDefaultsView(
            row.targetId,
            saved.defaults,
            saved.catalogue,
            yield* targetMaxOf(row.targetId),
          ),
        };
      }),

      /** Pins a goal to the top of the list, or unpins it. */
      pinGoal: Effect.fn(function* ({ params, payload }) {
        const row = yield* openableTarget(fleet, params.targetId);
        const goal = yield* keepGoalNotFound(
          withTargetStore(stores, row.targetId, (store) =>
            Effect.gen(function* () {
              yield* settingsGoal(store, row.targetId, params.goalId);
              yield* store.setGoalPinned(params.goalId, payload.pinned);
              return yield* store.loadGoal(params.goalId);
            }).pipe(settingsRefusal(row.targetId)),
          ),
        );
        if (goal === undefined) {
          return yield* new GoalNotFound({
            targetId: row.targetId,
            goalId: params.goalId,
            detail: `no goal '${params.goalId}' is recorded in this target`,
          });
        }
        return yield* goalViewNow(goal);
      }),

      /**
       * Ends a goal as the operator.
       *
       * `endedBy` is the literal `"operator"` and nothing in the payload can change it:
       * the planner's way of ending a goal arrives with the planner and does not go through
       * this route. The store does the refusing — missing goal, another target's goal,
       * already ended — and this handler only translates, so the three can never drift
       * from what the store enforces.
       *
       * **What runs winds down** (slice 6d): the end's transaction starts the goal's
       * wind-down (or escalates a pause's, keeping its clock), and the `goalChanged` this
       * announces drives it — every running worker and the round in flight are asked to wrap
       * up, force-stopped when the window runs out, and every worker and planner session is
       * ended (`plan/goalWindDown.ts`). Mark as complete is the same route.
       *
       * **Its goal-agent sessions are not closed** (bug-forge B, the operator's decision 2,
       * which overrules U13 review 3's close): the operator goes on talking to the goal agent
       * about a goal that has ended. Its writes are refused `goal_ended` as before; it reads.
       */
      endGoal: Effect.fn(function* ({ params, payload }) {
        const row = yield* openableTarget(fleet, params.targetId);
        const ended = yield* withTargetStore(stores, row.targetId, (store) =>
          Effect.gen(function* () {
            yield* store
              .endGoal(
                {
                  callerScope: operatorScope(row.targetId),
                  targetId: row.targetId,
                },
                {
                  operationId: identifier.prefixed("op"),
                  goalId: params.goalId,
                  status: payload.status,
                  endedBy: "operator",
                  reason: payload.reason,
                },
              )
              .pipe(
                Effect.catchTag("MutationError", (error) =>
                  goalRefusal(store, row.targetId, params.goalId, error),
                ),
              );
            return yield* store.loadGoal(params.goalId);
          }),
        ).pipe(
          // Not `orDie`: that would turn the two refusals just produced into defects too.
          // What is left to die is what an operator can do nothing about — the target's
          // file failing to open or to answer, after `openableTarget` said it could.
          Effect.catchTag("FleetError", Effect.die),
          Effect.catchTag("DatabaseError", Effect.die),
          Effect.catchTag("StoredRowError", Effect.die),
        );
        if (ended === undefined) {
          return yield* Effect.die(
            new Error(
              `goal ${params.goalId} was ended and could not be read back`,
            ),
          );
        }
        // Its goal-agent sessions stay open (bug-forge B, the operator's decision 2): the
        // operator goes on talking to the goal agent about a goal that has ended. Its running
        // workers and planner stage wind down instead (slice 6d), driven from the signal below.
        // Its pending critical actions are withdrawn (slice 6a fix 1) — after its end is
        // recorded, which refuses any new one (fix 2) — and nothing is sent or stopped for
        // an ended goal; an answer after it is refused.
        yield* critical.withdrawForGoal(row.targetId, params.goalId);
        yield* announce(signals, {
          _tag: "goalChanged",
          targetId: row.targetId,
          goalId: params.goalId,
        });
        return yield* goalViewNow(ended);
      }),

      /** YOLO mode's switch (round yolo1): see the contract. */
      setGoalYolo: Effect.fn(function* ({ params, payload }) {
        const row = yield* openableTarget(fleet, params.targetId);
        yield* ownedGoal(stores, row.targetId, params.goalId);
        if (yoloMode === undefined) return yield* noYolo;
        const place = { targetId: row.targetId, goalId: params.goalId };
        if (payload.on) yield* yoloMode.turnOn(place, { by: "switch" });
        else yield* yoloMode.turnOff(place);
        return yield* goalViewNow(
          yield* ownedGoal(stores, row.targetId, params.goalId),
        );
      }),

      goalDecisions: Effect.fn(function* ({ params }) {
        const row = yield* openableTarget(fleet, params.targetId);
        const goal = yield* ownedGoal(stores, row.targetId, params.goalId);
        const made = yield* withTargetStore(stores, row.targetId, (store) =>
          store.decisionsOf(params.goalId),
        ).pipe(Effect.orDie);
        return {
          decisions: made.map((each) =>
            decisionView(each, goalIsOpen(goal.status)),
          ),
        };
      }),

      /**
       * Pauses a running goal or resumes a paused one, as the operator. Paused: no new
       * planner rounds and no new attempts start (the store's `openRound` and `claimIntent`
       * refuse them), and what runs winds down (slice 6d): the pause's transaction starts the
       * wind-down and the `goalChanged` below drives it (`plan/goalWindDown.ts`). A Resume
       * inside the window does not cancel it; new work starts under "Run at most".
       *
       * **The first Start** of a goal that has never run (bug-forge B, phase A review) also
       * announces `goalStarted`: the goal loop opens its first planner round at once rather
       * than at the ten-minute heartbeat.
       */
      pauseGoal: Effect.fn(function* ({ params, payload }) {
        const row = yield* openableTarget(fleet, params.targetId);
        let first = false;
        const goal = yield* withTargetStore(stores, row.targetId, (store) =>
          Effect.gen(function* () {
            const changed = yield* store
              .setGoalPaused(
                {
                  callerScope: operatorScope(row.targetId),
                  targetId: row.targetId,
                },
                params.goalId,
                payload.paused,
              )
              .pipe(
                Effect.catchTag("MutationError", (error) =>
                  goalRefusal(store, row.targetId, params.goalId, error),
                ),
              );
            first = changed.first === true;
            return yield* store.loadGoal(params.goalId);
          }),
        ).pipe(
          Effect.catchTag("FleetError", Effect.die),
          Effect.catchTag("DatabaseError", Effect.die),
          Effect.catchTag("StoredRowError", Effect.die),
        );
        if (goal === undefined) {
          return yield* Effect.die(
            new Error(
              `goal ${params.goalId} was paused and could not be read back`,
            ),
          );
        }
        yield* announce(signals, {
          _tag: "goalChanged",
          targetId: row.targetId,
          goalId: params.goalId,
        });
        if (first)
          yield* announce(signals, {
            _tag: "goalStarted",
            targetId: row.targetId,
            goalId: params.goalId,
          });
        return yield* goalViewNow(goal);
      }),

      /**
       * Overview's At a glance (goal-loop slice 5b, A9 H1): `goalGlance` over the very intent
       * views the `intents` route answers, so the two read the same.
       */
      goalGlance: Effect.fn(function* ({ params }) {
        const row = yield* openableTarget(fleet, params.targetId);
        const found = yield* withTargetStore(stores, row.targetId, (store) =>
          Effect.gen(function* () {
            const goal = yield* store.loadGoal(params.goalId);
            if (goal === undefined || goal.targetId !== row.targetId) {
              return undefined;
            }
            return yield* intentViewsOf(
              store,
              yield* store.intentsForGoal(params.goalId),
            );
          }),
        ).pipe(Effect.orDie);
        if (found === undefined) {
          return yield* new GoalNotFound({
            targetId: row.targetId,
            goalId: params.goalId,
            detail: `no goal '${params.goalId}' is recorded in this target`,
          });
        }
        return goalGlance(params.goalId, found);
      }),

      /** The intents under one goal. A goal another target holds is not found here. */
      intents: Effect.fn(function* ({ params }) {
        const row = yield* openableTarget(fleet, params.targetId);
        const found = yield* withTargetStore(stores, row.targetId, (store) =>
          Effect.gen(function* () {
            const goal = yield* store.loadGoal(params.goalId);
            if (goal === undefined || goal.targetId !== row.targetId) {
              return undefined;
            }
            const views = yield* intentViewsOf(
              store,
              yield* store.intentsForGoal(params.goalId),
            );
            // An Open intent held only by a cap says so on its row (goal port D1).
            const waits = yield* capacityWaits(
              store,
              row.targetId,
              params.goalId,
            );
            // Its place in the order the loop starts them (round intentorder).
            const { places, order } = yield* intentPlaces(store, params.goalId);
            const intents = views.map((view): IntentView => {
              if (view.status !== "open") return view;
              const waiting = waits.get(view.intentId);
              const runsNext = places.get(view.intentId);
              return {
                ...view,
                ...(waiting === undefined ? {} : { waiting }),
                ...(runsNext === undefined ? {} : { runsNext }),
              };
            });
            return {
              intents,
              ...(order === undefined ? {} : { runOrder: order }),
            };
          }),
        ).pipe(Effect.orDie);
        if (found === undefined) {
          return yield* new GoalNotFound({
            targetId: row.targetId,
            goalId: params.goalId,
            detail: `no goal '${params.goalId}' is recorded in this target`,
          });
        }
        return found;
      }),

      /**
       * The digest of every observation under one goal, for choosing an anchor from.
       *
       * Read per intent and merged, because the store reads observations by intent and an
       * anchor may be any of the goal's. The merge is by the store's own sequence, so the
       * order is the order they were recorded in whichever intent they sit under. Only the
       * fields a choice needs are mapped (see `GoalObservationView`): this is not a second
       * way to read an observation.
       */
      goalObservations: Effect.fn(function* ({ params }) {
        const row = yield* openableTarget(fleet, params.targetId);
        const found = yield* withTargetStore(stores, row.targetId, (store) =>
          Effect.gen(function* () {
            const goal = yield* store.loadGoal(params.goalId);
            if (goal === undefined || goal.targetId !== row.targetId) {
              return undefined;
            }
            const intents = yield* store.intentsForGoal(params.goalId);
            const lists = yield* Effect.forEach(intents, (intent) =>
              store.observationsForIntent(intent.intentId),
            );
            // The node each dimension is about (fun, R1-L7), by its address.
            const about = new Map(
              (yield* store.dimensionsForGoal(params.goalId)).flatMap(
                (dimension) =>
                  dimension.about === undefined
                    ? []
                    : [[dimension.address, dimension.about] as const],
              ),
            );
            return {
              observations: lists
                .flat()
                .sort((a, b) => a.sequence - b.sequence),
              about,
            };
          }),
        ).pipe(Effect.orDie);
        if (found === undefined) {
          return yield* new GoalNotFound({
            targetId: row.targetId,
            goalId: params.goalId,
            detail: `no goal '${params.goalId}' is recorded in this target`,
          });
        }
        return {
          observations: found.observations.map(
            (observation): GoalObservationView => ({
              observationId: observation.observationId,
              intentId: observation.provenance.intentId,
              testedClaim: observation.testedClaim,
              resultLine: observation.resultLine,
              outcome: observation.outcome,
              ...(observation.inconclusiveReason === undefined
                ? {}
                : { inconclusiveReason: observation.inconclusiveReason }),
              untestedDimensions: dimensionsOf(observation).map((entry) => {
                const about = found.about.get(entry.address);
                return {
                  address: entry.address,
                  text: entry.dimension,
                  ...(about === undefined ? {} : { about }),
                };
              }),
              attemptId: observation.provenance.attemptId,
              assets: observation.assets ?? [],
              ...((observation.requests ?? []).length === 0
                ? {}
                : { requests: observation.requests ?? [] }),
              ...(observation.triage === undefined
                ? {}
                : { triage: observation.triage }),
              ...(observation.workerRefused === true
                ? { workerRefused: true as const }
                : {}),
            }),
          ),
        };
      }),

      /**
       * The briefing a planner round would be given for this goal.
       *
       * Three answers, and each is the one the caller can act on. A goal this target does
       * not hold is {@link GoalNotFound}, decided here before the briefing is built so the
       * builder's own `unknown_goal` is unreachable from this route. A briefing over the
       * ceiling is {@link GoalBriefingRefused} with both numbers and **no briefing**.
       * Otherwise it is the rendered text with its size and the ceiling beside it.
       *
       * `ObservationStore` is provided from the borrowed handle rather than read from this
       * file's context, which is the arrangement the module header describes: the only way
       * to reach a target's store here is to pass a target id to the resolver, so which
       * target a handler reads is answered by the type.
       */
      goalBriefing: Effect.fn(function* ({ params }) {
        const row = yield* openableTarget(fleet, params.targetId);
        const maxChars =
          config.goalBriefingMaxChars ?? DEFAULT_GOAL_BRIEFING_MAX_CHARS;
        const built = yield* withTargetStore(stores, row.targetId, (store) =>
          Effect.gen(function* () {
            const goal = yield* store.loadGoal(params.goalId);
            if (goal === undefined || goal.targetId !== row.targetId) {
              return undefined;
            }
            // What changed since the goal's previous round, in the briefing where the next
            // round's opening goes (goal port G2: one renderer for the task and the tab).
            // Only "why it started" is the round's own, decided when it starts.
            const opening = `${NEXT_ROUND_WHY}\n\n${renderWhatChanged(
              whatChangedOf(
                yield* store.whatChangedSince(params.goalId),
                yield* store.roundsForGoal(params.goalId),
              ),
            )}`;
            return yield* buildGoalBriefing(params.goalId, maxChars, {
              opening,
            }).pipe(
              Effect.map((prepared) => ({ _tag: "built", prepared }) as const),
              // Kept as a value so this route can turn it into the contract's refusal.
              // Everything else stays on the error channel for the `orDie` below, which
              // is what the sibling goal routes do with the store's own failures.
              Effect.catchTag("GoalBriefingTooLarge", (refusal) =>
                Effect.succeed({ _tag: "tooLarge", refusal } as const),
              ),
              Effect.provideService(ObservationStore, store),
            );
          }),
        ).pipe(Effect.orDie);
        if (built === undefined) {
          return yield* new GoalNotFound({
            targetId: row.targetId,
            goalId: params.goalId,
            detail: `no goal '${params.goalId}' is recorded in this target`,
          });
        }
        if (built._tag === "tooLarge") {
          const { sizeChars } = built.refusal;
          return yield* new GoalBriefingRefused({
            reason: "too_large",
            goalId: params.goalId,
            sizeChars,
            maxChars,
            detail:
              `This goal's briefing renders to ${String(sizeChars)} characters, over the ` +
              `${String(maxChars)}-character ceiling, so none was built. A planner is never ` +
              `given a shortened briefing: it would reason from a gap it could not see. ` +
              `Either raise GOAL_BRIEFING_MAX_CHARS on the server, or split this goal into ` +
              `narrower ones.`,
          });
        }
        const { briefing, rendered } = built.prepared;
        return {
          targetId: briefing.targetId,
          goalId: briefing.goalId,
          rendered,
          sizeChars: briefing.sizeChars,
          maxChars,
          preparedAtSequence: briefing.preparedAtSequence,
          intentCount: briefing.intents.length,
          observationCount: briefing.index.length,
        } satisfies GoalBriefingView;
      }),

      /**
       * Adds an intent under a goal, minting both identities the store needs.
       *
       * The write is the store's existing `addIntent`: its goal and target ownership check,
       * its anchoring rule, its receipt and its event. Nothing of that is restated here.
       * The goal is looked up first only so that "no such goal" is a `GoalNotFound` before
       * the store is asked, which leaves its `invalid` meaning the anchoring family and
       * nothing else (see {@link addIntentRefusal}).
       *
       * The intent id and the operation id are minted here for the reason `createGoal`'s
       * are. The suggestion fields are forwarded only when present, so an absent one stays
       * absent in the store rather than becoming an empty opinion.
       */
      createIntent: Effect.fn(function* ({ params, payload }) {
        const row = yield* openableTarget(fleet, params.targetId);
        const intentId = identifier.newIntentId();
        const created = yield* withTargetStore(stores, row.targetId, (store) =>
          Effect.gen(function* () {
            const goal = yield* store.loadGoal(params.goalId);
            if (goal === undefined || goal.targetId !== row.targetId) {
              return undefined;
            }
            // An ended goal takes no new intent from the operator either (goal port G2 fix 2,
            // G2 review 2 nit): nothing under it is dispatched any more, and a planner round
            // and the goal agent are refused the same.
            if (!goalIsOpen(goal.status)) {
              return yield* new IntentRefused({
                reason: "not_allowed",
                detail: `goal ${params.goalId} is ${goal.status}, so it takes no new intent and nothing was added: nothing under an ended goal is run. An ended goal is not reopened; a different conclusion is a new goal.`,
              });
            }
            yield* store
              .addIntent(
                {
                  callerScope: operatorScope(row.targetId),
                  targetId: row.targetId,
                },
                {
                  operationId: identifier.prefixed("op"),
                  goalId: params.goalId,
                  intentId,
                  question: payload.question,
                  anchorObservationIds: payload.anchorObservationIds,
                  addressesDimension: payload.addressesDimension,
                  nodes: payload.nodes,
                  ...(payload.suggestedInstanceId === undefined
                    ? {}
                    : { suggestedInstanceId: payload.suggestedInstanceId }),
                  ...(payload.suggestedModel === undefined
                    ? {}
                    : { suggestedModel: payload.suggestedModel }),
                  ...(payload.suggestedModelOptions === undefined
                    ? {}
                    : {
                        suggestedModelOptions: payload.suggestedModelOptions,
                      }),
                },
              )
              .pipe(Effect.catchTag("MutationError", addIntentRefusal));
            const intent = yield* store.intent(intentId);
            return intent === undefined
              ? undefined
              : (yield* intentViewsOf(store, [intent]))[0];
          }),
        ).pipe(
          Effect.catchTag("FleetError", Effect.die),
          Effect.catchTag("DatabaseError", Effect.die),
          Effect.catchTag("StoredRowError", Effect.die),
        );
        if (created === undefined) {
          // Reached for the missing-goal case (the `undefined` above) and, in principle,
          // for an intent that was written and could not be read back; the goal is read
          // again to tell which, so the 404 is only ever said of a goal that is not there.
          const goal = yield* withTargetStore(stores, row.targetId, (store) =>
            store.loadGoal(params.goalId),
          ).pipe(Effect.orDie);
          if (goal === undefined || goal.targetId !== row.targetId) {
            return yield* new GoalNotFound({
              targetId: row.targetId,
              goalId: params.goalId,
              detail: `no goal '${params.goalId}' is recorded in this target`,
            });
          }
          return yield* Effect.die(
            new Error(
              `intent ${intentId} was written and could not be read back`,
            ),
          );
        }
        // An intent the operator added open is a dispatch check (goal port B1): the loop
        // may start it now rather than at the next heartbeat.
        if (created.status === "open")
          yield* announce(signals, {
            _tag: "intentOpened",
            targetId: row.targetId,
            goalId: created.goalId,
            intentId: created.intentId,
          });
        return created;
      }),

      /**
       * Rejects a proposed or open intent as the operator, with the reason it requires
       * (goal-loop slice 5a). The store does the refusing and this handler only
       * translates, through {@link rejectRefusal}.
       */
      rejectIntent: Effect.fn(function* ({ params, payload }) {
        const row = yield* openableTarget(fleet, params.targetId);
        // A reason must name what and why (thin briefing 4): the planner reads it as
        // closing this intent only, so a vague one is refused before anything is written.
        if (!isSpecificReason(payload.reason)) {
          return yield* new IntentRefused({
            reason: "invalid",
            detail: SPECIFIC_REASON_REFUSAL,
          });
        }
        const rejected = yield* withTargetStore(stores, row.targetId, (store) =>
          Effect.gen(function* () {
            yield* store
              .rejectIntent(
                {
                  callerScope: operatorScope(row.targetId),
                  targetId: row.targetId,
                },
                {
                  operationId: identifier.prefixed("op"),
                  intentId: params.intentId,
                  reason: payload.reason,
                },
              )
              .pipe(
                Effect.catchTag("MutationError", (error) =>
                  rejectRefusal(store, row.targetId, params.intentId, error),
                ),
              );
            const intent = yield* store.intent(params.intentId);
            return intent === undefined
              ? undefined
              : (yield* intentViewsOf(store, [intent]))[0];
          }),
        ).pipe(
          Effect.catchTag("FleetError", Effect.die),
          Effect.catchTag("DatabaseError", Effect.die),
          Effect.catchTag("StoredRowError", Effect.die),
        );
        if (rejected === undefined) {
          return yield* Effect.die(
            new Error(
              `intent ${params.intentId} was rejected and could not be read back`,
            ),
          );
        }
        return rejected;
      }),

      /**
       * Suggest a worker… (H4f): a worker for the end of the intent's chain, recorded in its
       * history as suggested by the operator.
       */
      suggestWorker: Effect.fn(function* ({ params, payload }) {
        const row = yield* openableTarget(fleet, params.targetId);
        const why = payload.why?.trim() ?? "";
        // An active worker definition of this target (slice 5b): an archived one keeps
        // running where it is, and is never added to a chain.
        const definitionProblem = workerChoiceProblem(
          (yield* settingsCatalogue(row.targetId)).definitions,
          payload.definitionId,
        );
        if (definitionProblem !== undefined)
          return yield* new IntentRefused({
            reason: "invalid",
            detail: `${definitionProblem} Nothing was added.`,
          });
        const suggested = yield* withTargetStore(
          stores,
          row.targetId,
          (store) =>
            Effect.gen(function* () {
              yield* store
                .suggestWorker(
                  {
                    callerScope: operatorScope(row.targetId),
                    targetId: row.targetId,
                  },
                  params.intentId,
                  {
                    definitionId: payload.definitionId,
                    pill: payload.pill,
                    from: "operator",
                    stage: null,
                    why: why === "" ? null : why,
                  },
                )
                .pipe(
                  Effect.catchTag(
                    "ChainStepRefused",
                    (
                      refusal,
                    ): Effect.Effect<never, IntentNotFound | IntentRefused> =>
                      refusal.reason === "unknown_intent"
                        ? Effect.fail(
                            new IntentNotFound({
                              targetId: row.targetId,
                              intentId: params.intentId,
                              detail: refusal.detail,
                            }),
                          )
                        : Effect.fail(
                            new IntentRefused({
                              reason: "not_allowed",
                              detail: refusal.detail,
                            }),
                          ),
                  ),
                );
              const intent = yield* store.intent(params.intentId);
              return intent === undefined
                ? undefined
                : (yield* intentViewsOf(store, [intent]))[0];
            }),
        ).pipe(
          Effect.catchTag("FleetError", Effect.die),
          Effect.catchTag("DatabaseError", Effect.die),
          Effect.catchTag("StoredRowError", Effect.die),
        );
        if (suggested === undefined) {
          return yield* Effect.die(
            new Error(
              `intent ${params.intentId} was given a worker and could not be read back`,
            ),
          );
        }
        return suggested;
      }),

      /** Resume in another worker… (H4g): a new attempt from a stopped or uncertain one. */
      resumeIntent: Effect.fn(function* ({ params, payload }) {
        const row = yield* openableTarget(fleet, params.targetId);
        // Another worker for the chain worker (slice 5b): one of the target's loaded
        // workers, by name (goal port slice F).
        if (payload.definitionId !== undefined) {
          const definitions = (yield* settingsCatalogue(row.targetId))
            .definitions;
          const problem = workerChoiceProblem(
            definitions,
            payload.definitionId,
          );
          if (problem !== undefined)
            return yield* new RunRefused({
              reason: "definition_unavailable",
              detail: `${problem} Nothing was started.`,
            });
        }
        return yield* supervisor.resume({
          targetId: row.targetId,
          intentId: params.intentId,
          fromAttemptId: payload.fromAttemptId,
          workerIndex: payload.workerIndex,
          definitionId: payload.definitionId,
          workspace: row.workspacePath ?? config.workspaceRoot,
          targetFolder: row.workspacePath !== undefined,
          title: `bit: ${row.name}`,
        });
      }),

      /** Approves a proposed intent: it becomes `open` and may run. */
      approveIntent: Effect.fn(function* ({ params }) {
        return yield* operatorIntentMove(params, "approve");
      }),

      /** Reopens an intent a planner round closed: it becomes `open`. */
      reopenIntent: Effect.fn(function* ({ params }) {
        return yield* operatorIntentMove(params, "reopen");
      }),

      /**
       * Opens one planner round on a goal, and answers without waiting for it.
       *
       * The checks before the supervisor is asked are `startRun`'s, in the same order and
       * for the same reason: writing to a target is refused exactly where reading it is.
       * The goal is then checked here so that "no such goal in this target" is a
       * {@link GoalNotFound} before anything is claimed — the supervisor's own
       * `goal_not_found` covers the same case, and having it decided here keeps the 404
       * and the 409 from both being plausible answers to one mistake.
       *
       * Everything after that is {@link PlanSupervisor}: by the time it returns, the goal
       * briefing has been rendered and measured against the ceiling, the `planner_rounds`
       * row exists, the goal claim is held, the round's own directory is made, a
       * round-scoped credential is minted and the **planner** MCP endpoint is registered
       * under it, and the prompt has been accepted. This handler has no part in how the
       * round ends.
       *
       * **Nothing in the request chooses where the round runs.** The planning directory
       * comes from the registry, keyed by the round id the supervisor mints; and the
       * workspace is passed only so the containment check can refuse a planning directory
       * inside the engagement folder. `row.workspacePath ?? undefined` is explicit because
       * that check does not run for a caller who omits the field — `undefined` here says
       * "this target has no folder", which is a statement rather than an omission.
       *
       * `GoalBriefingTooLarge` is turned into the same {@link GoalBriefingRefused} the
       * briefing route answers with, so an operator meets one refusal for one fact; the
       * round started nothing when it is raised. `FleetError`'s `invalid_role_id` reaches
       * here already mapped — the supervisor's own `refuse` turns it into
       * `planning_directory_unusable` rather than letting it default to a missing target —
       * which matters because this file routes an unhandled reason to `Effect.die`.
       */
      plan: Effect.fn(function* ({ params, payload }) {
        const directive = payload?.directive?.trim() ?? "";
        const row = yield* openableTarget(fleet, params.targetId);
        const goal = yield* withTargetStore(stores, row.targetId, (store) =>
          store.loadGoal(params.goalId),
        ).pipe(Effect.orDie);
        if (goal === undefined || goal.targetId !== row.targetId) {
          return yield* new GoalNotFound({
            targetId: row.targetId,
            goalId: params.goalId,
            detail: `no goal '${params.goalId}' is recorded in this target`,
          });
        }
        return yield* planner
          .start({
            targetId: row.targetId,
            goalId: params.goalId,
            workspace: row.workspacePath ?? undefined,
            title: `bit planner: ${row.name}`,
            briefingMaxChars:
              config.goalBriefingMaxChars ?? DEFAULT_GOAL_BRIEFING_MAX_CHARS,
            trigger: { startedBy: "plan_next" },
            // The operator's instruction for this round, when the request names one (ST3c,
            // item 12): its main agent's opening carries it. Blank is none.
            ...(directive === "" ? {} : { directive }),
          })
          .pipe(
            Effect.catchTag("GoalBriefingTooLarge", (refusal) =>
              Effect.fail(
                new GoalBriefingRefused({
                  reason: "too_large",
                  goalId: params.goalId,
                  sizeChars: refusal.sizeChars,
                  maxChars: refusal.maxChars,
                  detail:
                    `This goal's briefing renders to ${String(refusal.sizeChars)} characters, over the ` +
                    `${String(refusal.maxChars)}-character ceiling, so no planner round was opened and ` +
                    `nothing was started. A planner is never given a shortened briefing: it would reason ` +
                    `from a gap it could not see. Either raise GOAL_BRIEFING_MAX_CHARS on the server, or ` +
                    `split this goal into narrower ones.`,
                }),
              ),
            ),
          );
      }),

      /**
       * The planner rounds of one goal, newest first, with what each concluded.
       *
       * The rows, read through the same goal-ownership check the sibling goal routes use.
       * `intentsAdded` comes with each row from the store, which counts the round's own
       * `create_exploration_intent` receipts — so a round that stopped because its budget ran out is
       * distinguishable from one that stopped because it had nothing more to say.
       */
      goalRounds: Effect.fn(function* ({ params, query }) {
        const row = yield* openableTarget(fleet, params.targetId);
        const found = yield* withTargetStore(stores, row.targetId, (store) =>
          Effect.gen(function* () {
            const goal = yield* store.loadGoal(params.goalId);
            if (goal === undefined || goal.targetId !== row.targetId) {
              return undefined;
            }
            // The newest page only (goal port G2, G1 review L4): this is polled while a
            // round runs, and a goal's rounds grow with the loop.
            const limit = Math.min(
              GOAL_ROUNDS_MAX,
              Math.max(1, Math.floor(query.limit ?? GOAL_ROUNDS_PAGE)),
            );
            const page = yield* store.roundPageForGoal(params.goalId, limit);
            return {
              rounds: yield* roundViews(
                store,
                params.goalId,
                page.rounds.map((round, index) => ({
                  round,
                  number: page.total - index,
                })),
              ),
              total: page.total,
              // A round the loop could not start, said in the round list (goal port B1).
              loopRefusal: yield* store.pendingLoopRoundRefusal(params.goalId),
            };
          }),
        ).pipe(Effect.orDie);
        if (found === undefined) {
          return yield* new GoalNotFound({
            targetId: row.targetId,
            goalId: params.goalId,
            detail: `no goal '${params.goalId}' is recorded in this target`,
          });
        }
        return {
          rounds: found.rounds,
          total: found.total,
          ...(found.loopRefusal === undefined
            ? {}
            : {
                loopRefusal: {
                  at: found.loopRefusal.at,
                  detail: found.loopRefusal.detail,
                  ...(found.loopRefusal.trigger === undefined
                    ? {}
                    : { trigger: found.loopRefusal.trigger }),
                },
              }),
        };
      }),

      /**
       * One goal's conversation, replayed from the harness.
       *
       * The goal is checked here so a stale deep link is a `404` rather than a `200` with
       * an empty conversation. After that this route
       * **cannot fail**: every way of having no prose is one of
       * {@link GoalConversationSource}'s five answers with a sentence, and for a
       * conversation last opened weeks ago "the harness has deleted it" is the expected
       * answer rather than a fault.
       *
       * Two things it says that no other route can. `live` is whether *this process* holds
       * the session, which is false after a restart even when the words come back — so the
       * view can say the conversation is readable and not continuable. And `source:
       * "absent"` is a goal nobody has talked to, which is a different fact from a
       * conversation whose words are gone.
       */
      goalConversation: Effect.fn(function* ({ params, query }) {
        const row = yield* openableTarget(fleet, params.targetId);
        yield* ownedGoal(stores, row.targetId, params.goalId);
        return yield* conversations.replay({
          targetId: row.targetId,
          goalId: params.goalId,
          goalSessionId: query.session,
        });
      }),

      /** A goal's goal-agent sessions, for the Chat tab's picker (slice 6a, A9 H2b). */
      goalSessions: Effect.fn(function* ({ params }) {
        const row = yield* openableTarget(fleet, params.targetId);
        yield* ownedGoal(stores, row.targetId, params.goalId);
        return yield* conversations.sessions({
          targetId: row.targetId,
          goalId: params.goalId,
        });
      }),

      /** New session (A9 H2b): a fresh goal-agent session with this first message. */
      newGoalSession: Effect.fn(function* ({ params, payload }) {
        const row = yield* openableTarget(fleet, params.targetId);
        yield* ownedGoal(stores, row.targetId, params.goalId);
        const { draft, uploads } = yield* messageWithFiles(
          payload,
          NewGoalSessionDraft,
          uploadLimitsOf(config),
        );
        // What the operator staged in the new session's model pill (round uata, UAT item
        // 10), when they staged anything: checked by the conversation, never trusted here.
        const openOn =
          draft.instanceId === undefined &&
          draft.model === undefined &&
          draft.modelOptions === undefined
            ? undefined
            : {
                ...(draft.instanceId === undefined
                  ? {}
                  : { instanceId: draft.instanceId }),
                ...(draft.model === undefined ? {} : { model: draft.model }),
                ...(draft.modelOptions === undefined
                  ? {}
                  : { modelOptions: draft.modelOptions }),
              };
        return yield* conversations.send({
          targetId: row.targetId,
          goalId: params.goalId,
          newSession: true,
          text: draft.text,
          ...(uploads.length === 0 ? {} : { uploads }),
          ...(openOn === undefined ? {} : { openOn }),
        });
      }),

      /** Ends one goal-agent session from the picker (slice 6a). */
      endGoalSession: Effect.fn(function* ({ params }) {
        const row = yield* openableTarget(fleet, params.targetId);
        yield* ownedGoal(stores, row.targetId, params.goalId);
        const began = Date.now();
        const ended = yield* conversations.endSession({
          targetId: row.targetId,
          goalId: params.goalId,
          goalSessionId: params.goalSessionId,
        });
        // Its pending critical actions, after its end is recorded (fix 2, F2): each under
        // its permit, and never one an Approve once or a Stop worker already claimed.
        const withdrawn = yield* critical.withdrawForSession(
          row.targetId,
          params.goalSessionId,
          began,
        );
        yield* yoloRequests?.withdrawForSession(
          row.targetId,
          params.goalSessionId,
        ) ?? Effect.void;
        return { ...ended, withdrawnCritical: withdrawn };
      }),

      /**
       * Says something to one goal's agent.
       *
       * `202` and no waiting: the turn is the model's to take, and what the agent says
       * arrives on the `live` stream carrying {@link LiveItem.goalId}. The same shape as
       * `plan` and `startRun` — this route makes something durable happen and answers
       * before the work it started is done.
       *
       * **The first message is the one that does the work**, and all of it is
       * {@link GoalConversations}: the goal's own directory under
       * `targets/<id>/goal/<goalId>/`, a session on the
       * default harness, a credential with **no clock expiry** (the spec's decision 4), the
       * goal MCP endpoint registered under that credential, and the operator's words below
       * a preamble. A later message is a second prompt into the same session, queued behind
       * whatever it is doing rather than cutting it off.
       *
       * Nothing in the request chooses any of that. The payload is the operator's text —
       * see {@link GoalMessageDraft} on why no model, harness, session or directory is
       * nameable here — and a goal this target does not hold is a `404` before a session is
       * opened for it.
       */
      sendGoalMessage: Effect.fn(function* ({ params, payload, query }) {
        const row = yield* openableTarget(fleet, params.targetId);
        yield* ownedGoal(stores, row.targetId, params.goalId);
        const { draft, uploads } = yield* messageWithFiles(
          payload,
          GoalMessageDraft,
          uploadLimitsOf(config),
        );
        return yield* conversations.send({
          targetId: row.targetId,
          goalId: params.goalId,
          goalSessionId: query.session,
          text: draft.text,
          ...(uploads.length === 0 ? {} : { uploads }),
          ...(draft.urgency === undefined ? {} : { urgency: draft.urgency }),
        });
      }),

      /**
       * Stops the turn running in one goal's conversation, and keeps it (A6 F5).
       *
       * A goal this target does not hold is a `404` before anything is asked; the rest is
       * {@link GoalConversations.stopTurn}'s.
       */
      stopGoalTurn: Effect.fn(function* ({ params, query }) {
        const row = yield* openableTarget(fleet, params.targetId);
        yield* ownedGoal(stores, row.targetId, params.goalId);
        return yield* conversations.stopTurn({
          targetId: row.targetId,
          goalId: params.goalId,
          goalSessionId: query.session,
        });
      }),

      /**
       * Answers the question in the goal chat's dock (goal-loop slice 4b): the agent's own,
       * or — by its `cra_` id — a critical action of the session (slice 6a), which bit
       * answers itself and acts on only here.
       */
      answerGoalQuestion: Effect.fn(function* ({ params, payload, query }) {
        const row = yield* openableTarget(fleet, params.targetId);
        yield* ownedGoal(stores, row.targetId, params.goalId);
        if (isYoloRequestId(params.questionId) && yoloRequests !== undefined) {
          return yield* yoloRequests.answer({
            targetId: row.targetId,
            goalId: params.goalId,
            goalSessionId: query.session,
            requestId: params.questionId,
            answers: payload.answers,
          });
        }
        if (isCriticalActionId(params.questionId)) {
          return yield* critical.answer({
            targetId: row.targetId,
            goalId: params.goalId,
            goalSessionId: query.session,
            actionId: params.questionId,
            answers: payload.answers,
          });
        }
        return yield* conversations.answerQuestion({
          targetId: row.targetId,
          goalId: params.goalId,
          goalSessionId: query.session,
          questionId: params.questionId,
          answers: payload.answers,
        });
      }),

      /** Dismisses the dock's question: nothing of a critical action is sent or stopped. */
      dismissGoalQuestion: Effect.fn(function* ({ params, query }) {
        const row = yield* openableTarget(fleet, params.targetId);
        yield* ownedGoal(stores, row.targetId, params.goalId);
        if (isYoloRequestId(params.questionId) && yoloRequests !== undefined) {
          return yield* yoloRequests.dismiss({
            targetId: row.targetId,
            goalId: params.goalId,
            goalSessionId: query.session,
            requestId: params.questionId,
          });
        }
        if (isCriticalActionId(params.questionId)) {
          return yield* critical.dismiss({
            targetId: row.targetId,
            goalId: params.goalId,
            goalSessionId: query.session,
            actionId: params.questionId,
          });
        }
        return yield* conversations.dismissQuestion({
          targetId: row.targetId,
          goalId: params.goalId,
          goalSessionId: query.session,
          questionId: params.questionId,
        });
      }),

      /** One goal's planner questions and notes, newest first (goal-loop slice 4b, H1). */
      plannerChannels: Effect.fn(function* ({ params }) {
        const row = yield* openableTarget(fleet, params.targetId);
        yield* ownedGoal(stores, row.targetId, params.goalId);
        return yield* titledChannels(row.targetId, params.goalId);
      }),

      /**
       * Answer on a planner question (H1): the "Answer the planner's question" brief, as this
       * target has it, opens a NEW goal-agent session (slice 6a, as the design says), whose
       * agent records the answer the operator confirms. Its id is in the answer, and the
       * Chat tab opens on it. Nothing is recorded as answered here.
       */
      answerPlannerQuestion: Effect.fn(function* ({ params }) {
        const row = yield* openableTarget(fleet, params.targetId);
        const goal = yield* ownedGoal(stores, row.targetId, params.goalId);
        if (!goalIsOpen(goal.status)) {
          return yield* new PlannerQuestionRefused({
            questionId: params.questionId,
            reason: "goal_ended",
            detail: `goal ${params.goalId} is ${goal.status}; nothing is asked or answered under an ended goal`,
          });
        }
        const read = yield* withTargetStore(stores, row.targetId, (store) =>
          Effect.all({
            questions: store.plannerQuestions(params.goalId),
            template: briefText(store, row.targetId, "answer-question"),
            decided: store.decisionsOf(params.goalId),
          }),
        ).pipe(Effect.orDie);
        const question = read.questions.find(
          (candidate) => candidate.questionId === params.questionId,
        );
        if (question === undefined) {
          return yield* new PlannerQuestionRefused({
            questionId: params.questionId,
            reason: "unknown_question",
            detail: `goal ${params.goalId} has no planner question ${params.questionId}`,
          });
        }
        // One an agent settled for the operator is still theirs to answer (round yolo1).
        const agents = read.decided.some(
          (made) =>
            made.subjectId === params.questionId && made.overruledAt === null,
        );
        if (question.state !== "open" && !agents) {
          return yield* new PlannerQuestionRefused({
            questionId: params.questionId,
            reason: "not_open",
            detail: `planner question #${String(question.number)} is ${question.state}; Reopen it first to answer it again`,
          });
        }
        const key = `${row.targetId}/${params.goalId}/${params.questionId}`;
        const reopens = question.earlierAnswers.length;
        // Checked and claimed with no yield between, so two requests cannot both pass.
        const sent = answerBriefs.get(key);
        if (
          sent !== undefined &&
          sent.reopens === reopens &&
          (sent.sessionId === undefined ||
            conversations.live(sent.sessionId) !== undefined)
        ) {
          return yield* new PlannerQuestionRefused({
            questionId: params.questionId,
            reason: "already_sent",
            detail: `Answer for planner question #${String(question.number)} was already sent to a goal-agent session that is still open, and no answer is recorded yet, so it was not sent again. Carry on in that session of the goal chat.`,
          });
        }
        const claim: {
          sessionId: string | undefined;
          readonly reopens: number;
        } = { sessionId: undefined, reopens };
        answerBriefs.set(key, claim);
        /*
         * Opened in the server's scope and only awaited here. A page reloaded or closed while
         * its Answer was out interrupted this handler, which cut the open between the
         * session's row and its first message: the goal was left with a session nothing was
         * ever said in, and the question in no chat at all.
         */
        const opening = yield* conversations
          .send({
            targetId: row.targetId,
            goalId: params.goalId,
            // Answer opens a new goal-agent session with the brief (slice 6a, A9).
            newSession: true,
            bitMessage: true,
            text: answerQuestionMessage(read.template, {
              questionId: question.questionId,
              question: question.question,
              suggestedAnswers: question.suggestedAnswers,
              why: question.why,
              // A reopened question: the brief says so and quotes the answer before.
              earlierAnswers: question.earlierAnswers.map(
                (earlier) => earlier.answer,
              ),
            }),
          })
          .pipe(
            Effect.onExit((exit) =>
              Effect.sync(() => {
                if (answerBriefs.get(key) !== claim) return;
                if (exit._tag === "Success") {
                  claim.sessionId = exit.value.goalSessionId;
                } else {
                  answerBriefs.delete(key);
                }
              }),
            ),
            Effect.forkIn(groupScope),
          );
        return yield* Fiber.join(opening);
      }),

      /** Reopen on an answered planner question (H1e): open again, its answer kept. */
      reopenPlannerQuestion: Effect.fn(function* ({ params }) {
        const row = yield* openableTarget(fleet, params.targetId);
        const goal = yield* ownedGoal(stores, row.targetId, params.goalId);
        if (!goalIsOpen(goal.status)) {
          return yield* new PlannerQuestionRefused({
            questionId: params.questionId,
            reason: "goal_ended",
            detail: `goal ${params.goalId} is ${goal.status}; an ended goal's questions are not reopened`,
          });
        }
        const reopened = yield* withTargetStore(stores, row.targetId, (store) =>
          Effect.result(
            store.reopenQuestion({
              targetId: row.targetId,
              goalId: params.goalId,
              questionId: params.questionId,
              callerScope: operatorScope(row.targetId),
            }),
          ),
        ).pipe(Effect.orDie);
        if (reopened._tag === "Failure") {
          const failure = reopened.failure;
          if (failure._tag === "ChannelWriteRefused") {
            return yield* new PlannerQuestionRefused({
              questionId: params.questionId,
              reason:
                failure.reason === "unknown_question"
                  ? "unknown_question"
                  : "not_answered",
              detail: failure.detail,
            });
          }
          return yield* Effect.die(failure);
        }
        return yield* titledChannels(row.targetId, params.goalId);
      }),

      /**
       * Dismiss on an open planner question (round uata, UAT item 4): it is withdrawn. The
       * goal's status is not asked: an ended goal's leftover question can be put away too.
       */
      dismissPlannerQuestion: Effect.fn(function* ({ params }) {
        const row = yield* openableTarget(fleet, params.targetId);
        yield* ownedGoal(stores, row.targetId, params.goalId);
        const dismissed = yield* withTargetStore(
          stores,
          row.targetId,
          (store) =>
            Effect.result(
              store.dismissQuestion({
                targetId: row.targetId,
                goalId: params.goalId,
                questionId: params.questionId,
                callerScope: operatorScope(row.targetId),
              }),
            ),
        ).pipe(Effect.orDie);
        if (dismissed._tag === "Failure") {
          const failure = dismissed.failure;
          if (failure._tag === "ChannelWriteRefused") {
            return yield* new PlannerQuestionRefused({
              questionId: params.questionId,
              reason:
                failure.reason === "unknown_question"
                  ? "unknown_question"
                  : "not_open",
              detail: failure.detail,
            });
          }
          return yield* Effect.die(failure);
        }
        // An Answer brief sent for it is no longer a reason to refuse a later Answer.
        answerBriefs.delete(
          `${row.targetId}/${params.goalId}/${params.questionId}`,
        );
        return yield* titledChannels(row.targetId, params.goalId);
      }),

      /**
       * Moves one goal's conversation onto another model of its harness (A6 F4).
       *
       * A goal this target does not hold is a `404` before anything is read; the rest —
       * the pinned harness, the catalogue, the live session, the row — is
       * {@link GoalConversations.switchModel}'s.
       */
      switchGoalModel: Effect.fn(function* ({ params, payload, query }) {
        const row = yield* openableTarget(fleet, params.targetId);
        yield* ownedGoal(stores, row.targetId, params.goalId);
        return yield* conversations.switchModel({
          targetId: row.targetId,
          goalId: params.goalId,
          goalSessionId: query.session,
          model: payload.model,
          ...(payload.modelOptions === undefined
            ? {}
            : { modelOptions: payload.modelOptions }),
        });
      }),

      /**
       * Stops one planner round.
       *
       * Two checks before the supervisor is asked, and they answer two different questions.
       * The **row** says whether this goal has such a round at all — a `RoundNotFound` if
       * not, which is a request built from the wrong pieces. The **fiber map** says whether
       * this process is driving it, and that is the supervisor's own `unknown_round`: the
       * ordinary answer for a round that already settled, and for a row a dead process left
       * for the startup sweep. Deciding the first here keeps the 404 and the 409 from both
       * being plausible answers to one mistake, exactly as `plan` does for the goal.
       *
       * The row is re-read **after** the stop rather than before, because the stop is what
       * makes it true: by the time the supervisor returns, the harness has been asked to
       * interrupt, the status is `interrupted`, the credential is revoked and the write
       * fence is superseded. A row read before would be the running one.
       */
      stopRound: Effect.fn(function* ({ params }) {
        return yield* stoppedRound(params, planner.stop(params.roundId));
      }),
      /**
       * Stop butler (ST3c, B): {@link stopRound}'s shape, for the butler's stage alone. The
       * row re-read after it is the round still running, its butler stage `interrupted`.
       */
      stopButler: Effect.fn(function* ({ params }) {
        return yield* stoppedRound(params, planner.stopButler(params.roundId));
      }),

      /** One round's drafts and what its main agent promoted or closed (H3, H3b). */
      roundDrafts: Effect.fn(function* ({ params }) {
        const row = yield* openableTarget(fleet, params.targetId);
        const found = yield* withTargetStore(stores, row.targetId, (store) =>
          Effect.gen(function* () {
            const round = yield* store.loadRound(params.roundId);
            if (
              round === undefined ||
              round.targetId !== row.targetId ||
              round.goalId !== params.goalId
            )
              return undefined;
            const drafts = yield* store.roundDrafts(params.roundId);
            const intents = yield* intentViewsOf(
              store,
              (yield* store.intentsForGoal(params.goalId)).filter(
                (intent) => intent.promotion?.roundId === params.roundId,
              ),
            );
            return { drafts, intents };
          }),
        ).pipe(Effect.orDie);
        if (found === undefined)
          return yield* roundNotFound(row.targetId, params);
        return {
          roundId: params.roundId,
          drafts: found.drafts.map((draft) => ({
            draftId: draft.draftId,
            stage: draft.stage,
            thesis: draft.thesis,
            conditions: draft.conditions,
            requests: draft.requests,
            whyNew: draft.whyNew,
            ...(draft.sideQuestWhy === undefined
              ? {}
              : { sideQuestWhy: draft.sideQuestWhy }),
            createdAt: draft.createdAt,
            suggestions: draft.suggestions.map((suggestion) => ({
              suggestionId: suggestion.suggestionId,
              stage: suggestion.stage,
              text: suggestion.text,
              createdAt: suggestion.createdAt,
            })),
            intentId: draft.intentId,
          })),
          promoted: found.intents,
        };
      }),

      /** One stage's exact message, read-only. */
      stageBriefing: Effect.fn(function* ({ params }) {
        const row = yield* openableTarget(fleet, params.targetId);
        const found = yield* withTargetStore(stores, row.targetId, (store) =>
          Effect.gen(function* () {
            const round = yield* store.loadRound(params.roundId);
            if (
              round === undefined ||
              round.targetId !== row.targetId ||
              round.goalId !== params.goalId
            )
              return undefined;
            const stages = yield* store.roundStages(params.roundId);
            if (!stages.some((stage) => stage.stage === params.stage))
              return { _tag: "noStage" as const, stages: stages.length };
            return {
              _tag: "found" as const,
              text: yield* store.stageMessage(params.roundId, params.stage),
            };
          }),
        ).pipe(Effect.orDie);
        if (found === undefined)
          return yield* roundNotFound(row.targetId, params);
        // A stage the round does not have is not found, rather than an empty briefing
        // (goal port P4, P3 review nit).
        if (found._tag === "noStage")
          return yield* Effect.fail(
            new RoundNotFound({
              targetId: row.targetId,
              goalId: params.goalId,
              roundId: params.roundId,
              detail: `planner round '${params.roundId}' has no stage ${String(params.stage)}: it has ${String(found.stages)}`,
            }),
          );
        const text = found.text ?? "";
        return {
          roundId: params.roundId,
          stage: params.stage,
          text,
          chars: text.length,
        };
      }),

      /** One stage's transcript, replayed from its harness session. */
      stageNarration: Effect.fn(function* ({ params }) {
        const row = yield* openableTarget(fleet, params.targetId);
        const found = yield* withTargetStore(stores, row.targetId, (store) =>
          Effect.gen(function* () {
            const round = yield* store.loadRound(params.roundId);
            if (
              round === undefined ||
              round.targetId !== row.targetId ||
              round.goalId !== params.goalId
            )
              return undefined;
            const stages = yield* store.roundStages(params.roundId);
            return {
              round,
              stage: stages.find((stage) => stage.stage === params.stage),
            };
          }),
        ).pipe(Effect.orDie);
        if (found === undefined)
          return yield* roundNotFound(row.targetId, params);
        const stage = found.stage;
        // A stage is narrated from its own session, as a round once was from its one.
        return yield* roundNarration({
          resolver: harnesses,
          round: {
            ...found.round,
            status:
              stage?.status === "running" || stage?.status === "waiting"
                ? "running"
                : found.round.status === "running"
                  ? "settled"
                  : found.round.status,
            harnessSessionId: stage?.harnessSessionId ?? null,
            harnessInstanceId: stage?.ran?.instanceId ?? null,
            // The stage's own model, as it was chosen.
            modelId: stage?.ran?.modelId ?? null,
          },
          stage:
            stage === undefined
              ? undefined
              : {
                  label:
                    stage.kind === "challenger"
                      ? `Challenger ${String(stage.stage)}`
                      : `The ${stageWords(stage)}`,
                  status: stage.status,
                  failure: stage.failure,
                },
        });
      }),

      /**
       * Every planner round this process is supervising. See the contract for why it is
       * not scoped to a target and why it is not the same question as `goalRounds`.
       */
      rounds: () => planner.running,

      /**
       * One target's live transcript, as Server-Sent Events.
       *
       * The handler is three steps and the order is the same one every other route on this
       * target uses, for the same reason:
       *
       * 1. {@link openableTarget} — the id, the registry, then availability, with the
       *    rail's own words. Watching a target is reading it, so it is refused for exactly
       *    the reasons opening it is refused.
       * 2. The store is borrowed **for the length of the connection**, not of the request.
       *    `Stream.unwrap` is what does that: it takes the scope the borrow needs and ties
       *    it to the stream's own lifetime, so the handle is returned when the browser
       *    disconnects and not a moment before. A per-request `Effect.scoped` here would
       *    have released the reference while the stream was still reading through it.
       * 3. `run/liveTranscript.ts` does the rest. It is handed one read method rather than
       *    the store, which is why its ordering claim can be tested without a listener.
       *
       * **The second open is `orDie` and that is a narrowing, not a shrug.** Step 1 has
       * already asked the registry and the filesystem; what is left is the registry
       * changing between step 1 and step 2, which `GET /targets/:id` reports as
       * `schema_unavailable` because it can still answer with a body. This endpoint cannot:
       * by the time a frame could say so the response is a 200 with an open stream, and a
       * transcript that reported a resolver race as though it were the run's own news would
       * be worse than a connection that fails.
       */
      live: Effect.fn(function* ({ params, query }) {
        const row = yield* openableTarget(fleet, params.targetId);
        return Stream.unwrap(
          Effect.map(
            // See the handler's note: the typed refusals are step 1's, and a failure here
            // is the resolver racing itself.
            Effect.orDie(stores.open(row.targetId)),
            (store) =>
              liveTranscript({
                targetId: row.targetId,
                // `orDie` on the read for the reason `run/liveTranscript.ts` records on its
                // error channel: the file is open and migrated by now, so a failing
                // `SELECT … FROM events` is this server being broken rather than anything a
                // transcript can usefully say.
                events: (after, limit) =>
                  Effect.orDie(store.eventsAfter(after, limit)),
                // The *event log's* counter. `currentSequence` is the observations' own and
                // would report the record as ending wherever the observations do.
                latestSequence: Effect.orDie(store.currentEventSequence),
                narrations,
                ...(query.cursor === undefined ? {} : { cursor: query.cursor }),
                // Only a client that asked: `live.ts`, "Partial items".
                partials: query.partials === "1",
                // Both default inside `liveTranscript`; an installation passes neither.
                ...(config.liveHeartbeat === undefined
                  ? {}
                  : { heartbeat: config.liveHeartbeat }),
                ...(config.liveSweep === undefined
                  ? {}
                  : { sweep: config.liveSweep }),
              }),
          ),
        );
      }),
    });
  }),
);

/**
 * The browser API as routes, ready to merge onto the control plane's router.
 *
 * Requires only `HttpRouter.HttpRouter`: the platform services `HttpApiBuilder` needs
 * (`Path`, `HttpPlatform`, `FileSystem`, `Etag.Generator`) are provided here, and the
 * handler groups' own dependencies are provided by the caller through `FleetStore`,
 * `BrowserSessions` and `TargetStores`.
 *
 * {@link TargetStores} is a requirement rather than something built here, because the
 * resolver caches open database handles and must therefore be *one* instance owned by the
 * process's scope. Building it inside this function would give the HTTP layer a private
 * set of handles on the same files as everyone else's — two writers per target, which is
 * the one thing a single-writer database makes expensive.
 */
export const browserApiRoutes = (options: BrowserApiConfig) =>
  HttpApiBuilder.layer(BitApi).pipe(
    Layer.provide([sessionHandlers, fleetHandlers]),
    Layer.provide([sessionGuardLayer, authBodyLimitLayer]),
    Layer.provide(Layer.succeed(BrowserApiSettings, options)),
    Layer.provide(HttpServer.layerServices),
  );

/**
 * Every route the browser calls: the API and, with a DSN, the error tunnel
 * (`errorTunnel.ts`). `main.ts` registers this as its `networkRoutes`, so a LAN browser
 * reaches both through the listener that served it; the tunnel is not an `extraRoutes`
 * entry, which would answer loopback only.
 *
 * The tunnel forwards to the DSN in {@link BrowserApiConfig.errorReporting}, the same one
 * `GET /api/v1/error-reporting` hands the web app — one value, so the browser cannot be
 * told one DSN while the tunnel checks another. Both route sets share the caller's
 * {@link BrowserSessions}, so a session opened through the API is one the tunnel accepts.
 */
export const browserNetworkRoutes = (options: BrowserApiConfig) =>
  Layer.mergeAll(
    browserApiRoutes(options),
    errorTunnelRoutes({ dsn: options.errorReporting?.dsn }),
  );
